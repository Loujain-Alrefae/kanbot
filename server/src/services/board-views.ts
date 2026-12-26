import type { ProjectRecord, SprintRecord, TodoRecord } from '../db/records.js';
import type { ReadTx, Snapshot } from '../db/storage.js';
import {
  TODO_STATUSES,
  type Project,
  type ProjectWithStats,
  type Sprint,
  type SprintStats,
  type Todo,
  type TodoStatus,
} from '../types/api.js';

export const byOrder = (a: Snapshot<TodoRecord>, b: Snapshot<TodoRecord>) => a.order - b.order || a.createdAt.localeCompare(b.createdAt);

export function statsFor(todos: Snapshot<TodoRecord[]>): SprintStats {
  const byStatus = Object.fromEntries(TODO_STATUSES.map((s) => [s, 0])) as Record<TodoStatus, number>;
  let totalPoints = 0;
  let donePoints = 0;
  for (const t of todos) {
    byStatus[t.status]++;
    totalPoints += t.storyPoints ?? 0;
    if (t.status === 'done') donePoints += t.storyPoints ?? 0;
  }
  return { totalTodos: todos.length, doneTodos: byStatus.done, totalPoints, donePoints, byStatus };
}

export const toProject = (p: Snapshot<ProjectRecord>): Project => ({
  id: p.id,
  name: p.name,
  key: p.key,
  description: p.description,
  createdAt: p.createdAt,
  updatedAt: p.updatedAt,
});

export function toProjectWithStats(
  p: Snapshot<ProjectRecord>,
  todos: Snapshot<TodoRecord[]>,
  active: Snapshot<SprintRecord> | undefined,
): ProjectWithStats {
  return {
    ...toProject(p),
    stats: {
      backlogCount: todos.filter((t) => t.sprintId === null).length,
      totalTodos: todos.length,
      activeSprint: active ? { id: active.id, name: active.name } : null,
    },
  };
}

export const toTodo = (t: Snapshot<TodoRecord>): Todo => ({ ...t, labels: [...t.labels] });

export async function todoWithAssignee(tx: ReadTx, task: Snapshot<TodoRecord>): Promise<Todo> {
  const user = task.assigneeId == null ? undefined : await tx.findUserById(task.assigneeId);
  return { ...toTodo(task), assignee: user ? { id: user.id, name: user.name } : null };
}

export async function todosWithAssignees(tx: ReadTx, tasks: Snapshot<TodoRecord[]>): Promise<Todo[]> {
  const ids = [...new Set(tasks.flatMap(task => task.assigneeId == null ? [] : [task.assigneeId]))];
  const users = ids.length ? await tx.listAssigneeIdentities(ids) : [];
  const byId = new Map(users.map(user => [user.id, user]));
  return tasks.map(task => ({
    ...toTodo(task),
    assignee: task.assigneeId == null ? null : byId.get(task.assigneeId) ?? null,
  }));
}

export const toSprint = (s: Snapshot<SprintRecord>, todos: Snapshot<TodoRecord[]>): Sprint => ({
  id: s.id,
  projectId: s.projectId,
  name: s.name,
  goal: s.goal,
  startDate: s.startDate,
  endDate: s.endDate,
  status: s.status,
  startedAt: s.startedAt,
  completedAt: s.completedAt,
  completedStats: s.completedStats && { ...s.completedStats, byStatus: { ...s.completedStats.byStatus } },
  summary: s.summary && { ...s.summary },
  stats: statsFor(todos),
  createdAt: s.createdAt,
  updatedAt: s.updatedAt,
});
