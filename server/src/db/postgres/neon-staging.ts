import { TLSSocket } from 'node:tls';
import type { PoolClient } from 'pg';
import { maxPostgresConnectionTimeoutMillis, readRuntimePostgresConfig, type PostgresConfig } from './config.js';

export const neonStagingRoles = Object.freeze({
  migrator: 'kanbot_p1_migrator', app: 'kanbot_p1_app', reader: 'kanbot_p1_reader',
});
export const neonStagingMarker = 'kanbot:p1:neon-staging:v1';
export const neonStagingSchemaMarker = 'kanbot:p1:synthetic-schema:v1';
type Role = keyof typeof neonStagingRoles;
export interface NeonStagingTarget {
  connection: PostgresConfig;
  schema: string;
  role: Role;
}

function stagingError(code: string) { return new Error('NEON_STAGING_' + code); }

export function readNeonStagingTarget(role: Role, env = process.env): NeonStagingTarget {
  const { NEON_STAGING_HOST: host, NEON_PRODUCTION_HOST: production, NEON_STAGING_SCHEMA: schema } = env;
  const direct = /^ep-(?![a-z0-9-]*-pooler\.)[a-z0-9-]+(?:\.[a-z0-9-]+)+\.neon\.tech$/;
  if (!host || !production || host === production || !direct.test(host) || !direct.test(production) ||
      !schema || !/^kanbot_p1_[a-f0-9]{32}$/.test(schema)) throw stagingError('TARGET');
  const raw = env[`NEON_STAGING_${role.toUpperCase()}_URL`];
  if (!raw) throw stagingError('CREDENTIAL_REQUIRED');
  const { connection } = readRuntimePostgresConfig(raw, schema);
  if (connection.host !== host || connection.port !== 5432 || connection.database !== 'kanbot' ||
      connection.user !== neonStagingRoles[role] || !connection.ssl || !connection.requireChannelBinding) {
    throw stagingError('TARGET');
  }
  const configuredTimeout = env.NEON_STAGING_CONNECT_TIMEOUT_SECONDS;
  const seconds = Number(configuredTimeout ?? maxPostgresConnectionTimeoutMillis / 1_000);
  const connectionTimeoutMillis = seconds * 1_000;
  if (!Number.isInteger(seconds) || seconds < 1 || connectionTimeoutMillis > maxPostgresConnectionTimeoutMillis ||
      (configuredTimeout !== undefined && configuredTimeout !== String(seconds))) {
    throw stagingError('INVALID_CONNECTION_TIMEOUT');
  }
  return { connection: { ...connection, connectionTimeoutMillis }, schema, role };
}

export async function assertNeonStagingIdentity(client: PoolClient, target: NeonStagingTarget) {
  const stream = client.connection.stream;
  if (client.host !== target.connection.host || !(stream instanceof TLSSocket) || !stream.authorized) {
    throw stagingError('TLS');
  }
  const { rows } = await client.query<{ approved: boolean }>(`
    SELECT current_database() = $1 AND current_user = $2 AND session_user = current_user
      AND current_setting('server_version_num')::int BETWEEN 170000 AND 179999
      AND pg_encoding_to_char(d.encoding) = 'UTF8'
      AND shobj_description(d.oid, 'pg_database') = $3
      AND r.rolcanlogin AND NOT (r.rolinherit OR r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls)
      AND NOT EXISTS (SELECT FROM pg_auth_members gm WHERE gm.member = r.oid)
      AND ($4::boolean OR NOT has_database_privilege(d.oid, 'CREATE,TEMP')) AS approved
    FROM pg_database d CROSS JOIN pg_roles r
    WHERE d.datname = $1 AND r.rolname = $2`,
    [target.connection.database, neonStagingRoles[target.role], neonStagingMarker, target.role === 'migrator']);
  if (!rows[0]?.approved) throw stagingError('IDENTITY');
}

export async function assertNeonStagingGrants(client: PoolClient, target: NeonStagingTarget) {
  if (target.role === 'migrator') throw stagingError('ROLE');
  const { rows } = await client.query<{ name: string; approved: boolean }>(`
    SELECT c.relname AS name,
      has_schema_privilege(n.oid, 'USAGE') AND NOT has_schema_privilege(n.oid, 'CREATE')
      AND pg_get_userbyid(c.relowner) = $2 AND pg_get_userbyid(n.nspowner) = $2
      AND obj_description(n.oid, 'pg_namespace') = $3
      AND has_table_privilege(c.oid, 'SELECT')
      AND NOT has_table_privilege(c.oid, 'TRUNCATE,REFERENCES,TRIGGER,MAINTAIN,SELECT WITH GRANT OPTION,INSERT WITH GRANT OPTION,UPDATE WITH GRANT OPTION,DELETE WITH GRANT OPTION')
      AND NOT has_any_column_privilege(c.oid, 'REFERENCES,SELECT WITH GRANT OPTION,INSERT WITH GRANT OPTION,UPDATE WITH GRANT OPTION')
      AND has_any_column_privilege(c.oid, 'INSERT') = ($4::boolean AND c.relname <> 'schema_migrations')
      AND has_any_column_privilege(c.oid, 'UPDATE') = ($4::boolean AND c.relname IN ('projects','sprints','todos'))
      AND has_table_privilege(c.oid, 'DELETE') = ($4::boolean AND c.relname IN ('projects','sprints','todos'))
      AND NOT EXISTS (SELECT FROM pg_class s WHERE s.relnamespace = n.oid AND s.relkind = 'S'
        AND (has_sequence_privilege(s.oid, 'USAGE,UPDATE,SELECT WITH GRANT OPTION') OR
             has_sequence_privilege(s.oid, 'SELECT') IS DISTINCT FROM (NOT $4::boolean))) AS approved
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = $1 AND c.relkind = 'r'
      AND c.relname IN ('schema_migrations','users','projects','sprints','todos')`,
    [target.schema, neonStagingRoles.migrator, neonStagingSchemaMarker, target.role === 'app']);
  if (rows.length !== 5 || rows.some(({ approved }) => !approved)) throw stagingError('GRANTS');
}
