import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { rename, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { env } from '../config/env.js';
import type { Data } from './records.js';

// The record types now live in ./records.ts. They are re-exported here so
// existing imports from '../db/store.js' keep working unchanged.
export type { Data, ProjectRecord, SprintRecord, TodoRecord, UserRecord } from './records.js';

const empty = (): Data => ({ users: [], projects: [], sprints: [], todos: [] });

/**
 * A tiny JSON-file database. All reads/writes happen in memory; every
 * `write()` schedules an atomic flush to disk (write temp file → rename).
 * Good enough for a single-process dev server.
 */
class JsonStore {
  private readonly file = resolve(env.DATA_FILE);
  private flushing: Promise<void> = Promise.resolve();
  private dirty = false;
  data: Data;

  constructor() {
    mkdirSync(dirname(this.file), { recursive: true });
    this.data = existsSync(this.file) ? { ...empty(), ...JSON.parse(readFileSync(this.file, 'utf8')) } : empty();
  }

  /** Mutate data, then persist. Returns whatever the mutator returns. */
  write<T>(mutate: (data: Data) => T): T {
    const result = mutate(this.data);
    this.scheduleFlush();
    return result;
  }

  /** Replace everything (used by the seed script). */
  reset(data: Data = empty()) {
    this.data = data;
    this.scheduleFlush();
  }

  /** Resolves once everything written so far is on disk. */
  async flush(): Promise<void> {
    await this.flushing;
  }

  private scheduleFlush() {
    if (this.dirty) return;
    this.dirty = true;
    this.flushing = this.flushing.then(async () => {
      this.dirty = false;
      const tmp = `${this.file}.tmp`;
      await writeFile(tmp, JSON.stringify(this.data, null, 2));
      await rename(tmp, this.file);
    });
  }
}

export const db = new JsonStore();
