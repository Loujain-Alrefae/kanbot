import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { test } from 'node:test';
import { Client, Pool } from 'pg';
import { journalFor, type SnapshotProof } from '../db/migration/rehearsal-journal.js';
import { createSnapshotTransfer } from '../db/migration/snapshot-transfer.js';
import { assertLocalCutoverConfig, isLocalCutoverTarget } from '../db/postgres/local-cutover.js';
import { verifyLocalCutoverApplicationReadiness, verifyPostgresReadiness } from '../db/postgres/readiness.js';
import { testFile } from './storage-fixtures.js';

const config = {
  host: '127.0.0.1', port: 5432, database: 'kanbot_local', user: 'kanbot_local_app', password: 'synthetic-only',
};

test('local cutover is restricted to the approved role, loopback and schema', () => {
  assert.doesNotThrow(() => assertLocalCutoverConfig(config, 'kanbot'));
  for (const alternate of [
    { host: 'localhost' }, { port: 5433 }, { database: 'kanbot_b31_test' }, { database: 'kanbot_b4_rehearsal' },
    { user: 'postgres' }, { user: 'kanbot_local_reader' }, { user: 'kanbot_local_migrator' },
  ]) {
    assert.throws(() => assertLocalCutoverConfig({ ...config, ...alternate }, 'kanbot'),
      { code: 'POSTGRES_LOCAL_TARGET_REFUSED' });
  }
  assert.throws(() => assertLocalCutoverConfig(config, 'public'), { code: 'POSTGRES_LOCAL_TARGET_REFUSED' });
  for (const user of ['kanbot_local_app', 'kanbot_local_reader', 'kanbot_local_migrator']) {
    assert.equal(isLocalCutoverTarget({ ...config, database: 'restore_fixture', user }, 'another_schema'), true);
  }
  assert.equal(isLocalCutoverTarget({ ...config, database: 'restore_fixture', user: 'another_user' }, 'kanbot'), true);
  assert.equal(isLocalCutoverTarget({ ...config, database: 'generic', user: 'another_user' }, 'fixture'), false);
});

test('migration readiness does not require the application role on the local final schema', async (t) => {
  const pool = new Pool();
  t.after(() => pool.end());
  const client = Object.assign(new Client(), { release() {} });
  let requiredRole: unknown;
  t.mock.method(pool, 'connect', async () => client);
  t.mock.method(client, 'query', async (sql: string, values?: unknown[]) => {
    if (sql.includes('rolcanlogin')) {
      requiredRole = values?.[2];
      return { rows: [{ approved: requiredRole === 'kanbot_local_migrator' }] };
    }
    if (sql.includes('AS target, EXISTS')) return { rows: [{ target: true, history: false }] };
    return { rows: [] };
  });

  await assert.rejects(verifyPostgresReadiness(pool, 'kanbot', 'kanbot_local'), { code: 'POSTGRES_MIGRATIONS_REQUIRED' });
  assert.equal(requiredRole, undefined);
  await assert.rejects(verifyLocalCutoverApplicationReadiness(pool), { code: 'POSTGRES_DEDICATED_IDENTITY' });
  assert.equal(requiredRole, 'kanbot_local_app');
  await assert.rejects(verifyLocalCutoverApplicationReadiness(pool, 7), { code: 'POSTGRES_DEDICATED_IDENTITY' });
  assert.equal(requiredRole, 'kanbot_local_app');
});

test('a verification connection failure records a safe code without driver details', async (t) => {
  const { directory } = await testFile(t);
  const snapshot: SnapshotProof = {
    sourceId: '00000001:0000000000000001', snapshotId: '00000001:0000000000000002',
    sha256: 'a'.repeat(64), bytes: 2,
  };
  const journal = journalFor(directory);
  await journal.initialize(snapshot);
  const id = await journal.start({ databaseOid: '42', schemaOid: '43', migrationChecksum: 'b'.repeat(64) });
  await journal.finish(id, 'committed');
  const transfer = createSnapshotTransfer({
    schema: 'fixture', database: 'fixture', lockKey: 'fixture', toolVersion: 'test',
    async assertIdentity() { assert.fail('Unexpected destination connection'); },
    readConfig() { throw Object.assign(new Error('synthetic-secret-and-connection-url'), { code: '28P01' }); },
  });
  const manifest = await transfer.verifySnapshot({
    directory, snapshot, report: {}, data: { users: [], projects: [], sprints: [], todos: [] },
  }, undefined, 'independent');
  assert.equal(manifest.status, 'destination-unavailable');
  assert.equal(manifest.destinationAvailable, false);
  assert.equal(manifest.recordedOutcome, 'committed');
  assert.equal(manifest.failureCode, '28P01');
  assert.doesNotMatch(JSON.stringify(manifest), /synthetic-secret/);
});

test('a failed PostgreSQL startup cannot open JSON or expose an HTTP listener', async (t) => {
  const endpoint = createServer((socket) => socket.destroy());
  endpoint.listen(0, '127.0.0.1');
  await once(endpoint, 'listening');
  t.after(() => new Promise<void>((resolve) => endpoint.close(() => resolve())));
  const address = endpoint.address();
  assert.ok(address && typeof address !== 'string');
  process.env.DOTENV_CONFIG_PATH = 'nonexistent-local-cutover-test.env';
  process.env.NODE_ENV = 'development';
  process.env.STORAGE = 'postgres';
  process.env.POSTGRES_SCHEMA = 'fixture';
  process.env.DATABASE_URL = `postgresql://fixture:synthetic@127.0.0.1:${address.port}/fixture`;
  process.env.AI_API_KEY = ' ';
  const { prepareApplication } = await import('../composition.js');
  const { runApplication } = await import('../http-lifecycle.js');
  let openedJson = false;
  const runtime = runApplication(() => prepareApplication({ listen: { port: 0 } }, async () => {
    openedJson = true;
    throw new Error('JSON opened during PostgreSQL startup');
  }));
  await assert.rejects(runtime.ready, { code: 'POSTGRES_STARTUP_FAILED' });
  assert.equal(openedJson, false);
});
