import type { Pool, PoolClient } from 'pg';
import { migrationManifest, readMigrations } from './migrate.js';
import { inPostgresTransaction, withPostgresClient } from './pool.js';
import { assertRealRehearsalReadOnly, realRehearsal } from './real-rehearsal.js';
import { assertLocalFinalReadOnly, localFinal } from './local-final.js';
import { assertLocalCutoverReadiness } from './local-cutover.js';

const tables = {
  schema_migrations: 'version:int4 filename checksum applied_at:timestamptz',
  users: 'id name email password_hash created_at',
  projects: 'id user_id name key description next_todo_number:int8 next_sprint_number:int8 created_at updated_at insertion_ordinal:int8!',
  sprints: 'id project_id name goal start_date? end_date? status started_at? completed_at? completed_stats:jsonb? summary:jsonb? created_at updated_at insertion_ordinal:int8!',
  todos: 'id project_id sprint_id? key title description type status priority story_points:int2? labels:_text due_date? todo_order:int8 created_at updated_at completed_at? insertion_ordinal:int8!',
};
const requiredObjects = [
  'schema_migrations_pkey', 'schema_migrations_filename_key', 'schema_migrations_version_check', 'schema_migrations_checksum_check',
  'users_pkey', 'users_email_key', 'projects_pkey', 'projects_user_id_fkey', 'projects_user_id_key_key',
  'projects_next_todo_number_check', 'projects_next_sprint_number_check', 'projects_insertion_ordinal_key', 'projects_insertion_ordinal_check',
  'sprints_pkey', 'sprints_project_id_fkey', 'sprints_project_id_id_key', 'sprints_status_check',
  'sprints_completed_stats_check', 'sprints_summary_check', 'sprints_insertion_ordinal_key', 'sprints_insertion_ordinal_check',
  'todos_pkey', 'todos_project_id_fkey', 'todos_sprint_in_project', 'todos_todo_order_check',
  'todos_insertion_ordinal_key', 'todos_insertion_ordinal_check', 'todos_labels_check', 'todos_status_check',
  'todos_type_check', 'todos_priority_check', 'todos_story_points_check',
  'projects_by_owner_updated', 'one_active_sprint_per_project', 'sprints_by_project_status',
  'completed_sprints_by_project', 'todos_by_project_sprint_order', 'todos_by_board_column',
];

function notReady(code: string, message: string) {
  return Object.assign(new Error(message), { code });
}

export async function verifyPostgresReadiness(pool: Pool, schema: string, database: string) {
  const registrationOnly = schema === localFinal.schema && database === localFinal.database;
  return verifyReadiness(pool, schema, database, undefined, registrationOnly);
}

export async function verifyLocalCutoverApplicationReadiness(pool: Pool) {
  return verifyReadiness(pool, localFinal.schema, localFinal.database, undefined, true, assertLocalCutoverReadiness);
}

export async function verifyRealRehearsalReadiness(pool: Pool) {
  return verifyReadiness(pool, realRehearsal.schema, realRehearsal.database, assertRealRehearsalReadOnly);
}

export async function verifyLocalFinalReadiness(pool: Pool) {
  return verifyReadiness(pool, localFinal.schema, localFinal.database, assertLocalFinalReadOnly);
}

async function verifyReadiness(pool: Pool, schema: string, database: string,
  checkReader?: (client: PoolClient) => Promise<void>, registrationOnly = false,
  checkApplication?: (client: PoolClient) => Promise<void>) {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(schema)) throw notReady('POSTGRES_SCHEMA_INVALID', 'Invalid PostgreSQL schema.');
  const expected = migrationManifest(await readMigrations());
  await withPostgresClient(pool, (client) => inPostgresTransaction(client, async () => {
    await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    if (checkReader) await checkReader(client);
    if (checkApplication) await checkApplication(client);
    const catalog = await client.query<{ target: boolean; history: boolean }>(`
      SELECT current_database() = $2 AND EXISTS (
        SELECT FROM pg_catalog.pg_namespace WHERE nspname = $1 AND has_schema_privilege(oid, 'USAGE')
      ) AS target, EXISTS (
        SELECT FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = $1 AND c.relname = 'schema_migrations' AND c.relkind = 'r'
      ) AS history`, [schema, database]);
    if (!catalog.rows[0]?.target) throw notReady('POSTGRES_SCHEMA_INVALID', 'Database or schema does not match the selected target.');
    if (!catalog.rows[0]?.history) throw notReady('POSTGRES_MIGRATIONS_REQUIRED', 'The selected schema has no migration history.');
    const history = await client.query<{ version: number; filename: string; checksum: string }>(
      `SELECT version, filename, checksum FROM "${schema}".schema_migrations ORDER BY version`,
    ).catch(() => { throw notReady('POSTGRES_MIGRATION_HISTORY', 'PostgreSQL migration history cannot be read.'); });
    if (history.rows.length !== expected.length || history.rows.some((row, i) =>
      row.version !== expected[i]?.version || row.filename !== expected[i]?.filename || row.checksum !== expected[i]?.checksum)) {
      throw notReady('POSTGRES_MIGRATION_HISTORY', 'PostgreSQL migration history or checksum is incompatible.');
    }

    const { rows } = await client.query<{ table_name: string; column_name: string; data_type: string; required: boolean; identity: string }>(`
      SELECT c.relname AS table_name, a.attname AS column_name, t.typname AS data_type,
             a.attnotnull AS required, a.attidentity AS identity
      FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
      WHERE n.nspname = $1 AND c.relkind = 'r' AND NOT c.relrowsecurity
        AND a.attnum > 0 AND NOT a.attisdropped AND t.typnamespace = 'pg_catalog'::regnamespace
        AND has_table_privilege(c.oid, 'SELECT')
        AND ($2::boolean OR c.relname = 'schema_migrations' OR (has_table_privilege(c.oid,'INSERT')
          AND (($3::boolean AND c.relname = 'users') OR
               (has_table_privilege(c.oid,'UPDATE') AND has_table_privilege(c.oid,'DELETE')))))`,
      [schema, Boolean(checkReader), registrationOnly]);
    const actualColumns = new Set(rows.map(({ table_name, column_name, data_type, required, identity }) =>
      `${table_name}.${column_name}:${data_type}${identity === 'd' ? '!' : required ? '' : '?'}`));
    const expectedColumns = Object.entries(tables).flatMap(([table, columns]) =>
      columns.split(' ').map((column) => `${table}.${column.includes(':') ? column : column.replace(/(\?)?$/, ':text$1')}`));
    const { rows: objects } = await client.query<{ name: string }>(`
      SELECT con.conname::text AS name
      FROM pg_catalog.pg_constraint con JOIN pg_catalog.pg_namespace ns ON ns.oid = con.connamespace
      WHERE ns.nspname = $1 AND con.convalidated
      UNION
      SELECT idx.relname::text FROM pg_catalog.pg_class idx JOIN pg_catalog.pg_namespace ns ON ns.oid = idx.relnamespace
      JOIN pg_catalog.pg_index i ON i.indexrelid = idx.oid
      WHERE ns.nspname = $1 AND i.indisvalid AND i.indisready
        AND (idx.relname <> 'one_active_sprint_per_project' OR
          (i.indisunique AND i.indpred IS NOT NULL AND i.indrelid = to_regclass(format('%I.sprints', $1::text))
           AND pg_get_indexdef(i.indexrelid, 1, false) = 'project_id'
           AND pg_get_expr(i.indpred, i.indrelid) = '(status = ''active''::text)'))`, [schema]);
    const objectNames = new Set(objects.map(({ name }) => name));
    if (expectedColumns.some((column) => !actualColumns.has(column)) || requiredObjects.some((name) => !objectNames.has(name))) {
      throw notReady('POSTGRES_SCHEMA_INCOMPLETE', 'PostgreSQL schema is incomplete or inaccessible.');
    }
  }));
}
