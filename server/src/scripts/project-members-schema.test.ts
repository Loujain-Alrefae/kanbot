import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { Pool, type PoolClient } from 'pg';
import { readPostgresTestConfig, testDatabaseName } from '../db/postgres/config.js';
import { migrateTestSchema, migrationManifest, readInitialMigration, readProjectMembersMigrations } from '../db/postgres/migrate.js';
import { createPostgresPool, inPostgresTransaction, withPostgresClient } from '../db/postgres/pool.js';
import { grantProjectMembersPrivileges } from '../db/postgres/project-members-grants.js';
import { verifyPostgresReadiness, verifyProjectMembersReadiness } from '../db/postgres/readiness.js';
import { withPostgresTestSchema } from '../db/postgres/test-database.js';

const created = '2024-06-02T10:00:00.123+03:00';
const appRole = 'kanbot_m2_app';

function insertProject(client: PoolClient, id: string, owner = 'first', createdAt = created) {
  return client.query(`INSERT INTO projects
    (id,user_id,key,name,description,next_todo_number,next_sprint_number,created_at,updated_at)
    VALUES ($1,$2,$1,'Project','description',2147483648,12,$3,$3)`, [id, owner, createdAt]);
}

function insertMember(client: PoolClient, project: string, user: string, role = 'owner') {
  return client.query('INSERT INTO project_members (project_id,user_id,role,joined_at) VALUES ($1,$2,$3,$4)',
    [project, user, role, created]);
}

function insertInvite(client: PoolClient, id: string, email = 'new@example.test', overrides: {
  status?: string; claimed?: string; resolved?: string; expires?: string; role?: string; project?: string; hash?: Buffer;
} = {}) {
  return client.query(`INSERT INTO project_invitations
    (id,project_id,email_normalized,role,invited_by_user_id,claimed_by_user_id,token_hash,status,created_at,expires_at,resolved_at)
    VALUES ($1,$2,$3,$4,'first',$5,$6,$7,$8,$9,$10)`, [
    id, overrides.project ?? 'legacy-a', email, overrides.role ?? 'member', overrides.claimed ?? null,
    overrides.hash ?? createHash('sha256').update(id).digest(), overrides.status ?? 'pending',
    created, overrides.expires ?? '2024-06-09T07:00:00.123Z', overrides.resolved ?? null,
  ]);
}

async function snapshot(client: PoolClient) {
  return (await client.query(`SELECT
    (SELECT jsonb_agg(to_jsonb(x) ORDER BY id) FROM users x) AS users,
    (SELECT jsonb_agg(to_jsonb(x) ORDER BY insertion_ordinal) FROM projects x) AS projects,
    (SELECT jsonb_agg(to_jsonb(x) ORDER BY insertion_ordinal) FROM sprints x) AS sprints,
    (SELECT jsonb_agg(to_jsonb(x) ORDER BY insertion_ordinal) FROM todos x) AS todos,
    (SELECT jsonb_agg(ROW(last_value,is_called)) FROM projects_insertion_ordinal_seq) AS project_sequence,
    (SELECT jsonb_agg(ROW(last_value,is_called)) FROM sprints_insertion_ordinal_seq) AS sprint_sequence,
    (SELECT jsonb_agg(ROW(last_value,is_called)) FROM todos_insertion_ordinal_seq) AS todo_sequence`)).rows[0];
}

test('M2 project membership migration on isolated PostgreSQL', async (t) => {
  const config = readPostgresTestConfig();
  const control = createPostgresPool(config);
  const migrations = await readProjectMembersMigrations();
  const initial = await readInitialMigration();
  assert.deepEqual(migrations.map(({ version }) => version), [1, 2]);
  const inSchema = (work: Parameters<typeof withPostgresTestSchema>[2]) =>
    withPostgresTestSchema(control, config, work);
  try {
    await t.test('fresh schema, exact manifest, repeat run, and checksum mismatch', async () => {
      await inSchema(async (target) => {
        assert.deepEqual(await migrateTestSchema(target, migrations), [1, 2]);
        assert.deepEqual(await migrateTestSchema(target, migrations), []);
        await withPostgresClient(control, async (client) => {
          const history = await client.query(`SELECT version,filename,checksum FROM "${target.name}".schema_migrations ORDER BY version`);
          assert.deepEqual(history.rows, migrationManifest(migrations).map(({ version, filename, checksum }) => ({ version, filename, checksum })));
          assert.equal(history.rows[0]?.checksum, '55e8eccaa47bab95002ecf0f99cd43b0ecb31f959ef7c6a2a8d8eed6e1124942');
        });
        await assert.rejects(migrateTestSchema(target, migrations.map((migration) =>
          migration.version === 2 ? { ...migration, sql: migration.sql + '\n-- changed' } : migration)), /history mismatch at version 2/);
        await assert.rejects(verifyPostgresReadiness(control, target.name, testDatabaseName), { code: 'POSTGRES_MIGRATION_HISTORY' });
      });
    });

    await inSchema(async (target) => {
      await migrateTestSchema(target, initial);
      await withPostgresClient(control, async (client) => {
        await client.query(`SET search_path TO "${target.name}", pg_catalog`);
        try {
          await client.query(`INSERT INTO users VALUES
            ('first','First','first@example.test','hash','legacy'),
            ('second','Second','second@example.test','hash','legacy'),
            ('third','Third','third@example.test','hash','legacy')`);
          await insertProject(client, 'legacy-a');
          await insertProject(client, 'legacy-b', 'second', '2023-01-02T03:04:05Z');
          await client.query(`INSERT INTO sprints (id,project_id,name,goal,status,completed_stats,summary,created_at,updated_at)
            VALUES ('s','legacy-a','Sprint 1','','completed','{"total":1}','{"content":"Historical"}','legacy','legacy')`);
          await client.query(`INSERT INTO todos
            (id,project_id,sprint_id,key,title,description,type,status,priority,labels,todo_order,created_at,updated_at)
            VALUES ('t','legacy-a','s','LEG-1','Historical task','','task','done','medium',ARRAY['tag'],27,'legacy','legacy')`);

          await t.test('001 upgrade preserves four tables, sequence state and one owner per project', async () => {
            const before = await snapshot(client);
            assert.deepEqual(await migrateTestSchema(target, migrations), [2]);
            assert.deepEqual(await snapshot(client), before);
            assert.deepEqual((await client.query(`SELECT project_id,user_id,role,owner_user_id,joined_at
              FROM project_members ORDER BY project_id`)).rows, [
              { project_id: 'legacy-a', user_id: 'first', role: 'owner', owner_user_id: 'first', joined_at: new Date(created) },
              { project_id: 'legacy-b', user_id: 'second', role: 'owner', owner_user_id: 'second', joined_at: new Date('2023-01-02T03:04:05Z') },
            ]);
            assert.deepEqual(await migrateTestSchema(target, migrations), []);
            assert.deepEqual(await snapshot(client), before);
            assert.equal((await client.query('SELECT count(*)::int AS count FROM project_members')).rows[0].count, 2);
          });

          await t.test('owner constraints are deferred, exact and protected on deletion and demotion', async () => {
            await inPostgresTransaction(client, async () => {
              await insertProject(client, 'new');
              await insertMember(client, 'new', 'first');
            });
            await assert.rejects(inPostgresTransaction(client, async () => {
              await insertProject(client, 'ownerless');
              assert.equal((await client.query("SELECT id FROM projects WHERE id='ownerless'")).rowCount, 1);
            }), { code: '23503', constraint: 'projects_require_owner_membership' });
            await assert.rejects(insertMember(client, 'new', 'second'), { code: '23503', constraint: 'project_members_owner_matches_project' });
            await assert.rejects(client.query("DELETE FROM project_members WHERE project_id='new'"), { code: '23503' });
            await assert.rejects(client.query("UPDATE project_members SET role='member' WHERE project_id='new'"), { code: '23503' });
            await assert.rejects(client.query("UPDATE projects SET user_id='second' WHERE id='new'"), { code: '23503' });
            assert.equal((await client.query("SELECT id FROM projects WHERE id='ownerless'")).rowCount, 0);
          });

          await t.test('membership uniqueness, role validation and independent project relationships', async () => {
            await insertMember(client, 'legacy-a', 'second', 'admin');
            await insertMember(client, 'legacy-a', 'third', 'member');
            await insertMember(client, 'legacy-b', 'third', 'admin');
            await assert.rejects(insertMember(client, 'legacy-a', 'second', 'member'), { code: '23505' });
            await assert.rejects(insertMember(client, 'legacy-b', 'first', 'invalid'), { code: '23514' });
            await assert.rejects(insertMember(client, 'missing', 'first', 'member'), { code: '23503' });
            await assert.rejects(insertMember(client, 'legacy-b', 'missing', 'member'), { code: '23503' });
          });

          await t.test('invitation uniqueness, digest, relations, timestamps and all five states', async () => {
            await insertInvite(client, 'pending');
            await assert.rejects(insertInvite(client, 'duplicate'), { code: '23505', constraint: 'project_invitations_one_pending_email' });
            await assert.rejects(insertInvite(client, 'short', 'short@example.test', { hash: Buffer.alloc(31) }), { code: '23514' });
            await assert.rejects(insertInvite(client, 'same-hash', 'other@example.test', { hash: createHash('sha256').update('pending').digest() }), { code: '23505' });
            await assert.rejects(insertInvite(client, 'unnormalized', 'New@example.test'), { code: '23514' });
            await assert.rejects(insertInvite(client, 'owner-role', 'owner@example.test', { role: 'owner' }), { code: '23514' });
            await assert.rejects(insertInvite(client, 'bad-project', 'x@example.test', { project: 'missing' }), { code: '23503' });
            await assert.rejects(insertInvite(client, 'bad-user', 'x@example.test', { claimed: 'missing' }), { code: '23503' });
            await assert.rejects(insertInvite(client, 'bad-state', 'x@example.test', { status: 'invalid' }), { code: '23514' });
            await assert.rejects(insertInvite(client, 'bad-range', 'x@example.test', { expires: created }), { code: '23514' });
            await assert.rejects(insertInvite(client, 'bad-acceptance', 'x@example.test', { status: 'accepted', resolved: created }), { code: '23514' });
            await assert.rejects(insertInvite(client, 'expired-acceptance', 'x@example.test', {
              status: 'accepted', claimed: 'third', resolved: '2024-06-09T07:00:00.123Z',
            }), { code: '23514' });
            await assert.rejects(insertInvite(client, 'bad-expiry', 'x@example.test', { status: 'expired', resolved: created }), { code: '23514' });
            await assert.rejects(insertInvite(client, 'closed-pending', 'x@example.test', { resolved: created }), { code: '23514' });
            await assert.rejects(insertInvite(client, 'missing-resolution', 'x@example.test', { status: 'revoked' }), { code: '23514' });
            await client.query("UPDATE project_invitations SET status='expired', resolved_at=expires_at WHERE id='pending'");
            await insertInvite(client, 'replacement');
            await insertInvite(client, 'accepted', 'third@example.test', { status: 'accepted', claimed: 'third', resolved: created });
            await insertInvite(client, 'declined', 'second@example.test', { status: 'declined', claimed: 'second', resolved: created });
            await insertInvite(client, 'revoked', 'third@example.test', { status: 'revoked', resolved: created });
          });

          await t.test('least-privilege app access and fail-closed readiness', async () => {
            await client.query(`GRANT USAGE ON SCHEMA "${target.name}" TO ${appRole};
              GRANT SELECT ON schema_migrations, users, projects, sprints, todos TO ${appRole};
              GRANT INSERT ON users TO ${appRole};
              GRANT INSERT, UPDATE, DELETE ON projects, sprints, todos TO ${appRole}`);
            await grantProjectMembersPrivileges(client, target.name, appRole);
            const app = new Pool({ ...config, options: `-c role=${appRole} -c search_path=${target.name},pg_catalog` });
            try {
              await verifyProjectMembersReadiness(app, target.name, testDatabaseName);
              await withPostgresClient(app, async (appClient) => {
                await inPostgresTransaction(appClient, async () => {
                  await insertProject(appClient, 'app-new');
                  await insertMember(appClient, 'app-new', 'first');
                });
                await insertMember(appClient, 'app-new', 'second', 'member');
                await appClient.query("UPDATE project_members SET role='admin' WHERE user_id='second' AND project_id='app-new'");
                await appClient.query("DELETE FROM project_members WHERE user_id='second' AND project_id='app-new'");
                await insertInvite(appClient, 'app-invite', 'app@example.test', { project: 'app-new' });
                await appClient.query("UPDATE project_invitations SET status='revoked', resolved_at=created_at WHERE id='app-invite'");
                await assert.rejects(appClient.query("DELETE FROM project_invitations WHERE id='app-invite'"), { code: '42501' });
                await assert.rejects(appClient.query("UPDATE project_invitations SET role='admin' WHERE id='app-invite'"), { code: '42501' });
                await assert.rejects(appClient.query("UPDATE project_members SET joined_at=now() WHERE project_id='app-new'"), { code: '42501' });
                await assert.rejects(appClient.query('ALTER TABLE project_members ADD COLUMN unexpected text'), { code: '42501' });
                await assert.rejects(appClient.query('CREATE TABLE unexpected (id text)'), { code: '42501' });
                await appClient.query("DELETE FROM projects WHERE id='app-new'");
                assert.equal((await appClient.query("SELECT id FROM project_invitations WHERE id='app-invite'")).rowCount, 0);
              });
              await client.query(`GRANT DELETE ON project_invitations TO ${appRole}`);
              await assert.rejects(verifyProjectMembersReadiness(app, target.name, testDatabaseName), { code: 'POSTGRES_SCHEMA_PRIVILEGES' });
              await client.query(`REVOKE DELETE ON project_invitations FROM ${appRole}`);
              await inPostgresTransaction(client, async () => {
                await client.query('ALTER TABLE projects ALTER CONSTRAINT projects_require_owner_membership NOT DEFERRABLE');
              });
              await assert.rejects(verifyProjectMembersReadiness(app, target.name, testDatabaseName), { code: 'POSTGRES_SCHEMA_INCOMPLETE' });
              await client.query('ALTER TABLE projects ALTER CONSTRAINT projects_require_owner_membership DEFERRABLE INITIALLY DEFERRED');
              await verifyProjectMembersReadiness(app, target.name, testDatabaseName);
            } finally { await app.end(); }
          });

          await t.test('project deletion cascades without deleting users or another project', async () => {
            await client.query("DELETE FROM projects WHERE id='legacy-a'");
            for (const table of ['project_members', 'project_invitations', 'sprints', 'todos']) {
              assert.equal((await client.query(`SELECT 1 FROM ${table} WHERE project_id='legacy-a'`)).rowCount, 0);
            }
            assert.equal((await client.query("SELECT 1 FROM project_members WHERE project_id='legacy-b'")).rowCount, 2);
            assert.equal((await client.query('SELECT 1 FROM users')).rowCount, 3);
          });
        } finally { await client.query('RESET search_path'); }
      });
    });

    await t.test('bad or ambiguous legacy date rolls back DDL, backfill and migration history', async () => {
      await inSchema(async (target) => {
        await migrateTestSchema(target, initial);
        await withPostgresClient(control, async (client) => {
          await client.query(`SET search_path TO "${target.name}", pg_catalog`);
          try {
            await client.query("INSERT INTO users VALUES ('first','First','first@example.test','hash','legacy')");
            await insertProject(client, 'valid');
            await insertProject(client, 'bad', 'first', '2024-02-31T10:00:00Z');
            for (const invalid of ['2024-02-31T10:00:00Z', '2024-02-15']) {
              await client.query("UPDATE projects SET created_at=$1 WHERE id='bad'", [invalid]);
              const before = await snapshot(client);
              await assert.rejects(migrateTestSchema(target, migrations), /migration 2 failed/i);
              assert.deepEqual(await snapshot(client), before);
              assert.deepEqual((await client.query('SELECT version FROM schema_migrations ORDER BY version')).rows, [{ version: 1 }]);
              assert.deepEqual((await client.query(`SELECT to_regclass('project_members') AS members,
                to_regclass('project_invitations') AS invitations FROM pg_class WHERE oid='projects'::regclass
                AND NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid='projects'::regclass AND conname='projects_id_owner_key')`)).rows,
              [{ members: null, invitations: null }]);
            }
          } finally { await client.query('RESET search_path'); }
        });
      });
    });
  } finally { await control.end(); }
});
