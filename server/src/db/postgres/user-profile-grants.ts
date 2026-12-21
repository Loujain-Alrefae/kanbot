import type { PoolClient } from 'pg';

export const userProfileUpdateColumns = ['name', 'job_title', 'bio', 'password_hash', 'session_version'] as const;

export async function grantUserProfilePrivileges(client: PoolClient, schema: string, appRole: string) {
  if (![schema, appRole].every((name) => /^[a-z_][a-z0-9_]{0,62}$/.test(name))) {
    throw new Error('Invalid PostgreSQL schema or application role.');
  }
  await client.query(`GRANT UPDATE (${userProfileUpdateColumns.join(', ')}) ON "${schema}".users TO "${appRole}"`);
}
