import assert from 'node:assert/strict';
import { setTimeout as pause } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import type { Pool, PoolClient } from 'pg';
import { initializeJsonStorage } from '../db/json-storage.js';
import { readPostgresTestConfig, type PostgresConfig } from '../db/postgres/config.js';
import { migrateTestSchema, readInitialMigration } from '../db/postgres/migrate.js';
import { createPostgresPool } from '../db/postgres/pool.js';
import { createPostgresStorage } from '../db/postgres/reader.js';
import { withPostgresTestSchema } from '../db/postgres/test-database.js';
import type { ReadTx, Storage, WriteScope, WriteTx } from '../db/storage.js';
import { registerStorageConformance } from './storage-conformance.js';
import { exerciseWriteRoutes, useLocalHttpEnvironment, withWriteRouter } from './postgres-http-write-fixture.js';
import { fixtureId, gate, insertProjectFixture, now, owner, ownerProjectScope, ownerScope, project, projectScope,
  registration, sprint, testFile, todo, withDeadline } from './storage-fixtures.js';

function configForTests() {
  const config = readPostgresTestConfig();
  if (config.host !== '127.0.0.1' || config.port !== 5432 || config.user !== 'kanbot_b31_runner') {
    throw new Error('B3.3 requires the approved localhost test role and port.');
  }
  return config;
}

async function withStores<T>(
  config: PostgresConfig, run: (pool: Pool, schema: string, make: (pool?: Pool) => Storage) => Promise<T>,
): Promise<T> {
  const control = createPostgresPool(config);
  try {
    return await withPostgresTestSchema(control, config, async (target) => {
      await migrateTestSchema(target, await readInitialMigration());
      const stores = new Set<Storage>();
      try {
        return await run(control, target.name, (pool = createPostgresPool(config)) => {
          const storage = createPostgresStorage(pool, target.name);
          stores.add(storage);
          return storage;
        });
      } finally {
        await Promise.all([...stores].map((store) => store.close()));
      }
    });
  } finally {
    await control.end();
  }
}

registerStorageConformance(async (t) => {
  const done = gate();
  return new Promise<Storage>((resolve, reject) => {
    const execution = withStores(configForTests(), async (_control, _schema, make) => {
      resolve(make());
      await done.ready;
    });
    void execution.catch(reject);
    t.after(async () => { done.release(); await execution; });
  });
});

const other = { ...owner, id: fixtureId('foreign owner'), email: 'foreign@example.test' };
const foreign = { ...project, id: fixtureId('foreign project'), userId: other.id };
const primarySprint = sprint('Primary sprint');
const otherSprint = sprint('Foreign sprint', { projectId: foreign.id });
const primaryTodo = todo('Primary todo', { sprintId: primarySprint.id });
const otherTodo = todo('Foreign todo', { projectId: foreign.id, sprintId: otherSprint.id });
const invalidText = 'bad\u0000text';
const foreignScope = { kind: 'project', ownerId: other.id, projectId: foreign.id } satisfies WriteScope;

async function initialize(store: Storage) {
  await insertProjectFixture(store);
  await store.write({ kind: 'registration', email: other.email }, (tx) => tx.insertUser(other));
  await store.write({ kind: 'owner', ownerId: other.id }, (tx) => tx.insertProject(foreign));
  await store.write(projectScope, async (tx) => { await tx.insertSprint(primarySprint); await tx.insertTodo(primaryTodo); });
  await store.write(foreignScope, async (tx) => { await tx.insertSprint(otherSprint); await tx.insertTodo(otherTodo); });
}

async function state(tx: ReadTx) {
  return Promise.all([tx.findUserById(owner.id), tx.findUserById(other.id),
    tx.listOwnedProjects(owner.id), tx.listOwnedProjects(other.id),
    tx.listProjectSprints(project.id), tx.listProjectSprints(foreign.id),
    tx.listProjectTodos(project.id), tx.listProjectTodos(foreign.id)]);
}

type Operation = (tx: WriteTx) => Promise<unknown>;
const denied: [string, WriteScope, Operation, string?][] = [
  ['registration mismatch', {...registration, email: other.email}, (tx) => tx.insertUser(owner)],
  ['insertUser', projectScope, (tx) => tx.insertUser(owner)],
  ['insertProject', ownerScope, (tx) => tx.insertProject(foreign)],
  ['updateProject', projectScope, (tx) => tx.updateProject(foreign.id, { nextTodoNumber: 777 })],
  ['updateProject key', projectScope, (tx) => tx.updateProject(project.id, { key: 'FORBID' })],
  ['deleteProject', projectScope, (tx) => tx.deleteProject(project.id)],
  ['insertSprint', projectScope, (tx) => tx.insertSprint(otherSprint)],
  ['updateSprint', projectScope, (tx) => tx.updateSprint(otherSprint.id, { status: 'active' })],
  ['updateSprint summary', projectScope, (tx) => tx.updateSprint(otherSprint.id, { summary: { content: 'Forbidden', source: 'mock', generatedAt: now } })],
  ['updateSprint stats', projectScope, (tx) => tx.updateSprint(otherSprint.id, { completedStats: { totalTodos: 1, doneTodos: 0, totalPoints: 0, donePoints: 0, byStatus: { todo: 1, in_progress: 0, in_review: 0, done: 0 }, carriedOver: 1 } })],
  ['deleteSprint', projectScope, (tx) => tx.deleteSprint(otherSprint.id)],
  ['insertTodo', projectScope, (tx) => tx.insertTodo(otherTodo)],
  ['updateTodo', projectScope, (tx) => tx.updateTodo(otherTodo.id, { title: 'Forbidden' })],
  ['deleteTodo', projectScope, (tx) => tx.deleteTodo(otherTodo.id)],
  ['setTodoOrders', projectScope, (tx) => tx.setTodoOrders([{ id: primaryTodo.id, order: 2 }, { id: otherTodo.id, order: 3 }])],
  ['cross-project assignment', projectScope, (tx) => tx.updateTodo(primaryTodo.id, { sprintId: otherSprint.id }), 'INVALID_RELATION'],
];

test('every write operation enforces scope and rejected writes preserve both projects', async (t) => {
  await withStores(configForTests(), async (_control, _schema, make) => {
    const pg = make();
    const file = await testFile(t);
    const json = await initializeJsonStorage(file.file);
    file.stores.add(json);
    for (const store of [pg, json]) await initialize(store);
    const before = await json.read(state);
    assert.deepEqual(await pg.read(state), before);
    for (const [name, scope, operation, code = 'WRITE_SCOPE'] of denied) {
      await t.test(name, async () => {
        for (const store of [pg, json]) {
          await assert.rejects(store.write(scope, operation), { code });
          assert.deepEqual(await store.read(state), before);
        }
      });
    }
    for (const store of [pg, json]) {
      await assert.rejects(store.write(projectScope, async (tx) => {
        await tx.updateProject(project.id, { nextTodoNumber: 99 });
        await assert.rejects(tx.updateTodo(otherTodo.id, { title: 'out of scope' }), { code: 'WRITE_SCOPE' });
        void tx.setTodoOrders([{ id: primaryTodo.id, order: 57 }]);
      }), { code: 'WRITE_SCOPE' });
      assert.deepEqual(await store.read(state), before);
      await assert.rejects(store.write(projectScope, async (tx) => {
        await tx.updateProject(project.id, { nextSprintNumber: 88 });
        void tx.deleteTodo(otherTodo.id);
      }), { code: 'WRITE_SCOPE' });
      assert.deepEqual(await store.read(state), before);
      await store.write(projectScope, (tx) => tx.updateProject(project.id, { description: 'Valid after rollback' }));
    }
    assert.deepEqual(await pg.read(state), await json.read(state));
  });
});

test('JSON and PostgreSQL reject incompatible text and preserve Unicode and literal escapes', async (t) => {
  await withStores(configForTests(), async (_control, _schema, make) => {
    const file = await testFile(t);
    const json = await initializeJsonStorage(file.file);
    file.stores.add(json);
    const pg = make();
    for (const store of [pg, json]) {
      await initialize(store);
      const before = await store.read(state);
      await assert.rejects(store.write(registration, (tx) => tx.insertUser({ ...owner, name: invalidText })), { code: 'INVALID_TEXT' });
      const operations: Operation[] = [
        (tx) => tx.updateProject(project.id, { description: invalidText }),
        (tx) => tx.updateSprint(primarySprint.id, { name: invalidText }),
        (tx) => tx.updateTodo(primaryTodo.id, { labels: [invalidText] }),
        (tx) => tx.updateTodo(primaryTodo.id, { title: 'lone\ud800' }),
        (tx) => tx.updateSprint(primarySprint.id, { summary: { content: invalidText, source: 'mock', generatedAt: now } }),
        (tx) => {
          const summary = { content: 'Valid', source: 'mock' as const, generatedAt: now, [invalidText]: { nested: true } };
          return tx.updateSprint(primarySprint.id, { summary });
        },
      ];
      for (const operation of operations) {
        await assert.rejects(store.write(projectScope, async (tx) => {
          await tx.updateProject(project.id, { nextTodoNumber: 99 });
          await assert.rejects(operation(tx), { code: 'INVALID_TEXT' });
        }), { code: 'INVALID_TEXT' });
        assert.deepEqual(await store.read(state), before);
      }
      await assert.rejects(store.read((tx) => tx.findOwnedProject(owner.id, invalidText)), { code: 'INVALID_TEXT' });
      await assert.rejects(store.read((tx) => tx.listProjectTodos(project.id, invalidText)), { code: 'INVALID_TEXT' });
      const text = 'العربية 😀\n\t quoted " % _ \\u0000';
      await store.write(projectScope, (tx) => tx.updateProject(project.id, { description: text }));
      assert.equal((await store.read((tx) => tx.findOwnedProject(owner.id, project.id)))?.description, text);
    }
    assert.deepEqual(await pg.read(state), await json.read(state));
  });
});

async function waitForBlockedLock(control: Pool) {
  const deadline = performance.now() + 2800;
  while (performance.now() < deadline) {
    const result = await control.query<{ blocked: boolean }>(`
      SELECT EXISTS (SELECT 1 FROM pg_locks
      WHERE locktype = 'advisory' AND classid IN (19031,19032,19033)
        AND NOT granted AND cardinality(pg_blocking_pids(pid)) > 0) AS blocked`);
    if (result.rows[0]?.blocked) return;
    await pause(15);
  }
  assert.fail('Expected an actual PostgreSQL advisory-lock wait');
}

function race(
  control: Pool, a: Storage, b: Storage, firstScope: WriteScope, secondScope: WriteScope,
  before: Operation, after: Operation, whileBlocked?: () => Promise<void>,
) {
  const ready = gate();
  const release = gate();
  const first = a.write(firstScope, async (tx) => {
    await before(tx);
    ready.release();
    await release.ready;
  });
  void first.catch(() => {});
  return (async () => {
    let second: Promise<unknown> | undefined;
    try {
      await withDeadline(ready.ready);
      second = b.write(secondScope, after);
      void second.catch(() => {});
      await waitForBlockedLock(control);
      await whileBlocked?.();
    } finally {
      release.release();
      await Promise.allSettled(second ? [first, second] : [first]);
    }
    await first;
    return { second };
  })();
}

test('independent pools wait on database locks and use fresh state across instances', async () => {
  const config = configForTests();
  await withStores(config, async (control, _schema, make) => {
    const poolA = createPostgresPool(config);
    const poolB = createPostgresPool(config);
    assert.notEqual(poolA, poolB);
    const a = make(poolA);
    const b = make(poolB);
    const reg = await race(control, a, b, registration, registration,
      (tx) => tx.insertUser(owner), (tx) => tx.insertUser({ ...owner, id: fixtureId('duplicate') }));
    assert.ok(reg.second);
    await assert.rejects(reg.second, { code: 'DUPLICATE_EMAIL' });
    assert.deepEqual(await b.read((tx) => tx.findUserByEmail(owner.email)), owner);
    const projects = await race(control, a, b, ownerScope, ownerScope,
      (tx) => tx.insertProject(project), (tx) => tx.insertProject({ ...project, id: fixtureId('same key') }));
    assert.ok(projects.second);
    await assert.rejects(projects.second, { code: 'DUPLICATE_PROJECT_KEY' });
    await b.write({ kind: 'registration', email: other.email }, (tx) => tx.insertUser(other));
    await b.write({ kind: 'owner', ownerId: other.id }, (tx) => tx.insertProject(foreign));
    const rename = await race(control, a, b, ownerProjectScope, ownerScope,
      (tx) => tx.updateProject(project.id, { key: 'NEW' }),
      (tx) => tx.insertProject({ ...project, id: fixtureId('reuse old key') }));
    await rename.second;
    assert.equal((await b.read((tx) => tx.findOwnedProject(owner.id, project.id)))?.key, 'NEW');
    const add = (names: string[]): Operation => async (tx) => {
      const row = await tx.findOwnedProject(owner.id, project.id);
      assert.ok(row);
      for (const [i, name] of names.entries()) await tx.insertTodo(todo(name, { key: `${row.key}-${row.nextTodoNumber + i}` }));
      await tx.updateProject(project.id, { nextTodoNumber: row.nextTodoNumber + names.length });
    };
    const bulk = await race(control, a, b, projectScope, projectScope, add(['One', 'Two']), add(['Three', 'Four']), async () => {
      assert.deepEqual(await b.read((tx) => tx.listProjectTodos(project.id)), []);
      await withDeadline(b.write(foreignScope, (tx) => tx.insertTodo({ ...otherTodo, sprintId: null })));
    });
    await bulk.second;
    assert.deepEqual((await b.read((tx) => tx.listProjectTodos(project.id))).map((row) => row.key),
      ['NEW-23', 'NEW-24', 'NEW-25', 'NEW-26']);
    const start = await race(control, a, b, projectScope, projectScope,
      (tx) => tx.insertSprint(sprint('First active', { status: 'active' })),
      (tx) => tx.insertSprint(sprint('Other active', { status: 'active' })));
    assert.ok(start.second);
    await assert.rejects(start.second, { code: 'ACTIVE_SPRINT_EXISTS' });
    assert.equal((await b.read((tx) => tx.findActiveSprint(project.id)))?.name, 'First active');
    let closing: Promise<void> | undefined;
    const removed = await race(control, a, b, ownerProjectScope, projectScope,
      (tx) => tx.deleteProject(project.id), async (tx) => {
        assert.equal(await tx.findOwnedProject(owner.id, project.id), undefined);
        assert.equal(await tx.updateTodo(todo('One').id, { title: 'Deleted' }), false);
      }, async () => {
        closing = b.close();
        await assert.rejects(b.read(async () => null), { code: 'CLOSED' });
      });
    await removed.second;
    await closing;
    assert.equal(poolB.totalCount, 0);
    assert.equal((await a.read((tx) => tx.listProjectTodos(foreign.id))).length, 1);
    await a.write(foreignScope, (tx) => tx.updateProject(foreign.id, { description: 'A still writes' }));
  });
});

test('two instances refresh sprint counters, carry-over, task moves and summary after a database wait', async () => {
  const config = configForTests();
  await withStores(config, async (control, _schema, make) => {
    const a = make();
    const b = make();
    await initialize(a);
    const planned = sprint('Second sprint');
    const remaining = todo('Unfinished', { sprintId: primarySprint.id });
    await a.write(projectScope, async (tx) => {
      await tx.insertSprint(planned);
      await tx.updateSprint(primarySprint.id, { status: 'active' });
      await tx.insertTodo(remaining);
    });
    const allocate = (name: string): Operation => async (tx) => {
      const p = await tx.findOwnedProject(owner.id, project.id);
      assert.ok(p);
      await tx.insertSprint(sprint(name, { name: `Sprint ${p.nextSprintNumber}` }));
      await tx.updateProject(project.id, { nextSprintNumber: p.nextSprintNumber + 1 });
    };
    await (await race(control, a, b, projectScope, projectScope, allocate('a'), allocate('b'))).second;
    const { moveTodo, renumberList } = await import('../services/board-write.service.js');
    const { statsFor } = await import('../services/board-views.js');
    const completed = await race(control, a, b, projectScope, projectScope, async (tx) => {
      const entries = await tx.listOrderedTodos(project.id, primarySprint.id);
      const completedStats = { ...statsFor(entries), carriedOver: entries.length };
      for (const entry of entries) await moveTodo(tx, entry, { sprintId: planned.id, status: entry.status, position: Number.MAX_SAFE_INTEGER });
      await tx.updateSprint(primarySprint.id, { status: 'completed', completedAt: now, completedStats });
    }, async (tx) => {
      const entry = await tx.findTodoInProject(project.id, remaining.id);
      assert.equal(entry?.sprintId, planned.id);
      await tx.updateTodo(remaining.id, { title: 'Edited after carry-over' });
    });
    await completed.second;
    await (await race(control, a, b, projectScope, projectScope, async (tx) => {
      const entry = await tx.findTodoInProject(project.id, primaryTodo.id);
      assert.ok(entry);
      await moveTodo(tx, entry, { sprintId: null, status: entry.status, position: 0 });
    }, async (tx) => {
      const entry = await tx.findTodoInProject(project.id, remaining.id);
      assert.ok(entry);
      await moveTodo(tx, entry, { sprintId: null, status: entry.status, position: 0 });
    })).second;
    await (await race(control, a, b, projectScope, projectScope, async (tx) => {
      const entry = await tx.findTodoInProject(project.id, primaryTodo.id);
      assert.ok(entry);
      await tx.deleteTodo(entry.id);
      await renumberList(tx, entry);
    }, async (tx) => {
      assert.equal(await tx.updateTodo(primaryTodo.id, { title: 'Missing task' }), false);
    })).second;
    const deleted = await race(control, a, b, projectScope, projectScope,
      (tx) => tx.deleteSprint(planned.id), async (tx) => {
        assert.equal(await tx.findSprintInProject(project.id, planned.id), undefined);
        await assert.rejects(tx.updateTodo(remaining.id, { sprintId: planned.id }), { code: 'INVALID_RELATION' });
      });
    assert.ok(deleted.second);
    await assert.rejects(deleted.second, { code: 'INVALID_RELATION' });
    const summary = { content: 'New summary', source: 'mock' as const, generatedAt: now };
    await (await race(control, a, b, projectScope, projectScope,
      (tx) => tx.updateSprint(primarySprint.id, { goal: 'Updated goal' }), async (tx) => {
        const saved = await tx.findSprintInProject(project.id, primarySprint.id);
        assert.equal(saved?.goal, 'Updated goal');
        await tx.updateSprint(primarySprint.id, { summary });
      })).second;
    await b.read(async (tx) => {
      const saved = await tx.findSprintInProject(project.id, primarySprint.id);
      assert.equal(saved?.completedStats?.carriedOver, 2);
      assert.equal(saved?.goal, 'Updated goal');
      assert.deepEqual(saved?.summary, summary);
      assert.deepEqual((await tx.listOrderedTodos(project.id, null)).map(({ title, order }) => ({ title, order })),
        [{ title: 'Edited after carry-over', order: 0 }]);
      assert.equal((await tx.findOwnedProject(owner.id, project.id))?.nextSprintNumber, 14);
    });
  });
});

function intercept(t: TestContext, pool: Pool, hook: (query: PoolClient['query'], client: PoolClient, args: unknown[]) => unknown) {
  pool.once('acquire', (client: PoolClient) => {
    const query = client.query;
    t.mock.method(client, 'query', (...args: unknown[]) => hook(query, client, args));
  });
}

test('server failures at begin, lock, write and commit roll back and return a usable pool', async (t) => {
  const config = configForTests();
  await withStores(config, async (_control, _schema, make) => {
    const pool = createPostgresPool(config);
    const store = make(pool);
    await initialize(store);
    const before = await store.read(state);
    const failures = [
      ['begin', (sql: string) => sql === 'BEGIN'],
      ['lock', (sql: string) => sql.includes('pg_advisory_xact_lock')],
      ['counter', (sql: string) => sql.includes('SET next_todo_number')],
      ['completion', (sql: string) => sql.includes('SET status =')],
      ['reorder', (sql: string) => sql.includes('SET todo_order')],
      ['delete project', (sql: string) => sql.startsWith('DELETE FROM') && sql.includes('.projects')],
      ['commit', (sql: string) => sql === 'COMMIT'],
    ] as const;
    for (const [name, match] of failures) {
      await t.test(name, async (child) => {
        let injected = false;
        intercept(child, pool, (query, client, args) => {
          if (!injected && typeof args[0] === 'string' && match(args[0])) {
            injected = true;
            return Reflect.apply(query, client, ['SELECT 1 / 0']);
          }
          return Reflect.apply(query, client, args);
        });
        await assert.rejects(store.write(ownerProjectScope, async (tx) => {
          await tx.insertTodo(todo('partial failure'));
          await tx.updateProject(project.id, { nextTodoNumber: 98 });
          await tx.updateSprint(primarySprint.id, { status: 'completed' });
          await tx.setTodoOrders([{ id: primaryTodo.id, order: 42 }]);
          await tx.deleteProject(project.id);
        }), /PostgreSQL rejected/);
        assert.equal(injected, true);
        assert.equal(pool.totalCount, 0);
        assert.deepEqual(await store.read(state), before);
      });
    }
    await t.test('failure executing ROLLBACK preserves callback error', async (child) => {
      const original = new Error('Original callback error');
      intercept(child, pool, (query, client, args) => Reflect.apply(query, client, args[0] === 'ROLLBACK' ? ['SELECT 1 / 0'] : args));
      await assert.rejects(store.write(projectScope, async (tx) => {
        await tx.insertTodo(todo('partial cleanup'));
        throw original;
      }), (error) => error === original);
      assert.equal(pool.totalCount, 0);
      assert.deepEqual(await store.read(state), before);
    });
  });
});

test('confirmed and unknown commit outcomes control success and fence only the affected adapter', async (t) => {
  const config = configForTests();
  await withStores(config, async (_control, _schema, make) => {
    const observer = make();
    await initialize(observer);
    const knownPool = createPostgresPool(config);
    const known = make(knownPool);
    intercept(t, knownPool, (query, client, args) => Reflect.apply(query, client, args[0] === 'COMMIT' ? ['ROLLBACK'] : args));
    await assert.rejects(known.write(projectScope, (tx) => tx.updateProject(project.id, { description: 'discarded' })), /rolled.*back/);
    assert.equal((await observer.read((tx) => tx.findOwnedProject(owner.id, project.id)))?.description, '');
    await known.write(projectScope, (tx) => tx.updateProject(project.id, { description: 'known recovered' }));

    for (const committed of [false, true]) {
      const pool = createPostgresPool(config);
      const storage = make(pool);
      const description = `unknown ${committed}`;
      let callbackCalls = 0;
      intercept(t, pool, (query, client, args) => {
        if (args[0] !== 'COMMIT') return Reflect.apply(query, client, args);
        return Promise.resolve(Reflect.apply(query, client, [committed ? 'COMMIT' : 'ROLLBACK'])).then(() => {
          throw new Error('Injected loss of commit response');
        });
      });
      await assert.rejects(storage.write(projectScope, (tx) => {
        callbackCalls++;
        return tx.updateProject(project.id, { description });
      }), { code: 'COMMIT_UNKNOWN' });
      assert.equal(callbackCalls, 1);
      assert.equal(pool.totalCount, 0);
      await assert.rejects(storage.write(projectScope, async () => assert.fail('fenced callback')), { code: 'COMMIT_UNKNOWN' });
      const visible = await storage.read((tx) => tx.findOwnedProject(owner.id, project.id));
      assert.equal(visible?.description, committed ? description : 'known recovered');
      await observer.write(projectScope, (tx) => tx.updateProject(project.id, { name: 'Other instance can write' }));
    }
  });
});

test('an admitted write waiting on a lock rechecks an unknown commit fence', async (t) => {
  const config = configForTests();
  await withStores(config, async (control, _schema, make) => {
    const pool = createPostgresPool(config);
    const storage = make(pool);
    const observer = make();
    await initialize(storage);
    const reached = gate();
    const fail = gate();
    intercept(t, pool, (query, client, args) => {
      if (args[0] !== 'COMMIT') return Reflect.apply(query, client, args);
      reached.release();
      return fail.ready.then(() => { throw new Error('Injected loss before commit response'); });
    });
    const first = storage.write(projectScope, (tx) => tx.updateProject(project.id, { description: 'Ambiguous' }));
    void first.catch(() => {});
    let waiting: Promise<unknown> | undefined;
    try {
      await withDeadline(reached.ready);
      waiting = storage.write(projectScope, async () => assert.fail('Write must observe the fence after acquiring the lock'));
      void waiting.catch(() => {});
      await waitForBlockedLock(control);
    } finally {
      fail.release();
      await Promise.allSettled(waiting ? [first, waiting] : [first]);
    }
    await assert.rejects(first, { code: 'COMMIT_UNKNOWN' });
    assert.ok(waiting);
    await assert.rejects(waiting, { code: 'COMMIT_UNKNOWN' });
    assert.equal((await observer.read((tx) => tx.findOwnedProject(owner.id, project.id)))?.description, '');
  });
});

test('the write fence is checked again after verification and before sending DML', async (t) => {
  const config = configForTests();
  await withStores(config, async (_control, _schema, make) => {
    const observer = make();
    await initialize(observer);
    const emptySprint = sprint('Empty sprint for fence test');
    await observer.write(projectScope, (tx) => tx.insertSprint(emptySprint));
    const candidate = { ...owner, id: fixtureId('fenced user'), email: 'fenced-user@example.test' };
    const baseline = () => observer.read(async (tx) => ({
      records: await state(tx), candidate: await tx.findUserByEmail(candidate.email),
    }));
    const before = await baseline();
    const order: Operation = (tx) => tx.setTodoOrders([{ id: primaryTodo.id, order: 12 }]);
    const cases: { name: string; scope: WriteScope; check: RegExp; operation: Operation; earlierDml?: string }[] = [
      { name: 'insertUser', scope: { kind: 'registration', email: candidate.email }, check: /^SELECT 1 FROM .*\.users WHERE email/,
        operation: (tx) => tx.insertUser(candidate) },
      { name: 'insertProject', scope: ownerScope, check: /^SELECT 1 FROM .*\.projects WHERE user_id/,
        operation: (tx) => tx.insertProject({ ...project, id: fixtureId('fenced project'), key: 'FENCE' }) },
      { name: 'updateProject', scope: projectScope, check: /^SELECT user_id FROM .*\.projects/,
        operation: (tx) => tx.updateProject(project.id, { description: 'fenced' }) },
      { name: 'deleteProject', scope: ownerProjectScope, check: /^SELECT user_id FROM .*\.projects/,
        operation: (tx) => tx.deleteProject(project.id) },
      { name: 'insertSprint', scope: projectScope, check: /^SELECT 1 FROM .*\.sprints WHERE .*status = 'active'/,
        operation: (tx) => tx.insertSprint(sprint('Fenced active sprint', { status: 'active' })) },
      { name: 'updateSprint', scope: projectScope, check: /^SELECT project_id FROM .*\.sprints/,
        operation: (tx) => tx.updateSprint(primarySprint.id, { goal: 'fenced' }) },
      { name: 'deleteSprint', scope: projectScope, check: /^SELECT 1 FROM .*\.todos WHERE .*sprint_id/,
        operation: (tx) => tx.deleteSprint(emptySprint.id) },
      { name: 'insertTodo', scope: projectScope, check: /^SELECT 1 FROM .*\.sprints WHERE project_id/,
        operation: (tx) => tx.insertTodo(todo('Fenced todo', { sprintId: primarySprint.id })) },
      { name: 'updateTodo', scope: projectScope, check: /^SELECT 1 FROM .*\.sprints WHERE project_id/,
        operation: (tx) => tx.updateTodo(primaryTodo.id, { sprintId: emptySprint.id }) },
      { name: 'deleteTodo', scope: projectScope, check: /^SELECT project_id FROM .*\.todos/,
        operation: (tx) => tx.deleteTodo(primaryTodo.id) },
      { name: 'setTodoOrders', scope: projectScope, check: /^SELECT project_id FROM .*\.todos WHERE id = ANY/,
        operation: order },
      { name: 'a later mutation is blocked and earlier DML rolls back', scope: projectScope,
        check: /^SELECT project_id FROM .*\.todos WHERE id = ANY/, earlierDml: 'INSERT',
        operation: async (tx) => { await tx.insertTodo(todo('Already sent')); await order(tx); } },
    ];

    for (const { name, scope, check, operation, earlierDml } of cases) {
      await t.test(name, async (child) => {
        const pool = createPostgresPool(config);
        const storage = make(pool);
        try {
          const checked = gate();
          const resume = gate();
          const commands: string[] = [];
          let callbacks = 0;
          intercept(child, pool, (query, client, args) => {
            const sql = args[0];
            if (typeof sql !== 'string') return Reflect.apply(query, client, args);
            commands.push(sql);
            const result = Reflect.apply(query, client, args);
            if (!check.test(sql)) return result;
            return Promise.resolve(result).then(async (rows) => {
              checked.release();
              await resume.ready;
              return rows;
            });
          });
          const pending = storage.write(scope, (tx) => { callbacks++; return operation(tx); });
          void pending.catch(() => {});
          try {
            await withDeadline(checked.ready);
            // The first lease is still held by the target transaction. The other project
            // commits on a different lease and the driver reports an ambiguous outcome.
            intercept(child, pool, (query, client, args) => {
              const result = Reflect.apply(query, client, args);
              if (args[0] !== 'COMMIT') return result;
              return Promise.resolve(result).then(() => { throw new Error('Injected loss of commit acknowledgement'); });
            });
            await assert.rejects(storage.write(foreignScope, async () => null), { code: 'COMMIT_UNKNOWN' });
          } finally {
            resume.release();
            await pending.catch(() => {});
          }
          await assert.rejects(pending, { code: 'COMMIT_UNKNOWN' });
          const sentDml = commands.flatMap((sql) => /^\s*(INSERT|UPDATE|DELETE)\b/i.exec(sql)?.[1] ?? []);
          assert.deepEqual(sentDml, earlierDml ? [earlierDml] : []);
          assert.deepEqual(commands.filter((sql) => sql === 'COMMIT' || sql === 'ROLLBACK'), ['ROLLBACK']);
          assert.equal(callbacks, 1);
          assert.equal(pool.totalCount, 0);
          assert.equal(pool.waitingCount, 0);
          assert.deepEqual(await baseline(), before);
        } finally {
          await storage.close();
        }
      });
    }
  });
});

test('safe integer boundaries and database constraint errors preserve stored state', async (t) => {
  const config = configForTests();
  await withStores(config, async (_control, schema, make) => {
    const pool = createPostgresPool(config);
    const store = make(pool);
    await initialize(store);
    const max = Number.MAX_SAFE_INTEGER;
    await store.write(projectScope, async (tx) => {
      await tx.updateProject(project.id, { nextTodoNumber: max, nextSprintNumber: max });
      await tx.setTodoOrders([{ id: primaryTodo.id, order: max }]);
    });
    const before = await store.read(state);
    await store.read(async (tx) => {
      assert.equal((await tx.findOwnedProject(owner.id, project.id))?.nextTodoNumber, max);
      assert.equal((await tx.findTodoInProject(project.id, primaryTodo.id))?.order, max);
    });
    await assert.rejects(store.write(projectScope, async (tx) => {
      await tx.insertTodo(todo('Will roll back'));
      await tx.updateProject(project.id, { nextTodoNumber: max + 1 });
    }), /PostgreSQL rejected/);
    await assert.rejects(store.write(projectScope, (tx) => tx.insertTodo(primaryTodo)), { code: 'DUPLICATE_ID' });
    intercept(t, pool, (query, client, args) => {
      if (args[0] !== 'COMMIT') return Reflect.apply(query, client, args);
      return Promise.resolve(Reflect.apply(query, client, [
        `UPDATE "${schema}".todos SET sprint_id = $1 WHERE id = $2`, [otherSprint.id, primaryTodo.id],
      ])).then(() => Reflect.apply(query, client, args));
    });
    await assert.rejects(store.write(projectScope, (tx) => tx.updateProject(project.id, { name: 'Will roll back with FK' })),
      { code: 'INVALID_RELATION' });
    assert.deepEqual(await store.read(state), before);
  });
});

test('isolated HTTP writes, validation, ownership and final state match JSON', async (t) => {
  const file = await testFile(t);
  useLocalHttpEnvironment(file.directory);
  t.mock.timers.enable({ apis: ['Date'], now: new Date(now) });
  const json = await initializeJsonStorage(file.file);
  file.stores.add(json);
  await withStores(configForTests(), async (_control, _schema, make) => {
    const pg = make();
    await initialize(json);
    await initialize(pg);
    assert.deepEqual(await exerciseWriteRoutes(pg, foreign.id), await exerciseWriteRoutes(json, foreign.id));
  });
});

test('HTTP success waits for commit and storage failures keep the internal error contract', async (t) => {
  const file = await testFile(t);
  useLocalHttpEnvironment(file.directory);
  const config = configForTests();
  await withStores(config, async (_control, _schema, make) => {
    const pool = createPostgresPool(config);
    const store = make(pool);
    const observer = make();
    await initialize(store);
    const { signToken } = await import('../lib/jwt.js');
    await withWriteRouter(store, async (base) => {
      const call = () => fetch(`${base}/projects/${project.id}`, {
        method: 'PATCH', headers: { 'content-type': 'application/json', authorization: `Bearer ${signToken(owner.id)}` },
        body: JSON.stringify({ name: 'Edited' }), signal: AbortSignal.timeout(5000),
      });
      const waiting = gate();
      const resume = gate();
      // Authentication also reads through this pool, so install the mock on every lease until COMMIT is intercepted.
      const onAcquire = (client: PoolClient) => {
        if (leaseMocks.has(client)) return;
        leaseMocks.add(client);
        const query = client.query;
        t.mock.method(client, 'query', (...args: unknown[]) => {
          if (args[0] !== 'COMMIT' || !writing.has(client)) {
            if (args[0] === 'SET TRANSACTION ISOLATION LEVEL READ COMMITTED, READ WRITE') writing.add(client);
            return Reflect.apply(query, client, args);
          }
          writing.delete(client);
          waiting.release();
          return resume.ready.then(() => Reflect.apply(query, client, args));
        });
      };
      const leaseMocks = new WeakSet<PoolClient>();
      const writing = new WeakSet<PoolClient>();
      pool.on('acquire', onAcquire);
      let replied = false;
      const response = call().then((value) => { replied = true; return value; });
      void response.catch(() => {});
      try {
        await withDeadline(waiting.ready);
        assert.equal(replied, false);
        assert.equal((await observer.read((tx) => tx.findOwnedProject(owner.id, project.id)))?.name, project.name);
      } finally { pool.off('acquire', onAcquire); resume.release(); }
      const successful = await response;
      assert.equal(successful.status, 200);
      await successful.json();
      for (const unknown of [false, true]) {
        intercept(t, pool, (query, client, args) => {
          if (typeof args[0] === 'string' && args[0].includes('READ COMMITTED')) writing.add(client);
          if (args[0] !== 'COMMIT' || !writing.has(client)) return Reflect.apply(query, client, args);
          writing.delete(client);
          if (!unknown) return Reflect.apply(query, client, ['SELECT 1 / 0']);
          return Promise.resolve(Reflect.apply(query, client, ['COMMIT'])).then(() => { throw new Error('Injected lost response'); });
        });
        const failed = await call();
        assert.equal(failed.status, 500);
        assert.deepEqual(await failed.json(), { error: { code: 'INTERNAL_ERROR', message: 'Something went wrong on our side.' } });
      }
    });
  });
});

test('malformed synthetic AI response is a provider error and preserves stored summary', async (t) => {
  const fixture = await testFile(t);
  useLocalHttpEnvironment(fixture.directory);
  const { env } = await import('../config/env.js');
  const { signToken } = await import('../lib/jwt.js');
  const prior = { aiEnabled: env.aiEnabled, AI_BASE_URL: env.AI_BASE_URL, AI_API_KEY: env.AI_API_KEY, AI_MODEL: env.AI_MODEL };
  const provider = 'http://127.0.0.1:1/synthetic';
  const fetch = globalThis.fetch;
  let providerCalls = 0;
  t.mock.method(globalThis, 'fetch', (input: string | URL | Request, init?: RequestInit) => {
    if (input === provider + '/chat/completions') {
      providerCalls++;
      return Promise.resolve(Response.json({ choices: [{ message: { content: invalidText } }] }));
    }
    const target = new URL(input instanceof Request ? input.url : input);
    assert.equal(target.hostname, '127.0.0.1');
    return fetch(input, init);
  });
  Object.assign(env, { aiEnabled: true, AI_BASE_URL: provider, AI_API_KEY: 'fixture', AI_MODEL: 'fixture' });
  try {
    const json = await initializeJsonStorage(fixture.file);
    fixture.stores.add(json);
    await withStores(configForTests(), async (_control, _schema, make) => {
      for (const store of [json, make()]) {
        await initialize(store);
        const summary = { content: 'Previously saved', source: 'mock' as const, generatedAt: now };
        await store.write(projectScope, async (tx) => {
          await tx.updateTodo(primaryTodo.id, { storyPoints: 3 });
          await tx.updateSprint(primarySprint.id, { status: 'active', summary });
        });
        await withWriteRouter(store, async (base) => {
          const response = await globalThis.fetch(`${base}/sprints/${primarySprint.id}/ai/summary`, {
            method: 'POST', headers: { authorization: `Bearer ${signToken(owner.id)}` },
          });
          assert.equal(response.status, 502);
          assert.deepEqual(await response.json(), { error: { code: 'AI_ERROR', message: 'The AI returned text that cannot be saved.' } });
        });
        assert.deepEqual((await store.read((tx) => tx.findSprintInProject(project.id, primarySprint.id)))?.summary, summary);
      }
      assert.equal(providerCalls, 2);
    });
  } finally { Object.assign(env, prior); }
});
