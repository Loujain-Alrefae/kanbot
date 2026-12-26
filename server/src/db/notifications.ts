import { z } from 'zod';

export const notificationTypes = ['task_assigned', 'task_due_soon', 'task_overdue', 'sprint_ending_soon', 'project_invitation'] as const;
export const notificationType = z.enum(notificationTypes);
export const preferenceSchema = z.strictObject({
  task_assigned: z.boolean(),
  task_due_soon: z.boolean(),
  task_overdue: z.boolean(),
  sprint_ending_soon: z.boolean(),
});
export const defaultPreferences = Object.freeze(preferenceSchema.parse({
  task_assigned: false, task_due_soon: false, task_overdue: false, sprint_ending_soon: false,
}));
export const notificationRow = z.strictObject({
  id: z.string().min(1), user_id: z.string().min(1), project_id: z.string().min(1),
  todo_id: z.string().nullable(), sprint_id: z.string().nullable(), invitation_id: z.string().nullable(),
  type: notificationType, event_key: z.string().min(1), created_at: z.number().int().nonnegative(),
  read_at: z.number().int().nonnegative().nullable(),
}).refine((row) => [row.todo_id, row.sprint_id, row.invitation_id].filter((id) => id !== null).length === 1 &&
  (row.read_at === null || row.read_at >= row.created_at));

export type Notification = z.infer<typeof notificationRow>;
export type NotificationPreferences = z.infer<typeof preferenceSchema>;
export interface NotificationPage {
  before?: { time: number; id: string };
  unreadOnly?: boolean;
  limit: number;
  now: number;
}

export interface ReminderCandidate {
  type: "task_due_soon" | "task_overdue" | "sprint_ending_soon";
  projectId: string;
  resourceId: string;
  userId: string;
  date: string;
}

export const notificationDeliveryRow = z.strictObject({
  notification_id: z.uuid(),
  delivery_status: z.enum(['pending','sending','sent','failed','unknown','closed']),
  next_attempt_at: z.number().int().nonnegative(),
  lease_until: z.number().int().nullable(),
  expires_at: z.number().int().positive(),
  attempts: z.number().int().min(0).max(3),
});
export type NotificationDelivery = z.infer<typeof notificationDeliveryRow>;

export const reminderDay = 86_400_000;

export function deadline(date: string) {
  return Date.parse(date + 'T00:00:00Z') + reminderDay;
}
