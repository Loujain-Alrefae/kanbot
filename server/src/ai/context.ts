import type { ProjectRecord, SprintRecord, TodoRecord } from '../db/records.js';
import type { ReadTx, Snapshot } from '../db/storage.js';
import { conflict, notFound } from '../lib/errors.js';

interface SprintTodos {
  sprint: Snapshot<SprintRecord>;
  todos: Snapshot<TodoRecord[]>;
}

export interface ProjectContext {
  project: Snapshot<ProjectRecord>;
  backlog: Snapshot<TodoRecord[]>;
  active?: SprintTodos;
}

export interface SprintContext extends SprintTodos {
  project: Snapshot<ProjectRecord>;
}

/** The caller checks project ownership using this same transaction. */
export async function readProjectContext(tx: ReadTx, project: Snapshot<ProjectRecord>): Promise<ProjectContext> {
  const backlog = await tx.listOrderedTodos(project.id, null);
  const sprint = await tx.findActiveSprint(project.id);
  const active = sprint && { sprint, todos: await tx.listOrderedTodos(project.id, sprint.id) };
  return { project, backlog, active };
}

export async function readSummarizableSprint(tx: ReadTx, ownerId: string, sprintId: string) {
  const owned = await tx.findOwnedSprint(ownerId, sprintId);
  if (!owned) throw notFound('Sprint');
  if (owned.sprint.status === 'planned') throw conflict('A planned sprint has nothing to summarize yet. Start it first.');
  return owned;
}

export async function readSprintContext(tx: ReadTx, ownerId: string, sprintId: string): Promise<SprintContext> {
  const owned = await readSummarizableSprint(tx, ownerId, sprintId);
  return { ...owned, todos: await tx.listOrderedTodos(owned.project.id, sprintId) };
}
