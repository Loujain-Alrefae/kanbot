import { Router } from 'express';
import { z } from 'zod';
import { preferenceSchema, type Notification } from '../db/notifications.js';
import type { Storage } from '../db/storage.js';
import { AppError, notFound } from '../lib/errors.js';
import { currentUser } from '../middleware/auth.js';
import { parse } from '../middleware/validate.js';
import { trackHandler } from '../request-work.js';

const cursorSchema = z.strictObject({ time: z.number().int().nonnegative(), id: z.uuid() });
const query = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(25),
  unread: z.enum(['true', 'false']).optional(),
  cursor: z.string().regex(/^[A-Za-z0-9_-]+$/).max(200).optional(),
});

const messages = {
  task_assigned: ['Task assigned', 'A task has been assigned to you.'],
  task_due_soon: ['Task due soon', 'An assigned task is due soon.'],
  task_overdue: ['Task overdue', 'An assigned task is overdue.'],
  sprint_ending_soon: ['Sprint ending soon', 'An active sprint is ending soon.'],
  project_invitation: ['Project invitation', 'An invitation is available in your received invitations.'],
} as const;

function view(row: Notification) {
  const [title, message] = messages[row.type];
  return { id: row.id, type: row.type, title, message, createdAt: new Date(row.created_at).toISOString(),
    readAt: row.read_at === null ? null : new Date(row.read_at).toISOString(),
    ...(row.invitation_id ? { invitationId: row.invitation_id } :
      { projectId: row.project_id, todoId: row.todo_id, sprintId: row.sprint_id }) };
}

export function createNotificationsRouter(storage: Storage) {
  const router = Router();
  function account(req: Parameters<typeof currentUser>[0]) {
    const userId = currentUser(req).id;
    const sessionVersion = req.authSessionVersion;
    if (sessionVersion === undefined) throw new AppError(401, 'UNAUTHORIZED', 'Sign in again.');
    return { kind: 'account', userId, sessionVersion } as const;
  }
  router.use(['/me/notifications', '/me/notification-preferences'], (_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  router.get('/me/notifications', trackHandler(async (req, res) => {
    const q = parse(query, req.query);
    let before: z.infer<typeof cursorSchema> | undefined;
    if (q.cursor) {
      try { before = cursorSchema.parse(JSON.parse(Buffer.from(q.cursor, 'base64url').toString('utf8'))); }
      catch { throw new AppError(400, 'VALIDATION_ERROR', 'Invalid notification cursor.'); }
    }
    const rows = await storage.read((tx) => tx.listNotifications(currentUser(req).id, {
      before, unreadOnly: q.unread === 'true', limit: q.limit + 1, now: Date.now(),
    }));
    const last = rows[q.limit - 1];
    const nextCursor = rows.length > q.limit && last
      ? Buffer.from(JSON.stringify({ time: last.created_at, id: last.id })).toString('base64url') : null;
    res.json({ notifications: rows.slice(0, q.limit).map(view), nextCursor });
  }));
  router.get('/me/notifications/unread-count', trackHandler(async (req, res) => {
    res.json({ count: await storage.read((tx) => tx.unreadNotifications(currentUser(req).id, Date.now())) });
  }));
  router.patch('/me/notifications/:id/read', trackHandler(async (req, res) => {
    const id = parse(z.uuid(), req.params.id);
    if (!await storage.write(account(req), (tx) => tx.markNotificationsRead(id, Date.now()))) throw notFound('Notification');
    res.status(204).end();
  }));
  router.post('/me/notifications/read-all', trackHandler(async (req, res) => {
    await storage.write(account(req), (tx) => tx.markNotificationsRead(null, Date.now()));
    res.status(204).end();
  }));
  router.get('/me/notification-preferences', trackHandler(async (req, res) => {
    res.json({ preferences: await storage.read((tx) => tx.notificationPreferences(currentUser(req).id)) });
  }));
  router.patch('/me/notification-preferences', trackHandler(async (req, res) => {
    const patch = parse(preferenceSchema.partial().refine((value) => Object.keys(value).length > 0), req.body);
    res.json({ preferences: await storage.write(account(req), (tx) => tx.saveNotificationPreferences(patch)) });
  }));
  return router;
}
