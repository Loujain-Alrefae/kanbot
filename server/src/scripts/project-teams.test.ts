import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { readFile, rename } from 'node:fs/promises';
import { once } from 'node:events';
import { test, type TestContext } from 'node:test';
import { Pool, type PoolClient } from 'pg';
import { parseJsonData } from '../db/json-data.js';
import { initializeJsonStorage, openJsonStorage } from '../db/json-storage.js';
import { invitationTtl, type InvitedRole } from '../db/project-team.js';
import { readPostgresTestConfig, testDatabaseName } from '../db/postgres/config.js';
import { grantEmailVerificationPrivileges } from '../db/postgres/email-verification-grants.js';
import { grantInvitationDeliveryPrivileges } from '../db/postgres/invitation-delivery-grants.js';
import { migrationManifest, migrateTestSchema, readMigrations } from '../db/postgres/migrate.js';
import { createPostgresPool, withPostgresClient } from '../db/postgres/pool.js';
import { grantProjectMembersPrivileges } from '../db/postgres/project-members-grants.js';
import { verifyProjectTeamsReadiness } from '../db/postgres/readiness.js';
import { createPostgresStorage } from '../db/postgres/reader.js';
import { grantRegistrationPrivileges } from '../db/postgres/registration-grants.js';
import { withPostgresTestSchema } from '../db/postgres/test-database.js';
import { StorageError, type Storage, type WriteScope, type WriteTx } from '../db/storage.js';
import { unseal } from '../email/challenge-secrets.js';
import { EmailDeliveryError, EmailService, MockEmailProvider } from '../email/provider.js';
import { EmailRegistration } from '../email/registration.js';
import { EmailVerification } from '../email/verification.js';
import { createInvitationOutbox } from '../email/project-invitations.js';
import { runApplication } from '../http-lifecycle.js';
import { inviteBinding, ProjectTeams } from '../services/project-teams.js';
import type { AuthResponse, Project, Sprint, Todo } from '../types/api.js';
import { fixtureId, gate, owner as originalOwner, project as originalProject, testFile, withDeadline } from './storage-fixtures.js';

process.env.NODE_ENV = 'test';
process.env.DOTENV_CONFIG_PATH = 'nonexistent-m32-test.env';
process.env.AI_API_KEY = '';
const config = {
  provider: 'mock' as const, sender: { email: 'kanbot@example.test', name: 'Kanbot' },
  publicUrl: new URL('http://localhost:5173/kanbot'), encryptionKey: randomBytes(32), otpKey: randomBytes(32), timeoutMs: 200, apiKey: '',
};
const password = 'm32-synthetic-password';

interface Actor { id: string; email: string; token: string }
interface Invitation { id: string; projectId: string; role: InvitedRole; status: string }
type Hook = <T>(scope: WriteScope, run: (tx: WriteTx) => Promise<T>) => Promise<T>;

async function fixture(storage: Storage) {
  const { createApp } = await import('../app.js');
  const { createAiRouter } = await import('../routes/ai.routes.js');
  const { createAuthRouter } = await import('../routes/auth.routes.js');
  const { createBoardReadRouter } = await import('../routes/board-read.routes.js');
  const { createProjectsRouter } = await import('../routes/projects.routes.js');
  const { createProjectTeamsRouter } = await import('../routes/project-teams.routes.js');
  const { createSprintsRouter } = await import('../routes/sprints.routes.js');
  const { createTodosRouter } = await import('../routes/todos.routes.js');
  const { createRequireAuth } = await import('../middleware/auth.js');
  const { hashPassword } = await import('../lib/password.js');

  let now = Date.now();
  let deliveryFailure: 'temporary' | 'permanent' | 'unknown' | 'timeout' | undefined;
  let deliveryGate: { entered: ReturnType<typeof gate>; release: ReturnType<typeof gate> } | undefined;
  const mock = new MockEmailProvider(async () => {
    deliveryGate?.entered.release();
    await deliveryGate?.release.ready;
    if (deliveryFailure === 'timeout') return new Promise<void>(() => {});
    if (deliveryFailure) throw new EmailDeliveryError(deliveryFailure);
  });
  const email = new EmailService(mock, 200);
  const registration = new EmailRegistration(storage, email, config, () => now);
  const verification = new EmailVerification(storage, email, config, () => now);
  const baseWrite: Hook = (scope, run) => storage.write(scope, run);
  let write = baseWrite;
  const client: Storage = { read: (run) => storage.read(run), close: () => storage.close(), write: (scope, run) => write(scope, run) };
  const ai = { entered: gate(), release: gate(), pause: false, calls: 0 };
  const worker = createInvitationOutbox(storage, email, config, () => now);
  const app = createApp({
    requireAuth: createRequireAuth(client), auth: createAuthRouter(client, verification, registration),
    board: createBoardReadRouter(client), projects: createProjectsRouter(client), todos: createTodosRouter(client),
    sprints: createSprintsRouter(client),
    ai: createAiRouter(client, async () => {
      ai.calls++;
      if (ai.pause) {
        ai.entered.release();
        await ai.release.ready;
      }
      return 'Mock sprint summary.';
    }),
    teams: createProjectTeamsRouter(new ProjectTeams(client, config.encryptionKey, () => now)),
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const port = address.port;
  async function call(actor: Actor | null, method: string, route: string, value?: unknown) {
    return fetch('http://127.0.0.1:' + port + '/api' + route, {
      method, headers: { 'content-type': 'application/json', ...(actor && { authorization: 'Bearer ' + actor.token }) },
      ...(value !== undefined && { body: JSON.stringify(value) }),
    });
  }
  async function expect(status: number, actor: Actor | null, method: string, route: string, value?: unknown) {
    const response = await call(actor, method, route, value);
    assert.equal(response.status, status, method + ' ' + route + ' returned ' + response.status +
      (response.status === status ? '' : ' ' + (await response.clone().text()).slice(0, 180)));
    return response;
  }
  const hash = await hashPassword(password);
  async function seed(name: string, verified = true): Promise<Actor> {
    const id = fixtureId(name);
    const email = name + '@example.test';
    const issue = now - 1000;
    await storage.write({ kind: 'registration', email, emailVerification: true }, async (tx) => {
      await tx.insertUser({ id, email, name, passwordHash: hash, createdAt: new Date(issue).toISOString() });
      if (verified) await tx.saveEmailVerification({
        user_id: id, email, verified_at: issue, issued_at: issue, expires_at: issue + 3_600_000,
        window_start: issue, issue_count: 1, attempts: 0, token_hash: null, session_hash: null, sealed_token: null,
        delivery_status: 'closed', next_attempt_at: issue, lease_until: null,
      });
    });
    const auth = await (await expect(200, null, 'POST', '/auth/login', { email, password })).json() as AuthResponse;
    return { id, email, token: auth.token };
  }
  function received(path: string) {
    const message = mock.messages.at(-1);
    const url = message?.text.match(/http[^\s]+/)?.[0];
    assert.ok(message && url);
    const parsed = new URL(url);
    assert.equal(parsed.pathname, '/kanbot' + path);
    assert.equal(parsed.search, '');
    const token = new URLSearchParams(parsed.hash.slice(1)).get('token');
    assert.ok(token && /^[A-Za-z0-9_-]{43}$/.test(token));
    return { message, token };
  }
  async function invite(actor: Actor, project: Project, email: string, role: InvitedRole) {
    const response = await expect(201, actor, 'POST', '/projects/' + project.id + '/invitations', { email, role });
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const text = await response.text();
    assert.doesNotMatch(text, /sealed_token|tokenHash|authorization|passwordHash/);
    const { invitation } = JSON.parse(text) as { invitation: Invitation };
    return invitation;
  }
  async function claim(actor: Actor, token: string) {
    return expect(200, actor, 'POST', '/me/invitations/claim', { token });
  }
  async function create(actor: Actor, name: string) {
    const response = await expect(201, actor, 'POST', '/projects', { name, key: 'KAN' });
    return (await response.json() as { project: Project }).project;
  }
  async function join(inviter: Actor, project: Project, actor: Actor, role: InvitedRole) {
    const invitation = await invite(inviter, project, actor.email, role);
    await worker.processOne();
    const { token } = received('/invitations/view');
    await claim(actor, token);
    await expect(200, actor, 'POST', '/me/invitations/' + invitation.id + '/accept');
    return invitation;
  }
  return { ai, call, expect, invite, claim, create, join, seed, received, registration, verification, worker, mock,
    now: () => now,
    advance: (delta: number) => { now += delta; },
    setWrite: (hook?: Hook) => { write = hook ?? baseWrite; },
    failure: (failure?: typeof deliveryFailure) => { deliveryFailure = failure; },
    holdDelivery() {
      deliveryGate = { entered: gate(), release: gate() };
      return deliveryGate;
    },
    close: async () => {
      ai.release.release();
      deliveryGate?.release.release();
      await worker.close();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    },
  };
}

async function matrix(t: TestContext, storage: Storage) {
  const f = await fixture(storage);
  try {
    const [owner, admin, member, outsider, old] = await Promise.all([
      f.seed('owner'), f.seed('admin'), f.seed('member'), f.seed('outsider'), f.seed('old', false),
    ]);
    const project = await f.create(owner, '<Team>');
    const adminProject = await f.create(admin, 'Private admin project');
    const oldProject = await f.create(old, 'Old private project');
    const path = '/projects/' + project.id;
    assert.equal((await storage.read((tx) => tx.findProjectMember(project.id, owner.id)))?.role, 'owner');
    await f.expect(400, owner, 'POST', '/projects', { name: 'Forged', owner_id: outsider.id });
    await f.expect(200, old, 'GET', '/projects/' + oldProject.id);
    await f.expect(403, old, 'POST', '/projects/' + oldProject.id + '/invitations', { email: member.email, role: 'member' });
    // A verification record, even when email delivery is unavailable, remains the gate for shared access.
    await storage.write({ kind: 'project', ownerId: owner.id, projectId: project.id }, (tx) =>
      tx.addProjectMember({ projectId: project.id, userId: old.id, role: 'member', joinedAt: new Date().toISOString() }));
    await f.expect(404, old, 'GET', path);
    const disabled = new ProjectTeams(storage);
    await assert.rejects(disabled.claim(old.id, randomBytes(32).toString('base64url')), { status: 403 });
    await assert.rejects(disabled.invite(owner.id, project.id, outsider.email, 'member'), { status: 503 });

    const adminInvite = await f.join(owner, project, admin, 'admin');
    const memberInvite = await f.join(admin, project, member, 'member');
    const peer = await f.seed('peer-admin');
    const removable = await f.seed('removable');
    await f.join(owner, project, peer, 'admin');
    await f.join(owner, project, removable, 'member');
    await f.expect(403, admin, 'DELETE', path + '/members/' + peer.id);
    await f.expect(204, admin, 'DELETE', path + '/members/' + removable.id);
    await f.expect(404, removable, 'GET', path);
    const listed = await f.expect(200, admin, 'GET', '/projects');
    assert.deepEqual(new Map((await listed.json() as { projects: Project[] }).projects.map(({ id, role }) => [id, role])),
      new Map([[project.id, 'admin'], [adminProject.id, 'owner']]));

    for (const actor of [owner, admin, member]) {
      await f.expect(200, actor, 'GET', path);
      await f.expect(200, actor, 'GET', path + '/sprints');
      await f.expect(200, actor, 'GET', path + '/todos?sprintId=backlog');
      const list = await f.expect(200, actor, 'GET', path + '/members');
      assert.doesNotMatch(await list.text(), /password|@example|authorization/);
    }
    for (const actor of [outsider, old]) await f.expect(404, actor, 'GET', path + '/members');
    const unauth = await f.expect(401, null, 'GET', path + '/members');
    assert.equal(unauth.headers.get('cache-control'), 'no-store');
    await f.expect(403, owner, 'PATCH', path + '/members/' + owner.id, { role: 'member' });
    await f.expect(403, owner, 'DELETE', path + '/members/' + owner.id);
    await f.expect(400, owner, 'PATCH', path + '/members/' + member.id, { role: 'owner' });
    await f.expect(403, admin, 'PATCH', path + '/members/' + member.id, { role: 'admin' });
    await f.expect(403, member, 'DELETE', path + '/members/' + admin.id);
    await f.expect(403, member, 'PATCH', path, { name: 'Denied' });
    await f.expect(200, admin, 'PATCH', path, { name: '<Team> Revised' });
    await f.expect(403, admin, 'PATCH', path, { key: 'ADM' });
    await f.expect(200, owner, 'PATCH', path, { key: 'NEW' });
    await f.expect(403, admin, 'DELETE', path);
    await f.expect(403, member, 'DELETE', path);

    const backlog = await f.expect(201, member, 'POST', path + '/todos/bulk', { todos: [{ title: 'First task' }, { title: 'Second task' }] });
    const { todos } = await backlog.json() as { todos: Todo[] };
    const todo = '/todos/' + todos[0]!.id;
    await f.expect(200, member, 'PATCH', todo, { title: 'Edited task' });
    await f.expect(200, member, 'POST', todo + '/move', { position: 1 });
    await f.expect(403, member, 'DELETE', todo);
    await f.expect(404, outsider, 'GET', todo);
    await f.expect(404, member, 'PATCH', '/projects/' + adminProject.id, { name: 'Private' });

    await f.expect(403, member, 'POST', path + '/sprints', { name: 'Denied' });
    const foreignSprint = (await (await f.expect(201, admin, 'POST', '/projects/' + adminProject.id + '/sprints', {})).json() as { sprint: Sprint }).sprint;
    await f.expect(404, member, 'POST', todo + '/move', { sprintId: foreignSprint.id, position: 0 });
    await f.expect(404, member, 'POST', path + '/todos/bulk', { todos: [{ title: 'Foreign', sprintId: foreignSprint.id }] });
    await f.expect(404, member, 'GET', '/sprints/' + foreignSprint.id);
    const sprint = (await (await f.expect(201, admin, 'POST', path + '/sprints', {})).json() as { sprint: Sprint }).sprint;
    const cycle = '/sprints/' + sprint.id;
    await f.expect(200, admin, 'POST', cycle + '/start');
    await f.expect(200, member, 'POST', todo + '/move', { sprintId: sprint.id, position: 0 });
    await f.expect(200, member, 'GET', cycle + '/todos');
    await f.expect(403, member, 'POST', cycle + '/complete');
    const beforeDeniedSummary = f.ai.calls;
    await f.expect(403, member, 'POST', cycle + '/ai/summary');
    await f.expect(404, outsider, 'POST', cycle + '/ai/summary');
    assert.equal(f.ai.calls, beforeDeniedSummary);
    await f.expect(200, owner, 'POST', cycle + '/ai/summary');
    await f.expect(403, member, 'POST', cycle + '/ai/summary');
    assert.equal(f.ai.calls, beforeDeniedSummary + 1);
    const saved = await f.expect(200, member, 'GET', cycle);
    assert.match(await saved.text(), /Mock sprint summary/);
    assert.equal(f.ai.calls, beforeDeniedSummary + 1);
    for (const [method, endpoint, body] of [
      ['PATCH', cycle, { name: 'Denied' }],
      ['POST', cycle + '/start', undefined],
      ['DELETE', cycle, undefined],
    ] as const) await f.expect(403, member, method, endpoint, body);
    const inProgress = await f.expect(200, member, 'POST', path + '/ai/chat', {
      operation: 'standup', messages: [{ role: 'user', content: 'Write my daily stand-up' }],
    });
    assert.match(await inProgress.text(), /Yesterday.*Today.*Blockers/);
    const estimate = { operation: 'estimate', messages: [{ role: 'user', content: 'Estimate the story points for this todo. Edited task' }] };
    const suggestion = await f.expect(200, member, 'POST', path + '/ai/chat', estimate);
    assert.match(await suggestion.text(), /Estimate: 3/);
    const unchanged = await f.expect(200, member, 'GET', todo);
    assert.equal((await unchanged.json() as { todo: Todo }).todo.storyPoints, null);
    await f.expect(200, member, 'PATCH', todo, { storyPoints: 3 });
    await f.expect(404, member, 'POST', '/projects/' + adminProject.id + '/ai/chat', estimate);
    await f.expect(200, member, 'POST', path + '/ai/generate-todos', { prompt: 'Build mocks' });
    await f.expect(200, admin, 'POST', path + '/ai/generate-todos', { prompt: 'Build mocks' });
    await f.expect(403, member, 'POST', path + '/ai/plan-sprint', { capacity: 5 });
    const chat = { messages: [{ role: 'user', content: 'Give an update' }] };
    await f.expect(200, member, 'POST', path + '/ai/chat', chat);
    await f.expect(404, outsider, 'POST', path + '/ai/chat', chat);
    await f.expect(404, member, 'POST', '/projects/' + adminProject.id + '/ai/chat', chat);
    await f.expect(200, admin, 'POST', path + '/ai/plan-sprint', { capacity: 5 });
    await f.expect(200, owner, 'POST', path + '/ai/chat', { messages: [{ role: 'user', content: 'Give an update' }] });

    const pending = await f.invite(admin, project, 'pending@example.test', 'member');
    const another = await f.invite(owner, project, 'owner-invite@example.test', 'member');
    await f.expect(409, owner, 'POST', path + '/invitations', { email: 'PENDING@example.test', role: 'member' });
    await f.expect(409, owner, 'POST', path + '/invitations', { email: member.email, role: 'member' });
    await f.expect(403, admin, 'POST', path + '/invitations', { email: 'no@example.test', role: 'admin' });
    await f.expect(403, member, 'POST', path + '/invitations', { email: 'no@example.test', role: 'member' });
    assert.equal(await storage.read((tx) => tx.findUserByEmail('no@example.test')), undefined);
    await f.expect(403, member, 'GET', path + '/invitations');
    await f.expect(403, member, 'POST', path + '/invitations/' + pending.id + '/revoke');
    const adminList = await f.expect(200, admin, 'GET', path + '/invitations');
    assert.deepEqual((await adminList.json() as { invitations: Invitation[] }).invitations.map(({ id }) => id).sort(), [memberInvite.id, pending.id].sort());
    await f.expect(404, admin, 'POST', path + '/invitations/' + another.id + '/revoke');
    await f.expect(200, owner, 'POST', path + '/invitations/' + another.id + '/revoke');
    await f.worker.processOne();
    const { message, token: pendingToken } = f.received('/invitations/view');
    assert.equal(message.sender.email, config.sender.email);
    assert.equal(message.recipient.email, 'pending@example.test');
    assert.match(message.html, /&lt;Team&gt; Revised/);
    assert.match(message.text, /admin invited you.*member/);
    assert.match(message.text, /seven days/);
    await f.expect(404, outsider, 'POST', '/me/invitations/claim', { token: pendingToken });
    await f.expect(403, old, 'POST', '/me/invitations/claim', { token: pendingToken });
    await f.expect(404, outsider, 'POST', '/me/invitations/claim', { token: randomBytes(32).toString('base64url') });
    await f.expect(400, outsider, 'POST', '/me/invitations/claim', { token: pendingToken, role: 'owner' });
    await f.expect(404, outsider, 'POST', '/me/invitations/' + pending.id + '/accept');
    await f.expect(404, outsider, 'GET', '/me/invitations/claim');

    // The AI operation crosses an explicit provider barrier. Role demotion can commit while it waits.
    f.ai.pause = true;
    const summary = f.call(admin, 'POST', cycle + '/ai/summary');
    await withDeadline(f.ai.entered.ready);
    await f.expect(200, owner, 'PATCH', path + '/members/' + admin.id, { role: 'member' });
    await f.expect(200, owner, 'PATCH', path + '/members/' + admin.id, { role: 'admin' });
    f.ai.release.release();
    const blockedSummary = await withDeadline(summary);
    assert.equal(blockedSummary.status, 403);
    assert.doesNotMatch(await blockedSummary.text(), /Mock sprint summary|Team/);
    assert.equal((await storage.read((tx) => tx.findInvitation(pending.id)))?.status, 'revoked');
    await f.expect(200, owner, 'PATCH', path + '/members/' + admin.id, { role: 'member' });

    f.ai.entered = gate();
    f.ai.release = gate();
    const removedRequest = f.call(peer, 'POST', cycle + '/ai/summary');
    await withDeadline(f.ai.entered.ready);
    await f.expect(204, owner, 'DELETE', path + '/members/' + peer.id);
    f.ai.release.release();
    const blockedRemoved = await withDeadline(removedRequest);
    assert.equal(blockedRemoved.status, 404);
    assert.doesNotMatch(await blockedRemoved.text(), /Mock sprint summary|Team/);
    await f.expect(204, owner, 'DELETE', path + '/members/' + member.id);
    await f.expect(404, member, 'GET', path);
    await f.expect(404, member, 'GET', todo);
    await f.expect(409, member, 'POST', '/me/invitations/' + memberInvite.id + '/accept');
    await f.expect(409, admin, 'POST', '/me/invitations/' + adminInvite.id + '/accept');
    await f.expect(403, admin, 'DELETE', todo);
    await f.expect(204, owner, 'DELETE', todo);
    await f.expect(200, owner, 'POST', cycle + '/complete');
    await f.expect(204, owner, 'DELETE', path);
    await f.expect(404, admin, 'GET', path);
  } finally { await f.close(); }
}

async function invitationCases(storage: Storage) {
  const f = await fixture(storage);
  try {
    const owner = await f.seed('invite-owner');
    const existing = await f.seed('invite-existing');
    const other = await f.seed('invite-other');
    const project = await f.create(owner, 'Invite cases');
    const route = '/projects/' + project.id + '/invitations';
    const recipient = 'invite-new@example.test';
    const invitation = await f.invite(owner, project, recipient, 'member');
    assert.equal(await storage.read((tx) => tx.findUserByEmail(recipient)), undefined);
    await f.worker.processOne();
    const code = f.received('/invitations/view').token;
    await f.expect(404, existing, 'POST', '/me/invitations/claim', { token: code });

    const started = await f.expect(202, null, 'POST', '/auth/registration/start', { email: recipient });
    const { context } = await started.json() as { context: string };
    await f.registration.processOne();
    const signup = f.mock.messages.at(-1)?.text.match(/Verification code: ([0-9]{6})/)?.[1];
    assert.ok(signup);
    const confirm = await f.expect(200, null, 'POST', '/auth/registration/confirm', { email: recipient, code: signup, context });
    const { authorization } = await confirm.json() as { authorization: string };
    const complete = await f.expect(201, null, 'POST', '/auth/registration/complete', { name: 'New recipient', password, email: recipient, authorization, context });
    const account = await complete.json() as AuthResponse;
    const actor = { id: account.user.id, email: recipient, token: account.token };
    await f.claim(actor, code);
    await f.expect(404, actor, 'GET', '/projects/' + project.id);
    await f.expect(200, actor, 'GET', '/me/invitations');
    const legacy = await f.seed('legacy-otp', false);
    await f.invite(owner, project, legacy.email, 'member');
    await f.worker.processOne();
    const legacyInvitation = f.received('/invitations/view').token;
    await f.expect(403, legacy, 'POST', '/me/invitations/claim', { token: legacyInvitation });
    await f.expect(202, legacy, 'POST', '/auth/email-verification/resend', {});
    await f.verification.processOne();
    const verificationCode = f.mock.messages.at(-1)?.text.match(/Verification code: ([0-9]{6})/)?.[1];
    assert.ok(verificationCode);
    await f.expect(200, legacy, 'POST', '/auth/email-verification/confirm', { code: verificationCode });
    await f.claim(legacy, legacyInvitation);
    await f.expect(404, legacy, 'GET', '/projects/' + project.id);
    const accept = '/me/invitations/' + invitation.id + '/accept';
    async function race(one: () => Promise<Response>, two: () => Promise<Response>) {
      const firstEntered = gate(), secondAdmitted = gate(), release = gate();
      let writes = 0;
      f.setWrite((scope, run) => {
        if (scope.kind !== 'project') return storage.write(scope, run);
        const turn = ++writes;
        if (turn === 2) secondAdmitted.release();
        return storage.write(scope, async (tx) => {
          if (turn === 1) {
            firstEntered.release();
            await release.ready;
          }
          return run(tx);
        });
      });
      const first = one();
      try {
        await withDeadline(firstEntered.ready);
        const second = two();
        await withDeadline(secondAdmitted.ready);
        release.release();
        return await withDeadline(Promise.all([first, second]));
      } finally { release.release(); f.setWrite(); }
    }
    assert.deepEqual((await race(
      () => f.call(actor, 'POST', accept), () => f.call(actor, 'POST', accept),
    )).map(({ status }) => status), [200, 409]);
    await f.expect(200, actor, 'GET', '/projects/' + project.id);
    assert.deepEqual((await race(
      () => f.call(owner, 'DELETE', '/projects/' + project.id + '/members/' + actor.id),
      () => f.call(actor, 'POST', '/projects/' + project.id + '/todos', { title: 'Denied after removal' }),
    )).map(({ status }) => status), [204, 404]);
    const manager = await f.seed('manager');
    const adminRole = await f.join(owner, project, manager, 'admin');
    assert.equal(adminRole.role, 'admin');
    const offeredByManager = await f.invite(manager, project, other.email, 'member');
    await f.worker.processOne();
    await f.claim(other, f.received('/invitations/view').token);
    assert.deepEqual((await race(
      () => f.call(owner, 'DELETE', '/projects/' + project.id + '/members/' + manager.id),
      () => f.call(other, 'POST', '/me/invitations/' + offeredByManager.id + '/accept'),
    )).map(({ status }) => status), [204, 409]);
    assert.equal((await storage.read((tx) => tx.findInvitation(offeredByManager.id)))?.status, 'revoked');

    const operator = await f.seed('operator');
    await f.join(owner, project, operator, 'admin');
    const task = (await (await f.expect(201, owner, 'POST', '/projects/' + project.id + '/todos', { title: 'No stale delete' })).json() as { todo: Todo }).todo;
    assert.deepEqual((await race(
      () => f.call(owner, 'PATCH', '/projects/' + project.id + '/members/' + operator.id, { role: 'member' }),
      () => f.call(operator, 'DELETE', '/todos/' + task.id),
    )).map(({ status }) => status), [200, 403]);
    await f.expect(200, operator, 'GET', '/todos/' + task.id);

    const decline = await f.invite(owner, project, existing.email, 'member');
    await f.worker.processOne();
    await f.claim(existing, f.received('/invitations/view').token);
    assert.deepEqual((await race(
      () => f.call(existing, 'POST', '/me/invitations/' + decline.id + '/decline'),
      () => f.call(existing, 'POST', '/me/invitations/' + decline.id + '/accept'),
    )).map(({ status }) => status), [200, 409]);
    await f.expect(404, existing, 'GET', '/projects/' + project.id);
    await f.expect(409, existing, 'POST', '/me/invitations/' + decline.id + '/decline');
    await f.expect(404, other, 'POST', '/me/invitations/' + decline.id + '/decline');
    await f.expect(409, actor, 'POST', '/me/invitations/' + invitation.id + '/decline');
    await f.expect(409, actor, 'POST', '/me/invitations/' + invitation.id + '/accept');
    await f.expect(404, actor, 'GET', '/projects/' + project.id);
    await f.expect(400, existing, 'POST', '/me/invitations/claim', {});

    const revoked = await f.invite(owner, project, other.email, 'member');
    await f.worker.processOne();
    const revokedToken = f.received('/invitations/view').token;
    await f.claim(other, revokedToken);
    assert.deepEqual((await race(
      () => f.call(owner, 'POST', route + '/' + revoked.id + '/revoke'),
      () => f.call(other, 'POST', '/me/invitations/' + revoked.id + '/accept'),
    )).map(({ status }) => status), [200, 409]);
    await f.expect(404, other, 'POST', '/me/invitations/claim', { token: revokedToken });

    const expires = await f.invite(owner, project, existing.email, 'member');
    await f.worker.processOne();
    const oldToken = f.received('/invitations/view').token;
    await f.claim(existing, oldToken);
    f.advance(invitationTtl);
    await f.expect(404, existing, 'POST', '/me/invitations/claim', { token: oldToken });
    await f.expect(409, existing, 'POST', '/me/invitations/' + expires.id + '/accept');
    await f.invite(owner, project, existing.email, 'member');
    assert.equal((await storage.read((tx) => tx.findInvitation(expires.id)))?.status, 'expired');

    const ambiguous = await f.seed('ambiguous-recipient');
    for (const action of ['decline', 'accept'] as const) {
      const offer = await f.invite(owner, project, ambiguous.email, 'member');
      const beforeDelivery = f.mock.messages.length;
      while (await f.worker.processOne()) {
        if (f.mock.messages.slice(beforeDelivery).some(({ recipient }) => recipient.email === ambiguous.email)) break;
      }
      const delivered = f.received('/invitations/view');
      assert.equal(delivered.message.recipient.email, ambiguous.email);
      await f.claim(ambiguous, delivered.token);
      const endpoint = '/me/invitations/' + offer.id + '/' + action;
      let writes = 0;
      f.setWrite(async (scope, run) => {
        await storage.write(scope, run);
        writes++;
        throw new StorageError('COMMIT_UNKNOWN', 'Synthetic lost decision acknowledgment');
      });
      try {
        const response = await f.expect(500, ambiguous, 'POST', endpoint);
        assert.doesNotMatch(await response.text(), /Synthetic lost|tokenHash/);
        assert.equal(writes, 1);
      } finally { f.setWrite(); }
      const inbox = await (await f.expect(200, ambiguous, 'GET', '/me/invitations')).json() as { invitations: Invitation[] };
      assert.equal(inbox.invitations.some(({ id }) => id === offer.id), false);
      const list = await (await f.expect(200, ambiguous, 'GET', '/projects')).json() as { projects: Project[] };
      assert.equal(list.projects.find(({ id }) => id === project.id)?.role, action === 'accept' ? 'member' : undefined);
      assert.equal((await storage.read((tx) => tx.findInvitation(offer.id)))?.status, action === 'accept' ? 'accepted' : 'declined');
    }

    const limited = await Promise.all(Array.from({ length: 31 }, () =>
      f.call(existing, 'POST', '/me/invitations/claim', { token: oldToken })));
    assert.ok(limited.some((reply) => reply.status === 429));
  } finally { await f.close(); }
}

async function deliveryCases(t: TestContext, storage: Storage) {
  const f = await fixture(storage);
  const mute = t.mock.method(console, 'error', () => {});
  try {
    const owner = await f.seed('delivery-owner');
    const project = await f.create(owner, 'Deliveries');
    const route = '/projects/' + project.id + '/invitations';
    const entered = gate(), release = gate();
    let writes = 0;
    f.setWrite((scope, run) => storage.write(scope, async (tx) => {
      const value = await run(tx);
      if (++writes === 1) { entered.release(); await release.ready; }
      return value;
    }));
    const queued = f.invite(owner, project, 'commit@example.test', 'member');
    try {
      await withDeadline(entered.ready);
      assert.equal(await f.worker.processOne(), false);
      assert.equal(f.mock.messages.length, 0);
    } finally { release.release(); }
    await queued;
    f.setWrite();
    await f.worker.processOne();
    assert.equal(f.mock.messages.length, 1);

    f.setWrite((scope, run) => storage.write(scope, (tx) => run({ ...tx,
      async saveInvitationDelivery() { throw new Error('injected outbox persistence failure'); },
    })));
    await f.expect(500, owner, 'POST', route, { email: 'rollback@example.test', role: 'member' });
    f.setWrite();
    assert.equal(await f.worker.processOne(), false);
    assert.equal((await storage.read((tx) => tx.listProjectInvitations(project.id))).some((row) => row.email === 'rollback@example.test'), false);

    let admission = 0;
    f.setWrite((scope, run) => {
      if (++admission === 2) throw new Error('injected failure admitting email');
      return storage.write(scope, run);
    });
    const dormant = await f.invite(owner, project, 'admission@example.test', 'member');
    f.setWrite();
    assert.equal(admission, 1, 'The request must not depend on a second storage write');
    assert.equal((await storage.read((tx) => tx.findInvitation(dormant.id)))?.status, 'pending');
    const discovered = gate();
    const afterRestart = new MockEmailProvider(async () => { discovered.release(); });
    const startupDelivery = createInvitationOutbox(storage, new EmailService(afterRestart, 200), config, f.now);
    try {
      startupDelivery.start();
      await withDeadline(discovered.ready);
      await startupDelivery.processOne();
      assert.equal(afterRestart.messages[0]?.recipient.email, 'admission@example.test');
      assert.equal((await storage.read((tx) => tx.findInvitationDelivery(dormant.id)))?.delivery_status, 'sent');
      assert.equal((await storage.read((tx) => tx.listProjectInvitations(project.id)))
        .filter((row) => row.email === 'admission@example.test').length, 1);
    } finally { await startupDelivery.close(); }

    const revoked = await f.invite(owner, project, 'revoked@example.test', 'member');
    await f.expect(200, owner, 'POST', route + '/' + revoked.id + '/revoke');
    assert.equal(await f.worker.processOne(), false);
    const permanent = await f.invite(owner, project, 'permanent@example.test', 'member');
    f.failure('permanent');
    await f.worker.processOne();
    assert.equal((await storage.read((tx) => tx.findInvitationDelivery(permanent.id)))?.delivery_status, 'failed');
    assert.equal((await storage.read((tx) => tx.findInvitationDelivery(permanent.id)))?.attempts, 1);
    assert.equal(await f.worker.processOne(), false);
    const failed = await f.invite(owner, project, 'fails@example.test', 'member');
    f.failure('temporary');
    for (const interval of [10_000, 30_000, 90_000]) {
      assert.equal(await f.worker.processOne(), true);
      assert.equal(await f.worker.processOne(), false);
      f.advance(interval);
    }
    const final = await storage.read((tx) => tx.findInvitationDelivery(failed.id));
    assert.equal(final?.attempts, 3);
    assert.equal(final?.delivery_status, 'failed');
    assert.equal(final?.sealed_token, null);
    assert.equal((await storage.read((tx) => tx.findInvitation(failed.id)))?.status, 'pending');

    const unknown = await f.invite(owner, project, 'timeout@example.test', 'member');
    f.failure('timeout');
    await f.worker.processOne();
    assert.equal((await storage.read((tx) => tx.findInvitationDelivery(unknown.id)))?.delivery_status, 'unknown');
    assert.equal(await f.worker.processOne(), false);

    f.failure();
    const recovered = await f.invite(owner, project, 'recover@example.test', 'member');
    await storage.write({ kind: 'project', ownerId: owner.id, projectId: project.id }, async (tx) => {
      const row = await tx.findInvitationDelivery(recovered.id);
      assert.ok(row);
      // Simulate the durable M3.2 row left behind by a crash before admission.
      await tx.saveInvitationDelivery({ ...row, next_attempt_at: row.expires_at });
    });
    f.advance(1);
    await f.invite(owner, project, 'queued-after-legacy@example.test', 'member');
    const recoveredMock = new MockEmailProvider();
    const resumed = createInvitationOutbox(storage, new EmailService(recoveredMock, 200), config, f.now);
    try {
      assert.equal(await resumed.processOne(), true);
      assert.equal(recoveredMock.messages[0]?.recipient.email, 'recover@example.test');
      assert.equal((await storage.read((tx) => tx.findInvitationDelivery(recovered.id)))?.delivery_status, 'sent');
      assert.equal(await resumed.processOne(), true);
      assert.equal(recoveredMock.messages[1]?.recipient.email, 'queued-after-legacy@example.test');
    } finally { await resumed.close(); }
    await f.invite(owner, project, 'shutdown@example.test', 'member');
    const hold = f.holdDelivery();
    const sending = f.worker.processOne();
    await withDeadline(hold.entered.ready);
    let stopped = false;
    const stopping = f.worker.close().then(() => { stopped = true; });
    await Promise.resolve();
    assert.equal(stopped, false);
    hold.release.release();
    await withDeadline(Promise.all([sending, stopping]));
  } finally { mute.mock.restore(); await f.close(); }
}

async function workerRecovery(_t: TestContext, storage: Storage) {
  const f = await fixture(storage);
  const providerEntered = gate(), releaseProvider = gate(), firstScan = gate(), releaseScans = gate();
  const concurrent = new MockEmailProvider(async () => { providerEntered.release(); await releaseProvider.ready; });
  const email = new EmailService(concurrent, 2_000);
  let scans = 0;
  const simultaneous: Storage = {
    write: (scope, run) => storage.write(scope, run), close: () => storage.close(),
    async read(run) {
      const scan = ++scans;
      const result = await storage.read(run);
      if (scan <= 2) {
        if (scan === 2) firstScan.release();
        await releaseScans.ready;
      }
      return result;
    },
  };
  const first = createInvitationOutbox(simultaneous, email, config, f.now);
  const second = createInvitationOutbox(simultaneous, email, config, f.now);
  try {
    const owner = await f.seed('workers-owner');
    const project = await f.create(owner, 'Concurrent workers');
    const queued = await f.invite(owner, project, 'concurrent@example.test', 'member');
    const jobs = Promise.all([first.processOne(), second.processOne()]);
    try {
      await withDeadline(firstScan.ready);
      releaseScans.release();
      await withDeadline(providerEntered.ready);
      assert.equal((await storage.read((tx) => tx.findInvitationDelivery(queued.id)))?.attempts, 1);
    } finally { releaseScans.release(); releaseProvider.release(); await withDeadline(jobs); }
    assert.equal(concurrent.messages.length, 1);

    const abandoned = await f.invite(owner, project, 'lease-lost@example.test', 'member');
    await storage.write({ kind: 'project', ownerId: owner.id, projectId: project.id }, async (tx) => {
      const row = await tx.findInvitationDelivery(abandoned.id);
      assert.ok(row);
      await tx.saveInvitationDelivery({ ...row, delivery_status: 'sending', attempts: 1, lease_until: f.now() + 1 });
    });
    f.advance(2);
    assert.equal(await f.worker.processOne(), true);
    const quarantined = await storage.read((tx) => tx.findInvitationDelivery(abandoned.id));
    assert.equal(quarantined?.delivery_status, 'unknown');
    assert.equal(quarantined?.sealed_token, null);
    assert.equal(await f.worker.processOne(), false);
    assert.equal(f.mock.messages.length, 0);

    // Scan, preflight and hydration failures all happen before contacting the provider.
    for (const failRead of [1, 3, 4]) {
      const row = await f.invite(owner, project, 'read-' + failRead + '@example.test', 'member');
      let reads = 0;
      const faulty: Storage = {
        write: (scope, run) => storage.write(scope, run), close: () => storage.close(),
        read(run) {
          if (++reads === failRead) return Promise.reject(new Error('injected temporary storage disconnect'));
          return storage.read(run);
        },
      };
      const mock = new MockEmailProvider();
      const worker = createInvitationOutbox(faulty, new EmailService(mock, 200), config, f.now);
      try {
        if (failRead === 1) await assert.rejects(worker.processOne(), /temporary storage disconnect/);
        else assert.equal(await worker.processOne(), true);
        assert.equal(mock.messages.length, 0);
        const pending = await storage.read((tx) => tx.findInvitationDelivery(row.id));
        assert.equal(pending?.delivery_status, 'pending');
        assert.ok(pending?.sealed_token);
        if (failRead !== 1) {
          assert.equal(await worker.processOne(), false);
          f.advance(10_000);
        }
        assert.equal(await worker.processOne(), true);
        assert.equal(mock.messages.length, 1);
      } finally { await worker.close(); }
    }
  } finally { await Promise.all([first.close(), second.close(), f.close()]); }
}

async function staleDelivery(_t: TestContext, storage: Storage) {
  const f = await fixture(storage);
  try {
    const [owner, recipient, rejected, admin] = await Promise.all([f.seed('stale-owner'), f.seed('stale-recipient'),
      f.seed('stale-rejected'), f.seed('stale-admin')]);
    const project = await f.create(owner, 'Stale delivery');
    const manager = '/projects/' + project.id + '/invitations/';
    for (const [actor, action] of [[recipient, 'accept'], [rejected, 'decline']] as const) {
      const row = await f.invite(owner, project, actor.email, 'member');
      const token = await storage.read(async (tx) => {
        const [invite, delivery] = await Promise.all([tx.findInvitation(row.id), tx.findInvitationDelivery(row.id)]);
        assert.ok(invite && delivery?.sealed_token, 'Sealed challenge is missing');
        return unseal(delivery.sealed_token, config.encryptionKey, inviteBinding(invite));
      });
      await f.claim(actor, token);
      await f.expect(200, actor, 'POST', '/me/invitations/' + row.id + '/' + action);
      assert.equal((await storage.read((tx) => tx.findInvitationDelivery(row.id)))?.sealed_token, null);
    }
    assert.equal(await f.worker.processOne(), false);
    assert.equal(f.mock.messages.length, 0);

    const expired = await f.invite(owner, project, 'expired@example.test', 'member');
    f.advance(invitationTtl);
    await f.worker.processOne();
    assert.equal((await storage.read((tx) => tx.findInvitation(expired.id)))?.status, 'expired');
    assert.equal((await storage.read((tx) => tx.findInvitationDelivery(expired.id)))?.sealed_token, null);
    assert.equal(f.mock.messages.length, 0);

    await f.join(owner, project, admin, 'admin');
    const lost = await f.invite(admin, project, 'ineligible@example.test', 'member');
    await storage.write({ kind: 'project', ownerId: owner.id, projectId: project.id },
      (tx) => tx.setProjectMemberRole(project.id, admin.id, 'member'));
    await f.worker.processOne();
    assert.equal((await storage.read((tx) => tx.findInvitationDelivery(lost.id)))?.delivery_status, 'closed');
    assert.equal(f.mock.messages.length, 1);

    const revoked = await f.invite(owner, project, rejected.email, 'member');
    const hold = f.holdDelivery();
    const sending = f.worker.processOne();
    try {
      await withDeadline(hold.entered.ready);
      await f.expect(200, owner, 'POST', manager + revoked.id + '/revoke');
    } finally { hold.release.release(); await withDeadline(sending); }
    const { token } = f.received('/invitations/view');
    const stale = await f.expect(404, rejected, 'POST', '/me/invitations/claim', { token });
    const response = await stale.text();
    assert.equal(response.includes(token) || response.includes('sealed_token'), false);
    assert.equal((await storage.read((tx) => tx.findInvitationDelivery(revoked.id)))?.delivery_status, 'closed');
    await f.expect(404, rejected, 'GET', '/projects/' + project.id);
  } finally { await f.close(); }
}

async function uncertainInvitation(t: TestContext, storage: Storage, arm: () => void, reopen: () => Promise<Storage>) {
  const f = await fixture(storage);
  const mute = t.mock.method(console, 'error', () => {});
  const email = 'reconciled@example.test';
  let project: Project;
  try {
    const owner = await f.seed('fenced-invite-owner');
    project = await f.create(owner, 'Unknown invitation commit');
    let callbacks = 0;
    f.setWrite((scope, run) => storage.write(scope, (tx) => { callbacks++; return run(tx); }));
    arm();
    const result = await f.expect(500, owner, 'POST', '/projects/' + project.id + '/invitations', { email, role: 'member' });
    assert.doesNotMatch(await result.text(), /sealed_token|tokenHash|COMMIT_UNKNOWN/);
    assert.equal(callbacks, 1);
    await assert.rejects(storage.write({ kind: 'project', ownerId: owner.id, projectId: project.id },
      async () => assert.fail('Fenced transaction admitted a callback')), { code: 'COMMIT_UNKNOWN' });
    const worked = await f.worker.processOne().catch((error: unknown) => {
      assert.ok(error instanceof StorageError && error.code === 'COMMIT_UNKNOWN');
      return false;
    });
    assert.equal(worked, false);
    assert.equal(f.mock.messages.length, 0);
  } finally { mute.mock.restore(); await f.close(); }
  await storage.close();
  const recovered = await reopen();
  const mock = new MockEmailProvider();
  const worker = createInvitationOutbox(recovered, new EmailService(mock, 200), config, f.now);
  try {
    const committed = await recovered.read(async (tx) => {
      const records = (await tx.listProjectInvitations(project.id)).filter((row) => row.email === email);
      assert.equal(records.length, 1);
      const delivery = await tx.findInvitationDelivery(records[0]!.id);
      assert.equal(delivery?.delivery_status, 'pending');
      return records[0]!;
    });
    assert.equal(await worker.processOne(), true);
    assert.equal(await worker.processOne(), false);
    assert.equal(mock.messages.length, 1);
    assert.equal(mock.messages[0]?.recipient.email, email);
    assert.equal((await recovered.read((tx) => tx.findInvitationDelivery(committed.id)))?.delivery_status, 'sent');
  } finally { await worker.close(); await recovered.close(); }
}

test('legacy JSON only derives owners when the membership collection is absent', async (t) => {
  const { file, stores } = await testFile(t);
  const legacy = { users: [originalOwner], projects: [originalProject], sprints: [], todos: [] };
  assert.equal(parseJsonData(JSON.stringify(legacy)).projectMembers, undefined);
  assert.throws(() => parseJsonData(JSON.stringify({ ...legacy, projectMembers: [] })), /project memberships/);
  const { writeFile } = await import('node:fs/promises');
  const { openJsonStorage } = await import('../db/json-storage.js');
  await writeFile(file, JSON.stringify(legacy), { flag: 'wx' });
  const storage = await openJsonStorage(file);
  stores.add(storage);
  assert.equal((await storage.read((tx) => tx.findProjectMember(originalProject.id, originalOwner.id)))?.role, 'owner');
  await storage.write({ kind: 'owner', ownerId: originalOwner.id }, (tx) =>
    tx.insertProject({ ...originalProject, id: 'legacy-new-project', key: 'NEW' }));
  assert.equal((await storage.read((tx) => tx.findProjectMember('legacy-new-project', originalOwner.id)))?.role, 'owner');
});

test('project teams on temporary JSON', async (t) => {
  for (const [name, run] of [
    ['role matrix, shared projects, isolation and AI race', matrix],
    ['verified signup, invite lifecycle and deterministic races', (_t: TestContext, storage: Storage) => invitationCases(storage)],
    ['outbox commit gates, recovery, timeout and shutdown', deliveryCases],
    ['independent workers, lease loss, and storage disconnect recovery', workerRecovery],
    ['terminal invitations and concurrent revoke suppress stale delivery', staleDelivery],
  ] as const) {
    await t.test(name, async (child) => {
      const { file, stores } = await testFile(child);
      const storage = await initializeJsonStorage(file);
      stores.add(storage);
      await run(child, storage);
    });
  }
});

test('JSON invitation acknowledgment loss stops delivery until storage is reconciled', async (t) => {
  const { file, stores } = await testFile(t);
  let armed = false;
  const storage = await initializeJsonStorage(file, {
    async replace(from, to) {
      await rename(from, to);
      if (armed) throw new Error('injected loss of JSON replacement acknowledgement');
    },
  });
  stores.add(storage);
  await uncertainInvitation(t, storage, () => { armed = true; }, async () => {
    const disk = parseJsonData(await readFile(file, 'utf8'));
    const invite = disk.projectInvitations?.find((row) => row.email === 'reconciled@example.test');
    assert.ok(invite && disk.invitationDeliveries?.some((row) => row.invitation_id === invite.id));
    return openJsonStorage(file);
  });
});

test('project teams on isolated PostgreSQL 17', { skip: process.env.M32_JSON_ONLY === '1' }, async (t) => {
  const db = readPostgresTestConfig();
  const pool = createPostgresPool(db);
  const role = 'kanbot_m2_app';
  const appPool = () => new Pool({ ...db, options: '-c role=' + role + ' -c statement_timeout=15000' });
  const otpProfile = (await readMigrations()).slice(0, 7);
  const migrations = otpProfile.slice(0, 5);
  try {
    for (const [name, run] of [
      ['role matrix, shared projects, isolation and AI race', matrix],
      ['verified signup, invite lifecycle and deterministic races', (_t: TestContext, storage: Storage) => invitationCases(storage)],
      ['outbox commit gates, recovery, timeout and shutdown', deliveryCases],
      ['independent workers, lease loss, and storage disconnect recovery', workerRecovery],
      ['terminal invitations and concurrent revoke suppress stale delivery', staleDelivery],
    ] as const) {
      await t.test(name, async (child) => withPostgresTestSchema(pool, db, async (target) => {
        assert.deepEqual(await migrateTestSchema(target, migrations.slice(0, 4)), [1, 2, 3, 4]);
        const schema = '"' + target.name + '"';
        await withPostgresClient(pool, async (client) => {
          await client.query('GRANT USAGE ON SCHEMA ' + schema + ' TO ' + role);
          await client.query('GRANT SELECT ON ' + ['schema_migrations', 'users', 'projects', 'sprints', 'todos']
            .map((table) => schema + '.' + table).join(', ') + ' TO ' + role);
          await client.query('GRANT INSERT ON ' + schema + '.users TO ' + role);
          await client.query('GRANT INSERT, UPDATE, DELETE ON ' + ['projects', 'sprints', 'todos']
            .map((table) => schema + '.' + table).join(', ') + ' TO ' + role);
          await grantProjectMembersPrivileges(client, target.name, role);
          await grantEmailVerificationPrivileges(client, target.name, role);
          await grantRegistrationPrivileges(client, target.name, role);
        });
        const checker = appPool();
        try {
          await assert.rejects(verifyProjectTeamsReadiness(checker, target.name, testDatabaseName), { code: 'POSTGRES_MIGRATION_HISTORY' });
          assert.deepEqual(await migrateTestSchema(target, migrations), [5]);
          assert.deepEqual(await migrateTestSchema(target, migrations), []);
          await assert.rejects(verifyProjectTeamsReadiness(checker, target.name, testDatabaseName), { code: 'POSTGRES_SCHEMA_INCOMPLETE' });
          await withPostgresClient(pool, (client) => grantInvitationDeliveryPrivileges(client, target.name, role));
          await verifyProjectTeamsReadiness(checker, target.name, testDatabaseName);
          assert.deepEqual((await pool.query('SELECT version,filename,checksum FROM ' + schema + '.schema_migrations ORDER BY version')).rows,
            migrationManifest(migrations).map(({ version, filename, checksum }) => ({ version, filename, checksum })));
          await assert.rejects(checker.query('DELETE FROM ' + schema + '.project_invitation_deliveries'), { code: '42501' });
        } finally { await checker.end(); }
        assert.deepEqual(await migrateTestSchema(target, otpProfile), [6, 7]);
        await withPostgresClient(pool, async (client) => {
          await grantRegistrationPrivileges(client, target.name, role, 'context');
          await grantEmailVerificationPrivileges(client, target.name, role, true);
        });
        const storage = createPostgresStorage(appPool(), target.name, { ownerMembership: true });
        try {
          await run(child, storage);
          if (run === deliveryCases) {
            const faultyPool = appPool();
            let armed = false;
            const instrumented = new WeakSet<PoolClient>();
            faultyPool.on('acquire', (client: PoolClient) => {
              if (instrumented.has(client)) return;
              instrumented.add(client);
              let inserted = false;
              const query = client.query;
              child.mock.method(client, 'query', (...args: unknown[]) => {
                if (armed && String(args[0]).startsWith('INSERT INTO ' + schema + '.project_invitations ')) inserted = true;
                if (armed && inserted && args[0] === 'COMMIT') {
                  armed = false;
                  return Promise.resolve(Reflect.apply(query, client, args)).then(() => {
                    throw new Error('injected loss of PostgreSQL COMMIT acknowledgement');
                  });
                }
                return Reflect.apply(query, client, args);
              });
            });
            const faulty = createPostgresStorage(faultyPool, target.name, { ownerMembership: true });
            try {
              await uncertainInvitation(child, faulty, () => { armed = true; }, async () => {
                const stored = await pool.query('SELECT count(*)::int AS total FROM ' + schema + '.project_invitations i JOIN ' +
                  schema + '.project_invitation_deliveries d ON d.invitation_id=i.id WHERE i.email_normalized=$1', ['reconciled@example.test']);
                assert.equal(stored.rows[0]?.total, 1);
                return createPostgresStorage(appPool(), target.name, { ownerMembership: true });
              });
            } finally { await faulty.close(); }
          }
          if (run === matrix) {
            const updates = { EMAIL_OTP_KEY: config.otpKey.toString('base64url'), EMAIL_PROVIDER: 'mock', EMAIL_FROM_ADDRESS: config.sender.email,
              EMAIL_OUTBOX_KEY: config.encryptionKey.toString('base64url'), APP_PUBLIC_URL: config.publicUrl.href };
            const before = Object.fromEntries(Object.keys(updates).map((key) => [key, process.env[key]]));
            Object.assign(process.env, updates);
            const { prepareApplication } = await import('../composition.js');
            const inbox = new MockEmailProvider();
            const runtime = runApplication(() => prepareApplication({ storage: 'postgres', postgresTest: target,
              testEmailProvider: inbox, listen: { host: '127.0.0.1', port: 0 } }));
            try {
              const address = (await runtime.ready)?.address();
              assert.ok(address && typeof address === 'object');
              const base = 'http://127.0.0.1:' + address.port + '/api';
              const post = (route: string, value: unknown, token?: string) => fetch(base + route, { method: 'POST',
                headers: { 'content-type': 'application/json', ...(token && { authorization: 'Bearer ' + token }) },
                body: JSON.stringify(value) });
              const login = await post('/auth/login', { email: 'admin@example.test', password });
              assert.equal(login.status, 200);
              const { token } = await login.json() as AuthResponse;
              const projects = await fetch(base + '/projects', { headers: { authorization: 'Bearer ' + token } });
              assert.equal(projects.status, 200);
              const { projects: [own] } = await projects.json() as { projects: Project[] };
              assert.ok(own && own.role === 'owner');
              assert.equal((await post('/projects/' + own.id + '/invitations', { email: 'composition-recipient@example.test', role: 'member' }, token)).status, 201);
              await withDeadline((async () => {
                for (let i = 0; i < 80 && !inbox.messages.length; i++) await delay(20);
              })());
              assert.equal(inbox.messages[0]?.recipient.email, 'composition-recipient@example.test');
            } finally {
              try { await runtime.shutdown(); } finally {
                for (const [key, value] of Object.entries(before)) {
                  if (value === undefined) delete process.env[key];
                  else process.env[key] = value;
                }
              }
            }
          }
        } finally { await storage.close(); }
      }, () => true, appPool));
    }
  } finally { await pool.end(); }
});
