import assert from 'node:assert/strict';
import { once } from 'node:events';
import { join } from 'node:path';
import express from 'express';
import { z } from 'zod';
import type { Storage } from '../db/storage.js';
import { withDeadline } from './storage-fixtures.js';

export function useLocalHttpEnvironment(directory: string) {
  process.env.NODE_ENV = 'test';
  process.env.DOTENV_CONFIG_PATH = join(directory, 'unused.env');
  process.env.DOTENV_CONFIG_OVERRIDE = 'false';
  process.env.DATA_FILE = join(directory, 'unused-db.json');
  process.env.AI_API_KEY = '';
}

export async function withWriteRouter<T>(storage: Storage, run: (base: string) => Promise<T>) {
  const [
    { createAuthRouter }, { createRequireAuth }, { createProjectsRouter }, { createSprintsRouter },
    { createTodosRouter }, { createBoardReadRouter }, { createAiRouter }, { errorHandler },
  ] = await Promise.all([
    import('../routes/auth.routes.js'), import('../middleware/auth.js'), import('../routes/projects.routes.js'),
    import('../routes/sprints.routes.js'), import('../routes/todos.routes.js'), import('../routes/board-read.routes.js'),
    import('../routes/ai.routes.js'), import('../middleware/errorHandler.js'),
  ]);
  const app = express();
  app.use(express.json());
  app.use('/api/auth', createAuthRouter(storage));
  app.use('/api', createRequireAuth(storage));
  app.use('/api/projects', createProjectsRouter(storage));
  app.use('/api', createSprintsRouter(storage), createTodosRouter(storage), createBoardReadRouter(storage), createAiRouter(storage));
  app.use(errorHandler);
  const server = app.listen(0, '127.0.0.1');
  try {
    await withDeadline(once(server, 'listening'));
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    return await run(`http://127.0.0.1:${address.port}/api`);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

const id = z.object({ id: z.uuid() });
const auth = z.object({ token: z.string().min(1), user: id });
const project = z.object({ project: id });
const sprint = z.object({ sprint: id });
const todo = z.object({ todo: id });
const todos = z.object({ todos: z.array(id) });
const errorBody = z.object({ error: z.object({ code: z.string(), details: z.array(z.object({ path: z.string() })).optional() }) });
const registration = { name: 'Test User', email: 'http-write@example.test', password: 'fixture-password' };

export async function exerciseWriteRoutes(storage: Storage, foreignProject: string, serve = withWriteRouter) {
  return serve(storage, async (base) => {
    const recorded: unknown[] = [];
    const aliases = new Map<string, string>();
    let token = '';
    async function call(method: string, path: string, expected: number, body?: unknown) {
      const response = await fetch(base + path, {
        method, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(5000),
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      });
      assert.equal(response.status, expected, `${method} ${path}`);
      const content: unknown = expected === 204 ? null : await response.json();
      recorded.push({ status: response.status, content });
      return content;
    }
    const invalid = await call('POST', '/auth/register', 400, { ...registration, name: 'bad\u0000name' });
    assert.equal(errorBody.parse(invalid).error.code, 'VALIDATION_ERROR');
    const identity = auth.parse(await call('POST', '/auth/register', 201, registration));
    token = identity.token;
    aliases.set(token, '<token>');
    aliases.set(identity.user.id, '<owner>');
    await call('POST', '/auth/register', 409, registration);
    const description = 'عربي 😀\n\t a%_ \\u0000';
    const invalidProject = await call('POST', '/projects', 400, { name: 'Project', description: 'prefix\u0000suffix' });
    assert.deepEqual(errorBody.parse(invalidProject).error.details, [{ path: 'description' }]);
    const p = project.parse(await call('POST', '/projects', 201, { name: 'Project', key: 'HTTP', description })).project.id;
    aliases.set(p, '<project>');
    const path = '/projects/' + p;
    await call('POST', '/projects', 409, { name: 'Explicit duplicate', key: 'HTTP' });
    await call('PATCH', path, 400, { description: 'bad\u0000patch' });
    await call('PATCH', path, 200, { name: 'Edited Project', key: 'TEST' });
    await call('PATCH', '/projects/' + foreignProject, 404, { name: 'Foreign' });
    await call('GET', path + '/todos?search=%00', 400);
    await call('GET', '/projects/%00', 400);
    const first = todo.parse(await call('POST', path + '/todos', 201, { title: 'عربي 100%_', labels: ['İstanbul', 'test'] })).todo.id;
    aliases.set(first, '<first>');
    const bulk = todos.parse(await call('POST', path + '/todos/bulk', 201, { todos: [{ title: 'Second' }, { title: 'Third' }] })).todos;
    assert.equal(bulk.length, 2);
    aliases.set(bulk[0]!.id, '<second>');
    aliases.set(bulk[1]!.id, '<third>');
    const s = sprint.parse(await call('POST', path + '/sprints', 201, { todoIds: [first] })).sprint.id;
    aliases.set(s, '<sprint>');
    await call('PATCH', '/sprints/' + s, 200, { goal: 'Parity هدف' });
    await call('POST', '/sprints/' + s + '/start', 200, { startDate: '2026-03-01' });
    await call('PATCH', '/todos/' + first, 200, { status: 'done' });
    await call('POST', '/todos/' + bulk[0]!.id + '/move', 200, { sprintId: s, position: 0 });
    await call('POST', '/sprints/' + s + '/complete', 200, {});
    await call('POST', '/sprints/' + s + '/ai/summary', 200);
    await call('GET', path + '/todos?search=' + encodeURIComponent('%_'), 200);
    const spare = sprint.parse(await call('POST', path + '/sprints', 201, { name: 'To delete' })).sprint.id;
    aliases.set(spare, '<planned>');
    await call('DELETE', '/sprints/' + spare, 204);
    await call('DELETE', '/todos/' + bulk[1]!.id, 204);
    const next = todo.parse(await call('POST', path + '/todos', 201, { title: 'Next after deletion' })).todo.id;
    aliases.set(next, '<next>');
    const finalState = await storage.read(async (tx) => ({
      project: await tx.findOwnedProject(identity.user.id, p),
      sprints: await tx.listProjectSprints(p),
      backlog: await tx.listOrderedTodos(p, null),
      todos: await tx.listProjectTodos(p),
    }));
    assert.equal(finalState.project?.nextTodoNumber, 5);
    assert.equal(finalState.project?.nextSprintNumber, 3);
    assert.equal(finalState.project?.description, description);
    assert.equal(finalState.sprints[0]?.completedStats?.carriedOver, 1);
    assert.equal(finalState.sprints[0]?.summary?.source, 'mock');
    assert.deepEqual(finalState.backlog.map(({ title, key }) => ({ title, key })),
      [{ title: 'Second', key: 'TEST-2' }, { title: 'Next after deletion', key: 'TEST-4' }]);
    await call('DELETE', path, 204);
    const cascade = await storage.read(async (tx) => Promise.all([
      tx.findOwnedProject(identity.user.id, p), tx.listProjectSprints(p), tx.listProjectTodos(p),
    ]));
    assert.deepEqual(cascade, [undefined, [], []]);

    // Replace only validated generated UUIDs and token values. Object keys, dates, ordering and all other fields are compared.
    function normalize(value: unknown): unknown {
      if (typeof value === 'string') return aliases.get(value) ?? value;
      if (Array.isArray(value)) return value.map(normalize);
      if (value !== null && typeof value === 'object') return Object.fromEntries(
        Object.entries(value).map(([key, child]) => [key, normalize(child)]),
      );
      return value;
    }
    return normalize({ recorded, finalState });
  });
}
