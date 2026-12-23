import { publishNotification } from './publish-notification.js';
import { randomUUID } from 'node:crypto';
import type { Storage } from '../db/storage.js';
import { canChangeAssignee } from '../db/task-assignment.js';
import { projectRoleFor } from './project-authorization.js';
import { AppError, notFound } from '../lib/errors.js';

export async function assignTask(storage: Storage, actorId: string, todoId: string, assigneeId: string | null) {
  const target = await storage.read(async (tx) => {
    const projectId = await tx.findTodoProject(todoId);
    return projectId ? tx.findProject(projectId) : undefined;
  });
  if (!target) throw notFound('Task');

  return storage.write({ kind: 'project', projectId: target.id, ownerId: target.userId }, async (tx) => {
    const [actor, todo] = await Promise.all([
      projectRoleFor(tx, actorId, target.id),
      tx.findTodoInProject(target.id, todoId),
    ]);
    if (!actor || !todo) throw notFound('Task');
    const previous = todo.assigneeId ?? null;
    if (!canChangeAssignee(actor, actorId, previous, assigneeId)) {
      throw new AppError(403, 'FORBIDDEN', 'This assignment change is not permitted.');
    }

    const assignee = assigneeId === null ? null : await tx.findUserById(assigneeId);
    if (assigneeId !== null && (!assignee || !await tx.findProjectMember(target.id, assigneeId))) {
      throw new AppError(400, 'VALIDATION_ERROR', 'The assignee must be a current project member.');
    }
    const changed = previous !== assigneeId;
    if (changed && !await tx.updateTodo(todoId, { assigneeId })) throw notFound('Task');
    if (changed) await tx.closeTaskAssignmentDeliveries(todoId);
    if (changed && assigneeId !== null) {
      const id = randomUUID();
      await publishNotification(tx, { id, user_id: assigneeId, project_id: target.id, todo_id: todoId,
        sprint_id: null, invitation_id: null, type: 'task_assigned', event_key: id, created_at: Date.now(), read_at: null }, assigneeId !== actorId);
    }
    return { changed, assignee: assignee ? { id: assignee.id, name: assignee.name } : null };
  });
}
