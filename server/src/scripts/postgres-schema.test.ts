import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import type { PoolClient } from 'pg';
import { readPostgresTestConfig } from '../db/postgres/config.js';
import { migrateTestSchema, readInitialMigration, readMigrations } from '../db/postgres/migrate.js';
import { createPostgresPool, inPostgresTransaction, withPostgresClient } from '../db/postgres/pool.js';
import { withPostgresTestSchema, type PostgresTestSchema } from '../db/postgres/test-database.js';
import { testFile } from './storage-fixtures.js';

const example = 'postgresql://kanbot_b31_runner:synthetic-only@127.0.0.1:5432/kanbot_b31_test';

test('PostgreSQL test configuration rejects fallback, unsafe identities, and URL overrides', () => {
  for (const unsafe of [
    example.replace('127.0.0.1', 'database.example.test'),
    example.replace('127.0.0.1', 'localhost'),
    example.replace('kanbot_b31_test', 'postgres'),
    example.replace('kanbot_b31_test', 'kanbot_b4_rehearsal'),
    example.replace('kanbot_b31_runner', 'kanbot_b4_import'),
    example.replace('kanbot_b31_runner', 'kanbot_b4_reader'),
    example.replace(':5432', ':6432'),
    example.replace(':synthetic-only', ''),
    example + '?host=database.example.test',
    example + '#part',
    example.replace('synthetic-only', 'secret%INVALID'),
    example.replace(':5432', ':0'),
  ]) {
    assert.throws(() => readPostgresTestConfig({ TEST_DATABASE_URL: unsafe }), (error: unknown) =>
      error instanceof Error && !error.message.includes('synthetic-only') && !error.message.includes('secret%INVALID'));
  }
  assert.throws(() => readPostgresTestConfig({ DATABASE_URL: example }), /Set TEST_DATABASE_URL/);
  assert.throws(() => readPostgresTestConfig({ TEST_DATABASE_URL: example, DATABASE_URL: example }), /must be separate/);
  assert.deepEqual(readPostgresTestConfig({ TEST_DATABASE_URL: example }), {
    host: '127.0.0.1', port: 5432, database: 'kanbot_b31_test', user: 'kanbot_b31_runner', password: 'synthetic-only',
  });
});

function inSchema<T>(target: PostgresTestSchema, work: (client: PoolClient) => Promise<T>) {
  return withPostgresClient(target.pool, (client) => inPostgresTransaction(client, async () => {
    await client.query(`SET LOCAL search_path TO "${target.name}", pg_catalog`);
    return work(client);
  }));
}

const timestamp = '2026-03-03T08:13:52.090+03:00';
const calendarDate = '2026-03-03';
const passwordHash = 'fixture-only.abc123';
const summary = { content: '## ملاحظات\n', source: 'mock', generatedAt: timestamp };
const statistics = { totalTodos: 2, doneTodos: 1, totalPoints: 8, donePoints: 3,
  byStatus: { todo: 1, in_progress: 0, in_review: 0, done: 1 }, carriedOver: 1 };

function insertUser(client: PoolClient, id: string, email = `${id}@example.test`) {
  return client.query('INSERT INTO users (id,name,email,password_hash,created_at) VALUES ($1,$2,$3,$4,$5)',
    [id, ' مستخدم ', email, passwordHash, timestamp]);
}

function insertProject(client: PoolClient, id: string, owner: string, key = 'OLD') {
  return client.query(`INSERT INTO projects
    (id,user_id,key,name,description,next_todo_number,next_sprint_number,created_at,updated_at)
    VALUES ($1,$2,$3,'Project','',2147483648,12,$4,$4)`, [id, owner, key, timestamp]);
}

function insertSprint(client: PoolClient, id: string, project: string, status = 'planned') {
  return client.query(`INSERT INTO sprints (id,project_id,name,goal,status,start_date,end_date,created_at,updated_at)
    VALUES ($1,$2,'Sprint 2','',$3,$4,$4,$5,$5)`, [id, project, status, calendarDate, timestamp]);
}

function insertTodo(client: PoolClient, id: string, project: string, sprint: string | null, status = 'todo') {
  return client.query(`INSERT INTO todos
    (id,project_id,sprint_id,key,title,description,type,status,priority,story_points,labels,due_date,todo_order,created_at,updated_at)
    VALUES ($1,$2,$3,'OLD-23','مهمة','', 'task',$4,'medium',3,$5,$6,2147483648,$7,$7)`,
  [id, project, sprint, status, ['one', '', 'اثنان'], calendarDate, timestamp]);
}

test('B3.1 live PostgreSQL infrastructure and schema', async (t) => {
  const config = readPostgresTestConfig();
  const pool = createPostgresPool(config);
  assert.equal(pool.totalCount, 0);
  try {
    await t.test('server identity mismatches are rejected before creating a schema', async (child) => {
      let identityChecked = false;
      const statements: string[] = [];
      pool.once('acquire', (client: PoolClient) => {
        const query = client.query;
        child.mock.method(client, 'query', (...args: unknown[]) => {
          const sql = args[0];
          if (typeof sql !== 'string') return Reflect.apply(query, client, args);
          statements.push(sql);
          const result = Reflect.apply(query, client, args);
          if (!sql.includes('restricted_owner')) return result;
          identityChecked = true;
          return Promise.resolve(result).then(({ rows }) => ({
            rows: rows.map((row: object) => ({ ...row, port: config.port + 1 })),
          }));
        });
      });
      await assert.rejects(withPostgresTestSchema(pool, config, async () => assert.fail('Unexpected write permission')),
        /identity, ownership, or isolation marker did not match/);
      assert.equal(identityChecked, true);
      assert.equal(statements.length, 1);
      assert.equal(pool.totalCount, 0);
    });
    await withPostgresTestSchema(pool, config, async (target) => {
      await t.test('authentication errors are sanitized', async () => {
        const wrongPassword = 'synthetic-incorrect-password-for-b31';
        const invalid = createPostgresPool({ ...config, password: wrongPassword });
        try {
          await assert.rejects(withPostgresClient(invalid, async () => assert.fail('Unexpected authentication success')),
            (error: unknown) => error instanceof Error && error.message === 'Could not acquire a PostgreSQL connection (28P01).');
        } finally { await invalid.end(); }
      });

      await t.test('queries use the pool and failed transactions release the connection', async () => {
        await withPostgresClient(pool, async (client) => {
          const value = (await client.query<{ value: number }>('SELECT $1::integer AS value', [17])).rows[0];
          assert.equal(value?.value, 17);
          const version = (await client.query<{ version: string }>(
            "SELECT current_setting('server_version') AS version",
          )).rows[0]?.version;
          assert.ok(version, 'PostgreSQL must return a non-empty server version.');
          t.diagnostic(`PostgreSQL server: ${version}`);
        });
        assert.equal(pool.waitingCount, 0);
        assert.equal(pool.idleCount, 1); // The identity connection still holds the test-run lock.
        await withPostgresClient(pool, async (client) => {
          await assert.rejects(inPostgresTransaction(client, async () => {
            await client.query('SELECT 1 / 0');
          }), { code: '22012' });
          const result = await client.query<{ value: number }>('SELECT 1 AS value');
          assert.equal(result.rows[0]?.value, 1, 'The same connection must accept queries after rollback.');
        });
        assert.equal(pool.waitingCount, 0);
        assert.equal(pool.idleCount, 1);
        await assert.rejects(withPostgresClient(pool, (client) => inPostgresTransaction(client, async () => {
          await client.query('SELECT 1 / 0');
        })), { code: '22012' });
        assert.equal(pool.waitingCount, 0);
        assert.equal(pool.idleCount, 0);
        const result = await withPostgresClient(pool, (client) => client.query<{ value: number }>('SELECT 1 AS value'));
        assert.equal(result.rows[0]?.value, 1);
      });

      const directory = await testFile(t);
      const initial = await readInitialMigration();
      const writeMigration = (name: string, sql: string) => writeFile(join(directory.directory, name), sql, { flag: 'wx' });
      await writeMigration(initial[0]!.filename, initial[0]!.sql);
      await writeMigration('002_transaction_probe.sql', 'CREATE TABLE transaction_probe (id integer PRIMARY KEY);');

      await t.test('migrations are ordered, serialized, recorded and idempotent', async () => {
        const migrations = await readMigrations(directory.directory);
        const result = await Promise.all([migrateTestSchema(target, migrations), migrateTestSchema(target, migrations)]);
        assert.deepEqual(result.map((versions) => versions.join(',')).sort(), ['', '1,2']);
        await inSchema(target, async (client) => {
          assert.deepEqual((await client.query('SELECT version FROM schema_migrations ORDER BY version')).rows,
            [{ version: 1 }, { version: 2 }]);
          const tables = await client.query<{ table_name: string }>(`
            SELECT table_name FROM information_schema.tables WHERE table_schema = $1 ORDER BY table_name
          `, [target.name]);
          assert.deepEqual(tables.rows.map((row) => row.table_name), ['projects','schema_migrations','sprints','todos','transaction_probe','users']);
        });
        assert.deepEqual(await migrateTestSchema(target, migrations), []);
        const changed = migrations.map((migration) => migration.version === 1 ? { ...migration, sql: migration.sql + '\n-- changed' } : migration);
        await assert.rejects(migrateTestSchema(target, changed), /history mismatch at version 1/);
      });

      await t.test('a failed SQL migration rolls back its DDL and leaves history unchanged', async () => {
        await writeMigration('003_rejected_probe.sql', 'CREATE TABLE transient_probe (id integer); SELECT * FROM absent_probe;');
        const migrations = await readMigrations(directory.directory);
        await assert.rejects(migrateTestSchema(target, migrations), /migration 3 failed/i);
        await inSchema(target, async (client) => {
          assert.deepEqual((await client.query('SELECT to_regclass($1) AS table_name', ['transient_probe'])).rows, [{ table_name: null }]);
          assert.deepEqual((await client.query('SELECT version FROM schema_migrations ORDER BY version')).rows,
            [{ version: 1 }, { version: 2 }]);
        });
      });

      await t.test('primary, unique and foreign keys enforce the current model', async () => {
        await inSchema(target, async (client) => {
          await insertUser(client, 'Owner-legacy', 'owner-legacy@example.test');
          await insertUser(client, 'second-owner');
          await insertProject(client, 'project-one', 'Owner-legacy');
          await insertProject(client, 'project-two', 'second-owner');
          await insertSprint(client, 'in-progress', 'project-one', 'active');
          await insertSprint(client, 'next-one', 'project-one');
          await insertSprint(client, 'next-two', 'project-one');
          await insertSprint(client, 'old-one', 'project-one', 'completed');
          await insertSprint(client, 'old-two', 'project-one', 'completed');
          await insertSprint(client, 'other-sprint', 'project-two', 'active');
          await insertTodo(client, 'first-insert', 'project-one', null);
          await insertTodo(client, 'second-insert', 'project-one', null);
          await insertTodo(client, 'done-in-sprint', 'project-one', 'in-progress', 'done');
        });
        const duplicates: Array<(client: PoolClient) => Promise<unknown>> = [
          (client) => insertUser(client, 'Owner-legacy', 'different@example.test'),
          (client) => insertUser(client, 'other-id', ' Owner-Legacy@example.test '.trim().toLowerCase()),
          (client) => insertProject(client, 'project-one', 'second-owner', 'DIFF'),
          (client) => insertProject(client, 'same-owner-key', 'Owner-legacy'),
          (client) => insertSprint(client, 'next-one', 'project-one'),
          (client) => insertSprint(client, 'duplicate-active', 'project-one', 'active'),
          (client) => insertTodo(client, 'first-insert', 'project-one', null),
        ];
        for (const mutation of duplicates) await assert.rejects(inSchema(target, mutation), { code: '23505' });
        const orphans: Array<(client: PoolClient) => Promise<unknown>> = [
          (client) => insertProject(client, 'orphan', 'missing-owner'),
          (client) => insertSprint(client, 'orphan', 'missing-project'),
          (client) => insertTodo(client, 'orphan', 'missing-project', null),
          (client) => insertTodo(client, 'cross', 'project-one', 'other-sprint'),
          (client) => client.query('DELETE FROM sprints WHERE id = $1', ['in-progress']),
          (client) => client.query('DELETE FROM users WHERE id = $1', ['Owner-legacy']),
        ];
        for (const mutation of orphans) await assert.rejects(inSchema(target, mutation), { code: '23503' });
        const checks = [
          "UPDATE todos SET story_points = 4 WHERE id = 'first-insert'",
          "UPDATE todos SET status = 'invalid' WHERE id = 'first-insert'",
          "UPDATE todos SET priority = 'invalid' WHERE id = 'first-insert'",
          "UPDATE todos SET type = 'invalid' WHERE id = 'first-insert'",
          "UPDATE todos SET labels = ARRAY[NULL::text] WHERE id = 'first-insert'",
          "UPDATE sprints SET status = 'invalid' WHERE id = 'in-progress'",
          "UPDATE sprints SET summary = 'null'::jsonb WHERE id = 'in-progress'",
          "UPDATE projects SET next_todo_number = 9007199254740992 WHERE id = 'project-one'",
        ];
        for (const sql of checks) await assert.rejects(inSchema(target, (client) => client.query(sql)), { code: '23514' });
      });

      await t.test('round-trip preserves text, nulls, counters, ordered ties and historical snapshots', async () => {
        await inSchema(target, async (client) => {
          await client.query('UPDATE sprints SET completed_stats = $1, summary = $2 WHERE id = $3', [statistics, summary, 'old-one']);
          await client.query('UPDATE projects SET key = $1 WHERE id = $2', ['NEW', 'project-one']);
          await client.query('UPDATE todos SET labels = $1 WHERE id = $2', [[], 'second-insert']);
          await client.query('UPDATE todos SET sprint_id = $1 WHERE id = $2', ['next-one', 'first-insert']);
          await client.query('UPDATE todos SET sprint_id = NULL WHERE id = $1', ['first-insert']);
        });
        await inSchema(target, async (client) => {
          const user = (await client.query('SELECT id,name,password_hash,created_at FROM users WHERE id = $1', ['Owner-legacy'])).rows[0];
          assert.deepEqual(user, { id: 'Owner-legacy', name: ' مستخدم ', password_hash: passwordHash, created_at: timestamp });
          const row = (await client.query('SELECT key,description,next_todo_number,next_sprint_number FROM projects WHERE id = $1', ['project-one'])).rows[0];
          assert.deepEqual(row, { key: 'NEW', description: '', next_todo_number: '2147483648', next_sprint_number: '12' });
          const historical = (await client.query('SELECT start_date,started_at,completed_stats,summary FROM sprints WHERE id = $1', ['old-one'])).rows[0];
          assert.deepEqual(historical, { start_date: calendarDate, started_at: null, completed_stats: statistics, summary });
          const backlog = (await client.query(`SELECT id,key,sprint_id,labels,due_date,completed_at,todo_order,story_points
              FROM todos WHERE project_id = $1 AND sprint_id IS NULL ORDER BY todo_order,created_at,insertion_ordinal`,
          ['project-one'])).rows;
          assert.deepEqual(backlog, [
            { id: 'first-insert', key: 'OLD-23', sprint_id: null, labels: ['one', '', 'اثنان'], due_date: calendarDate, completed_at: null, todo_order: '2147483648', story_points: 3 },
            { id: 'second-insert', key: 'OLD-23', sprint_id: null, labels: [], due_date: calendarDate, completed_at: null, todo_order: '2147483648', story_points: 3 },
          ]);
          const column = await client.query('SELECT id FROM todos WHERE project_id = $1 AND sprint_id = $2 AND status = $3',
            ['project-one', 'in-progress', 'done']);
          assert.deepEqual(column.rows, [{ id: 'done-in-sprint' }]);
        });
      });

      await t.test('project cascade is atomic and a sprint deletion can follow explicit movement', async () => {
        await assert.rejects(inSchema(target, async (client) => {
          await client.query('UPDATE projects SET next_sprint_number = next_sprint_number + 1 WHERE id = $1', ['project-one']);
          await client.query('INSERT INTO transaction_probe VALUES ($1)', [1]);
          await client.query('INSERT INTO transaction_probe VALUES ($1)', [1]);
        }), { code: '23505' });
        await inSchema(target, async (client) => {
          assert.deepEqual((await client.query('SELECT * FROM transaction_probe')).rows, []);
          assert.equal((await client.query('SELECT next_sprint_number FROM projects WHERE id = $1', ['project-one'])).rows[0]?.next_sprint_number, '12');
          await client.query('UPDATE todos SET sprint_id = $1 WHERE id = $2', ['next-one', 'first-insert']);
          await client.query('UPDATE todos SET sprint_id = NULL WHERE sprint_id = $1', ['next-one']);
          await client.query('DELETE FROM sprints WHERE id = $1', ['next-one']);
          assert.equal((await client.query('SELECT sprint_id FROM todos WHERE id = $1', ['first-insert'])).rows[0]?.sprint_id, null);
          await client.query('DELETE FROM projects WHERE id = $1', ['project-one']);
        });
        await inSchema(target, async (client) => {
          assert.deepEqual((await client.query('SELECT id FROM projects')).rows, [{ id: 'project-two' }]);
          assert.deepEqual((await client.query('SELECT id FROM sprints')).rows, [{ id: 'other-sprint' }]);
          assert.deepEqual((await client.query('SELECT id FROM todos')).rows, []);
        });
      });
    });
  } finally {
    await pool.end();
  }
  assert.equal(pool.totalCount, 0);
});
