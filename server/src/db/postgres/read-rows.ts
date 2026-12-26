import { z } from 'zod';
import { STORY_POINTS, TODO_PRIORITIES, TODO_STATUSES, TODO_TYPES } from '../../types/api.js';
import type { ProjectRecord, SprintRecord, TodoRecord, UserRecord } from '../records.js';

const text = z.string();
const nullableText = text.nullable();
const count = z.number().int().nonnegative();
// Keep int8 values textual until the exact range has been checked.
const int8 = z.string().regex(/^(0|[1-9][0-9]*)$/)
  .pipe(z.string().refine((value) => BigInt(value) <= BigInt(Number.MAX_SAFE_INTEGER), 'Value exceeds the safe integer range'))
  .transform(Number);
const timestamps = { created_at: text, updated_at: text };

export const sprintCompletedStats = z.looseObject({
  totalTodos: count, doneTodos: count, totalPoints: count, donePoints: count,
  byStatus: z.record(z.enum(TODO_STATUSES), count), carriedOver: count,
}).nullable();
export const sprintSummary = z.looseObject({
  content: text, source: z.enum(['mock', 'ai']), generatedAt: text,
}).nullable();

export const userRow = z.object({
  id: text, name: text, email: text, password_hash: text, created_at: text,
  job_title: text.nullable().optional(), bio: text.nullable().optional(),
  session_version: z.number().int().min(0).max(2147483647).optional(),
}).transform((row): UserRecord => ({
  id: row.id, name: row.name, email: row.email, passwordHash: row.password_hash, createdAt: row.created_at,
  ...(row.session_version !== undefined && { jobTitle: row.job_title, bio: row.bio, sessionVersion: row.session_version }),
}));

export const projectRow = z.object({
  id: text, user_id: text, name: text, key: text, description: text,
  next_todo_number: int8, next_sprint_number: int8, ...timestamps,
}).transform((row): ProjectRecord => ({
  id: row.id, userId: row.user_id, name: row.name, key: row.key, description: row.description,
  nextTodoNumber: row.next_todo_number, nextSprintNumber: row.next_sprint_number,
  createdAt: row.created_at, updatedAt: row.updated_at,
}));

export const sprintRow = z.object({
  id: text, project_id: text, name: text, goal: text, status: z.enum(['planned', 'active', 'completed']),
  start_date: nullableText, end_date: nullableText, started_at: nullableText, completed_at: nullableText,
  completed_stats: sprintCompletedStats,
  summary: sprintSummary,
  ...timestamps,
}).transform((row): SprintRecord => ({
  id: row.id, projectId: row.project_id, name: row.name, goal: row.goal, status: row.status,
  startDate: row.start_date, endDate: row.end_date, startedAt: row.started_at, completedAt: row.completed_at,
  completedStats: row.completed_stats, summary: row.summary, createdAt: row.created_at, updatedAt: row.updated_at,
}));

export const todoRow = z.object({
  id: text, project_id: text, sprint_id: nullableText, key: text, title: text, description: text,
  type: z.enum(TODO_TYPES), status: z.enum(TODO_STATUSES), priority: z.enum(TODO_PRIORITIES),
  story_points: z.literal(STORY_POINTS).nullable(), labels: z.array(text), due_date: nullableText,
  assignee_id: nullableText.optional(), todo_order: int8, ...timestamps, completed_at: nullableText,
}).transform((row): TodoRecord => ({
  id: row.id, projectId: row.project_id, sprintId: row.sprint_id, key: row.key,
  title: row.title, description: row.description, type: row.type, status: row.status, priority: row.priority,
  storyPoints: row.story_points, labels: row.labels, dueDate: row.due_date, order: row.todo_order,
  ...(row.assignee_id !== undefined && { assigneeId: row.assignee_id }),
  createdAt: row.created_at, updatedAt: row.updated_at, completedAt: row.completed_at,
}));
