import { AsyncLocalStorage } from 'node:async_hooks';
import type { Pool, PoolClient } from 'pg';
import { StorageError, type ReadTx, type Storage, type WriteScope, type WriteTx } from '../storage.js';
import { assertStorageText } from '../storage-text.js';
import { inPostgresTransaction, withPostgresClient } from './pool.js';
import { createPostgresReadTx } from './read-operations.js';
import { createPostgresWriteTx } from './write-operations.js';
import { runPostgresWrite } from './write-transaction.js';

export type PostgresReader = Pick<Storage, 'read' | 'close'>;
const context = new AsyncLocalStorage<{ active: boolean }>();

function rejected<T>(error: unknown): Promise<T> {
  const promise = Promise.reject<T>(error);
  void promise.catch(() => {});
  return promise;
}

type Perform = <T>(work: () => Promise<T>) => Promise<T>;

async function runOperations<T>(run: (perform: Perform) => Promise<T>, allowWork?: () => void): Promise<T> {
  let active = true;
  let tail = Promise.resolve();
  let failure: { error: unknown } | undefined;

  function perform<R>(work: () => Promise<R>): Promise<R> {
    if (!active) return rejected(new StorageError('TRANSACTION_ENDED', 'The transaction has ended.'));
    const operation = tail.then(async () => {
      if (failure) throw failure.error;
      allowWork?.();
      return work();
    });
    tail = operation.then(() => {}, (error: unknown) => { failure ??= { error }; });
    return operation;
  }

  try {
    const value = await run(perform);
    active = false;
    await tail;
    if (failure) throw failure.error;
    return value;
  } finally {
    active = false;
    // A caller can throw or return while admitted reads are still queued.
    await tail;
  }
}

/** Takes ownership of the supplied pool. Construction does not connect or migrate. */
export function createPostgresStorage(pool: Pool, schema: string, { ownerMembership = false, userProfile = false, taskAssignment = false } = {}): Storage {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(schema)) throw new Error('Invalid PostgreSQL read schema name.');
  const pending = new Set<Promise<unknown>>();
  let closing: Promise<void> | undefined;
  let commitUnknown: StorageError | undefined;

  function allowWrite() {
    if (commitUnknown) throw commitUnknown;
  }
  function fenceWrites() {
    commitUnknown ??= new StorageError('COMMIT_UNKNOWN', 'PostgreSQL commit could not be confirmed. Reconcile the write before reopening this storage.');
    return commitUnknown;
  }
  function admit<T>(run: (client: PoolClient) => Promise<T>): Promise<T> {
    if (context.getStore()?.active) return rejected(new StorageError('NESTED_TRANSACTION', 'Pass the existing transaction into helpers.'));
    if (closing) return rejected(new StorageError('CLOSED', 'Storage is closing or closed.'));
    const state = { active: true };
    const work = context.run(state, () => withPostgresClient(pool, run))
      .finally(() => { state.active = false; });
    pending.add(work);
    const forget = () => { pending.delete(work); };
    void work.then(forget, forget);
    return work;
  }
  return {
    read<T>(run: (tx: ReadTx) => Promise<T>) {
      return admit((client) => inPostgresTransaction(client, async () => {
        await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
        await client.query('SELECT pg_catalog.pg_current_snapshot()');
        return runOperations((perform) => run(createPostgresReadTx(client, schema, perform, ownerMembership, userProfile, taskAssignment)));
      }));
    },
    write<T>(scope: WriteScope, run: (tx: WriteTx) => Promise<T>) {
      try {
        const scopeSnapshot = structuredClone(scope);
        assertStorageText(scopeSnapshot);
        if (commitUnknown && !closing && !context.getStore()?.active) return rejected(commitUnknown);
        return admit((client) => runPostgresWrite(client, schema, scopeSnapshot, allowWrite, fenceWrites, () =>
          runOperations((perform) => run({
            ...createPostgresReadTx(client, schema, perform, ownerMembership, userProfile, taskAssignment),
            ...createPostgresWriteTx(client, schema, scopeSnapshot, perform, allowWrite, ownerMembership, userProfile, taskAssignment),
          }), allowWrite)));
      } catch (error) {
        return rejected(error);
      }
    },
    close(): Promise<void> {
      if (context.getStore()?.active) return rejected(new StorageError('NESTED_TRANSACTION', 'Pass the existing transaction into helpers.'));
      closing ??= Promise.allSettled(pending).then(() => pool.end());
      return closing;
    },
  };
}

export function createPostgresReader(pool: Pool, schema: string): PostgresReader {
  const { read, close } = createPostgresStorage(pool, schema);
  return { read, close };
}
