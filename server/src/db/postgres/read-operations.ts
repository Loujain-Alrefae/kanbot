import type { PoolClient } from 'pg';
import type { z } from 'zod';
import type { ReadTx } from '../storage.js';
import { assertStorageText } from '../storage-text.js';
import { projectRow, sprintRow, todoRow, userRow } from './read-rows.js';

type Perform = <T>(work: () => Promise<T>) => Promise<T>;

const rank = { active: 0, planned: 1, completed: 2 };
// The projection is also used inside owned joins. Explicit casts prevent JSON numeric decoding of int8.
const projectColumns = `p.id, p.user_id, p.name, p.key, p.description, p.created_at, p.updated_at,
    p.next_todo_number::text AS next_todo_number, p.next_sprint_number::text AS next_sprint_number`;
const todoColumns = `t.id, t.project_id, t.sprint_id, t.key, t.title, t.description, t.type, t.status, t.priority,
    t.story_points, t.labels, t.due_date, t.todo_order::text AS todo_order, t.created_at, t.updated_at, t.completed_at`;
const sprintColumns = `s.id, s.project_id, s.name, s.goal, s.status, s.start_date, s.end_date, s.started_at, s.completed_at,
    s.completed_stats, s.summary, s.created_at, s.updated_at`;
const ownedProject = `(SELECT row_to_json(selected) FROM (SELECT ${projectColumns}) AS selected) AS owned_project`;

export function createPostgresReadTx(client: PoolClient, schema: string, perform: Perform): ReadTx {
  const users = `"${schema}".users`;
  const projects = `"${schema}".projects`;
  const sprints = `"${schema}".sprints`;
  const todos = `"${schema}".todos`;
  type Param = string | null;
  const owned = <T>(row: z.ZodType<T>) => (value: { owned_project?: unknown }) => ({
    record: row.parse(value), project: projectRow.parse(value.owned_project),
  });

  function one<T>(sql: string, params: Param[], decode: (row: Record<string, unknown>) => T) {
    return perform(async () => {
      assertStorageText(params);
      const { rows } = await client.query<Record<string, unknown>>(sql, params);
      return rows[0] === undefined ? undefined : decode(rows[0]);
    });
  }
  function many<T>(sql: string, params: Param[], row: z.ZodType<T>, compare?: (a: T, b: T) => number) {
    return perform(async () => {
      assertStorageText(params);
      const { rows } = await client.query<Record<string, unknown>>(sql, params);
      const result = rows.map((value) => row.parse(value));
      return compare ? result.sort(compare) : result;
    });
  }

  return {
    findUserById: (id) => one(`SELECT id, name, email, password_hash, created_at FROM ${users} WHERE id = $1`,
      [id], (row) => userRow.parse(row)),
    findUserByEmail: (email) => one(`SELECT id, name, email, password_hash, created_at FROM ${users} WHERE email = $1`,
      [email], (row) => userRow.parse(row)),
    findOwnedProject: (ownerId, id) => one(`SELECT ${projectColumns} FROM ${projects} p WHERE p.user_id = $1 AND p.id = $2`,
      [ownerId, id], (row) => projectRow.parse(row)),
    findProjectByKey: (ownerId, key) => one(`SELECT ${projectColumns} FROM ${projects} p WHERE p.user_id = $1 AND p.key = $2`,
      [ownerId, key], (row) => projectRow.parse(row)),
    listOwnedProjects: (ownerId) => many(`SELECT ${projectColumns} FROM ${projects} p WHERE p.user_id = $1 ORDER BY p.insertion_ordinal`,
      [ownerId], projectRow, (a, b) => b.updatedAt.localeCompare(a.updatedAt)),
    findOwnedSprint: (ownerId, id) => one(`SELECT ${sprintColumns}, ${ownedProject}
        FROM ${sprints} s JOIN ${projects} p ON p.id = s.project_id WHERE p.user_id = $1 AND s.id = $2`,
      [ownerId, id], (row) => {
        const { record, project } = owned(sprintRow)(row);
        return { sprint: record, project };
      }),
    findOwnedTodo: (ownerId, id) => one(`SELECT ${todoColumns}, ${ownedProject}
        FROM ${todos} t JOIN ${projects} p ON p.id = t.project_id WHERE p.user_id = $1 AND t.id = $2`,
      [ownerId, id], (row) => {
        const { record, project } = owned(todoRow)(row);
        return { todo: record, project };
      }),
    findSprintInProject: (projectId, id) => one(`SELECT ${sprintColumns} FROM ${sprints} s WHERE s.project_id = $1 AND s.id = $2`,
      [projectId, id], (row) => sprintRow.parse(row)),
    findTodoInProject: (projectId, id) => one(`SELECT ${todoColumns} FROM ${todos} t WHERE t.project_id = $1 AND t.id = $2`,
      [projectId, id], (row) => todoRow.parse(row)),
    listProjectSprints: (projectId) => many(`SELECT ${sprintColumns} FROM ${sprints} s WHERE s.project_id = $1 ORDER BY s.insertion_ordinal`,
      [projectId], sprintRow, (a, b) => rank[a.status] - rank[b.status] || (a.status === 'completed'
        ? (b.completedAt ?? '').localeCompare(a.completedAt ?? '') : a.createdAt.localeCompare(b.createdAt))),
    findActiveSprint: (projectId) => one(`SELECT ${sprintColumns} FROM ${sprints} s WHERE s.project_id = $1 AND s.status = 'active'`,
      [projectId], (row) => sprintRow.parse(row)),
    listProjectTodos: (projectId, sprintId) => {
      const filter = sprintId === undefined ? '' : sprintId === null ? ' AND t.sprint_id IS NULL' : ' AND t.sprint_id = $2';
      return many(`SELECT ${todoColumns} FROM ${todos} t WHERE t.project_id = $1${filter} ORDER BY t.insertion_ordinal`,
        typeof sprintId === 'string' ? [projectId, sprintId] : [projectId], todoRow);
    },
    listOrderedTodos: (projectId, sprintId, options) => {
      const params: Param[] = [projectId];
      let filter = sprintId === null ? 't.sprint_id IS NULL' : `t.sprint_id = $${params.push(sprintId)}`;
      if (sprintId !== null && options?.status !== undefined) filter += ` AND t.status = $${params.push(options.status)}`;
      if (options?.exceptId !== undefined) filter += ` AND t.id <> $${params.push(options.exceptId)}`;
      return many(`SELECT ${todoColumns} FROM ${todos} t WHERE t.project_id = $1 AND ${filter} ORDER BY t.insertion_ordinal`,
        params, todoRow, (a, b) => a.order - b.order || a.createdAt.localeCompare(b.createdAt));
    },
  };
}
