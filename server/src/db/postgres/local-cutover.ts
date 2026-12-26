import type { PoolClient } from 'pg';
import { readLocalMigrationSettings } from '../local-migration-settings.js';
import type { PostgresConfig } from './config.js';
import { localFinal } from './local-final.js';
import { assertDedicatedMigrationIdentity } from './real-rehearsal.js';

const checksum = '55e8eccaa47bab95002ecf0f99cd43b0ecb31f959ef7c6a2a8d8eed6e1124942';

export type LocalCutoverVersion = 1 | 7 | 8 | 9;

export function isLocalCutoverTarget(connection: PostgresConfig, schema: string) {
  return connection.database === localFinal.database || Object.values(localFinal.roles).some((role) => role === connection.user) ||
    (schema === localFinal.schema && ['localhost', '127.0.0.1', '::1'].includes(connection.host));
}

export function assertLocalCutoverConfig(connection: PostgresConfig, schema: string) {
  if (connection.host !== localFinal.host || connection.port !== localFinal.port ||
      connection.database !== localFinal.database || connection.user !== localFinal.roles.app || schema !== localFinal.schema) {
    throw Object.assign(new Error('Use the approved loopback database, schema and application login.'), { code: 'POSTGRES_LOCAL_TARGET_REFUSED' });
  }
}

export async function assertLocalCutoverReadiness(client: PoolClient, version: LocalCutoverVersion) {
  await assertDedicatedMigrationIdentity(localFinal, client, 'app');
  const { databaseOid, schemaOid } = readLocalMigrationSettings().localFinal;
  const baseWrites = ['projects', 'sprints', 'todos'];
  const featureWrites = version >= 7 ? ['project_members', 'project_invitations', 'email_verifications',
    'registration_challenges', 'project_invitation_deliveries'] : [];
  if (version === 9) featureWrites.push('notifications', 'notification_preferences', 'notification_deliveries');
  const { rows } = await client.query<{ target: boolean; profile: boolean; idle: boolean; privileges: boolean }>(`
    SELECT d.oid::text = $1 AND n.oid::text = $2 AND EXISTS (
      SELECT FROM kanbot.schema_migrations WHERE version = 1 AND filename = '001_initial.sql' AND checksum = $3
    ) AS target,
    (SELECT count(*) FROM kanbot.schema_migrations) = $11 AS profile,
    NOT EXISTS (SELECT FROM pg_stat_activity WHERE datname = current_database()
      AND pid <> pg_backend_pid() AND usename IN ($4, $5, $6)) AS idle,
    NOT EXISTS (SELECT FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname <> 'information_schema'
      AND has_schema_privilege(oid, 'CREATE'))
    AND NOT EXISTS (
      SELECT FROM pg_class c JOIN pg_namespace ns ON ns.oid = c.relnamespace
      WHERE ns.nspname !~ '^pg_' AND ns.nspname <> 'information_schema' AND (
        (c.relkind = 'S' AND has_sequence_privilege(c.oid, 'USAGE,SELECT,UPDATE'))
        OR (c.relkind IN ('r','p','v','m','f') AND (
          c.relowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)
          OR has_table_privilege(c.oid, 'TRUNCATE,REFERENCES,TRIGGER,MAINTAIN,SELECT WITH GRANT OPTION,INSERT WITH GRANT OPTION,UPDATE WITH GRANT OPTION,DELETE WITH GRANT OPTION')
          OR has_any_column_privilege(c.oid, 'REFERENCES,SELECT WITH GRANT OPTION,INSERT WITH GRANT OPTION,UPDATE WITH GRANT OPTION')
          OR ($11 >= 7 AND (ns.nspname <> $7 OR NOT (c.relname = ANY($12::name[])))
            AND has_any_column_privilege(c.oid, 'SELECT'))
          OR ((ns.nspname <> $7 OR NOT (c.relname = ANY($8::name[])))
            AND (has_table_privilege(c.oid, 'INSERT') OR has_any_column_privilege(c.oid, 'INSERT')))
          OR ((ns.nspname <> $7 OR NOT (c.relname = ANY($9::name[])))
            AND (has_table_privilege(c.oid, 'UPDATE') OR has_any_column_privilege(c.oid, 'UPDATE')))
          OR ((ns.nspname <> $7 OR NOT (c.relname = ANY($10::name[])))
            AND has_table_privilege(c.oid, 'DELETE'))
        ))
      )
    ) AND NOT EXISTS (
      SELECT FROM pg_proc p JOIN pg_namespace ns ON ns.oid = p.pronamespace
      WHERE ns.nspname !~ '^pg_' AND ns.nspname <> 'information_schema' AND p.prosecdef AND has_function_privilege(p.oid, 'EXECUTE')
    ) AND NOT EXISTS (SELECT FROM pg_foreign_server f WHERE has_server_privilege(f.oid, 'USAGE')) AS privileges
    FROM pg_database d CROSS JOIN pg_namespace n WHERE d.datname = current_database() AND n.nspname = $7`,
    [databaseOid, schemaOid, checksum, localFinal.roles.app, localFinal.roles.import, localFinal.roles.reader, localFinal.schema,
      ['users', ...baseWrites, ...featureWrites], [...baseWrites, ...featureWrites, ...(version >= 8 ? ['users'] : [])],
      version >= 7 ? [...baseWrites, 'project_members'] : baseWrites, version,
      ['schema_migrations', 'users', ...baseWrites, ...featureWrites]]);
  if (!rows[0]?.target) throw Object.assign(new Error('Local database identity or migration history changed.'), { code: 'POSTGRES_LOCAL_IDENTITY' });
  if (!rows[0].profile) throw Object.assign(new Error('Local migration history does not match the requested startup profile.'), { code: 'POSTGRES_MIGRATION_HISTORY' });
  if (!rows[0].idle) throw Object.assign(new Error('Close other Kanbot database clients.'), { code: 'POSTGRES_LOCAL_IN_USE' });
  if (!rows[0].privileges) throw Object.assign(new Error('Unexpected application role privileges.'), { code: 'POSTGRES_LOCAL_PRIVILEGES' });
}

