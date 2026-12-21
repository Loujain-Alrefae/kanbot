import type { ProjectRecord, SprintRecord } from '../db/records.js';
import type { ReadTx, Snapshot } from '../db/storage.js';
import { requireProjectPermission } from './project-authorization.js';
import { notFound } from '../lib/errors.js';
import { toProjectWithStats, toSprint } from './board-views.js';

export async function readAccessibleProject(tx: ReadTx, actorId: string, id: string | string[] | undefined) {
  return (await requireProjectPermission(tx, actorId, id, 'read')).project;
}

export async function readAccessibleSprint(tx: ReadTx, actorId: string, id: string | string[] | undefined) {
  if (typeof id !== 'string') throw notFound('Sprint');
  const projectId = await tx.findSprintProject(id);
  if (!projectId) throw notFound('Sprint');
  await requireProjectPermission(tx, actorId, projectId, 'read', 'Sprint');
  const sprint = await tx.findSprintInProject(projectId, id);
  if (!sprint) throw notFound('Sprint');
  return sprint;
}

export async function readAccessibleTodo(tx: ReadTx, actorId: string, id: string | string[] | undefined) {
  if (typeof id !== 'string') throw notFound('Todo');
  const projectId = await tx.findTodoProject(id);
  if (!projectId) throw notFound('Todo');
  await requireProjectPermission(tx, actorId, projectId, 'read', 'Todo');
  const todo = await tx.findTodoInProject(projectId, id);
  if (!todo) throw notFound('Todo');
  return todo;
}

export async function readProjectWithStats(tx: ReadTx, project: Snapshot<ProjectRecord>) {
  const todos = await tx.listProjectTodos(project.id);
  const active = await tx.findActiveSprint(project.id);
  return toProjectWithStats(project, todos, active);
}

export async function readSprintWithStats(tx: ReadTx, sprint: Snapshot<SprintRecord>) {
  return toSprint(sprint, await tx.listOrderedTodos(sprint.projectId, sprint.id));
}
