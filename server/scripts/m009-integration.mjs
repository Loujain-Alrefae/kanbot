import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const directHostPattern = /^ep-(?![a-z0-9-]*-pooler\.)[a-z0-9-]+(?:\.[a-z0-9-]+)+\.neon\.tech$/;
const schemaPattern = /^kanbot_m009_[a-f0-9]{32}$/;
const runPattern = /^[a-f0-9]{20}$/;
const uuidPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const registrationSubject = 'Finish creating your Kanbot account';

class AuditError extends Error {}
class StageError extends Error {
  constructor(stage, cause) {
    super('Audit stage failed', { cause });
    this.stage = stage;
  }
}

const codes = new Map([
  ...['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH',
    'ENOTFOUND', 'EAI_AGAIN', 'EACCES', 'EPERM', 'EPIPE', 'UND_ERR_CONNECT_TIMEOUT',
    'UND_ERR_SOCKET', 'POSTGRES_CONNECTION_TIMEOUT'].map(code => [code, 'CONNECTION']),
  ...['ERR_TLS_CERT_ALTNAME_INVALID', 'SELF_SIGNED_CERT_IN_CHAIN', 'DEPTH_ZERO_SELF_SIGNED_CERT',
    'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'UNABLE_TO_GET_ISSUER_CERT',
    'CERT_UNTRUSTED', 'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'ERR_SSL_WRONG_VERSION_NUMBER',
    'PG_CHANNEL_BINDING_REQUIRED', 'ERR_OSSL_PEM_NO_START_LINE'].map(code => [code, 'TLS_OR_CHANNEL_BINDING']),
  ...['28P01', '28000'].map(code => [code, 'POSTGRES_AUTHENTICATION']),
  ...['08000', '08001', '08003', '08006', '53300', '57P01', '57P03'].map(code => [code, 'POSTGRES_CONNECTION']),
  ...['42501', '25006', '3D000', '3F000', '42P01', '42703', '57014', '55P03', '40001', '40P01']
    .map(code => [code, 'POSTGRES_QUERY']),
  ...['ENOENT', 'ERR_MODULE_NOT_FOUND', 'ERR_PACKAGE_PATH_NOT_EXPORTED'].map(code => [code, 'LOCAL_DEPENDENCY']),
  ['INVALID_POSTGRES_CONFIGURATION', 'CONFIGURATION'],
  ['ERR_INVALID_URL', 'CONFIGURATION'],
]);
const stagingCodes = new Set([
  'TARGET', 'CREDENTIAL_REQUIRED', 'TLS', 'INVALID_CONNECTION_TIMEOUT', 'IDENTITY',
  'M009_CA_BUNDLE', 'M009_TARGET', 'M009_MANIFEST', 'M009_SCHEMA_IDENTITY',
  'M009_OBJECTS', 'M009_HISTORY', 'M009_GRANTS',
].map(code => 'NEON_STAGING_' + code));
const errorTypes = new Set(['Error', 'TypeError', 'RangeError', 'SyntaxError', 'ReferenceError',
  'AggregateError', 'DatabaseError', 'PostgresConnectionError', 'TimeoutError', 'AbortError']);
const sourceFiles = new Map([
  ...['m009-integration.mjs', 'm009-benchmark.mjs'].map(file => [file, new URL(file, import.meta.url)]),
  ...['neon-staging.js', 'neon-staging-009.js', 'pool.js', 'config.js', 'channel-binding.js', 'migrate.js']
    .map(file => [file, new URL('../dist/db/postgres/' + file, import.meta.url)]),
]);

function sourceLocation(error) {
  const frames = typeof error?.stack === 'string' ? error.stack.split('\n').slice(1) : [];
  for (const frame of frames) {
    const match = frame.trim().match(/^at (?:[^()]+ \()?(.+):(\d+):\d+\)?$/);
    if (!match) continue;
    for (const [file, url] of sourceFiles) {
      if (match[1] === url.href) return { file, line: Number(match[2]) };
    }
  }
}

export function diagnostic(error) {
  const chain = [];
  const pending = [error];
  while (pending.length && chain.length < 12) {
    const item = pending.shift();
    if (!(item instanceof Error) || chain.includes(item)) continue;
    chain.push(item);
    pending.push(item.cause);
    if (item instanceof AggregateError) pending.push(...item.errors.slice(0, 8));
  }
  const expected = chain.find(item => item instanceof AuditError);
  const recognized = chain.find(item => codes.has(item.code) || stagingCodes.has(item.message));
  const timeout = chain.find(item => item.name === 'TimeoutError' || item.name === 'AbortError' ||
    // pg-pool reports some connection timeouts without an error code.
    ['Connection terminated due to connection timeout', 'timeout exceeded when trying to connect', 'timeout expired']
      .includes(item.message));
  const root = recognized ?? timeout ?? chain.find(item => !(item instanceof StageError || item instanceof AuditError));
  const code = codes.has(root?.code) ? root.code : stagingCodes.has(root?.message) ? root.message : undefined;
  const category = codes.get(code) ?? (stagingCodes.has(code) ? 'STAGING_GUARD' :
    timeout ? 'TIMEOUT_OR_ABORT' : expected ? 'AUDIT_CHECK' : 'UNEXPECTED');
  const errorType = errorTypes.has(root?.name) ? root.name : expected ? 'AuditError' : 'UnknownError';
  return {
    label: expected?.message ?? code ?? (timeout ? 'TIMEOUT_OR_ABORT' : 'UNEXPECTED_ERROR'),
    stage: chain.find(item => item instanceof StageError)?.stage ?? 'audit',
    category, errorType, ...(code && { code }),
    ...(sourceLocation(root) ?? sourceLocation(expected ?? error)),
  };
}

export function check(value, label) {
  if (!value) throw new AuditError(label);
}
export function report(status, label, details = {}) {
  console.log(JSON.stringify({ status, label, ...details }));
}
export function failure(error) {
  const { label, ...details } = diagnostic(error);
  report('FAIL', label, details);
  process.exitCode = 1;
}

export async function auditStage(stage, work, announce = false) {
  try {
    const result = await work();
    if (announce) report('PASS', stage, { stage });
    return result;
  } catch (error) {
    if (error instanceof StageError) throw error;
    throw new StageError(stage, error);
  }
}

export async function loadPostgresModules() {
  const [target, pool, guards] = await Promise.all([
    import('../dist/db/postgres/neon-staging.js'),
    import('../dist/db/postgres/pool.js'),
    import('../dist/db/postgres/neon-staging-009.js'),
  ]);
  return { ...target, ...pool, ...guards };
}

export async function connectAudit({ env = process.env, fetchHttp = fetch, loadModules = loadPostgresModules } = {}) {
  const stage = (label, work) => auditStage(label, work, true);
  const { port, inboxKey } = await stage('environment', () => {
    const host = env.KANBOT_M009_EXPECTED_HOST ?? '';
    const schema = env.KANBOT_M009_EXPECTED_SCHEMA ?? '';
    check(directHostPattern.test(host) && schemaPattern.test(schema) &&
      env.NEON_M009_HOST === host && env.NEON_M009_SCHEMA === schema,
      'EXPECTED_M009_HOST_AND_SCHEMA_REQUIRED');
    const key = env.NEON_M009_INBOX_KEY ?? '';
    check(/^[A-Za-z0-9_-]{43}$/.test(key) && Buffer.from(key, 'base64url').toString('base64url') === key,
      'MOCK_INBOX_KEY_REQUIRED');
    const portText = env.NEON_M009_HTTP_PORT ?? '4000';
    const port = Number(portText);
    check(/^\d{4,5}$/.test(portText) && port >= 1024 && port <= 65535, 'INVALID_LOOPBACK_PORT');
    return { port, inboxKey: key };
  });
  const modules = await stage('compiled-postgres-modules', async () => {
    const loaded = await loadModules();
    for (const name of ['readNeonStagingTarget', 'createPostgresPool', 'assertNeonStagingIdentity',
      'assertNeon009Schema', 'assertNeon009Privileges']) {
      check(typeof loaded[name] === 'function', 'MISSING_COMPILED_EXPORT: ' + name);
    }
    return loaded;
  });
  const { readNeonStagingTarget, assertNeonStagingIdentity, createPostgresPool,
    assertNeon009Schema, assertNeon009Privileges } = modules;
  const target = await stage('reader-configuration-and-ca', () => {
    const target = readNeonStagingTarget('reader', env, 9);
    check(new URL(env.NEON_M009_READER_URL).searchParams.get('sslmode') === 'verify-full', 'READER_VERIFY_FULL_REQUIRED');
    return target;
  });
  const newPool = () => createPostgresPool(target.connection, () => {});
  const base = 'http://127.0.0.1:' + port;

  async function request(label, path, { method = 'GET', token, body, status = 200, inbox = false } = {}) {
    const headers = {};
    if (token) headers.Authorization = 'Bearer ' + token;
    if (inbox) headers.Authorization = 'Bearer ' + inboxKey;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const started = performance.now();
    let result, raw;
    try {
      result = await fetchHttp(base + path, { method, headers, redirect: 'error',
        signal: AbortSignal.timeout(45_000), body: body === undefined ? undefined : JSON.stringify(body) });
      raw = await result.text();
    } catch (error) {
      throw new AuditError(label + ' HTTP_TRANSPORT' + (method === 'GET' ? '' : ' WRITE_OUTCOME_UNKNOWN'), { cause: error });
    }
    const ms = performance.now() - started;
    check(result.status === status, label + ' HTTP_' + result.status + ' EXPECTED_' + status +
      (method !== 'GET' && result.status >= 500 ? ' WRITE_OUTCOME_UNKNOWN' : ''));
    try { return { data: raw ? JSON.parse(raw) : null, ms, bytes: Buffer.byteLength(raw) }; }
    catch (error) { throw new AuditError(label + ' INVALID_RESPONSE', { cause: error }); }
  }

  const api = async (label, path, options) => (await request(label, '/api' + path, options)).data;
  const inbox = async () => {
    const { data } = await request('mock inbox', '/__kanbot_m009/inbox', { inbox: true });
    check(Array.isArray(data) && data.every(item => typeof item?.recipient === 'string' &&
      item.recipient.toLowerCase().endsWith('.test') && typeof item.subject === 'string' && typeof item.text === 'string'),
    'INVALID_MOCK_INBOX');
    return data;
  };
  const ai = async (token) => {
    check((await api('AI mode', '/ai/status', { token })).mode === 'mock', 'MOCK_AI_REQUIRED');
  };
  const pool = await stage('reader-pool', newPool);
  let serverDay;
  const table = (name) => '"' + schema + '"."' + name + '"';
  const userProof = async ({ user }, email) => {
    check(uuidPattern.test(user?.id ?? '') && user.email === email, 'SYNTHETIC_USER_RESPONSE');
    const result = await pool.query('SELECT id FROM ' + table('users') + ' WHERE id=$1 AND email=$2', [user.id, email]);
    check(result.rowCount === 1, 'HTTP_DATABASE_IDENTITY_MISMATCH');
  };
  const deliverySent = async (id) => {
    const result = await pool.query('SELECT delivery_status FROM ' + table('notification_deliveries') +
      ' WHERE notification_id=$1', [id]);
    return result.rows[0]?.delivery_status === 'sent';
  };

  try {
    const client = await stage('reader-connect-tls-and-channel-binding', () => pool.connect());
    try {
      await stage('reader-read-only-transaction', () => client.query('BEGIN READ ONLY'));
      await stage('reader-identity', () => assertNeonStagingIdentity(client, target));
      await stage('schema-fingerprint-and-history', () => assertNeon009Schema(client, target));
      await stage('reader-acl', () => assertNeon009Privileges(client, target, 'reader'));
      await stage('reader-rollback', () => client.query('ROLLBACK'));
    } finally { client.release(true); }
    await stage('loopback-health', async () => {
      const health = await api('health', '/health');
      check(health?.status === 'ok', 'M009_HEALTH_REQUIRED');
      serverDay = Number.isFinite(Date.parse(health.time)) ? dateAt(Date.parse(health.time)) : undefined;
    });
    await stage('mock-inbox', inbox);
  } catch (error) {
    await Promise.resolve().then(() => pool.end()).catch(() => {});
    throw error;
  }
  return { api, request, inbox, ai, pool, newPool, table, userProof, deliverySent, serverDay };
}

export async function preflight(connect = connectAudit) {
  const ctx = await connect();
  await auditStage('reader-close', () => ctx.pool.end());
  report('PASS', 'preflight complete', { mode: 'read-only' });
}

export async function withAuditPool(ctx, work) {
  let succeeded = false;
  try {
    const result = await work();
    succeeded = true;
    return result;
  } finally {
    const close = auditStage('reader-close', () => ctx.pool.end());
    if (succeeded) await close;
    else await close.catch(() => {});
  }
}

export async function poll(find, seconds = 90) {
  const until = performance.now() + seconds * 1000;
  do {
    const value = await find();
    if (value) return value;
    if (performance.now() >= until) return undefined;
    await sleep(2500);
  } while (true);
}

export const address = (run, who) => 'm009-' + run + '-' + who + '@example.test';
export const newRun = () => randomBytes(10).toString('hex');

function messages(items, email, subject) {
  return items.filter((item) => item.recipient === email && item.subject === subject);
}

export async function register(ctx, run, who, password) {
  const email = address(run, who);
  const name = 'M009 ' + run + ' ' + who;
  const { context } = await ctx.api('registration start', '/auth/registration/start',
    { method: 'POST', status: 202, body: { email } });
  check(typeof context === 'string', 'REGISTRATION_CONTEXT_MISSING');
  const message = await poll(async () => messages(await ctx.inbox(), email, registrationSubject)[0]);
  const code = message?.text.match(/Verification code: ([0-9]{6})\b/)?.[1];
  check(code, 'REGISTRATION_MOCK_OTP_MISSING');
  const { authorization } = await ctx.api('registration confirm', '/auth/registration/confirm',
    { method: 'POST', body: { email, code, context } });
  check(typeof authorization === 'string', 'REGISTRATION_PERMIT_MISSING');
  const actor = await ctx.api('registration complete', '/auth/registration/complete',
    { method: 'POST', status: 201, body: { email, context, authorization, password, name } });
  await ctx.userProof(actor, email);
  const proof = await ctx.api('email verification status', '/auth/email-verification', { token: actor.token });
  check(proof.emailVerifiedAt, 'EMAIL_NOT_VERIFIED');
  return actor;
}

async function login(ctx, run, who, password) {
  const email = address(run, who);
  const actor = await ctx.api('synthetic login', '/auth/login', { method: 'POST', body: { email, password } });
  await ctx.userProof(actor, email);
  return actor;
}

const statePath = (run) => new URL('./m009-audit-' + run + '.json', pathToFileURL(resolve('.') + '/'));
const reminderPath = (run) => new URL('./m009-reminder-' + run + '.json', pathToFileURL(resolve('.') + '/'));

function dateAt(ms) { return new Date(ms).toISOString().slice(0, 10); }

async function seedReminder(ctx, password) {
  const run = newRun();
  report('PASS', 'isolated reminder namespace selected', { run });
  const owner = await register(ctx, run, 'reminder-owner', password);
  await register(ctx, run, 'reminder-outsider', password);
  const name = 'M009 reminder ' + run;
  const dueDate = ctx.serverDay ?? dateAt(Date.now());
  const { project } = await ctx.api('create reminder project', '/projects', {
    method: 'POST', status: 201, token: owner.token, body: { name },
  });
  check(uuidPattern.test(project?.id ?? '') && project.name === name, 'REMINDER_PROJECT_FIXTURE_INVALID');
  const { todo } = await ctx.api('create unassigned reminder task', '/projects/' + project.id + '/todos', {
    method: 'POST', status: 201, token: owner.token, body: { title: name + ' task', dueDate },
  });
  check(uuidPattern.test(todo?.id ?? '') && todo.projectId === project.id && todo.dueDate === dueDate &&
    todo.assigneeId == null, 'REMINDER_TASK_FIXTURE_INVALID');
  await writeFile(reminderPath(run), JSON.stringify({ run, projectId: project.id, taskId: todo.id, dueDate }) + '\n', { flag: 'wx' });
  report('PASS', 'reminder fixture ready for scoped restart', {
    run, taskId: todo.id, remindersFrom: dueDate + 'T00:00:00Z',
  });
}

async function verifyReminderToday(ctx, run, password) {
  const fixture = JSON.parse(await readFile(reminderPath(run), 'utf8'));
  check(fixture.run === run && uuidPattern.test(fixture.projectId) && uuidPattern.test(fixture.taskId) &&
    fixture.dueDate === (ctx.serverDay ?? dateAt(Date.now())), 'REMINDER_FIXTURE_NOT_FOR_CURRENT_UTC_DAY');
  const owner = await login(ctx, run, 'reminder-owner', password);
  const outsider = await login(ctx, run, 'reminder-outsider', password);
  const path = '/todos/' + fixture.taskId;
  const { todo } = await ctx.api('read reminder task', path, { token: owner.token });
  check(todo.projectId === fixture.projectId && todo.title === 'M009 reminder ' + run + ' task' &&
    todo.dueDate === fixture.dueDate && (todo.assigneeId == null || todo.assigneeId === owner.user.id),
  'REMINDER_TASK_FIXTURE_INVALID');
  await ctx.api('reminder outsider cannot read task', path, { token: outsider.token, status: 404 });
  const notices = async actor => (await ctx.api('reminder feed', '/me/notifications', { token: actor.token })).notifications
    .filter(n => n.todoId === fixture.taskId);
  const mail = async actor => messages(await ctx.inbox(), actor.user.email, 'Kanbot task due soon');
  if (todo.assigneeId == null) {
    const prefs = await ctx.api('enable reminder email', '/me/notification-preferences', {
      token: owner.token, method: 'PATCH', body: { task_due_soon: true },
    });
    check(prefs.preferences.task_due_soon === true, 'REMINDER_PREFERENCE_NOT_SAVED');
    const result = await ctx.api('self assign reminder task', path + '/assignee', {
      token: owner.token, method: 'PATCH', body: { assigneeId: owner.user.id },
    });
    check(result.assignee?.id === owner.user.id, 'REMINDER_ASSIGNMENT_FAILED');
  }
  const dueNotices = async () => (await notices(owner)).filter(n => n.type === 'task_due_soon');
  const notification = await poll(async () => {
    const first = (await dueNotices())[0];
    return first && (await mail(owner)).length && await ctx.deliverySent(first.id) ? first : undefined;
  }, 120);
  check(notification?.projectId === fixture.projectId, 'REMINDER_TIMEOUT_CHECK_SCOPED_RESTART_AND_UTC_DAY');
  await ctx.api('outsider cannot mark reminder read', '/me/notifications/' + notification.id + '/read', {
    token: outsider.token, method: 'PATCH', status: 404,
  });
  await sleep(35_000);
  const repeated = await dueNotices();
  check(repeated.length === 1 && repeated[0].id === notification.id && (await mail(owner)).length === 1,
    'REMINDER_OR_EMAIL_DUPLICATED');
  check(!(await notices(outsider)).length && !(await mail(outsider)).length, 'REMINDER_OUTSIDER_LEAK');
  report('PASS', 'scoped reminder, sent outbox, mock email, deduplication and outsider isolation', { run });
}

async function before(ctx, password) {
  const run = newRun();
  report('PASS', 'synthetic namespace selected', { run });
  const owner = await register(ctx, run, 'owner', password);
  const guest = await register(ctx, run, 'guest', password);
  report('PASS', 'two registrations, mock OTP and verified email');
  await ctx.ai(owner.token);
  const call = (label, path, body, status = 200, method = 'POST', actor = owner) =>
    ctx.api(label, path, { body, status, method, token: actor.token });
  const own = (label, path) => call(label, path, undefined, 200, 'GET');
  const asGuest = (label, path) => call(label, path, undefined, 200, 'GET', guest);
  const projectName = 'M009 ' + run;
  const { project } = await call('create project', '/projects', { name: projectName }, 201);
  check(uuidPattern.test(project?.id ?? '') && project.name === projectName, 'PROJECT_FIXTURE_INVALID');
  check((await ctx.pool.query('SELECT id FROM ' + ctx.table('projects') + ' WHERE id=$1 AND user_id=$2 AND name=$3',
    [project.id, owner.user.id, projectName])).rowCount === 1, 'PROJECT_DATABASE_IDENTITY_MISMATCH');

  const p = '/projects/' + project.id;
  await ctx.api('unauthenticated project', p, { status: 401 });
  await call('outsider project', p, undefined, 404, 'GET', guest);
  const { invitation } = await call('invite guest', p + '/invitations', { email: guest.user.email, role: 'member' }, 201);
  const mail = await poll(async () => messages(await ctx.inbox(), guest.user.email, 'Kanbot project invitation')
    .find((item) => item.text.includes(projectName)));
  const token = mail?.text.match(/#token=([A-Za-z0-9_-]{43})\b/)?.[1];
  check(token, 'MOCK_INVITATION_MISSING');
  const claimed = await call('claim invitation', '/me/invitations/claim', { token }, 200, 'POST', guest);
  check(claimed.invitation.id === invitation.id, 'CLAIMED_INVITATION_MISMATCH');
  check((await asGuest('received invitations', '/me/invitations')).invitations.some(i => i.id === invitation.id),
    'INVITATION_NOT_LISTED');
  await call('pending invitation grants no access', p, undefined, 404, 'GET', guest);
  const inviteAlert = await asGuest('invitation notification', '/me/notifications');
  check(inviteAlert.notifications.some(n => n.invitationId === invitation.id && n.type === 'project_invitation'),
    'INVITATION_NOTIFICATION_MISSING');
  const accepted = await call('accept invitation', '/me/invitations/' + invitation.id + '/accept', {}, 200, 'POST', guest);
  check(accepted.invitation.status === 'accepted', 'INVITATION_NOT_ACCEPTED');
  const members = async () => (await own('project members', p + '/members')).members;
  check((await members()).some(m => m.userId === guest.user.id && m.role === 'member'), 'MEMBER_NOT_LISTED');
  await asGuest('member project access', p);
  await call('member cannot create sprint', p + '/sprints', { name: 'M009 forbidden' }, 403, 'POST', guest);
  const rolePath = p + '/members/' + guest.user.id;
  await call('promote synthetic member', rolePath, { role: 'admin' }, 200, 'PATCH');
  check((await members()).some(m => m.userId === guest.user.id && m.role === 'admin'), 'ADMIN_ROLE_MISSING');
  report('PASS', 'invitation delivery, acceptance, membership and role restrictions');

  const dueDate = dateAt(Date.now() + 86_400_000);
  const { todo } = await call('create backlog task', p + '/todos', { title: projectName + ' task', dueDate }, 201);
  const { todo: disposable } = await call('create disposable task', p + '/todos', { title: projectName + ' delete' }, 201);
  check(uuidPattern.test(todo?.id ?? '') && uuidPattern.test(disposable?.id ?? '') && todo.id !== disposable.id &&
    disposable.projectId === project.id && disposable.title === projectName + ' delete', 'UNSAFE_TASK_FIXTURE');
  const task = '/todos/' + todo.id;
  const backlog = async () => (await own('backlog', p + '/todos?sprintId=backlog')).todos;
  check((await backlog()).some(t => t.id === todo.id && t.sprintId === null), 'TASK_NOT_IN_BACKLOG');
  const { sprint } = await call('admin creates sprint', p + '/sprints', { name: projectName + ' sprint', todoIds: [todo.id] },
    201, 'POST', guest);
  const sp = '/sprints/' + sprint.id;
  check(sprint.status === 'planned' && !(await backlog()).some(t => t.id === todo.id), 'SPRINT_PLANNING_FAILED');
  check((await call('start sprint', sp + '/start', {})).sprint.status === 'active', 'SPRINT_START_FAILED');
  const board = await own('read sprint board', sp + '/todos');
  check(Object.values(board.columns).flat().some(t => t.id === todo.id), 'SPRINT_BOARD_TASK_MISSING');
  check((await call('complete sprint', sp + '/complete', { moveUnfinishedTo: 'backlog' })).sprint.status === 'completed',
    'SPRINT_COMPLETE_FAILED');
  check((await backlog()).some(t => t.id === todo.id), 'SPRINT_CARRYOVER_MISSING');
  await call('restore member role', rolePath, { role: 'member' }, 200, 'PATCH');
  const deletion = '/todos/' + disposable.id;
  await call('member cannot delete task', deletion, undefined, 403, 'DELETE', guest);
  await call('delete this run disposable task', deletion, undefined, 204, 'DELETE');
  await call('deleted task absent', deletion, undefined, 404, 'GET');
  report('PASS', 'backlog, sprint lifecycle, carryover and synthetic task deletion');

  const preferences = { task_assigned: true, task_due_soon: true };
  await call('set notification preferences', '/me/notification-preferences', preferences, 200, 'PATCH', guest);
  const settings = await asGuest('read preferences', '/me/notification-preferences');
  check(Object.entries(preferences).every(([key, value]) => settings.preferences[key] === value), 'PREFERENCES_NOT_SAVED');
  await call('reject invalid preference', '/me/notification-preferences', { otp: true }, 400, 'PATCH', guest);
  const assigned = await call('assign task to guest', task + '/assignee', { assigneeId: guest.user.id }, 200, 'PATCH');
  check(assigned.assignee?.id === guest.user.id, 'ASSIGNMENT_NOT_SAVED');
  check((await asGuest('assignee filter', p + '/todos?assignee=me')).todos.some(t => t.id === todo.id), 'ASSIGNEE_FILTER_FAILED');
  const notice = (await asGuest('assignment notification', '/me/notifications')).notifications
    .find(n => n.type === 'task_assigned' && n.todoId === todo.id);
  check(notice && notice.readAt === null, 'ASSIGNMENT_NOTIFICATION_MISSING');
  check((await asGuest('unread count', '/me/notifications/unread-count')).count > 0, 'UNREAD_COUNT_MISSING');
  await call('cannot mark another account notification', '/me/notifications/' + notice.id + '/read', undefined, 404, 'PATCH');
  await call('mark notice read', '/me/notifications/' + notice.id + '/read', undefined, 204, 'PATCH', guest);
  check((await asGuest('read marker', '/me/notifications')).notifications.some(n => n.id === notice.id && n.readAt),
    'READ_MARKER_MISSING');
  const assignments = () => ctx.inbox().then(items => messages(items, guest.user.email, 'Kanbot task assignment'));
  check(await poll(async () => (await assignments()).length > 0 && await ctx.deliverySent(notice.id)),
    'MOCK_ASSIGNMENT_EMAIL_OR_SENT_OUTBOX_MISSING');
  await call('repeat same assignee', task + '/assignee', { assigneeId: guest.user.id }, 200, 'PATCH');
  check((await asGuest('assignment deduplication', '/me/notifications')).notifications
    .filter(n => n.type === 'task_assigned' && n.todoId === todo.id).length === 1, 'ASSIGNMENT_DUPLICATED');
  check((await assignments()).length === 1, 'MOCK_ASSIGNMENT_EMAIL_DUPLICATED');
  report('PASS', 'assignment, notification preferences, isolation, read marker and mock outbox');

  const ai = await call('mock chat', p + '/ai/chat', { messages: [{ role: 'user', content: 'Summarize this synthetic backlog.' }] });
  check(ai.source === 'mock' && ai.message?.content, 'MOCK_CHAT_RESPONSE_INVALID');
  report('PASS', 'mock AI chat');
  const state = { run, projectId: project.id, sprintId: sprint.id, taskId: todo.id, deletedId: disposable.id,
    noticeId: notice.id, dueDate };
  await writeFile(statePath(run), JSON.stringify(state, null, 2) + '\n', { flag: 'wx' });
  report('PASS', 'prerestart checkpoint saved', { run, reminderAtUtc: dueDate + 'T00:00:00Z' });
  report('SKIP', 'postrestart and reminder verification require separate invocations');
}

async function verify(ctx, mode, run, password) {
  const state = JSON.parse(await readFile(statePath(run), 'utf8'));
  check(state.run === run && ['projectId', 'sprintId', 'taskId', 'deletedId', 'noticeId']
    .every(key => uuidPattern.test(state[key] ?? '')) && /^\d{4}-\d{2}-\d{2}$/.test(state.dueDate), 'INVALID_CHECKPOINT');
  const guestEmail = address(run, 'guest');
  if (mode === 'after') {
    const mail = await ctx.inbox();
    check(!messages(mail, guestEmail, registrationSubject).length, 'MOCK_INBOX_NOT_RESTARTED');
  }
  const guest = await login(ctx, run, 'guest', password);
  const guestGet = (label, path) => ctx.api(label, path, { token: guest.token });
  if (mode === 'after') {
    const owner = await login(ctx, run, 'owner', password);
    const p = '/projects/' + state.projectId;
    check((await guestGet('persisted project', p)).project.name === 'M009 ' + run, 'PROJECT_NOT_PERSISTED');
    const { members } = await ctx.api('persisted membership', p + '/members', { token: owner.token });
    check(members.some(m => m.userId === guest.user.id && m.role === 'member'), 'MEMBERSHIP_NOT_PERSISTED');
    const { sprint } = await guestGet('persisted sprint', '/sprints/' + state.sprintId);
    check(sprint.projectId === state.projectId && sprint.status === 'completed', 'SPRINT_NOT_PERSISTED');
    const { todo } = await guestGet('persisted assignment', '/todos/' + state.taskId);
    check(todo.projectId === state.projectId && todo.assignee?.id === guest.user.id &&
      todo.sprintId === null && todo.dueDate === state.dueDate, 'TASK_NOT_PERSISTED');
    await ctx.api('deletion persists', '/todos/' + state.deletedId, { token: owner.token, status: 404 });
    const { preferences } = await guestGet('persisted preferences', '/me/notification-preferences');
    check(preferences.task_assigned && preferences.task_due_soon, 'PREFERENCES_NOT_PERSISTED');
    check((await guestGet('persisted notifications', '/me/notifications')).notifications
      .some(n => n.id === state.noticeId && n.readAt && n.todoId === state.taskId), 'NOTIFICATION_NOT_PERSISTED');
    report('PASS', 'postrestart persistence', { run });
    return;
  }
  const begin = Date.parse(state.dueDate + 'T00:00:00Z');
  if (Date.now() < begin) {
    report('SKIP', 'reminder window has not opened', { reminderAtUtc: state.dueDate + 'T00:00:00Z' });
    return;
  }
  const notices = async () => (await guestGet('reminder feed', '/me/notifications')).notifications
    .filter(n => n.type === 'task_due_soon' && n.todoId === state.taskId);
  const mail = async () => messages(await ctx.inbox(), guestEmail, 'Kanbot task due soon');
  check(await poll(async () => (await notices()).length > 0 && (await mail()).length > 0, 100),
    'REMINDER_OR_MOCK_EMAIL_MISSING_CHECK_UTC_WINDOW_AND_BACKEND_UPTIME');
  const first = (await notices())[0].id;
  await sleep(32_000);
  const confirmed = await notices();
  check(confirmed.length === 1 && confirmed[0].id === first && (await mail()).length === 1, 'REMINDER_DUPLICATED');
  check(await ctx.deliverySent(first), 'REMINDER_OUTBOX_NOT_SENT');
  report('PASS', 'scheduled reminder, mock email and deduplication', { run });
}

async function main() {
  const [mode, run, ...extra] = process.argv.slice(2);
  check(!extra.length && ((['preflight', 'before', 'reminder-seed'].includes(mode) && !run) ||
    (['after', 'reminders', 'reminder-verify'].includes(mode) && runPattern.test(run ?? ''))),
  'USAGE preflight | before | after RUN | reminders RUN | reminder-seed | reminder-verify RUN');
  if (mode === 'preflight') return preflight();
  const password = process.env.KANBOT_M009_AUDIT_PASSWORD;
  delete process.env.KANBOT_M009_AUDIT_PASSWORD;
  check(password && password.length >= 16 && password.length <= 200, 'SYNTHETIC_PASSWORD_REQUIRED_16_TO_200');
  const ctx = await connectAudit();
  await withAuditPool(ctx, async () => {
    if (mode === 'before') await auditStage('integration-before', () => before(ctx, password));
    else if (mode === 'reminder-seed') await auditStage('reminder-seed', () => seedReminder(ctx, password));
    else if (mode === 'reminder-verify') await auditStage('reminder-verify', () => verifyReminderToday(ctx, run, password));
    else await auditStage('integration-' + mode, () => verify(ctx, mode, run, password));
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main().catch(failure);
}
