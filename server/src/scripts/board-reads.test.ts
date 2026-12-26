import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile, stat } from 'node:fs/promises';
import { request } from 'node:http';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import express from 'express';
import { initializeJsonStorage } from '../db/json-storage.js';
import type { ReadTx, Storage } from '../db/storage.js';
import { runApplication } from '../http-lifecycle.js';
import { readProjectWithStats } from '../services/board-read.service.js';
import { toSprint, toTodo } from '../services/board-views.js';
import type { ApiErrorBody, ProjectWithStats, Sprint, SprintBoardResponse, Todo } from '../types/api.js';
import { fixtureId, gate, later, now, owner, ownerScope, project, projectScope, sprint, testFile, todo, withDeadline } from './storage-fixtures.js';

const other = { ...owner, id: fixtureId('board-other-user'), email: 'other@example.test' };
const foreign = { ...project, id: fixtureId('board-foreign-project'), userId: other.id };
const newer = { ...project, id: fixtureId('board-newer-project'), key: 'NEW', updatedAt: later };
const tied = { ...project, id: fixtureId('board-tied-project'), key: 'TIE' };
const active = sprint('Active', { status: 'active', startedAt: now });
const planned = sprint('Planned');
const plannedTie = sprint('Planned tie');
const plannedLater = sprint('Planned later', { createdAt: later });
const emptyStats = { totalTodos: 0, doneTodos: 0, totalPoints: 0, donePoints: 0,
  byStatus: { todo: 0, in_progress: 0, in_review: 0, done: 0 } };
const completed = sprint('Completed', {
  status: 'completed', startedAt: now, completedAt: later,
  completedStats: { ...emptyStats, totalTodos: 1, carriedOver: 1, byStatus: { ...emptyStats.byStatus, todo: 1 } },
  summary: { content: 'Synthetic summary', source: 'mock', generatedAt: later },
});
const completedEarlier = { ...completed, id: fixtureId('board-earlier-completed'), completedAt: now };
const foreignSprint = sprint('Private', { projectId: foreign.id });
const foreignTodo = todo('Private', { projectId: foreign.id, sprintId: foreignSprint.id });
const backlogFirst = todo('Backlog first', { status: 'in_review', order: 0 });
const backlogSecond = todo('Backlog second', { order: 1 });
const done = todo('Done', { sprintId: active.id, status: 'done', storyPoints: 5, completedAt: later });
const columnLate = todo('Created later', { sprintId: active.id, createdAt: later });
const columnFirst = todo('First tie', {
  sprintId: active.id, storyPoints: 3, priority: 'high', type: 'bug', description: 'Details',
  labels: ['Needs Review'], key: 'PRJ-22',
});
const columnSecond = todo('Second tie', { sprintId: active.id });
const columnLast = todo('Higher order', { sprintId: active.id, order: 1 });
const liveStats = { totalTodos: 5, doneTodos: 1, totalPoints: 8, donePoints: 5,
  byStatus: { ...emptyStats.byStatus, todo: 4, done: 1 } };
const projectsPath = '/projects';
const projectPath = `${projectsPath}/${project.id}`;
const boardPath = `/sprints/${active.id}/todos`;
const activeSummary = { id: active.id, name: active.name };

function decorateReads(storage: Storage, decorate: (tx: ReadTx) => ReadTx): Storage {
  return {
    read: (run) => storage.read((tx) => run(decorate(tx))),
    write: (scope, run) => storage.write(scope, run),
    close: () => storage.close(),
  };
}

async function setup(t: TestContext, decorate?: (tx: ReadTx) => ReadTx, onClose?: () => void) {
  const fixture = await testFile(t);
  const storage = await initializeJsonStorage(fixture.file);
  fixture.stores.add(storage);
  await storage.write({ kind: 'registration', email: owner.email }, (tx) => tx.insertUser(owner));
  await storage.write({ kind: 'registration', email: other.email }, (tx) => tx.insertUser(other));
  await storage.write(ownerScope, async (tx) => {
    for (const p of [project, newer, tied]) await tx.insertProject(p);
  });
  await storage.write({ kind: 'owner', ownerId: other.id }, (tx) => tx.insertProject(foreign));
  await storage.write(projectScope, async (tx) => {
    for (const s of [completedEarlier, plannedLater, planned, active, plannedTie, completed]) await tx.insertSprint(s);
    for (const task of [backlogSecond, columnLate, done, columnFirst, columnSecond, columnLast, backlogFirst]) {
      await tx.insertTodo(task);
    }
  });
  await storage.write({ kind: 'project', ownerId: other.id, projectId: foreign.id }, async (tx) => {
    await tx.insertSprint(foreignSprint);
    await tx.insertTodo(foreignTodo);
  });
  const injected = decorate ? decorateReads(storage, decorate) : storage;
  const { createBoardReadRouter } = await import('../routes/board-read.routes.js');
  const { createRequireAuth } = await import('../middleware/auth.js');
  const { errorHandler } = await import('../middleware/errorHandler.js');
  const { signToken } = await import('../lib/jwt.js');
  const app = express();
  app.use('/api', createRequireAuth(injected), createBoardReadRouter(injected));
  app.use(errorHandler);
  const host = '127.0.0.1';
  const runtime = runApplication(async () => ({
    listen: { host, port: 0 }, createApp: () => app,
    close: async () => { onClose?.(); await injected.close(); },
  }));
  const server = await withDeadline(runtime.ready);
  assert.ok(server);
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://${host}:${address.port}/api`;
  const headers = { Authorization: `Bearer ${signToken(owner.id)}` };
  async function get<T>(path: string, expectedStatus = 200) {
    const res = await fetch(base + path, { headers });
    const body = await res.json();
    assert.equal(res.status, expectedStatus, JSON.stringify(body));
    return body as T;
  }
  return { ...fixture, storage, server, runtime, base, headers, get };
}

const ids = (rows: readonly { id: string }[]) => rows.map((row) => row.id);

test('CP2 board reads with the JSON adapter and isolated HTTP fixtures', async (t) => {
  const guard = await testFile(t);
  const legacyDirectory = join(guard.directory, 'legacy-must-remain-absent');
  process.env.DOTENV_CONFIG_PATH = join(guard.directory, 'unused.env');
  process.env.DOTENV_CONFIG_OVERRIDE = 'false';
  process.env.NODE_ENV = 'test';
  process.env.JWT_SECRET = 'cp2-synthetic-test-signing-key-only';
  process.env.DATA_FILE = join(legacyDirectory, 'db.json');
  process.env.AI_API_KEY = '';

  await t.test('owned projects, full project view, counts, stable ordering and one view read per request', async (child) => {
    let reads = 0;
    const f = await setup(child, (tx) => { reads++; return tx; });
    try {
      const before = await readFile(f.file);
      const { projects } = await f.get<{ projects: ProjectWithStats[] }>(projectsPath);
      assert.equal(reads, 2); // Auth and one transaction for the complete collection.
      assert.deepEqual(ids(projects), ids([newer, project, tied]));
      assert.deepEqual(projects[0]?.stats, { backlogCount: 0, totalTodos: 0, activeSprint: null });
      const expected = {
        id: project.id, key: project.key, name: project.name, description: '',
        createdAt: now, updatedAt: now, stats: { backlogCount: 2, totalTodos: 7, activeSprint: activeSummary },
      };
      assert.deepEqual(projects[1], { ...expected, role: 'owner' });
      assert.deepEqual(await f.get(projectPath), { project: expected });
      assert.equal(reads, 4);
      const stored = await f.storage.read((tx) => tx.findOwnedProject(owner.id, project.id));
      assert.equal(stored?.nextTodoNumber, 23);
      assert.equal(stored?.nextSprintNumber, 12);
      assert.deepEqual(await readFile(f.file), before);
    } finally { await f.runtime.shutdown(); }
  });

  await t.test('the sprint, board and todo views preserve shapes, filters, nulls and stable ties', async (child) => {
    const f = await setup(child);
    try {
      const list = await f.get<{ sprints: Sprint[] }>(projectPath + '/sprints');
      assert.deepEqual(ids(list.sprints), ids([active, planned, plannedTie, plannedLater, completed, completedEarlier]));
      const { sprint: historic } = await f.get<{ sprint: Sprint }>(`/sprints/${completed.id}`);
      assert.deepEqual(historic, { ...completed, stats: emptyStats });
      const board = await f.get<SprintBoardResponse>(boardPath);
      assert.deepEqual(board, {
        sprint: { ...active, stats: liveStats },
        columns: { todo: [columnFirst, columnSecond, columnLate, columnLast], in_progress: [], in_review: [], done: [done] },
      });
      const path = projectPath + '/todos';
      const query = async (suffix = '') => ids((await f.get<{ todos: Todo[] }>(path + suffix)).todos);
      assert.deepEqual(await query(), ids([backlogFirst, backlogSecond, columnFirst, columnSecond, columnLate, columnLast, done]));
      assert.deepEqual(await query('?sprintId=backlog'), ids([backlogFirst, backlogSecond]));
      assert.deepEqual(await query(`?sprintId=${planned.id}`), []);
      assert.deepEqual(await query(`?sprintId=${active.id}&status=done`), ids([done]));
      assert.deepEqual(await query('?priority=high&type=bug&status=todo&search=%20needs%20REVIEW%20'), ids([columnFirst]));
      for (const search of ['prj-22', 'FIRST%20tiE', 'deTAils']) {
        assert.deepEqual(await query('?search=' + search), ids([columnFirst]));
      }
      assert.deepEqual(await f.get(`/todos/${backlogFirst.id}`), { todo: backlogFirst });
    } finally { await f.runtime.shutdown(); }
  });

  await t.test('foreign and absent resources return identical 404s before query validation', async (child) => {
    const f = await setup(child);
    try {
      const cases = [
        ['Project', [`/projects/${foreign.id}`, '/projects/missing', `/projects/${foreign.id}/sprints`,
          '/projects/missing/sprints', `/projects/${foreign.id}/todos?status=invalid`, '/projects/missing/todos']],
        ['Sprint', [`/sprints/${foreignSprint.id}`, '/sprints/missing', `/sprints/${foreignSprint.id}/todos`, '/sprints/missing/todos']],
        ['Todo', [`/todos/${foreignTodo.id}`, '/todos/missing']],
      ] as const;
      for (const [resource, paths] of cases) {
        for (const path of paths) {
          assert.deepEqual(await f.get(path, 404), { error: { code: 'NOT_FOUND', message: `${resource} not found` } });
        }
      }
      const { error } = await f.get<ApiErrorBody>(projectPath + '/todos?status=invalid', 400);
      assert.equal(error.code, 'VALIDATION_ERROR');
      assert.equal(error.details?.[0]?.path, 'status');
    } finally { await f.runtime.shutdown(); }
  });

  await t.test('project and board snapshots survive a concurrent real commit', async (child) => {
    const projectEntered = gate();
    const boardEntered = gate();
    const resume = gate();
    let pauseProject = true;
    let pauseBoard = true;
    const f = await setup(child, (tx) => ({
      ...tx,
      async listProjectTodos(...args) {
        if (pauseProject) { pauseProject = false; projectEntered.release(); await resume.ready; }
        return tx.listProjectTodos(...args);
      },
      async listOrderedTodos(...args) {
        if (pauseBoard) { pauseBoard = false; boardEntered.release(); await resume.ready; }
        return tx.listOrderedTodos(...args);
      },
    }));
    const pending = Promise.all([f.get<{ project: ProjectWithStats }>(projectPath), f.get<SprintBoardResponse>(boardPath)]);
    try {
      await withDeadline(Promise.race([Promise.all([projectEntered.ready, boardEntered.ready]), pending.then(() => {
        throw new Error('Both reads must be blocked before the commit.');
      })]));
      const newTask = todo('New done task', { sprintId: active.id, status: 'done', order: 1, storyPoints: 2, completedAt: later });
      await withDeadline(f.storage.write(projectScope, async (tx) => {
        await tx.updateProject(project.id, { name: 'Updated project', updatedAt: later });
        await tx.updateSprint(active.id, { name: 'Former active', status: 'planned' });
        await tx.updateSprint(planned.id, { status: 'active', startedAt: later });
        await tx.insertTodo(todo('New backlog', { order: 2 }));
        await tx.insertTodo(newTask);
      }));
      resume.release();
      const [old, oldBoard] = await withDeadline(pending);
      assert.equal(old.project.name, project.name);
      assert.deepEqual(old.project.stats, { backlogCount: 2, totalTodos: 7, activeSprint: activeSummary });
      assert.equal(oldBoard.sprint.name, active.name);
      assert.equal(oldBoard.sprint.status, 'active');
      assert.deepEqual(oldBoard.sprint.stats, liveStats);
      assert.deepEqual(oldBoard.columns.done, [done]);
      assert.deepEqual(ids(oldBoard.columns.todo), ids([columnFirst, columnSecond, columnLate, columnLast]));
      const latest = await f.get<{ project: ProjectWithStats }>(projectPath);
      const latestBoard = await f.get<SprintBoardResponse>(boardPath);
      assert.equal(latest.project.name, 'Updated project');
      assert.deepEqual(latest.project.stats, { backlogCount: 3, totalTodos: 9, activeSprint: { id: planned.id, name: planned.name } });
      assert.equal(latestBoard.sprint.name, 'Former active');
      assert.equal(latestBoard.sprint.status, 'planned');
      assert.deepEqual(latestBoard.sprint.stats, { totalTodos: 6, doneTodos: 2, totalPoints: 10, donePoints: 7,
        byStatus: { ...liveStats.byStatus, done: 2 } });
      assert.deepEqual(latestBoard.columns.done, [done, newTask]);
      const disk = JSON.parse(await readFile(f.file, 'utf8'));
      assert.equal(disk.projects.find((p: { id: string }) => p.id === project.id).name, 'Updated project');
    } finally {
      resume.release();
      await pending.catch(() => {});
      await f.runtime.shutdown();
    }
  });

  await t.test('mutating returned snapshots and response objects cannot modify committed state', async (child) => {
    const f = await setup(child);
    try {
      const before = await readFile(f.file);
      const detached = await f.storage.read(async (tx) => {
        const row = await tx.findOwnedProject(owner.id, project.id);
        const historical = await tx.findOwnedSprint(owner.id, completed.id);
        const task = await tx.findOwnedTodo(owner.id, done.id);
        assert.ok(row && historical && task);
        return { row, project: await readProjectWithStats(tx, row), sprint: toSprint(historical.sprint, []), todo: toTodo(task.todo) };
      });
      assert.equal(Reflect.set(detached.row, 'name', 'mutated'), true);
      detached.project.stats.backlogCount = 99;
      detached.todo.labels.push('mutated');
      assert.ok(detached.sprint.completedStats && detached.sprint.summary);
      detached.sprint.completedStats.byStatus.todo = 99;
      detached.sprint.summary.content = 'mutated';
      const row = await f.storage.read((tx) => tx.findOwnedProject(owner.id, project.id));
      assert.equal(row?.name, project.name);
      const fresh = await f.get<{ project: ProjectWithStats }>(projectPath);
      assert.equal(fresh.project.stats.backlogCount, 2);
      assert.deepEqual(await f.get(`/todos/${done.id}`), { todo: done });
      assert.deepEqual(await f.get(`/sprints/${completed.id}`), { sprint: { ...completed, stats: emptyStats } });
      assert.deepEqual(await readFile(f.file), before);
    } finally { await f.runtime.shutdown(); }
  });

  await t.test('shutdown tracks an accepted board read after the HTTP client disconnects', async (child) => {
    const entered = gate();
    const resume = gate();
    let finalizers = 0;
    const f = await setup(child, (tx) => ({
      ...tx,
      async listOrderedTodos(...args) {
        entered.release();
        await resume.ready;
        return tx.listOrderedTodos(...args);
      },
    }), () => { finalizers++; });
    const client = request(f.base + boardPath, { headers: f.headers });
    client.on('response', (res) => res.resume());
    client.on('error', () => {}); // The test intentionally destroys the transport.
    client.end();
    try {
      await withDeadline(entered.ready);
      const listenerClosed = once(f.server, 'close');
      const stopping = f.runtime.shutdown();
      client.destroy();
      await withDeadline(listenerClosed);
      assert.equal(finalizers, 0);
      resume.release();
      await withDeadline(stopping);
      assert.equal(finalizers, 1);
      await assert.rejects(f.storage.read((tx) => tx.findUserById(owner.id)), { code: 'CLOSED' });
    } finally {
      client.destroy();
      resume.release();
      await f.runtime.shutdown();
    }
  });

  await t.test('the legacy singleton is never constructed by this import and HTTP graph', async () => {
    await assert.rejects(stat(legacyDirectory), { code: 'ENOENT' });
  });
});
