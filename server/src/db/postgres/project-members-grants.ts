import type { PoolClient } from 'pg';

/** Grant only the membership operations the application will use after the local upgrade. */
export async function grantProjectMembersPrivileges(client: PoolClient, schema: string, appRole: string) {
  if (![schema, appRole].every((name) => /^[a-z_][a-z0-9_]{0,62}$/.test(name))) {
    throw new Error('Invalid PostgreSQL schema or application role.');
  }
  await client.query(`
    REVOKE ALL ON "${schema}".project_members, "${schema}".project_invitations FROM PUBLIC;
    GRANT SELECT, DELETE ON "${schema}".project_members TO "${appRole}";
    GRANT INSERT (project_id, user_id, role, joined_at), UPDATE (role)
      ON "${schema}".project_members TO "${appRole}";
    GRANT SELECT ON "${schema}".project_invitations TO "${appRole}";
    GRANT INSERT, UPDATE (claimed_by_user_id, status, resolved_at)
      ON "${schema}".project_invitations TO "${appRole}";
  `);
}
