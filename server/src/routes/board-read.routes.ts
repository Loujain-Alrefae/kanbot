import { Router } from 'express';
import { z } from 'zod';
import type { Storage } from '../db/storage.js';
import { currentUser } from '../middleware/auth.js';
import { parse } from '../middleware/validate.js';
import { todoWithAssignee } from '../services/board-views.js';
import { trackHandler } from '../request-work.js';
import {
  readAccessibleProject,
  readAccessibleSprint,
  readAccessibleTodo,
  readProjectWithStats,
  readSprintWithStats,
} from '../services/board-read.service.js';
import { projectRoleFor } from '../services/project-authorization.js';
import { byOrder, toSprint, toTodo } from '../services/board-views.js';
import { TODO_STATUSES, type ProjectListResponse, type SprintBoardResponse, type SprintListResponse, type Todo, type TodoListResponse, type TodoStatus } from '../types/api.js';
import { priority, status, todoType } from './schemas.js';

const statusRank = Object.fromEntries(TODO_STATUSES.map((s, i) => [s, i])) as Record<TodoStatus, number>;

const assigneeFilter = z.string().min(1).max(200).optional();
const listQuery = z.object({
  assignee: assigneeFilter,
  sprintId: z.string().optional(),
  status: status.optional(),
  priority: priority.optional(),
  type: todoType.optional(),
  search: z.string().trim().max(100).optional(),
});

/** Mount at /api, behind authentication. */
export function createBoardReadRouter(storage: Storage, taskAssignment = false) {
  const router = Router();
  const matches = (id: string | null | undefined, filter: string | undefined, actorId: string) =>
    !taskAssignment || !filter || (filter === 'unassigned' ? id == null : id === (filter === 'me' ? actorId : filter));

  router.get('/projects', trackHandler(async (req, res) => {
    const actorId = currentUser(req).id;
    const projects = await storage.read(async (tx) => {
      const owned = await tx.listOwnedProjects(actorId);
      const views = [];
      for (const project of owned) views.push({ ...await readProjectWithStats(tx, project), role: 'owner' as const });
      for (const id of await tx.listMemberProjectIds(actorId)) {
        const role = await projectRoleFor(tx, actorId, id);
        if (!role) continue;
        const project = await tx.findProject(id);
        if (project) views.push({ ...await readProjectWithStats(tx, project), role });
      }
      return views.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
    });
    res.json({ projects } satisfies ProjectListResponse);
  }));

  router.get('/projects/:projectId', trackHandler(async (req, res) => {
    const actorId = currentUser(req).id;
    const project = await storage.read(async (tx) =>
      readProjectWithStats(tx, await readAccessibleProject(tx, actorId, req.params.projectId)));
    res.json({ project });
  }));

  router.get('/projects/:projectId/sprints', trackHandler(async (req, res) => {
    const actorId = currentUser(req).id;
    const sprints = await storage.read(async (tx) => {
      const project = await readAccessibleProject(tx, actorId, req.params.projectId);
      const rows = await tx.listProjectSprints(project.id);
      const views = [];
      for (const sprint of rows) views.push(await readSprintWithStats(tx, sprint));
      return views;
    });
    res.json({ sprints } satisfies SprintListResponse);
  }));

  router.get('/sprints/:sprintId', trackHandler(async (req, res) => {
    const actorId = currentUser(req).id;
    const sprint = await storage.read(async (tx) =>
      readSprintWithStats(tx, await readAccessibleSprint(tx, actorId, req.params.sprintId)));
    res.json({ sprint });
  }));

  router.get('/sprints/:sprintId/todos', trackHandler(async (req, res) => {
    const actorId = currentUser(req).id;
    const board = await storage.read(async (tx) => {
      const sprint = await readAccessibleSprint(tx, actorId, req.params.sprintId);
      const todos = await tx.listOrderedTodos(sprint.projectId, sprint.id);
      const columns = Object.fromEntries(TODO_STATUSES.map((s) => [s, [] as Todo[]])) as Record<TodoStatus, Todo[]>;
      const filter = parse(assigneeFilter, req.query.assignee);
      for (const todo of todos) {
        if (matches(todo.assigneeId, filter, actorId)) columns[todo.status].push(taskAssignment ? await todoWithAssignee(tx, todo) : toTodo(todo));
      }
      return { sprint: toSprint(sprint, todos), columns } satisfies SprintBoardResponse;
    });
    res.json(board);
  }));

  router.get('/projects/:projectId/todos', trackHandler(async (req, res) => {
    const actorId = currentUser(req).id;
    const todos = await storage.read(async (tx) => {
      const project = await readAccessibleProject(tx, actorId, req.params.projectId);
      const q = parse(listQuery, req.query);
      const search = q.search?.toLowerCase();
      const rows = await tx.listProjectTodos(project.id, q.sprintId === 'backlog' ? null : q.sprintId);
      const filtered = rows
        .filter((t) => matches(t.assigneeId, q.assignee, actorId))
        .filter((t) => !q.status || t.status === q.status)
        .filter((t) => !q.priority || t.priority === q.priority)
        .filter((t) => !q.type || t.type === q.type)
        .filter((t) => !search ||
          [t.key, t.title, t.description, ...t.labels].some((field) => field.toLowerCase().includes(search)))
        .sort((a, b) =>
          a.sprintId === b.sprintId
            ? (a.sprintId === null ? 0 : statusRank[a.status] - statusRank[b.status]) || byOrder(a, b)
            : (a.sprintId ?? '').localeCompare(b.sprintId ?? ''));
      return taskAssignment ? Promise.all(filtered.map((todo) => todoWithAssignee(tx, todo))) : filtered.map(toTodo);
    });
    res.json({ todos } satisfies TodoListResponse);
  }));

  router.get('/todos/:todoId', trackHandler(async (req, res) => {
    const actorId = currentUser(req).id;
    const todo = await storage.read(async (tx) => {
      const task = await readAccessibleTodo(tx, actorId, req.params.todoId);
      return taskAssignment ? todoWithAssignee(tx, task) : toTodo(task);
    });
    res.json({ todo });
  }));

  return router;
}
