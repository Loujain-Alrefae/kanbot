import type { WriteTx } from '../db/storage.js';
import { deadline, reminderDay, type Notification } from '../db/notifications.js';
import { verifiedEmail } from './project-authorization.js';

export async function publishNotification(tx: WriteTx, row: Notification, allowEmail: boolean) {
  if (!await tx.insertNotification(row) || !allowEmail || row.type === 'project_invitation') return;
  if (!(await tx.notificationPreferences(row.user_id))[row.type] || !await verifiedEmail(tx, row.user_id)) return;
  const end = row.type === 'task_assigned' ? row.created_at + reminderDay : deadline(row.event_key.slice(-10));
  const expires = row.type === 'task_overdue' ? end + reminderDay : end;
  if (expires <= row.created_at) return;
  await tx.saveNotificationDelivery({ notification_id: row.id, delivery_status: 'pending', attempts: 0,
    lease_until: null, next_attempt_at: row.created_at, expires_at: expires });
}
