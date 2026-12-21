import assert from 'node:assert/strict';
import { once } from 'node:events';
import { copyFile, readFile, readdir, rename, stat } from 'node:fs/promises';
import { request, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import express from 'express';
import { parseJsonData } from '../db/json-data.js';
import { initializeJsonStorage } from '../db/json-storage.js';
import type { SprintRecord, TodoRecord } from '../db/records.js';
import type { ReadTx, Storage, WriteScope, WriteTx } from '../db/storage.js';
import { runApplication } from '../http-lifecycle.js';
import type { ApiErrorBody, ProjectWithStats, Sprint, SprintBoardResponse, Todo } from '../types/api.js';
import { fixtureId, gate, insertProjectFixture, later, now, owner, ownerScope, project, projectScope, sprint, testFile, todo, withDeadline } from './storage-fixtures.js';

const other = { ...owner, id: fixtureId('cp3-other'), email: 'other@example.test' };
const foreign = { ...project, id: fixtureId('cp3-foreign'), userId: other.id };
const sameOwner = { ...project, id: fixtureId('cp3-same-owner'), key: 'OTH' };
const privateSprint = sprint('Private sprint', { projectId: foreign.id });
const privateTodo = todo('Private todo', { projectId: foreign.id, sprintId: privateSprint.id });
const projectPath = `/projects/${project.id}`;
const sprintPath = (id: string) => `/sprints/${id}`;
const todoPath = (id: string) => `/todos/${id}`;
const internal = { error: { code: 'INTERNAL_ERROR', message: 'Something went wrong on our side.' } };
const ids = (records: readonly { id: string }[]) => records.map(({ id }) => id);

interface Hooks {
  replace?(source: string, destination: string): Promise<void>;
  wrapRead?(tx: ReadTx): ReadTx;
  wrapWrite?(tx: WriteTx): WriteTx;
  admitted?(scope: WriteScope): void;
  close?(): void;
}

async function setup(t: TestContext) {
  const fixture = await testFile(t);
  const hooks: Hooks = {};
  const storage = await initializeJsonStorage(fixture.file, {
    replace: (source, destination) => (hooks.replace ?? rename)(source, destination),
  });
  fixture.stores.add(storage);
  await insertProjectFixture(storage);
  await storage.write(ownerScope, (tx) => tx.insertProject(sameOwner));
  await storage.write({ kind: 'registration', email: other.email }, (tx) => tx.insertUser(other));
  await storage.write({ kind: 'owner', ownerId: other.id }, (tx) => tx.insertProject(foreign));
  await storage.write({ kind: 'project', ownerId: other.id, projectId: foreign.id }, async (tx) => {
    await tx.insertSprint(privateSprint);
    await tx.insertTodo(privateTodo);
  });
  const scopes: WriteScope[] = [];
  const injected: Storage = {
    read: (run) => storage.read((tx) => run(hooks.wrapRead?.(tx) ?? tx)),
    write(scope, run) {
      scopes.push(scope);
      const work = storage.write(scope, (tx) => run(hooks.wrapWrite?.(tx) ?? tx));
      hooks.admitted?.(scope);
      return work;
    },
    close: () => storage.close(),
  };
  const { createRequireAuth } = await import('../middleware/auth.js');
  const { createProjectsRouter } = await import('../routes/projects.routes.js');
  const { createSprintsRouter } = await import('../routes/sprints.routes.js');
  const { createTodosRouter } = await import('../routes/todos.routes.js');
  const { createBoardReadRouter } = await import('../routes/board-read.routes.js');
  const { errorHandler, notFoundHandler } = await import('../middleware/errorHandler.js');
  const { signToken } = await import('../lib/jwt.js');
  const app = express();
  app.use(express.json());
  app.use('/api', createRequireAuth(injected), createBoardReadRouter(injected));
  app.use('/api/projects', createProjectsRouter(injected));
  app.use('/api', createSprintsRouter(injected), createTodosRouter(injected));
  app.use(notFoundHandler);
  app.use(errorHandler);
  const host = '127.0.0.1';
  const runtime = runApplication(async () => ({
    listen: { host, port: 0 }, createApp: () => app,
    close: async () => { hooks.close?.(); await injected.close(); },
  }));
  const server = await withDeadline(runtime.ready);
  assert.ok(server);
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://${host}:${address.port}/api`;
  const token = signToken(owner.id);
  async function send<T = ApiErrorBody>(
    method: string, path: string, expected: number, body?: object, actingUser = owner,
  ): Promise<T> {
    const res = await fetch(base + path, {
      method,
      headers: { Authorization: `Bearer ${signToken(actingUser.id)}`, 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body),
    });
    const data = expected === 204 && res.status === 204 ? await res.text() : await res.json();
    assert.equal(res.status, expected, JSON.stringify(data));
    if (expected === 204) assert.equal(data, '');
    return data as T;
  }
  async function seed(sprints: SprintRecord[], todos: TodoRecord[]) {
    await storage.write(projectScope, async (tx) => {
      for (const row of sprints) await tx.insertSprint(row);
      for (const row of todos) await tx.insertTodo(row);
    });
  }
  return {
    ...fixture, storage, hooks, scopes, server, base, token, runtime, send, seed,
    bytes: () => readFile(fixture.file),
    disk: async () => parseJsonData(await readFile(fixture.file, 'utf8')),
    storedProject: () => storage.read((tx) => tx.findOwnedProject(owner.id, project.id)),
    readTodos: () => storage.read((tx) => tx.listProjectTodos(project.id)),
    getTodo: (id: string) => send<{ todo: Todo }>('GET', todoPath(id), 200).then((body) => body.todo),
    getSprint: (id: string) => send<{ sprint: Sprint }>('GET', sprintPath(id), 200).then((body) => body.sprint),
  };
}

type Fixture = Awaited<ReturnType<typeof setup>>;

/** Hold the first real replacement until the second request has entered the adapter queue. */
async function raceWrites<A, B>(f: Fixture, first: () => Promise<A>, second: () => Promise<B>) {
  const replacing = gate();
  const proceed = gate();
  const queued = gate();
  f.hooks.replace = async (source, destination) => {
    replacing.release();
    await proceed.ready;
    await rename(source, destination);
  };
  let left: Promise<A> | undefined;
  let right: Promise<B> | undefined;
  try {
    left = first();
    void left.catch(() => {});
    await withDeadline(Promise.race([replacing.ready, left.then(() => { throw new Error('Expected a real write'); })]));
    f.hooks.admitted = queued.release;
    right = second();
    void right.catch(() => {});
    await withDeadline(Promise.race([queued.ready, right.then(() => { throw new Error('Expected the second write to queue'); })]));
    proceed.release();
    return await withDeadline(Promise.all([left, right]));
  } finally {
    proceed.release();
    delete f.hooks.admitted;
    delete f.hooks.replace;
    await Promise.allSettled([left, right]);
  }
}

const notFound = (resource: string) => ({ error: { code: 'NOT_FOUND', message: `${resource} not found` } });
const projectResult = (project: ProjectWithStats) => ({ project });

test('CP3 writes through the real JSON adapter and an isolated HTTP server', async (t) => {
  const guard = await testFile(t);
  const legacyDirectory = join(guard.directory, 'legacy-must-remain-absent');
  process.env.DATA_FILE = join(legacyDirectory, 'db.json');
  process.env.DOTENV_CONFIG_PATH = join(guard.directory, 'unused.env');
  process.env.DOTENV_CONFIG_OVERRIDE = 'false';
  process.env.NODE_ENV = 'test';
  process.env.JWT_SECRET = 'cp3-synthetic-test-signing-key-only';
  process.env.AI_API_KEY = '';

  await t.test('project creation preserves the contract and serializes generated and explicit key conflicts', async (child) => {
    const f = await setup(child);
    try {
      const create = (name: string) => f.send<{ project: ProjectWithStats }>('POST', '/projects', 201, { name });
      const [{ project: first }, { project: second }] = await raceWrites(f, () => create('  Mobile App Redesign  '), () => create('Mobile App Redesign'));
      assert.deepEqual([first.key, second.key], ['MAR', 'MARA']);
      assert.match(first.id, /^[0-9a-f-]{36}$/);
      assert.deepEqual(first, { id: first.id, name: 'Mobile App Redesign', key: 'MAR', description: '',
        createdAt: first.createdAt, updatedAt: first.updatedAt, stats: { totalTodos: 0, backlogCount: 0, activeSprint: null } });
      assert.ok(Number.isFinite(Date.parse(first.createdAt)));
      const record = (await f.disk()).projects.find((p) => p.id === first.id);
      assert.equal(record?.nextTodoNumber, 1);
      assert.equal(record?.nextSprintNumber, 1);
      assert.deepEqual(await f.send('GET', '/projects/' + first.id, 200), projectResult(first));
      const [explicit, duplicate] = await raceWrites(f,
        () => f.send<{ project: ProjectWithStats }>('POST', '/projects', 201, { name: 'Explicit', key: '  abc ' }),
        () => f.send('POST', '/projects', 409, { name: 'Conflict', key: 'ABC' }));
      assert.equal(explicit.project.key, 'ABC');
      assert.deepEqual(duplicate, { error: { code: 'CONFLICT', message: 'You already have a project with the key "ABC".',
        details: [{ path: 'key', message: 'This key is already used by another project' }] } });
      await f.send('POST', '/projects', 201, { name: 'Other owner', key: 'ABC' }, other);
      assert.equal((await f.disk()).projects.filter((p) => p.key === 'ABC').length, 2);
      assert.deepEqual(f.scopes.slice(0, 4), Array.from({ length: 4 }, () => ownerScope));
    } finally { await f.runtime.shutdown(); }
  });

  await t.test('project key updates preserve old todo keys and deletion is atomic against a queued patch', async (child) => {
    const f = await setup(child);
    try {
      const existing = todo('old key');
      const seeded = sprint('Delete with project');
      await f.seed([seeded], [existing, todo('child', { sprintId: seeded.id })]);
      assert.deepEqual(await f.send('PATCH', `/projects/${foreign.id}`, 404, { key: '!' }), notFound('Project'));
      assert.deepEqual(await f.send('DELETE', `/projects/${foreign.id}`, 404), notFound('Project'));
      const duplicate = await f.send('PATCH', projectPath, 409, { key: sameOwner.key });
      assert.equal(duplicate.error.details?.[0]?.path, 'key');
      await f.send('PATCH', projectPath, 200, { description: 'Kept description' });
      const [changed, created] = await raceWrites(f,
        () => f.send<{ project: ProjectWithStats }>('PATCH', projectPath, 200, { key: 'next' }),
        () => f.send<{ todo: Todo }>('POST', projectPath + '/todos', 201, { title: 'New prefix' }));
      assert.equal(changed.project.description, 'Kept description');
      assert.equal(changed.project.key, 'NEXT');
      assert.equal(changed.project.createdAt, now);
      assert.equal((await f.getTodo(existing.id)).key, existing.key);
      assert.equal(created.todo.key, 'NEXT-23');
      assert.equal((await f.storedProject())?.nextSprintNumber, 12);
      assert.ok(f.scopes.some((scope) => scope.kind === 'project' && scope.projectId === project.id));
      assert.ok(f.scopes.some((scope) => scope.kind === 'owner' && scope.projectId === project.id));
      const [, stale] = await raceWrites(f,
        () => f.send('DELETE', projectPath, 204),
        () => f.send('PATCH', projectPath, 404, { name: 'Cannot survive deletion' }));
      assert.deepEqual(stale, notFound('Project'));
      const disk = await f.disk();
      assert.ok(!disk.projects.some((p) => p.id === project.id));
      assert.ok(!disk.sprints.some((s) => s.projectId === project.id));
      assert.ok(!disk.todos.some((r) => r.projectId === project.id));
      assert.deepEqual(disk.projects, [sameOwner, foreign]);
      assert.deepEqual(disk.sprints, [privateSprint]);
      assert.deepEqual(disk.todos, [privateTodo]);
    } finally { await f.runtime.shutdown(); }
  });

  await t.test('sprint create validates dates and backlog ownership, and honors duplicate IDs and counters', async (child) => {
    const f = await setup(child);
    try {
      const a = todo('A');
      const b = todo('B', { order: 2 });
      const c = todo('C', { status: 'done', order: 3, completedAt: now });
      await f.seed([], [a, b, c]);
      const route = projectPath + '/sprints';
      const badDate = await f.send('POST', route, 400, { startDate: '2026-03-08', endDate: '2026-03-06' });
      assert.deepEqual(badDate.error.details, [{ path: 'endDate', message: 'End date must be on or after the start date' }]);
      const badTask = await f.send('POST', route, 400, { todoIds: [a.id, privateTodo.id] });
      assert.deepEqual(badTask.error.details, [{ path: 'todoIds.1', message: 'Todo not found' }]);
      const [{ sprint: first }, { sprint: second }] = await raceWrites(f,
        () => f.send<{ sprint: Sprint }>('POST', route, 201, { todoIds: [a.id, c.id, b.id, a.id] }),
        () => f.send<{ sprint: Sprint }>('POST', route, 201, {}));
      assert.equal(first.name, 'Sprint 12');
      assert.equal(second.name, 'Sprint 13');
      assert.equal(first.goal, '');
      assert.equal(first.status, 'planned');
      assert.deepEqual([first.startDate, first.endDate, first.startedAt, first.completedAt, first.completedStats, first.summary],
        [null, null, null, null, null, null]);
      assert.equal((await f.storedProject())?.nextSprintNumber, 14);
      const board = await f.send<SprintBoardResponse>('GET', sprintPath(first.id) + '/todos', 200);
      assert.deepEqual(ids(board.columns.todo), [b.id, a.id]);
      assert.deepEqual(board.columns.todo.map((task) => task.order), [0, 1]);
      assert.deepEqual(ids(board.columns.done), [c.id]);
      assert.equal(board.columns.done[0]?.completedAt, now);
      assert.equal(board.sprint.stats.totalTodos, 3);
      assert.equal((await f.send('POST', route, 400, { todoIds: [a.id] })).error.details?.[0]?.message, `${a.key} is not in the backlog`);
      assert.deepEqual(await f.send('PATCH', sprintPath(privateSprint.id), 404, { endDate: 'bad' }), notFound('Sprint'));
      const { sprint: patched } = await f.send<{ sprint: Sprint }>('PATCH', sprintPath(first.id), 200, { name: 'Renamed', endDate: '2026-03-15' });
      assert.equal(patched.name, 'Renamed');
      assert.equal(patched.endDate, '2026-03-15');
      assert.equal(patched.goal, first.goal);
    } finally { await f.runtime.shutdown(); }
  });

  await t.test('concurrent sprint starts, completion carry-over, completed history and planned deletion', async (child) => {
    const f = await setup(child);
    try {
      const first = sprint('First');
      const next = sprint('Next');
      const done = todo('Done', { sprintId: first.id, order: 7, storyPoints: 5, status: 'done', completedAt: now });
      const unfinished = todo('Unfinished', { sprintId: first.id, order: 2, storyPoints: 3 });
      const existing = todo('Already in next', { sprintId: next.id, order: 6, createdAt: later });
      const backlog = todo('Backlog', { order: 8 });
      await f.seed([first, next], [done, unfinished, existing, backlog]);
      const [{ sprint: started }, { error }] = await raceWrites(f,
        () => f.send<{ sprint: Sprint }>('POST', sprintPath(first.id) + '/start', 200, { startDate: '2026-03-02' }),
        () => f.send('POST', sprintPath(next.id) + '/start', 409, {}));
      assert.equal(started.endDate, '2026-03-16');
      assert.equal(started.status, 'active');
      assert.ok(started.startedAt);
      assert.equal(error.message, '"First" is still active. Complete it before starting another sprint.');
      assert.equal((await f.disk()).sprints.filter((s) => s.status === 'active').length, 1);
      assert.equal((await f.send('DELETE', sprintPath(first.id), 409)).error.message, 'Only planned sprints can be deleted.');
      const invalid = await f.send('POST', sprintPath(first.id) + '/complete', 400, { moveUnfinishedTo: privateSprint.id });
      assert.deepEqual(invalid.error.details, [{ path: 'moveUnfinishedTo', message: 'Choose the backlog or a planned sprint' }]);
      const [{ sprint: completed }, failedMove] = await raceWrites(f,
        () => f.send<{ sprint: Sprint }>('POST', sprintPath(first.id) + '/complete', 200, { moveUnfinishedTo: next.id }),
        () => f.send('POST', todoPath(done.id) + '/move', 409, { sprintId: next.id, position: 0 }));
      assert.equal(failedMove.error.message, `${done.key} belongs to a completed sprint and cannot be moved.`);
      assert.equal(completed.status, 'completed');
      assert.ok(completed.completedAt);
      const historic = { totalTodos: 2, doneTodos: 1, totalPoints: 8, donePoints: 5, carriedOver: 1,
        byStatus: { todo: 1, in_progress: 0, in_review: 0, done: 1 } };
      assert.deepEqual(completed.completedStats, historic);
      assert.deepEqual(completed.stats, { totalTodos: 1, doneTodos: 1, totalPoints: 5, donePoints: 5,
        byStatus: { todo: 0, in_progress: 0, in_review: 0, done: 1 } });
      assert.equal((await f.getTodo(done.id)).completedAt, now);
      assert.equal((await f.getTodo(done.id)).order, 0);
      assert.deepEqual((await f.getTodo(unfinished.id)).sprintId, next.id);
      assert.equal((await f.getTodo(unfinished.id)).order, 1);
      await f.send('PATCH', todoPath(done.id), 200, { title: 'Editable history metadata' });
      await f.send('PATCH', todoPath(done.id), 409, { status: 'todo' });
      assert.equal((await f.send('POST', sprintPath(first.id) + '/start', 409, {})).error.message, 'Only planned sprints can be started.');
      assert.equal((await f.send('POST', sprintPath(first.id) + '/complete', 409, {})).error.message, 'Only the active sprint can be completed.');
      const timestamp = (await f.storedProject())?.updatedAt;
      await f.send('DELETE', sprintPath(next.id), 204);
      assert.equal((await f.storedProject())?.updatedAt, timestamp);
      assert.equal((await f.storedProject())?.nextSprintNumber, 12);
      const { todos } = await f.send<{ todos: Todo[] }>('GET', projectPath + '/todos?sprintId=backlog', 200);
      assert.deepEqual(ids(todos), [backlog.id, existing.id, unfinished.id]);
      assert.deepEqual(todos.map((task) => [task.sprintId, task.order]), [[null, 0], [null, 1], [null, 2]]);
      await f.send('DELETE', todoPath(done.id), 204); // The legacy contract allows deletion.
      const persisted = await f.getSprint(first.id);
      assert.deepEqual(persisted.completedStats, historic);
      assert.equal(persisted.stats.totalTodos, 0);
    } finally { await f.runtime.shutdown(); }
  });

  await t.test('todo creation, bulk defaults and concurrent field patches maintain counters and validation', async (child) => {
    const f = await setup(child);
    try {
      const active = sprint('Completion backlog', { status: 'active' });
      const historical = sprint('Closed', { status: 'completed' });
      await f.seed([active, historical], []);
      const path = projectPath + '/todos';
      const create = (title: string) => f.send<{ todo: Todo }>('POST', path, 201, { title });
      const [{ todo: first }, { todo: second }] = await raceWrites(f, () => create(' A '), () => create('B'));
      assert.deepEqual([first.key, second.key], ['PRJ-23', 'PRJ-24']);
      assert.deepEqual([first.order, second.order], [0, 1]);
      assert.notEqual(first.id, second.id);
      assert.deepEqual(first, { id: first.id, projectId: project.id, key: 'PRJ-23', title: 'A', description: '',
        sprintId: null, type: 'task', status: 'todo', priority: 'medium', storyPoints: null, labels: [],
        dueDate: null, order: 0, createdAt: first.createdAt, updatedAt: first.updatedAt, completedAt: null });
      assert.deepEqual(await f.getTodo(first.id), first);
      assert.deepEqual(await f.send('PATCH', todoPath(privateTodo.id), 404, { title: '' }), notFound('Todo'));
      assert.deepEqual(await f.send('DELETE', todoPath(privateTodo.id), 404), notFound('Todo'));
      const invalid = await f.send('POST', path + '/bulk', 404, { todos: [{ title: 'Valid' }, { title: 'Foreign', sprintId: privateSprint.id }] });
      assert.deepEqual(invalid.error.details, [{ path: 'todos.1.sprintId', message: 'Sprint not found' }]);
      assert.equal((await f.send('POST', path, 409, { title: 'Closed', sprintId: historical.id })).error.message,
        'You cannot add todos to a completed sprint.');
      assert.equal((await f.storedProject())?.nextTodoNumber, 25);
      const { todos } = await f.send<{ todos: Todo[] }>('POST', path + '/bulk', 201, { todos: [
        { title: 'C', status: 'done', labels: ['green'] }, { title: 'D', sprintId: active.id },
        { title: 'E', sprintId: active.id },
      ] });
      assert.deepEqual(todos.map((task) => [task.key, task.order]), [['PRJ-25', 2], ['PRJ-26', 0], ['PRJ-27', 1]]);
      assert.ok(todos[0]?.completedAt);
      assert.deepEqual(todos[0]?.labels, ['green']);
      const [earlier, simultaneous] = await raceWrites(f,
        () => f.send<{ todo: Todo }>('PATCH', todoPath(first.id), 200, { title: 'New title' }),
        () => f.send<{ todo: Todo }>('PATCH', todoPath(first.id), 200, { priority: 'urgent' }));
      assert.equal(earlier.todo.priority, 'medium');
      assert.equal(simultaneous.todo.title, 'New title');
      assert.equal(simultaneous.todo.priority, 'urgent');
      const { todo: backlogDone } = await f.send<{ todo: Todo }>('PATCH', todoPath(first.id), 200, { status: 'done' });
      assert.ok(backlogDone.completedAt);
      assert.equal(backlogDone.order, 0);
      const { todo: reopened } = await f.send<{ todo: Todo }>('PATCH', todoPath(first.id), 200, { status: 'todo' });
      assert.equal(reopened.completedAt, null);
      assert.equal(reopened.createdAt, first.createdAt);
      const { sprint: completed } = await f.send<{ sprint: Sprint }>('POST', sprintPath(active.id) + '/complete', 200);
      assert.equal(completed.completedStats?.carriedOver, 2);
      assert.equal(completed.stats.totalTodos, 0);
      const updatedAt = (await f.storedProject())?.updatedAt;
      await f.send('DELETE', todoPath(second.id), 204);
      assert.equal((await f.storedProject())?.nextTodoNumber, 28);
      assert.equal((await f.storedProject())?.updatedAt, updatedAt);
      assert.deepEqual((await f.readTodos()).map((task) => [task.title, task.order]), [['New title', 0], ['C', 1], ['D', 2], ['E', 3]]);
      const disk = await f.disk();
      assert.deepEqual(disk.todos.filter((task) => task.projectId === foreign.id), [privateTodo]);
      assert.ok(f.scopes.filter((scope) => scope.kind === 'project').every((scope) => scope.projectId === project.id));
    } finally { await f.runtime.shutdown(); }
  });

  await t.test('moves serialize across lists, preserve ties and recheck both forms of deletion', async (child) => {
    const f = await setup(child);
    try {
      const first = sprint('First source');
      const second = sprint('Second destination');
      const soonDeleted = sprint('Delete while moving');
      const a = todo('Move A', { sprintId: first.id, order: 4 });
      const b = todo('Move B', { sprintId: first.id, order: 4 });
      const unchanged = todo('Untouched column', { sprintId: first.id, order: 13, status: 'in_review' });
      const dest = todo('Existing destination', { sprintId: second.id, status: 'in_progress', order: 9 });
      const backlog = todo('Backlog task', { order: 11 });
      await f.seed([first, second, soonDeleted], [a, b, unchanged, dest, backlog]);
      const move = (id: string, body: object) => f.send<{ todo: Todo }>('POST', todoPath(id) + '/move', 200, body);
      const bad = await f.send('POST', todoPath(a.id) + '/move', 404, { sprintId: privateSprint.id, position: 0 });
      assert.deepEqual(bad.error.details, [{ path: 'sprintId', message: 'Sprint not found' }]);
      await move(b.id, { position: 999 });
      assert.deepEqual((await f.readTodos()).slice(0, 2).map((task) => [task.id, task.order]), [[a.id, 0], [b.id, 1]]);
      await raceWrites(f,
        () => move(a.id, { sprintId: second.id, status: 'in_progress', position: 0 }),
        () => move(backlog.id, { sprintId: second.id, status: 'in_progress', position: 1 }));
      const board = await f.send<SprintBoardResponse>('GET', sprintPath(second.id) + '/todos', 200);
      assert.deepEqual(board.columns.in_progress.map((task) => [task.id, task.order]), [[a.id, 0], [backlog.id, 1], [dest.id, 2]]);
      assert.equal(board.sprint.stats.totalTodos, 3);
      assert.equal((await f.getTodo(b.id)).order, 0);
      assert.deepEqual(await f.getTodo(unchanged.id), unchanged);
      assert.equal(new Set(ids(await f.readTodos())).size, 5);
      const moved = await move(a.id, { status: 'done', position: 0 });
      assert.ok(moved.todo.completedAt);
      const { todo: restored } = await f.send<{ todo: Todo }>('PATCH', todoPath(a.id), 200, { sprintId: null, status: 'todo' });
      assert.equal(restored.sprintId, null);
      assert.equal(restored.completedAt, null);
      const [, deletedTask] = await raceWrites(f,
        () => f.send('DELETE', todoPath(a.id), 204),
        () => f.send('POST', todoPath(a.id) + '/move', 404, { sprintId: second.id, position: 1 }));
      assert.deepEqual(deletedTask, notFound('Todo'));
      const [, deletedTarget] = await raceWrites(f,
        () => f.send('DELETE', sprintPath(soonDeleted.id), 204),
        () => f.send('POST', todoPath(b.id) + '/move', 404, { sprintId: soonDeleted.id, position: 0 }));
      assert.equal(deletedTarget.error.details?.[0]?.path, 'sprintId');
      assert.equal((await f.getTodo(b.id)).sprintId, first.id);
      const disk = await f.disk();
      assert.deepEqual(disk.todos.filter((task) => task.projectId === foreign.id), [privateTodo]);
      assert.ok(disk.todos.every((task) => task.sprintId === null ||
        disk.sprints.some((sprint) => sprint.id === task.sprintId && sprint.projectId === task.projectId)));
    } finally { await f.runtime.shutdown(); }
  });

  await t.test('failure inside a multi-step transaction rolls back completion, todo deletion and bulk counters', async (child) => {
    const f = await setup(child);
    try {
      const active = sprint('Rollback sprint', { status: 'active' });
      const unfinished = todo('Unfinished rollback', { sprintId: active.id, order: 3 });
      const backlog = todo('Existing backlog', { order: 4 });
      await f.seed([active], [unfinished, backlog]);
      const bytes = await f.bytes();
      let reached = false;
      f.hooks.wrapWrite = (tx) => ({
        ...tx,
        async updateSprint(id, changes) {
          const pending = await tx.findTodoInProject(project.id, unfinished.id);
          assert.equal(pending?.sprintId, null);
          assert.equal(await tx.updateSprint(id, changes), true);
          reached = true;
          throw new Error('synthetic failure after completion work');
        },
      });
      assert.deepEqual(await f.send('POST', sprintPath(active.id) + '/complete', 500, {}), internal);
      assert.equal(reached, true);
      assert.equal((await f.getSprint(active.id)).status, 'active');
      assert.deepEqual(await f.getTodo(unfinished.id), unfinished);
      assert.deepEqual(await f.getTodo(backlog.id), backlog);
      assert.deepEqual(await f.bytes(), bytes);

      reached = false;
      f.hooks.wrapWrite = (tx) => ({
        ...tx,
        async setTodoOrders(changes) {
          assert.equal(await tx.findTodoInProject(project.id, backlog.id), undefined);
          await tx.setTodoOrders(changes);
          reached = true;
          throw new Error('synthetic failure after deletion and renumbering');
        },
      });
      assert.deepEqual(await f.send('DELETE', todoPath(backlog.id), 500), internal);
      assert.equal(reached, true);
      assert.deepEqual(await f.getTodo(backlog.id), backlog);
      assert.deepEqual(await f.bytes(), bytes);

      reached = false;
      f.hooks.wrapWrite = (tx) => ({
        ...tx,
        async updateProject(id, patch) {
          await tx.updateProject(id, patch);
          assert.equal((await tx.findOwnedProject(owner.id, id))?.nextTodoNumber, 25);
          assert.equal((await tx.listProjectTodos(id)).length, 4);
          reached = true;
          throw new Error('synthetic failure after bulk inserts and increment');
        },
      });
      assert.deepEqual(await f.send('POST', projectPath + '/todos/bulk', 500, { todos: [{ title: 'One' }, { title: 'Two' }] }), internal);
      assert.equal(reached, true);
      assert.deepEqual(await f.bytes(), bytes);
      assert.equal((await f.storedProject())?.nextTodoNumber, 23);
      assert.deepEqual(await f.readTodos(), [unfinished, backlog]);
      delete f.hooks.wrapWrite;
      const { todo: after } = await f.send<{ todo: Todo }>('POST', projectPath + '/todos', 201, { title: 'After rollback' });
      assert.equal(after.key, 'PRJ-23');
      assert.equal(after.order, 5);
    } finally { await f.runtime.shutdown(); }
  });

  await t.test('known replacement failure leaves the project and all descendants intact and permits the next write', async (child) => {
    const f = await setup(child);
    try {
      const planned = sprint('Deletion rollback');
      const task = todo('Deletion child', { sprintId: planned.id, order: 9 });
      await f.seed([planned], [task]);
      const before = await f.bytes();
      let attempts = 0;
      f.hooks.replace = async () => { attempts++; throw new Error('synthetic refused replacement'); };
      assert.deepEqual(await f.send('DELETE', projectPath, 500), internal);
      assert.equal(attempts, 1);
      assert.deepEqual(await f.bytes(), before);
      assert.deepEqual(await f.getTodo(task.id), task);
      assert.equal((await f.getSprint(planned.id)).stats.totalTodos, 1);
      assert.deepEqual(await f.storedProject(), project);
      assert.deepEqual(await readdir(f.directory), ['db.json']);
      delete f.hooks.replace;
      await f.send('DELETE', projectPath, 204);
      assert.equal(await f.storedProject(), undefined);
      const disk = await f.disk();
      assert.deepEqual(disk.todos, [privateTodo]);
      assert.deepEqual(disk.sprints, [privateSprint]);
    } finally { await f.runtime.shutdown(); }
  });

  await t.test('unknown bulk commit returns HTTP 500 once, retains evidence and blocks future writes', async (child) => {
    const f = await setup(child);
    try {
      const before = await f.bytes();
      let attempts = 0;
      let callbacks = 0;
      f.hooks.wrapWrite = (tx) => { callbacks++; return tx; };
      f.hooks.replace = async (source, destination) => {
        attempts++;
        await copyFile(source, destination);
        throw new Error('synthetic ambiguous replacement outcome');
      };
      assert.deepEqual(await f.send('POST', projectPath + '/todos/bulk', 500, { todos: [{ title: 'One' }, { title: 'Two' }] }), internal);
      assert.equal(attempts, 1);
      assert.equal(callbacks, 1);
      assert.deepEqual(await f.readTodos(), []);
      assert.equal((await f.storedProject())?.nextTodoNumber, 23);
      const files = await readdir(f.directory);
      const candidates = files.filter((name) => name !== 'db.json');
      assert.equal(candidates.length, 1);
      const evidence = candidates[0]!;
      assert.match(evidence, /^\.db\.json\..+\.tmp$/);
      const observed = await f.bytes();
      assert.notDeepEqual(observed, before);
      assert.deepEqual(observed, await readFile(join(f.directory, evidence)));
      const candidate = await f.disk();
      assert.equal(candidate.projects.find((p) => p.id === project.id)?.nextTodoNumber, 25);
      assert.deepEqual(candidate.todos.filter((task) => task.projectId === project.id).map((task) => task.key), ['PRJ-23', 'PRJ-24']);
      assert.deepEqual(await f.send('POST', projectPath + '/todos', 500, { title: 'Blocked' }), internal);
      assert.equal(callbacks, 1);
      assert.equal(attempts, 1);
      assert.deepEqual(await f.bytes(), observed);
      assert.deepEqual(await readFile(join(f.directory, evidence)), observed);
    } finally { await f.runtime.shutdown(); }
  });

  await t.test('HTTP success and updated CP2 reads wait for the real replacement', async (child) => {
    const f = await setup(child);
    const reached = gate();
    const resume = gate();
    let stream: ServerResponse | undefined;
    f.server.prependOnceListener('request', (_req, res) => { stream = res; });
    f.hooks.replace = async (source, destination) => {
      reached.release();
      await resume.ready;
      await rename(source, destination);
    };
    const pending = f.send<{ todo: Todo }>('POST', projectPath + '/todos', 201, { title: 'Pending commit' });
    void pending.catch(() => {});
    try {
      const before = await f.bytes();
      await withDeadline(Promise.race([reached.ready, pending.then(() => { throw new Error('Sent HTTP success before replacement'); })]));
      assert.equal(stream?.headersSent, false);
      assert.equal((await f.send<{ project: ProjectWithStats }>('GET', projectPath, 200)).project.stats.totalTodos, 0);
      assert.deepEqual(await f.bytes(), before);
      resume.release();
      const { todo: created } = await withDeadline(pending);
      assert.deepEqual(await f.getTodo(created.id), created);
      assert.equal((await f.send<{ project: ProjectWithStats }>('GET', projectPath, 200)).project.stats.backlogCount, 1);
    } finally {
      resume.release();
      await pending.catch(() => {});
      await f.runtime.shutdown();
    }
  });

  for (const phase of ['before-write', 'before-replace'] as const) {
    await t.test(`shutdown drains an accepted disconnected write ${phase}`, async (child) => {
      const f = await setup(child);
      const task = todo('Persist after disconnect');
      await f.seed([], [task]);
      const reached = gate();
      const resume = gate();
      let pauses = 0;
      let closed = 0;
      f.hooks.close = () => { closed++; };
      const pause = async () => {
        if (pauses++ !== 0) return;
        reached.release();
        await resume.ready;
      };
      if (phase === 'before-write') {
        f.hooks.wrapRead = (tx) => ({
          ...tx,
          async findTodoProject(...args) {
            await pause();
            return tx.findTodoProject(...args);
          },
        });
      } else {
        f.hooks.replace = async (source, destination) => {
          await pause();
          await rename(source, destination);
        };
      }
      const body = JSON.stringify({ title: 'Committed despite disconnect' });
      const client = request(f.base + todoPath(task.id), {
        method: 'PATCH', headers: { Authorization: `Bearer ${f.token}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      });
      client.on('error', () => {}); // The test destroys the transport intentionally.
      client.on('response', (res) => res.resume());
      client.end(body);
      try {
        await withDeadline(reached.ready);
        assert.equal(f.scopes.length, phase === 'before-write' ? 0 : 1);
        const listenerClosed = once(f.server, 'close');
        const shuttingDown = f.runtime.shutdown();
        assert.equal(f.runtime.shutdown(), shuttingDown);
        client.destroy();
        await withDeadline(listenerClosed);
        assert.equal(closed, 0);
        assert.equal((await f.disk()).todos.find((row) => row.id === task.id)?.title, task.title);
        resume.release();
        await withDeadline(shuttingDown);
        assert.equal(closed, 1);
        assert.equal(f.scopes.length, 1);
        assert.equal((await f.disk()).todos.find((row) => row.id === task.id)?.title, 'Committed despite disconnect');
        await assert.rejects(f.storage.read((tx) => tx.findUserById(owner.id)), { code: 'CLOSED' });
      } finally {
        client.destroy();
        resume.release();
        await f.runtime.shutdown();
      }
    });
  }

  await t.test('isolated routers and composition imports leave the old singleton unopened', async () => {
    await assert.rejects(stat(legacyDirectory), { code: 'ENOENT' });
    const { prepareApplication } = await import('../composition.js');
    assert.equal(typeof prepareApplication, 'function');
    await assert.rejects(stat(legacyDirectory), { code: 'ENOENT' });
  });
});
