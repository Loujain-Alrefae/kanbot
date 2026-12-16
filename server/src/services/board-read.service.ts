import type { ProjectRecord, SprintRecord } from '../db/records.js';
import type { ReadTx, Snapshot } from '../db/storage.js';
import { notFound } from '../lib/errors.js';
import { toProjectWithStats, toSprint } from './board-views.js';

export async function readOwnedProject(tx: ReadTx, ownerId: string, id: string | string[] | undefined) {
  if (typeof id !== 'string') throw notFound('Project');
  const project = await tx.findOwnedProject(ownerId, id);
  if (!project) throw notFound('Project');
  return project;
}

export async function readOwnedSprint(tx: ReadTx, ownerId: string, id: string | string[] | undefined) {
  if (typeof id !== 'string') throw notFound('Sprint');
  const owned = await tx.findOwnedSprint(ownerId, id);
  if (!owned) throw notFound('Sprint');
  return owned.sprint;
}

export async function readOwnedTodo(tx: ReadTx, ownerId: string, id: string | string[] | undefined) {
  if (typeof id !== 'string') throw notFound('Todo');
  const owned = await tx.findOwnedTodo(ownerId, id);
  if (!owned) throw notFound('Todo');
  return owned.todo;
}

export async function readProjectWithStats(tx: ReadTx, project: Snapshot<ProjectRecord>) {
  const todos = await tx.listProjectTodos(project.id);
  const active = await tx.findActiveSprint(project.id);
  return toProjectWithStats(project, todos, active);
}

export async function readSprintWithStats(tx: ReadTx, sprint: Snapshot<SprintRecord>) {
  return toSprint(sprint, await tx.listOrderedTodos(sprint.projectId, sprint.id));
}
