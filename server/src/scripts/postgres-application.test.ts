import assert from 'node:assert/strict';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import { setTimeout as pause } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { readRuntimePostgresConfig, readStorageMode } from '../db/postgres/config.js';
import { createPostgresStorage } from '../db/postgres/reader.js';
import type { PostgresTestSchema } from '../db/postgres/test-database.js';
import { openJsonStorage } from '../db/json-storage.js';
import { runApplication } from '../http-lifecycle.js';
import { withPostgresApplicationSchema } from './postgres-application-fixture.js';
import { exerciseWriteRoutes, useLocalHttpEnvironment } from './postgres-http-write-fixture.js';
import { gate, insertProjectFixture, now, owner, project, projectScope, testFile, withDeadline } from './storage-fixtures.js';

const listen = { host: '127.0.0.1', port: 0 };
const id = z.object({ id: z.uuid() });
const userResult = z.object({ user: id, token: z.string().min(1) });
const projectResult = z.object({ project: id });
const todoResult = z.object({ todo: id });
const sprintResult = z.object({ sprint: id });
const sprintView = z.object({ sprint: z.object({
  id: z.uuid(), status: z.string(), completedStats: z.object({ doneTodos: z.number(), carriedOver: z.number() }),
  summary: z.object({ content: z.string() }),
}) });

async function setup(t: TestContext) {
  const file = await testFile(t);
  useLocalHttpEnvironment(file.directory);
  return { file, ...await import('../composition.js') };
}

async function baseOf(runtime: ReturnType<typeof runApplication>) {
  const address = (await runtime.ready)?.address();
  assert.ok(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}/api`;
}

function api(base: string, token = '') {
  return async (method: string, endpoint: string, expected: number, body?: unknown) => {
    const response = await fetch(base + endpoint, {
      method, signal: AbortSignal.timeout(6000),
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const content: unknown = response.status === 204 ? undefined : await response.json();
    assert.equal(response.status, expected, `${method} ${endpoint}`);
    return content;
  };
}

test('storage selection and explicit runtime connection reject unsafe or missing values', () => {
  assert.equal(readStorageMode(), 'json');
  assert.equal(readStorageMode(' postgres '), 'postgres');
  assert.throws(() => readStorageMode('unknown'), { code: 'INVALID_STORAGE_MODE' });
  const example = 'postgresql://test:synthetic-secret@127.0.0.1:5432/fixture';
  for (const candidate of [undefined, example.replace('fixture', 'kanbot_b31_test'), example + '?host=other', example.replace(':synthetic-secret', '')]) {
    assert.throws(() => readRuntimePostgresConfig(candidate, 'public'), (error: unknown) =>
      error instanceof Error && !error.message.includes('synthetic-secret'));
  }
  assert.throws(() => readRuntimePostgresConfig(example, 'pg_catalog'), { code: 'INVALID_POSTGRES_CONFIGURATION' });
  assert.equal(readRuntimePostgresConfig(example, 'public').connection.database, 'fixture');
});

test('JSON composition opens one isolated adapter and refuses invalid or unowned test configuration', async (t) => {
  const { file, prepareApplication } = await setup(t);
  await writeFile(file.file, '{}', { flag: 'wx' });
  let opens = 0;
  const runtime = runApplication(() => prepareApplication({
    storage: 'json', dataFile: file.file, listen, observeTestPool: () => assert.fail('JSON created a PostgreSQL pool'),
  }, async (target) => { opens++; return openJsonStorage(target); }));
  try {
    const health = z.object({ status: z.literal('ok'), version: z.string(), time: z.iso.datetime() });
    health.parse(await api(await baseOf(runtime))('GET', '/health', 200));
    assert.equal(opens, 1);
  } finally { await runtime.shutdown(); }
  for (const storage of ['unknown', 'postgres']) {
    const failed = runApplication(() => prepareApplication({ storage, dataFile: file.file, listen },
      async () => assert.fail('Startup fell back to JSON')));
    await assert.rejects(failed.ready);
  }
});

test('startup checks history and live shape before listening and closes failed pools', async (t) => {
  const { prepareApplication } = await setup(t);
  const cases: { name: string; migrated: boolean; change?: (schema: string) => string; code: string }[] = [
    { name: 'unmigrated', migrated: false, code: 'POSTGRES_MIGRATIONS_REQUIRED' },
    { name: 'missing history row', migrated: true, change: (schema) => `DELETE FROM "${schema}".schema_migrations`, code: 'POSTGRES_MIGRATION_HISTORY' },
    { name: 'checksum mismatch', migrated: true, change: (schema) => `UPDATE "${schema}".schema_migrations SET checksum = repeat('0',64)`, code: 'POSTGRES_MIGRATION_HISTORY' },
    { name: 'missing column despite valid history', migrated: true, change: (schema) => `ALTER TABLE "${schema}".sprints DROP COLUMN summary`, code: 'POSTGRES_SCHEMA_INCOMPLETE' },
    { name: 'missing invariant index', migrated: true, change: (schema) => `DROP INDEX "${schema}".one_active_sprint_per_project`, code: 'POSTGRES_SCHEMA_INCOMPLETE' },
  ];
  for (const fixture of cases) await t.test(fixture.name, () => withPostgresApplicationSchema(async (target) => {
    if (fixture.change) await target.pool.query(fixture.change(target.name));
    const pools: Pool[] = [];
    const runtime = runApplication(() => prepareApplication({
      storage: 'postgres', postgresTest: target, listen, observeTestPool: (pool) => pools.push(pool),
    }, async () => assert.fail('PostgreSQL fell back to JSON')));
    await assert.rejects(runtime.ready, { code: fixture.code });
    assert.equal(pools.length, 1);
    assert.equal(pools[0]?.totalCount, 0);
    await assert.rejects(pools[0]!.connect(), /end on the pool/i);
  }, fixture.migrated));
});

test('startup cleanup covers injected connection/construction failures and real port conflicts', async (t) => {
  const { prepareApplication } = await setup(t);
  await withPostgresApplicationSchema(async (target) => {
    const occupied = createServer().listen(listen);
    try {
      await once(occupied, 'listening');
      const address = occupied.address();
      assert.ok(address && typeof address !== 'string');
      for (const scenario of ['connect', 'auth', 'construct', 'listen']) {
        await t.test(scenario, async () => {
          const pools: Pool[] = [];
          const runtime = runApplication(async () => {
            const resources = await prepareApplication({
              storage: 'postgres', postgresTest: target,
              listen: scenario === 'listen' ? { ...listen, port: address.port } : listen,
              observeTestPool(pool) {
                pools.push(pool);
                if (scenario === 'connect' || scenario === 'auth') {
                  const code = scenario === 'connect' ? 'ECONNREFUSED' : '28P01';
                  t.mock.method(pool, 'connect', async () => { throw Object.assign(new Error('Synthetic connection failure'), { code }); });
                }
              },
            });
            if (scenario === 'construct') t.mock.method(resources, 'createApp', () => { throw new Error('injected construction'); });
            return resources;
          });
          await assert.rejects(runtime.ready, scenario === 'listen' ? { code: 'EADDRINUSE' } :
            scenario === 'construct' ? /injected construction/ : { code: 'POSTGRES_STARTUP_FAILED' });
          assert.equal(pools.length, 1);
          assert.equal(pools[0]?.totalCount, 0);
          if (scenario === 'listen' || scenario === 'construct') await assert.rejects(pools[0]!.connect(), /end on the pool/i);
        });
      }
    } finally { await new Promise<void>((resolve, reject) => occupied.close((error) => error ? reject(error) : resolve())); }
  });
});

test('shutdown during PostgreSQL readiness and pool close failure both preserve the lifecycle contract', async (t) => {
  const { prepareApplication } = await setup(t);
  await withPostgresApplicationSchema(async (target) => {
    await t.test('shutdown during readiness never starts a listener', async (child) => {
      const observed = gate();
      const resume = gate();
      let leased: Pool | undefined;
      const runtime = runApplication(() => prepareApplication({
        storage: 'postgres', postgresTest: target, listen,
        observeTestPool(pool) {
          leased = pool;
          pool.once('acquire', (client: PoolClient) => {
            const query = client.query;
            child.mock.method(client, 'query', (...args: unknown[]) => {
              const work = Reflect.apply(query, client, args);
              if (args[0] !== 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY') return work;
              return Promise.resolve(work).then(async (result) => {
                observed.release();
                await resume.ready;
                return result;
              });
            });
          });
        },
      }));
      try {
        await withDeadline(observed.ready);
        const closing = runtime.shutdown();
        assert.equal(runtime.shutdown(), closing);
      } finally { resume.release(); await runtime.shutdown(); }
      assert.equal(await runtime.ready, undefined);
      await runtime.shutdown();
      assert.equal(leased?.totalCount, 0);
    });
    await t.test('a pool close failure rejects shutdown with the HTTP listener already closed', async (child) => {
      const fault = new Error('injected pool close failure');
      let calls = 0;
      let pool: Pool | undefined;
      const runtime = runApplication(() => prepareApplication({
        storage: 'postgres', postgresTest: target, listen,
        observeTestPool(created) {
          pool = created;
          const end = created.end.bind(created);
          child.mock.method(created, 'end', async () => { calls++; await end(); throw fault; });
        },
      }));
      const server = await runtime.ready;
      assert.ok(server?.listening);
      const closing = runtime.shutdown();
      assert.equal(runtime.shutdown(), closing);
      await assert.rejects(closing, (error) => error === fault);
      assert.equal(server.listening, false);
      assert.equal(pool?.totalCount, 0);
      assert.equal(calls, 1);
    });
  });
});

test('full HTTP contract compares JSON and PostgreSQL through one composition root', async (t) => {
  const { file, prepareApplication } = await setup(t);
  t.mock.timers.enable({ apis: ['Date'], now: new Date(now) });
  await writeFile(file.file, '{}', { flag: 'wx' });
  await withPostgresApplicationSchema(async (target) => {
    const postgresObserver = createPostgresStorage(target.openApplicationPool(), target.name);
    const jsonStore = await openJsonStorage(file.file);
    try {
      await insertProjectFixture(postgresObserver);
      await insertProjectFixture(jsonStore);
      const pg = runApplication(() => prepareApplication({ storage: 'postgres', postgresTest: target, listen },
        async () => assert.fail('PostgreSQL touched JSON')));
      const json = runApplication(() => prepareApplication({ storage: 'json', dataFile: file.file, listen }, async () => jsonStore));
      try {
        const pgBase = await baseOf(pg);
        const jsonBase = await baseOf(json);
        assert.deepEqual(
          await exerciseWriteRoutes(postgresObserver, project.id, (_store, run) => run(pgBase)),
          await exerciseWriteRoutes(jsonStore, project.id, (_store, run) => run(jsonBase)),
        );
      } finally { await Promise.all([pg.shutdown(), json.shutdown()]); }
    } finally { await Promise.all([jsonStore.close(), postgresObserver.close()]); }
  });
});

async function startPostgres(t: TestContext, target: PostgresTestSchema, seePool?: (pool: Pool) => void) {
  const { prepareApplication } = await setup(t);
  return runApplication(() => prepareApplication({ storage: 'postgres', postgresTest: target, listen, observeTestPool: seePool },
    async () => assert.fail('PostgreSQL touched JSON')));
}

async function register(base: string, email = 'application@example.test') {
  return userResult.parse(await api(base)('POST', '/auth/register', 201, { name: 'Application test', email, password: 'synthetic-only' }));
}

test('graceful restart with a fresh pool preserves auth, ordered tasks, counters and sprint history', async (t) => {
  await withPostgresApplicationSchema(async (target) => {
    const pools: Pool[] = [];
    let runtime = await startPostgres(t, target, (pool) => pools.push(pool));
    try {
      const firstBase = await baseOf(runtime);
      const account = await register(firstBase, 'Case@Example.test');
      const request = api(firstBase, account.token);
      const { project: { id: p } } = projectResult.parse(await request('POST', '/projects', 201, { name: 'Restart', key: 'RET' }));
      const { todo: { id: item } } = todoResult.parse(await request('POST', `/projects/${p}/todos`, 201, { title: 'نص %_', storyPoints: 3 }));
      const { sprint: { id: s } } = sprintResult.parse(await request('POST', `/projects/${p}/sprints`, 201, { todoIds: [item] }));
      await request('POST', `/sprints/${s}/start`, 200, {});
      await request('PATCH', `/todos/${item}`, 200, { status: 'done' });
      await request('POST', `/sprints/${s}/complete`, 200, {});
      await request('POST', `/sprints/${s}/ai/summary`, 200);
      const before = await Promise.all([
        request('GET', `/projects/${p}`, 200), request('GET', `/sprints/${s}/todos`, 200),
        request('GET', `/sprints/${s}`, 200), request('GET', `/projects/${p}/todos?search=%25_`, 200),
      ]);
      assert.equal(sprintView.parse(before[2]).sprint.completedStats.doneTodos, 1);
      const closing = runtime.shutdown();
      assert.equal(runtime.shutdown(), closing);
      await closing;
      assert.equal(pools[0]?.totalCount, 0);
      runtime = await startPostgres(t, target, (pool) => pools.push(pool));
      const secondBase = await baseOf(runtime);
      const logged = userResult.parse(await api(secondBase)('POST', '/auth/login', 200, { email: 'case@example.test', password: 'synthetic-only' }));
      assert.equal(logged.user.id, account.user.id);
      const restarted = api(secondBase, logged.token);
      assert.deepEqual(await Promise.all([
        restarted('GET', `/projects/${p}`, 200), restarted('GET', `/sprints/${s}/todos`, 200),
        restarted('GET', `/sprints/${s}`, 200), restarted('GET', `/projects/${p}/todos?search=%25_`, 200),
      ]), before);
      const next = z.object({ todo: z.object({ key: z.string() }) }).parse(
        await restarted('POST', `/projects/${p}/todos`, 201, { title: 'Counter after restart' }),
      );
      assert.equal(next.todo.key, 'RET-2');
      assert.equal(pools.length, 2);
      assert.notEqual(pools[0], pools[1]);
    } finally { await runtime.shutdown(); }
    assert.deepEqual(pools.map((pool) => pool.totalCount), [0, 0]);
  });
});

function observeWriteCommit(t: TestContext, pool: Pool, intercept: (send: () => Promise<unknown>) => Promise<unknown>) {
  const seen = new WeakSet<PoolClient>();
  const attach = (client: PoolClient) => {
    if (seen.has(client)) return;
    seen.add(client);
    let write = false;
    const query = client.query;
    t.mock.method(client, 'query', (...args: unknown[]) => {
      const send = () => Promise.resolve(Reflect.apply(query, client, args));
      if (typeof args[0] === 'string' && args[0].includes('READ COMMITTED')) write = true;
      if (args[0] === 'COMMIT' && write) { write = false; return intercept(send); }
      if (args[0] === 'ROLLBACK') write = false;
      return Reflect.apply(query, client, args);
    });
  };
  pool.on('acquire', attach);
  return () => pool.off('acquire', attach);
}

test('full HTTP waits for COMMIT, returns storage error and fences writes after injected loss of acknowledgement', async (t) => {
  await withPostgresApplicationSchema(async (target) => {
    let pool: Pool | undefined;
    const runtime = await startPostgres(t, target, (value) => { pool = value; });
    try {
      const base = await baseOf(runtime);
      assert.ok(pool);
      const affected = gate();
      const resume = gate();
      const stopObserving = observeWriteCommit(t, pool, async (send) => {
        affected.release();
        await resume.ready;
        await send();
        throw new Error('Injected loss of PostgreSQL commit acknowledgement');
      });
      let replied = false;
      const pending = api(base)('POST', '/auth/register', 500, {
        name: 'Ambiguous registration', email: 'ambiguous@example.test', password: 'synthetic-only',
      }).finally(() => { replied = true; });
      void pending.catch(() => {});
      try {
        await withDeadline(affected.ready);
        assert.equal(replied, false);
      } finally { resume.release(); }
      assert.deepEqual(await pending, { error: { code: 'INTERNAL_ERROR', message: 'Something went wrong on our side.' } });
      stopObserving();
      const account = userResult.parse(await api(base)('POST', '/auth/login', 200, { email: 'ambiguous@example.test', password: 'synthetic-only' }));
      const request = api(base, account.token);
      await request('GET', '/auth/me', 200);
      await request('POST', '/projects', 500, { name: 'Fenced' });
      assert.deepEqual(await request('GET', '/projects', 200), { projects: [] });
    } finally { await runtime.shutdown(); }
    assert.equal(pool?.totalCount, 0);
  });
});

test('a known PostgreSQL failure rolls back HTTP sprint completion and later requests can write', async (t) => {
  await withPostgresApplicationSchema(async (target) => {
    let pool: Pool | undefined;
    const runtime = await startPostgres(t, target, (created) => { pool = created; });
    try {
      const base = await baseOf(runtime);
      const account = await register(base);
      const request = api(base, account.token);
      const { project: { id: p } } = projectResult.parse(await request('POST', '/projects', 201, { name: 'Rollback example' }));
      const { todo: { id: todo } } = todoResult.parse(await request('POST', `/projects/${p}/todos`, 201, { title: 'Unfinished' }));
      const { sprint: { id: s } } = sprintResult.parse(await request('POST', `/projects/${p}/sprints`, 201, { todoIds: [todo] }));
      await request('POST', `/sprints/${s}/start`, 200, {});
      const before = await request('GET', `/sprints/${s}/todos`, 200);
      assert.ok(pool);
      let faults = 0;
      const seen = new WeakSet<PoolClient>();
      const inject = (client: PoolClient) => {
        if (seen.has(client)) return;
        seen.add(client);
        const query = client.query;
        t.mock.method(client, 'query', (...args: unknown[]) => {
          if (!faults && typeof args[0] === 'string' && /^UPDATE .*\.sprints SET status =/.test(args[0])) {
            faults++;
            return Reflect.apply(query, client, ['SELECT 1 / 0']);
          }
          return Reflect.apply(query, client, args);
        });
      };
      pool.on('acquire', inject);
      try {
        const failed = await request('POST', `/sprints/${s}/complete`, 500, {});
        assert.deepEqual(failed, { error: { code: 'INTERNAL_ERROR', message: 'Something went wrong on our side.' } });
      } finally { pool.off('acquire', inject); }
      assert.equal(faults, 1);
      assert.deepEqual(await request('GET', `/sprints/${s}/todos`, 200), before);
      const completed = await request('POST', `/sprints/${s}/complete`, 200, {});
      assert.equal(z.object({ sprint: z.object({ completedStats: z.object({ carriedOver: z.number() }) }) })
        .parse(completed).sprint.completedStats.carriedOver, 1);
    } finally { await runtime.shutdown(); }
  });
});

async function behindScopeLock<T>(
  target: PostgresTestSchema, namespace: number, key: string, count: number, run: () => Promise<T>,
  whileWaiting?: () => Promise<void>,
) {
  const blocker = await target.pool.connect();
  let pending: Promise<T> | undefined;
  try {
    await blocker.query('BEGIN');
    const pid = (await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
    await blocker.query('SELECT pg_advisory_xact_lock($1::integer, hashtext($2::text))', [namespace, `${target.name}:${key}`]);
    pending = run();
    void pending.catch(() => {});
    const until = performance.now() + 4500;
    for (;;) {
      const { rows } = await target.pool.query<{ blocked: number }>(
        'SELECT count(*)::int AS blocked FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))', [pid],
      );
      if ((rows[0]?.blocked ?? 0) >= count) break;
      assert.ok(performance.now() < until, 'Expected PostgreSQL sessions to wait on the real scope lock');
      await pause(15);
    }
    await whileWaiting?.();
  } finally {
    try { await blocker.query('ROLLBACK'); }
    finally { blocker.release(); await pending?.catch(() => {}); }
  }
  assert.ok(pending);
  return pending;
}

test('HTTP writes across two full apps wait on PostgreSQL locks and preserve final state', async (t) => {
  await withPostgresApplicationSchema(async (target) => {
    const pools: Pool[] = [];
    const a = await startPostgres(t, target, (pool) => pools.push(pool));
    const b = await startPostgres(t, target, (pool) => pools.push(pool));
    try {
      const bases = [await baseOf(a), await baseOf(b)];
      const email = 'concurrent@example.test';
      async function send(index: number, method: string, path: string, body: unknown, token = '') {
        const response = await fetch(bases[index]! + path, {
          method, signal: AbortSignal.timeout(8000), headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        const data: unknown = response.status === 204 ? undefined : await response.json();
        return { status: response.status, data };
      }
      const statuses = (rows: { status: number }[]) => rows.map(({ status }) => status).sort((x, y) => x - y);
      const registered = await behindScopeLock(target, 19031, email, 2, () => Promise.all(bases.map((_, i) =>
        send(i, 'POST', '/auth/register', { name: 'Concurrent', email, password: 'synthetic-only' }))));
      assert.deepEqual(statuses(registered), [201, 409]);
      const credentials = userResult.parse(registered.find(({ status }) => status === 201)?.data);
      const token = credentials.token;
      const request = api(bases[0]!, token);
      const projects = await behindScopeLock(target, 19032, credentials.user.id, 2, () => Promise.all(bases.map((_, i) =>
        send(i, 'POST', '/projects', { name: 'Same key', key: 'RACE' }, token))));
      assert.deepEqual(statuses(projects), [201, 409]);
      const { project: { id: p } } = projectResult.parse(projects.find(({ status }) => status === 201)?.data);
      const { project: { id: other } } = projectResult.parse(await request('POST', '/projects', 201, { name: 'Independent' }));
      const path = `/projects/${p}`;
      const todos = await behindScopeLock(target, 19033, p, 2, () => Promise.all([
        send(0, 'POST', path + '/todos/bulk', { todos: [{ title: 'Bulk one' }, { title: 'Bulk two' }] }, token),
        send(1, 'POST', path + '/todos', { title: 'Single' }, token),
      ]), async () => { await api(bases[1]!, token)('POST', `/projects/${other}/todos`, 201, { title: 'Did not wait' }); });
      assert.deepEqual(statuses(todos), [201, 201]);
      const todoList = z.object({ todos: z.array(z.object({ id: z.uuid(), key: z.string(), order: z.number(), sprintId: z.string().nullable() })) });
      const after = todoList.parse(await request('GET', path + '/todos', 200)).todos;
      assert.deepEqual(after.map(({ key, order }) => [key, order]), [['RACE-1', 0], ['RACE-2', 1], ['RACE-3', 2]]);
      const sprints = await Promise.all(['One', 'Two'].map((name) =>
        request('POST', path + '/sprints', 201, { name }).then((result) => sprintResult.parse(result).sprint.id)));
      const starts = await behindScopeLock(target, 19033, p, 2, () => Promise.all(sprints.map((s, i) =>
        send(i, 'POST', `/sprints/${s}/start`, {}, token))));
      assert.deepEqual(statuses(starts), [200, 409]);
      const active = sprintResult.parse(starts.find(({ status }) => status === 200)?.data).sprint.id;
      const moved = await behindScopeLock(target, 19033, p, 2, () => Promise.all(after.slice(0, 2).map((item, i) =>
        send(i, 'POST', `/todos/${item.id}/move`, { sprintId: active, position: 0 }, token))));
      assert.deepEqual(statuses(moved), [200, 200]);
      const sprintTodos = todoList.parse(await request('GET', `${path}/todos?sprintId=${active}`, 200)).todos;
      assert.deepEqual(sprintTodos.map(({ order }) => order), [0, 1]);
      const completed = await behindScopeLock(target, 19033, p, 2, () => Promise.all([
        send(0, 'POST', `/sprints/${active}/complete`, {}, token),
        send(1, 'PATCH', `/todos/${after[0]!.id}`, { title: 'Concurrent edit' }, token),
      ]));
      assert.deepEqual(statuses(completed), [200, 200]);
      const history = z.object({ sprint: z.object({ completedStats: z.object({ carriedOver: z.number() }) }) })
        .parse(await request('GET', `/sprints/${active}`, 200));
      assert.equal(history.sprint.completedStats.carriedOver, 2);
      assert.equal(todoList.parse(await request('GET', path + '/todos?sprintId=backlog', 200)).todos.length, 3);
      const removed = await behindScopeLock(target, 19033, p, 2, () => Promise.all([
        send(0, 'DELETE', path, undefined, token),
        send(1, 'PATCH', `/todos/${after[2]!.id}`, { title: 'Concurrent with delete' }, token),
      ]));
      assert.equal(removed[0]?.status, 204);
      assert.ok([200, 404].includes(removed[1]!.status));
      await request('GET', path, 404);
      assert.equal(todoList.parse(await request('GET', `/projects/${other}/todos`, 200)).todos.length, 1);
      assert.equal(pools.length, 2);
      assert.notEqual(pools[0], pools[1]);
    } finally { await Promise.all([a.shutdown(), b.shutdown()]); }
    assert.deepEqual(pools.map((pool) => pool.totalCount), [0, 0]);
  });
});

test('shutdown drains a PostgreSQL write waiting on a lock after the HTTP client disconnects', async (t) => {
  await withPostgresApplicationSchema(async (target) => {
    let pool: Pool | undefined;
    const runtime = await startPostgres(t, target, (created) => { pool = created; });
    const observer = createPostgresStorage(target.openApplicationPool(), target.name);
    try {
      const base = await baseOf(runtime);
      const registered = await register(base);
      const request = api(base, registered.token);
      const { project: { id: p } } = projectResult.parse(await request('POST', '/projects', 201, { name: 'Drain example' }));
      const abort = new AbortController();
      let closing: Promise<void> | undefined;
      const disconnected = await behindScopeLock(target, 19033, p, 1, () =>
        fetch(base + `/projects/${p}/todos`, { method: 'POST', signal: abort.signal,
          headers: { authorization: `Bearer ${registered.token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ title: 'Accepted before disconnect' }),
        }).then(() => assert.fail('Client should disconnect'), (error: unknown) => error),
      async () => {
        abort.abort();
        closing = runtime.shutdown();
        assert.equal(runtime.shutdown(), closing);
        assert.ok(pool && pool.totalCount > 0);
      });
      assert.ok(disconnected instanceof Error && disconnected.name === 'AbortError');
      await closing;
      assert.equal(pool?.totalCount, 0);
      const records = await observer.read((tx) => tx.listProjectTodos(p));
      assert.deepEqual(records.map(({ title }) => title), ['Accepted before disconnect']);
    } finally { await Promise.all([runtime.shutdown(), observer.close()]); }
  });
});

test('a local AI provider exercises generation, planning, chat, invalid responses and concurrent summary saves', async (t) => {
  await setup(t);
  const { env } = await import('../config/env.js');
  const before = { aiEnabled: env.aiEnabled, AI_KEY: env.AI_API_KEY, AI_BASE_URL: env.AI_BASE_URL, AI_MODEL: env.AI_MODEL };
  const answers: ((res: ServerResponse) => void)[] = [];
  function answer(res: ServerResponse, content: string) {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  }
  function heldAnswer() {
    const seen = gate();
    let reply: ServerResponse | undefined;
    answers.push((res) => { reply = res; seen.release(); });
    return { seen: seen.ready, send(content: string) { assert.ok(reply); answer(reply, content); } };
  }
  let providerCalls = 0;
  const provider = createServer((req, res) => {
    req.resume();
    req.once('end', () => {
      if (req.url !== '/chat/completions') { res.writeHead(404).end(); return; }
      providerCalls++;
      const next = answers.shift();
      if (next) next(res); else res.writeHead(500).end();
    });
  }).listen(listen);
  try {
    await once(provider, 'listening');
    const address = provider.address();
    assert.ok(address && typeof address !== 'string');
    Object.assign(env, { aiEnabled: true, AI_API_KEY: 'synthetic-only', AI_BASE_URL: `http://127.0.0.1:${address.port}`, AI_MODEL: 'kanbot-fixture' });
    await withPostgresApplicationSchema(async (target) => {
      const runtime = await startPostgres(t, target);
      try {
        const base = await baseOf(runtime);
        const account = await register(base);
        const request = api(base, account.token);
        assert.deepEqual(await request('GET', '/ai/status', 200), { mode: 'ai', model: 'kanbot-fixture' });
        const { project: { id: p } } = projectResult.parse(await request('POST', '/projects', 201, { name: 'AI context' }));
        const path = `/projects/${p}`;
        const { todo: { id: backlog } } = todoResult.parse(await request('POST', path + '/todos', 201, { title: 'Backlog item', storyPoints: 3 }));
        answers.push((res) => answer(res, JSON.stringify({
          todos: [{ title: 'Draft task', description: 'Example', type: 'task', priority: 'medium', storyPoints: 2 }],
        })));
        const generated = z.object({ todos: z.array(z.object({ title: z.string() })), source: z.literal('ai') })
          .parse(await request('POST', path + '/ai/generate-todos', 200, { prompt: 'Draft an example', count: 1 }));
        assert.deepEqual(generated.todos, [{ title: 'Draft task' }]);
        answers.push((res) => answer(res, JSON.stringify({ goal: 'Selected backlog', todoIds: [backlog, backlog, 'missing'], reasoning: 'Fixture' })));
        const plan = z.object({ todoIds: z.array(z.string()), totalPoints: z.number() })
          .parse(await request('POST', path + '/ai/plan-sprint', 200, { capacity: 3 }));
        assert.deepEqual(plan, { todoIds: [backlog], totalPoints: 3 });
        answers.push((res) => answer(res, 'Synthetic chat'));
        assert.deepEqual(await request('POST', path + '/ai/chat', 200, { messages: [{ role: 'user', content: 'What next?' }] }),
          { source: 'ai', message: { role: 'assistant', content: 'Synthetic chat' } });
        const backlogList = z.object({ todos: z.array(id) }).parse(await request('GET', path + '/todos', 200));
        assert.deepEqual(backlogList.todos, [{ id: backlog }]);
        const { sprint: { id: s } } = sprintResult.parse(await request('POST', path + '/sprints', 201, { todoIds: [backlog] }));
        await request('POST', `/sprints/${s}/start`, 200, {});
        await request('PATCH', `/todos/${backlog}`, 200, { status: 'done' });
        await request('POST', `/sprints/${s}/complete`, 200, {});
        const summaryPath = `/sprints/${s}/ai/summary`;
        const summary = z.object({ summary: z.object({ content: z.string() }) });
        const heldFirst = heldAnswer();
        const first = request('POST', summaryPath, 200);
        void first.catch(() => {});
        await withDeadline(heldFirst.seen);
        const heldSecond = heldAnswer();
        const second = request('POST', summaryPath, 200);
        void second.catch(() => {});
        await withDeadline(heldSecond.seen);
        heldSecond.send('Earlier commit');
        assert.equal(summary.parse(await second).summary.content, 'Earlier commit');
        heldFirst.send('Later commit');
        assert.equal(summary.parse(await first).summary.content, 'Later commit');
        answers.push((res) => answer(res, 'Invalid\u0000provider content'));
        const invalid = await request('POST', summaryPath, 502);
        assert.equal(z.object({ error: z.object({ code: z.string() }) }).parse(invalid).error.code, 'AI_ERROR');
        const historic = sprintView.parse(await request('GET', `/sprints/${s}`, 200));
        assert.equal(historic.sprint.summary.content, 'Later commit');
        assert.equal(historic.sprint.completedStats.doneTodos, 1);
        const removed = heldAnswer();
        const orphan = request('POST', summaryPath, 404);
        void orphan.catch(() => {});
        await withDeadline(removed.seen);
        await request('DELETE', path, 204);
        removed.send('Stale summary for deleted sprint');
        await orphan;
        assert.equal(providerCalls, 7);
        assert.equal(answers.length, 0);
      } finally {
        provider.closeAllConnections();
        await runtime.shutdown();
      }
    });
  } finally {
    Object.assign(env, { aiEnabled: before.aiEnabled, AI_API_KEY: before.AI_KEY, AI_BASE_URL: before.AI_BASE_URL, AI_MODEL: before.AI_MODEL });
    provider.closeAllConnections();
    await new Promise<void>((resolve, reject) => provider.close((error) => error ? reject(error) : resolve()));
  }
});
