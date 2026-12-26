import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, rmdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rootCertificates, TLSSocket, type PeerCertificate } from 'node:tls';
import { test } from 'node:test';
import { Pool } from 'pg';
import { assertNeon009Manifest, provisionNeon009WithPool } from '../db/postgres/neon-staging-009.js';
import { isolateNeon009Process, readNeon009RuntimeSettings, withNeon009Inbox } from '../db/postgres/neon-staging-009-runtime.js';
import { readNeonStagingTarget } from '../db/postgres/neon-staging.js';
import { createPostgresPool } from '../db/postgres/pool.js';
import { migrationCatalogDigest, readUpgradeManifest } from '../db/postgres/upgrade009.js';
import { MockEmailProvider } from '../email/provider.js';

const host = 'ep-staging.example.us-west-2.aws.neon.tech';
const production = 'ep-production.example.us-west-2.aws.neon.tech';
const schema = 'kanbot_m009_' + 'a'.repeat(32);
const base = `postgresql://kanbot_m009_migrator:synthetic@${host}/kanbot_m009`;
const tls = '?sslmode=verify-full&channel_binding=require';
const environment = {
  NEON_M009_HOST: host, NEON_PRODUCTION_HOST: production, NEON_M009_SCHEMA: schema,
  NEON_M009_MIGRATOR_URL: base + tls,
};
const target = readNeonStagingTarget('migrator', environment, 9);

test('Migration 009 scopes explicit CA trust to its pool and verifies the approved hostname', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'kanbot-m009-ca-'));
  const bundle = join(directory, 'ca bundle.pem');
  try {
    const pem = rootCertificates[0]!;
    await writeFile(bundle, pem);
    const staged = readNeonStagingTarget('migrator', { ...environment, NEON_M009_CA_BUNDLE: bundle }, 9);
    const defaultTrust = readNeonStagingTarget('migrator', { ...environment, PGSSLROOTCERT: 'system' }, 9);
    assert.equal(defaultTrust.connection.sslCa, undefined);
    const pool = createPostgresPool(staged.connection);
    try {
      const ssl = pool.options.ssl;
      assert.ok(ssl && typeof ssl === 'object' && ssl.checkServerIdentity);
      assert.deepEqual(ssl.ca, [pem]);
      assert.equal(ssl.rejectUnauthorized, true);
      const certificate = (name: string) => ({ subjectaltname: 'DNS:' + name } as PeerCertificate);
      assert.equal(ssl.checkServerIdentity(production, certificate(host)), undefined);
      const mismatch = ssl.checkServerIdentity(host, certificate(production));
      assert.match(mismatch?.message ?? '', /does not match certificate/);
      assert.equal(pool.options.enableChannelBinding, true);
    } finally { await pool.end(); }
    const legacy = readNeonStagingTarget('migrator', {
      NEON_STAGING_HOST: host, NEON_PRODUCTION_HOST: production,
      NEON_STAGING_SCHEMA: 'kanbot_p1_' + 'a'.repeat(32),
      NEON_STAGING_MIGRATOR_URL: (base + tls).replace('kanbot_m009_migrator', 'kanbot_p1_migrator').replace('/kanbot_m009', '/kanbot'),
      NEON_M009_CA_BUNDLE: bundle,
    });
    assert.equal(legacy.connection.sslCa, undefined);
    for (const invalid of ['', directory, join(directory, 'missing.pem')]) {
      assert.throws(() => readNeonStagingTarget('migrator', { ...environment, NEON_M009_CA_BUNDLE: invalid }, 9),
        { message: 'NEON_STAGING_M009_CA_BUNDLE' });
    }
    await writeFile(bundle, '-----BEGIN CERTIFICATE-----\ninvalid\n-----END CERTIFICATE-----');
    assert.throws(() => readNeonStagingTarget('migrator', { ...environment, NEON_M009_CA_BUNDLE: bundle }, 9),
      { message: 'NEON_STAGING_M009_CA_BUNDLE' });
  } finally {
    await rm(bundle, { force: true });
    await rmdir(directory);
  }
});

test('Migration 009 requires its own direct hostname, identity, TLS and channel binding', () => {
  assert.equal(target.profile, 9);
  for (const url of [base + '?channel_binding=require', base + '?sslmode=verify-full', base + tls + '&sslmode=require',
    (base + tls).replace(host, production), (base + tls).replace(host, 'ep-unapproved.example.us-west-2.aws.neon.tech'),
    (base + tls).replace('/kanbot_m009', '/kanbot'), (base + tls).replace('_migrator', '_app')]) {
    assert.throws(() => readNeonStagingTarget('migrator', { ...environment, NEON_M009_MIGRATOR_URL: url }, 9));
  }
  assert.throws(() => readNeonStagingTarget('migrator', { ...environment, NEON_M009_HOST: production }, 9));
  assert.throws(() => readNeonStagingTarget('migrator', { ...environment, NEON_M009_SCHEMA: schema.replace('m009', 'p1') }, 9));
});

test('Migration 009 pins all nine migration filenames and versions', async () => {
  const manifest = await readUpgradeManifest();
  assertNeon009Manifest(manifest);
  assert.throws(() => assertNeon009Manifest(manifest.slice(0, 8)));
  assert.throws(() => assertNeon009Manifest(manifest.map((entry, index) =>
    index === 3 ? { ...entry, filename: '004_wrong.sql' } : entry)));
  assert.throws(() => assertNeon009Manifest([...manifest].reverse()));
});

async function fixture(fault?: 'migration' | 'owner' | 'marker' | 'history' | 'checksum' | 'objects' | 'acl' | 'records' | 'identity') {
  const manifest = await readUpgradeManifest();
  let created = fault !== undefined && fault !== 'migration' && fault !== 'identity';
  const history = created ? [...manifest] : [];
  const log: string[] = [];
  function fixtureStream() {
    const stream = new TLSSocket(new Socket());
    stream.authorized = true;
    return stream;
  }
  const client = {
    host, connection: { stream: fixtureStream() },
    release(discard: boolean) { log.push(discard ? 'DISCARD' : 'RELEASE'); this.connection.stream.destroy(); },
    async query(sql: string, args: unknown[] = []) {
      log.push(sql);
      const result = (rows: unknown[] = []) => ({ rows, rowCount: rows.length });
      if (sql.includes("shobj_description(d.oid")) return result([{ approved: fault !== 'identity' }]);
      if (sql.includes("obj_description(oid, 'pg_namespace')")) return result(created ? [{
        owner: fault === 'owner' ? 'other_owner' : 'kanbot_m009_migrator',
        marker: fault === 'marker' ? 'kanbot:p1:synthetic-schema:v1' :
          'kanbot:m009:synthetic-schema:v1:' + migrationCatalogDigest([]),
      }] : []);
      if (sql.startsWith('CREATE SCHEMA')) created = true;
      if (sql.includes('SELECT version, filename, checksum FROM')) return result(history
        .filter((entry) => fault !== 'history' || entry.version !== 1)
        .map((entry) => fault === 'checksum' && entry.version === 1 ? { ...entry, checksum: '0'.repeat(64) } : entry));
      if (sql.includes('INSERT INTO schema_migrations')) history.push(manifest[Number(args[0]) - 1]!);
      if (fault === 'migration' && sql === manifest[4]!.sql) throw new Error('deterministic SQL failure');
      if (sql.includes("SELECT 'relation' AS kind")) return result([]);
      if (sql.includes('AS clean')) return result([{ clean: fault !== 'objects' }]);
      if (sql.includes('WITH actor AS')) return result([{ approved: fault !== 'acl' }]);
      if (fault === 'records' && sql.includes('.notification_deliveries LIMIT 1')) return result([{}]);
      return result();
    },
  };
  const pool = { connect: async () => client } as unknown as Pool;
  return { log, provision: async () => {
    // A repeated run leases a new transport, while the test state represents the same database.
    if (client.connection.stream.destroyed) client.connection.stream = fixtureStream();
    return provisionNeon009WithPool(pool, target);
  } };
}

test('provisions all nine migrations and repeats without schema mutations', async () => {
  const { log, provision } = await fixture();
  assert.deepEqual(await provision(), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.ok(log.some((sql) => sql.includes('pg_advisory_xact_lock')));
  assert.ok(log.some((sql) => sql.includes('GRANT SELECT, INSERT, UPDATE (read_at)')));
  assert.ok(log.some((sql) => sql.includes('GRANT UPDATE (name, job_title, bio, password_hash, session_version)')));
  assert.deepEqual(log.slice(-2), ['COMMIT', 'RELEASE']);
  log.length = 0;
  assert.deepEqual(await provision(), []);
  assert.ok(log.some((sql) => sql.startsWith('LOCK TABLE')));
  assert.equal(log.some((sql) => /(?:CREATE SCHEMA|COMMENT ON SCHEMA|^\s*GRANT )/.test(sql)), false);
});

test('rolls back provisioning and refuses unsafe existing schemas or effective grants', async () => {
  for (const [fault, reason] of [
    ['migration', /migration 5 failed/], ['owner', /SCHEMA_IDENTITY/], ['marker', /SCHEMA_IDENTITY/],
    ['history', /HISTORY/], ['checksum', /HISTORY/], ['objects', /OBJECTS/],
    ['acl', /GRANTS/], ['records', /NOT_EMPTY/], ['identity', /IDENTITY/],
  ] as const) {
    const { log, provision } = await fixture(fault);
    await assert.rejects(provision, reason, fault);
    assert.deepEqual(log.slice(-2), ['ROLLBACK', 'DISCARD']);
    assert.ok(!log.includes('COMMIT'));
    if (fault !== 'migration') assert.ok(!log.some((sql) => sql.startsWith('CREATE SCHEMA')));
  }
});

const key = (byte: number) => Buffer.alloc(32, byte).toString('base64url');
test('staging ignores normal application credentials and requires independent mock email keys', () => {
  const settings = {
    NODE_ENV: 'production', DATABASE_URL: 'synthetic ignored', DOTENV_KEY: 'synthetic ignored', AI_API_KEY: 'synthetic ignored',
    EMAIL_PROVIDER: 'emailjs', EMAILJS_PRIVATE_KEY: 'synthetic ignored',
    NEON_M009_OUTBOX_KEY: key(1), NEON_M009_OTP_KEY: key(2), NEON_M009_INBOX_KEY: key(3),
  };
  const config = readNeon009RuntimeSettings(settings);
  assert.equal(config.email.provider, 'mock');
  assert.equal(config.email.emailJs, undefined);
  assert.throws(() => readNeon009RuntimeSettings({ ...settings, NEON_M009_OTP_KEY: key(1) }));
  assert.throws(() => readNeon009RuntimeSettings({ ...settings, NEON_M009_INBOX_KEY: undefined }));
  assert.throws(() => readNeon009RuntimeSettings({ ...settings, NEON_M009_CLIENT_ORIGIN: 'https://example.com' }));
  const isolated: NodeJS.ProcessEnv = { ...settings };
  isolateNeon009Process(isolated, config.origin);
  assert.equal(isolated.NODE_ENV, 'test');
  assert.equal(isolated.AI_API_KEY, '');
  assert.equal(isolated.STORAGE, 'postgres');
  for (const variable of ['DATABASE_URL', 'EMAIL_PROVIDER', 'EMAILJS_PRIVATE_KEY', 'DOTENV_KEY']) {
    assert.equal(isolated[variable], undefined);
  }
  assert.equal(readNeon009RuntimeSettings(isolated).email.otpKey.toString('base64url'), key(2));
});

test('the loopback mock inbox requires its staging key and returns only synthetic mail', async () => {
  const mock = new MockEmailProvider();
  for (const email of ['staging@example.test', 'excluded@example.com']) {
    await mock.send({ sender: { email: 'kanbot@example.test' }, recipient: { email }, subject: 'Mock', text: 'Synthetic', html: '' },
      new AbortController().signal);
  }
  const server = createServer(withNeon009Inbox((_req, res) => res.end('app'), mock, Buffer.from(key(3), 'base64url')));
  server.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const origin = 'http://127.0.0.1:' + address.port;
    assert.equal(await (await fetch(origin)).text(), 'app');
    assert.equal((await fetch(origin + '/__kanbot_m009/inbox')).status, 404);
    const response = await fetch(origin + '/__kanbot_m009/inbox', { headers: { Authorization: 'Bearer ' + key(3) } });
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), [{ recipient: 'staging@example.test', subject: 'Mock', text: 'Synthetic' }]);
  } finally {
    server.close();
    await once(server, 'close');
  }
});

test('guarded composition closes its pool when full PostgreSQL readiness fails', async (t) => {
  const original = { ...process.env };
  t.after(() => {
    for (const name of Object.keys(process.env)) if (!(name in original)) delete process.env[name];
    Object.assign(process.env, original);
  });
  Object.assign(process.env, environment, {
    NEON_M009_APP_URL: (base + tls).replace('_migrator', '_app'),
    NEON_M009_OUTBOX_KEY: key(1), NEON_M009_OTP_KEY: key(2), NEON_M009_INBOX_KEY: key(3),
  });
  isolateNeon009Process(process.env, 'http://localhost:5173');
  const { prepareNeon009Application } = await import('../composition.js');
  const query = t.mock.fn(async (_sql: string) => ({ rows: [] }));
  const release = t.mock.fn();
  const connect = t.mock.method(Pool.prototype, 'connect', async () => ({
    host, connection: { stream: new Socket() }, query, release,
  }));
  const end = t.mock.method(Pool.prototype, 'end', async () => {});
  await assert.rejects(prepareNeon009Application, { message: 'NEON_STAGING_TLS' });
  assert.equal(connect.mock.callCount(), 1);
  assert.deepEqual(query.mock.calls.map(({ arguments: args }) => args[0]),
    ['BEGIN', 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY', 'ROLLBACK']);
  assert.deepEqual(release.mock.calls[0]?.arguments, [true]);
  assert.equal(end.mock.callCount(), 1);
});

test('M009 reminder override requires current UTC midnight and one fixture task', () => {
  const settings = { NEON_M009_OUTBOX_KEY: key(1), NEON_M009_OTP_KEY: key(2), NEON_M009_INBOX_KEY: key(3) };
  const now = Date.parse('2026-12-26T14:00:00Z');
  const from = '2026-12-26T00:00:00Z';
  const taskId = 'c0ffee00-abcd-4123-a123-123456789012';
  assert.equal(readNeon009RuntimeSettings(settings, now).reminderTest, undefined);
  const input = { ...settings, TASK_REMINDERS_FROM: 'ignored', NEON_M009_REMINDERS_FROM: from,
    NEON_M009_REMINDER_TASK_ID: taskId };
  isolateNeon009Process(input, 'http://localhost:5173');
  assert.equal('TASK_REMINDERS_FROM' in input, false);
  assert.deepEqual(readNeon009RuntimeSettings(input, now).reminderTest,
    { utcDay: '2026-12-26', beginning: Date.parse(from), taskId });
  for (const bad of ['', '2026-12-25T00:00:00Z', '2026-12-27T00:00:00Z', '2026-12-26T01:00:00Z', '2026-12-26']) {
    assert.throws(() => readNeon009RuntimeSettings({ ...input, NEON_M009_REMINDERS_FROM: bad }, now),
      /NEON_STAGING_M009_REMINDER_SETTINGS/);
  }
  assert.throws(() => readNeon009RuntimeSettings({ ...input, NEON_M009_REMINDER_TASK_ID: undefined }, now),
    /NEON_STAGING_M009_REMINDER_SETTINGS/);
  assert.throws(() => readNeon009RuntimeSettings({ ...input, NEON_M009_REMINDERS_FROM: undefined }, now),
    /NEON_STAGING_M009_REMINDER_SETTINGS/);
});
