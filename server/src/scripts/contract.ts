/**
 * HTTP API contract tests.
 *
 * What this checks: the observable behaviour of the Kanbot API (status codes, response
 * shapes, ordering, counters, ownership, cascades, snapshots, date formats) that any
 * storage backend has to keep. The real Express app runs in-process against a throwaway
 * database and the mock AI. It never touches ./data, and the temporary folder it
 * creates is deleted when the run ends.   npm run contract
 *
 * What this does NOT check (planned for later phases): the storage layer's own interface,
 * database constraints, transactions and rollback, concurrency, connection failures, or
 * that data survives a restart.
 *
 * Backends: STORAGE=json (default). STORAGE=postgres is only prepared: its safety checks
 * run today, but the backend itself arrives in Phase 3. Only setup() is backend-specific.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

const STORAGE = (process.env.STORAGE ?? 'json').trim().toLowerCase();

// ── SETUP / TEARDOWN (the only storage-specific part) ───────────────────
type Backend = { base: string; stop: () => Promise<void> };

/** The temporary folder created by setup(); removed in the final cleanup, whatever the outcome. */
let tempDir: string | undefined;

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/** Refuses anything that is not clearly a database dedicated to tests. Pure: connects to nothing. */
function assertSafeTestDatabase(e: NodeJS.ProcessEnv) {
  const raw = e.TEST_DATABASE_URL?.trim();
  if (!raw) throw new Error('TEST_DATABASE_URL is required for STORAGE=postgres (there is no fallback to DATABASE_URL).');
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('TEST_DATABASE_URL is not a valid URL.');
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    throw new Error('TEST_DATABASE_URL must start with postgres:// or postgresql://');
  }
  const dbName = decodeURIComponent(url.pathname.replace(/^\//, ''));
  const host = url.hostname.toLowerCase();
  if (!/(^|[_-])test$/i.test(dbName)) {
    throw new Error(`Refusing to run: database name "${dbName}" must end with "_test" or "-test" (or be "test").`);
  }
  if (/prod/i.test(dbName) || /prod/i.test(host)) {
    throw new Error('Refusing to run: the database name or host looks like production.');
  }
  const main = e.DATABASE_URL?.trim();
  if (main) {
    let same = main === raw;
    try {
      const m = new URL(main);
      same ||=
        m.hostname.toLowerCase() === host &&
        (m.port || '5432') === (url.port || '5432') &&
        decodeURIComponent(m.pathname.replace(/^\//, '')) === dbName;
    } catch {
      // DATABASE_URL is not a URL: only the exact-string comparison above applies
    }
    if (same) throw new Error('Refusing to run: TEST_DATABASE_URL points to the same database as DATABASE_URL.');
  }
  if (!LOCAL_HOSTS.has(host) && e.ALLOW_REMOTE_TEST_DB !== '1') {
    throw new Error(
      `Refusing to run: host "${host}" is not local. Set ALLOW_REMOTE_TEST_DB=1 only for a database that exists solely for tests.`,
    );
  }
}

/** Stops listening and drops open connections. Safe to call on a server that is not listening. */
function closeServer(server: Server): Promise<void> {
  return new Promise<void>((done) => {
    if (!server.listening) return done();
    server.close(() => done());
    server.closeAllConnections();
  });
}

/** Deletes only the folder this script created: a direct child of the OS temp dir named kanbot-contract-*. */
function removeTempDir(dir: string) {
  const target = resolve(dir);
  if (dirname(target) !== resolve(tmpdir()) || !basename(target).startsWith('kanbot-contract-')) {
    throw new Error(`Refusing to delete "${target}": it is not a folder created by this script.`);
  }
  rmSync(target, { recursive: true, force: true });
}

async function setup(): Promise<Backend> {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('Refusing to run the contract tests with NODE_ENV=production.');
  }
  if (STORAGE === 'postgres') {
    assertSafeTestDatabase(process.env);
    throw new Error('STORAGE=postgres passed the safety checks, but the PostgreSQL backend does not exist yet (Phase 3).');
  }
  if (STORAGE !== 'json') {
    throw new Error(`Unknown STORAGE "${STORAGE}". Use "json" (or "postgres" from Phase 3).`);
  }

  // JSON backend: a brand-new temporary folder and file, never ./data/db.json
  tempDir = mkdtempSync(join(tmpdir(), 'kanbot-contract-'));
  const file = join(tempDir, 'db.json');
  process.env.DATA_FILE = file;
  process.env.NODE_ENV = 'test';
  process.env.AI_API_KEY = ''; // always the mock assistant
  delete process.env.DATABASE_URL; // nothing in this process may reach a real database

  // prove the app will really use the temporary file and the mock AI
  const { env } = await import('../config/env.js');
  assert.equal(resolve(env.DATA_FILE), resolve(file), 'the app would not use the temporary database file');
  assert.equal(env.aiEnabled, false, 'the real AI provider must never be called by the tests');

  const { db } = await import('../db/store.js');
  const { createApp } = await import('../app.js');
  const server = createApp().listen(0);
  try {
    await new Promise<void>((done, reject) => {
      server.once('listening', () => done());
      server.once('error', reject);
    });
    return {
      base: `http://localhost:${(server.address() as AddressInfo).port}/api`,
      stop: async () => {
        await closeServer(server);
        await db.flush(); // let any pending write finish before the folder is deleted
      },
    };
  } catch (err) {
    await closeServer(server); // initialisation failed after the server was created: do not leave it open
    throw err;
  }
}
// ────────────────────────────────────────────────────────────────────────

let base = '';

/* eslint-disable @typescript-eslint/no-explicit-any */
type Res = { status: number; json: any };
let token = '';

async function call(method: string, path: string, body?: unknown, tokenOverride: string = token): Promise<Res> {
  const res = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(tokenOverride ? { Authorization: `Bearer ${tokenOverride}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

// ── helpers ─────────────────────────────────────────────────────────────
const sorted = (a: string[]) => [...a].sort();
const keys = (o: object) => Object.keys(o).sort();
const ks = (todos: any[]) => todos.map((t) => t.key);
const orders = (todos: any[]) => todos.map((t) => t.order);
const range = (n: number) => Array.from({ length: n }, (_, i) => i);

const ok = (r: Res, status = 200) => {
  assert.equal(r.status, status, `expected ${status}, got ${r.status}: ${JSON.stringify(r.json)}`);
  return r.json;
};
const fail = (r: Res, status: number, code: string, field?: string) => {
  assert.equal(r.status, status, `expected ${status}, got ${r.status}: ${JSON.stringify(r.json)}`);
  assert.deepEqual(keys(r.json), ['error']);
  assert.equal(r.json.error.code, code);
  if (field) {
    assert.ok(
      r.json.error.details?.some((d: { path: string }) => d.path === field),
      `no error detail for "${field}": ${JSON.stringify(r.json)}`,
    );
  }
  return r.json.error as { code: string; message: string };
};

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const USER_KEYS = sorted(['id', 'name', 'email', 'createdAt']);
const PROJECT_KEYS = sorted(['id', 'name', 'key', 'description', 'createdAt', 'updatedAt', 'stats']);
const TODO_KEYS = sorted([
  'id', 'projectId', 'sprintId', 'key', 'title', 'description', 'type', 'status',
  'priority', 'storyPoints', 'labels', 'dueDate', 'order', 'createdAt', 'updatedAt', 'completedAt',
]);
const SPRINT_KEYS = sorted([
  'id', 'projectId', 'name', 'goal', 'startDate', 'endDate', 'status', 'startedAt',
  'completedAt', 'completedStats', 'summary', 'stats', 'createdAt', 'updatedAt',
]);
const STATS_KEYS = sorted(['totalTodos', 'doneTodos', 'totalPoints', 'donePoints', 'byStatus']);
const STATUSES = sorted(['todo', 'in_progress', 'in_review', 'done']);

const stats = (
  totalTodos: number,
  doneTodos: number,
  totalPoints: number,
  donePoints: number,
  byStatus: Partial<Record<'todo' | 'in_progress' | 'in_review' | 'done', number>>,
) => ({
  totalTodos,
  doneTodos,
  totalPoints,
  donePoints,
  byStatus: { todo: 0, in_progress: 0, in_review: 0, done: 0, ...byStatus },
});

function checkTodo(t: any) {
  assert.deepEqual(keys(t), TODO_KEYS);
  assert.match(t.createdAt, ISO);
  assert.match(t.updatedAt, ISO);
  assert.ok(t.completedAt === null || ISO.test(t.completedAt), `bad completedAt ${t.completedAt}`);
  assert.ok(t.dueDate === null || DAY.test(t.dueDate), `bad dueDate ${t.dueDate}`);
  assert.ok(Array.isArray(t.labels));
}

function checkSprint(s: any) {
  assert.deepEqual(keys(s), SPRINT_KEYS);
  assert.deepEqual(keys(s.stats), STATS_KEYS);
  assert.deepEqual(keys(s.stats.byStatus), STATUSES);
  assert.match(s.createdAt, ISO);
  assert.match(s.updatedAt, ISO);
  for (const f of ['startedAt', 'completedAt']) assert.ok(s[f] === null || ISO.test(s[f]), `bad ${f}`);
  for (const f of ['startDate', 'endDate']) assert.ok(s[f] === null || DAY.test(s[f]), `bad ${f}`);
}

let tokenA = '';
let P = ''; // main project
let O = ''; // second project of the same user
let S1 = '';
let S2 = '';
const ids = new Map<string, string>(); // todo key → id
const idOf = (key: string) => {
  const id = ids.get(key);
  assert.ok(id, `unknown todo ${key}`);
  return id;
};

async function addTodo(body: object, projectId = P) {
  const todo = ok(await call('POST', `/projects/${projectId}/todos`, body), 201).todo;
  checkTodo(todo);
  ids.set(todo.key, todo.id);
  return todo;
}
const list = async (q = '') => ok(await call('GET', `/projects/${P}/todos${q}`)).todos as any[];
const backlog = () => list('?sprintId=backlog');
async function board(sprintId: string) {
  const b = ok(await call('GET', `/sprints/${sprintId}/todos`));
  assert.deepEqual(keys(b), ['columns', 'sprint']);
  assert.deepEqual(keys(b.columns), STATUSES);
  checkSprint(b.sprint);
  return b;
}
const column = (b: any, status: string) => b.columns[status] as any[];

let passed = 0;
async function step(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    console.error(`  ✗ ${name}`);
    throw err;
  }
}

async function run() {
  console.log(`Kanbot API contract tests (STORAGE=${STORAGE})`);

  // ── 1 ─────────────────────────────────────────────────────────────────
  await step('auth: shapes, e-mail case, duplicate, login errors, bad tokens', async () => {
    const reg = ok(await call('POST', '/auth/register', { name: 'Sara', email: 'Sara@Contract.dev', password: 'password123' }, ''), 201);
    assert.deepEqual(keys(reg), ['token', 'user']);
    assert.deepEqual(keys(reg.user), USER_KEYS);
    assert.equal(reg.user.email, 'sara@contract.dev');
    assert.match(reg.user.createdAt, ISO);
    fail(await call('POST', '/auth/register', { name: 'S', email: 'SARA@contract.dev', password: 'password123' }, ''), 409, 'CONFLICT', 'email');

    const wrong = fail(await call('POST', '/auth/login', { email: 'sara@contract.dev', password: 'nope-nope' }, ''), 401, 'UNAUTHORIZED');
    const unknown = fail(await call('POST', '/auth/login', { email: 'nobody@contract.dev', password: 'password123' }, ''), 401, 'UNAUTHORIZED');
    assert.equal(wrong.message, 'Incorrect email or password.');
    assert.equal(unknown.message, wrong.message);

    const login = ok(await call('POST', '/auth/login', { email: 'SARA@contract.DEV', password: 'password123' }, ''));
    tokenA = login.token;
    const me = ok(await call('GET', '/auth/me', undefined, tokenA));
    assert.deepEqual(keys(me), ['user']);
    assert.equal(me.user.id, reg.user.id);

    for (const bad of ['', 'garbage', `${tokenA}x`]) fail(await call('GET', '/auth/me', undefined, bad), 401, 'UNAUTHORIZED');
    fail(await call('GET', '/projects', undefined, 'garbage'), 401, 'UNAUTHORIZED');
  });

  // ── 2 ─────────────────────────────────────────────────────────────────
  await step('projects: shape, key rules, uniqueness, unknown ids', async () => {
    token = tokenA;
    const created = ok(await call('POST', '/projects', { name: '  Contract Project ', key: 'ctr', description: ' desc ' }), 201);
    assert.deepEqual(keys(created), ['project']);
    const p = created.project;
    assert.deepEqual(keys(p), PROJECT_KEYS);
    assert.equal(p.name, 'Contract Project');
    assert.equal(p.key, 'CTR');
    assert.equal(p.description, 'desc');
    assert.deepEqual(p.stats, { backlogCount: 0, totalTodos: 0, activeSprint: null });
    assert.match(p.createdAt, ISO);
    P = p.id;

    fail(await call('POST', '/projects', { name: 'Dup', key: 'CTR' }), 409, 'CONFLICT', 'key');
    fail(await call('POST', '/projects', { name: 'Bad', key: 'a' }), 400, 'VALIDATION_ERROR', 'key');
    O = ok(await call('POST', '/projects', { name: 'Other', key: 'oth' }), 201).project.id;
    assert.equal(ok(await call('GET', '/projects')).projects.length, 2);
    assert.deepEqual(keys(ok(await call('GET', `/projects/${P}`)).project), PROJECT_KEYS);
    fail(await call('GET', '/projects/not-a-uuid'), 404, 'NOT_FOUND');
  });

  // ── 3 ─────────────────────────────────────────────────────────────────
  await step('todos: create, defaults, keys, order, bulk, validation, filters', async () => {
    const t1 = await addTodo({ title: 'First', priority: 'high', storyPoints: 3, labels: ['a', 'b'], dueDate: '2026-12-31' });
    assert.equal(t1.key, 'CTR-1');
    assert.equal(t1.projectId, P);
    assert.equal(t1.order, 0);
    assert.equal(t1.sprintId, null);
    assert.equal(t1.status, 'todo');
    assert.equal(t1.type, 'task');
    assert.equal(t1.description, '');
    assert.equal(t1.priority, 'high');
    assert.equal(t1.storyPoints, 3);
    assert.equal(t1.dueDate, '2026-12-31');
    assert.equal(t1.completedAt, null);
    assert.deepEqual(t1.labels, ['a', 'b']);

    const t2 = await addTodo({ title: 'Second' });
    assert.equal(t2.key, 'CTR-2');
    assert.equal(t2.order, 1);
    assert.equal(t2.priority, 'medium');
    assert.equal(t2.storyPoints, null);
    assert.equal(t2.dueDate, null);
    assert.deepEqual(t2.labels, []);

    const t3 = await addTodo({ title: 'Third', status: 'done', storyPoints: 5 });
    assert.equal(t3.key, 'CTR-3');
    assert.equal(t3.order, 2);
    assert.equal(t3.status, 'done');
    assert.match(t3.completedAt, ISO);

    const bulk = ok(
      await call('POST', `/projects/${P}/todos/bulk`, {
        todos: [
          { title: 'Bulk one', storyPoints: 2, labels: ['bulk'] },
          { title: 'Bulk two', type: 'bug', priority: 'urgent', storyPoints: 1 },
        ],
      }),
      201,
    );
    assert.deepEqual(keys(bulk), ['todos']);
    for (const t of bulk.todos) {
      checkTodo(t);
      ids.set(t.key, t.id);
    }
    assert.deepEqual(ks(bulk.todos), ['CTR-4', 'CTR-5']);
    assert.deepEqual(orders(bulk.todos), [3, 4]);

    // rejected requests must not consume keys or change anything
    fail(await call('POST', `/projects/${P}/todos`, { title: 'x', storyPoints: 4 }), 400, 'VALIDATION_ERROR', 'storyPoints');
    fail(await call('POST', `/projects/${P}/todos`, { title: 'x', dueDate: '2026-13-45' }), 400, 'VALIDATION_ERROR', 'dueDate');
    fail(await call('POST', `/projects/${P}/todos`, { title: '   ' }), 400, 'VALIDATION_ERROR', 'title');
    fail(await call('POST', `/projects/${P}/todos/bulk`, { todos: [] }), 400, 'VALIDATION_ERROR', 'todos');
    fail(await call('POST', '/projects/nope/todos', { title: 'x' }), 404, 'NOT_FOUND');

    assert.deepEqual(ks(await list()), ['CTR-1', 'CTR-2', 'CTR-3', 'CTR-4', 'CTR-5']);
    assert.deepEqual(ks(await list('?status=done')), ['CTR-3']);
    assert.deepEqual(ks(await list('?priority=high')), ['CTR-1']);
    assert.deepEqual(ks(await list('?type=bug')), ['CTR-5']);
    assert.deepEqual(ks(await list('?search=SECOND')), ['CTR-2']);
    assert.deepEqual(ks(await list('?search=bulk')), ['CTR-4', 'CTR-5']);
    assert.deepEqual(ks(await list('?search=ctr-4')), ['CTR-4']);
    assert.equal((await backlog()).length, 5);
    fail(await call('GET', `/projects/${P}/todos?status=nope`), 400, 'VALIDATION_ERROR', 'status');

    assert.deepEqual(ok(await call('GET', `/todos/${t1.id}`)).todo, t1);
    fail(await call('GET', '/todos/not-a-uuid'), 404, 'NOT_FOUND');
  });

  // ── 4 ─────────────────────────────────────────────────────────────────
  await step('todos: patch, completedAt, backlog move/clamp, delete renumbers', async () => {
    const id2 = idOf('CTR-2');
    let t = ok(await call('PATCH', `/todos/${id2}`, { labels: ['x'], dueDate: '2027-01-05', storyPoints: 8, priority: 'low', type: 'story', description: 'd' })).todo;
    checkTodo(t);
    assert.deepEqual(t.labels, ['x']);
    assert.equal(t.dueDate, '2027-01-05');
    assert.equal(t.storyPoints, 8);
    assert.equal(t.priority, 'low');
    assert.equal(t.type, 'story');
    assert.equal(t.description, 'd');
    assert.equal(t.order, 1);
    t = ok(await call('PATCH', `/todos/${id2}`, { dueDate: null, storyPoints: null })).todo;
    assert.equal(t.dueDate, null);
    assert.equal(t.storyPoints, null);
    ok(await call('PATCH', `/todos/${id2}`, {}));
    fail(await call('PATCH', `/todos/${id2}`, { storyPoints: 7 }), 400, 'VALIDATION_ERROR', 'storyPoints');
    fail(await call('PATCH', `/todos/${id2}`, { sprintId: 'nope' }), 404, 'NOT_FOUND');

    // leaving "done" clears completedAt; the title is trimmed; the order does not change
    const t3 = ok(await call('PATCH', `/todos/${idOf('CTR-3')}`, { status: 'in_review', title: '  Third renamed  ' })).todo;
    assert.equal(t3.title, 'Third renamed');
    assert.equal(t3.status, 'in_review');
    assert.equal(t3.completedAt, null);
    assert.equal(t3.order, 2);

    ok(await call('POST', `/todos/${idOf('CTR-5')}/move`, { position: 0 }));
    let b = await backlog();
    assert.deepEqual(ks(b), ['CTR-5', 'CTR-1', 'CTR-2', 'CTR-3', 'CTR-4']);
    assert.deepEqual(orders(b), range(5));
    ok(await call('POST', `/todos/${idOf('CTR-5')}/move`, { position: 999 })); // clamped to the end
    b = await backlog();
    assert.deepEqual(ks(b), ['CTR-1', 'CTR-2', 'CTR-3', 'CTR-4', 'CTR-5']);
    assert.deepEqual(orders(b), range(5));
    fail(await call('POST', `/todos/${idOf('CTR-5')}/move`, { position: -1 }), 400, 'VALIDATION_ERROR', 'position');
    fail(await call('POST', `/todos/${idOf('CTR-5')}/move`, { position: 1.5 }), 400, 'VALIDATION_ERROR', 'position');
    fail(await call('POST', `/todos/${idOf('CTR-5')}/move`, {}), 400, 'VALIDATION_ERROR', 'position');

    assert.equal((await call('DELETE', `/todos/${id2}`)).status, 204);
    b = await backlog();
    assert.deepEqual(ks(b), ['CTR-1', 'CTR-3', 'CTR-4', 'CTR-5']);
    assert.deepEqual(orders(b), range(4));
    fail(await call('GET', `/todos/${id2}`), 404, 'NOT_FOUND');
    fail(await call('DELETE', `/todos/${id2}`), 404, 'NOT_FOUND');
  });

  // ── 5 ─────────────────────────────────────────────────────────────────
  await step('sprints: create (validation, defaults), patch, board, start, one active', async () => {
    // backlog: CTR-1 (todo, 3), CTR-3 (in_review, 5), CTR-4 (todo, 2), CTR-5 (todo, 1)
    fail(await call('POST', `/projects/${P}/sprints`, { todoIds: [idOf('CTR-4'), 'missing-id'] }), 400, 'VALIDATION_ERROR', 'todoIds.1');
    fail(await call('POST', `/projects/${P}/sprints`, { startDate: '2026-12-10', endDate: '2026-12-01' }), 400, 'VALIDATION_ERROR', 'endDate');
    fail(await call('POST', `/projects/${P}/sprints`, { startDate: '10/12/2026' }), 400, 'VALIDATION_ERROR', 'startDate');

    const created = ok(await call('POST', `/projects/${P}/sprints`, { goal: 'G1', todoIds: [idOf('CTR-1'), idOf('CTR-3')] }), 201);
    assert.deepEqual(keys(created), ['sprint']);
    const s1 = created.sprint;
    checkSprint(s1);
    S1 = s1.id;
    assert.equal(s1.name, 'Sprint 1');
    assert.equal(s1.goal, 'G1');
    assert.equal(s1.status, 'planned');
    for (const f of ['startDate', 'endDate', 'startedAt', 'completedAt', 'completedStats', 'summary']) assert.equal(s1[f], null, f);
    assert.deepEqual(s1.stats, stats(2, 0, 8, 0, { todo: 1, in_review: 1 }));
    assert.deepEqual(ok(await call('GET', `/sprints/${S1}`)).sprint, s1);
    const b0 = await backlog();
    assert.deepEqual(ks(b0), ['CTR-4', 'CTR-5']);
    assert.deepEqual(orders(b0), [0, 1]);
    const e = fail(await call('POST', `/projects/${P}/sprints`, { todoIds: [idOf('CTR-1')] }), 400, 'VALIDATION_ERROR', 'todoIds.0');
    assert.match(e.message, /not in the backlog/);

    const s2 = ok(await call('POST', `/projects/${P}/sprints`, {}), 201).sprint;
    S2 = s2.id;
    assert.equal(s2.name, 'Sprint 2'); // rejected requests above did not consume sprint numbers
    assert.equal(s2.goal, '');
    fail(await call('GET', '/sprints/not-a-uuid'), 404, 'NOT_FOUND');

    const patched = ok(await call('PATCH', `/sprints/${S2}`, { name: '  Renamed  ', goal: 'G2' })).sprint;
    assert.equal(patched.name, 'Renamed');
    assert.equal(patched.goal, 'G2');
    fail(await call('PATCH', `/sprints/${S2}`, { startDate: '2026-12-10', endDate: '2026-12-01' }), 400, 'VALIDATION_ERROR', 'endDate');
    const dated = ok(await call('PATCH', `/sprints/${S2}`, { startDate: '2026-12-01', endDate: '2026-12-10' })).sprint;
    assert.equal(dated.startDate, '2026-12-01');
    assert.equal(dated.endDate, '2026-12-10');
    fail(await call('PATCH', `/sprints/${S2}`, { endDate: '2026-11-30' }), 400, 'VALIDATION_ERROR', 'endDate');

    const b = await board(S1);
    assert.deepEqual(ks(column(b, 'todo')), ['CTR-1']);
    assert.deepEqual(ks(column(b, 'in_review')), ['CTR-3']);
    assert.deepEqual(column(b, 'in_progress'), []);
    assert.deepEqual(column(b, 'done'), []);

    fail(await call('POST', `/sprints/${S2}/complete`, {}), 409, 'CONFLICT'); // planned, not active

    const started = ok(await call('POST', `/sprints/${S1}/start`, {})).sprint;
    checkSprint(started);
    assert.equal(started.status, 'active');
    assert.match(started.startDate, DAY);
    assert.match(started.endDate, DAY);
    assert.equal((Date.parse(started.endDate) - Date.parse(started.startDate)) / 86_400_000, 14);
    assert.match(started.startedAt, ISO);
    const busy = fail(await call('POST', `/sprints/${S2}/start`, {}), 409, 'CONFLICT');
    assert.match(busy.message, /"Sprint 1" is still active/);
    fail(await call('DELETE', `/sprints/${S1}`), 409, 'CONFLICT');
    assert.deepEqual(ok(await call('GET', `/projects/${P}`)).project.stats, {
      backlogCount: 2,
      totalTodos: 4,
      activeSprint: { id: S1, name: 'Sprint 1' },
    });
  });

  // ── 6 ─────────────────────────────────────────────────────────────────
  await step('sprints: complete → snapshot vs live stats, carry-over, read-only history, summary', async () => {
    const direct = await addTodo({ title: 'Direct', storyPoints: 8, status: 'in_progress', sprintId: S1 });
    assert.equal(direct.key, 'CTR-6');
    assert.equal(direct.sprintId, S1);
    assert.equal(direct.order, 0);

    const moved = ok(await call('PATCH', `/todos/${idOf('CTR-4')}`, { sprintId: S1 })).todo; // backlog → end of the sprint's "todo" column
    assert.equal(moved.sprintId, S1);
    assert.equal(moved.order, 1);
    assert.deepEqual(orders(await backlog()), [0]); // CTR-5 renumbered
    const done = ok(await call('POST', `/todos/${idOf('CTR-4')}/move`, { status: 'done', position: 0 })).todo;
    assert.match(done.completedAt, ISO);
    assert.equal(done.order, 0);

    const before = await board(S1);
    assert.deepEqual(ks(column(before, 'todo')), ['CTR-1']);
    assert.deepEqual(orders(column(before, 'todo')), [0]); // renumbered after CTR-4 left
    assert.deepEqual(ks(column(before, 'in_progress')), ['CTR-6']);
    assert.deepEqual(ks(column(before, 'in_review')), ['CTR-3']);
    assert.deepEqual(ks(column(before, 'done')), ['CTR-4']);
    assert.deepEqual(before.sprint.stats, stats(4, 1, 18, 2, { todo: 1, in_progress: 1, in_review: 1, done: 1 }));

    fail(await call('POST', `/sprints/${S1}/complete`, { moveUnfinishedTo: 'missing' }), 400, 'VALIDATION_ERROR', 'moveUnfinishedTo');
    const completed = ok(await call('POST', `/sprints/${S1}/complete`, { moveUnfinishedTo: S2 })).sprint;
    checkSprint(completed);
    assert.equal(completed.status, 'completed');
    assert.match(completed.completedAt, ISO);
    assert.deepEqual(completed.completedStats, {
      ...stats(4, 1, 18, 2, { todo: 1, in_progress: 1, in_review: 1, done: 1 }),
      carriedOver: 3,
    });
    assert.deepEqual(completed.stats, stats(1, 1, 2, 2, { done: 1 })); // live numbers differ from the snapshot

    const h = await board(S1);
    assert.deepEqual(ks(column(h, 'done')), ['CTR-4']);
    assert.deepEqual(orders(column(h, 'done')), [0]);
    for (const s of ['todo', 'in_progress', 'in_review']) assert.deepEqual(column(h, s), []);

    const next = await board(S2);
    assert.deepEqual(ks(column(next, 'todo')), ['CTR-1']);
    assert.deepEqual(ks(column(next, 'in_progress')), ['CTR-6']);
    assert.deepEqual(ks(column(next, 'in_review')), ['CTR-3']);
    assert.deepEqual(column(next, 'done'), []);
    for (const s of ['todo', 'in_progress', 'in_review']) {
      for (const t of column(next, s)) {
        assert.equal(t.sprintId, S2);
        assert.equal(t.order, 0);
        assert.equal(t.status, s);
        assert.equal(t.completedAt, null);
      }
    }
    assert.deepEqual(next.sprint.stats, stats(3, 0, 16, 0, { todo: 1, in_progress: 1, in_review: 1 }));

    // history is read-only, but harmless edits are allowed
    const frozen = fail(await call('POST', `/todos/${idOf('CTR-4')}/move`, { status: 'todo', position: 0 }), 409, 'CONFLICT');
    assert.match(frozen.message, /completed sprint/);
    fail(await call('PATCH', `/todos/${idOf('CTR-4')}`, { status: 'todo' }), 409, 'CONFLICT');
    fail(await call('PATCH', `/todos/${idOf('CTR-4')}`, { sprintId: null }), 409, 'CONFLICT');
    assert.equal(ok(await call('PATCH', `/todos/${idOf('CTR-4')}`, { title: 'Renamed in history' })).todo.title, 'Renamed in history');
    fail(await call('POST', `/projects/${P}/todos`, { title: 'x', sprintId: S1 }), 409, 'CONFLICT');
    fail(await call('DELETE', `/sprints/${S1}`), 409, 'CONFLICT');
    fail(await call('POST', `/sprints/${S1}/start`, {}), 409, 'CONFLICT');
    fail(await call('POST', `/sprints/${S1}/complete`, {}), 409, 'CONFLICT');

    const started = ok(await call('POST', `/sprints/${S2}/start`, {})).sprint; // keeps the dates set earlier
    assert.equal(started.status, 'active');
    assert.equal(started.startDate, '2026-12-01');
    assert.equal(started.endDate, '2026-12-10');

    // the summary is built from the snapshot and persisted on the sprint
    const sum = ok(await call('POST', `/sprints/${S1}/ai/summary`));
    assert.deepEqual(keys(sum), ['sprint', 'summary']);
    assert.deepEqual(keys(sum.summary), ['content', 'generatedAt', 'source']);
    assert.equal(sum.summary.source, 'mock');
    assert.match(sum.summary.generatedAt, ISO);
    assert.ok(sum.summary.content.includes('## Sprint 1 summary'));
    assert.ok(sum.summary.content.includes('1/4 todos, 2/18 points (11%)'));
    assert.ok(sum.summary.content.includes('3 todo(s) were not finished'));
    assert.deepEqual(ok(await call('GET', `/sprints/${S1}`)).sprint.summary, sum.summary);
  });

  // ── 7 ─────────────────────────────────────────────────────────────────
  await step('sprints: list order, deleting a planned sprint, numbers are never reused', async () => {
    const statuses = async () => ok(await call('GET', `/projects/${P}/sprints`)).sprints.map((s: any) => s.status);
    assert.deepEqual(await statuses(), ['active', 'completed']);
    const s3 = ok(await call('POST', `/projects/${P}/sprints`, {}), 201).sprint;
    assert.equal(s3.name, 'Sprint 3');
    assert.deepEqual(await statuses(), ['active', 'planned', 'completed']);

    const tail = await addTodo({ title: 'Tail' });
    assert.equal(tail.key, 'CTR-7');
    assert.equal(tail.order, 1); // backlog: CTR-5, CTR-7
    const into = ok(await call('PATCH', `/todos/${idOf('CTR-5')}`, { sprintId: s3.id })).todo;
    assert.equal(into.sprintId, s3.id);
    assert.equal(into.order, 0);
    assert.deepEqual(orders(await backlog()), [0]);

    assert.equal((await call('DELETE', `/sprints/${s3.id}`)).status, 204);
    fail(await call('GET', `/sprints/${s3.id}`), 404, 'NOT_FOUND');
    const b = await backlog();
    assert.deepEqual(ks(b), ['CTR-7', 'CTR-5']); // returned to the end of the backlog
    assert.deepEqual(orders(b), [0, 1]);
    assert.equal(b[1].sprintId, null);
    assert.equal(b[1].status, 'todo');

    const s4 = ok(await call('POST', `/projects/${P}/sprints`, {}), 201).sprint;
    assert.equal(s4.name, 'Sprint 4'); // "Sprint 3" is not reused
  });

  // ── 8 ─────────────────────────────────────────────────────────────────
  await step('projects: changing the key keeps old todo keys; numbering continues', async () => {
    const renamed = ok(await call('PATCH', `/projects/${P}`, { key: 'neo' })).project;
    assert.deepEqual(keys(renamed), PROJECT_KEYS);
    assert.equal(renamed.key, 'NEO');
    fail(await call('PATCH', `/projects/${P}`, { key: 'oth' }), 409, 'CONFLICT', 'key');
    assert.equal(ok(await call('GET', `/todos/${idOf('CTR-1')}`)).todo.key, 'CTR-1');
    const next = await addTodo({ title: 'After rename' });
    assert.equal(next.key, 'NEO-8'); // CTR-2 and the rejected requests did not leave gaps or reuse numbers
    assert.equal(next.order, 2); // backlog: CTR-7, CTR-5, NEO-8
    assert.deepEqual(ok(await call('GET', `/projects/${P}`)).project.stats, {
      backlogCount: 3,
      totalTodos: 7,
      activeSprint: { id: S2, name: 'Renamed' },
    });
  });

  // ── 9 ─────────────────────────────────────────────────────────────────
  await step('ai (mock): status, drafts are not saved, plan only uses the backlog, chat sees the sprint', async () => {
    const st = ok(await call('GET', '/ai/status'));
    assert.deepEqual(keys(st), ['mode', 'model']);
    assert.equal(st.mode, 'mock');
    assert.equal(st.model, null);

    const before = (await backlog()).length;
    const gen = ok(await call('POST', `/projects/${P}/ai/generate-todos`, { prompt: 'User profile page', count: 3 }));
    assert.deepEqual(keys(gen), ['source', 'todos']);
    assert.equal(gen.todos.length, 3);
    for (const d of gen.todos) assert.deepEqual(keys(d), ['description', 'priority', 'storyPoints', 'title', 'type']);
    fail(await call('POST', `/projects/${P}/ai/generate-todos`, { prompt: 'ab' }), 400, 'VALIDATION_ERROR', 'prompt');
    assert.equal((await backlog()).length, before); // drafts are never persisted

    const bl = await backlog();
    const plan = ok(await call('POST', `/projects/${P}/ai/plan-sprint`, { capacity: 5 }));
    assert.deepEqual(keys(plan), ['goal', 'reasoning', 'source', 'todoIds', 'totalPoints']);
    let total = 0;
    for (const id of plan.todoIds) {
      const t = bl.find((x) => x.id === id);
      assert.ok(t, 'plan contains a todo that is not in the backlog');
      total += t.storyPoints ?? 0;
    }
    assert.equal(plan.totalPoints, total);
    assert.ok(total <= 5);

    const chat = ok(await call('POST', `/projects/${P}/ai/chat`, { messages: [{ role: 'user', content: 'How is the sprint going?' }] }));
    assert.equal(chat.message.role, 'assistant');
    assert.ok(chat.message.content.includes('Renamed'));
  });

  // ── 10 ────────────────────────────────────────────────────────────────
  await step('isolation: other users and other projects cannot touch this data', async () => {
    const other = await addTodo({ title: 'Other todo' }, O);
    fail(await call('PATCH', `/todos/${other.id}`, { sprintId: S2 }), 404, 'NOT_FOUND'); // sprint of another project
    fail(await call('POST', `/projects/${P}/sprints`, { todoIds: [other.id] }), 400, 'VALIDATION_ERROR', 'todoIds.0');

    const regB = ok(await call('POST', '/auth/register', { name: 'Omar', email: 'omar@contract.dev', password: 'password123' }, ''), 201);
    token = regB.token;
    assert.equal(ok(await call('GET', '/projects')).projects.length, 0);
    const t1 = idOf('CTR-1');
    const attempts: [string, string, object?][] = [
      ['GET', `/projects/${P}`],
      ['GET', `/projects/${P}/todos`],
      ['GET', `/projects/${P}/sprints`],
      ['POST', `/projects/${P}/todos`, { title: 'x' }],
      ['PATCH', `/projects/${P}`, { name: 'x' }],
      ['DELETE', `/projects/${P}`],
      ['GET', `/sprints/${S1}`],
      ['GET', `/sprints/${S1}/todos`],
      ['PATCH', `/sprints/${S1}`, { name: 'x' }],
      ['DELETE', `/sprints/${S2}`],
      ['POST', `/sprints/${S2}/start`, {}],
      ['POST', `/sprints/${S2}/complete`, {}],
      ['POST', `/sprints/${S1}/ai/summary`],
      ['GET', `/todos/${t1}`],
      ['PATCH', `/todos/${t1}`, { title: 'x' }],
      ['POST', `/todos/${t1}/move`, { position: 0 }],
      ['DELETE', `/todos/${t1}`],
    ];
    for (const [method, path, body] of attempts) fail(await call(method, path, body), 404, 'NOT_FOUND');

    const mine = ok(await call('POST', '/projects', { name: 'Mine', key: 'min' }), 201).project.id;
    const myTodo = await addTodo({ title: 'Mine' }, mine);
    fail(await call('PATCH', `/todos/${myTodo.id}`, { sprintId: S2 }), 404, 'NOT_FOUND'); // someone else's sprint

    token = tokenA; // nothing of the above changed anything
    assert.equal(ok(await call('GET', `/sprints/${S1}`)).sprint.status, 'completed');
    assert.equal(ok(await call('GET', `/sprints/${S2}`)).sprint.status, 'active');
    assert.equal(ok(await call('GET', `/todos/${t1}`)).todo.title, 'First');
    assert.equal(ok(await call('GET', `/projects/${P}`)).project.name, 'Contract Project');
  });

  // ── 11 ────────────────────────────────────────────────────────────────
  await step('delete project: removes its sprints and todos, leaves other projects alone', async () => {
    token = tokenA;
    const d = ok(await call('POST', '/projects', { name: 'Disposable', key: 'dsp' }), 201).project.id;
    const d1 = await addTodo({ title: 'D1' }, d);
    const ds = ok(await call('POST', `/projects/${d}/sprints`, { todoIds: [d1.id] }), 201).sprint.id;
    assert.equal((await list()).length, 7);

    assert.equal((await call('DELETE', `/projects/${d}`)).status, 204);
    fail(await call('GET', `/todos/${d1.id}`), 404, 'NOT_FOUND');
    fail(await call('GET', `/sprints/${ds}`), 404, 'NOT_FOUND');
    fail(await call('GET', `/projects/${d}`), 404, 'NOT_FOUND');
    assert.equal(ok(await call('GET', '/projects')).projects.some((p: any) => p.id === d), false);
    assert.equal((await list()).length, 7);
  });

  // ── 12 ────────────────────────────────────────────────────────────────
  await step('sprints: completing without a target returns unfinished todos to the end of the backlog', async () => {
    token = tokenA;
    assert.deepEqual(ks(await backlog()), ['CTR-7', 'CTR-5', 'NEO-8']);
    const done = ok(await call('POST', `/sprints/${S2}/complete`, {})).sprint;
    assert.equal(done.status, 'completed');
    assert.deepEqual(done.completedStats, {
      ...stats(3, 0, 16, 0, { todo: 1, in_progress: 1, in_review: 1 }),
      carriedOver: 3,
    });
    assert.deepEqual(done.stats, stats(0, 0, 0, 0, {}));

    const after = await backlog();
    assert.deepEqual(ks(after.slice(0, 3)), ['CTR-7', 'CTR-5', 'NEO-8']); // existing items keep their place
    assert.deepEqual(sorted(ks(after.slice(3))), ['CTR-1', 'CTR-3', 'CTR-6']);
    assert.deepEqual(orders(after), range(6));
    const byKey = Object.fromEntries(after.map((t) => [t.key, t]));
    assert.equal(byKey['CTR-1'].status, 'todo');
    assert.equal(byKey['CTR-3'].status, 'in_review');
    assert.equal(byKey['CTR-6'].status, 'in_progress');
    for (const t of after) assert.equal(t.sprintId, null);
    assert.deepEqual(ok(await call('GET', `/projects/${P}`)).project.stats, { backlogCount: 6, totalTodos: 7, activeSprint: null });
  });

  console.log(`\nAll ${passed} contract checks passed.`);
}

let backend: Backend | undefined;
try {
  backend = await setup();
  base = backend.base;
  await run();
} finally {
  try {
    await backend?.stop();
  } catch (err) {
    console.error('cleanup warning: the test server did not stop cleanly:', err);
  }
  try {
    if (tempDir) removeTempDir(tempDir);
  } catch (err) {
    console.error('cleanup warning: could not remove the temporary test folder:', err);
  }
}
