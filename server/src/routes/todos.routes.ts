import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import type { ProjectRecord, TodoRecord } from '../db/records.js';
import type { Snapshot, Storage, WriteTx } from '../db/storage.js';
import { now } from '../lib/dates.js';
import { notFound } from '../lib/errors.js';
import { assignTask } from '../services/task-assignment.js';
import { currentUser } from '../middleware/auth.js';
import { parse } from '../middleware/validate.js';
import { trackHandler } from '../request-work.js';
import { writeAuthorizedProject } from '../services/project-authorization.js';
import { readAccessibleTodo } from '../services/board-read.service.js';
import { toTodo } from '../services/board-views.js';
import {
  assertMovable, assertOpenSprint, moveTodo, nextOrder, renumberList, todoStatusPatch, writeForProjectRecord,
} from '../services/board-write.service.js';
import type { BulkCreateTodosResponse } from '../types/api.js';
import { createTodoSchema, status, updateTodoSchema } from './schemas.js';

const bulkSchema = z.object({ todos: z.array(createTodoSchema).min(1).max(50) });
const moveSchema = z.object({
  sprintId: z.string().nullable().optional(),
  status: status.optional(),
  position: z.number().int().min(0, 'Position must be 0 or more'),
});
type CreateInput = z.infer<typeof createTodoSchema>;

async function insertTodos(tx: WriteTx, project: Snapshot<ProjectRecord>, inputs: readonly CreateInput[]) {
  const todos = [];
  let nextNumber = project.nextTodoNumber;
  for (const input of inputs) {
    const record: TodoRecord = {
      id: randomUUID(), projectId: project.id, sprintId: input.sprintId, key: `${project.key}-${nextNumber++}`,
      title: input.title, description: input.description, type: input.type, status: 'todo',
      priority: input.priority, storyPoints: input.storyPoints, labels: input.labels, dueDate: input.dueDate,
      order: 0, createdAt: now(), updatedAt: now(), completedAt: null,
    };
    Object.assign(record, todoStatusPatch(record, input.status));
    record.order = await nextOrder(tx, record);
    await tx.insertTodo(record);
    todos.push(toTodo(record));
  }
  await tx.updateProject(project.id, { nextTodoNumber: nextNumber, updatedAt: now() });
  return todos;
}

async function resultTodo(tx: WriteTx, projectId: string, todoId: string) {
  const todo = await tx.findTodoInProject(projectId, todoId);
  if (!todo) throw notFound('Todo');
  return toTodo(todo);
}

/** Mount at /api behind authentication. */
export function createTodosRouter(storage: Storage, taskAssignment = false) {
  const router = Router();

  if (taskAssignment) router.patch('/todos/:todoId/assignee', trackHandler(async (req, res) => {
    const { todoId } = req.params;
    if (typeof todoId !== 'string') throw notFound('Task');
    const { assigneeId } = parse(z.strictObject({ assigneeId: z.string().min(1).max(200).nullable() }), req.body);
    res.json(await assignTask(storage, currentUser(req).id, todoId, assigneeId));
  }));

  router.post('/projects/:projectId/todos', trackHandler(async (req, res) => {
    const actorId = currentUser(req).id;
    const { projectId } = req.params;
    if (typeof projectId !== 'string') throw notFound('Project');
    const [todo] = await writeAuthorizedProject(storage, actorId, projectId, 'editTodo', async (tx, { project }) => {
      const body = parse(createTodoSchema, req.body);
      await assertOpenSprint(tx, projectId, body.sprintId);
      return insertTodos(tx, project, [body]);
    });
    res.status(201).json({ todo });
  }));

  router.post('/projects/:projectId/todos/bulk', trackHandler(async (req, res) => {
    const actorId = currentUser(req).id;
    const { projectId } = req.params;
    if (typeof projectId !== 'string') throw notFound('Project');
    const todos = await writeAuthorizedProject(storage, actorId, projectId, 'editTodo', async (tx, { project }) => {
      const body = parse(bulkSchema, req.body);
      for (const [index, todo] of body.todos.entries()) {
        await assertOpenSprint(tx, projectId, todo.sprintId, `todos.${index}.sprintId`);
      }
      return insertTodos(tx, project, body.todos);
    });
    res.status(201).json({ todos } satisfies BulkCreateTodosResponse);
  }));

  router.patch('/todos/:todoId', trackHandler(async (req, res) => {
    const actorId = currentUser(req).id;
    const todo = await writeForProjectRecord(storage, actorId, 'editTodo', (tx) => readAccessibleTodo(tx, actorId, req.params.todoId), async (tx, current) => {
      const { sprintId, status: newStatus, ...fields } = parse(updateTodoSchema, req.body);
      const targetSprint = sprintId === undefined ? current.sprintId : sprintId;
      const targetStatus = newStatus ?? current.status;
      const sprintChanges = targetSprint !== current.sprintId;
      const statusChanges = targetStatus !== current.status;
      if (sprintChanges || statusChanges) await assertMovable(tx, current);
      if (sprintChanges) await assertOpenSprint(tx, current.projectId, targetSprint);
      if (sprintChanges || (targetSprint !== null && statusChanges)) {
        await moveTodo(tx, current, { sprintId: targetSprint, status: targetStatus, position: Number.MAX_SAFE_INTEGER }, fields);
      } else {
        await tx.updateTodo(current.id, { ...fields, ...todoStatusPatch(current, targetStatus), updatedAt: now() });
      }
      await tx.updateProject(current.projectId, { updatedAt: now() });
      return resultTodo(tx, current.projectId, current.id);
    });
    res.json({ todo });
  }));

  router.post('/todos/:todoId/move', trackHandler(async (req, res) => {
    const actorId = currentUser(req).id;
    const todo = await writeForProjectRecord(storage, actorId, 'editTodo', (tx) => readAccessibleTodo(tx, actorId, req.params.todoId), async (tx, current) => {
      const body = parse(moveSchema, req.body);
      await assertMovable(tx, current);
      const sprintId = body.sprintId === undefined ? current.sprintId : body.sprintId;
      if (sprintId !== current.sprintId) await assertOpenSprint(tx, current.projectId, sprintId);
      await moveTodo(tx, current, { sprintId, status: body.status ?? current.status, position: body.position });
      await tx.updateProject(current.projectId, { updatedAt: now() });
      return resultTodo(tx, current.projectId, current.id);
    });
    res.json({ todo });
  }));

  router.delete('/todos/:todoId', trackHandler(async (req, res) => {
    const actorId = currentUser(req).id;
    await writeForProjectRecord(storage, actorId, 'deleteTodo', (tx) => readAccessibleTodo(tx, actorId, req.params.todoId), async (tx, todo) => {
      await tx.deleteTodo(todo.id);
      await renumberList(tx, todo);
    });
    res.status(204).end();
  }));

  return router;
}
