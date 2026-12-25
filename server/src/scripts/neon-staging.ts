import { assertNeon009Privileges, assertNeon009Schema, provisionNeon009Schema } from '../db/postgres/neon-staging-009.js';
import { isolateNeon009Process, readNeon009RuntimeSettings } from '../db/postgres/neon-staging-009-runtime.js';
import { randomBytes, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TLSSocket } from 'node:tls';
import { DatabaseError, type PoolClient } from 'pg';
import { provisionNeonStagingSchema } from '../db/postgres/migrate.js';
import { assertNeonStagingGrants, assertNeonStagingIdentity, readNeonStagingTarget } from '../db/postgres/neon-staging.js';
import { createPostgresPool, inPostgresTransaction, PostgresConnectionError, withPostgresClient } from '../db/postgres/pool.js';
import { verifyPostgresReadiness } from '../db/postgres/readiness.js';

async function expectDenied(client: PoolClient, sql: string) {
  await client.query('SAVEPOINT denied_operation');
  try {
    await client.query(sql);
    throw new Error('NEON_STAGING_EXCESS_PRIVILEGE');
  } catch (error) {
    if (!(error instanceof DatabaseError) || error.code !== '42501') throw error;
    await client.query('ROLLBACK TO SAVEPOINT denied_operation');
    await client.query('RELEASE SAVEPOINT denied_operation');
  }
}

async function inspect(role: 'migrator' | 'app' | 'reader', profile?: 9) {
  const target = readNeonStagingTarget(role, process.env, profile);
  const pool = createPostgresPool(target.connection);
  try {
    if (role === 'app' && !profile) await verifyPostgresReadiness(pool, target.schema, target.connection.database);
    return await withPostgresClient(pool, async (client) => {
      await assertNeonStagingIdentity(client, target);
      if (profile === 9 && role !== 'migrator') {
        await inPostgresTransaction(client, async () => {
          const name = '"' + target.schema + '"';
          await assertNeon009Schema(client, target);
          await assertNeon009Privileges(client, target, role);
          await expectDenied(client, `CREATE TABLE ${name}.m009_acl_probe (id integer)`);
          await expectDenied(client, `DELETE FROM ${name}.schema_migrations WHERE false`);
          await expectDenied(client, `UPDATE ${name}.users SET email=email WHERE false`);
          if (role === 'reader') {
            await expectDenied(client, `UPDATE ${name}.users SET name=name WHERE false`);
            await expectDenied(client, `DELETE FROM ${name}.projects WHERE false`);
          } else {
            await client.query(`EXPLAIN UPDATE ${name}.users SET name=name, session_version=session_version WHERE false`);
          }
        });
      } else if (role !== 'migrator') {
        await assertNeonStagingGrants(client, target);
        const name = `"${target.schema}"`;
        await inPostgresTransaction(client, async () => {
          await client.query(`SELECT version, checksum FROM ${name}.schema_migrations`);
          await expectDenied(client, `CREATE TABLE ${name}.p1_acl_probe (id integer)`);
          await expectDenied(client, `DELETE FROM ${name}.schema_migrations WHERE false`);
          await expectDenied(client, `UPDATE ${name}.users SET name = name WHERE false`);
          await expectDenied(client, `SELECT nextval('${name}.projects_insertion_ordinal_seq')`);
          if (role === 'reader') {
            await expectDenied(client, `DELETE FROM ${name}.projects WHERE false`);
            await expectDenied(client, `INSERT INTO ${name}.users SELECT * FROM ${name}.users WHERE false`);
          }
        });
      }
      const stream = client.connection.stream;
      if (!(stream instanceof TLSSocket)) throw new Error('NEON_STAGING_TLS');
      return { role, tls: stream.getProtocol(), certificateVerified: stream.authorized,
        channelBinding: 'required', denied: role === 'migrator' ? 0 : profile === 9 ? (role === 'app' ? 3 : 5) : role === 'app' ? 4 : 6 };
    });
  } finally { await pool.end(); }
}

try {
  const mode = process.argv[2];
  if (process.argv.length !== 3) throw new Error('NEON_STAGING_MODE');
  if (mode === 'm009-check') {
    console.log(JSON.stringify(await inspect('migrator', 9)));
  } else if (mode === 'm009-schema') {
    console.log(JSON.stringify({ appliedVersions: await provisionNeon009Schema() }));
  } else if (mode === 'm009-permissions') {
    console.log(JSON.stringify([await inspect('app', 9), await inspect('reader', 9)]));
  } else if (mode === 'check') {
    console.log(JSON.stringify(await inspect('migrator')));
  } else if (mode === 'schema') {
    const appliedVersions = await provisionNeonStagingSchema();
    console.log(JSON.stringify({ appliedVersions }));
  } else if (mode === 'permissions') {
    console.log(JSON.stringify([await inspect('app'), await inspect('reader')]));
  } else if (mode === 'serve' || mode === 'm009-serve') {
    const full = mode === 'm009-serve';
    if (full) {
      readNeonStagingTarget('app', process.env, 9);
      isolateNeon009Process(process.env, readNeon009RuntimeSettings().origin);
    } else {
      readNeonStagingTarget('app');
      process.env.NODE_ENV = 'test';
      process.env.AI_API_KEY = '';
      process.env.JWT_SECRET = randomBytes(32).toString('hex');
      process.env.CLIENT_ORIGIN = 'http://localhost:5173';
      process.env.DOTENV_CONFIG_PATH = join(tmpdir(), `kanbot-neon-${randomUUID()}.env`);
      process.env.DOTENV_OVERRIDE = 'false';
      process.env.DOTENV_CONFIG_OVERRIDE = 'false';
    }
    const { prepareNeonStagingApplication, prepareNeon009Application } = await import('../composition.js');
    const { runApplication } = await import('../http-lifecycle.js');
    const runtime = runApplication(full ? prepareNeon009Application : prepareNeonStagingApplication, {
      signals: true,
      onShutdownError() {
        console.error('NEON_STAGING_SHUTDOWN_FAILED');
        process.exitCode = 1;
      },
    });
    const address = (await runtime.ready)?.address();
    if (address && typeof address !== 'string') console.log(`NEON_STAGING_HTTP http://127.0.0.1:${address.port}/api`);
  } else throw new Error('NEON_STAGING_MODE');
} catch (error) {
  const tag = error instanceof PostgresConnectionError ? error.code ?? 'NEON_STAGING_FAILED' :
    error instanceof Error && /^NEON_STAGING_[A-Z_]{1,60}$/.test(error.message) ? error.message :
    error instanceof Error && 'code' in error && typeof error.code === 'string' &&
      /^(?:POSTGRES_[A-Z_]+|[0-9A-Z]{5})$/.test(error.code) ? error.code : 'NEON_STAGING_FAILED';
  console.error(tag);
  process.exitCode = 1;
}
