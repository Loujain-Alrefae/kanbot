import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { link, lstat, open, readFile, readdir, rename, unlink, type FileHandle } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { parseJsonData } from './json-data.js';
import { assertStorageText } from './storage-text.js';
import { readJsonTransaction, writeJsonTransaction } from './json-transaction.js';
import type { JsonData as Data } from './records.js';
import { StorageError, type ReadTx, type Storage, type WriteScope, type WriteTx } from './storage.js';

/** Hooks for exercising failure paths without touching the application store. */
export interface JsonStorageFaults {
  writeTemp?(handle: Pick<FileHandle, 'writeFile'>, content: string): Promise<void>;
  replace?(source: string, destination: string): Promise<void>;
}

/** Evidence for manual reconciliation. A null previous hash means there was no target file. */
export class JsonCommitUnknownError extends StorageError {
  constructor(
    readonly previousSha256: string | null,
    readonly candidateSha256: string,
    readonly temporaryFile: string,
    cause: unknown,
  ) {
    super('COMMIT_UNKNOWN', 'JSON replacement outcome is unknown. Reconcile the file before reopening storage.', { cause });
  }
}

const transactionContext = new AsyncLocalStorage<{ active: boolean }>();
const sha256 = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');

function hasCode(error: unknown, code: string) {
  return error instanceof Error && 'code' in error && error.code === code;
}

function missing(error: unknown) {
  return hasCode(error, 'ENOENT');
}

async function readTarget(file: string): Promise<Buffer | null> {
  try {
    return await readFile(file);
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
}

async function withTransaction<T>(run: () => Promise<T>): Promise<T> {
  const context = { active: true };
  try {
    return await transactionContext.run(context, run);
  } finally {
    context.active = false;
  }
}

function rejectNested() {
  if (transactionContext.getStore()?.active) {
    throw new StorageError('NESTED_TRANSACTION', 'Pass the existing transaction into helpers.');
  }
}

function rejected<T>(error: unknown): Promise<T> {
  const result = Promise.reject<T>(error);
  void result.catch(() => {});
  return result;
}

function temporaryPrefix(file: string) {
  return `.${basename(file)}.`;
}

function temporaryPath(file: string) {
  return join(dirname(file), `${temporaryPrefix(file)}${randomUUID()}.tmp`);
}

async function assertNoRecoveryFiles(file: string, ownTemporary?: string) {
  const entries = await readdir(dirname(file)).catch((error: unknown) => {
    if (missing(error)) return [];
    throw error;
  });
  const prefix = temporaryPrefix(file).toLowerCase();
  const found = entries.some((entry) => {
    const name = entry.toLowerCase();
    return entry !== ownTemporary && name.startsWith(prefix) && name.endsWith('.tmp') && name.length > prefix.length + 4;
  });
  if (found) throw new StorageError('JSON_RECOVERY_REQUIRED', 'The JSON target is missing or uninitialized and temporary recovery evidence exists.');
}

async function targetExists(file: string) {
  return lstat(file).then(() => true, (error: unknown) => {
    if (missing(error)) return false;
    throw error;
  });
}

function targetAlreadyExists(cause?: unknown) {
  return new StorageError('JSON_TARGET_EXISTS', 'Cannot initialize JSON storage over an existing target.', { cause });
}

async function writeAndSync(handle: FileHandle, content: string, faults: JsonStorageFaults) {
  try {
    if (faults.writeTemp) await faults.writeTemp(handle, content);
    else await handle.writeFile(content, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Open existing storage for one adapter instance and one writer process per file. */
export async function openJsonStorage(file: string, faults: JsonStorageFaults = {}): Promise<Storage> {
  const target = resolve(file);
  const previous = await readTarget(target);
  if (previous === null) {
    await assertNoRecoveryFiles(target);
    throw new StorageError('JSON_TARGET_MISSING', 'The JSON storage target does not exist.');
  }
  let data: Data;
  try {
    data = parseJsonData(previous.toString('utf8'));
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : 'Invalid Kanbot JSON storage file.';
    throw new StorageError('JSON_TARGET_INVALID', message, { cause });
  }
  return new JsonStorage(target, data, sha256(previous), faults);
}

/** Explicit first creation in an existing directory. Publish without replacing a target. */
export async function initializeJsonStorage(file: string, faults: JsonStorageFaults = {}): Promise<Storage> {
  const target = resolve(file);
  if (await targetExists(target)) throw targetAlreadyExists();
  await assertNoRecoveryFiles(target);

  const data: Data = { users: [], projects: [], sprints: [], todos: [] };
  const content = JSON.stringify(data, null, 2);
  const hash = sha256(content);
  const temporary = temporaryPath(target);
  const handle = await open(temporary, 'wx', 0o600);
  let preserve = false;
  try {
    await writeAndSync(handle, content, faults);
    await assertNoRecoveryFiles(target, basename(temporary));
    try {
      // Unlike rename, creating a hard link cannot replace a target that appeared.
      await link(temporary, target);
    } catch (cause) {
      if (hasCode(cause, 'EEXIST')) throw targetAlreadyExists(cause);
      if (await targetExists(target).then((exists) => !exists, () => false)) throw cause;
      preserve = true;
      throw new JsonCommitUnknownError(null, hash, temporary, cause);
    }
    return new JsonStorage(target, data, hash, faults);
  } finally {
    // A leftover of our own is safe to retain. Cleanup failure cannot undo publication.
    if (!preserve) await unlink(temporary).catch(() => {});
  }
}

class JsonStorage implements Storage {
  #pending = new Set<Promise<unknown>>();
  #writeTail: Promise<void> = Promise.resolve();
  #closing?: Promise<void>;
  #unknown?: JsonCommitUnknownError;
  #data: Data;
  #committedHash: string | null;

  constructor(private readonly file: string, data: Data, committedHash: string | null, private readonly faults: JsonStorageFaults) {
    this.#data = data;
    this.#committedHash = committedHash;
  }

  read<T>(run: (tx: ReadTx) => Promise<T>): Promise<T> {
    return this.#admit(() => {
      const snapshot = this.#data;
      return Promise.resolve().then(() => withTransaction(() => readJsonTransaction(snapshot, run)));
    });
  }

  write<T>(scope: WriteScope, run: (tx: WriteTx) => Promise<T>): Promise<T> {
    return this.#admit(() => {
      if (this.#unknown) throw this.#unknown;
      const scopeSnapshot = structuredClone(scope);
      assertStorageText(scopeSnapshot);
      const write = this.#writeTail.then(() => withTransaction(async () => {
        if (this.#unknown) throw this.#unknown;
        const work = structuredClone(this.#data);
        const result = structuredClone(await writeJsonTransaction(work, scopeSnapshot, run));
        const content = JSON.stringify(work, null, 2);
        const candidate = parseJsonData(content);
        const hash = sha256(content);
        await this.#persist(content, hash);
        this.#data = candidate;
        this.#committedHash = hash;
        return result;
      }));
      this.#writeTail = write.then(() => {}, () => {});
      return write;
    });
  }

  close(): Promise<void> {
    try {
      rejectNested();
      this.#closing ??= Promise.allSettled(this.#pending).then(() => {});
      return this.#closing;
    } catch (error) {
      return rejected(error);
    }
  }

  #admit<T>(start: () => Promise<T>): Promise<T> {
    try {
      rejectNested();
      if (this.#closing) throw new StorageError('CLOSED', 'Storage is closing or closed.');
      const work = start();
      this.#pending.add(work);
      const forget = () => { this.#pending.delete(work); };
      void work.then(forget, forget);
      return work;
    } catch (error) {
      return rejected(error);
    }
  }

  async #persist(content: string, candidateHash: string) {
    const temporary = temporaryPath(this.file);
    let created = false;
    try {
      const handle = await open(temporary, 'wx', 0o600);
      created = true;
      await writeAndSync(handle, content, this.faults);

      try {
        await (this.faults.replace ?? rename)(temporary, this.file);
      } catch (error) {
        // Only a confirmed old target (including confirmed absence) makes this
        // instance safe to continue. Keep the candidate as evidence otherwise.
        const previousIntact = await readTarget(this.file)
          .then((target) => (target === null ? null : sha256(target)) === this.#committedHash, () => false);
        if (previousIntact) throw error;
        this.#unknown = new JsonCommitUnknownError(this.#committedHash, candidateHash, temporary, error);
        throw this.#unknown;
      }
    } catch (error) {
      if (created && !this.#unknown) {
        try {
          await unlink(temporary);
        } catch (cleanupError) {
          if (!missing(cleanupError)) throw new AggregateError([error, cleanupError], 'JSON write failed and its temporary file could not be removed.');
        }
      }
      throw error;
    }
  }
}
