import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { ProjectRecord, SprintRecord, TodoRecord, UserRecord } from '../db/records.js';
import type { Storage, WriteScope } from '../db/storage.js';

export const now = '2026-03-01T10:00:00.000Z';
export const later = '2026-03-02T10:00:00.000Z';
/** Use valid UUIDs so the same fixtures can exercise a PostgreSQL schema. */
export function fixtureId(name: string) {
  const digest = createHash('sha256').update(name).digest('hex');
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
}

export const owner: UserRecord = { id: fixtureId('alice'), name: 'Alice', email: 'alice@example.test', passwordHash: 'synthetic', createdAt: now };
export const project: ProjectRecord = {
  id: fixtureId('project'), userId: owner.id, name: 'Project', key: 'PRJ', description: '',
  nextTodoNumber: 23, nextSprintNumber: 12, createdAt: now, updatedAt: now,
};
export const registration = { kind: 'registration', email: owner.email } satisfies WriteScope;
export const ownerScope = { kind: 'owner', ownerId: owner.id } satisfies WriteScope;
export const projectScope = { kind: 'project', ownerId: owner.id, projectId: project.id } satisfies WriteScope;
export const ownerProjectScope = { ...projectScope, kind: 'owner' } satisfies WriteScope;

export function sprint(name: string, changes: Partial<SprintRecord> = {}): SprintRecord {
  return {
    id: fixtureId(`sprint:${name}`), projectId: project.id, name, goal: '', status: 'planned', startDate: null, endDate: null,
    startedAt: null, completedAt: null, completedStats: null, summary: null, createdAt: now, updatedAt: now,
    ...changes,
  };
}

export function todo(title: string, changes: Partial<TodoRecord> = {}): TodoRecord {
  return {
    id: fixtureId(`todo:${title}`), projectId: project.id, sprintId: null, key: `PRJ-${title}`, title, description: '', type: 'task',
    status: 'todo', priority: 'medium', storyPoints: null, labels: ['fixture'], dueDate: null, order: 0,
    createdAt: now, updatedAt: now, completedAt: null, ...changes,
  };
}

export async function insertProjectFixture(store: Storage) {
  await store.write(registration, (tx) => tx.insertUser(owner));
  await store.write(ownerScope, (tx) => tx.insertProject(project));
}

export function gate() {
  let release!: () => void;
  const ready = new Promise<void>((resolve) => { release = resolve; });
  return { ready, release };
}

export async function withDeadline<T>(promise: Promise<T>): Promise<T> {
  const { setTimeout } = await import('node:timers');
  let timer: NodeJS.Timeout | undefined;
  try {
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Operation did not settle within the test deadline.')), 3_000);
    });
    return await Promise.race([promise, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** Creation and cleanup are confined to an owned direct child of the OS temp directory. */
export async function testFile(t: TestContext) {
  const parent = await realpath(tmpdir());
  const server = await realpath(fileURLToPath(new URL('../../', import.meta.url)));
  const appData = await realpath(join(server, 'data')).catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return join(server, 'data');
    throw error;
  });
  const fromAppData = relative(appData, parent);
  assert.ok(fromAppData === '..' || fromAppData.startsWith(`..${sep}`) || isAbsolute(fromAppData),
    'The temp directory must be outside application data.');
  const directory = await mkdtemp(join(parent, 'kanbot-b1-'));
  const stores = new Set<Storage>();
  t.after(async () => {
    await Promise.all([...stores].map((store) => store.close()));
    const target = await realpath(directory);
    assert.equal(dirname(target), parent);
    assert.ok(basename(target).startsWith('kanbot-b1-'));
    await rm(target, { recursive: true, force: true });
  });
  return { file: join(directory, 'db.json'), directory, stores };
}
