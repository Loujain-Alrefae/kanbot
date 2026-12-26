import { isDeepStrictEqual } from 'node:util';
import type { Data } from '../records.js';
import { readJsonTransaction } from '../json-transaction.js';
import { runApplication } from '../../http-lifecycle.js';
import { TODO_STATUSES } from '../../types/api.js';
import { readProjectWithStats, readSprintWithStats } from '../../services/board-read.service.js';
import { byOrder, toTodo } from '../../services/board-views.js';

/** Performs only GETs. The snapshot stays in memory and response bodies are never printed. */
export async function verifyRehearsalHttp(source: Data, prepare: Parameters<typeof runApplication>[0]) {
  const { signToken } = await import('../../lib/jwt.js');
  const { toUserIdentity } = await import('../../middleware/auth.js');
  const runtime = runApplication(prepare);
  let checks = 0;
  try {
    const address = (await runtime.ready)?.address();
    if (!address || typeof address === 'string' || address.address !== '127.0.0.1') throw new Error('REHEARSAL_HTTP_NOT_LOCAL');
    const base = `http://127.0.0.1:${address.port}/api`;
    let token: string | undefined;
    async function get(path: string, label: string, status: number, expected?: unknown) {
      const response = await fetch(base + path, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        redirect: 'error', signal: AbortSignal.timeout(6000),
      });
      if (response.status !== status) throw new Error(`REHEARSAL_HTTP_STATUS (${label})`);
      if (expected !== undefined && !isDeepStrictEqual(await response.json(), expected)) {
        throw new Error(`REHEARSAL_HTTP_MISMATCH (${label})`);
      }
      checks++;
    }
    await get('/health', 'health', 200);
    await get('/projects', 'anonymous', 401);
    token = 'invalid-token';
    await get('/auth/me', 'invalid-token', 401);
    await readJsonTransaction(source, async (tx) => {
      for (const owner of source.users) {
        token = signToken(owner.id);
        await get('/auth/me', 'user-identity', 200, { user: toUserIdentity(owner) });
        const projects = await tx.listOwnedProjects(owner.id);
        const views = await Promise.all(projects.map((project) => readProjectWithStats(tx, project)));
        await get('/projects', 'owned-projects', 200, { projects: views });
        for (const [index, project] of projects.entries()) {
          const path = '/projects/' + encodeURIComponent(project.id);
          await get(path, 'project-detail', 200, { project: views[index] });
          const sprints = await tx.listProjectSprints(project.id);
          await get(path + '/sprints', 'sprint-list', 200, { sprints: await Promise.all(sprints.map((sprint) => readSprintWithStats(tx, sprint))) });
          const backlog = (await tx.listOrderedTodos(project.id, null)).map(toTodo);
          await get(path + '/todos?sprintId=backlog', 'backlog', 200, { todos: backlog });
          await get(path + '/todos?sprintId=backlog&status=done', 'backlog-status', 200, { todos: backlog.filter((todo) => todo.status === 'done') });
          await get(path + '/todos?sprintId=backlog&search=%25_', 'literal-search', 200, {
            todos: backlog.filter((todo) => [todo.key,todo.title,todo.description,...todo.labels].some((field) => field.toLowerCase().includes('%_'))),
          });
          for (const sprint of sprints) {
            const sprintPath = '/sprints/' + encodeURIComponent(sprint.id);
            const view = await readSprintWithStats(tx, sprint);
            await get(sprintPath, 'sprint-history', 200, { sprint: view });
            const ordered = await tx.listOrderedTodos(project.id, sprint.id);
            const columns = Object.fromEntries(TODO_STATUSES.map((status) =>
              [status, ordered.filter((todo) => todo.status === status).map(toTodo)]));
            await get(sprintPath + '/todos', 'sprint-board', 200, { sprint: view, columns });
            const filtered = ordered.toSorted((a, b) => TODO_STATUSES.indexOf(a.status) - TODO_STATUSES.indexOf(b.status) || byOrder(a, b));
            await get(path + '/todos?sprintId=' + encodeURIComponent(sprint.id), 'sprint-filter', 200, { todos: filtered.map(toTodo) });
          }
          for (const todo of await tx.listProjectTodos(project.id)) {
            await get('/todos/' + encodeURIComponent(todo.id), 'todo-detail', 200, { todo: toTodo(todo) });
          }
        }
        for (const project of source.projects.filter((row) => row.userId !== owner.id)) {
          await get('/projects/' + encodeURIComponent(project.id), 'foreign-project', 404);
        }
      }
    });
    return { checks, authentication: 'signed-local-token', passwordLogin: 'not-executed' };
  } finally { await runtime.shutdown(); }
}
