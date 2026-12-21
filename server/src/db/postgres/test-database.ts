import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { isApprovedPostgresTestTarget, testDatabaseMarker, type PostgresConfig } from './config.js';
import { createPostgresPool, withPostgresClient } from './pool.js';

const ownedTestSchema = Symbol('ownedTestSchema');
const testRunLock = 1_914_728_301;
const ownedTargets = new WeakMap<PostgresTestSchema, { retain: boolean }>();

export interface PostgresTestSchema {
  readonly [ownedTestSchema]: true;
  readonly name: string;
  readonly pool: Pool;
  openApplicationPool(): Pool;
}

export function isOwnedPostgresTestSchema(target: PostgresTestSchema): boolean {
  return ownedTargets.has(target);
}

/** Retain the current invocation's schema while an import outcome is unresolved. */
export function retainOwnedPostgresTestSchema(target: PostgresTestSchema, retain: boolean) {
  const lifecycle = ownedTargets.get(target);
  if (!lifecycle) throw new Error('The PostgreSQL test schema is not owned by this invocation.');
  lifecycle.retain = retain;
}

interface DatabaseIdentity {
  database_name: string;
  host: string;
  port: number;
  role_name: string;
  marker: string | null;
  restricted_owner: boolean;
}

/** Create and discard only a schema owned by this invocation, on a dedicated empty local database. */
export async function withPostgresTestSchema<T>(
  pool: Pool,
  config: PostgresConfig,
  work: (schema: PostgresTestSchema) => Promise<T>,
  allowApplicationPool: () => boolean = () => true,
  openApplicationPool: (config: PostgresConfig) => Pool = createPostgresPool,
): Promise<T> {
  if (!isApprovedPostgresTestTarget(config)) {
    throw new Error('PostgreSQL test database identity, ownership, or isolation marker did not match.');
  }
  return withPostgresClient(pool, async (client) => {
    const identity = (await client.query<DatabaseIdentity>(`
      SELECT current_database() AS database_name, host(inet_server_addr()) AS host,
             inet_server_port() AS port, current_user AS role_name,
             shobj_description(d.oid, 'pg_database') AS marker,
             (d.datdba = r.oid AND session_user = current_user AND r.rolcanlogin AND NOT
                (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls)) AS restricted_owner
        FROM pg_database AS d CROSS JOIN pg_roles AS r
       WHERE d.datname = current_database() AND r.rolname = current_user
    `)).rows[0];
    if (!identity || identity.database_name !== config.database || identity.host !== config.host ||
        identity.port !== config.port || identity.role_name !== config.user ||
        identity.marker !== testDatabaseMarker || !identity.restricted_owner) {
      throw new Error('PostgreSQL test database identity, ownership, or isolation marker did not match.');
    }
    const applicationConfig = { ...config };

    await client.query('SELECT pg_advisory_lock($1)', [testRunLock]);
    try {
      const state = (await client.query<{ pristine: boolean }>(`
        SELECT NOT EXISTS (
          SELECT FROM pg_namespace WHERE nspname NOT IN ('information_schema', 'public') AND nspname !~ '^pg_'
          UNION ALL SELECT FROM pg_class WHERE relnamespace = to_regnamespace('public')
          UNION ALL SELECT FROM pg_proc WHERE pronamespace = to_regnamespace('public')
          UNION ALL SELECT FROM pg_type WHERE typnamespace = to_regnamespace('public')
          UNION ALL SELECT FROM pg_extension WHERE extname <> 'plpgsql'
        ) AS pristine
      `)).rows[0];
      if (!state?.pristine) throw new Error('The dedicated PostgreSQL test database was not empty.');

      const name = `kanbot_b31_${randomUUID().replaceAll('-', '')}`;
      await client.query(`CREATE SCHEMA "${name}"`);
      const target = Object.freeze<PostgresTestSchema>({
        [ownedTestSchema]: true, name, pool, openApplicationPool() {
          if (!ownedTargets.has(target) || !allowApplicationPool()) throw new Error('The isolated schema is not ready for application use.');
          return openApplicationPool(applicationConfig);
        },
      });
      const lifecycle = { retain: false };
      ownedTargets.set(target, lifecycle);
      try {
        return await work(target);
      } finally {
        ownedTargets.delete(target);
        if (!lifecycle.retain) await client.query(`DROP SCHEMA "${name}" CASCADE`);
      }
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [testRunLock]);
    }
  });
}
