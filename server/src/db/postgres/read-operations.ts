import type { PoolClient } from 'pg';
import { invitedRole, invitationDeliveryRow, invitationRow, memberRow } from '../project-team.js';
import { parseRegistrationChallenge } from '../registration-challenge.js';
import { parseEmailVerification } from '../email-verification.js';
import type { z } from 'zod';
import type { ReadTx } from '../storage.js';
import { assertStorageText } from '../storage-text.js';
import { projectRow, sprintRow, todoRow, userRow } from './read-rows.js';

import { defaultPreferences, notificationDeliveryRow, notificationRow, preferenceSchema } from "../notifications.js";

import { notificationVisibility } from "./notification-visibility.js";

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

export function createPostgresReadTx(client: PoolClient, schema: string, perform: Perform, ownerMembership: boolean, userProfile = false, taskAssignment = false): ReadTx {
  const taskColumns = todoColumns + (taskAssignment ? ', t.assignee_id' : '');
  const userColumns = 'id, name, email, password_hash, created_at' + (userProfile ? ', job_title, bio, session_version' : '');
  const visible = notificationVisibility(schema);
  const users = `"${schema}".users`;
  const projects = `"${schema}".projects`;
  const sprints = `"${schema}".sprints`;
  const todos = `"${schema}".todos`;
  const verifications = `"${schema}".email_verifications`;
  const registrations = `"${schema}".registration_challenges`;
  const members = `"${schema}".project_members`;
  const invitations = `"${schema}".project_invitations`;
  const deliveries = `"${schema}".project_invitation_deliveries`;
  const memberProjection = `project_id AS "projectId", user_id AS "userId", role, joined_at, xmin::text AS revision`;
  const inviteProjection = `id, project_id AS "projectId", email_normalized AS email, role,
      invited_by_user_id AS "inviterId", claimed_by_user_id AS "claimantId", encode(token_hash, 'hex') AS "tokenHash",
      status, extract(epoch FROM created_at) * 1000 AS "createdAt", extract(epoch FROM expires_at) * 1000 AS "expiresAt",
      extract(epoch FROM resolved_at) * 1000 AS "resolvedAt"`;
  const deliveryProjection = `SELECT d.invitation_id, i.project_id, extract(epoch FROM i.expires_at) * 1000 AS expires_at,
      CASE WHEN d.delivery_status <> 'closed' THEN encode(i.token_hash,'hex') END AS token_hash,
      d.sealed_token, d.delivery_status, d.next_attempt_at, d.lease_until, d.attempts
      FROM ${deliveries} d JOIN ${invitations} i ON i.id = d.invitation_id`;
  const dormantDelivery = "d.delivery_status='pending' AND d.attempts=0 AND d.next_attempt_at=extract(epoch FROM i.expires_at)*1000";
  const timestamp = (value: unknown) => value instanceof Date ? value.toISOString() : value;
  const decodeMember = (raw: Record<string, unknown>) => memberRow.parse({ projectId: raw.projectId, userId: raw.userId,
    role: raw.role, joinedAt: timestamp(raw.joined_at), revision: raw.revision });
  const decodeInvitation = (raw: Record<string, unknown>) => invitationRow.parse({ ...raw,
    createdAt: Number(raw.createdAt), expiresAt: Number(raw.expiresAt), resolvedAt: raw.resolvedAt === null ? null : Number(raw.resolvedAt) });
  const decodeDelivery = (raw: Record<string, unknown>) => invitationDeliveryRow.parse({ ...raw,
    expires_at: Number(raw.expires_at), next_attempt_at: Number(raw.next_attempt_at),
    lease_until: raw.lease_until === null ? null : Number(raw.lease_until) });
  const decodeNotificationDelivery = (row: Record<string, unknown>) => notificationDeliveryRow.parse({
    ...row, next_attempt_at: Number(row.next_attempt_at), expires_at: Number(row.expires_at),
    lease_until: row.lease_until === null ? null : Number(row.lease_until),
  });
  type Param = string | null | readonly string[];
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

  function listDecoded<T>(sql: string, value: string, decode: (row: Record<string, unknown>) => T) {
    return perform(async () => {
      assertStorageText(value);
      const { rows } = await client.query<Record<string, unknown>>(sql, [value]);
      return rows.map(decode);
    });
  }
  return {
    findProject: (id) => one(`SELECT ${projectColumns} FROM ${projects} p WHERE id=$1`, [id], (row) => projectRow.parse(row)),
    findTodoProject: (id) => one(`SELECT project_id FROM ${todos} WHERE id=$1`, [id], (row) => String(row.project_id)),
    findSprintProject: (id) => one(`SELECT project_id FROM ${sprints} WHERE id=$1`, [id], (row) => String(row.project_id)),
    findProjectMember: (id, user) => ownerMembership
      ? one(`SELECT ${memberProjection} FROM ${members} WHERE project_id=$1 AND user_id=$2`, [id, user], decodeMember)
      : one(`SELECT id AS "projectId", user_id AS "userId", 'owner' AS role, created_at AS joined_at
          FROM ${projects} WHERE id=$1 AND user_id=$2`, [id, user], decodeMember),
    listProjectMembers: (id) => ownerMembership
      ? listDecoded(`SELECT ${memberProjection} FROM ${members} WHERE project_id=$1`, id, decodeMember)
      : listDecoded(`SELECT id AS "projectId", user_id AS "userId", 'owner' AS role, created_at AS joined_at FROM ${projects} WHERE id=$1`, id, decodeMember),
    listMemberProjectIds: (id) => ownerMembership
      ? listDecoded(`SELECT project_id FROM ${members} WHERE user_id=$1 AND role <> 'owner'`, id, (row) => String(row.project_id))
      : perform(async () => []),
    listSharedProjects: (id) => ownerMembership
      ? listDecoded(`SELECT ${projectColumns}, m.role FROM ${members} m JOIN ${projects} p ON p.id=m.project_id
          WHERE m.user_id=$1 AND m.role <> 'owner'`, id,
        row => ({ project: projectRow.parse(row), role: invitedRole.parse(row.role) }))
      : perform(async () => []),
    listProjectStats: (ids) => ids.length === 0 ? Promise.resolve([]) : perform(async () => {
      assertStorageText(ids);
      const { rows } = await client.query<{ project_id: string; total: string; backlog: string;
        sprint_id: string | null; sprint_name: string | null }>(`
        SELECT picked.id AS project_id, coalesce(counts.total,0) AS total, coalesce(counts.backlog,0) AS backlog,
          s.id AS sprint_id, s.name AS sprint_name
        FROM unnest($1::text[]) picked(id)
        LEFT JOIN (
          SELECT project_id, count(*) AS total, count(*) FILTER (WHERE sprint_id IS NULL) AS backlog
          FROM ${todos} WHERE project_id=ANY($1::text[]) GROUP BY project_id
        ) counts ON counts.project_id=picked.id
        LEFT JOIN ${sprints} s ON s.project_id=picked.id AND s.status='active'`, [ids]);
      return rows.map(({ project_id, total, backlog, sprint_id, sprint_name }) => ({ projectId: project_id,
        stats: { totalTodos: Number(total), backlogCount: Number(backlog),
          activeSprint: sprint_id !== null && sprint_name !== null ? { id: sprint_id, name: sprint_name } : null } }));
    }),
    findInvitation: (id) => one(`SELECT ${inviteProjection} FROM ${invitations} WHERE id=$1`, [id], decodeInvitation),
    findInvitationByHash: (hash) => one(`SELECT ${inviteProjection} FROM ${invitations} WHERE token_hash=decode($1,'hex')`, [hash], decodeInvitation),
    listProjectInvitations: (id) => listDecoded(`SELECT ${inviteProjection} FROM ${invitations} WHERE project_id=$1 ORDER BY created_at,id`, id, decodeInvitation),
    listClaimedInvitations: (id) => listDecoded(`SELECT ${inviteProjection} FROM ${invitations} WHERE claimed_by_user_id=$1 ORDER BY created_at,id`, id, decodeInvitation),
    findInvitationDelivery: (id) => one(`${deliveryProjection} WHERE d.invitation_id=$1`, [id], decodeDelivery),
    findDueInvitationDelivery: (now) => one(`${deliveryProjection}
      WHERE d.delivery_status <> 'closed' AND (i.expires_at <= to_timestamp($1::bigint / 1000.0)
        OR (d.delivery_status IN ('pending', 'sending') AND coalesce(d.lease_until, d.next_attempt_at) <= $1::bigint)
        OR (${dormantDelivery}))
      ORDER BY least(extract(epoch FROM i.expires_at)*1000, CASE
        WHEN ${dormantDelivery} THEN extract(epoch FROM i.created_at)*1000
        WHEN d.delivery_status IN ('pending', 'sending') THEN coalesce(d.lease_until, d.next_attempt_at)
        END), d.invitation_id LIMIT 1`,
      [String(now)], decodeDelivery),
    findRegistration: (email) => one(`SELECT to_jsonb(r) AS state FROM ${registrations} r WHERE email = $1`,
      [email], (row) => parseRegistrationChallenge(row.state)),
    findDueRegistration: (now) => one(`SELECT to_jsonb(r) AS state FROM ${registrations} r
      WHERE token_hash IS NOT NULL AND (expires_at <= $1 OR (delivery_status = 'pending' AND next_attempt_at <= $1)
        OR (delivery_status = 'sending' AND lease_until <= $1))
      ORDER BY least(expires_at, CASE WHEN delivery_status = 'pending' THEN next_attempt_at ELSE lease_until END), email LIMIT 1`,
      [String(now)], (row) => parseRegistrationChallenge(row.state)),
    registrationEmailExists: async (email) => Boolean(await one(`SELECT 1 FROM ${users}
      WHERE lower(btrim(email, E' \\t\\r\\n\\f\\013')) = $1 LIMIT 1`, [email], () => true)),
    findEmailVerification: (id) => one(`SELECT to_jsonb(v) AS state FROM ${verifications} v WHERE user_id = $1`,
      [id], (row) => parseEmailVerification(row.state)),
    findNotification: (id) => one(`SELECT * FROM "${schema}".notifications WHERE id=$1`,[id], (row) =>
      notificationRow.parse({ ...row, created_at: Number(row.created_at), read_at: row.read_at === null ? null : Number(row.read_at) })),
    findNotificationDelivery: (id) => one(`SELECT * FROM "${schema}".notification_deliveries WHERE notification_id=$1`,[id], decodeNotificationDelivery),
    dueNotificationDelivery: (now) => one(`SELECT * FROM "${schema}".notification_deliveries
      WHERE (delivery_status='pending' AND next_attempt_at <= $1::bigint)
        OR (delivery_status='sending' AND lease_until <= $1::bigint)
      ORDER BY next_attempt_at,notification_id LIMIT 1`,[String(now)],decodeNotificationDelivery),
    reminderCandidates: (day, previousDay, startDay, limit, taskId) => perform(async () => {
      const { rows } = await client.query<import('../notifications.js').ReminderCandidate>(`
        SELECT c.* FROM (
          SELECT CASE WHEN t.due_date=$1 THEN 'task_due_soon' ELSE 'task_overdue' END AS type,
            t.project_id AS "projectId", t.id AS "resourceId", t.assignee_id AS "userId", t.due_date AS date
          FROM ${todos} t WHERE t.assignee_id IS NOT NULL AND t.status <> 'done'
            AND $1 > $3 AND t.due_date IN ($1,$2) ${taskId === undefined ? '' : 'AND t.id=$5 AND t.due_date=$1'}
          UNION ALL
          SELECT 'sprint_ending_soon', s.project_id, s.id, m.user_id, s.end_date FROM ${sprints} s
          JOIN ${members} m ON m.project_id=s.project_id WHERE $1 > $3 AND s.status='active' AND s.end_date=$1
            ${taskId === undefined ? '' : 'AND false'}
        ) c WHERE EXISTS (SELECT 1 FROM ${members} m WHERE m.project_id=c."projectId" AND m.user_id=c."userId"
          AND (m.role='owner' OR EXISTS (SELECT 1 FROM ${users} u
            JOIN ${verifications} e ON e.user_id=u.id AND e.email=u.email
            WHERE u.id=m.user_id AND e.verified_at IS NOT NULL)))
          AND NOT EXISTS (SELECT 1 FROM "${schema}".notifications n WHERE n.user_id=c."userId"
          AND n.type=c.type AND n.event_key=c."resourceId" || ':' || c.date)
        LIMIT $4`, taskId === undefined ? [day, previousDay, startDay, limit] : [day, previousDay, startDay, limit, taskId]);
      return rows;
    }),
    listNotifications: (userId, page) => perform(async () => {
      const result = await client.query(`SELECT n.* FROM "${schema}".notifications n
        WHERE n.user_id=$1 AND ${visible} AND (NOT $3::boolean OR read_at IS NULL)
        AND ($4::bigint IS NULL OR (created_at,id) < ($4::bigint,$5::text COLLATE "C"))
        ORDER BY created_at DESC,id DESC LIMIT $6`,
      [userId, page.now, Boolean(page.unreadOnly), page.before?.time ?? null, page.before?.id ?? null, page.limit]);
      return result.rows.map((row) => notificationRow.parse({ ...row, created_at: Number(row.created_at),
        read_at: row.read_at === null ? null : Number(row.read_at) }));
    }),
    unreadNotifications: (userId, now) => perform(async () => {
      const { rows } = await client.query(`SELECT count(*) AS total FROM "${schema}".notifications n
        WHERE n.user_id=$1 AND ${visible} AND read_at IS NULL`, [userId, now]);
      return Number(rows[0]?.total ?? 0);
    }),
    notificationPreferences: (userId) => perform(async () => {
      const { rows } = await client.query(`SELECT task_assigned,task_due_soon,task_overdue,sprint_ending_soon
        FROM "${schema}".notification_preferences WHERE user_id=$1`, [userId]);
      return rows[0] ? preferenceSchema.parse(rows[0]) : defaultPreferences;
    }),
    findDueEmailVerification: (now) => one(`SELECT to_jsonb(v) AS state FROM ${verifications} v
      WHERE token_hash IS NOT NULL AND (expires_at <= $1 OR
        delivery_status IN ('pending', 'sending') AND coalesce(lease_until, next_attempt_at) <= $1)
      ORDER BY least(expires_at, coalesce(lease_until, next_attempt_at)), user_id LIMIT 1`,
      [String(now)], (row) => parseEmailVerification(row.state)),
    findUserById: (id) => one(`SELECT ${userColumns} FROM ${users} WHERE id = $1`,
      [id], (row) => userRow.parse(row)),
    findUserByEmail: (email) => one(`SELECT ${userColumns} FROM ${users} WHERE email = $1`,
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
    findOwnedTodo: (ownerId, id) => one(`SELECT ${taskColumns}, ${ownedProject}
        FROM ${todos} t JOIN ${projects} p ON p.id = t.project_id WHERE p.user_id = $1 AND t.id = $2`,
      [ownerId, id], (row) => {
        const { record, project } = owned(todoRow)(row);
        return { todo: record, project };
      }),
    findSprintInProject: (projectId, id) => one(`SELECT ${sprintColumns} FROM ${sprints} s WHERE s.project_id = $1 AND s.id = $2`,
      [projectId, id], (row) => sprintRow.parse(row)),
    findTodoInProject: (projectId, id) => one(`SELECT ${taskColumns} FROM ${todos} t WHERE t.project_id = $1 AND t.id = $2`,
      [projectId, id], (row) => todoRow.parse(row)),
    listProjectSprints: (projectId) => many(`SELECT ${sprintColumns} FROM ${sprints} s WHERE s.project_id = $1 ORDER BY s.insertion_ordinal`,
      [projectId], sprintRow, (a, b) => rank[a.status] - rank[b.status] || (a.status === 'completed'
        ? (b.completedAt ?? '').localeCompare(a.completedAt ?? '') : a.createdAt.localeCompare(b.createdAt))),
    findActiveSprint: (projectId) => one(`SELECT ${sprintColumns} FROM ${sprints} s WHERE s.project_id = $1 AND s.status = 'active'`,
      [projectId], (row) => sprintRow.parse(row)),
    listProjectTodos: (projectId, sprintId) => {
      const filter = sprintId === undefined ? '' : sprintId === null ? ' AND t.sprint_id IS NULL' : ' AND t.sprint_id = $2';
      return many(`SELECT ${taskColumns} FROM ${todos} t WHERE t.project_id = $1${filter} ORDER BY t.insertion_ordinal`,
        typeof sprintId === 'string' ? [projectId, sprintId] : [projectId], todoRow);
    },
    listAssigneeIdentities: (ids) => ids.length === 0 ? Promise.resolve([]) : perform(async () => {
      assertStorageText(ids);
      const { rows } = await client.query<{ id: string; name: string }>(
        `SELECT id, name FROM ${users} WHERE id=ANY($1::text[])`, [ids]);
      return rows;
    }),
    listSprintTodos: (projectId, sprintIds) => sprintIds.length === 0 ? Promise.resolve([]) :
      many(`SELECT ${taskColumns} FROM ${todos} t WHERE t.project_id=$1 AND t.sprint_id=ANY($2::text[])
        ORDER BY t.insertion_ordinal`, [projectId, sprintIds], todoRow),
    listOrderedTodos: (projectId, sprintId, options) => {
      const params: Param[] = [projectId];
      let filter = sprintId === null ? 't.sprint_id IS NULL' : `t.sprint_id = $${params.push(sprintId)}`;
      if (sprintId !== null && options?.status !== undefined) filter += ` AND t.status = $${params.push(options.status)}`;
      if (options?.exceptId !== undefined) filter += ` AND t.id <> $${params.push(options.exceptId)}`;
      return many(`SELECT ${taskColumns} FROM ${todos} t WHERE t.project_id = $1 AND ${filter} ORDER BY t.insertion_ordinal`,
        params, todoRow, (a, b) => a.order - b.order || a.createdAt.localeCompare(b.createdAt));
    },
  };
}
