import assert from 'node:assert/strict';
import { once } from 'node:events';
import { copyFile, readFile, readdir, rename, stat } from 'node:fs/promises';
import { createServer, request, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import express from 'express';
import type { LlmMessage } from '../ai/client.js';
import { parseJsonData } from '../db/json-data.js';
import { initializeJsonStorage } from '../db/json-storage.js';
import type { ReadTx, Storage, WriteScope } from '../db/storage.js';
import { runApplication } from '../http-lifecycle.js';
import type { ApiErrorBody, ChatResponse, GenerateTodosResponse, PlanSprintResponse, SprintSummaryResponse } from '../types/api.js';
import { fixtureId, gate, insertProjectFixture, later, now, owner, project, projectScope, sprint, testFile, todo, withDeadline } from './storage-fixtures.js';

const host = '127.0.0.1';
const model = 'local-fixture';
const syntheticKey = 'cp4-synthetic-loopback-only';
const foreignUser = { ...owner, id: fixtureId('ai-other'), email: 'other@example.test' };
const foreignProject = { ...project, id: fixtureId('ai-other-project'), userId: foreignUser.id, name: 'Foreign project' };
const foreignSprint = sprint('Foreign active', { projectId: foreignProject.id, status: 'active' });
const foreignTask = todo('Foreign task', { projectId: foreignProject.id, storyPoints: 1 });
const active = sprint('Active fixture', { status: 'active', startedAt: now });
const planned = sprint('Planned fixture');
const historicalStats = {
  totalTodos: 4, doneTodos: 1, totalPoints: 13, donePoints: 5, carriedOver: 3,
  byStatus: { todo: 1, in_progress: 1, in_review: 1, done: 1 },
};
const completed = sprint('Completed fixture', { status: 'completed', startedAt: now, completedAt: later, completedStats: historicalStats });
const backlog = todo('Original backlog', { storyPoints: 3, priority: 'high' });
const bigger = todo('Big backlog item', { storyPoints: 8, order: 1 });
const small = todo('Small backlog item', { storyPoints: 2, order: 2 });
const unestimated = todo('Unestimated backlog', { order: 3 });
const activeTask = todo('Original sprint task', { storyPoints: 2, sprintId: active.id });
const oldTask = todo('Historic done task', { storyPoints: 5, sprintId: completed.id, status: 'done', completedAt: later });
const summaryPath = (id = active.id) => `/sprints/${id}/ai/summary`;
const assistantPath = (feature: string, id = project.id) => `/projects/${id}/ai/${feature}`;
const chatBody = { messages: [{ role: 'user', content: 'How is the sprint going?' }] };
const internal = { error: { code: 'INTERNAL_ERROR', message: 'Something went wrong on our side.' } };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

interface ProviderRequest {
  messages: LlmMessage[];
  model: string;
  max_tokens: number;
  temperature: number;
}

/** The production HTTP client can reach only this loopback stub in these tests. */
async function localProvider(t: TestContext) {
  type Answer = { status: number; text: string };
  const queue: { entered: (input: ProviderRequest) => void; reply: Promise<Answer> }[] = [];
  const releases: (() => void)[] = [];
  let requests = 0;
  let unexpected = 0;
  const server = createServer(async (req, res) => {
    try {
      requests++;
      assert.equal(req.method, 'POST');
      assert.equal(req.url, '/chat/completions');
      assert.ok(req.headers.authorization === `Bearer ${syntheticKey}`);
      const step = queue.shift();
      assert.ok(step, 'Unexpected provider request');
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const input = JSON.parse(Buffer.concat(chunks).toString('utf8')) as ProviderRequest;
      assert.equal(input.model, model);
      step.entered(input);
      const answer = await step.reply;
      res.writeHead(answer.status, { 'Content-Type': 'application/json' });
      res.end(answer.text);
    } catch {
      unexpected++;
      res.writeHead(500).end('Unexpected synthetic provider request');
    }
  });
  server.listen(0, host);
  await withDeadline(once(server, 'listening'));
  const address = server.address();
  assert.ok(address && typeof address !== 'string' && address.address === host);
  t.after(async () => {
    const remaining = queue.length;
    for (const release of releases) release();
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await withDeadline(closed);
    assert.equal(unexpected, 0);
    assert.equal(remaining, 0);
  });
  return {
    url: `http://${host}:${address.port}`,
    count: () => requests,
    next() {
      const entered = deferred<ProviderRequest>();
      const reply = deferred<Answer>();
      queue.push({ entered: entered.resolve, reply: reply.promise });
      const fail = (status = 503) => reply.resolve({ status, text: 'Synthetic upstream failure' });
      releases.push(fail);
      return {
        entered: entered.promise,
        answer: (content: string) => reply.resolve({ status: 200, text: JSON.stringify({ choices: [{ message: { content } }] }) }),
        fail,
      };
    },
  };
}

interface Hooks {
  read?(tx: ReadTx): ReadTx;
  replace?(source: string, destination: string): Promise<void>;
  afterWrite?(): Promise<void>;
  close?(): void;
}

async function setup(t: TestContext) {
  const fixture = await testFile(t);
  const hooks: Hooks = {};
  const storage = await initializeJsonStorage(fixture.file, { replace: (source, target) => (hooks.replace ?? rename)(source, target) });
  fixture.stores.add(storage);
  await insertProjectFixture(storage);
  await storage.write({ kind: 'registration', email: foreignUser.email }, (tx) => tx.insertUser(foreignUser));
  await storage.write({ kind: 'owner', ownerId: foreignUser.id }, (tx) => tx.insertProject(foreignProject));
  await storage.write({ kind: 'project', ownerId: foreignUser.id, projectId: foreignProject.id }, async (tx) => {
    await tx.insertSprint(foreignSprint);
    await tx.insertTodo(foreignTask);
  });
  await storage.write(projectScope, async (tx) => {
    for (const row of [active, planned, completed]) await tx.insertSprint(row);
    for (const row of [backlog, bigger, small, unestimated, activeTask, oldTask]) await tx.insertTodo(row);
  });
  const activity = { reads: 0, activeReads: 0, activeWrites: 0, scopes: [] as WriteScope[] };
  const injected: Storage = {
    async read(run) {
      activity.reads++;
      activity.activeReads++;
      try { return await storage.read((tx) => run(hooks.read?.(tx) ?? tx)); }
      finally { activity.activeReads--; }
    },
    async write(scope, run) {
      activity.scopes.push(scope);
      activity.activeWrites++;
      try {
        const result = await storage.write(scope, run);
        await hooks.afterWrite?.();
        return result;
      }
      finally { activity.activeWrites--; }
    },
    close: () => storage.close(),
  };
  const { createRequireAuth } = await import('../middleware/auth.js');
  const { createAiRouter } = await import('../routes/ai.routes.js');
  const { createBoardReadRouter } = await import('../routes/board-read.routes.js');
  const { createProjectsRouter } = await import('../routes/projects.routes.js');
  const { createSprintsRouter } = await import('../routes/sprints.routes.js');
  const { createTodosRouter } = await import('../routes/todos.routes.js');
  const { errorHandler } = await import('../middleware/errorHandler.js');
  const { signToken } = await import('../lib/jwt.js');
  const app = express();
  app.use(express.json());
  app.use('/api', createRequireAuth(injected), createAiRouter(injected), createBoardReadRouter(injected),
    createSprintsRouter(injected), createTodosRouter(injected));
  app.use('/api/projects', createProjectsRouter(injected));
  app.use(errorHandler);
  const runtime = runApplication(async () => ({
    listen: { host, port: 0 }, createApp: () => app,
    close: async () => { hooks.close?.(); await injected.close(); },
  }));
  const server = await withDeadline(runtime.ready);
  assert.ok(server);
  t.after(runtime.shutdown);
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://${host}:${address.port}/api`;
  const headers = { Authorization: `Bearer ${signToken(owner.id)}`, 'Content-Type': 'application/json' };
  async function send<T = ApiErrorBody>(method: string, path: string, status: number, body?: object): Promise<T> {
    const res = await fetch(base + path, { method, headers, body: body && JSON.stringify(body) });
    const result = res.status === 204 ? await res.text() : await res.json();
    assert.equal(res.status, status, JSON.stringify(result));
    return result as T;
  }
  return {
    ...fixture, storage, hooks, activity, runtime, server, base, headers, send,
    bytes: () => readFile(fixture.file),
    disk: async () => parseJsonData(await readFile(fixture.file, 'utf8')),
    storedSprint: (id = active.id) => storage.read((tx) => tx.findSprintInProject(project.id, id)),
  };
}

const promptText = (input: ProviderRequest) => input.messages.map(({ content }) => content).join('\n');
const notFound = (resource: string) => ({ error: { code: 'NOT_FOUND', message: `${resource} not found` } });
const plannedError = { error: { code: 'CONFLICT', message: 'A planned sprint has nothing to summarize yet. Start it first.' } };

test('CP4 isolated AI HTTP, local provider and JSON storage', async (t) => {
  const guard = await testFile(t);
  const legacyDirectory = join(guard.directory, 'legacy-must-remain-absent');
  const upstream = await localProvider(t);
  process.env.DATA_FILE = join(legacyDirectory, 'db.json');
  process.env.DOTENV_CONFIG_PATH = join(guard.directory, 'unused.env');
  process.env.DOTENV_CONFIG_OVERRIDE = 'false';
  process.env.NODE_ENV = 'test';
  process.env.JWT_SECRET = 'cp4-synthetic-test-signing-key-only';
  process.env.AI_API_KEY = syntheticKey;
  process.env.AI_BASE_URL = upstream.url;
  process.env.AI_MODEL = model;
  process.env.AI_TIMEOUT_MS = '10000';
  const { env } = await import('../config/env.js');
  assert.equal(env.AI_BASE_URL, upstream.url, 'The assistant client must use the loopback stub.');

  await t.test('status, ownership, eligibility and validation preserve the HTTP contract', async (child) => {
    const f = await setup(child);
    const calls = upstream.count();
    const bytes = await f.bytes();
    assert.deepEqual(await f.send('GET', '/ai/status', 200), { mode: 'ai', model });
    assert.equal(f.activity.reads, 1); // Only authentication reads storage.
    for (const feature of ['chat', 'generate-todos', 'plan-sprint']) {
      assert.deepEqual(await f.send('POST', assistantPath(feature, foreignProject.id), 404, {}), notFound('Project'));
    }
    assert.deepEqual(await f.send('POST', summaryPath(foreignSprint.id), 404), notFound('Sprint'));
    assert.deepEqual(await f.send('POST', summaryPath('missing'), 404), notFound('Sprint'));
    assert.deepEqual(await f.send('POST', summaryPath(planned.id), 409), plannedError);
    for (const [feature, field] of [['chat', 'messages'], ['generate-todos', 'prompt'], ['plan-sprint', 'capacity']]) {
      const result = await f.send('POST', assistantPath(feature!), 400, {});
      assert.equal(result.error.code, 'VALIDATION_ERROR');
      assert.equal(result.error.details?.[0]?.path, field);
    }
    assert.equal(upstream.count(), calls);
    assert.deepEqual(f.activity.scopes, []);
    assert.deepEqual(await f.bytes(), bytes);
  });

  await t.test('chat and draft generation capture coherent detached context across intervening commits', async (child) => {
    const f = await setup(child);
    async function exercise<T>(feature: string, body: object, initial: string, latest: string, answer: string) {
      const reached = gate();
      const resume = gate();
      const step = upstream.next();
      f.hooks.read = (tx) => ({
        ...tx,
        async listOrderedTodos(...args) {
          if (args[1] === null) { reached.release(); await resume.ready; }
          return tx.listOrderedTodos(...args);
        },
      });
      const pending = f.send<T>('POST', assistantPath(feature), 200, body);
      void pending.catch(() => {});
      try {
        await withDeadline(reached.ready);
        await withDeadline(f.storage.write(projectScope, async (tx) => {
          await tx.updateProject(project.id, { name: latest });
          await tx.updateTodo(backlog.id, { title: latest });
          await tx.updateSprint(active.id, { name: latest });
          await tx.updateTodo(activeTask.id, { title: latest });
        }));
        const expected = await f.bytes();
        resume.release();
        const input = await withDeadline(step.entered);
        assert.equal(f.activity.activeReads, 0);
        assert.equal(f.activity.activeWrites, 0);
        const prompt = promptText(input);
        assert.ok(prompt.includes(`Project: ${initial}`));
        assert.ok(!prompt.includes(latest));
        assert.ok(!prompt.includes(foreignTask.title));
        assert.ok(prompt.includes(initial === project.name ? activeTask.title : initial));
        assert.ok(prompt.includes(initial === project.name ? backlog.title : initial));
        step.answer(answer);
        const result = await withDeadline(pending);
        assert.deepEqual(await f.bytes(), expected);
        assert.equal(f.activity.scopes.length, 0);
        return result;
      } finally {
        resume.release();
        step.fail();
        delete f.hooks.read;
        await pending.catch(() => {});
      }
    }
    assert.deepEqual(await exercise<ChatResponse>('chat', chatBody, project.name, 'Updated context alpha', 'Fixture chat'), {
      message: { role: 'assistant', content: 'Fixture chat' }, source: 'ai',
    });
    const generated = await exercise<GenerateTodosResponse>('generate-todos', { prompt: 'Test checkout', count: 1 },
      'Updated context alpha', 'Updated context beta', JSON.stringify({ todos: [
        { title: 'Draft only', description: 'Details', type: 'task', priority: 'high', storyPoints: 4 },
        { title: 'Truncated draft', type: 'task', storyPoints: 1 },
      ] }));
    assert.deepEqual(generated, { todos: [{ title: 'Draft only', description: 'Details', type: 'task', priority: 'high', storyPoints: 3 }], source: 'ai' });
  });

  await t.test('planning validates proposed IDs, order and capacity against the same backlog snapshot', async (child) => {
    const f = await setup(child);
    const step = upstream.next();
    const pending = f.send<PlanSprintResponse>('POST', assistantPath('plan-sprint'), 200, { capacity: 5, focus: 'Fixture focus' });
    void pending.catch(() => {});
    try {
      const input = await withDeadline(step.entered);
      assert.equal(f.activity.activeReads, 0);
      assert.equal(f.activity.activeWrites, 0);
      assert.ok(promptText(input).includes(`[id:${backlog.id}]`));
      assert.ok(!promptText(input).includes(foreignTask.id));
      await withDeadline(f.send('PATCH', `/todos/${backlog.id}`, 200, { sprintId: active.id, storyPoints: 8 }));
      const bytes = await f.bytes();
      step.answer(JSON.stringify({ goal: '', todoIds: [foreignTask.id, bigger.id, backlog.id, backlog.id, activeTask.id, small.id, unestimated.id], reasoning: 'Fixture plan' }));
      assert.deepEqual(await withDeadline(pending), {
        goal: 'Fixture focus', todoIds: [backlog.id, small.id, unestimated.id], totalPoints: 5, reasoning: 'Fixture plan', source: 'ai',
      });
      assert.deepEqual(await f.bytes(), bytes);
      assert.deepEqual(f.activity.scopes, [projectScope]);
      const changed = await f.send('POST', `/projects/${project.id}/sprints`, 400, { todoIds: [backlog.id] });
      assert.equal(changed.error.details?.[0]?.path, 'todoIds.0');
    } finally { step.fail(); await pending.catch(() => {}); }
  });

  await t.test('detached project and sprint context cannot mutate committed records', async (child) => {
    const f = await setup(child);
    const before = await f.bytes();
    const { readProjectContext, readSprintContext } = await import('../ai/context.js');
    const detached = await f.storage.read(async (tx) => {
      const current = await tx.findOwnedProject(owner.id, project.id);
      assert.ok(current);
      return { project: await readProjectContext(tx, current), sprint: await readSprintContext(tx, owner.id, completed.id) };
    });
    assert.equal(Reflect.set(detached.project.project, 'name', 'Mutation outside read'), true);
    assert.ok(detached.project.backlog[0] && detached.sprint.sprint.completedStats);
    assert.equal(Reflect.set(detached.project.backlog[0], 'title', 'Mutated task'), true);
    assert.equal(Reflect.set(detached.sprint.sprint.completedStats.byStatus, 'done', 99), true);
    assert.deepEqual(await f.bytes(), before);
    const current = await f.storage.read((tx) => tx.findOwnedProject(owner.id, project.id));
    assert.deepEqual(current, project);
    assert.deepEqual(await f.storedSprint(completed.id), completed);
    assert.deepEqual(await f.storage.read((tx) => tx.findTodoInProject(project.id, backlog.id)), backlog);
  });

  await t.test('active and completed summary saves preserve current fields and historic stats', async (child) => {
    const f = await setup(child);
    const step = upstream.next();
    const pending = f.send<SprintSummaryResponse>('POST', summaryPath(), 200);
    void pending.catch(() => {});
    try {
      const input = await withDeadline(step.entered);
      assert.equal(input.max_tokens, 800);
      assert.equal(f.activity.activeReads, 0);
      assert.equal(f.activity.activeWrites, 0);
      assert.deepEqual(f.activity.scopes, []);
      assert.ok(promptText(input).includes(activeTask.title));
      await withDeadline(f.send('PATCH', `/todos/${activeTask.id}`, 200, { title: 'Changed while waiting', storyPoints: 5 }));
      await withDeadline(f.send('PATCH', `/sprints/${active.id}`, 200, { goal: 'New goal', name: 'New name' }));
      step.answer('Summary from the older snapshot');
      const response = await withDeadline(pending);
      assert.equal(response.summary.content, 'Summary from the older snapshot');
      assert.equal(response.summary.source, 'ai');
      assert.ok(Number.isFinite(Date.parse(response.summary.generatedAt)));
      assert.deepEqual(response.sprint.summary, response.summary);
      assert.equal(response.sprint.name, 'New name');
      assert.equal(response.sprint.goal, 'New goal');
      assert.equal(response.sprint.stats.totalPoints, 5);
      assert.equal(response.sprint.completedStats, null);
      assert.deepEqual(f.activity.scopes, [projectScope, projectScope, projectScope]);
      const disk = await f.disk();
      assert.equal(disk.todos.find(({ id }) => id === activeTask.id)?.title, 'Changed while waiting');
      assert.deepEqual(disk.sprints.find(({ id }) => id === active.id)?.summary, response.summary);
    } finally { step.fail(); await pending.catch(() => {}); }

    const historic = upstream.next();
    const saving = f.send<SprintSummaryResponse>('POST', summaryPath(completed.id), 200);
    void saving.catch(() => {});
    try {
      const input = await withDeadline(historic.entered);
      assert.ok(promptText(input).includes('1/4 todos, 5/13 points'));
      assert.ok(promptText(input).includes('carried over: 3'));
      historic.answer('Historical summary');
      const { sprint: view, summary } = await withDeadline(saving);
      assert.deepEqual(view.completedStats, historicalStats);
      assert.equal(view.stats.totalTodos, 1);
      assert.deepEqual(view.summary, summary);
      assert.deepEqual(await f.storedSprint(completed.id), { ...completed, summary, updatedAt: view.updatedAt });
    } finally { historic.fail(); await saving.catch(() => {}); }
  });

  for (const change of ['sprint deleted', 'project deleted', 'eligibility lost'] as const) {
    await t.test(`summary commit rechecks the current resource when ${change}`, async (child) => {
      const f = await setup(child);
      const step = upstream.next();
      const expected = change === 'eligibility lost' ? 409 : 404;
      const pending = f.send('POST', summaryPath(), expected);
      void pending.catch(() => {});
      try {
        await withDeadline(step.entered);
        if (change === 'project deleted') {
          await f.send('DELETE', `/projects/${project.id}`, 204);
        } else {
          // These transitions cannot be requested for an active sprint through the current API.
          // Change the isolated fixture directly to exercise both post-provider guards.
          await f.storage.write(projectScope, async (tx) => {
            if (change === 'eligibility lost') await tx.updateSprint(active.id, { status: 'planned' });
            else {
              await tx.updateTodo(activeTask.id, { sprintId: null });
              await tx.deleteSprint(active.id);
            }
          });
        }
        const before = await f.bytes();
        const writesBefore = f.activity.scopes.length;
        step.answer('Late result');
        assert.deepEqual(await withDeadline(pending), expected === 409 ? plannedError : notFound('Sprint'));
        if (change === 'project deleted') assert.equal(f.activity.scopes.length, writesBefore);
        else assert.deepEqual(f.activity.scopes.at(-1), projectScope);
        assert.deepEqual(await f.bytes(), before);
      } finally { step.fail(); await pending.catch(() => {}); }
    });
  }

  await t.test('concurrent summary responses preserve their own commits even when returned out of order', async (child) => {
    const f = await setup(child);
    const first = upstream.next();
    const resultA = f.send<SprintSummaryResponse>('POST', summaryPath(), 200);
    void resultA.catch(() => {});
    const committed = gate();
    const release = gate();
    let second: ReturnType<typeof upstream.next> | undefined;
    let resultB: Promise<SprintSummaryResponse> | undefined;
    try {
      await withDeadline(first.entered);
      second = upstream.next();
      resultB = f.send<SprintSummaryResponse>('POST', summaryPath(), 200);
      void resultB.catch(() => {});
      await withDeadline(second.entered);
      assert.equal(f.activity.activeWrites, 0);
      f.hooks.afterWrite = async () => {
        delete f.hooks.afterWrite;
        committed.release();
        await release.ready;
      };
      second.answer('Second request, first commit');
      await withDeadline(committed.ready);
      assert.equal((await f.storedSprint())?.summary?.content, 'Second request, first commit');
      first.answer('First request, last commit');
      const a = await withDeadline(resultA);
      release.release();
      const b = await withDeadline(resultB);
      assert.equal(a.summary.content, 'First request, last commit');
      assert.equal(b.summary.content, 'Second request, first commit');
      assert.deepEqual(a.sprint.summary, a.summary);
      assert.deepEqual(b.sprint.summary, b.summary);
      assert.deepEqual((await f.storedSprint())?.summary, a.summary);
      assert.deepEqual((await f.disk()).sprints.find(({ id }) => id === active.id)?.summary, a.summary);
      assert.deepEqual(f.activity.scopes, [projectScope, projectScope]);
    } finally {
      release.release();
      first.fail();
      second?.fail();
      await Promise.allSettled([resultA, resultB]);
    }
  });

  await t.test('provider failure retains the 502 contract and performs no write', async (child) => {
    const f = await setup(child);
    const before = await f.bytes();
    const calls = upstream.count();
    const step = upstream.next();
    step.fail(503);
    assert.deepEqual(await f.send('POST', summaryPath(), 502), {
      error: { code: 'AI_ERROR', message: 'The AI provider returned an error (503).' },
    });
    assert.equal(upstream.count(), calls + 1);
    assert.deepEqual(f.activity.scopes, []);
    assert.deepEqual(await f.bytes(), before);
  });

  await t.test('summary success headers and published state wait for real replacement', async (child) => {
    const f = await setup(child);
    const before = await f.bytes();
    const replacing = gate();
    const resume = gate();
    let stream: ServerResponse | undefined;
    f.server.prependOnceListener('request', (_req, res) => { stream = res; });
    f.hooks.replace = async (source, destination) => {
      replacing.release();
      await resume.ready;
      await rename(source, destination);
    };
    const step = upstream.next();
    step.answer('After commit only');
    const pending = f.send<SprintSummaryResponse>('POST', summaryPath(), 200);
    void pending.catch(() => {});
    try {
      await withDeadline(Promise.race([replacing.ready, pending.then(() => { throw new Error('Success before replacement'); })]));
      assert.equal(stream?.headersSent, false);
      assert.equal((await f.storedSprint())?.summary, null);
      assert.deepEqual(await f.bytes(), before);
      resume.release();
      const result = await withDeadline(pending);
      assert.deepEqual((await f.storedSprint())?.summary, result.summary);
      assert.deepEqual((await f.disk()).sprints.find(({ id }) => id === active.id)?.summary, result.summary);
    } finally { resume.release(); await pending.catch(() => {}); }
  });

  for (const unknown of [false, true]) {
    await t.test(unknown ? 'unknown commit retains summary evidence and rejects later writes'
      : 'known save failure keeps the previous summary and a later save succeeds', async (child) => {
      const f = await setup(child);
      const previous = { source: 'mock' as const, generatedAt: now, content: 'Confirmed previous summary' };
      await f.storage.write(projectScope, (tx) => tx.updateSprint(active.id, { summary: previous }));
      const bytes = await f.bytes();
      const calls = upstream.count();
      let replacements = 0;
      f.hooks.replace = async (source, destination) => {
        replacements++;
        if (unknown) await copyFile(source, destination);
        throw new Error('Synthetic CP4 replacement error');
      };
      const step = upstream.next();
      step.answer('Unconfirmed summary');
      assert.deepEqual(await f.send('POST', summaryPath(), 500), internal);
      assert.equal(upstream.count(), calls + 1);
      assert.equal(replacements, 1);
      assert.deepEqual(f.activity.scopes, [projectScope]);
      assert.deepEqual((await f.storedSprint())?.summary, previous);
      if (unknown) {
        const files = (await readdir(f.directory)).filter((file) => file !== 'db.json');
        assert.equal(files.length, 1);
        assert.match(files[0]!, /^\.db\.json\..+\.tmp$/);
        const candidate = await readFile(join(f.directory, files[0]!));
        assert.deepEqual(await f.bytes(), candidate);
        assert.equal(parseJsonData(candidate.toString('utf8')).sprints.find(({ id }) => id === active.id)?.summary?.content, 'Unconfirmed summary');
        await assert.rejects(f.storage.write(projectScope, async () => assert.fail('Unknown commit must stop later writes')), { code: 'COMMIT_UNKNOWN' });
        assert.deepEqual(await f.bytes(), candidate);
        assert.equal(replacements, 1);
        assert.equal(upstream.count(), calls + 1);
      } else {
        assert.deepEqual(await f.bytes(), bytes);
        assert.deepEqual(await readdir(f.directory), ['db.json']);
        delete f.hooks.replace;
        const retry = upstream.next();
        retry.answer('New explicit request');
        const response = await f.send<SprintSummaryResponse>('POST', summaryPath(), 200);
        assert.equal(upstream.count(), calls + 2);
        assert.deepEqual((await f.storedSprint())?.summary, response.summary);
        assert.equal(response.summary.content, 'New explicit request');
      }
    });
  }

  await t.test('shutdown drains an accepted disconnected summary before its future write', async (child) => {
    const f = await setup(child);
    const step = upstream.next();
    let closed = 0;
    f.hooks.close = () => { closed++; };
    const client = request(f.base + summaryPath(), { method: 'POST', headers: f.headers });
    client.on('error', () => {}); // Intentional transport disconnect.
    client.on('response', (res) => res.resume());
    client.end();
    try {
      await withDeadline(step.entered);
      assert.equal(f.activity.activeReads, 0);
      assert.deepEqual(f.activity.scopes, []);
      const listenerClosed = once(f.server, 'close');
      const shuttingDown = f.runtime.shutdown();
      client.destroy();
      await withDeadline(listenerClosed);
      assert.equal(closed, 0);
      assert.deepEqual(f.activity.scopes, []);
      step.answer('Committed after client disconnect');
      await withDeadline(shuttingDown);
      assert.equal(closed, 1);
      assert.deepEqual(f.activity.scopes, [projectScope]);
      assert.equal((await f.disk()).sprints.find(({ id }) => id === active.id)?.summary?.content, 'Committed after client disconnect');
      await assert.rejects(f.storage.read((tx) => tx.findUserById(owner.id)), { code: 'CLOSED' });
    } finally {
      client.destroy();
      step.fail();
      await f.runtime.shutdown();
    }
  });

  await t.test('the legacy store stays unopened through isolated AI and composition imports', async () => {
    await assert.rejects(stat(legacyDirectory), { code: 'ENOENT' });
    const { prepareApplication } = await import('../composition.js');
    assert.equal(typeof prepareApplication, 'function');
    await assert.rejects(stat(legacyDirectory), { code: 'ENOENT' });
  });
});
