import { invitationDeliveryRow, invitationRow, memberRow } from './project-team.js';
import { z } from 'zod';
import { STORY_POINTS, TODO_PRIORITIES, TODO_STATUSES, TODO_TYPES } from '../types/api.js';
import type { JsonData } from './records.js';
import { registrationChallengeRow } from './registration-challenge.js';
import { emailVerificationRow } from './email-verification.js';

import { notificationDeliveryRow, notificationRow, preferenceSchema } from "./notifications.js";

const text = z.string();
const nullableText = text.nullable();
const count = z.number().int().nonnegative();
const id = { id: text };
const timestamps = { createdAt: text, updatedAt: text };

// Keep unrecognized JSON fields on existing records. Missing top-level collections
// default to empty, as in the legacy reader. Invalid records fail closed.
const schema = z.looseObject({
  notificationDeliveries: z.array(notificationDeliveryRow).optional(),
  notifications: z.array(notificationRow).optional(),
  notificationPreferences: z.record(z.string(), preferenceSchema).optional(),
  projectMembers: z.array(memberRow).optional(),
  projectInvitations: z.array(invitationRow).optional(),
  invitationDeliveries: z.array(invitationDeliveryRow).optional(),
  registrationChallenges: z.array(registrationChallengeRow).optional(),
  emailVerifications: z.array(emailVerificationRow).optional(),
  users: z.array(z.looseObject({
    ...id, name: text, email: text, passwordHash: text, createdAt: text,
    jobTitle: text.max(100).nullable().optional(), bio: text.max(1000).nullable().optional(),
    sessionVersion: z.number().int().min(0).max(2147483647).optional(),
  })).default([]),
  projects: z.array(z.looseObject({
    ...id, ...timestamps, userId: text, name: text, key: text, description: text,
    nextTodoNumber: count, nextSprintNumber: count,
  })).default([]),
  sprints: z.array(z.looseObject({
    ...id, ...timestamps, projectId: text, name: text, goal: text,
    startDate: nullableText, endDate: nullableText, status: z.enum(['planned', 'active', 'completed']),
    startedAt: nullableText, completedAt: nullableText,
    completedStats: z.looseObject({
      totalTodos: count, doneTodos: count, totalPoints: count, donePoints: count,
      byStatus: z.record(z.enum(TODO_STATUSES), count), carriedOver: count,
    }).nullable(),
    summary: z.looseObject({ content: text, source: z.enum(['mock', 'ai']), generatedAt: text }).nullable(),
  })).default([]),
  todos: z.array(z.looseObject({
    ...id, ...timestamps, projectId: text, sprintId: nullableText, key: text, title: text,
    description: text, type: z.enum(TODO_TYPES), status: z.enum(TODO_STATUSES),
    priority: z.enum(TODO_PRIORITIES), storyPoints: z.literal(STORY_POINTS).nullable(),
    labels: z.array(text), dueDate: nullableText, assigneeId: nullableText.optional(), order: count, completedAt: nullableText,
  })).default([]),
});

export function parseJsonData(content: string): JsonData {
  let value: unknown;
  try {
    value = JSON.parse(content);
  } catch {
    throw new Error('Invalid Kanbot JSON storage syntax.');
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Error('Invalid Kanbot JSON storage structure.');
  const rows = parsed.data.emailVerifications ?? [];
  const users = new Map(parsed.data.users.map(({ id, email }) => [id, email]));
  const hashes = rows.flatMap((row) => row.token_hash === null ? [] : [row.token_hash]);
  if (new Set(rows.map((row) => row.user_id)).size !== rows.length ||
      new Set(hashes).size !== hashes.length || rows.some((row) => users.get(row.user_id) !== row.email)) {
    throw new Error('Invalid Kanbot JSON email verification relationships.');
  }
  const challenges = parsed.data.registrationChallenges ?? [];
  const tokens = challenges.flatMap((row) => row.token_hash === null ? [] : [row.token_hash]);
  if (new Set(challenges.map((row) => row.email)).size !== challenges.length || new Set(tokens).size !== tokens.length) {
    throw new Error('Invalid Kanbot JSON registration challenge relationships.');
  }
  const { projectMembers, projects, projectInvitations = [], invitationDeliveries = [] } = parsed.data;
  const owners = new Map(projects.map((project) => [project.id, project.userId]));
  if (projectMembers) {
    const keys = new Set(projectMembers.map((row) => JSON.stringify([row.projectId, row.userId])));
    if (keys.size !== projectMembers.length || projectMembers.some((row) => !owners.has(row.projectId) || !users.has(row.userId) ||
        (row.role === 'owner') !== (owners.get(row.projectId) === row.userId)) ||
        projects.some((project) => !keys.has(JSON.stringify([project.id, project.userId])))) {
      throw new Error('Invalid Kanbot JSON project memberships.');
    }
  }
  const memberKeys = new Set((projectMembers ?? []).map(({ projectId, userId }) => JSON.stringify([projectId, userId])));
  if (parsed.data.todos.some(({ projectId, assigneeId }) => assigneeId != null &&
      (!users.has(assigneeId) || !owners.has(projectId) ||
       (owners.get(projectId) !== assigneeId && !memberKeys.has(JSON.stringify([projectId, assigneeId])))))) {
    throw new Error('Invalid Kanbot JSON task assignments.');
  }
  const invitations = new Map(projectInvitations.map((row) => [row.id, row]));
  const pending = projectInvitations.filter((row) => row.status === 'pending');
  if (invitations.size !== projectInvitations.length || new Set(projectInvitations.map((row) => row.tokenHash)).size !== invitations.size ||
      new Set(pending.map((row) => JSON.stringify([row.projectId, row.email]))).size !== pending.length ||
      projectInvitations.some((row) => !owners.has(row.projectId) || !users.has(row.inviterId) ||
        row.claimantId !== null && !users.has(row.claimantId))) {
    throw new Error('Invalid Kanbot JSON project invitations.');
  }
  if (new Set(invitationDeliveries.map((row) => row.invitation_id)).size !== invitationDeliveries.length ||
      invitationDeliveries.some((row) => {
        const invitation = invitations.get(row.invitation_id);
        return !invitation || invitation.projectId !== row.project_id || invitation.expiresAt !== row.expires_at ||
          (row.token_hash !== null && invitation.tokenHash !== row.token_hash);
      })) {
    throw new Error('Invalid Kanbot JSON invitation delivery relationships.');
  }
  return parsed.data;
}
