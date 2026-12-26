import assert from 'node:assert/strict';
import { once } from 'node:events';
import { copyFile, link, readFile, readdir, rename, stat, writeFile } from 'node:fs/promises';
import { createServer, request, type Server, type ServerResponse } from 'node:http';
import { basename, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { openJsonStorage, type JsonStorageFaults } from '../db/json-storage.js';
import type { Data } from '../db/records.js';
import type { ReadTx, Storage, WriteScope } from '../db/storage.js';
import { runApplication } from '../http-lifecycle.js';
import { gate, now, owner, project, sprint, testFile, todo, withDeadline } from './storage-fixtures.js';

const host = '127.0.0.1';
const listen = { host, port: 0 };
const active = sprint('Existing active', { status: 'active', startedAt: now });
const task = todo('Existing item', { sprintId: active.id, storyPoints: 3 });
const empty: Data = { users: [], projects: [], sprints: [], todos: [] };
const populated: Data = { users: [owner], projects: [project], sprints: [active], todos: [task] };

interface Hooks {
  read?(tx: ReadTx): ReadTx;
  faults?: JsonStorageFaults;
  closed?(): void;
}

async function start(t: TestContext, file: string, hooks: Hooks = {}) {
  const { prepareApplication } = await import('../composition.js');
  let opened = 0;
  let closes = 0;
  const scopes: WriteScope[] = [];
  const runtime = runApplication(() => prepareApplication({ dataFile: file, listen }, async (target) => {
    assert.equal(target, file);
    opened++;
    const store = await openJsonStorage(target, hooks.faults);
    return {
      read: (run) => store.read((tx) => run(hooks.read?.(tx) ?? tx)),
      write(scope, run) { scopes.push(scope); return store.write(scope, run); },
      close: async () => { closes++; await store.close(); hooks.closed?.(); },
    } satisfies Storage;
  }));
  t.after(async () => { await runtime.shutdown().catch(() => {}); });
  return { runtime, opened: () => opened, closes: () => closes, scopes };
}

function serverOrigin(server: Server | undefined) {
  assert.ok(server?.listening);
  const address = server.address();
  assert.ok(address && typeof address !== 'string' && address.address === host);
  return `http://${host}:${address.port}/api`;
}

function requests(base: string, token = '') {
  // The same JSON body assertions as the contract script can inspect several route shapes.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return async (method: string, path: string, status: number, body?: object): Promise<any> => {
    const res = await fetch(base + path, {
      method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    assert.equal(res.status, status, text);
    return text ? JSON.parse(text) : null;
  };
}

async function setupProvider(t: TestContext) {
  const responses: { status: number; content: string; wait?: () => Promise<void> }[] = [];
  let calls = 0;
  const server = createServer((req, res) => {
    req.resume();
    req.once('end', async () => {
      calls++;
      const reply = responses.shift();
      if (req.url !== '/chat/completions' || req.method !== 'POST' || !reply) {
        res.writeHead(500).end('Unexpected fixture request');
        return;
      }
      await reply.wait?.();
      res.writeHead(reply.status, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ choices: [{ message: { content: reply.content } }] }));
    });
  });
  server.listen(listen);
  await withDeadline(once(server, 'listening'));
  const address = server.address();
  assert.ok(address && typeof address !== 'string' && address.address === host);
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await withDeadline(closed);
    assert.equal(responses.length, 0);
  });
  return {
    url: `http://${host}:${address.port}`,
    calls: () => calls,
    reply: (content: string, status = 200, wait?: () => Promise<void>) => responses.push({ status, content, wait }),
  };
}

test('CP5 unified composition, startup, and full HTTP application', async (t) => {
  const guard = await testFile(t);
  const legacy = join(guard.directory, 'legacy-not-created');
  const provider = await setupProvider(t);
  process.env.NODE_ENV = 'test';
  process.env.DOTENV_CONFIG_PATH = join(guard.directory, 'unused.env');
  process.env.DOTENV_CONFIG_OVERRIDE = 'false';
  process.env.DATA_FILE = join(legacy, 'db.json');
  process.env.JWT_SECRET = 'cp5-synthetic-test-signing-key';
  process.env.AI_API_KEY = 'cp5-local-fixture-only';
  process.env.AI_MODEL = 'cp5-local';
  process.env.AI_BASE_URL = provider.url;
  process.env.AI_TIMEOUT_MS = '10000';
  const { env } = await import('../config/env.js');
  const { signToken } = await import('../lib/jwt.js');
  assert.equal(env.AI_BASE_URL, provider.url);

  const evidenceName = '.db.json.cp5-unconfirmed.tmp';
  for (const scenario of [
    { title: 'valid target', target: JSON.stringify(populated), evidence: undefined, refusal: undefined },
    { title: 'missing target', target: undefined, evidence: undefined, refusal: 'JSON_TARGET_MISSING' },
    { title: 'missing target with candidate', target: undefined, evidence: evidenceName, refusal: 'JSON_RECOVERY_REQUIRED' },
    { title: 'corrupt target with candidate', target: '{malformed', evidence: evidenceName, refusal: 'JSON_TARGET_INVALID' },
    { title: 'valid target with new adapter candidate', target: JSON.stringify(populated), evidence: evidenceName, refusal: undefined },
    { title: 'valid target with legacy candidate', target: JSON.stringify(populated), evidence: 'db.json.tmp', refusal: 'JSON_RECOVERY_REQUIRED' },
  ]) {
    await t.test(scenario.title, async (child) => {
      const f = await testFile(child);
      const evidence = JSON.stringify(empty);
      if (scenario.target !== undefined) await writeFile(f.file, scenario.target, { flag: 'wx' });
      const candidate = scenario.evidence && join(f.directory, scenario.evidence);
      if (candidate) await writeFile(candidate, evidence, { flag: 'wx' });
      const app = await start(child, f.file);
      try {
        if (scenario.refusal) {
          await assert.rejects(app.runtime.ready, { code: scenario.refusal });
          assert.equal(app.closes(), 0);
        } else {
          const base = serverOrigin(await withDeadline(app.runtime.ready));
          const view = await requests(base, signToken(owner.id))('GET', `/projects/${project.id}`, 200);
          assert.equal(view.project.name, project.name);
          assert.equal(view.project.stats.totalTodos, 1);
          assert.equal(app.opened(), 1);
          await app.runtime.shutdown();
          assert.equal(app.closes(), 1);
        }
        if (scenario.target === undefined) await assert.rejects(stat(f.file), { code: 'ENOENT' });
        else assert.equal(await readFile(f.file, 'utf8'), scenario.target);
        if (candidate) assert.equal(await readFile(candidate, 'utf8'), evidence);
      } finally { await app.runtime.shutdown().catch(() => {}); }
    });
  }

  await t.test('disabled Seed leaves files untouched and composition refuses protected paths and linked targets', async (child) => {
    const f = await testFile(child);
    const source = join(f.directory, 'synthetic-source.json');
    await writeFile(source, JSON.stringify(empty), { flag: 'wx' });
    await link(source, f.file);
    const app = await start(child, f.file);
    await assert.rejects(app.runtime.ready, { code: 'STORAGE_TARGET_NOT_ISOLATED' });
    assert.equal(app.opened(), 0);
    const filesBefore = (await readdir(f.directory)).sort();
    // Import only the disabled entry point. The demo-data builder is never loaded or called.
    await assert.rejects(import('./seed.js'), { code: 'SEED_DISABLED' });
    assert.deepEqual((await readdir(f.directory)).sort(), filesBefore);
    await assert.rejects(stat(legacy), { code: 'ENOENT' });
    assert.equal(await readFile(source, 'utf8'), JSON.stringify(empty));
    assert.equal(await readFile(f.file, 'utf8'), JSON.stringify(empty));

    const { prepareApplication } = await import('../composition.js');
    const directories = [
      fileURLToPath(new URL('../../data', import.meta.url)),
      fileURLToPath(new URL('../../../../kanbot-backups', import.meta.url)),
    ];
    for (const directory of directories) {
      const dataFile = join(directory, 'protected-target-probe.json');
      const parentExists = await stat(dirname(dataFile)).then(() => true, (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return false;
        throw error;
      });
      await assert.rejects(
        prepareApplication({ dataFile, listen }, async () => assert.fail('Adapter must never open a protected target')),
        { code: parentExists ? 'STORAGE_TARGET_NOT_ISOLATED' : 'JSON_TARGET_MISSING' },
      );
    }
  });

  await t.test('one adapter handles the complete account, project, sprint, board and local AI journey', async (child) => {
    const f = await testFile(child);
    await writeFile(f.file, JSON.stringify(empty), { flag: 'wx' });
    const app = await start(child, f.file);
    const base = serverOrigin(await withDeadline(app.runtime.ready));
    try {
      const guest = requests(base);
      await guest('GET', '/projects', 401);
      const account = { name: 'Integration', email: 'cp5@example.test', password: 'synthetic-pass' };
      await guest('POST', '/auth/register', 201, account);
      await guest('POST', '/auth/register', 409, account);
      const login = await guest('POST', '/auth/login', 200, account);
      const call = requests(base, login.token);
      assert.equal((await call('GET', '/auth/me', 200)).user.email, account.email);
      const { project: created } = await call('POST', '/projects', 201, { name: 'Unified storage' });
      const path = `/projects/${created.id}`;
      await call('PATCH', path, 200, { description: 'Full HTTP flow' });
      const { todo: one } = await call('POST', path + '/todos', 201, { title: 'First', storyPoints: 3 });
      const { todos: bulk } = await call('POST', path + '/todos/bulk', 201, { todos: [{ title: 'Second', storyPoints: 2 }, { title: 'Third' }] });
      const { sprint: iteration } = await call('POST', path + '/sprints', 201, { todoIds: [one.id, bulk[0].id] });
      const { sprint: next } = await call('POST', path + '/sprints', 201, {});
      await call('POST', `/sprints/${iteration.id}/start`, 200, {});
      await call('POST', `/sprints/${next.id}/start`, 409, {});
      await call('POST', `/todos/${one.id}/move`, 200, { status: 'in_progress', position: 0 });
      await call('PATCH', `/todos/${one.id}`, 200, { status: 'done' });
      const board = await call('GET', `/sprints/${iteration.id}/todos`, 200);
      assert.equal(board.columns.done[0].id, one.id);
      assert.equal(board.columns.todo[0].id, bulk[0].id);
      const { sprint: completed } = await call('POST', `/sprints/${iteration.id}/complete`, 200, { moveUnfinishedTo: next.id });
      assert.equal(completed.completedStats.carriedOver, 1);
      assert.equal(completed.completedStats.donePoints, 3);
      await call('DELETE', `/sprints/${next.id}`, 204);
      await call('DELETE', `/todos/${bulk[1].id}`, 204);
      assert.equal((await call('GET', path + '/todos?sprintId=backlog', 200)).todos[0].id, bulk[0].id);
      assert.deepEqual(await call('GET', '/ai/status', 200), { mode: 'ai', model: 'cp5-local' });
      provider.reply('Local answer');
      assert.equal((await call('POST', path + '/ai/chat', 200, { messages: [{ role: 'user', content: 'How is the sprint?' }] })).message.content, 'Local answer');
      provider.reply(JSON.stringify({ todos: [{ title: 'Draft', description: '', type: 'task', priority: 'high', storyPoints: 2 }] }));
      assert.equal((await call('POST', path + '/ai/generate-todos', 200, { prompt: 'Plan the work', count: 1 })).todos[0].title, 'Draft');
      provider.reply(JSON.stringify({ goal: 'Plan', todoIds: [bulk[0].id], reasoning: 'Fixture' }));
      assert.deepEqual((await call('POST', path + '/ai/plan-sprint', 200, { capacity: 3 })).todoIds, [bulk[0].id]);
      provider.reply('Synthetic provider error', 503);
      await call('POST', `/sprints/${iteration.id}/ai/summary`, 502);
      provider.reply('Saved local summary');
      const summary = await call('POST', `/sprints/${iteration.id}/ai/summary`, 200);
      const saved = await call('GET', `/sprints/${iteration.id}`, 200);
      assert.deepEqual(saved.sprint.summary, summary.summary);
      assert.deepEqual(saved.sprint.completedStats, completed.completedStats);
      const other = await guest('POST', '/auth/register', 201, { ...account, email: 'cp5-other@example.test' });
      const otherCall = requests(base, other.token);
      await otherCall('GET', path, 404);
      await otherCall('POST', `/sprints/${iteration.id}/ai/summary`, 404);
      assert.equal((await call('GET', '/projects', 200)).projects.length, 1);
      assert.equal((await call('GET', path, 200)).project.stats.totalTodos, 2);
      assert.equal(app.opened(), 1);
      await app.runtime.shutdown();
      assert.equal(app.closes(), 1);
      const reopened = await openJsonStorage(f.file);
      try {
        await reopened.read(async (tx) => {
          const row = await tx.findOwnedProject(login.user.id, created.id);
          assert.equal(row?.nextTodoNumber, 4);
          assert.equal(row?.nextSprintNumber, 3);
          assert.deepEqual((await tx.findSprintInProject(created.id, iteration.id))?.summary, summary.summary);
        });
      } finally { await reopened.close(); }
      assert.equal((await readdir(f.directory)).filter((name) => name === basename(f.file)).length, 1);
    } finally { await app.runtime.shutdown(); }
  });

  await t.test('full app rechecks the summary target after an independent project deletion', async (child) => {
    const f = await testFile(child);
    await writeFile(f.file, JSON.stringify(populated), { flag: 'wx' });
    const app = await start(child, f.file);
    const call = requests(serverOrigin(await withDeadline(app.runtime.ready)), signToken(owner.id));
    const reached = gate();
    const release = gate();
    provider.reply('Late summary', 200, async () => { reached.release(); await release.ready; });
    const pending = call('POST', `/sprints/${active.id}/ai/summary`, 404);
    void pending.catch(() => {});
    try {
      await withDeadline(reached.ready);
      assert.deepEqual(app.scopes, []);
      await call('DELETE', `/projects/${project.id}`, 204);
      const image = await readFile(f.file, 'utf8');
      release.release();
      assert.deepEqual(await withDeadline(pending), { error: { code: 'NOT_FOUND', message: 'Sprint not found' } });
      assert.equal(await readFile(f.file, 'utf8'), image);
      assert.deepEqual(app.scopes, [{ kind: 'owner', ownerId: owner.id, projectId: project.id }]);
    } finally { release.release(); await pending.catch(() => {}); await app.runtime.shutdown(); }
  });

  for (const unknown of [false, true]) {
    await t.test(unknown ? 'full API preserves an unknown commit and refuses subsequent writes'
      : 'full API waits for replacement and recovers after a known failure', async (child) => {
      const f = await testFile(child);
      const initial = JSON.stringify(populated);
      await writeFile(f.file, initial, { flag: 'wx' });
      const reached = gate();
      const resume = gate();
      let replacements = 0;
      const app = await start(child, f.file, { faults: { async replace(source, target) {
        if (++replacements > 1) return rename(source, target);
        reached.release();
        await resume.ready;
        if (unknown) await copyFile(source, target);
        throw new Error('synthetic replacement failure');
      } } });
      const server = await withDeadline(app.runtime.ready);
      assert.ok(server);
      const call = requests(serverOrigin(server), signToken(owner.id));
      let response: ServerResponse | undefined;
      server.prependOnceListener('request', (_req, res) => { response = res; });
      const count = provider.calls();
      provider.reply('Candidate summary');
      const path = `/sprints/${active.id}`;
      const pending = call('POST', path + '/ai/summary', 500);
      void pending.catch(() => {});
      try {
        await withDeadline(reached.ready);
        assert.equal(response?.headersSent, false);
        assert.equal(await readFile(f.file, 'utf8'), initial);
        assert.equal((await call('GET', path, 200)).sprint.summary, null);
        resume.release();
        assert.equal((await withDeadline(pending)).error.code, 'INTERNAL_ERROR');
        assert.equal(provider.calls(), count + 1);
        assert.equal(app.scopes.length, 1);
        assert.equal(replacements, 1);
        assert.equal((await call('GET', path, 200)).sprint.summary, null);
        if (unknown) {
          const proof = (await readdir(f.directory)).filter((name) => /^\.db\.json\..+\.tmp$/.test(name));
          assert.equal(proof.length, 1);
          const image = await readFile(f.file, 'utf8');
          assert.equal(await readFile(join(f.directory, proof[0]!), 'utf8'), image);
          assert.equal(JSON.parse(image).sprints[0].summary.content, 'Candidate summary');
          await call('PATCH', `/projects/${project.id}`, 500, { description: 'Must not persist' });
          assert.equal(await readFile(f.file, 'utf8'), image);
          assert.equal(replacements, 1);
        } else {
          assert.equal(await readFile(f.file, 'utf8'), initial);
          await call('PATCH', `/projects/${project.id}`, 200, { description: 'Recovered queue' });
          assert.equal(replacements, 2);
        }
        assert.equal(provider.calls(), count + 1);
      } finally { resume.release(); await pending.catch(() => {}); await app.runtime.shutdown(); }
    });
  }

  for (const phase of ['auth', 'board', 'before-write', 'persistence'] as const) {
    await t.test(`shutdown drains disconnected ${phase} work through the full app`, async (child) => {
      const f = await testFile(child);
      await writeFile(f.file, JSON.stringify(populated), { flag: 'wx' });
      const reached = gate();
      const resume = gate();
      async function hold() { reached.release(); await resume.ready; }
      const app = await start(child, f.file, {
        read: (tx) => ({
          ...tx,
          async findUserById(...args) { if (phase === 'auth') await hold(); return tx.findUserById(...args); },
          async findProject(...args) { if (phase === 'board') await hold(); return tx.findProject(...args); },
          async findTodoProject(...args) { if (phase === 'before-write') await hold(); return tx.findTodoProject(...args); },
        }),
        faults: { async replace(source, target) { if (phase === 'persistence') await hold(); await rename(source, target); } },
      });
      const server = await withDeadline(app.runtime.ready);
      assert.ok(server);
      const base = serverOrigin(server);
      const patch = JSON.stringify({ title: 'Scheduled before shutdown' });
      const writing = phase === 'before-write' || phase === 'persistence';
      const client = request(base + (writing ? `/todos/${task.id}` : `/projects/${project.id}`), {
        method: writing ? 'PATCH' : 'GET',
        headers: { Authorization: `Bearer ${signToken(owner.id)}`, ...(writing ? {
          'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(patch),
        } : {}) },
      });
      client.on('error', () => {});
      client.on('response', (res) => res.resume());
      client.end(writing ? patch : undefined);
      try {
        await withDeadline(reached.ready);
        const closed = once(server, 'close');
        const stopping = app.runtime.shutdown();
        assert.equal(app.runtime.shutdown(), stopping);
        client.destroy();
        await withDeadline(closed);
        assert.equal(app.closes(), 0);
        assert.equal(app.scopes.length, phase === 'persistence' ? 1 : 0);
        assert.equal((JSON.parse(await readFile(f.file, 'utf8')) as Data).todos[0]?.title, task.title);
        resume.release();
        await withDeadline(stopping);
        assert.equal(app.closes(), 1);
        assert.equal(app.scopes.length, writing ? 1 : 0);
        const data: Data = JSON.parse(await readFile(f.file, 'utf8'));
        assert.equal(data.todos[0]?.title, writing ? 'Scheduled before shutdown' : task.title);
      } finally { client.destroy(); resume.release(); await app.runtime.shutdown(); }
    });
  }
  await assert.rejects(stat(legacy), { code: 'ENOENT' });
});
