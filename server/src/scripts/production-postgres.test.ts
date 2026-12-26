import assert from 'node:assert/strict';
import test from 'node:test';
import type { Pool, PoolClient } from 'pg';
import type { ProjectRecord, SprintRecord, TodoRecord } from '../db/records.js';
import { insertProductionDemo } from '../db/postgres/production-demo.js';
import { assertProductionIdentity, operateProduction, production, readProductionManifest, readProductionTarget } from '../db/postgres/production.js';
import { migrationCatalogDigest } from '../db/postgres/upgrade009.js';
import { runPostgresWrite } from '../db/postgres/write-transaction.js';
import { StorageError } from '../db/storage.js';

const host = 'ep-production.example.aws.neon.tech';
const env = {
  NEON_PROD_HOST: host,
  NEON_PROD_EXCLUDED_STAGING_HOST: 'ep-staging.example.aws.neon.tech',
  NEON_PROD_SCHEMA: production.schema,
  NEON_PROD_MIGRATOR_URL: `postgresql://kanbot_prod_migrator:fixture@${host}/kanbot?sslmode=verify-full&channel_binding=require`,
};
const target = readProductionTarget('migrator', env);
const ownerId = 'c0ffee00-abcd-4123-a123-123456789012';

test('requires a pinned direct endpoint, excluded staging host, schema, role, database and strict TLS options', async () => {
  for (const settings of [
    { NEON_PROD_EXCLUDED_STAGING_HOST: host },
    { NEON_PROD_HOST: '127.0.0.1' },
    { NEON_PROD_SCHEMA: 'kanbot_m009_wrong' },
    { NEON_PROD_MIGRATOR_URL: env.NEON_PROD_MIGRATOR_URL.replace(host, env.NEON_PROD_EXCLUDED_STAGING_HOST) },
    { NEON_PROD_MIGRATOR_URL: env.NEON_PROD_MIGRATOR_URL.replace('kanbot_prod_migrator', 'kanbot_owner') },
    { NEON_PROD_MIGRATOR_URL: env.NEON_PROD_MIGRATOR_URL.replace('/kanbot?', '/kanbot_m009?') },
    { NEON_PROD_MIGRATOR_URL: env.NEON_PROD_MIGRATOR_URL.replace('verify-full', 'require') },
    { NEON_PROD_MIGRATOR_URL: env.NEON_PROD_MIGRATOR_URL.replace('&channel_binding=require', '') },
    { NEON_PROD_MIGRATOR_URL: undefined, DATABASE_URL: env.NEON_PROD_MIGRATOR_URL },
  ]) assert.throws(() => readProductionTarget('migrator', { ...env, ...settings }), /PRODUCTION_TARGET/);
  const unbound = { host, connection: { stream: {} }, query() { assert.fail('Unexpected identity query'); } };
  await assert.rejects(assertProductionIdentity(unbound as unknown as PoolClient, target),
    { code: 'PG_CHANNEL_BINDING_REQUIRED' });
});

async function provisioning({ present = false, history = 'valid', denied = false, failGrant = false, unexpectedObject = false } = {}) {
  const manifest = await readProductionManifest();
  const queries: string[] = [];
  let created = present;
  let entries = present ? [...manifest] : [];
  const identity = { owner: production.roles.migrator, marker: production.marker + migrationCatalogDigest([]) };
  const client = {
    async query(sql: string, values?: unknown[]) {
      queries.push(sql);
      if (sql.includes('obj_description(oid')) return { rows: created ? [identity] : [] };
      if (sql.includes('CREATE SCHEMA')) created = true;
      if (sql === 'ROLLBACK') {
        created = present;
        entries = present ? [...manifest] : [];
      }
      if (sql.startsWith('INSERT INTO schema_migrations')) entries.push(manifest[Number(values?.[0]) - 1]!);
      if (sql === 'SELECT version, filename, checksum FROM schema_migrations ORDER BY version') return { rows: entries };
      if (sql.includes('FROM "kanbot_prod".schema_migrations')) {
        if (history === 'partial') return { rows: entries.slice(0, 7) };
        if (history === 'checksum') return { rows: entries.map((item) => ({ ...item, checksum: 'changed' })) };
        return { rows: entries };
      }
      if (sql.includes('GRANT USAGE ON SCHEMA') && failGrant) throw new Error('injected grant failure');
      if (sql.includes('AS approved FROM actor')) return { rows: [{ approved: !denied }] };
      if (sql.includes('AS clean')) return { rows: [{ clean: !unexpectedObject }] };
      return { rows: [] };
    },
    release() {},
  };
  const pool = { connect: async () => client } as unknown as Pool;
  return {
    queries,
    run: (mode: 'preflight' | 'provision' | 'verify') => operateProduction(pool, target, mode, async () => {}),
  };
}

test('fresh provisioning locks before creating the schema and repeat only verifies', async () => {
  const fixture = await provisioning();
  assert.deepEqual(await fixture.run('preflight'), []);
  assert.match(fixture.queries[1]!, /READ ONLY/);
  fixture.queries.length = 0;
  assert.deepEqual(await fixture.run('provision'), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.match(fixture.queries[1]!, /pg_advisory_xact_lock/);
  assert.equal(fixture.queries.at(-1), 'COMMIT');
  fixture.queries.length = 0;
  assert.deepEqual(await fixture.run('provision'), []);
  assert.equal(fixture.queries.some((sql) => /^\s*(CREATE|INSERT|GRANT|COMMENT)\b/.test(sql)), false);
});

test('partial history, changed checksum, unexpected objects and permission drift abort existing-schema operations', async () => {
  for (const history of ['partial', 'checksum']) {
    const fixture = await provisioning({ present: true, history });
    await assert.rejects(fixture.run('provision'), /M009_HISTORY/);
    assert.equal(fixture.queries.at(-1), 'ROLLBACK');
    assert.equal(fixture.queries.some((sql) => sql.includes('CREATE SCHEMA')), false);
  }
  const fixture = await provisioning({ present: true, denied: true });
  await assert.rejects(fixture.run('verify'), /M009_GRANTS/);
  assert.equal(fixture.queries.at(-1), 'ROLLBACK');
  const unexpected = await provisioning({ present: true, unexpectedObject: true });
  await assert.rejects(unexpected.run('verify'), /M009_OBJECTS/);
  assert.equal(unexpected.queries.at(-1), 'ROLLBACK');
});

test('a provisioning grant failure rolls back the migration transaction', async () => {
  const fixture = await provisioning({ failGrant: true });
  await assert.rejects(fixture.run('provision'), /injected grant failure/);
  assert.equal(fixture.queries.at(-1), 'ROLLBACK');
  await assert.rejects(fixture.run('verify'), /PRODUCTION_SCHEMA_MISSING/);
});

function demoFixture() {
  const projects: ProjectRecord[] = [];
  const sprints: SprintRecord[] = [];
  const todos: TodoRecord[] = [];
  const owner = { id: ownerId, email: 'owner@example.test', passwordHash: 'unused', name: 'Owner', createdAt: '2026-01-01' };
  const read = {
    async findUserById() { return owner; },
    async findEmailVerification() {
      return { user_id: ownerId, email: owner.email, verified_at: 1, token_hash: null, session_hash: null, sealed_token: null,
        issued_at: 0, expires_at: 3_600_000, window_start: 0, issue_count: 1, attempts: 0,
        delivery_status: 'closed' as const, next_attempt_at: 0, lease_until: null };
    },
    async findProject(id: string) { return projects.find((project) => project.id === id); },
    async findProjectByKey(id: string, key: string) { return projects.find((project) => project.userId === id && project.key === key); },
  };
  const write = {
    async insertProject(project: ProjectRecord) { projects.push(project); },
    async insertSprint(sprint: SprintRecord) { sprints.push(sprint); },
    async insertTodo(todo: TodoRecord) { todos.push(todo); },
  };
  return { projects, sprints, todos, read, write };
}

test('seed preserves relationships and ordering, creates no reminder dates, and refuses duplicate or conflicting writes', async () => {
  const fixture = demoFixture();
  const run = () => insertProductionDemo(fixture.read, () => fixture.write, ownerId);
  await assert.rejects(insertProductionDemo({ ...fixture.read, async findEmailVerification() { return undefined; } },
    () => fixture.write, ownerId), /PRODUCTION_DEMO_OWNER_NOT_VERIFIED/);
  assert.equal(await run(), 'inserted');
  assert.deepEqual([fixture.projects.length, fixture.sprints.length, fixture.todos.length], [2, 3, 24]);
  assert.ok(fixture.todos.every((todo) => !todo.dueDate && !todo.assigneeId &&
    fixture.projects.some((project) => project.id === todo.projectId) &&
    (!todo.sprintId || fixture.sprints.some((sprint) => sprint.id === todo.sprintId && sprint.projectId === todo.projectId))));
  assert.equal(fixture.sprints.find((sprint) => sprint.status === 'active')?.endDate, null);
  assert.equal(await run(), 'already-present');
  const project = fixture.projects.pop()!;
  await assert.rejects(run(), /PRODUCTION_DEMO_PARTIAL/);
  fixture.projects.push({ ...project, id: 'existing-project' });
  await assert.rejects(run(), /PRODUCTION_DEMO_CONFLICT/);
  assert.equal(fixture.todos.length, 24);
});

test('a demo insert failure rolls back on the same connection and never sends COMMIT', async () => {
  const fixture = demoFixture();
  const statements: string[] = [];
  const client = {
    async query(sql: string) {
      statements.push(sql);
      if (sql === 'ROLLBACK') fixture.projects.length = fixture.sprints.length = fixture.todos.length = 0;
    },
  } as unknown as PoolClient;
  await assert.rejects(runPostgresWrite(client, production.schema, { kind: 'owner', ownerId }, () => {},
    () => new StorageError('COMMIT_UNKNOWN', 'Unknown commit'), () => insertProductionDemo(fixture.read, () => ({
      ...fixture.write,
      async insertTodo() { throw new Error('injected insert failure'); },
    }), ownerId)), /injected insert failure/);
  assert.equal(statements.at(-1), 'ROLLBACK');
  assert.ok(!statements.includes('COMMIT'));
  assert.equal(fixture.projects.length, 0);
});
