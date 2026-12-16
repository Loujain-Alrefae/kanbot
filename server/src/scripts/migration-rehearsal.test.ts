import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { Client } from 'pg';
import { test, type TestContext } from 'node:test';
import { z } from 'zod';
import { withSyntheticMigration } from '../db/migration/synthetic-import.js';
import { journalFor } from '../db/migration/rehearsal-journal.js';
import { inPostgresTransaction, withPostgresClient } from '../db/postgres/pool.js';
import { isOwnedPostgresTestSchema } from '../db/postgres/test-database.js';
import { runApplication } from '../http-lifecycle.js';
import { withPostgresApplicationSchema } from './postgres-application-fixture.js';
import { useLocalHttpEnvironment } from './postgres-http-write-fixture.js';
import { insertReadFixture } from './postgres-read-fixtures.js';
import { testFile, withDeadline } from './storage-fixtures.js';

type Plan = Parameters<Parameters<typeof withSyntheticMigration>[0]>[0];
const execute = (plan: Plan) => plan.importFixture(plan.sourceSha256, 'synthetic-only');

test('committed synthetic rows do not release a journal whose coordinator exited before recording the outcome', async (t) => {
  const { directory } = await testFile(t);
  const journal = journalFor(directory);
  await journal.initialize({ bytes: 2, sha256: 'a'.repeat(64), sourceId: '00000001:0000000000000001', snapshotId: '00000001:0000000000000002' });
  await withSyntheticMigration(async (plan) => {
    const child = fork(fileURLToPath(new URL('./rehearsal-journal-worker.ts', import.meta.url)), [directory], {
      execArgv: ['--import', import.meta.resolve('tsx')], stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    const exited = once(child, 'exit');
    try {
      const [message] = await withDeadline(once(child, 'message'));
      assert.equal(message, 'started-record-synced');
      // This connection commits the synthetic fixture. End the separate evidence
      // process before it can record an outcome, then verify from a fresh lease.
      await execute(plan);
    } finally {
      child.kill();
      await withDeadline(exited);
    }
    const reopened = journalFor(directory);
    assert.equal((await reopened.load()).outcome, undefined);
    assert.deepEqual((await plan.verifyFixture()).differences, []);
    await assert.rejects(reopened.start({ databaseOid: '42', schemaOid: '43', migrationChecksum: 'a'.repeat(64) }), /JOURNAL_BLOCKED/);
  });
});

test('PostgreSQL rejects the old identity restart order with a pending deferred sprint foreign key', async () => {
  await withPostgresApplicationSchema(async ({ pool, name }) => {
    let insertsCompleted = false;
    await assert.rejects(withPostgresClient(pool, (client) => inPostgresTransaction(client, async () => {
      await client.query(`SET LOCAL search_path TO "${name}", pg_catalog`);
      await insertReadFixture(client);
      insertsCompleted = true;
      await client.query(`ALTER TABLE "${name}".todos ALTER COLUMN insertion_ordinal RESTART WITH 100`);
    })), { code: '55006' });
    assert.equal(insertsCompleted, true);
    assert.equal((await pool.query(`SELECT 1 FROM "${name}".todos LIMIT 1`)).rowCount, 0);
  });
});

test('one synthetic import wins a concurrent attempt and matches an independent snapshot', async () => {
  await withSyntheticMigration(async (plan) => {
    assert.equal(isOwnedPostgresTestSchema({ ...plan.target }), false);
    assert.throws(() => plan.target.openApplicationPool(), /not ready/);
    await assert.rejects(plan.importFixture('0'.repeat(64), 'synthetic-only'), { code: 'MIGRATION_PREFLIGHT_FAILED' });
    const [a, b] = await Promise.allSettled([execute(plan), execute(plan)]);
    assert.equal([a, b].filter((result) => result.status === 'fulfilled').length, 1);
    const rejected = [a, b].find((result) => result.status === 'rejected');
    assert.equal(rejected?.reason.code, 'MIGRATION_DESTINATION_NOT_EMPTY');
    const verified = await plan.verifyFixture();
    assert.deepEqual(verified.differences, []);
    assert.deepEqual(verified.counts, { users: 1, projects: 2, sprints: 2, todos: 3, summaries: 1, completedSnapshots: 1, backlog: 2 });
    await assert.rejects(execute(plan), { code: 'MIGRATION_DESTINATION_NOT_EMPTY' });
  });
});

test('valid source does not bypass migration history or nonempty destination checks', async () => {
  await withSyntheticMigration(async (plan) => {
    await plan.target.pool.query(`UPDATE "${plan.target.name}".schema_migrations SET checksum = repeat('0',64)`);
    await assert.rejects(execute(plan), { code: 'POSTGRES_MIGRATION_HISTORY' });
    assert.equal((await plan.verifyFixture()).counts.users, 0);
  });
});

test('database marker refusal happens before schema creation or application DML', async (t) => {
  const query = Client.prototype.query;
  const mutations: string[] = [];
  t.mock.method(Client.prototype, 'query', function (this: Client, ...args: unknown[]) {
    const sql = args[0];
    if (typeof sql !== 'string') return Reflect.apply(query, this, args);
    if (/\b(CREATE SCHEMA|INSERT INTO|UPDATE|DELETE FROM)\b/i.test(sql)) mutations.push(sql);
    const result = Reflect.apply(query, this, args);
    if (!sql.includes('AS marker') || !sql.includes('restricted_owner')) return result;
    return Promise.resolve(result).then(({ rows }) => ({ rows: rows.map((row: object) => ({ ...row, marker: 'injected wrong marker' })) }));
  });
  await assert.rejects(withSyntheticMigration(async () => assert.fail('Unexpected schema capability')), /identity, ownership, or isolation marker/);
  assert.deepEqual(mutations, []);
});

type Query = Client['query'];
function intercept(t: TestContext, match: (sql: string) => boolean, inject: (query: Query, client: Client, args: unknown[]) => unknown) {
  const query = Client.prototype.query;
  const importing = new WeakSet<Client>();
  return t.mock.method(Client.prototype, 'query', function (this: Client, ...args: unknown[]) {
    const statement = args[0];
    if (typeof statement === 'string') {
      if (statement.startsWith('LOCK TABLE')) importing.add(this);
      if (importing.has(this) && match(statement)) return inject(query, this, args);
      if (statement === 'ROLLBACK' || statement === 'COMMIT') importing.delete(this);
    }
    return Reflect.apply(query, this, args);
  });
}

test('real PostgreSQL errors at each insert and COMMIT roll back all application tables', async (t) => {
  for (const phase of ['users', 'projects', 'sprints', 'todos', 'COMMIT']) {
    await t.test(phase, async (child) => {
      let faults = 0;
      const hook = intercept(child,
        (sql) => phase === 'COMMIT' ? sql === 'COMMIT' : sql.startsWith('INSERT INTO ') && sql.includes(`.${phase} (`),
        (query, client) => {
          faults++;
          return Reflect.apply(query, client, ['SELECT 1 / 0']);
        });
      try {
        await withSyntheticMigration(async (plan) => {
          await assert.rejects(execute(plan), {
            code: phase === 'COMMIT' ? 'MIGRATION_COMMIT_REJECTED' : 'MIGRATION_WRITE_FAILED',
            stage: phase === 'COMMIT' ? 'commit' : `insert:${phase}`,
            sqlState: '22012',
          });
          assert.equal(faults, 1);
          const actual = await plan.verifyFixture();
          assert.deepEqual(actual.counts, { users: 0, projects: 0, sprints: 0, todos: 0, summaries: 0, completedSnapshots: 0, backlog: 0 });
          await assert.rejects(execute(plan), { code: 'MIGRATION_ATTEMPT_ALREADY_RECORDED' });
        });
      } finally { hook.mock.restore(); }
    });
  }
});

test('a verification mismatch before COMMIT rolls back imported rows', async (t) => {
  let faults = 0;
  const hook = intercept(t, (sql) => /^SELECT .*\.todos ORDER BY insertion_ordinal$/.test(sql),
    (query, client, args) => {
      faults++;
      return Promise.resolve(Reflect.apply(query, client, args)).then(({ rows }) => ({ rows: rows.slice(1) }));
    });
  await withSyntheticMigration(async (plan) => {
    try { await assert.rejects(execute(plan), { code: 'MIGRATION_VERIFICATION_FAILED', stage: 'verify' }); }
    finally { hook.mock.restore(); }
    assert.equal(faults, 1);
    assert.deepEqual((await plan.verifyFixture()).counts,
      { users: 0, projects: 0, sprints: 0, todos: 0, summaries: 0, completedSnapshots: 0, backlog: 0 });
  });
});

test('injected loss of COMMIT acknowledgement fences retry and reconciles independently', async (t) => {
  for (const committed of [true, false]) {
    await t.test(committed ? 'committed' : 'rolled back', async (child) => {
      let faults = 0;
      const hook = intercept(child, (sql) => sql === 'COMMIT', (query, client) => {
        faults++;
        return Promise.resolve(Reflect.apply(query, client, [committed ? 'COMMIT' : 'ROLLBACK'])).then(() => {
          throw new Error('injected lost acknowledgement');
        });
      });
      try {
        await withSyntheticMigration(async (plan) => {
          await assert.rejects(execute(plan), { code: 'MIGRATION_COMMIT_UNKNOWN', stage: 'commit' });
          await assert.rejects(execute(plan), { code: committed ? 'MIGRATION_DESTINATION_NOT_EMPTY' : 'MIGRATION_ATTEMPT_ALREADY_RECORDED' });
          assert.equal(faults, 1);
          assert.equal(await plan.reconcileFixture(), committed ? 'matching' : 'empty');
        });
      } finally { hook.mock.restore(); }
    });
  }
});

test('independent verification diagnoses deliberate field and ordering drift without exposing values', async () => {
  await withSyntheticMigration(async (plan) => {
    await execute(plan);
    const schema = plan.target.name;
    await plan.target.pool.query(`UPDATE "${schema}".users SET password_hash = $1`, ['test-sentinel-hash']);
    await plan.target.pool.query(`UPDATE "${schema}".projects SET next_todo_number = $1 WHERE id = $2`, [29, 'synthetic-project']);
    await plan.target.pool.query(`UPDATE "${schema}".sprints SET summary = $1 WHERE id = $2`, [
      { content: 'test-sentinel-summary', generatedAt: '2026-02-01', source: 'mock' }, 'synthetic-sprint',
    ]);
    await plan.target.pool.query(`UPDATE "${schema}".sprints SET completed_stats = jsonb_set(completed_stats, '{carriedOver}', '2')
      WHERE id = $1`, ['synthetic-sprint']);
    await plan.target.pool.query(`UPDATE "${schema}".todos SET insertion_ordinal = 80, todo_order = 9 WHERE id = $1`, ['z-first']);
    await plan.target.pool.query(`UPDATE "${schema}".todos SET sprint_id = $1 WHERE id = $2`, ['synthetic-planned', 'a-second']);
    await plan.target.pool.query(`DELETE FROM "${schema}".projects WHERE id = $1`, ['a-empty-project']);
    await plan.target.pool.query(`INSERT INTO "${schema}".users (id,name,email,password_hash,created_at) VALUES ($1,$2,$3,$4,$5)`,
      ['extra-id','fixture','extra@example.test','test-sentinel-hash','2026-02-01']);
    const report = await plan.verifyFixture();
    const kinds = new Set(report.differences.map(({ kind }) => kind));
    for (const kind of ['field','counter','historical','relationship','order','insertion-order','missing','extra']) assert.ok(kinds.has(kind), kind);
    for (const field of ['summary', 'completedStats', 'passwordHash']) assert.ok(report.differences.some((difference) => difference.field === field));
    assert.doesNotMatch(JSON.stringify(report), /test-sentinel|extra@example/);
  });
});

test('the full application reads imported credentials, restores historical board state and allocates new keys', async (t) => {
  const file = await testFile(t);
  useLocalHttpEnvironment(file.directory);
  const { prepareApplication } = await import('../composition.js');
  await withSyntheticMigration(async (plan) => {
    await execute(plan);
    const runtime = runApplication(() => prepareApplication({
      storage: 'postgres', postgresTest: plan.target, listen: { host: '127.0.0.1', port: 0 },
    }));
    try {
      const address = (await runtime.ready)?.address();
      assert.ok(address && typeof address !== 'string');
      const base = `http://127.0.0.1:${address.port}/api`;
      let token = '';
      async function request(method: string, url: string, status: number, body?: unknown) {
        const reply = await fetch(base + url, {
          method, signal: AbortSignal.timeout(6000),
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        assert.equal(reply.status, status);
        const result: unknown = await reply.json();
        return result;
      }
      const login = z.object({ token: z.string().min(1), user: z.object({ id: z.literal('synthetic-owner') }) })
        .parse(await request('POST', '/auth/login', 200, { email: 'synthetic@example.test', password: 'fixture-only-password' }));
      token = login.token;
      const p = '/projects/synthetic-project';
      const todos = z.object({ todos: z.array(z.object({ id: z.string() })) }).parse(await request('GET', p + '/todos?sprintId=backlog', 200));
      assert.deepEqual(todos.todos.map(({ id }) => id), ['z-first','a-second']);
      const sprintView = z.object({ sprint: z.object({ summary: z.object({ content: z.string() }),
        completedStats: z.object({ carriedOver: z.number() }) }) });
      const historic = sprintView.parse(await request('GET', '/sprints/synthetic-sprint', 200));
      assert.equal(historic.sprint.completedStats.carriedOver, 1);
      assert.equal(historic.sprint.summary.content, '## Historical fixture');
      const created = z.object({ todo: z.object({ key: z.string() }) })
        .parse(await request('POST', p + '/todos', 201, { title: 'After rehearsal' }));
      assert.equal(created.todo.key, 'SYN-14');
      const sprint = z.object({ sprint: z.object({ name: z.string() }) })
        .parse(await request('POST', p + '/sprints', 201, {}));
      assert.equal(sprint.sprint.name, 'Sprint 9');
      const ordinal = await plan.target.pool.query<{ ordinal: number }>(
        `SELECT insertion_ordinal::int AS ordinal FROM "${plan.target.name}".todos WHERE key = $1`, ['SYN-14'],
      );
      assert.equal(ordinal.rows[0]?.ordinal, 4);
    } finally { await runtime.shutdown(); }
  });
});
