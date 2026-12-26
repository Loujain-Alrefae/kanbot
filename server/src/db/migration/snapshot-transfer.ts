import { isDeepStrictEqual } from 'node:util';
import { join } from 'node:path';
import { DatabaseError, type PoolClient } from 'pg';
import { migrationManifest, readInitialMigration } from '../postgres/migrate.js';
import { createPostgresPool, withPostgresClient } from '../postgres/pool.js';
import type { PostgresConfig } from '../postgres/config.js';
import type { Data } from '../records.js';
import { verifyPostgresReadiness } from '../postgres/readiness.js';
import { collections, counts } from './preflight.js';
import { compare, insertRows } from './rows.js';
import { journalFor, type DestinationProof, type SnapshotProof, writeEvidence } from './rehearsal-journal.js';

export type SnapshotInput = { directory: string; snapshot: SnapshotProof; bytes: Buffer };
type TransferInput = Omit<SnapshotInput, 'bytes'> & { data: Data; report: unknown };

interface TransferTarget {
  schema: string;
  database: string;
  lockKey: string;
  toolVersion: string;
  checkTargetBeforeAttempt?: boolean;
  assertIdentity(client: PoolClient): Promise<void>;
  readConfig(raw: string | undefined): PostgresConfig;
}

function verificationFailureCode(error: unknown, destinationAvailable: boolean) {
  if (error instanceof Error) {
    const code = 'code' in error ? error.code : undefined;
    if (typeof code === 'string' && /^(?:POSTGRES_[A-Z_]+|[0-9A-Z]{5})$/.test(code)) return code;
    if (/^REHEARSAL_(?:DESTINATION_CHANGED|MIGRATION_HISTORY)$/.test(error.message)) return error.message;
    const connection = /^Could not acquire a PostgreSQL connection(?: \((ECONNREFUSED|ETIMEDOUT|ECONNRESET|[0-9A-Z]{5})\))?\.$/.exec(error.message);
    if (connection) return connection[1] ? `POSTGRES_CONNECTION_${connection[1]}` : 'POSTGRES_CONNECTION_FAILED';
  }
  return destinationAvailable ? 'POSTGRES_COMPARISON_FAILED' : 'POSTGRES_DESTINATION_CHECK_FAILED';
}

export async function assertEmptyMigrationDestination(schema: string, query: (sql: string) => Promise<{ rowCount: number | null }>) {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(schema)) throw new Error('Invalid transfer schema.');
  for (const name of collections) {
    if ((await query(`SELECT 1 FROM "${schema}".${name} LIMIT 1`)).rowCount !== 0) {
      throw new Error('REHEARSAL_DESTINATION_NOT_EMPTY');
    }
  }
}

export function createSnapshotTransfer({
  schema, database, lockKey, toolVersion, checkTargetBeforeAttempt, assertIdentity, readConfig,
}: TransferTarget) {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(schema)) throw new Error('Invalid transfer schema.');

  async function assertEmpty(client: PoolClient) {
    await assertEmptyMigrationDestination(schema, (sql) => client.query(sql));
  }

  async function assertIdle(client: PoolClient) {
    const { rows } = await client.query<{ idle: boolean }>(`
      SELECT NOT EXISTS (SELECT FROM pg_stat_activity WHERE datname=current_database()
        AND pid <> pg_backend_pid() AND backend_type = 'client backend') AS idle`);
    if (!rows[0]?.idle) throw new Error('REHEARSAL_DESTINATION_IN_USE');
  }

  async function identify(client: PoolClient): Promise<DestinationProof> {
    await assertIdentity(client);
    const expected = migrationManifest(await readInitialMigration());
    const { rows } = await client.query<{ databaseOid: string; schemaOid: string }>(
      'SELECT d.oid::text AS "databaseOid", n.oid::text AS "schemaOid" FROM pg_database d CROSS JOIN pg_namespace n WHERE d.datname=$1 AND n.nspname=$2',
      [database, schema],
    );
    const history = (await client.query<{ version: number; filename: string; checksum: string }>(
      `SELECT version, filename, checksum FROM "${schema}".schema_migrations ORDER BY version`,
    )).rows;
    const installed = history[0];
    if (!rows[0] || !installed || history.length !== 1 || expected.length !== 1 ||
        installed.version !== 1 || installed.filename !== expected[0]?.filename || installed.checksum !== expected[0]?.checksum) {
      throw new Error('REHEARSAL_MIGRATION_HISTORY');
    }
    return { ...rows[0], migrationChecksum: installed.checksum };
  }

  async function locked<T>(raw: string | undefined, run: (client: PoolClient) => Promise<T>) {
    const pool = createPostgresPool(readConfig(raw));
    try {
      await verifyPostgresReadiness(pool, schema, database);
      return await withPostgresClient(pool, async (client) => {
        await assertIdentity(client);
        await client.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [lockKey]);
        try { return await run(client); }
        finally {
          await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [lockKey]).catch(() => {});
        }
      });
    } finally { await pool.end(); }
  }

  async function internalMismatches(client: PoolClient, data: Data) {
    const mismatches: string[] = [];
    // The sequence names are fixed by the reviewed migration. SELECT does not advance them.
    for (const name of ['projects', 'sprints', 'todos'] as const) {
      const { rows } = await client.query<{ value: string; called: boolean }>(
        `SELECT last_value::text AS value, is_called AS called FROM "${schema}".${name}_insertion_ordinal_seq`,
      );
      if (rows[0]?.value !== String(data[name].length + 1) || rows[0]?.called !== false) mismatches.push(name);
      const ordinals = await client.query<{ value: string }>(
        `SELECT insertion_ordinal::text AS value FROM "${schema}".${name} ORDER BY insertion_ordinal`,
      );
      if (ordinals.rows.length !== data[name].length || ordinals.rows.some(({ value }, i) => value !== String(i + 1))) {
        mismatches.push(`${name}.insertion_ordinal`);
      }
    }
    return mismatches;
  }

  function sameSnapshot(recorded: SnapshotProof, supplied: SnapshotProof) {
    if (!isDeepStrictEqual(recorded, supplied)) throw new Error('REHEARSAL_SNAPSHOT_CHANGED');
  }

  async function importSnapshot(input: TransferInput, raw: string | undefined) {
    const { data, report } = input;
    const journal = journalFor(input.directory);
    await locked(raw, async (client) => {
      const previous = await journal.load();
      sameSnapshot(previous.snapshot, input.snapshot);
      if (previous.started) throw new Error('REHEARSAL_ATTEMPT_ALREADY_RECORDED');
      const target = await identify(client);
      if (checkTargetBeforeAttempt) {
        await assertIdle(client);
        await assertEmpty(client);
      }
      const attempt = await journal.start(target);
      let commitSent = false;
      let outcome: 'committed' | 'rolled-back' | 'unknown' = 'unknown';
      try {
        await client.query('BEGIN');
        if (!isDeepStrictEqual(target, await identify(client))) throw new Error('REHEARSAL_DESTINATION_CHANGED');
        await assertIdle(client);
        const tables = collections.map((name) => `"${schema}".${name}`);
        await client.query(`LOCK TABLE ${tables.join(', ')} IN ACCESS EXCLUSIVE MODE`);
        await assertEmpty(client);
        await insertRows(client, schema, data);
        await client.query('SET CONSTRAINTS ALL IMMEDIATE');
        const compared = await compare(client, schema, data);
        if (compared.differences.length || (await internalMismatches(client, data)).length) throw new Error('REHEARSAL_PRECOMMIT_MISMATCH');
        commitSent = true;
        const result = await client.query('COMMIT');
        if (result.command === 'COMMIT') outcome = 'committed';
        else if (result.command === 'ROLLBACK') outcome = 'rolled-back';
      } catch (error) {
        if (!commitSent || (error instanceof DatabaseError && error.severity === 'ERROR' && error.code && !/^(08|57P|40003)/.test(error.code))) {
          try { await client.query('ROLLBACK'); outcome = 'rolled-back'; } catch { /* Leave the outcome unresolved. */ }
        }
      }
      await journal.finish(attempt, outcome).catch(() => { throw new Error('REHEARSAL_COMMIT_OUTCOME_JOURNAL_UNCONFIRMED'); });
      if (outcome !== 'committed') throw new Error(outcome === 'unknown' ? 'MIGRATION_COMMIT_UNKNOWN' : 'REHEARSAL_IMPORT_ROLLED_BACK');
    });
    return { source: report, verification: await verifySnapshot(input, raw, 'post-commit') };
  }

  async function verifySnapshot(input: TransferInput, raw: string | undefined, phase: 'independent' | 'post-commit' | 'after-app') {
    const { data } = input;
    const saved = await journalFor(input.directory).load();
    sameSnapshot(saved.snapshot, input.snapshot);
    if (!saved.started) throw new Error('REHEARSAL_NO_ATTEMPT');
    const attempt = saved.started;
    let destinationAvailable = false;
    let failureCode: string | undefined;
    let result;
    try {
      result = await locked(raw, async (client) => {
        await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY');
        try {
          if (!isDeepStrictEqual(await identify(client), attempt.destination)) throw new Error('REHEARSAL_DESTINATION_CHANGED');
          destinationAvailable = true;
          const verification = await compare(client, schema, data);
          const internals = await internalMismatches(client, data);
          await client.query('COMMIT');
          return { verification, internals };
        } catch (error) {
          await client.query('ROLLBACK').catch(() => {});
          throw error;
        }
      });
    } catch (error) {
      // Unknown destination/read failure is evidence, never authority to retry.
      failureCode = verificationFailureCode(error, destinationAvailable);
      result = undefined;
    }
    const empty = result && Object.entries(result.verification.counts).every(([, count]) => count === 0) &&
      result.verification.differences.every(({ kind }) => kind === 'missing');
    const matches = result && !result.verification.differences.length && !result.internals.length;
    const manifest = {
      version: 1, toolVersion: toolVersion, phase, attemptId: attempt.attemptId,
      startedAt: attempt.at, verifiedAt: new Date().toISOString(), snapshot: input.snapshot,
      destination: { database, schema, ...attempt.destination }, migrationVersion: 1,
      sourceCounts: counts(data), recordedOutcome: saved.outcome?.state ?? 'unknown',
      status: !result ? 'destination-unavailable' : empty ? 'destination-empty' : matches ? 'matching' : 'destination-mismatch',
      destinationAvailable, failureCode, differences: result?.verification.differences,
      destinationCounts: result?.verification.counts, internalMismatches: result?.internals,
      applicationReadOnly: phase === 'after-app' && Boolean(matches) ? 'verified' : 'not-executed',
    };
    await writeEvidence(join(input.directory, `manifest-${phase}-${Date.now()}-${process.pid}.json`), manifest);
    return manifest;
  }

  return { importSnapshot, verifySnapshot };
}
