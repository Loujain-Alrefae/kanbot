import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Pool, PoolClient } from 'pg';
import { createPostgresPool, inPostgresTransaction, withPostgresClient } from './pool.js';
import { assertNeonStagingIdentity, neonStagingRoles, neonStagingSchemaMarker, readNeonStagingTarget } from './neon-staging.js';
import { assertRealRehearsalIdentity, realRehearsal } from './real-rehearsal.js';
import { assertLocalFinalIdentity, localFinal } from './local-final.js';
import type { PostgresTestSchema } from './test-database.js';

const migrationDirectory = fileURLToPath(new URL('./migrations/', import.meta.url));

export interface Migration {
  readonly version: number;
  readonly filename: string;
  readonly sql: string;
}

export function migrationManifest(migrations: readonly Migration[]) {
  return migrations.map((migration) => ({
    ...migration,
    checksum: createHash('sha256').update(migration.sql.replaceAll('\r\n', '\n')).digest('hex'),
  }));
}

export async function readMigrations(directory = migrationDirectory): Promise<Migration[]> {
  const files = (await readdir(directory, { withFileTypes: true }))
    .filter((entry) => entry.name.endsWith('.sql'))
    .sort((a, b) => a.name.localeCompare(b.name, 'en'));
  if (!files.length) throw new Error('No PostgreSQL migrations were found.');
  return Promise.all(files.map(async (entry, index) => {
    const version = index + 1;
    if (!entry.isFile() || !/^\d{3}_[a-z0-9_]+\.sql$/.test(entry.name) || Number(entry.name.slice(0, 3)) !== version) {
      throw new Error('PostgreSQL migration names must use consecutive, unique versions starting at 001.');
    }
    return { version, filename: entry.name, sql: await readFile(join(directory, entry.name), 'utf8') };
  }));
}

/** Compatibility manifest for the pre-membership application and import tooling. */
export async function readInitialMigration(): Promise<Migration[]> {
  const [initial] = await readMigrations();
  if (initial?.filename !== '001_initial.sql') throw new Error('The initial PostgreSQL migration is missing.');
  return [initial];
}

export async function readProjectMembersMigrations(): Promise<Migration[]> {
  const migrations = (await readMigrations()).slice(0, 2);
  if (migrations[1]?.filename !== '002_project_members.sql') throw new Error('The membership migration is missing.');
  return migrations;
}

/** Serialize concurrent runs within the owned test schema. Only explicit calls apply migrations. */
export async function migrateTestSchema(target: PostgresTestSchema, migrations: readonly Migration[]): Promise<number[]> {
  const { name, pool } = target;
  if (!/^kanbot_b31_[a-f0-9]{32}$/.test(name) || !migrations.length ||
      migrations.some(({ version, filename, sql }, index) => version !== index + 1 ||
        !/^\d{3}_[a-z0-9_]+\.sql$/.test(filename) || Number(filename.slice(0, 3)) !== version || !sql.trim())) {
    throw new Error('Invalid PostgreSQL migration target or sequence.');
  }
  return withPostgresClient(pool, (client) => inPostgresTransaction(client, async () => {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('kanbot:b31:migrations:' || $1, 0))", [name]);
    return applyMigrations(client, name, migrations);
  }));
}

/** Provision the approved rehearsal schema only. No application rows are imported. */
export async function provisionRealRehearsalSchema(pool: Pool): Promise<number[]> {
  return provisionMigrationSchema(pool, realRehearsal.schema, 'kanbot:b4:rehearsal:provision:' + realRehearsal.schema,
    (client) => assertRealRehearsalIdentity(client, 'import'));
}

/** Provision the approved local final schema only. No application rows are imported. */
export async function provisionLocalFinalSchema(pool: Pool): Promise<number[]> {
  return provisionMigrationSchema(pool, localFinal.schema, localFinal.marker,
    (client) => assertLocalFinalIdentity(client, 'import'));
}

export async function provisionNeonStagingSchema() {
  const target = readNeonStagingTarget('migrator');
  const migrations = await readInitialMigration();
  const pool = createPostgresPool(target.connection);
  const name = `"${target.schema}"`;
  const key = 'kanbot:p1:neon-staging:' + target.schema;
  const { app, reader, migrator } = neonStagingRoles;
  try {
    return await withPostgresClient(pool, async (client) => {
      await assertNeonStagingIdentity(client, target);
      const { rows } = await client.query<{ locked: boolean }>(
        'SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked', [key]);
      if (!rows[0]?.locked) throw new Error('NEON_STAGING_IN_USE');
      try {
        return await inPostgresTransaction(client, async () => {
          await assertNeonStagingIdentity(client, target);
          const existing = (await client.query<{ owner: string; marker: string }>(
            "SELECT pg_get_userbyid(nspowner) AS owner, obj_description(oid, 'pg_namespace') AS marker FROM pg_namespace WHERE nspname=$1",
            [target.schema])).rows[0];
          if (existing) {
            if (existing.owner !== migrator || existing.marker !== neonStagingSchemaMarker) throw new Error('NEON_STAGING_SCHEMA_EXISTS');
            for (const table of ['users', 'projects', 'sprints', 'todos']) {
              if ((await client.query(`SELECT 1 FROM ${name}.${table} LIMIT 1`)).rowCount) throw new Error('NEON_STAGING_SCHEMA_NOT_EMPTY');
            }
          } else {
            await client.query(`CREATE SCHEMA ${name}`);
            await client.query(`COMMENT ON SCHEMA ${name} IS '${neonStagingSchemaMarker}'`);
          }
          const applied = await applyMigrations(client, target.schema, migrations);
          await client.query(`REVOKE ALL ON SCHEMA ${name} FROM PUBLIC`);
          await client.query(`GRANT USAGE ON SCHEMA ${name} TO "${app}", "${reader}"`);
          await client.query(`GRANT SELECT ON ${name}.schema_migrations, ${name}.users, ${name}.projects, ${name}.sprints, ${name}.todos TO "${app}", "${reader}"`);
          await client.query(`GRANT INSERT ON ${name}.users TO "${app}"`);
          await client.query(`GRANT INSERT, UPDATE, DELETE ON ${name}.projects, ${name}.sprints, ${name}.todos TO "${app}"`);
          await client.query(`GRANT SELECT ON ${name}.projects_insertion_ordinal_seq, ${name}.sprints_insertion_ordinal_seq, ${name}.todos_insertion_ordinal_seq TO "${reader}"`);
          return applied;
        });
      } finally {
        await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [key]).catch(() => {});
      }
    });
  } finally { await pool.end(); }
}

async function provisionMigrationSchema(pool: Pool, schema: string, marker: string, assertIdentity: (client: PoolClient) => Promise<void>) {
  const migrations = await readInitialMigration();
  return withPostgresClient(pool, (client) => inPostgresTransaction(client, async () => {
    await assertIdentity(client);
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [marker]);
    const { rows } = await client.query<{ history: boolean; empty: boolean }>(`
      SELECT to_regclass(format('%I.schema_migrations', $1::text)) IS NOT NULL AS history,
        NOT EXISTS (SELECT FROM pg_class WHERE relnamespace = to_regnamespace($1)
                    UNION ALL SELECT FROM pg_proc WHERE pronamespace = to_regnamespace($1)
                    UNION ALL SELECT FROM pg_type WHERE typnamespace = to_regnamespace($1)) AS empty`, [schema]);
    if (rows[0]?.history) {
      for (const table of ['users', 'projects', 'sprints', 'todos']) {
        const check = await client.query(`SELECT 1 FROM "${schema}".${table} LIMIT 1`);
        if (check.rowCount) throw new Error('Rehearsal provisioning refuses a schema containing application records.');
      }
    } else if (!rows[0]?.empty) {
      throw new Error('Rehearsal provisioning refuses existing objects without migration history.');
    }
    return applyMigrations(client, schema, migrations);
  }));
}

export async function applyMigrations(client: PoolClient, name: string, migrations: readonly Migration[]) {
  const manifest = migrationManifest(migrations);
  await client.query(`SET LOCAL search_path TO "${name}", pg_catalog`);
  await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version integer PRIMARY KEY CHECK (version > 0),
        filename text NOT NULL UNIQUE,
        checksum text NOT NULL CHECK (checksum ~ '^[0-9a-f]{64}$'),
        applied_at timestamptz NOT NULL DEFAULT current_timestamp
      )
    `);
  const history = (await client.query<{ version: number; filename: string; checksum: string }>(
    'SELECT version, filename, checksum FROM schema_migrations ORDER BY version',
  )).rows;
  for (const [index, saved] of history.entries()) {
    const expected = manifest[index];
    if (saved.version !== expected?.version || saved.filename !== expected.filename || saved.checksum !== expected.checksum) {
      throw new Error(`PostgreSQL migration history mismatch at version ${saved.version}.`);
    }
  }
  const applied: number[] = [];
  for (const migration of manifest.slice(history.length)) {
    try {
      await client.query(migration.sql);
      await client.query('INSERT INTO schema_migrations (version, filename, checksum) VALUES ($1, $2, $3)',
        [migration.version, migration.filename, migration.checksum]);
    } catch {
      throw new Error(`PostgreSQL migration ${migration.version} failed inside the transaction.`);
    }
    applied.push(migration.version);
  }
  return applied;
}
