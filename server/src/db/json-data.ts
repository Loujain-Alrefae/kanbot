import { z } from 'zod';
import { STORY_POINTS, TODO_PRIORITIES, TODO_STATUSES, TODO_TYPES } from '../types/api.js';
import type { Data } from './records.js';

const text = z.string();
const nullableText = text.nullable();
const count = z.number().int().nonnegative();
const id = { id: text };
const timestamps = { createdAt: text, updatedAt: text };

// Keep unrecognized JSON fields on existing records. Missing top-level collections
// default to empty, as in the legacy reader. Invalid records fail closed.
const schema = z.looseObject({
  users: z.array(z.looseObject({
    ...id, name: text, email: text, passwordHash: text, createdAt: text,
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
    labels: z.array(text), dueDate: nullableText, order: count, completedAt: nullableText,
  })).default([]),
});

export function parseJsonData(content: string): Data {
  let value: unknown;
  try {
    value = JSON.parse(content);
  } catch {
    throw new Error('Invalid Kanbot JSON storage syntax.');
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Error('Invalid Kanbot JSON storage structure.');
  return parsed.data;
}
