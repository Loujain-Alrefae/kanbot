import type { z } from 'zod';
import { AppError, badRequest } from '../lib/errors.js';
import { invalidStorageText } from '../lib/storage-text.js';

export function validateRequestText<T>(value: T): T {
  const issue = invalidStorageText(value);
  if (issue) throw badRequest(issue.message, issue.path);
  return value;
}

/** Parse a request body/query with a zod schema, or throw a 400 with per-field details. */
export function parse<T extends z.ZodType>(schema: T, input: unknown): z.infer<T> {
  return validateRequestText(parseShape(schema, input));
}

/** Validate request shape for values that are not persisted as text, such as a password. */
export function parseShape<T extends z.ZodType>(schema: T, input: unknown): z.infer<T> {
  const result = schema.safeParse(input);
  if (result.success) return result.data;
  const details = result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }));
  const first = details[0];
  throw new AppError(
    400,
    'VALIDATION_ERROR',
    first ? `${first.path ? `${first.path}: ` : ''}${first.message}` : 'Invalid request',
    details,
  );
}
