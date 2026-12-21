import { DatabaseError, type PoolClient } from 'pg';
import { StorageError, type StorageErrorCode, type WriteScope } from '../storage.js';

// These two-int namespaces are disjoint from each other and the test harness's bigint lock.
const namespace = { registration: 19031, owner: 19032, project: 19033, email: 19034 };

async function lockScope(client: PoolClient, schema: string, scope: WriteScope) {
  const lock = (kind: keyof typeof namespace, key: string) =>
    client.query('SELECT pg_catalog.pg_advisory_xact_lock($1::integer, pg_catalog.hashtext($2::text))',
      [namespace[kind], `${schema}:${key}`]);
  if (scope.kind === 'registration') {
    await lock('registration', scope.email);
    if (scope.emailVerification) await lock('email', 'verification');
    return;
  }
  if (scope.kind === 'email') {
    await lock('email', 'verification');
    return;
  }
  if (scope.kind === 'account') return; // The version-checked UPDATE serializes changes to this user row.
  if (scope.kind === 'owner') await lock('owner', scope.ownerId);
  if (scope.projectId !== undefined) await lock('project', scope.projectId);
}

function translate(error: unknown) {
  if (!(error instanceof DatabaseError)) return error;
  const mapping = {
    users_email_key: ['DUPLICATE_EMAIL', 'Email is already in use.'],
    projects_user_id_key_key: ['DUPLICATE_PROJECT_KEY', 'Project key is already in use.'],
    one_active_sprint_per_project: ['ACTIVE_SPRINT_EXISTS', 'The project already has an active sprint.'],
    users_pkey: ['DUPLICATE_ID', 'Record ID is already in use.'],
    projects_pkey: ['DUPLICATE_ID', 'Record ID is already in use.'],
    sprints_pkey: ['DUPLICATE_ID', 'Record ID is already in use.'],
    sprints_project_id_id_key: ['DUPLICATE_ID', 'Record ID is already in use.'],
    todos_pkey: ['DUPLICATE_ID', 'Record ID is already in use.'],
  } satisfies Record<string, [StorageErrorCode, string]>;
  if (error.code === '23505' && error.constraint && Object.hasOwn(mapping, error.constraint)) {
    const constraints: Record<string, [StorageErrorCode, string]> = mapping;
    const [code, message] = constraints[error.constraint]!;
    return new StorageError(code, message);
  }
  if (error.code === '23503') return new StorageError('INVALID_RELATION', 'The related record does not exist or is still in use.');
  if (error.code === '23514' && error.constraint === 'todos_todo_order_check') {
    return new StorageError('INVALID_ORDER', 'Invalid todo order.');
  }
  // PostgreSQL ErrorResponse can contain untrusted record values in its detail.
  return new Error('PostgreSQL rejected the write transaction.');
}

function rejectedCommit(error: unknown) {
  // A server ERROR confirms rejection except when it explicitly reports uncertain completion or connection loss.
  return error instanceof DatabaseError && error.severity === 'ERROR' && error.code !== undefined &&
    error.code !== '40003' && !error.code.startsWith('08') && !error.code.startsWith('57P');
}

export async function runPostgresWrite<T>(
  client: PoolClient, schema: string, scope: WriteScope, allowWrite: () => void,
  fenceWrites: () => StorageError, work: () => Promise<T>,
): Promise<T> {
  let began = false;
  let awaitingCommit = false;
  try {
    allowWrite();
    await client.query('BEGIN');
    began = true;
    await client.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED, READ WRITE');
    await lockScope(client, schema, scope);
    allowWrite();
    const result = structuredClone(await work());
    allowWrite();
    awaitingCommit = true;
    const { command } = await client.query('COMMIT');
    if (command === 'COMMIT') return result;
    if (command !== 'ROLLBACK') throw fenceWrites();
    awaitingCommit = false;
    began = false;
    throw new Error('PostgreSQL rolled the write transaction back instead of committing it.');
  } catch (error) {
    if (awaitingCommit && !rejectedCommit(error)) throw fenceWrites();
    if (began) {
      try { await client.query('ROLLBACK'); }
      catch { /* The lease is discarded and the original error is kept. */ }
    }
    throw translate(error);
  }
}
