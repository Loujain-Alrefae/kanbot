import type { PoolClient } from 'pg';

export const notificationUpdateColumns = ['read_at'] as const;
export const preferenceUpdateColumns = ['task_assigned','task_due_soon','task_overdue','sprint_ending_soon'] as const;
export const deliveryUpdateColumns = ['delivery_status','next_attempt_at','lease_until','attempts'] as const;

export async function grantNotificationPrivileges(client: PoolClient, schema: string, appRole: string) {
  if (![schema, appRole].every((name) => /^[a-z_][a-z0-9_]{0,62}$/.test(name))) {
    throw new Error('Invalid PostgreSQL schema or application role.');
  }
  for (const [table, columns] of [
    ['notifications', notificationUpdateColumns],
    ['notification_preferences', preferenceUpdateColumns],
    ['notification_deliveries', deliveryUpdateColumns],
  ] as const) {
    await client.query(`REVOKE ALL ON "${schema}".${table} FROM PUBLIC;
      GRANT SELECT, INSERT, UPDATE (${columns.join(', ')}) ON "${schema}".${table} TO "${appRole}"`);
  }
}
