import assert from 'node:assert/strict';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import express from 'express';
import type { PoolClient } from 'pg';
import { readProjectContext, readSprintContext } from '../ai/context.js';
import { openJsonStorage } from '../db/json-storage.js';
import { readPostgresTestConfig } from '../db/postgres/config.js';
import { migrateTestSchema, readInitialMigration } from '../db/postgres/migrate.js';
import { createPostgresPool, inPostgresTransaction, withPostgresClient } from '../db/postgres/pool.js';
import { createPostgresReader, type PostgresReader } from '../db/postgres/reader.js';
import { withPostgresTestSchema, type PostgresTestSchema } from '../db/postgres/test-database.js';
import type { ReadTx, Storage } from '../db/storage.js';
import { readProjectWithStats } from '../services/board-read.service.js';
import { statsFor } from '../services/board-views.js';
import { TODO_STATUSES } from '../types/api.js';
import { insertReadFixture, readFixture as f, readFixtureData } from './postgres-read-fixtures.js';
import { gate, owner, testFile, withDeadline } from './storage-fixtures.js';

function fixtureTransaction<T>(target: PostgresTestSchema, run: (client: PoolClient) => Promise<T>) {
  return withPostgresClient(target.pool, (client) => inPostgresTransaction(client, async () => {
    await client.query(`SET LOCAL search_path TO "${target.name}", pg_catalog`);
    return run(client);
  }));
}

async function exerciseReadTx(tx: ReadTx) {
  const missing = 'missing';
  return Promise.all([
    tx.findUserById(owner.id), tx.findUserById(f.other.id), tx.findUserById(missing),
    tx.findUserByEmail(owner.email), tx.findUserByEmail(owner.email.toUpperCase()), tx.findUserByEmail("x' OR true --"),
    tx.findOwnedProject(owner.id, f.main.id), tx.findOwnedProject(owner.id, f.foreign.id), tx.findOwnedProject(owner.id, missing),
    tx.findProjectByKey(owner.id, f.main.key), tx.findProjectByKey(f.other.id, f.foreign.key), tx.findProjectByKey(owner.id, 'prj'),
    tx.listOwnedProjects(owner.id), tx.listOwnedProjects(f.other.id), tx.listOwnedProjects(missing),
    tx.findOwnedSprint(owner.id, f.historic.id), tx.findOwnedSprint(owner.id, f.foreignSprint.id), tx.findOwnedSprint(owner.id, missing),
    tx.findOwnedTodo(owner.id, f.done.id), tx.findOwnedTodo(owner.id, f.foreignTodo.id), tx.findOwnedTodo(owner.id, missing),
    tx.findSprintInProject(f.main.id, f.completedNull.id), tx.findSprintInProject(f.main.id, f.foreignSprint.id),
    tx.findTodoInProject(f.main.id, f.first.id), tx.findTodoInProject(f.main.id, f.foreignTodo.id),
    tx.listProjectSprints(f.main.id), tx.listProjectSprints(f.foreign.id), tx.listProjectSprints(f.tied.id),
    tx.findActiveSprint(f.main.id), tx.findActiveSprint(f.foreign.id), tx.findActiveSprint(f.tied.id),
    tx.listProjectTodos(f.main.id), tx.listProjectTodos(f.main.id, undefined), tx.listProjectTodos(f.main.id, null),
    tx.listProjectTodos(f.main.id, f.active.id), tx.listProjectTodos(f.main.id, f.foreignSprint.id), tx.listProjectTodos(f.tied.id),
    tx.listOrderedTodos(f.main.id, null), tx.listOrderedTodos(f.main.id, null, { status: 'done', exceptId: f.first.id }),
    tx.listOrderedTodos(f.main.id, f.active.id), tx.listOrderedTodos(f.main.id, f.active.id, { status: 'done' }),
    tx.listOrderedTodos(f.main.id, f.active.id, { status: 'done', exceptId: f.done.id }),
    tx.listOrderedTodos(f.main.id, f.next.id), tx.listOrderedTodos(f.main.id, f.foreignSprint.id),
  ]);
}

async function boardResponses(reader: Pick<Storage, 'read' | 'close'>) {
  const { createBoardReadRouter } = await import('../routes/board-read.routes.js');
  const { errorHandler } = await import('../middleware/errorHandler.js');
  const { passwordHash: _passwordHash, ...identity } = owner;
  const readOnlyFixture: Storage = {
    read: (run) => reader.read(run),
    close: () => reader.close(),
    async write() { throw new Error('The board read test never writes'); },
  };
  const app = express();
  app.use('/api', (req, _res, next) => { req.user = identity; next(); }, createBoardReadRouter(readOnlyFixture));
  app.use(errorHandler);
  const server = app.listen(0, '127.0.0.1');
  try {
    await withDeadline(once(server, 'listening'));
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const base = `http://127.0.0.1:${address.port}/api`;
    const projectPath = `/projects/${f.main.id}`;
    const paths = [
      '/projects', projectPath, projectPath + '/sprints', `/sprints/${f.active.id}/todos`,
      `/sprints/${f.historic.id}`, `/projects/${f.foreign.id}/todos`, `/todos/${f.foreignTodo.id}`,
      `/todos/${f.first.id}`, projectPath + '/todos', projectPath + '/todos?sprintId=backlog',
      projectPath + `/todos?sprintId=${f.active.id}&status=done&priority=medium&type=task`,
      ...['ÉLAN', 'مراجعة', '%_', 'İSTANBUL', 'literal_%', '_'].map((search) =>
        projectPath + '/todos?search=' + encodeURIComponent(search)),
    ];
    const responses = [];
    for (const path of paths) {
      const response = await fetch(base + path);
      responses.push({ status: response.status, body: await response.json() as unknown });
    }
    return responses;
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

async function projectBundle(tx: ReadTx) {
  const owned = await tx.findOwnedProject(owner.id, f.main.id);
  assert.ok(owned);
  const sprint = await tx.findSprintInProject(f.main.id, f.active.id);
  assert.ok(sprint);
  const sprintTodos = await tx.listOrderedTodos(f.main.id, sprint.id);
  const columns = TODO_STATUSES.map((status) => sprintTodos.filter((todo) => todo.status === status).map((todo) => todo.id));
  const historicTodos = await tx.listOrderedTodos(f.main.id, f.historic.id);
  return {
    view: await readProjectWithStats(tx, owned), columns, sprintStats: statsFor(sprintTodos),
    historic: await tx.findSprintInProject(f.main.id, f.historic.id),
    historicLiveStats: statsFor(historicTodos),
    context: await readProjectContext(tx, owned),
    sprintContext: sprint.status === 'planned' ? null : await readSprintContext(tx, owner.id, sprint.id),
  };
}

test('B3.2 read parity on an isolated PostgreSQL schema', async (t) => {
  const config = readPostgresTestConfig();
  if (config.host !== '127.0.0.1' || config.port !== 5432 || config.user !== 'kanbot_b31_runner') {
    throw new Error('B3.2 tests require the approved loopback test role and port.');
  }
  const fixture = await testFile(t);
  process.env.NODE_ENV = 'test';
  process.env.DOTENV_CONFIG_PATH = join(fixture.directory, 'unused.env');
  process.env.DOTENV_CONFIG_OVERRIDE = 'false';
  process.env.DATA_FILE = fixture.file;
  process.env.AI_API_KEY = '';
  await writeFile(fixture.file, JSON.stringify(readFixtureData), { flag: 'wx' });
  const json = await openJsonStorage(fixture.file);
  fixture.stores.add(json);

  const control = createPostgresPool(config);
  try {
    await withPostgresTestSchema(control, config, async (target) => {
      await migrateTestSchema(target, await readInitialMigration());
      await fixtureTransaction(target, insertReadFixture);
      const pool = createPostgresPool(config);
      const reader = createPostgresReader(pool, target.name);
      try {
        await t.test('all ReadTx operations match JSON directly, including ownership, absent rows and ties', async () => {
          assert.equal(pool.totalCount, 0);
          const jsonRecords = await json.read(exerciseReadTx);
          assert.deepEqual(await reader.read(exerciseReadTx), jsonRecords);
          assert.deepEqual(await reader.read(projectBundle), await json.read(projectBundle));
          assert.equal(pool.waitingCount, 0);
          assert.equal(pool.idleCount, 1);
        });

        await t.test('board routes preserve Unicode, literal percent and underscore, filters and HTTP ownership', async () => {
          const postgresResponses = await boardResponses(reader);
          const jsonResponses = await boardResponses(json);
          const expectedStatuses = [200, 200, 200, 200, 200, 404, 404, 200, 200, 200, 200, 200, 200, 200, 200, 200, 200];
          assert.deepEqual(postgresResponses.map((response) => response.status), expectedStatuses, 'PostgreSQL HTTP statuses');
          assert.deepEqual(jsonResponses.map((response) => response.status), expectedStatuses, 'JSON HTTP statuses');
          assert.deepEqual(postgresResponses, jsonResponses);
          for (const response of postgresResponses.slice(11)) {
            const body = JSON.stringify(response.body);
            assert.ok(body.includes(f.first.id));
            assert.ok(!body.includes(f.foreignTodo.id));
          }
        });

        await t.test('detached rows and nested values cannot change later results', async () => {
          const values = await reader.read(async (tx) => ({
            records: await tx.listOwnedProjects(owner.id),
            todo: await tx.findTodoInProject(f.main.id, f.first.id),
            sprint: await tx.findSprintInProject(f.main.id, f.historic.id),
          }));
          assert.ok(values.todo && values.sprint?.summary && values.sprint.completedStats);
          Object.assign(values.todo.labels, { 0: 'Changed label' });
          Object.assign(values.records[0]!, { name: 'Changed project' });
          Object.assign(values.records, { length: 0 });
          Object.assign(values.sprint.summary, { content: 'Changed summary' });
          Object.assign(values.sprint.completedStats.byStatus, { done: 99 });
          assert.deepEqual(await reader.read(exerciseReadTx), await json.read(exerciseReadTx));
        });

        await t.test('committed changes on another connection do not change the pinned project, board or AI snapshot', async () => {
          const before = await json.read(projectBundle);
          const started = gate();
          const committed = gate();
          const read = reader.read(async (tx) => {
            assert.deepEqual(await tx.findOwnedProject(owner.id, f.main.id), f.main);
            started.release();
            await committed.ready;
            return projectBundle(tx);
          });
          void read.catch(() => {});
          try {
            await withDeadline(started.ready);
            await fixtureTransaction(target, async (client) => {
              await client.query('UPDATE projects SET name = $1 WHERE id = $2', ['New project', f.main.id]);
              await client.query('UPDATE todos SET sprint_id = NULL WHERE id = $1', [f.doing.id]);
              await client.query('UPDATE todos SET story_points = $1 WHERE id = $2', [8, f.historicTodo.id]);
              await client.query("UPDATE sprints SET status = 'completed' WHERE id = $1", [f.active.id]);
              await client.query("UPDATE sprints SET status = 'active' WHERE id = $1", [f.next.id]);
            });
          } finally {
            committed.release();
            await read.catch(() => {});
          }
          assert.deepEqual(await read, before);
          const fresh = await reader.read(projectBundle);
          assert.equal(fresh.view.name, 'New project');
          assert.equal(fresh.view.stats.backlogCount, before.view.stats.backlogCount + 1);
          assert.equal(fresh.context.active?.sprint.id, f.next.id);
          assert.equal(fresh.sprintContext?.sprint.status, 'completed');
          assert.deepEqual(fresh.columns, [[f.waiting.id], [], [f.reviewing.id], [f.done.id]]);
          assert.equal(fresh.sprintStats.donePoints, 5);
          assert.equal(before.historicLiveStats.donePoints, 2);
          assert.equal(fresh.historicLiveStats.donePoints, 8);
          assert.deepEqual(fresh.historic?.completedStats, before.historic?.completedStats);
          assert.deepEqual(fresh.historic?.summary, before.historic?.summary);
        });

        await t.test('nested calls, stale handles and callback failures do not leak a connection or retry', async () => {
          const tx = await reader.read(async (tx) => {
            await assert.rejects(reader.read(async () => assert.fail('Nested callback')), { code: 'NESTED_TRANSACTION' });
            await assert.rejects(reader.close(), { code: 'NESTED_TRANSACTION' });
            return tx;
          });
          await assert.rejects(tx.findUserById(owner.id), { code: 'TRANSACTION_ENDED' });
          let calls = 0;
          const failure = new Error('synthetic callback failure');
          await assert.rejects(reader.read(async (active) => {
            calls++;
            void active.findUserById(owner.id); // an admitted read still drains on callback failure
            throw failure;
          }), (error) => error === failure);
          assert.equal(calls, 1);
          assert.equal(pool.totalCount, 0);
          assert.deepEqual(await reader.read((tx) => tx.findUserById(owner.id)), owner);
        });

        await t.test('a SQL failure aborts even when the callback catches it', async () => {
          const invalidPool = createPostgresPool(config);
          const invalid = createPostgresReader(invalidPool, target.name);
          function failRead(client: PoolClient) {
            const query = client.query;
            t.mock.method(client, 'query', (...args: unknown[]) => {
              const sql = args[0];
              return Reflect.apply(query, client, typeof sql === 'string' && sql.startsWith('SELECT id, name, email')
                ? ['SELECT 1 / 0'] : args);
            });
          }
          invalidPool.once('acquire', failRead);
          try {
            await assert.rejects(invalid.read(async (tx) => {
              await assert.rejects(tx.findUserById(owner.id), { code: '22012' });
            }), { code: '22012' });
            assert.equal(invalidPool.totalCount, 0);
            assert.equal(invalidPool.waitingCount, 0);
            assert.deepEqual(await invalid.read((tx) => tx.findUserById(owner.id)), owner);
          } finally { await invalid.close(); }
        });

        for (const command of ['BEGIN', 'COMMIT']) {
          await t.test(`a server error at ${command} discards the lease and the pool recovers`, async (child) => {
            await failTransactionCommand(child, command, reader, pool);
          });
        }

        await t.test('close drains admitted readers, rejects new work and ends the owned pool once', async () => {
          const held = gate();
          const resume = gate();
          const reading = reader.read(async (tx) => {
            held.release();
            await resume.ready;
            return tx.findUserById(owner.id);
          });
          void reading.catch(() => {});
          try {
            await withDeadline(held.ready);
            const closing = reader.close();
            assert.equal(reader.close(), closing);
            await assert.rejects(reader.read(async () => assert.fail('Closed callback')), { code: 'CLOSED' });
            assert.equal(pool.totalCount, 1);
            resume.release();
            assert.deepEqual(await reading, owner);
            await withDeadline(closing);
            assert.equal(pool.totalCount, 0);
          } finally { resume.release(); await reading.catch(() => {}); }
        });
      } finally { await reader.close(); }
    });
  } finally { await control.end(); }
});

async function failTransactionCommand(
  t: TestContext, command: string, reader: PostgresReader, pool: ReturnType<typeof createPostgresPool>,
) {
  let observed = 0;
  let rollbacks = 0;
  function intercept(client: PoolClient) {
    const query = client.query;
    t.mock.method(client, 'query', (...args: unknown[]) => {
      if (args[0] === command) {
        observed++;
        return Reflect.apply(query, client, ['SELECT 1 / 0']);
      }
      if (args[0] === 'ROLLBACK') rollbacks++;
      return Reflect.apply(query, client, args);
    });
  }
  pool.once('acquire', intercept);
  try {
    await assert.rejects(reader.read((tx) => tx.findUserById(owner.id)), { code: '22012' });
    assert.equal(observed, 1);
    assert.equal(rollbacks, command === 'COMMIT' ? 1 : 0);
    assert.equal(pool.totalCount, 0);
    assert.deepEqual(await reader.read((tx) => tx.findUserById(owner.id)), owner);
  } finally { pool.off('acquire', intercept); }
}
