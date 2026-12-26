import { X509Certificate } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { TLSSocket } from 'node:tls';
import type { PoolClient } from 'pg';
import { maxPostgresConnectionTimeoutMillis, readRuntimePostgresConfig, type PostgresConfig } from './config.js';

export const neonStagingRoles = Object.freeze({
  migrator: 'kanbot_p1_migrator', app: 'kanbot_p1_app', reader: 'kanbot_p1_reader',
});
export const neonStagingMarker = 'kanbot:p1:neon-staging:v1';
export const neonStagingSchemaMarker = 'kanbot:p1:synthetic-schema:v1';
export const neon009Roles = Object.freeze({
  migrator: 'kanbot_m009_migrator', app: 'kanbot_m009_app', reader: 'kanbot_m009_reader',
});
export const neon009Marker = 'kanbot:m009:neon-staging:v1';
export const neon009Database = 'kanbot_m009';
type Role = keyof typeof neonStagingRoles;
export interface NeonStagingTarget {
  connection: PostgresConfig;
  schema: string;
  role: Role;
  profile?: 9;
}

function stagingError(code: string) { return new Error('NEON_STAGING_' + code); }

function readNeon009CaBundle(path: string): string[] {
  try {
    if (!statSync(path).isFile()) throw new Error();
    const certificates = readFileSync(path, 'utf8').match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g);
    if (!certificates?.length || certificates.some((pem) => !new X509Certificate(pem).ca)) throw new Error();
    return certificates;
  } catch {
    throw stagingError('M009_CA_BUNDLE');
  }
}

export function readNeonStagingTarget(role: Role, env = process.env, profile?: 9): NeonStagingTarget {
  const prefix = profile === 9 ? 'NEON_M009' : 'NEON_STAGING';
  const host = env[prefix + '_HOST'];
  const production = env.NEON_PRODUCTION_HOST;
  const schema = env[prefix + '_SCHEMA'];
  const direct = /^ep-(?![a-z0-9-]*-pooler\.)[a-z0-9-]+(?:\.[a-z0-9-]+)+\.neon\.tech$/;
  if (!host || !production || host === production || !direct.test(host) || !direct.test(production) ||
      !schema || !(profile === 9 ? /^kanbot_m009_[a-f0-9]{32}$/ : /^kanbot_p1_[a-f0-9]{32}$/).test(schema)) throw stagingError('TARGET');
  const raw = env[`${prefix}_${role.toUpperCase()}_URL`];
  if (!raw) throw stagingError('CREDENTIAL_REQUIRED');
  const { connection } = readRuntimePostgresConfig(raw, schema);
  if (connection.host !== host || connection.port !== 5432 || connection.database !== (profile === 9 ? neon009Database : 'kanbot') ||
      connection.user !== (profile === 9 ? neon009Roles : neonStagingRoles)[role] || !connection.ssl || !connection.requireChannelBinding) {
    throw stagingError('TARGET');
  }
  if (profile === 9 && !new URL(raw).searchParams.has('sslmode')) throw stagingError('TLS');
  const configuredTimeout = env[prefix + '_CONNECT_TIMEOUT_SECONDS'];
  const seconds = Number(configuredTimeout ?? maxPostgresConnectionTimeoutMillis / 1_000);
  const connectionTimeoutMillis = seconds * 1_000;
  if (!Number.isInteger(seconds) || seconds < 1 || connectionTimeoutMillis > maxPostgresConnectionTimeoutMillis ||
      (configuredTimeout !== undefined && configuredTimeout !== String(seconds))) {
    throw stagingError('INVALID_CONNECTION_TIMEOUT');
  }
  const caBundle = profile === 9 ? env.NEON_M009_CA_BUNDLE : undefined;
  const sslCa = caBundle === undefined ? undefined : readNeon009CaBundle(caBundle);
  return { connection: { ...connection, connectionTimeoutMillis, ...(sslCa && { sslCa }) }, schema, role,
    ...(profile === 9 && { profile }) };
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
      AND ($4::boolean OR NOT has_database_privilege(d.oid, 'CREATE,TEMP'))
      AND (NOT $5::boolean OR (d.datdba<>r.oid AND (NOT $4::boolean OR
        (has_database_privilege(d.oid, 'CREATE') AND NOT has_database_privilege(d.oid, 'TEMP,CREATE WITH GRANT OPTION'))))) AS approved
    FROM pg_database d CROSS JOIN pg_roles r
    WHERE d.datname = $1 AND r.rolname = $2`,
    [target.connection.database, (target.profile === 9 ? neon009Roles : neonStagingRoles)[target.role],
      target.profile === 9 ? neon009Marker : neonStagingMarker, target.role === 'migrator', target.profile === 9]);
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
