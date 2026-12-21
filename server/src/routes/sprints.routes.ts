import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import type { SprintRecord } from '../db/records.js';
import type { Storage } from '../db/storage.js';
import { addDays, now, today } from '../lib/dates.js';
import { badRequest, conflict, notFound } from '../lib/errors.js';
import { currentUser } from '../middleware/auth.js';
import { parse } from '../middleware/validate.js';
import { trackHandler } from '../request-work.js';
import { writeAuthorizedProject } from '../services/project-authorization.js';
import { readAccessibleSprint, readSprintWithStats } from '../services/board-read.service.js';
import { statsFor } from '../services/board-views.js';
import { moveTodo, renumberList, writeForProjectRecord } from '../services/board-write.service.js';
import { dateOnly } from './schemas.js';

const fields = {
  name: z.string().trim().min(1, 'Name is required').max(80),
  goal: z.string().trim().max(300),
  startDate: dateOnly.nullable(),
  endDate: dateOnly.nullable(),
};
const createSchema = z.object({
  name: fields.name.optional(),
  goal: fields.goal.default(''),
  startDate: fields.startDate.default(null),
  endDate: fields.endDate.default(null),
  todoIds: z.array(z.string()).max(100).default([]),
});
const updateSchema = z.object(fields).partial();
const startSchema = z.object({ startDate: dateOnly.optional(), endDate: dateOnly.optional() });
const completeSchema = z.object({ moveUnfinishedTo: z.string().min(1).default('backlog') });

function assertDates(startDate: string | null, endDate: string | null) {
  if (startDate && endDate && endDate < startDate) throw badRequest('End date must be on or after the start date', 'endDate');
}

/** Mount at /api behind authentication. */
export function createSprintsRouter(storage: Storage) {
  const router = Router();

  router.post('/projects/:projectId/sprints', trackHandler(async (req, res) => {
    const actorId = currentUser(req).id;
    const { projectId } = req.params;
    if (typeof projectId !== 'string') throw notFound('Project');
    const sprint = await writeAuthorizedProject(storage, actorId, projectId, 'sprint', async (tx, { project }) => {
      const body = parse(createSchema, req.body);
      assertDates(body.startDate, body.endDate);
      for (const [index, id] of body.todoIds.entries()) {
        const todo = await tx.findTodoInProject(projectId, id);
        if (!todo) throw badRequest('Todo not found', `todoIds.${index}`);
        if (todo.sprintId !== null) throw badRequest(`${todo.key} is not in the backlog`, `todoIds.${index}`);
      }

      const record: SprintRecord = {
        id: randomUUID(), projectId, name: body.name ?? `Sprint ${project.nextSprintNumber}`,
        goal: body.goal, startDate: body.startDate, endDate: body.endDate, status: 'planned',
        startedAt: null, completedAt: null, completedStats: null, summary: null, createdAt: now(), updatedAt: now(),
      };
      await tx.insertSprint(record);
      for (const id of body.todoIds) {
        // Repeated IDs were allowed in the backlog check. A later occurrence moves the same row again.
        const todo = await tx.findTodoInProject(projectId, id);
        if (!todo) throw notFound('Todo');
        await moveTodo(tx, todo, { sprintId: record.id, status: todo.status, position: Number.MAX_SAFE_INTEGER });
      }
      await tx.updateProject(projectId, { nextSprintNumber: project.nextSprintNumber + 1, updatedAt: now() });
      return readSprintWithStats(tx, record);
    });
    res.status(201).json({ sprint });
  }));

  router.patch('/sprints/:sprintId', trackHandler(async (req, res) => {
    const actorId = currentUser(req).id;
    const sprint = await writeForProjectRecord(storage, actorId, 'sprint', (tx) => readAccessibleSprint(tx, actorId, req.params.sprintId), async (tx, current) => {
      const body = parse(updateSchema, req.body);
      assertDates(body.startDate === undefined ? current.startDate : body.startDate,
        body.endDate === undefined ? current.endDate : body.endDate);
      const patch = { ...body, updatedAt: now() };
      await tx.updateSprint(current.id, patch);
      await tx.updateProject(current.projectId, { updatedAt: now() });
      return readSprintWithStats(tx, { ...current, ...patch });
    });
    res.json({ sprint });
  }));

  router.delete('/sprints/:sprintId', trackHandler(async (req, res) => {
    const actorId = currentUser(req).id;
    await writeForProjectRecord(storage, actorId, 'sprint', (tx) => readAccessibleSprint(tx, actorId, req.params.sprintId), async (tx, sprint) => {
      if (sprint.status !== 'planned') throw conflict('Only planned sprints can be deleted.');
      for (const todo of await tx.listOrderedTodos(sprint.projectId, sprint.id)) {
        await moveTodo(tx, todo, { sprintId: null, status: todo.status, position: Number.MAX_SAFE_INTEGER });
      }
      await tx.deleteSprint(sprint.id);
    });
    res.status(204).end();
  }));

  router.post('/sprints/:sprintId/start', trackHandler(async (req, res) => {
    const actorId = currentUser(req).id;
    const sprint = await writeForProjectRecord(storage, actorId, 'sprint', (tx) => readAccessibleSprint(tx, actorId, req.params.sprintId), async (tx, current) => {
      const body = parse(startSchema, req.body ?? {});
      if (current.status !== 'planned') throw conflict('Only planned sprints can be started.');
      const active = await tx.findActiveSprint(current.projectId);
      if (active) throw conflict(`"${active.name}" is still active. Complete it before starting another sprint.`);
      const startDate = body.startDate ?? current.startDate ?? today();
      const endDate = body.endDate ?? (current.endDate && current.endDate >= startDate ? current.endDate : addDays(startDate, 14));
      assertDates(startDate, endDate);
      const patch = { status: 'active' as const, startDate, endDate, startedAt: now(), updatedAt: now() };
      await tx.updateSprint(current.id, patch);
      await tx.updateProject(current.projectId, { updatedAt: now() });
      return readSprintWithStats(tx, { ...current, ...patch });
    });
    res.json({ sprint });
  }));

  router.post('/sprints/:sprintId/complete', trackHandler(async (req, res) => {
    const actorId = currentUser(req).id;
    const sprint = await writeForProjectRecord(storage, actorId, 'sprint', (tx) => readAccessibleSprint(tx, actorId, req.params.sprintId), async (tx, current) => {
      const body = parse(completeSchema, req.body ?? {});
      if (current.status !== 'active') throw conflict('Only the active sprint can be completed.');
      let target: string | null = null;
      if (body.moveUnfinishedTo !== 'backlog') {
        const next = await tx.findSprintInProject(current.projectId, body.moveUnfinishedTo);
        if (next?.status !== 'planned') throw badRequest('Choose the backlog or a planned sprint', 'moveUnfinishedTo');
        target = next.id;
      }

      const todos = await tx.listOrderedTodos(current.projectId, current.id);
      const unfinished = todos.filter((todo) => todo.status !== 'done');
      const completedStats = { ...statsFor(todos), carriedOver: unfinished.length };
      for (const todo of unfinished) {
        await moveTodo(tx, todo, { sprintId: target, status: todo.status, position: Number.MAX_SAFE_INTEGER });
      }
      await renumberList(tx, { projectId: current.projectId, sprintId: current.id, status: 'done' });
      const patch = { status: 'completed' as const, completedStats, completedAt: now(), updatedAt: now() };
      await tx.updateSprint(current.id, patch);
      await tx.updateProject(current.projectId, { updatedAt: now() });
      return readSprintWithStats(tx, { ...current, ...patch });
    });
    res.json({ sprint });
  }));

  return router;
}
