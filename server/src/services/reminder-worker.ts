import { publishNotification } from './publish-notification.js';
import { randomUUID } from 'node:crypto';
import type { ReadTx, Storage } from '../db/storage.js';
import { projectRoleFor } from './project-authorization.js';
import { StorageError } from '../db/storage.js';
import { deadline, reminderDay, type ReminderCandidate } from '../db/notifications.js';

export function reminderWindow(candidate: ReminderCandidate, now: number, beginning: number) {
  const end = deadline(candidate.date);
  const eventTime = candidate.type === 'task_overdue' ? end : end - reminderDay;
  return eventTime >= beginning && eventTime <= now &&
    (candidate.type === 'task_overdue' ? now < end + reminderDay : now < end);
}

export async function reminderEligible(tx: ReadTx, candidate: ReminderCandidate, now: number, beginning: number) {
  if (!reminderWindow(candidate, now, beginning) || !await projectRoleFor(tx, candidate.userId, candidate.projectId)) return false;
  if (candidate.type === 'sprint_ending_soon') {
    const sprint = await tx.findSprintInProject(candidate.projectId, candidate.resourceId);
    return sprint?.status === 'active' && sprint.endDate === candidate.date;
  }
  const task = await tx.findTodoInProject(candidate.projectId, candidate.resourceId);
  return task?.assigneeId === candidate.userId && task.dueDate === candidate.date && task.status !== 'done';
}

export class ReminderWorker {
  #timer?: ReturnType<typeof setInterval>;
  #active?: Promise<number>;
  #closed = false;
  constructor(private readonly storage: Storage, private readonly beginning: number, private readonly clock = Date.now,
    private readonly testScope?: { taskId: string; utcDay: string }) {}

  start() {
    if (this.#timer || this.#closed) return;
    const run = () => void this.runOnce().catch((error: unknown) => {
      if (error instanceof StorageError && error.code === 'COMMIT_UNKNOWN') void this.close();
      console.error('Reminder batch could not complete its storage operation.');
    });
    this.#timer = setInterval(run, 30_000);
    this.#timer.unref();
    run();
  }
  async close() {
    this.#closed = true;
    clearInterval(this.#timer);
    await this.#active?.catch(() => undefined);
  }
  runOnce() {
    if (this.#closed) return Promise.resolve(0);
    return this.#active ??= this.process().finally(() => { this.#active = undefined; });
  }
  private async process() {
    const now = this.clock();
    if (now < this.beginning) return 0;
    const day = new Date(now).toISOString().slice(0, 10);
    if (this.testScope && this.testScope.utcDay !== day) return 0;
    const previousDay = new Date(now - reminderDay).toISOString().slice(0, 10);
    const candidates = await this.storage.read((tx) => tx.reminderCandidates(day, previousDay,
      new Date(this.beginning > 0 ? this.beginning - 1 : 0).toISOString().slice(0, 10), 50, this.testScope?.taskId));
    let handled = 0;
    for (const candidate of candidates) {
      if (this.#closed) break;
      if (this.testScope && (candidate.resourceId !== this.testScope.taskId ||
          candidate.type !== 'task_due_soon' || candidate.date !== this.testScope.utcDay)) continue;
      const project = await this.storage.read((tx) => tx.findProject(candidate.projectId));
      if (!project) continue;
      await this.storage.write({ kind: 'project', projectId: project.id, ownerId: project.userId }, async (tx) => {
        if (!await reminderEligible(tx, candidate, this.clock(), this.beginning)) return;
        const isSprint = candidate.type === 'sprint_ending_soon';
        await publishNotification(tx, { id: randomUUID(), user_id: candidate.userId, project_id: candidate.projectId,
          todo_id: isSprint ? null : candidate.resourceId, sprint_id: isSprint ? candidate.resourceId : null,
          invitation_id: null, type: candidate.type, event_key: candidate.resourceId + ':' + candidate.date,
          created_at: this.clock(), read_at: null }, true);
      });
      handled++;
    }
    return handled;
  }
}
