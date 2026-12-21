import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFile, rename } from 'node:fs/promises';
import { once } from 'node:events';
import { test } from 'node:test';
import express from 'express';
import { Pool, type PoolClient } from 'pg';
import { initializeJsonStorage, openJsonStorage } from '../db/json-storage.js';
import { registrationAuthorizationTtl } from '../db/registration-challenge.js';
import { readPostgresTestConfig, testDatabaseName } from '../db/postgres/config.js';
import { grantEmailVerificationPrivileges } from '../db/postgres/email-verification-grants.js';
import { migrateTestSchema, migrationManifest, readMigrations } from '../db/postgres/migrate.js';
import { createPostgresPool, withPostgresClient } from '../db/postgres/pool.js';
import { grantProjectMembersPrivileges } from '../db/postgres/project-members-grants.js';
import { verifyEmailOtpReadiness, verifyRegistrationReadiness } from '../db/postgres/readiness.js';
import { grantRegistrationPrivileges } from '../db/postgres/registration-grants.js';
import { createPostgresStorage } from '../db/postgres/reader.js';
import { withPostgresTestSchema } from '../db/postgres/test-database.js';
import type { Storage } from '../db/storage.js';
import { EmailDeliveryError, EmailService, MockEmailProvider } from '../email/provider.js';
import { otpDigest, otpTtl } from '../email/challenge-secrets.js';
import { grantInvitationDeliveryPrivileges } from '../db/postgres/invitation-delivery-grants.js';
import { EmailRegistration } from '../email/registration.js';
import { EmailVerification } from '../email/verification.js';
import { hashPassword } from '../lib/password.js';
import { errorHandler } from '../middleware/errorHandler.js';
import type { AuthResponse } from '../types/api.js';
import { owner, ownerScope, project, registration, testFile } from './storage-fixtures.js';

process.env.NODE_ENV = 'test';
process.env.DOTENV_CONFIG_PATH = 'nonexistent-m311-test.env';
process.env.AI_API_KEY = '';

const config = {
  provider: 'mock' as const, sender: { email: 'kanbot@example.test', name: 'Kanbot' },
  publicUrl: new URL('http://localhost:5173/kanbot'), encryptionKey: randomBytes(32), otpKey: randomBytes(32),
  timeoutMs: 500, apiKey: '',
};
const person = { name: 'Mailbox owner', password: 'synthetic-owner-password' };
const attackerPassword = 'synthetic-attacker-password';
const legacyPassword = 'synthetic-legacy-password';
const victim = 'victim@example.test';
const bogus = randomBytes(32).toString('base64url');

function digest(value: string) { return createHash('sha256').update(value).digest('hex'); }

function tokenFrom(mock: MockEmailProvider, index = -1) {
  const code = mock.messages.at(index)?.text.match(/Verification code: ([0-9]{6})/)?.[1];
  assert.ok(code);
  return code;
}

async function serve(storage: Storage, service: EmailRegistration, email: EmailService) {
  const { createAuthRouter } = await import('../routes/auth.routes.js');
  const app = express();
  app.use(express.json());
  app.use('/api/auth', createAuthRouter(storage, new EmailVerification(storage, email, config), service));
  app.use(errorHandler);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return {
    call(path: string, method: 'GET' | 'POST', payload?: unknown, bearer?: string) {
      return fetch('http://127.0.0.1:' + address.port + '/api/auth' + path, {
        method, headers: { 'content-type': 'application/json', ...(bearer && { authorization: 'Bearer ' + bearer }) },
        ...(payload !== undefined && { body: JSON.stringify(payload) }),
      });
    },
    close: () => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  };
}

async function seedLegacy(storage: Storage) {
  const legacy = { ...owner, passwordHash: await hashPassword(legacyPassword) };
  await storage.write(registration, (tx) => tx.insertUser(legacy));
  await storage.write(ownerScope, (tx) => tx.insertProject(project));
  return legacy;
}

async function attempts(storage: Storage, competitor = storage) {
  const mock = new MockEmailProvider();
  const email = new EmailService(mock, 500);
  let now = Date.now();
  const service = new EmailRegistration(storage, email, config, () => now);
  const other = new EmailRegistration(competitor, email, config, () => now);
  const address = 'attempts@example.test';
  const first = await service.startRegistration(address);
  await service.processOne();
  const code = tokenFrom(mock);
  const wrong = code === '000000' ? '000001' : '000000';
  const crossAddress = await other.startRegistration('different@example.test');
  await assert.rejects(service.confirm(address, wrong, crossAddress.context), { status: 400 });
  await assert.rejects(service.confirm(address, wrong, ''), { status: 400 });
  assert.equal((await storage.read((tx) => tx.findRegistration(address)))?.otp_failures, 0);

  const recovery = await Promise.all(Array.from({ length: 5 }, () => other.startRegistration(address)));
  assert.equal(new Set(recovery.map(({ context }) => context)).size, 5);
  await Promise.all(recovery.map(({ context }) => assert.rejects(other.confirm(address, wrong, context), { status: 400 })));
  const beforeResend = await storage.read((tx) => tx.findRegistration(address));
  assert.equal(beforeResend?.recovery_failed, true);
  assert.equal(beforeResend?.otp_failures, 1);

  now += 60_000;
  const resent = await service.startRegistration(address, first.context);
  for (let i = 0; i < 2; i++) await service.processOne();
  const afterResend = await storage.read((tx) => tx.findRegistration(address));
  assert.equal(afterResend?.otp_failures, 1);
  assert.equal(afterResend?.expires_at, beforeResend?.expires_at);
  assert.equal(mock.messages.filter((message) => message.recipient.email === address).length, 2);
  assert.equal(mock.messages.filter((message) => message.recipient.email === address)[1]?.text.includes(code), true);
  for (let i = 0; i < 3; i++) await assert.rejects(service.confirm(address, wrong, resent.context), { status: 400 });
  const permit = await service.confirm(address, code, resent.context);
  await assert.rejects(service.complete({ ...person, ...permit, context: first.context }), { status: 400 });
  assert.equal((await service.complete({ ...person, ...permit, context: resent.context })).email, address);

  const second = 'exhaustion@example.test';
  const primary = await service.startRegistration(second);
  await service.processOne();
  const activeCode = tokenFrom(mock);
  const invalidCode = activeCode === '000000' ? '000001' : '000000';
  const secondary = await other.startRegistration(second);
  await Promise.all(Array.from({ length: 9 }, (_, i) =>
    assert.rejects((i % 2 ? service : other).confirm(second, invalidCode, i % 2 ? primary.context : secondary.context),
      { status: 400 })));
  const closed = await storage.read((tx) => tx.findRegistration(second));
  assert.equal(closed?.otp_failures, 5);
  assert.equal(closed?.sealed_token, null);
  await assert.rejects(service.confirm(second, activeCode, primary.context), { status: 400 });
  now += otpTtl;
  const next = await service.startRegistration(second);
  await assert.rejects(service.confirm(second, activeCode, primary.context), { status: 400 });
  assert.equal((await storage.read((tx) => tx.findRegistration(second)))?.otp_failures, 0);
  for (let i = 0; i < 2; i++) await service.processOne();
  assert.equal(mock.messages.at(-1)?.recipient.email, second);
  assert.equal((await service.confirm(second, tokenFrom(mock), next.context)).email, second);
}

async function exercise(storage: Storage, competitor = storage) {
  const mock = new MockEmailProvider();
  const email = new EmailService(mock, 500);
  let now = Date.now();
  const service = new EmailRegistration(storage, email, config, () => now);
  const competing = new EmailRegistration(competitor, email, config, () => now);
  const legacy = await seedLegacy(storage);
  const http = await serve(storage, service, email);
  try {
    assert.equal((await http.call('/register', 'POST', { ...person, email: victim, password: attackerPassword })).status, 400);
    assert.equal((await http.call('/registration/start', 'POST', { email: victim, password: attackerPassword })).status, 400);
    const start = (context?: string) => http.call('/registration/start', 'POST', { email: '  VICTIM@EXAMPLE.TEST  ', context });
    const initiated = await start();
    const { context } = await initiated.json() as { context: string };
    assert.equal(initiated.status, 202);
    assert.match(context, /^[A-Za-z0-9_-]{60}$/);
    const starts = await Promise.all([start(), start(), competing.startRegistration(victim)]);
    for (const response of starts.slice(0, 2)) {
      assert.ok(response instanceof Response);
      assert.equal(response.status, 202);
      assert.match((await response.json() as { context: string }).context, /^[A-Za-z0-9_-]{60}$/);
      assert.equal(response.headers.get('cache-control'), 'no-store');
    }
    assert.equal(await storage.read((tx) => tx.findUserByEmail(victim)), undefined);
    assert.equal((await http.call('/login', 'POST', { email: victim, password: attackerPassword })).status, 401);
    assert.equal((await http.call('/registration/complete', 'POST', { ...person, email: victim, authorization: bogus })).status, 400);
    assert.equal((await http.call('/registration/complete', 'POST', { ...person, email: victim })).status, 400);

    await Promise.all([service.processOne(), competing.processOne()]);
    assert.equal(mock.messages.length, 1);
    const token = tokenFrom(mock);
    assert.equal(mock.messages[0]?.recipient.email, victim);
    let state = await storage.read((tx) => tx.findRegistration(victim));
    assert.ok(state);
    assert.equal(state.token_hash, otpDigest(config.otpKey, ['registration-otp', victim, state.issued_at], token));
    assert.ok(state?.sealed_token && !state.sealed_token.includes(token));
    assert.equal(state?.issue_count, 1);
    assert.equal((await http.call('/registration/confirm', 'GET')).status, 405);
    assert.equal((await http.call('/registration/confirm', 'POST', { token: bogus })).status, 400);

    // Every allowed resend keeps the owner's previously delivered link valid.
    for (let count = 0; count < 3; count++) {
      now += 60_000;
      await start(context);
      await service.processOne();
    }
    assert.equal(mock.messages.length, 3);
    assert.equal(tokenFrom(mock), token);
    const confirmed = await Promise.all([http.call('/registration/confirm', 'POST', { email: victim, code: token, context }),
      competing.confirm(victim, token, context).then((permit) => ({ status: 200, permit }), (error: { status: number }) => ({ status: error.status, permit: undefined }))]);
    assert.deepEqual([confirmed[0].status, confirmed[1].status].sort(), [200, 400]);
    const { email: bound, authorization, expiresInSeconds } = (confirmed[0].status === 200
      ? await confirmed[0].json() : confirmed[1].permit) as
      { email: string; authorization: string; expiresInSeconds: number };
    assert.equal(bound, victim);
    assert.equal(expiresInSeconds, 600);
    assert.equal((await http.call('/registration/confirm', 'POST', { email: victim, code: token, context })).status, 400);
    assert.equal(await storage.read((tx) => tx.findUserByEmail(victim)), undefined);
    state = await storage.read((tx) => tx.findRegistration(victim));
    assert.equal(state?.token_hash, null);
    assert.equal(state?.sealed_token, null);
    assert.equal(state?.authorization_hash, digest(JSON.stringify([context, authorization])));
    assert.equal((await http.call('/registration/complete', 'POST', {
      ...person, email: 'different@example.test', authorization, context,
    })).status, 400);
    const legacyAttempt = await http.call('/registration/start', 'POST', { email: owner.email });
    assert.equal(legacyAttempt.status, 202);
    assert.match((await legacyAttempt.json() as { context: string }).context, /^[A-Za-z0-9_-]{60}$/);
    const before = mock.messages.length;
    await service.processOne();
    assert.equal(mock.messages.length, before);

    const credentials = { ...person, email: victim, authorization, context };
    const complete = () => http.call('/registration/complete', 'POST', credentials);
    const [first, second] = await Promise.all([complete(), complete()]);
    assert.deepEqual([first.status, second.status].sort(), [201, 400]);
    const created = await (first.status === 201 ? first : second).json() as AuthResponse;
    assert.equal(created.user.email, victim);
    assert.equal((await http.call('/me', 'GET', undefined, created.token)).status, 200);
    const status = await http.call('/email-verification', 'GET', undefined, created.token);
    assert.match((await status.json() as { emailVerifiedAt: string }).emailVerifiedAt, /^\d{4}-/);
    assert.equal((await complete()).status, 400);
    assert.equal((await http.call('/login', 'POST', { email: victim, password: attackerPassword })).status, 401);
    assert.equal((await http.call('/login', 'POST', { email: victim, password: person.password })).status, 200);
    assert.deepEqual(await storage.read((tx) => tx.findUserById(owner.id)), legacy);
    assert.deepEqual(await storage.read((tx) => tx.findOwnedProject(owner.id, project.id)), project);
    const oldLogin = await http.call('/login', 'POST', { email: owner.email, password: legacyPassword });
    assert.equal(oldLogin.status, 200);
    const oldStatus = await http.call('/email-verification', 'GET', undefined, (await oldLogin.json() as AuthResponse).token);
    assert.deepEqual(await oldStatus.json(), { emailVerifiedAt: null });

    const collision = 'created-while-pending@example.test';
    const late = await service.startRegistration(collision);
    await service.processOne();
    const latePermit = await service.confirm(collision, tokenFrom(mock), late.context);
    const existing = { ...legacy, email: collision, id: 'existing-during-registration' };
    await competitor.write({ kind: 'registration', email: collision }, (tx) => tx.insertUser(existing));
    now += 60_000;
    await competing.startRegistration(collision);
    assert.equal((await storage.read((tx) => tx.findRegistration(collision)))?.authorization_hash, digest(JSON.stringify([late.context, latePermit.authorization])));
    await assert.rejects(service.complete({ ...person, ...latePermit, context: late.context }), { status: 400 });
    assert.deepEqual(await storage.read((tx) => tx.findUserById(existing.id)), existing);
  } finally { await http.close(); }
}

test('secure registration on temporary JSON: HTTP, ownership, normalization, replay, concurrency and legacy', async (t) => {
  const { file, stores } = await testFile(t);
  const storage = await initializeJsonStorage(file);
  stores.add(storage);
  await exercise(storage);
  await attempts(storage);
  assert.doesNotMatch(await readFile(file, 'utf8'), /synthetic-(?:attacker|owner)-password/);
});

test('expired challenges and permits, bounded resends, delivery failures, and explicit recovery', async (t) => {
  const { file, stores } = await testFile(t);
  const storage = await initializeJsonStorage(file);
  stores.add(storage);
  let fail = true;
  const mock = new MockEmailProvider(async () => { if (fail) throw new EmailDeliveryError('unknown'); });
  const email = new EmailService(mock, 500);
  let now = Date.now();
  const service = new EmailRegistration(storage, email, config, () => now);
  const { context } = await service.startRegistration(victim);
  await service.processOne();
  assert.equal((await storage.read((tx) => tx.findRegistration(victim)))?.delivery_status, 'unknown');
  assert.equal(await service.processOne(), false);
  assert.equal(await storage.read((tx) => tx.findUserByEmail(victim)), undefined);
  const unavailable = tokenFrom(mock);
  now += otpTtl;
  await assert.rejects(service.confirm(victim, unavailable, context), { status: 400 });
  fail = false;
  const { context: renewed } = await service.startRegistration(victim);
  await service.processOne();
  const permit = await service.confirm(victim, tokenFrom(mock), renewed);
  now += registrationAuthorizationTtl;
  await assert.rejects(service.complete({ ...person, ...permit, context: renewed }), { status: 400 });
  const { context: finalContext } = await service.startRegistration(victim);
  await service.processOne();
  const current = await service.confirm(victim, tokenFrom(mock), finalContext);
  assert.equal((await service.complete({ ...person, ...current, context: finalContext })).email, victim);

  // The HTTP limiter returns the same result regardless of the requested email.
  const http = await serve(storage, service, email);
  try {
    const calls = await Promise.all(Array.from({ length: 22 }, (_, i) =>
      http.call('/registration/start', 'POST', { email: i % 2 ? victim : 'unregistered@example.test' })));
    assert.equal(calls.filter(({ status }) => status === 429).length, 2);
  } finally { await http.close(); }
});

async function readyToComplete(storage: Storage) {
  const mock = new MockEmailProvider();
  const email = new EmailService(mock, 500);
  const service = new EmailRegistration(storage, email, config);
  const { context } = await service.startRegistration(victim);
  await service.processOne();
  const permit = await service.confirm(victim, tokenFrom(mock), context);
  return { email, credentials: { ...person, email: permit.email, authorization: permit.authorization, context: context } };
}

for (const uncertain of [false, true]) {
  test('JSON completion ' + (uncertain ? 'COMMIT_UNKNOWN fences and returns no JWT' : 'rollback retains permit and returns no JWT'), async (t) => {
    const { file, stores } = await testFile(t);
    const setup = await initializeJsonStorage(file);
    stores.add(setup);
    const { email, credentials } = await readyToComplete(setup);
    await setup.close();
    let attempts = 0;
    const storage = await openJsonStorage(file, {
      async replace(from, to) {
        attempts++;
        if (uncertain) await rename(from, to);
        if (uncertain || attempts === 1) throw new Error('injected storage outcome');
        await rename(from, to);
      },
    });
    stores.add(storage);
    const service = new EmailRegistration(storage, email, config);
    const http = await serve(storage, service, email);
    t.mock.method(console, 'error', () => {});
    try {
      const first = await http.call('/registration/complete', 'POST', credentials);
      assert.equal(first.status, 500);
      assert.doesNotMatch(await first.text(), /token|authorization|synthetic/);
      assert.equal(await storage.read((tx) => tx.findUserByEmail(victim)), undefined);
      const later = await http.call('/registration/complete', 'POST', credentials);
      assert.equal(later.status, uncertain ? 500 : 201);
      assert.equal(attempts, uncertain ? 1 : 2);
      if (uncertain) {
        assert.doesNotMatch(await later.text(), /token|authorization|synthetic/);
        const disk = JSON.parse(await readFile(file, 'utf8'));
        assert.equal(disk.users[0]?.email, victim);
        assert.equal(disk.registrationChallenges[0]?.authorization_hash, null);
        assert.equal(disk.emailVerifications[0]?.email, victim);
      }
    } finally { await http.close(); }
  });
}

test('PostgreSQL secure registration: upgrade, grants, HTTP, concurrent adapters and commit outcomes', {
  skip: process.env.M311_JSON_ONLY === '1',
}, async (t) => {
  const db = readPostgresTestConfig();
  const pool = createPostgresPool(db);
  const role = 'kanbot_m2_app';
  const appPool = () => new Pool({ ...db, options: '-c role=' + role + ' -c statement_timeout=15000' });
  const otpProfile = (await readMigrations()).slice(0, 7);
  const migrations = otpProfile.slice(0, 4);
  try {
    await withPostgresTestSchema(pool, db, async (target) => {
      const schema = '"' + target.name + '"';
      assert.deepEqual(await migrateTestSchema(target, migrations.slice(0, 3)), [1, 2, 3]);
      await withPostgresClient(pool, async (client) => {
        await client.query('GRANT USAGE ON SCHEMA ' + schema + ' TO ' + role);
        await client.query('GRANT SELECT ON ' + ['schema_migrations', 'users', 'projects', 'sprints', 'todos']
          .map((table) => schema + '.' + table).join(', ') + ' TO ' + role);
        await client.query('GRANT INSERT ON ' + schema + '.users TO ' + role);
        await client.query('GRANT INSERT, UPDATE, DELETE ON ' + ['projects', 'sprints', 'todos']
          .map((table) => schema + '.' + table).join(', ') + ' TO ' + role);
        await grantProjectMembersPrivileges(client, target.name, role);
        await grantEmailVerificationPrivileges(client, target.name, role);
        // Existing mixed-case address is preserved and blocks normalized registration.
        await client.query('INSERT INTO ' + schema + '.users (id,name,email,password_hash,created_at) VALUES ($1,$2,$3,$4,now())',
          ['legacy-mixed', 'Legacy mixed case', 'Mixed@Example.Test', 'synthetic-legacy-hash']);
      });
      const checker = appPool();
      try {
        await assert.rejects(verifyRegistrationReadiness(checker, target.name, testDatabaseName),
          { code: 'POSTGRES_MIGRATION_HISTORY' });
        const invalid = migrations.map((migration) => migration.version === 4 ? { ...migration, sql: migration.sql + '\nSELECT 1 / 0;' } : migration);
        await assert.rejects(migrateTestSchema(target, invalid), /migration 4 failed/i);
        assert.equal((await pool.query('SELECT to_regclass($1) AS table_name', [schema + '.registration_challenges'])).rows[0].table_name, null);
        assert.deepEqual(await migrateTestSchema(target, migrations), [4]);
        assert.deepEqual(await migrateTestSchema(target, migrations), []);
        await assert.rejects(verifyRegistrationReadiness(checker, target.name, testDatabaseName),
          { code: 'POSTGRES_SCHEMA_INCOMPLETE' });
        await withPostgresClient(pool, (client) => grantRegistrationPrivileges(client, target.name, role));
        await verifyRegistrationReadiness(checker, target.name, testDatabaseName);
        assert.deepEqual((await pool.query('SELECT version, filename, checksum FROM ' + schema +
          '.schema_migrations ORDER BY version')).rows,
        migrationManifest(migrations).map(({ version, filename, checksum }) => ({ version, filename, checksum })));
        await assert.rejects(checker.query('UPDATE ' + schema + '.registration_challenges SET email=$1', [victim]), { code: '42501' });
        await assert.rejects(checker.query('DELETE FROM ' + schema + '.registration_challenges'), { code: '42501' });
        await pool.query('GRANT DELETE ON ' + schema + '.registration_challenges TO ' + role);
        try {
          await assert.rejects(verifyRegistrationReadiness(checker, target.name, testDatabaseName),
            { code: 'POSTGRES_SCHEMA_PRIVILEGES' });
        } finally { await pool.query('REVOKE DELETE ON ' + schema + '.registration_challenges FROM ' + role); }
      } finally { await checker.end(); }

      const beforeOtp = Date.now();
      const oldHash = digest(bogus);
      await pool.query('INSERT INTO ' + schema + '.registration_challenges ' +
        '(email, token_hash, sealed_token, issued_at, expires_at, last_requested_at, issue_count, attempts, delivery_status, next_attempt_at)' +
        " VALUES ($1,$2,'synthetic',$3::bigint,$3::bigint+900000,$3::bigint,1,0,'pending',$3::bigint)",
        ['legacy-challenge@example.test', oldHash, beforeOtp]);
      await pool.query('INSERT INTO ' + schema + '.email_verifications ' +
        '(user_id,email,issued_at,expires_at,verified_at,window_start,issue_count,attempts,delivery_status,next_attempt_at)' +
        " VALUES ('legacy-mixed','Mixed@Example.Test',$1::bigint,$1::bigint+3600000,$1::bigint,$1::bigint,1,0,'closed',$1::bigint)", [beforeOtp]);
      assert.deepEqual(await migrateTestSchema(target, otpProfile.slice(0, 6)), [5, 6]);
      const previousAddress = 'otp-before-binding@example.test';
      await pool.query('INSERT INTO ' + schema + '.registration_challenges ' +
        '(email, token_hash, sealed_token, issued_at, expires_at, last_requested_at, issue_count, attempts, delivery_status, next_attempt_at, otp_failures)' +
        " VALUES ($1,$2,'synthetic',$3::bigint,$3::bigint+600000,$3::bigint,1,0,'pending',$3::bigint,0)",
        [previousAddress, oldHash, beforeOtp]);
      const oldState = () => pool.query('SELECT delivery_status FROM ' +
        schema + '.registration_challenges WHERE email=$1', [previousAddress]);
      const brokenProfile = otpProfile.map((migration) => migration.version === 7 ? { ...migration, sql: migration.sql + "\nSELECT 1 / 0;" } : migration);
      await assert.rejects(migrateTestSchema(target, brokenProfile), /migration 7 failed/i);
      assert.equal((await oldState()).rows[0]?.delivery_status, "pending");
      assert.deepEqual(await migrateTestSchema(target, otpProfile), [7]);
      assert.equal((await oldState()).rows[0]?.delivery_status, "closed");
      assert.deepEqual(await migrateTestSchema(target, otpProfile), []);
      assert.deepEqual((await pool.query('SELECT token_hash, sealed_token, delivery_status FROM ' +
        schema + '.registration_challenges WHERE email=$1', ['legacy-challenge@example.test'])).rows,
        [{ token_hash: null, sealed_token: null, delivery_status: 'closed' }]);
      assert.equal(Number((await pool.query('SELECT verified_at FROM ' + schema +
        ".email_verifications WHERE user_id='legacy-mixed'")).rows[0]?.verified_at), beforeOtp);
      await withPostgresClient(pool, async (client) => {
        await grantRegistrationPrivileges(client, target.name, role, 'context');
        await grantEmailVerificationPrivileges(client, target.name, role, true);
        await grantInvitationDeliveryPrivileges(client, target.name, role);
      });
      const otpChecker = appPool();
      try { await verifyEmailOtpReadiness(otpChecker, target.name, testDatabaseName); }
      finally { await otpChecker.end(); }
      const storage = createPostgresStorage(appPool(), target.name, { ownerMembership: true });
      const competitor = createPostgresStorage(appPool(), target.name, { ownerMembership: true });
      try {
        assert.equal(await storage.read((tx) => tx.registrationEmailExists('mixed@example.test')), true);
        assert.equal((await storage.read((tx) => tx.findUserById('legacy-mixed')))?.email, 'Mixed@Example.Test');
        await exercise(storage, competitor);
        await attempts(storage, competitor);
        assert.equal((await pool.query('SELECT 1 FROM ' + schema + '.users WHERE email=$1', [victim])).rowCount, 1);

        for (const uncertain of [false, true]) {
          const address = uncertain ? 'unknown@example.test' : 'rollback@example.test';
          const mock = new MockEmailProvider();
          const email = new EmailService(mock, 500);
          const worker = new EmailRegistration(storage, email, config);
          const { context } = await worker.startRegistration(address);
          await worker.processOne();
          const permit = await worker.confirm(address, tokenFrom(mock), context);
          const faultyPool = appPool();
          faultyPool.once('acquire', (client: PoolClient) => {
            const query = client.query;
            let wroteAccount = false;
            t.mock.method(client, 'query', (...args: unknown[]) => {
              if (String(args[0]).startsWith('INSERT INTO ' + schema + '.users')) wroteAccount = true;
              if (wroteAccount && args[0] === 'COMMIT') {
                return Promise.resolve(Reflect.apply(query, client, [uncertain ? 'COMMIT' : 'ROLLBACK'])).then((result) => {
                  if (uncertain) throw new Error('lost PostgreSQL COMMIT acknowledgement');
                  return result;
                });
              }
              return Reflect.apply(query, client, args);
            });
          });
          const faulty = createPostgresStorage(faultyPool, target.name);
          const http = await serve(faulty, new EmailRegistration(faulty, email, config), email);
          const mute = t.mock.method(console, 'error', () => {});
          try {
            const response = await http.call('/registration/complete', 'POST', { ...person, email: permit.email, authorization: permit.authorization, context });
            assert.equal(response.status, 500);
            assert.doesNotMatch(await response.text(), /token|authorization|synthetic/);
            assert.equal(Boolean(await storage.read((tx) => tx.findUserByEmail(address))), uncertain);
            assert.equal(Boolean((await storage.read((tx) => tx.findRegistration(address)))?.authorization_hash), !uncertain);
            if (uncertain) {
              await assert.rejects(faulty.write({ kind: 'registration', email: address }, async () => assert.fail('fenced')), { code: 'COMMIT_UNKNOWN' });
            } else {
              assert.equal((await worker.complete({ ...person, ...permit, context })).email, address);
            }
          } finally { mute.mock.restore(); await http.close(); await faulty.close(); }
        }
      } finally { await Promise.all([storage.close(), competitor.close()]); }
    });
  } finally { await pool.end(); }
});
