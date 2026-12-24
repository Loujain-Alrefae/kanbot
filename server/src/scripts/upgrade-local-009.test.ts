import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { grantEmailVerificationPrivileges } from '../db/postgres/email-verification-grants.js';
import { grantInvitationDeliveryPrivileges } from '../db/postgres/invitation-delivery-grants.js';
import { migrationManifest, readMigrations } from '../db/postgres/migrate.js';
import { createPostgresPool, withPostgresClient } from '../db/postgres/pool.js';
import { grantProjectMembersPrivileges } from '../db/postgres/project-members-grants.js';
import { assertDedicatedMigrationIdentity } from '../db/postgres/real-rehearsal.js';
import { verifyEmailOtpReadiness } from '../db/postgres/readiness.js';
import { grantRegistrationPrivileges } from '../db/postgres/registration-grants.js';
import { inspectUpgrade009, upgrade009, verifyUpgradeBackup } from '../db/postgres/upgrade009.js';

test('backup identity requires the exact digest', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kanbot-009-backup-test-'));
  try {
    const file = join(dir, 'fixture.dump');
    await writeFile(file, 'synthetic upgrade fixture');
    const digest = createHash('sha256').update('synthetic upgrade fixture').digest('hex');
    await verifyUpgradeBackup(file, digest);
    await assert.rejects(verifyUpgradeBackup(file, '0'.repeat(64)), /CHECKSUM_MISMATCH/);
    await assert.rejects(verifyUpgradeBackup(join(dir, 'missing'), digest), /UNREADABLE/);
  } finally { await rm(dir, { recursive: true }); }
});

test('CLI rejects a missing original approval and refuses original credentials in rehearsal mode', () => {
  const cli = fileURLToPath(new URL('./upgrade-local-009.js', import.meta.url));
  function rejected(args: string[], pattern: RegExp, env: NodeJS.ProcessEnv = {}) {
    assert.throws(() => execFileSync(process.execPath, [cli, ...args], { env, stdio: 'pipe' }),
      (error: unknown) => typeof error === 'object' && error !== null && 'stderr' in error &&
        pattern.test(String(error.stderr)));
  }
  rejected(['upgrade-original', '--writers-stopped'], /APPROVAL_REFUSED/);
  rejected(['upgrade-rehearsal', '--writers-stopped'], /REFUSED_OR_FAILED/, {
    KANBOT_UPGRADE_MIGRATOR_URL: 'postgresql://kanbot_local_migrator:fixture@127.0.0.1:5432/kanbot_local',
  });
});

const isolated = {
  host: '127.0.0.1', port: 55439, database: 'kanbot_upgrade009_spec_final', schema: 'kanbot',
  marker: 'kanbot:upgrade009:isolated-test:v1', databaseOwner: 'postgres',
  roles: { import: 'upgrade009_migrator', reader: 'upgrade009_reader', app: 'upgrade009_app' },
};

test('009 upgrade on an explicitly enabled disposable PostgreSQL cluster', {
  skip: process.env.KANBOT_UPGRADE009_ISOLATED_TEST !== '1',
}, async t => {
  const options = { ...isolated, user: isolated.roles.import, password: 'synthetic-fixture-only' };
  const manifest = migrationManifest(await readMigrations());
  const guard = {
    schema: isolated.schema, appRole: isolated.roles.app, lockKey: isolated.marker,
    assertIdentity: (client: Parameters<typeof assertDedicatedMigrationIdentity>[1]) =>
      assertDedicatedMigrationIdentity(isolated, client, 'import'),
  };
  async function connection<T>(work: Parameters<typeof withPostgresClient<T>>[1]) {
    const pool = createPostgresPool(options);
    try { return await withPostgresClient(pool, work); }
    finally { await pool.end(); }
  }
  async function setup() {
    await connection(async client => {
      const identity = await client.query<{ valid: boolean }>(`
        SELECT shobj_description(d.oid,'pg_database')=$1 AND current_database()=$2 AND inet_server_port()=$3
          AND host(inet_server_addr())=$4 AND current_user=$5 AND session_user=current_user
          AND NOT r.rolsuper AND NOT r.rolcreatedb AND NOT r.rolcreaterole
          AND NOT has_database_privilege('public',d.oid,'CONNECT') AS valid
        FROM pg_database d CROSS JOIN pg_roles r WHERE d.datname=current_database() AND r.rolname=current_user`,
        [isolated.marker, isolated.database, isolated.port, isolated.host, isolated.roles.import]);
      assert.equal(identity.rows[0]?.valid, true);
      // The control role creates only the dedicated empty fixture shell.
      await guard.assertIdentity(client);
      const empty = await client.query("SELECT 1 FROM pg_class WHERE relnamespace='kanbot'::regnamespace");
      assert.equal(empty.rowCount, 0, 'Use a fresh disposable fixture database');
      await client.query('BEGIN');
      try {
        await client.query('SET LOCAL search_path TO kanbot, pg_catalog');
        await client.query(`CREATE TABLE schema_migrations(version integer PRIMARY KEY CHECK(version>0),
          filename text UNIQUE NOT NULL, checksum text NOT NULL CHECK(checksum ~ '^[0-9a-f]{64}$'),
          applied_at timestamptz NOT NULL DEFAULT current_timestamp)`);
        for (const migration of manifest.slice(0, 7)) {
          await client.query(migration.sql);
          await client.query('INSERT INTO schema_migrations(version,filename,checksum) VALUES($1,$2,$3)',
            [migration.version, migration.filename, migration.checksum]);
        }
        await client.query(`
          GRANT USAGE ON SCHEMA kanbot TO upgrade009_app, upgrade009_reader;
          GRANT SELECT ON ALL TABLES IN SCHEMA kanbot TO upgrade009_reader;
          GRANT SELECT ON schema_migrations,users,projects,sprints,todos TO upgrade009_app;
          GRANT INSERT ON users TO upgrade009_app;
          GRANT INSERT,UPDATE,DELETE ON projects,sprints,todos TO upgrade009_app;
          INSERT INTO users VALUES ('u','Synthetic','fixture@example.test','fixture-password-hash','2025-01-01T00:00:00Z');
          INSERT INTO projects(id,user_id,name,key,description,next_todo_number,next_sprint_number,created_at,updated_at)
            VALUES ('p','u','Fixture','FIX','',2,1,'2025-01-01T00:00:00Z','2025-01-01T00:00:00Z');
          INSERT INTO project_members(project_id,user_id,role,joined_at) VALUES ('p','u','owner','2025-01-01T00:00:00Z');
          INSERT INTO sprints(id,project_id,name,goal,status,created_at,updated_at)
            VALUES ('s','p','Fixture sprint','','planned','2025-01-01T00:00:00Z','2025-01-01T00:00:00Z');
          INSERT INTO todos(id,project_id,sprint_id,key,title,description,type,status,priority,labels,todo_order,created_at,updated_at)
            VALUES ('t','p','s','FIX-1','Fixture task','','task','todo','medium','{}',0,'2025-01-01T00:00:00Z','2025-01-01T00:00:00Z');
          SELECT setval('todos_insertion_ordinal_seq',19,false);
        `);
        await grantProjectMembersPrivileges(client, 'kanbot', isolated.roles.app);
        await grantEmailVerificationPrivileges(client, 'kanbot', isolated.roles.app, true);
        await grantRegistrationPrivileges(client, 'kanbot', isolated.roles.app, 'context');
        await grantInvitationDeliveryPrivileges(client, 'kanbot', isolated.roles.app);
        await client.query('COMMIT');
      } catch (error) { await client.query('ROLLBACK'); throw error; }
    });
  }

  await setup();
  // Each readiness call leases independently. Close the prior maintenance lease before the next case.
  async function check<T>(work: (p: ReturnType<typeof createPostgresPool>) => Promise<T>) {
    const lease = createPostgresPool(options);
    try { return await work(lease); }
    finally { await lease.end(); }
  }

  await t.test('reject wrong identity, invalid history, and partial schema', async () => {
    await assert.rejects(check(p => inspectUpgrade009(p, { ...guard, assertIdentity: client =>
      assertDedicatedMigrationIdentity({ ...isolated, marker: 'wrong-marker' }, client, 'import') })), /not approved/);
    await connection(client => client.query("UPDATE kanbot.schema_migrations SET checksum=repeat('0',64) WHERE version=7"));
    try {
      await assert.rejects(check(p => upgrade009(p, guard)), /MIGRATION_HISTORY/);
    } finally {
      await connection(client => client.query('UPDATE kanbot.schema_migrations SET checksum=$1 WHERE version=7', [manifest[6]!.checksum]));
    }
    await connection(client => client.query('ALTER TABLE kanbot.users ADD COLUMN bio text'));
    try { await assert.rejects(check(p => upgrade009(p, guard)), /PARTIAL_SCHEMA/); }
    finally { await connection(client => client.query('ALTER TABLE kanbot.users DROP COLUMN bio')); }
  });

  await t.test('refuses another connected writer holding a table lock', async () => {
    await connection(async client => {
      await client.query('BEGIN');
      try {
        await client.query('LOCK TABLE kanbot.todos IN ROW EXCLUSIVE MODE');
        await assert.rejects(check(p => upgrade009(p, guard)), /STOPPED_WRITERS/);
      } finally { await client.query('ROLLBACK'); }
    });
  });

  await t.test('rolls back after DDL, grants, or pre-commit verification failure', async () => {
    for (const point of ['008-applied', '008-granted', '009-applied', '009-granted', 'pre-commit']) {
      await assert.rejects(check(p => upgrade009(p, guard, { checkpoint: reached => {
        if (point === reached) throw new Error('injected ' + point);
      } })), new RegExp('injected ' + point));
      assert.equal(await check(p => inspectUpgrade009(p, guard)), 7);
    }
    await assert.rejects(check(p => upgrade009(p, guard, { checkpoint: async (point, client) => {
      if (point === '009-applied') await client.query('DROP TABLE notification_deliveries');
    } })), { code: '42P01' });
    assert.equal(await check(p => inspectUpgrade009(p, guard)), 7);
    await assert.rejects(check(p => upgrade009(p, guard, { checkpoint: async (point, client) => {
      if (point === '009-granted') await client.query("UPDATE users SET bio='unexpected'");
    } })), /UNEXPECTED_FEATURE_DATA/);
    assert.equal(await check(p => inspectUpgrade009(p, guard)), 7);
    await assert.rejects(check(p => upgrade009(p, guard, { checkpoint: async (point, client) => {
      if (point === '009-granted') await client.query("UPDATE users SET name='unexpected'");
    } })), /PRECOMMIT_BASELINE_CHANGED/);
    assert.equal(await check(p => inspectUpgrade009(p, guard)), 7);
  });

  await t.test('ambiguous uncommitted outcome reconciles 007 with no replay', async () => {
    let calls = 0;
    await assert.rejects(check(p => upgrade009(p, guard, { commit: async () => {
      calls++;
      throw new Error('injected connection loss before commit');
    } })), /RECONCILED_ROLLED_BACK_NO_REPLAY/);
    assert.equal(calls, 1);
    assert.equal(await check(p => inspectUpgrade009(p, guard)), 7);
  });

  await t.test('commits populated upgrade and reconciles lost acknowledgement without replay', async () => {
    let calls = 0;
    const outcome = await check(p => upgrade009(p, guard, { commit: async client => {
      calls++;
      await client.query('COMMIT');
      throw new Error('injected lost acknowledgement');
    } }));
    assert.equal(outcome, 'committed-reconciled');
    assert.equal(calls, 1);
    assert.equal(await check(p => inspectUpgrade009(p, guard)), 9);
    await connection(async client => {
      const users = await client.query('SELECT id,name,job_title,bio,session_version FROM kanbot.users');
      assert.deepEqual(users.rows, [{ id: 'u', name: 'Synthetic', job_title: null, bio: null, session_version: 0 }]);
      const state = await client.query('SELECT last_value::text,is_called FROM kanbot.todos_insertion_ordinal_seq');
      assert.deepEqual(state.rows, [{ last_value: '19', is_called: false }]);
      const tasks = await client.query('SELECT id,sprint_id,assignee_id FROM kanbot.todos');
      assert.deepEqual(tasks.rows, [{ id: 't', sprint_id: 's', assignee_id: null }]);
    });
    const app = createPostgresPool({ ...options, user: isolated.roles.app });
    try { await verifyEmailOtpReadiness(app, isolated.schema, isolated.database, true, true); }
    finally { await app.end(); }
    await assert.rejects(check(p => upgrade009(p, guard)), /ALREADY_AT_009/);
  });
});
