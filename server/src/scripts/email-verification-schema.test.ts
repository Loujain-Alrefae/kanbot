import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { Pool, type PoolClient } from 'pg';
import { readPostgresTestConfig, testDatabaseName } from '../db/postgres/config.js';
import { grantEmailVerificationPrivileges } from '../db/postgres/email-verification-grants.js';
import { migrateTestSchema, migrationManifest, readInitialMigration, readMigrations, readProjectMembersMigrations } from '../db/postgres/migrate.js';
import { createPostgresPool, withPostgresClient } from '../db/postgres/pool.js';
import { grantInvitationDeliveryPrivileges } from '../db/postgres/invitation-delivery-grants.js';
import { grantRegistrationPrivileges } from '../db/postgres/registration-grants.js';
import { grantProjectMembersPrivileges } from '../db/postgres/project-members-grants.js';
import { verifyEmailVerificationReadiness, verifyProjectMembersReadiness } from '../db/postgres/readiness.js';
import { createPostgresStorage } from '../db/postgres/reader.js';
import { withPostgresTestSchema } from '../db/postgres/test-database.js';
import { MockEmailProvider } from '../email/provider.js';
import { runApplication } from '../http-lifecycle.js';
import type { AuthResponse, Project } from '../types/api.js';
import { insertProjectFixture, owner, project, projectScope, sprint, todo, withDeadline } from './storage-fixtures.js';

const appRole = 'kanbot_m2_app';
const originalTables = ['users', 'projects', 'sprints', 'todos', 'project_members', 'project_invitations'];
const sequences = ['projects', 'sprints', 'todos'];

async function snapshot(client: PoolClient, schema: string) {
  const rows = await Promise.all(originalTables.map((table) =>
    client.query(`SELECT to_jsonb(row) AS state FROM "${schema}".${table} row ORDER BY to_jsonb(row)::text`)));
  const ordinals = await Promise.all(sequences.map((table) =>
    client.query(`SELECT last_value, is_called FROM "${schema}".${table}_insertion_ordinal_seq`)));
  return [...rows, ...ordinals].map((result) => result.rows);
}

test('Migration 003 on isolated PostgreSQL 17', async (t) => {
  const config = readPostgresTestConfig();
  const control = createPostgresPool(config);
  const secureProfile = (await readMigrations()).slice(0, 7);
  const profile = secureProfile.slice(0, 3);
  const initial = await readInitialMigration();
  const members = await readProjectMembersMigrations();
  const appPool = () => new Pool({ ...config, options: `-c role=${appRole} -c statement_timeout=15000` });
  try {
    await t.test('fresh schema and exact idempotent migration history', async () => {
      await withPostgresTestSchema(control, config, async (target) => {
        assert.deepEqual(await migrateTestSchema(target, profile), [1, 2, 3]);
        assert.deepEqual(await migrateTestSchema(target, profile), []);
        await withPostgresClient(control, async (client) => {
          const history = await client.query(`SELECT version,filename,checksum FROM "${target.name}".schema_migrations ORDER BY version`);
          assert.deepEqual(history.rows, migrationManifest(profile).map(({ version, filename, checksum }) => ({ version, filename, checksum })));
        });
        await assert.rejects(migrateTestSchema(target, profile.map((item) =>
          item.version === 3 ? { ...item, sql: item.sql + '\n-- changed' } : item)), /history mismatch at version 3/);
      });
    });

    await withPostgresTestSchema(control, config, async (target) => {
      await migrateTestSchema(target, initial);
      const fixture = createPostgresStorage(createPostgresPool(config), target.name);
      try {
        await insertProjectFixture(fixture);
        const cycle = sprint('m31');
        await fixture.write(projectScope, async (tx) => {
          await tx.insertSprint(cycle);
          await tx.insertTodo(todo('existing', { sprintId: cycle.id }));
        });
      } finally { await fixture.close(); }
      const schema = `"${target.name}"`;
      await t.test('upgrade from populated 001 through 002, then preserve all six tables on 003', async () => {
        assert.deepEqual(await migrateTestSchema(target, members), [2]);
        await withPostgresClient(control, async (client) => {
          await client.query(`INSERT INTO ${schema}.project_invitations
            (id,project_id,email_normalized,role,invited_by_user_id,token_hash,status,created_at,expires_at)
            VALUES ('i',$1,'new@example.test','member',$2,$3,'pending','2026-03-01T10:00:00Z','2026-03-08T10:00:00Z')`,
          [project.id, owner.id, randomBytes(32)]);
          const before = await snapshot(client, target.name);
          const bad = profile.map((item) => item.version === 3 ? { ...item, sql: item.sql + '\nSELECT 1 / 0;' } : item);
          await assert.rejects(migrateTestSchema(target, bad), /migration 3 failed/i);
          assert.equal((await client.query('SELECT to_regclass($1) AS table_name', [`${schema}.email_verifications`])).rows[0].table_name, null);
          assert.equal((await client.query(`SELECT 1 FROM ${schema}.schema_migrations WHERE version=3`)).rowCount, 0);
          assert.deepEqual(await snapshot(client, target.name), before);
          assert.deepEqual(await migrateTestSchema(target, profile), [3]);
          assert.deepEqual(await snapshot(client, target.name), before);
          assert.deepEqual(await migrateTestSchema(target, profile), []);
          assert.equal((await client.query(`SELECT 1 FROM ${schema}.email_verifications`)).rowCount, 0);
        });
      });

      await t.test('database constraints, application grants and fail-closed readiness', async () => {
        await withPostgresClient(control, async (client) => {
          await client.query(`GRANT USAGE ON SCHEMA ${schema} TO ${appRole};
            GRANT SELECT ON ${schema}.schema_migrations, ${schema}.users, ${schema}.projects, ${schema}.sprints, ${schema}.todos TO ${appRole};
            GRANT INSERT ON ${schema}.users TO ${appRole};
            GRANT INSERT, UPDATE, DELETE ON ${schema}.projects, ${schema}.sprints, ${schema}.todos TO ${appRole}`);
          await grantProjectMembersPrivileges(client, target.name, appRole);
          await grantEmailVerificationPrivileges(client, target.name, appRole);
          await assert.rejects(client.query(`INSERT INTO ${schema}.email_verifications
            (user_id,email,issued_at,expires_at,window_start,issue_count,attempts,delivery_status,next_attempt_at)
            VALUES ($1,'mismatch@example.test',1,3600001,1,1,0,'closed',1)`, [owner.id]), { code: '23503' });
          await assert.rejects(client.query(`INSERT INTO ${schema}.email_verifications
            (user_id,email,issued_at,expires_at,window_start,issue_count,attempts,delivery_status,next_attempt_at)
            VALUES ($1,$2,1,2,1,1,0,'pending',1)`, [owner.id, owner.email]), { code: '23514' });
        });
        const app = appPool();
        try {
          await verifyEmailVerificationReadiness(app, target.name, testDatabaseName);
          await assert.rejects(verifyProjectMembersReadiness(app, target.name, testDatabaseName), { code: 'POSTGRES_MIGRATION_HISTORY' });
          await assert.rejects(app.query(`DELETE FROM ${schema}.email_verifications`), { code: '42501' });
          await assert.rejects(app.query(`UPDATE ${schema}.email_verifications SET email='invalid'`), { code: '42501' });
          await assert.rejects(app.query(`ALTER TABLE ${schema}.email_verifications ADD COLUMN invalid text`), { code: '42501' });
          await control.query(`GRANT DELETE ON ${schema}.email_verifications TO ${appRole}`);
          try {
            await assert.rejects(verifyEmailVerificationReadiness(app, target.name, testDatabaseName), { code: 'POSTGRES_SCHEMA_PRIVILEGES' });
          } finally { await control.query(`REVOKE DELETE ON ${schema}.email_verifications FROM ${appRole}`); }
        } finally { await app.end(); }
      });

      await t.test('upgraded PostgreSQL HTTP app verifies legacy sessions and creates owned projects', async () => {
        process.env.NODE_ENV = 'test';
        process.env.DOTENV_CONFIG_PATH = 'nonexistent-m31-verification.env';
        process.env.EMAIL_PROVIDER = 'mock';
        process.env.EMAIL_FROM_ADDRESS = 'kanbot@example.test';
        process.env.EMAIL_OTP_KEY = randomBytes(32).toString('base64url');
        process.env.EMAIL_OUTBOX_KEY = randomBytes(32).toString('base64url');
        process.env.APP_PUBLIC_URL = 'http://localhost:5173';
        const { prepareApplication } = await import('../composition.js');
        assert.deepEqual(await migrateTestSchema(target, secureProfile), [4, 5, 6, 7]);
        await withPostgresClient(control, async (client) => {
          await grantRegistrationPrivileges(client, target.name, appRole, 'context');
          await grantEmailVerificationPrivileges(client, target.name, appRole, true);
          await grantInvitationDeliveryPrivileges(client, target.name, appRole);
        });
        const { hashPassword } = await import('../lib/password.js');
        const legacy = { id: 'm31-legacy', email: 'm31@example.test', name: 'Legacy',
          passwordHash: await hashPassword('synthetic-password'), createdAt: new Date().toISOString() };
        const seed = createPostgresStorage(createPostgresPool(config), target.name);
        try { await seed.write({ kind: 'registration', email: legacy.email }, (tx) => tx.insertUser(legacy)); }
        finally { await seed.close(); }
        const mock = new MockEmailProvider();
        const runtime = runApplication(() => prepareApplication({
          storage: 'postgres', listen: { host: '127.0.0.1', port: 0 }, postgresTest: target, testEmailProvider: mock, legacyTeamTestProfile: true,
        }));
        try {
          const listener = (await runtime.ready)?.address();
          assert.ok(listener && typeof listener === 'object');
          const origin = `http://127.0.0.1:${listener.port}/api`;
          const register = await fetch(`${origin}/auth/login`, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ email: 'm31@example.test', name: 'New', password: 'synthetic-password' }),
          });
          assert.equal(register.status, 200);
          const account = await register.json() as AuthResponse;
          const headers = { 'content-type': 'application/json', authorization: `Bearer ${account.token}` };
          assert.equal((await fetch(`${origin}/auth/email-verification/resend`, {
            method: 'POST', headers, body: '{}',
          })).status, 202);
          await withDeadline((async () => {
            for (let poll = 0; poll < 80 && !mock.messages.length; poll++) await delay(20);
          })());
          const code = mock.messages[0]?.text.match(/Verification code: ([0-9]{6})/)?.[1];
          assert.ok(code);
          const confirms = await Promise.all([1, 2].map(() => fetch(`${origin}/auth/email-verification/confirm`, {
            method: 'POST', headers, body: JSON.stringify({ code }),
          })));
          assert.deepEqual(confirms.map((response) => response.status).sort(), [200, 400]);
          const created = await fetch(`${origin}/projects`, {
            method: 'POST', headers, body: JSON.stringify({ name: 'M31 example' }),
          });
          assert.equal(created.status, 201);
          const payload = await created.json() as { project: Project };
          assert.deepEqual((await control.query(`SELECT user_id,role FROM ${schema}.project_members WHERE project_id=$1`,
            [payload.project.id])).rows, [{ user_id: account.user.id, role: 'owner' }]);
        } finally { await runtime.shutdown(); }
      });
    }, () => true, appPool);
  } finally { await control.end(); }
});
