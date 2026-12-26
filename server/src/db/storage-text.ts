import { invalidStorageText } from '../lib/storage-text.js';
import { StorageError } from './storage.js';

export function assertStorageText(value: unknown): void {
  const issue = invalidStorageText(value);
  if (issue) throw new StorageError('INVALID_TEXT', issue.message);
}
