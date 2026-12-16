import type { PoolClient } from 'pg';
import { assertStorageText } from '../storage-text.js';
import { StorageError, type ProjectPatch, type ReadTx, type SprintPatch, type TodoPatch, type WriteScope, type WriteTx } from '../storage.js';
import { sprintCompletedStats, sprintSummary } from './read-rows.js';

type Perform = <T>(work: () => Promise<T>) => Promise<T>;
type OwnedRow = { project_id: string };
const projectColumns = { name: 'name', key: 'key', description: 'description', nextTodoNumber: 'next_todo_number',
  nextSprintNumber: 'next_sprint_number', updatedAt: 'updated_at' } satisfies Record<keyof ProjectPatch, string>;
const sprintColumns = { name: 'name', goal: 'goal', startDate: 'start_date', endDate: 'end_date', status: 'status',
  startedAt: 'started_at', completedAt: 'completed_at', completedStats: 'completed_stats', summary: 'summary',
  updatedAt: 'updated_at' } satisfies Record<keyof SprintPatch, string>;
const todoColumns = { sprintId: 'sprint_id', title: 'title', description: 'description', type: 'type', status: 'status',
  priority: 'priority', storyPoints: 'story_points', labels: 'labels', dueDate: 'due_date', updatedAt: 'updated_at',
  completedAt: 'completed_at' } satisfies Record<keyof TodoPatch, string>;

function validateSprintHistory(changes: SprintPatch) {
  if (changes.summary !== undefined) sprintSummary.parse(changes.summary);
  if (changes.completedStats !== undefined) sprintCompletedStats.parse(changes.completedStats);
}

export function createPostgresWriteTx(
  client: PoolClient, schema: string, scope: WriteScope, perform: Perform, allowWrite: () => void,
): Omit<WriteTx, keyof ReadTx> {
  const users = `"${schema}".users`;
  const projects = `"${schema}".projects`;
  const sprints = `"${schema}".sprints`;
  const todos = `"${schema}".todos`;
  let verifiedProject = false;

  function mutate(sql: string, values: unknown[]) {
    allowWrite();
    return client.query(sql, values);
  }

  function write<Input, T>(inputs: Input, operation: (snapshot: Input) => Promise<T>) {
    let capture: { value: Input } | { error: unknown };
    try { capture = { value: structuredClone(inputs) }; }
    catch (error) { capture = { error }; }
    return perform(async () => {
      if ('error' in capture) throw capture.error;
      assertStorageText(capture.value);
      return operation(capture.value);
    });
  }
  function requireOwner(ownerId: string) {
    if (scope.kind !== 'owner' || scope.ownerId !== ownerId) {
      throw new StorageError('WRITE_SCOPE', 'This operation requires the owner write scope.');
    }
  }
  async function projectOwner(id: string) {
    const result = await client.query<{ user_id: string }>(`SELECT user_id FROM ${projects} WHERE id = $1`, [id]);
    return result.rows[0]?.user_id;
  }
  async function requireProject(id: string, ownerId?: string) {
    if (scope.kind === 'registration' || scope.projectId !== id) {
      throw new StorageError('WRITE_SCOPE', 'This operation requires the matching project write scope.');
    }
    if (verifiedProject && ownerId === undefined) return;
    if ((ownerId ?? await projectOwner(id)) !== scope.ownerId) {
      throw new StorageError('WRITE_SCOPE', 'The write scope does not own this project.');
    }
    verifiedProject = true;
  }
  async function assignedProject(table: string, id: string) {
    const result = await client.query<OwnedRow>(`SELECT project_id FROM ${table} WHERE id = $1`, [id]);
    const projectId = result.rows[0]?.project_id;
    if (projectId !== undefined) await requireProject(projectId);
    return projectId;
  }
  async function requireAssignment(projectId: string, sprintId: string | null) {
    if (sprintId === null) return;
    const found = await client.query(`SELECT 1 FROM ${sprints} WHERE project_id = $1 AND id = $2`, [projectId, sprintId]);
    if (!found.rowCount) throw new StorageError('INVALID_RELATION', 'The todo sprint must belong to the same project.');
  }
  async function patch(table: string, id: string, columns: Record<string, string>, changes: object) {
    const entries: [string, unknown][] = Object.entries(changes);
    const assignments: string[] = [];
    const values: unknown[] = [id];
    for (const [key, value] of entries) {
      if (value !== undefined && Object.hasOwn(columns, key)) assignments.push(`${columns[key]} = $${values.push(value)}`);
    }
    if (assignments.length) await mutate(`UPDATE ${table} SET ${assignments.join(', ')} WHERE id = $1`, values);
    return true;
  }
  return {
    insertUser: (user) => write(user, async (user) => {
      if (scope.kind !== 'registration' || scope.email !== user.email) {
        throw new StorageError('WRITE_SCOPE', 'This operation requires the matching registration scope.');
      }
      const email = await client.query(`SELECT 1 FROM ${users} WHERE email = $1`, [user.email]);
      if (email.rowCount) throw new StorageError('DUPLICATE_EMAIL', 'Email is already in use.');
      await mutate(`INSERT INTO ${users} (id, name, email, password_hash, created_at) VALUES ($1,$2,$3,$4,$5)`,
        [user.id, user.name, user.email, user.passwordHash, user.createdAt]);
    }),
    insertProject: (p) => write(p, async (p) => {
      requireOwner(p.userId);
      const found = await client.query(`SELECT 1 FROM ${users} WHERE id = $1`, [p.userId]);
      if (!found.rowCount) throw new StorageError('INVALID_RELATION', 'Project owner does not exist.');
      const key = await client.query(`SELECT 1 FROM ${projects} WHERE user_id = $1 AND key = $2`, [p.userId, p.key]);
      if (key.rowCount) throw new StorageError('DUPLICATE_PROJECT_KEY', 'Project key is already in use.');
      await mutate(`INSERT INTO ${projects} (id,user_id,name,key,description,next_todo_number,next_sprint_number,created_at,updated_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [p.id,p.userId,p.name,p.key,p.description,p.nextTodoNumber,p.nextSprintNumber,p.createdAt,p.updatedAt]);
    }),
    updateProject: (id, changes) => write([id, changes] as const, async ([id, changes]) => {
      const ownerId = await projectOwner(id);
      if (ownerId === undefined) return false;
      await requireProject(id, ownerId);
      if (changes.key !== undefined) requireOwner(ownerId);
      return patch(projects, id, projectColumns, changes);
    }),
    deleteProject: (id) => write(id, async (id) => {
      const ownerId = await projectOwner(id);
      if (ownerId === undefined) return false;
      await requireProject(id, ownerId);
      requireOwner(ownerId);
      await mutate(`DELETE FROM ${projects} WHERE id = $1`, [id]);
      verifiedProject = false;
      return true;
    }),
    insertSprint: (s) => write(s, async (s) => {
      await requireProject(s.projectId);
      validateSprintHistory(s);
      if (s.status === 'active') {
        const active = await client.query(`SELECT 1 FROM ${sprints} WHERE project_id = $1 AND status = 'active' AND id <> $2`, [s.projectId,s.id]);
        if (active.rowCount) throw new StorageError('ACTIVE_SPRINT_EXISTS', 'The project already has an active sprint.');
      }
      await mutate(`INSERT INTO ${sprints} (id,project_id,name,goal,start_date,end_date,status,started_at,completed_at,completed_stats,summary,created_at,updated_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [s.id,s.projectId,s.name,s.goal,s.startDate,s.endDate,s.status,s.startedAt,s.completedAt,s.completedStats,s.summary,s.createdAt,s.updatedAt]);
    }),
    updateSprint: (id, changes) => write([id, changes] as const, async ([id, changes]) => {
      if ((await assignedProject(sprints, id)) === undefined) return false;
      validateSprintHistory(changes);
      return patch(sprints, id, sprintColumns, changes);
    }),
    deleteSprint: (id) => write(id, async (id) => {
      const projectId = await assignedProject(sprints, id);
      if (projectId === undefined) return false;
      const linked = await client.query(`SELECT 1 FROM ${todos} WHERE project_id = $1 AND sprint_id = $2 LIMIT 1`, [projectId,id]);
      if (linked.rowCount) throw new StorageError('INVALID_RELATION', 'Move the sprint todos before deleting the sprint.');
      await mutate(`DELETE FROM ${sprints} WHERE id = $1`, [id]);
      return true;
    }),
    insertTodo: (t) => write(t, async (t) => {
      await requireProject(t.projectId);
      await requireAssignment(t.projectId, t.sprintId);
      if (!Number.isSafeInteger(t.order) || t.order < 0) throw new StorageError('INVALID_ORDER', 'Invalid todo order.');
      await mutate(`INSERT INTO ${todos} (id,project_id,sprint_id,key,title,description,type,status,priority,story_points,labels,due_date,todo_order,created_at,updated_at,completed_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
        [t.id,t.projectId,t.sprintId,t.key,t.title,t.description,t.type,t.status,t.priority,t.storyPoints,t.labels,t.dueDate,t.order,t.createdAt,t.updatedAt,t.completedAt]);
    }),
    updateTodo: (id, changes) => write([id, changes] as const, async ([id, changes]) => {
      const projectId = await assignedProject(todos, id);
      if (projectId === undefined) return false;
      if (changes.sprintId !== undefined) await requireAssignment(projectId, changes.sprintId);
      return patch(todos, id, todoColumns, changes);
    }),
    deleteTodo: (id) => write(id, async (id) => {
      if ((await assignedProject(todos, id)) === undefined) return false;
      await mutate(`DELETE FROM ${todos} WHERE id = $1`, [id]);
      return true;
    }),
    setTodoOrders: (changes) => write(changes, async (changes) => {
      const ids = changes.map(({ id }) => id);
      if (new Set(ids).size !== changes.length || changes.some(({ order }) => !Number.isSafeInteger(order) || order < 0)) {
        throw new StorageError('INVALID_ORDER', 'Each todo must have one valid order.');
      }
      if (changes.length === 0) return;
      const found = await client.query<OwnedRow>(`SELECT project_id FROM ${todos} WHERE id = ANY($1::text[])`, [ids]);
      if (found.rowCount !== changes.length) throw new StorageError('INVALID_RELATION', 'Order batch contains an unknown todo.');
      for (const projectId of new Set(found.rows.map((row) => row.project_id))) await requireProject(projectId);
      await mutate(`UPDATE ${todos} AS t SET todo_order = changes.new_order
        FROM unnest($1::text[], $2::bigint[]) AS changes(id, new_order) WHERE t.id = changes.id`,
        [ids, changes.map(({ order }) => order)]);
    }),
  };
}
