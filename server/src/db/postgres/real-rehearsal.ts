import type { PoolClient } from 'pg';
import type { PostgresConfig } from './config.js';

export const realRehearsal = Object.freeze({
  database: 'kanbot_b4_rehearsal',
  schema: 'rehearsal',
  marker: 'kanbot:b4:real-data-rehearsal:v1',
  host: '127.0.0.1',
  port: 5432,
  roles: Object.freeze({ import: 'kanbot_b4_import', reader: 'kanbot_b4_reader' }),
});

type Role = keyof typeof realRehearsal.roles;
type DedicatedRole = Role | 'app';
export interface DedicatedMigrationTarget {
  database: string;
  schema: string;
  marker: string;
  host: string;
  port: number;
  roles: Readonly<Record<Role, string> & { app?: string }>;
  databaseOwner?: string;
}

export function readRealRehearsalConfig(raw: string | undefined, usage: Role): PostgresConfig {
  return readDedicatedMigrationConfig(realRehearsal, raw, usage);
}

export function readDedicatedMigrationConfig(target: DedicatedMigrationTarget, raw: string | undefined, usage: DedicatedRole): PostgresConfig {
  const { host, port, database, roles } = target;
  const user = roles[usage];
  try {
    if (!user || !raw || /[?#\u0000-\u0020\u007f]/.test(raw)) throw new Error();
    const url = new URL(raw);
    const password = decodeURIComponent(url.password);
    if (!['postgres:', 'postgresql:'].includes(url.protocol) || url.hostname !== host || Number(url.port || port) !== port ||
        url.pathname !== `/${database}` || decodeURIComponent(url.username) !== user || !password ||
        password.includes('\u0000')) throw new Error();
    return { host, port, database, user, password };
  } catch {
    throw new Error(`The dedicated rehearsal URL must use ${user} at ${host}:${port}/${database}.`);
  }
}

export async function assertRealRehearsalIdentity(client: PoolClient, usage: Role) {
  await assertDedicatedMigrationIdentity(realRehearsal, client, usage);
}

export async function assertDedicatedMigrationIdentity(target: DedicatedMigrationTarget, client: PoolClient, usage: DedicatedRole) {
  const { database, schema, marker, host, port, roles, databaseOwner } = target;
  const user = roles[usage];
  if (!user) throw new Error('Unapproved dedicated PostgreSQL role.');
  const { rows } = await client.query<{ approved: boolean }>(`
    SELECT host(inet_server_addr()) = $5 AND host(inet_client_addr()) = $5 AND inet_server_port() = $6
      AND current_database() = $1 AND current_user = $3 AND session_user = current_user
      AND current_setting('server_version_num')::int BETWEEN 170000 AND 179999
      AND pg_encoding_to_char(d.encoding) = 'UTF8'
      AND shobj_description(d.oid, 'pg_database') = $4
      AND pg_get_userbyid(n.nspowner) = $7 AND pg_get_userbyid(d.datdba) NOT IN ($7, $8)
      AND ($9::text IS NULL OR pg_get_userbyid(d.datdba) = $9)
      AND NOT has_database_privilege('public', d.oid, 'CONNECT')
      AND NOT has_database_privilege(d.oid, 'CREATE,TEMP')
      AND r.rolcanlogin AND NOT (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls)
      AND NOT EXISTS (SELECT FROM pg_auth_members gm WHERE gm.member = r.oid) AS approved
    FROM pg_database d CROSS JOIN pg_roles r CROSS JOIN pg_namespace n
    WHERE d.datname = $1 AND r.rolname = $3 AND n.nspname = $2`,
    [database, schema, user, marker, host, port, roles.import, roles.reader, databaseOwner ?? null]);
  if (!rows[0]?.approved) {
    throw Object.assign(new Error('The dedicated database identity, ownership, marker or role privileges are not approved.'), {
      code: 'POSTGRES_DEDICATED_IDENTITY',
    });
  }
}

export async function assertRealRehearsalReadOnly(client: PoolClient) {
  await assertRealRehearsalIdentity(client, 'reader');
  await assertRehearsalReaderGrants(client, realRehearsal.schema, realRehearsal.roles.import);
}

/** Catalog-only checks shared with the independent synthetic ACL proof. */
export async function assertRehearsalReaderGrants(client: PoolClient, schema: string, owner: string) {
  const { rows } = await client.query<{ approved: boolean }>(`
    SELECT NOT EXISTS (
      SELECT FROM pg_namespace n
      WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
         AND has_schema_privilege(n.oid, 'CREATE')
    ) AND NOT EXISTS (
      SELECT FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema' AND (
        (c.relkind IN ('r','p','v','m','f') AND (
            has_table_privilege(c.oid, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN,SELECT WITH GRANT OPTION')
            OR has_any_column_privilege(c.oid, 'INSERT,UPDATE,REFERENCES,SELECT WITH GRANT OPTION')
            OR c.relowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)))
        OR (c.relkind = 'S' AND (
            has_sequence_privilege(c.oid, 'USAGE,UPDATE,SELECT WITH GRANT OPTION')
            OR c.relowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)))
        OR (n.nspname = $1 AND c.relname IN ('schema_migrations','users','projects','sprints','todos')
            AND pg_get_userbyid(c.relowner) <> $2)
      )
    ) AND NOT EXISTS (
      SELECT FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
        AND p.prosecdef AND has_function_privilege(p.oid, 'EXECUTE')
    ) AND NOT EXISTS (
      SELECT FROM pg_foreign_server f WHERE has_server_privilege(f.oid, 'USAGE')
    ) AND NOT EXISTS (
      SELECT FROM pg_extension WHERE extname <> 'plpgsql'
    ) AS approved`, [schema, owner]);
  if (!rows[0]?.approved) throw new Error('The rehearsal reader can acquire write privileges or the rehearsal objects have unexpected owners.');
}
