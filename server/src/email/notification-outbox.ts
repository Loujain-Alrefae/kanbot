import type { EmailConfig } from './config.js';
import { EmailOutbox } from './outbox.js';
import { EmailDeliveryError, type EmailService } from './provider.js';
import { projectRoleFor, verifiedEmail } from '../services/project-authorization.js';
import { reminderEligible } from '../services/reminder-worker.js';
import type { ReadTx, Storage } from '../db/storage.js';
import type { NotificationDelivery } from '../db/notifications.js';

const subject = {
  task_assigned: 'Kanbot task assignment',
  task_due_soon: 'Kanbot task due soon',
  task_overdue: 'Kanbot task overdue',
  sprint_ending_soon: 'Kanbot sprint ending soon',
} as const;

type Lease = NotificationDelivery & { token_hash: string; sealed_token: null };

export function createNotificationOutbox(storage: Storage, email: EmailService, config: EmailConfig, clock = Date.now) {
  const lease = (row: NotificationDelivery | undefined): Lease | undefined =>
    row && { ...row, token_hash: row.notification_id, sealed_token: null };
  async function recipient(tx: ReadTx, delivery: Lease) {
    const row = await tx.findNotification(delivery.notification_id);
    if (!row || row.type === 'project_invitation') return;
    if (!(await tx.notificationPreferences(row.user_id))[row.type]) return;
    if (row.type === 'task_assigned') {
      if (!row.todo_id || !await projectRoleFor(tx, row.user_id, row.project_id) ||
          (await tx.findTodoInProject(row.project_id, row.todo_id))?.assigneeId !== row.user_id) return;
    } else {
      const resourceId = row.todo_id ?? row.sprint_id;
      if (!resourceId || !await reminderEligible(tx, { type: row.type, projectId: row.project_id,
        userId: row.user_id, resourceId, date: row.event_key.slice(-10) }, clock(), 0)) return;
    }
    const address = await verifiedEmail(tx, row.user_id);
    return address ? { email: address, type: row.type } : undefined;
  }
  return new EmailOutbox<Lease>(storage, {
    due: async (tx, now) => lease(await tx.dueNotificationDelivery(now)),
    find: async (tx, row) => lease(await tx.findNotificationDelivery(row.notification_id)),
    save: (tx, { token_hash: _token, sealed_token: _sealed, ...row }) => tx.saveNotificationDelivery(row),
    scope: (row) => storage.read(async (tx) => {
      const event = await tx.findNotification(row.notification_id);
      const project = event && await tx.findProject(event.project_id);
      return project && { kind: 'project', ownerId: project.userId, projectId: project.id };
    }),
    eligible: async (tx, row) => Boolean(await recipient(tx, row)),
    close: (row) => ({ ...row, delivery_status: 'closed', lease_until: null }),
    deliver: async (row) => {
      const target = await storage.read((tx) => recipient(tx, row)).catch(() => { throw new EmailDeliveryError('temporary'); });
      if (!target) throw new EmailDeliveryError('permanent');
      // Deliberately omit titles, project names and links that could divulge withdrawn access.
      const text = 'Open Kanbot to view notifications for your account.';
      await email.send({ template: { kind: 'notification', type: target.type, url: config.publicUrl.href }, sender: config.sender, recipient: { email: target.email }, subject: subject[target.type], text,
        html: '<p>Open Kanbot to view notifications for your account.</p>' });
    },
  }, clock);
}
