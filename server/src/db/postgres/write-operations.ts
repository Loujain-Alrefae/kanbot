import type { PoolClient } from 'pg';
import { deliveryUpdateColumns } from './invitation-delivery-grants.js';
import { invitationDeliveryRow, invitationRow, invitedRole, memberRow } from '../project-team.js';
import { registrationContextColumns, registrationOtpColumns, registrationUpdateColumns } from './registration-grants.js';
import { parseRegistrationChallenge, requireRegistrationScope } from '../registration-challenge.js';
import { parseEmailVerification, requireEmailWriteScope } from '../email-verification.js';
import { verificationOtpColumns, verificationUpdateColumns } from './email-verification-grants.js';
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
import { notificationDeliveryRow, notificationRow, preferenceSchema } from "../notifications.js";

import { notificationVisibility } from "./notification-visibility.js";

const todoColumns = { sprintId: 'sprint_id', title: 'title', description: 'description', type: 'type', status: 'status',
  priority: 'priority', storyPoints: 'story_points', labels: 'labels', dueDate: 'due_date', assigneeId: 'assignee_id', updatedAt: 'updated_at',
  completedAt: 'completed_at' } satisfies Record<keyof TodoPatch, string>;

function validateSprintHistory(changes: SprintPatch) {
  if (changes.summary !== undefined) sprintSummary.parse(changes.summary);
  if (changes.completedStats !== undefined) sprintCompletedStats.parse(changes.completedStats);
}

export function createPostgresWriteTx(
  client: PoolClient, schema: string, scope: WriteScope, perform: Perform, allowWrite: () => void, ownerMembership: boolean, userProfile = false, taskAssignment = false,
): Omit<WriteTx, keyof ReadTx> {
  const users = `"${schema}".users`;
  const projects = `"${schema}".projects`;
  const sprints = `"${schema}".sprints`;
  const todos = `"${schema}".todos`;
  const verifications = `"${schema}".email_verifications`;
  const registrations = `"${schema}".registration_challenges`;
  const members = `"${schema}".project_members`;
  const invitations = `"${schema}".project_invitations`;
  const deliveries = `"${schema}".project_invitation_deliveries`;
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
  function account() {
    if (!userProfile || scope.kind !== 'account') throw new StorageError('WRITE_SCOPE', 'An account write scope is required.');
    return scope;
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
    if (scope.kind === 'registration' || scope.kind === 'email' || scope.kind === 'account' || scope.projectId !== id) {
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
    addProjectMember: (input) => write(input, async (input) => {
      const row = memberRow.parse(input);
      await requireProject(row.projectId);
      invitedRole.parse(row.role);
      await mutate(`INSERT INTO ${members} (project_id,user_id,role,joined_at) VALUES ($1,$2,$3,$4)`,
        [row.projectId,row.userId,row.role,row.joinedAt]);
    }),
    setProjectMemberRole: (projectId, userId, role) => write([projectId,userId,role] as const, async ([projectId,userId,role]) => {
      await requireProject(projectId);
      const existing = await client.query(`SELECT role FROM ${members} WHERE project_id=$1 AND user_id=$2 AND role <> 'owner'`, [projectId,userId]);
      if (!existing.rowCount) throw new StorageError('INVALID_RELATION', 'Project member not found.');
      if (existing.rows[0].role !== invitedRole.parse(role)) {
        await mutate(`UPDATE ${members} SET role=$3 WHERE project_id=$1 AND user_id=$2 AND role <> 'owner'`, [projectId,userId,role]);
      }
    }),
    removeProjectMember: (projectId, userId) => write([projectId,userId] as const, async ([projectId,userId]) => {
      await requireProject(projectId);
      const result = await mutate(`DELETE FROM ${members} WHERE project_id=$1 AND user_id=$2 AND role <> 'owner'`, [projectId,userId]);
      if (!result.rowCount) throw new StorageError('INVALID_RELATION', 'Project member not found.');
    }),
    insertInvitation: (input) => write(input, async (input) => {
      const row = invitationRow.parse(input);
      await requireProject(row.projectId);
      await mutate(`INSERT INTO ${invitations} (id,project_id,email_normalized,role,invited_by_user_id,claimed_by_user_id,token_hash,status,created_at,expires_at,resolved_at)
        VALUES ($1,$2,$3,$4,$5,$6,decode($7,'hex'),$8,$9,$10,$11)`,
      [row.id,row.projectId,row.email,row.role,row.inviterId,row.claimantId,row.tokenHash,row.status,
        new Date(row.createdAt),new Date(row.expiresAt),row.resolvedAt === null ? null : new Date(row.resolvedAt)]);
    }),
    resolveInvitation: (projectId, id, patch) => write([projectId,id,patch] as const, async ([projectId,id,patch]) => {
      await requireProject(projectId);
      const result = await mutate(`UPDATE ${invitations} SET claimed_by_user_id=$3,status=$4,resolved_at=$5
        WHERE id=$1 AND project_id=$2 AND status='pending'`,
        [id,projectId,patch.claimantId,patch.status,patch.resolvedAt === null ? null : new Date(patch.resolvedAt)]);
      if (!result.rowCount) throw new StorageError('INVALID_RELATION', 'Pending invitation not found.');
    }),
    saveInvitationDelivery: (input) => write(input, async (input) => {
      const row = invitationDeliveryRow.parse(input);
      await requireProject(row.project_id);
      const columns = ['invitation_id', ...deliveryUpdateColumns];
      const result = await mutate(`INSERT INTO ${deliveries} (${columns.join(',')})
        SELECT i.id,$3,$4,$5,$6,$7 FROM ${invitations} i WHERE i.id=$1 AND i.project_id=$2
        ON CONFLICT (invitation_id) DO UPDATE SET ${deliveryUpdateColumns.map((column) => `${column}=EXCLUDED.${column}`).join(',')}`,
      [row.invitation_id,row.project_id,row.sealed_token,row.delivery_status,row.next_attempt_at,row.lease_until,row.attempts]);
      if (!result.rowCount) throw new StorageError('INVALID_RELATION', 'Invitation delivery does not belong to this project.');
    }),
    saveRegistration: (input) => write(input, async (input) => {
      const row = parseRegistrationChallenge(input);
      requireRegistrationScope(scope, row.email);
      const updates = row.recovery_failed != null ? registrationContextColumns :
        row.otp_failures == null ? registrationUpdateColumns : registrationOtpColumns;
      const columns = ['email', ...updates] as const;
      await mutate(`INSERT INTO ${registrations} (${columns.join(', ')})
        VALUES (${columns.map((_, index) => '$' + (index + 1)).join(', ')})
        ON CONFLICT (email) DO UPDATE SET ${updates.map((key) => `${key} = EXCLUDED.${key}`).join(', ')}`,
      columns.map((key) => row[key]));
    }),
    saveEmailVerification: (input) => write(input, async (input) => {
      const row = parseEmailVerification(input);
      requireEmailWriteScope(scope, row);
      const updates = row.otp_failures == null ? verificationUpdateColumns : verificationOtpColumns;
      const columns = ['user_id', 'email', ...updates] as const;
      const values = columns.map((key) => row[key]);
      try {
        const result = await mutate(`INSERT INTO ${verifications} (${columns.join(', ')})
          VALUES (${columns.map((_, index) => '$' + (index + 1)).join(', ')})
          ON CONFLICT (user_id) DO UPDATE SET
          ${updates.map((key) => `${key} = EXCLUDED.${key}`).join(', ')}
          WHERE email_verifications.email = EXCLUDED.email`, values);
        if (!result.rowCount) throw new StorageError('INVALID_RELATION', 'Verification account does not match.');
      } catch (error) {
        if (error instanceof StorageError) throw error;
        throw new StorageError('INVALID_RELATION', 'Email verification state could not be saved.');
      }
    }),
    insertNotification: (input) => write(input, async (value) => {
      const row = notificationRow.parse(value);
      await requireProject(row.project_id);
      const result = await mutate(`INSERT INTO "${schema}".notifications
        (id,user_id,project_id,todo_id,sprint_id,invitation_id,type,event_key,created_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (user_id,type,event_key) DO NOTHING`,
      [row.id,row.user_id,row.project_id,row.todo_id,row.sprint_id,row.invitation_id,row.type,row.event_key,row.created_at]);
      return result.rowCount === 1;
    }),
    saveNotificationDelivery: (input) => write(input, async (value) => {
      const row = notificationDeliveryRow.parse(value);
      const { rows } = await client.query<{ project_id: string }>(`SELECT project_id FROM "${schema}".notifications WHERE id=$1`,[row.notification_id]);
      const event = rows[0];
      if (!event) return;
      await requireProject(event.project_id);
      await mutate(`INSERT INTO "${schema}".notification_deliveries
        (notification_id,delivery_status,next_attempt_at,lease_until,expires_at,attempts) VALUES ($1,$2,$3,$4,$5,$6)
        ON CONFLICT (notification_id) DO UPDATE SET delivery_status=EXCLUDED.delivery_status,
          next_attempt_at=EXCLUDED.next_attempt_at,lease_until=EXCLUDED.lease_until,attempts=EXCLUDED.attempts`,
      [row.notification_id,row.delivery_status,row.next_attempt_at,row.lease_until,row.expires_at,row.attempts]);
    }),
    closeTaskAssignmentDeliveries: (todoId) => write(todoId, async (id) => {
      const projectId = await assignedProject(todos, id);
      if (!projectId) return;
      await mutate(`UPDATE "${schema}".notification_deliveries d SET delivery_status='closed',lease_until=NULL
        FROM "${schema}".notifications n WHERE n.id=d.notification_id AND n.todo_id=$1
          AND n.type='task_assigned' AND d.delivery_status IN ('pending','sending')`,[id]);
    }),
    markNotificationsRead: (id, now) => write([id, now] as const, async ([key, at]) => {
      const { userId, sessionVersion } = account();
      const result = await mutate(`UPDATE "${schema}".notifications n SET read_at=COALESCE(read_at,GREATEST(created_at,$2))
        WHERE user_id=$1 AND ($3::text IS NULL OR n.id=$3)
        AND EXISTS (SELECT 1 FROM "${schema}".users u WHERE u.id=$1 AND u.session_version=$4)
        AND ${notificationVisibility(schema)}`, [userId,at,key,sessionVersion]);
      return key === null || (result.rowCount ?? 0) > 0;
    }),
    saveNotificationPreferences: (input) => write(input, async (changes) => {
      const { userId, sessionVersion } = account();
      const { rows } = await mutate(`INSERT INTO "${schema}".notification_preferences AS p
        (user_id,task_assigned,task_due_soon,task_overdue,sprint_ending_soon)
        SELECT id,COALESCE($2,false),COALESCE($3,false),COALESCE($4,false),COALESCE($5,false)
        FROM "${schema}".users WHERE id=$1 AND session_version=$6
        ON CONFLICT (user_id) DO UPDATE SET task_assigned=COALESCE($2,p.task_assigned),
          task_due_soon=COALESCE($3,p.task_due_soon),task_overdue=COALESCE($4,p.task_overdue),sprint_ending_soon=COALESCE($5,p.sprint_ending_soon)
        RETURNING task_assigned,task_due_soon,task_overdue,sprint_ending_soon`,
      [userId,changes.task_assigned ?? null,changes.task_due_soon ?? null,changes.task_overdue ?? null,changes.sprint_ending_soon ?? null,sessionVersion]);
      if (!rows[0]) throw new StorageError('WRITE_SCOPE', 'An active account scope is required.');
      return preferenceSchema.parse(rows[0]);
    }),
    updateUserProfile: (changes) => write(changes, async (value) => {
      const { userId, sessionVersion } = account();
      return (await mutate(`UPDATE ${users} SET name=COALESCE($3,name),
        job_title=CASE WHEN $4::boolean THEN $5 ELSE job_title END,
        bio=CASE WHEN $6::boolean THEN $7 ELSE bio END WHERE id=$1 AND session_version=$2`,
      [userId, sessionVersion, value.name ?? null, value.jobTitle !== undefined, value.jobTitle ?? null,
        value.bio !== undefined, value.bio ?? null])).rowCount === 1;
    }),
    rotateUserPassword: (passwordHash) => write(passwordHash, async (hash) => {
      const { userId, sessionVersion } = account();
      return (await mutate(`UPDATE ${users} SET password_hash=$3, session_version=session_version+1
        WHERE id=$1 AND session_version=$2`, [userId, sessionVersion, hash])).rowCount === 1;
    }),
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
      if (ownerMembership) await mutate(`INSERT INTO "${schema}".project_members (project_id,user_id,role,joined_at)
        VALUES ($1,$2,'owner',$3)`, [p.id, p.userId, p.createdAt]);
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
      if (changes.assigneeId !== undefined && !taskAssignment) {
        throw new StorageError("WRITE_SCOPE", "Task assignment is unavailable for this storage profile.");
      }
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
