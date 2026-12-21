import type { PoolClient } from 'pg';
export const deliveryUpdateColumns = ['sealed_token', 'delivery_status', 'next_attempt_at', 'lease_until', 'attempts'] as const;

export async function grantInvitationDeliveryPrivileges(client: PoolClient, schema: string, appRole: string) {
  if (![schema, appRole].every((name) => /^[a-z_][a-z0-9_]{0,62}$/.test(name))) {
    throw new Error('Invalid PostgreSQL schema or application role.');
  }
  await client.query(`
    REVOKE ALL ON "${schema}".project_invitation_deliveries FROM PUBLIC;
    GRANT SELECT, INSERT, UPDATE (${deliveryUpdateColumns.join(', ')})
      ON "${schema}".project_invitation_deliveries TO "${appRole}";
  `);
}
