import type { TodoRecord } from '../db/records.js';
import type { ReadTx, Storage, TodoPatch, WriteTx } from '../db/storage.js';
import { now } from '../lib/dates.js';
import { writeAuthorizedProject, type ProjectPermission } from './project-authorization.js';
import { AppError, conflict, notFound } from '../lib/errors.js';
import type { TodoStatus } from '../types/api.js';

/** Resolve only the scope before the write. All decisions use the owned row read under that scope. */
export async function writeForProjectRecord<Row extends { readonly projectId: string }, Result>(
  storage: Storage,
  actorId: string,
  permission: ProjectPermission,
  readAccessible: (tx: ReadTx) => Promise<Row>,
  run: (tx: WriteTx, row: Row) => Promise<Result>,
) {
  const projectId = await storage.read(async (tx) => (await readAccessible(tx)).projectId);
  return writeAuthorizedProject(storage, actorId, projectId, permission, async (tx) => {
    const row = await readAccessible(tx);
    if (row.projectId !== projectId) throw notFound('Project');
    return run(tx, row);
  });
}

export async function assertOpenSprint(tx: ReadTx, projectId: string, sprintId: string | null, field = 'sprintId') {
  if (sprintId === null) return;
  const sprint = await tx.findSprintInProject(projectId, sprintId);
  if (!sprint) throw new AppError(404, 'NOT_FOUND', 'Sprint not found', [{ path: field, message: 'Sprint not found' }]);
  if (sprint.status === 'completed') throw conflict('You cannot add todos to a completed sprint.');
}

export async function assertMovable(tx: ReadTx, todo: Pick<TodoRecord, 'key' | 'projectId' | 'sprintId'>) {
  const sprint = todo.sprintId ? await tx.findSprintInProject(todo.projectId, todo.sprintId) : undefined;
  if (sprint?.status === 'completed') throw conflict(`${todo.key} belongs to a completed sprint and cannot be moved.`);
}

type List = Pick<TodoRecord, 'projectId' | 'sprintId' | 'status'>;

function listOf(tx: ReadTx, list: List, exceptId?: string) {
  return tx.listOrderedTodos(list.projectId, list.sprintId, { status: list.status, exceptId });
}

function renumber(tx: WriteTx, list: readonly { readonly id: string }[]) {
  return tx.setTodoOrders(list.map(({ id }, order) => ({ id, order })));
}

export function renumberList(tx: WriteTx, list: List) {
  return listOf(tx, list).then((rows) => renumber(tx, rows));
}

export async function nextOrder(tx: ReadTx, where: List) {
  const last = (await listOf(tx, where)).at(-1);
  return last ? last.order + 1 : 0;
}

export function todoStatusPatch(todo: Pick<TodoRecord, 'status' | 'completedAt'>, status: TodoStatus) {
  return { status, completedAt: status === 'done' ? (todo.status === 'done' ? todo.completedAt : now()) : null };
}

export async function moveTodo(
  tx: WriteTx,
  todo: List & Pick<TodoRecord, 'id' | 'completedAt'>,
  target: Pick<List, 'sprintId' | 'status'> & { position: number },
  changes: TodoPatch = {},
) {
  await renumber(tx, await listOf(tx, todo, todo.id));
  await tx.updateTodo(todo.id, {
    ...changes, ...todoStatusPatch(todo, target.status), sprintId: target.sprintId, updatedAt: now(),
  });
  const destination = (await listOf(tx, { ...target, projectId: todo.projectId }, todo.id)).map(({ id }) => ({ id }));
  destination.splice(Math.min(target.position, destination.length), 0, { id: todo.id });
  await renumber(tx, destination);
}
