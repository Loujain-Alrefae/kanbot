import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type Socket } from 'node:net';
import { test } from 'node:test';
import { Client } from 'pg';
import { ChannelBoundPostgresClient, verifyBoundPostgresClient } from '../db/postgres/channel-binding.js';
import { readPostgresTestConfig, readRuntimePostgresConfig } from '../db/postgres/config.js';
import { readNeonStagingTarget } from '../db/postgres/neon-staging.js';
import { createPostgresPool, PostgresConnectionError, withPostgresClient } from '../db/postgres/pool.js';

const stagingHost = 'ep-staging.abcd.us-west-2.aws.neon.tech';
const production = 'ep-production.abcd.us-west-2.aws.neon.tech';
const url = `postgresql://kanbot_p1_app:synthetic-only@${stagingHost}/kanbot`;
const secure = url + '?sslmode=require&channel_binding=require';
const schema = 'kanbot_p1_' + 'a'.repeat(32);
const environment = {
  NEON_STAGING_HOST: stagingHost,
  NEON_PRODUCTION_HOST: production,
  NEON_STAGING_SCHEMA: schema,
  NEON_STAGING_APP_URL: secure,
};

test('standard Neon parameters select TLS and mandatory channel binding', async () => {
  const { connection } = readRuntimePostgresConfig(secure, schema);
  assert.equal(connection.ssl, true);
  assert.equal(connection.requireChannelBinding, true);
  const pool = createPostgresPool(connection);
  try {
    assert.equal(pool.options.connectionTimeoutMillis, 3_000);
    assert.ok(pool.options.ssl && typeof pool.options.ssl === 'object');
    assert.equal(pool.options.ssl.rejectUnauthorized, true);
    assert.equal(typeof pool.options.ssl.checkServerIdentity, 'function');
    assert.equal(pool.options.enableChannelBinding, true);
    assert.equal(pool.options.Client, ChannelBoundPostgresClient);
    assert.equal(pool.options.verify, verifyBoundPostgresClient);
  } finally { await pool.end(); }
});

test('only a validated staging target defaults to a thirty-second connection timeout', async () => {
  for (const [configured, millis] of [[undefined, 30_000], ['30', 30_000], ['12', 12_000]] as const) {
    const target = readNeonStagingTarget('app', { ...environment, NEON_STAGING_CONNECT_TIMEOUT_SECONDS: configured });
    const pool = createPostgresPool(target.connection);
    try { assert.equal(pool.options.connectionTimeoutMillis, millis); }
    finally { await pool.end(); }
  }
  for (const value of ['', '0', '-1', '1.5', '31', 'Infinity', '3e1', '30 ']) {
    assert.throws(() => readNeonStagingTarget('app', { ...environment, NEON_STAGING_CONNECT_TIMEOUT_SECONDS: value }),
      { message: 'NEON_STAGING_INVALID_CONNECTION_TIMEOUT' });
  }
  const { connection } = readRuntimePostgresConfig(secure, schema);
  for (const connectionTimeoutMillis of [0, -1, 2.5, NaN, Infinity, 30_001]) {
    assert.throws(() => createPostgresPool({ ...connection, connectionTimeoutMillis }), /PostgreSQL connection timeout/);
  }
});

test('an accepted TCP connection that stalls startup reaches the pool deadline without retry', { timeout: 5_000 }, async () => {
  let attempts = 0;
  let socket: Socket | undefined;
  const server = createServer((connection) => {
    attempts++;
    socket = connection;
    connection.resume();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const pool = createPostgresPool({
    ...readNeonStagingTarget('app', environment).connection,
    host: '127.0.0.1',
    port: address.port,
    connectionTimeoutMillis: 500,
  });
  try {
    await assert.rejects(withPostgresClient(pool, async () => assert.fail('Unexpected lease')),
      { code: 'POSTGRES_CONNECTION_TIMEOUT' });
    assert.equal(attempts, 1);
    assert.equal(pool.totalCount, 0);
  } finally {
    await pool.end();
    socket?.destroy();
    const closed = once(server, 'close');
    server.close();
    await closed;
  }
});

test('preserves safe connection diagnostics and discards raw details', async (context) => {
  const pool = createPostgresPool(readRuntimePostgresConfig(secure, schema).connection);
  const rawDetails = 'postgresql://fixture:synthetic-secret@example.invalid/fixture';
  try {
    for (const [failure, expected] of [
      [Object.assign(new Error(rawDetails), { code: 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY' }), 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY'],
      [Object.assign(new Error(rawDetails), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' }), 'ERR_TLS_CERT_ALTNAME_INVALID'],
      [Object.assign(new Error(rawDetails), { code: '28P01' }), '28P01'],
      [Object.assign(new Error(rawDetails), { code: 'PG_CHANNEL_BINDING_REQUIRED' }), 'PG_CHANNEL_BINDING_REQUIRED'],
      [new Error('SASL: Only mechanism(s) SCRAM-SHA-256-PLUS and SCRAM-SHA-256 are supported'), 'PG_CHANNEL_BINDING_REQUIRED'],
      [new Error('The server does not support SSL connections'), 'POSTGRES_TLS_UNAVAILABLE'],
      [new Error('Connection terminated due to connection timeout', { cause: new Error(rawDetails) }), 'POSTGRES_CONNECTION_TIMEOUT'],
      [new Error('timeout expired'), 'POSTGRES_CONNECTION_TIMEOUT'],
      [new Error('timeout exceeded when trying to connect'), 'POSTGRES_CONNECTION_TIMEOUT'],
      [Object.assign(new Error(rawDetails), { code: rawDetails }), undefined],
    ] as const) {
      const connect = context.mock.method(pool, 'connect', async () => { throw failure; });
      await assert.rejects(withPostgresClient(pool, async () => assert.fail('Unexpected lease')), (error) => {
        assert.ok(error instanceof PostgresConnectionError);
        assert.equal(error.code, expected);
        assert.equal(error.message, expected ? `Could not acquire a PostgreSQL connection (${expected}).` :
          'Could not acquire a PostgreSQL connection.');
        assert.equal(error.cause, undefined);
        return true;
      });
      connect.mock.restore();
    }
  } finally { await pool.end(); }
});

for (const options of [
  '?sslmode=disable', '?sslmode=verify-ca', '?sslmode=prefer', '?channel_binding=disable',
  '?channel_binding=prefer', '?sslmode=require&sslmode=verify-full', '?sslmode=require&host=other',
  '?channel_binding=require&channel_binding=require', '?connect_timeout=30', '#fragment',
]) {
  test(`reject runtime URL options ${options}`, () => {
    assert.throws(() => readRuntimePostgresConfig(url + options, schema),
      { code: 'INVALID_POSTGRES_CONFIGURATION', message: /^PostgreSQL requires an explicit DATABASE_URL/ });
  });
}

test('keeps localhost plaintext, its three-second timeout and local testing guards separate', async () => {
  const local = 'postgresql://fixture:synthetic-only@127.0.0.1:5432/fixture';
  const { connection } = readRuntimePostgresConfig(local, 'public');
  assert.equal(connection.ssl, false);
  assert.equal(connection.requireChannelBinding, false);
  const pool = createPostgresPool(connection);
  try { assert.equal(pool.options.connectionTimeoutMillis, 3_000); }
  finally { await pool.end(); }
  assert.throws(() => readRuntimePostgresConfig(local + '?channel_binding=require', 'public'));
  assert.throws(() => readPostgresTestConfig({ TEST_DATABASE_URL: secure }));
});

test('the bound client offers only SCRAM-PLUS and refuses unsecured or unbound leases', () => {
  const client = new ChannelBoundPostgresClient();
  const plain = { mechanisms: ['SCRAM-SHA-256'] };
  client.connection.emit('authenticationSASL', plain);
  assert.deepEqual(plain.mechanisms, []);
  const mixed = { mechanisms: ['SCRAM-SHA-256', 'SCRAM-SHA-256-PLUS'] };
  client.connection.emit('authenticationSASL', mixed);
  assert.deepEqual(mixed.mechanisms, ['SCRAM-SHA-256-PLUS']);
  const unset = Object.assign(new Client(), { release() {} });
  assert.throws(() => verifyBoundPostgresClient(unset, (error) => { throw error; }), { code: 'PG_CHANNEL_BINDING_REQUIRED' });
});

test('staging requires exact, distinct direct endpoints and scoped credentials', () => {
  assert.equal(readNeonStagingTarget('app', environment).connection.host, stagingHost);
  const pooler = stagingHost.replace('ep-staging.', 'ep-staging-pooler.');
  for (const alternate of [
    { NEON_STAGING_HOST: production }, { NEON_PRODUCTION_HOST: stagingHost }, { NEON_PRODUCTION_HOST: '' },
    { NEON_STAGING_HOST: pooler, NEON_STAGING_APP_URL: secure.replace(stagingHost, pooler) },
    { NEON_STAGING_APP_URL: secure.replace(stagingHost, production) },
    { NEON_STAGING_APP_URL: secure.replace('kanbot_p1_app', 'kanbot_owner') },
    { NEON_STAGING_APP_URL: secure.replace('/kanbot?', '/postgres?') },
    { NEON_STAGING_APP_URL: url + '?sslmode=require' }, { NEON_STAGING_SCHEMA: 'public' },
    { NEON_STAGING_APP_URL: '', DATABASE_URL: secure },
  ]) {
    assert.throws(() => readNeonStagingTarget('app', { ...environment, ...alternate }), /NEON_STAGING_/);
  }
});
