import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { test, type TestContext } from 'node:test';
import { Pool } from 'pg';
import { testFile, owner, project } from './storage-fixtures.js';
import { readPostgresTestConfig, testDatabaseName } from '../db/postgres/config.js';
import { createPostgresPool, withPostgresClient } from '../db/postgres/pool.js';
import { withPostgresTestSchema } from '../db/postgres/test-database.js';
import { migrateTestSchema, readMigrations } from '../db/postgres/migrate.js';
import { grantProjectMembersPrivileges } from '../db/postgres/project-members-grants.js';
import { grantEmailVerificationPrivileges } from '../db/postgres/email-verification-grants.js';
import { grantRegistrationPrivileges } from '../db/postgres/registration-grants.js';
import { grantInvitationDeliveryPrivileges } from '../db/postgres/invitation-delivery-grants.js';
import { grantUserProfilePrivileges } from '../db/postgres/user-profile-grants.js';
import { verifyEmailOtpReadiness } from '../db/postgres/readiness.js';
import { openJsonStorage } from '../db/json-storage.js';
import type { AuthResponse, UserProfile } from '../types/api.js';
import { hashPassword } from '../lib/password.js';
import { signToken } from '../lib/jwt.js';
import { prepareApplication } from '../composition.js';
import { runApplication } from '../http-lifecycle.js';
import type { ApplicationResources } from '../http-lifecycle.js';
import { MockEmailProvider } from '../email/provider.js';

const currentPassword = 'synthetic-current-password';
const newPassword = 'synthetic-new-password';
const other = { ...owner, id: 'm61-admin', email: 'm61-admin@example.test', name: 'Initial admin' };
const member = { ...owner, id: 'm61-member', email: 'm61-member@example.test', name: 'Initial member' };
const role = 'kanbot_m2_app';
const now = Date.now();
const verification = {
  user_id: owner.id, email: owner.email, token_hash: null, session_hash: null, sealed_token: null,
  issued_at: now, expires_at: now + 3600000, verified_at: now, window_start: now,
  issue_count: 1, attempts: 0, delivery_status: 'closed', next_attempt_at: now, lease_until: null,
};

async function exercise(t: TestContext, prepare: () => Promise<ApplicationResources>) {
  const app = runApplication(prepare);
  const server = await app.ready;
  assert.ok(server);
  t.after(() => app.shutdown());
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = 'http://127.0.0.1:' + address.port + '/api';
  async function send(url: string, method = 'GET', token?: string, body?: unknown) {
    return fetch(base + url, {
      method,
      headers: { ...(token && { authorization: 'Bearer ' + token }), ...(body !== undefined && { 'content-type': 'application/json' }) },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
  }
  async function login(email: string, password = currentPassword) {
    const response = await send('/auth/login', 'POST', undefined, { email, password });
    assert.equal(response.status, 200);
    return (await response.json() as AuthResponse).token;
  }
  const ownerToken = await login(owner.email);
  const adminToken = await login(other.email);
  const memberToken = await login(member.email);

  await t.test('self-only profile with legacy defaults, private fields and protected attributes', async () => {
    for (const [url, method] of [['/me/profile','GET'],['/me/profile','PATCH'],['/me/change-password','POST']]) {
      assert.equal((await send(url!, method)).status, 401);
    }
    const original = (await (await send('/me/profile', 'GET', ownerToken)).json() as { profile: UserProfile }).profile;
    assert.deepEqual(original, { id: owner.id, name: owner.name, email: owner.email, createdAt: owner.createdAt,
      jobTitle: null, bio: null, emailVerified: true });
    assert.equal((await send('/me/profile/' + owner.id, 'PATCH', adminToken, { name: 'No' })).status, 404);
    for (const body of [{ id: owner.id, name: 'No' }, { email: 'new@example.test' }, { role: 'owner' },
      { emailVerified: true }, { createdAt: 'fake' }, { sessionVersion: 4 }, { name: '  ' }, {}, { jobTitle: 'x'.repeat(101) }, { bio: 'x'.repeat(1001) }]) {
      assert.equal((await send('/me/profile', 'PATCH', adminToken, body)).status, 400);
    }
    for (const token of [ownerToken, adminToken, memberToken]) {
      const updated = await send('/me/profile', 'PATCH', token, { name: 'Updated name', jobTitle: ' Engineer ', bio: 'private bio' });
      assert.equal(updated.status, 200);
      assert.equal(updated.headers.get('cache-control'), 'no-store');
      const value = (await updated.json() as { profile: UserProfile }).profile;
      assert.equal(value.jobTitle, 'Engineer');
      assert.equal(value.bio, 'private bio');
      assert.equal(value.emailVerified, token === ownerToken);
      assert.doesNotMatch(JSON.stringify(value), /passwordHash|sessionVersion|token_hash/);
    }
    const team = await send('/projects/' + project.id + '/members', 'GET', ownerToken);
    assert.equal(team.status, 200);
    const roster = await team.text();
    assert.match(roster, /Updated name/);
    assert.doesNotMatch(roster, /private bio|Engineer|passwordHash|@example.test/);
    const cleared = await send('/me/profile', 'PATCH', memberToken, { jobTitle: null, bio: ' ' });
    assert.equal(cleared.status, 200);
    const profile = (await cleared.json() as { profile: UserProfile }).profile;
    assert.equal(profile.jobTitle, null);
    assert.equal(profile.bio, null);
  });

  await t.test('password change revokes all previous sessions only for the changing account', async () => {
    const previous = await login(owner.email);
    const legacy = signToken(owner.id);
    assert.equal((await send('/auth/me', 'GET', legacy)).status, 200);
    const password = '/me/change-password';
    assert.equal((await send(password, 'POST', ownerToken, { currentPassword: 'wrong', newPassword })).status, 403);
    assert.equal((await send(password, 'POST', ownerToken, { currentPassword, newPassword: 'weak' })).status, 400);
    const changed = await send(password, 'POST', ownerToken, { currentPassword, newPassword });
    assert.equal(changed.status, 204);
    assert.equal(await changed.text(), '');
    for (const token of [ownerToken, previous, legacy]) assert.equal((await send('/auth/me', 'GET', token)).status, 401);
    assert.equal((await send('/auth/me', 'GET', adminToken)).status, 200);
    assert.equal((await send('/auth/me', 'GET', memberToken)).status, 200);
    assert.equal((await send('/auth/login', 'POST', undefined, { email: owner.email, password: currentPassword })).status, 401);
    const newSession = await login(owner.email, newPassword);
    assert.equal((await send('/me/profile', 'GET', newSession)).status, 200);
  });

  await t.test('concurrent changes admit one and repeated attempts are limited per account', async () => {
    const password = '/me/change-password';
    const attempts = await Promise.all(['synthetic-race-one', 'synthetic-race-two'].map((candidate) =>
      send(password, 'POST', adminToken, { currentPassword, newPassword: candidate })));
    assert.deepEqual(attempts.map(({ status }) => status).sort(), [204, 401]);
    for (let i = 0; i < 5; i++) {
      assert.equal((await send(password, 'POST', memberToken, { currentPassword: 'wrong', newPassword })).status, 403);
    }
    assert.equal((await send(password, 'POST', memberToken, { currentPassword, newPassword })).status, 429);
    assert.equal((await send('/me/profile', 'GET', memberToken)).status, 200);
  });
}

function configureMock() {
  const keys = [randomBytes(32).toString('base64url'), randomBytes(32).toString('base64url')];
  Object.assign(process.env, { EMAIL_PROVIDER: 'mock', EMAIL_FROM_ADDRESS: 'm61@example.test',
    APP_PUBLIC_URL: 'http://127.0.0.1:4177', EMAIL_OUTBOX_KEY: keys[0], EMAIL_OTP_KEY: keys[1], USER_PROFILE: 'true' });
}

test('JSON M6.1 HTTP with existing accounts and teams', async (t) => {
  configureMock();
  const { file } = await testFile(t);
  const passwordHash = await hashPassword(currentPassword);
  await writeFile(file, JSON.stringify({
    users: [owner, other, member].map((user) => ({ ...user, passwordHash })),
    projects: [project], emailVerifications: [verification],
    projectMembers: [owner, other, member].map((user, i) => ({
      projectId: project.id, userId: user.id, role: ['owner','admin','member'][i], joinedAt: new Date(now).toISOString(),
    })),
  }), { flag: 'wx' });
  await exercise(t, () => prepareApplication({
    dataFile: file, storage: 'json', listen: { host: '127.0.0.1', port: 0 }, testEmailProvider: new MockEmailProvider(),
  }));
});

test('PostgreSQL 008 fresh, populated upgrade, privileges and HTTP', async (t) => {
  configureMock();
  const config = readPostgresTestConfig();
  const control = createPostgresPool(config);
  t.after(() => control.end());
  const restricted = () => new Pool({ ...config, options: '-c role=' + role + ' -c search_path=pg_catalog' });
  const migrations = (await readMigrations()).slice(0, 8);

  await t.test('fresh schema applies exact 001–008 and is idempotent', () =>
    withPostgresTestSchema(control, config, async (target) => {
      assert.deepEqual(await migrateTestSchema(target, migrations), [1,2,3,4,5,6,7,8]);
      assert.deepEqual(await migrateTestSchema(target, migrations), []);
    }));

  await withPostgresTestSchema(control, config, async (target) => {
    const schema = '"' + target.name + '"';
    const users = schema + '.users';
    await migrateTestSchema(target, migrations.slice(0, 7));
    const hash = await hashPassword(currentPassword);
    for (const user of [owner, other, member]) {
      await control.query('INSERT INTO ' + users + ' VALUES ($1,$2,$3,$4,$5)', [user.id, user.name, user.email, hash, user.createdAt]);
    }
    const before = (await control.query('SELECT * FROM ' + users + ' ORDER BY id')).rows;
    assert.deepEqual(await migrateTestSchema(target, migrations), [8]);
    const after = (await control.query('SELECT * FROM ' + users + ' ORDER BY id')).rows;
    assert.deepEqual(after, before.map((user) => ({ ...user, job_title: null, bio: null, session_version: 0 })));
    await withPostgresClient(control, async (client) => {
      await client.query('GRANT USAGE ON SCHEMA ' + schema + ' TO ' + role);
      await client.query('GRANT SELECT ON ' + ['schema_migrations','users','projects','sprints','todos']
        .map((table) => schema + '.' + table).join(', ') + ' TO ' + role);
      await client.query('GRANT INSERT ON ' + users + ' TO ' + role);
      await client.query('GRANT INSERT, UPDATE, DELETE ON ' + ['projects','sprints','todos']
        .map((table) => schema + '.' + table).join(', ') + ' TO ' + role);
      await grantProjectMembersPrivileges(client, target.name, role);
      await grantEmailVerificationPrivileges(client, target.name, role, true);
      await grantRegistrationPrivileges(client, target.name, role, 'context');
      await grantInvitationDeliveryPrivileges(client, target.name, role);
      await client.query('BEGIN');
      try {
        await client.query('INSERT INTO ' + schema + '.projects (id,user_id,name,key,description,next_todo_number,next_sprint_number,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
          [project.id,owner.id,project.name,project.key,project.description,project.nextTodoNumber,project.nextSprintNumber,project.createdAt,project.updatedAt]);
        for (const [user, memberRole] of [[owner, 'owner'], [other, 'admin'], [member, 'member']] as const) {
          await client.query('INSERT INTO ' + schema + '.project_members (project_id,user_id,role,joined_at) VALUES ($1,$2,$3,$4)', [project.id,user.id,memberRole,new Date(now)]);
        }
        const keys = Object.keys(verification);
        await client.query('INSERT INTO ' + schema + '.email_verifications (' + keys.join(',') + ') VALUES (' + keys.map((_, i) => '$' + (i + 1)).join(',') + ')',
          Object.values(verification));
        await client.query('COMMIT');
      } catch (error) { await client.query('ROLLBACK'); throw error; }
    });
    const checker = restricted();
    try {
      await assert.rejects(verifyEmailOtpReadiness(checker, target.name, testDatabaseName), { code: 'POSTGRES_MIGRATION_HISTORY' });
      await assert.rejects(verifyEmailOtpReadiness(checker, target.name, testDatabaseName, true), { code: 'POSTGRES_SCHEMA_PRIVILEGES' });
      await withPostgresClient(control, (client) => grantUserProfilePrivileges(client, target.name, role));
      await verifyEmailOtpReadiness(checker, target.name, testDatabaseName, true);
      for (const column of ['email', 'id', 'created_at']) {
        await assert.rejects(checker.query('UPDATE ' + users + ' SET ' + column + '=' + column), { code: '42501' });
      }
      await control.query('GRANT UPDATE (email) ON ' + users + ' TO ' + role);
      try {
        await assert.rejects(verifyEmailOtpReadiness(checker, target.name, testDatabaseName, true), { code: 'POSTGRES_SCHEMA_PRIVILEGES' });
      } finally { await control.query('REVOKE UPDATE (email) ON ' + users + ' FROM ' + role); }
    } finally { await checker.end(); }
    await t.test('008 populated HTTP', (http) => exercise(http, () => prepareApplication({
      postgresTest: target, storage: 'postgres', listen: { host: '127.0.0.1', port: 0 }, testEmailProvider: new MockEmailProvider(),
    })));
  }, undefined, restricted);
});

test('JSON password rollback and unknown outcome keep credential/version writes atomic', async (t) => {
  const { file } = await testFile(t);
  await writeFile(file, JSON.stringify({ users: [owner] }), { flag: 'wx' });
  const scope = { kind: 'account', userId: owner.id, sessionVersion: 0 } as const;
  const store = await openJsonStorage(file);
  try {
    await assert.rejects(store.write(scope, async (tx) => {
      assert.equal(await tx.rotateUserPassword('synthetic-staged'), true);
      throw new Error('test rollback');
    }), /test rollback/);
    const user = await store.read((tx) => tx.findUserById(owner.id));
    assert.deepEqual(user, owner);
  } finally { await store.close(); }
  const uncertain = await openJsonStorage(file, {
    async replace(source, target) {
      await rename(source, target);
      throw new Error('test acknowledgement was lost');
    },
  });
  try {
    await assert.rejects(uncertain.write(scope, (tx) => tx.rotateUserPassword('synthetic-committed')), { code: 'COMMIT_UNKNOWN' });
    await assert.rejects(uncertain.write(scope, (tx) => tx.rotateUserPassword('never-written')), { code: 'COMMIT_UNKNOWN' });
    const data = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(data.users[0].passwordHash, 'synthetic-committed');
    assert.equal(data.users[0].sessionVersion, 1);
  } finally { await uncertain.close(); }
});
