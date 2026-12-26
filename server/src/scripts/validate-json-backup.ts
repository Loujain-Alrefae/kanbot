import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, readFile, realpath } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { parseJsonData } from '../db/json-data.js';
import { openJsonStorage } from '../db/json-storage.js';
import type { Data, SprintRecord, TodoRecord } from '../db/records.js';
import type { ReadTx } from '../db/storage.js';
import { testFile } from './storage-fixtures.js';

const fingerprint = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

function equal(actual: unknown, expected: unknown, scope: string) {
  // Only print the failing check name. Deep assertion diffs would expose records.
  assert.ok(isDeepStrictEqual(actual, expected), `Restoration mismatch: ${scope}.`);
}

function indexed<T extends { id: string }>(rows: readonly T[], collection: string) {
  const map = new Map(rows.map((row) => [row.id, row]));
  assert.ok(map.size === rows.length && rows.every((row) => row.id.length > 0), `Duplicate or empty identifier in ${collection}.`);
  return map;
}

function validateRelations(data: Data) {
  const users = indexed(data.users, 'users');
  const projects = indexed(data.projects, 'projects');
  const sprints = indexed(data.sprints, 'sprints');
  indexed(data.todos, 'todos');
  assert.ok(new Set(data.users.map((user) => user.email)).size === users.size, 'Duplicate user emails.');
  assert.ok(new Set(data.projects.map((project) => JSON.stringify([project.userId, project.key]))).size === projects.size,
    'Duplicate project keys for one owner.');
  assert.ok(data.projects.every((project) => users.has(project.userId)), 'Project owner is missing.');
  assert.ok(data.sprints.every((sprint) => projects.has(sprint.projectId)), 'Sprint project is missing.');
  assert.ok(data.todos.every((todo) => projects.has(todo.projectId) &&
    (todo.sprintId === null || sprints.get(todo.sprintId)?.projectId === todo.projectId)), 'Todo project or sprint relation is invalid.');

  for (const [index, project] of data.projects.entries()) {
    const todos = data.todos.filter((todo) => todo.projectId === project.id);
    const sprints = data.sprints.filter((sprint) => sprint.projectId === project.id);
    const taskNumbers = todos.map((todo) => Number(/-(\d+)$/.exec(todo.key)?.[1]));
    assert.ok(new Set(todos.map((todo) => todo.key)).size === todos.length, `Duplicate todo keys in project position ${index}.`);
    assert.ok(taskNumbers.every((number) => Number.isSafeInteger(number) && number > 0 && number < project.nextTodoNumber) &&
      Number.isSafeInteger(project.nextTodoNumber) && project.nextTodoNumber > todos.length, `Todo counter is inconsistent in project position ${index}.`);
    assert.ok(Number.isSafeInteger(project.nextSprintNumber) && project.nextSprintNumber > sprints.length,
      `Sprint counter is inconsistent in project position ${index}.`);
    assert.ok(sprints.filter((sprint) => sprint.status === 'active').length <= 1, `Multiple active sprints in project position ${index}.`);
  }
}

const rank = { active: 0, planned: 1, completed: 2 };
const sprintOrder = (a: SprintRecord, b: SprintRecord) => rank[a.status] - rank[b.status] || (a.status === 'completed'
  ? (b.completedAt ?? '').localeCompare(a.completedAt ?? '') : a.createdAt.localeCompare(b.createdAt));
const todoOrder = (a: TodoRecord, b: TodoRecord) => a.order - b.order || a.createdAt.localeCompare(b.createdAt);

async function validateReads(tx: ReadTx, data: Data) {
  for (const user of data.users) {
    equal(await tx.findUserById(user.id), user, 'user by ID');
    equal(await tx.findUserByEmail(user.email), user, 'user by email');
    equal(await tx.listOwnedProjects(user.id), data.projects.filter((p) => p.userId === user.id)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)), 'owned projects and order');
  }
  for (const project of data.projects) {
    const todos = data.todos.filter((todo) => todo.projectId === project.id);
    const sprints = data.sprints.filter((sprint) => sprint.projectId === project.id);
    equal(await tx.findOwnedProject(project.userId, project.id), project, 'project and counters');
    equal(await tx.listProjectTodos(project.id), todos, 'todos and insertion order');
    equal(await tx.listOrderedTodos(project.id, null), todos.filter((todo) => todo.sprintId === null).sort(todoOrder), 'backlog order');
    equal(await tx.listProjectSprints(project.id), sprints.toSorted(sprintOrder), 'sprints, snapshots and summaries');
    equal(await tx.findActiveSprint(project.id), sprints.find((sprint) => sprint.status === 'active'), 'active sprint');
    for (const sprint of sprints) {
      equal(await tx.findOwnedSprint(project.userId, sprint.id), { sprint, project }, 'sprint owner and complete record');
      equal(await tx.listOrderedTodos(project.id, sprint.id), todos.filter((todo) => todo.sprintId === sprint.id).sort(todoOrder), 'sprint todo order');
    }
    for (const todo of todos) equal(await tx.findOwnedTodo(project.userId, todo.id), { todo, project }, 'todo owner and complete record');
  }
}

test('isolated read-only restoration of the verified Kanbot backup', async (t) => {
  const [backupArg, expectedHash] = process.argv.slice(2);
  assert.ok(backupArg && expectedHash && /^[0-9a-f]{64}$/i.test(expectedHash), 'Provide a backup path and verified SHA-256.');
  const server = await realpath(fileURLToPath(new URL('../../', import.meta.url)));
  const backupDirectory = join(dirname(dirname(server)), 'kanbot-backups');
  assert.equal(await realpath(backupDirectory), backupDirectory, 'Backup directory must be the external sibling.');
  const backup = await realpath(resolve(backupArg));
  assert.equal(dirname(backup), backupDirectory, 'Only the external backup directory is accepted.');
  assert.match(basename(backup), /^db\.json\..+\.bak$/);
  const fixture = await testFile(t);
  const source = await readFile(backup);
  const sha256 = fingerprint(source);
  assert.equal(sha256, expectedHash.toLowerCase(), 'Backup hash differs from the verified copy.');

  try {
    await copyFile(backup, fixture.file, constants.COPYFILE_EXCL);
    const restored = await readFile(fixture.file);
    equal(fingerprint(restored), sha256, 'restored bytes');
    const text = restored.toString('utf8');
    const data = parseJsonData(text);
    const original: unknown = JSON.parse(text);
    equal(data, original, 'record shapes and preservation of all source values');
    validateRelations(data);
    const store = await openJsonStorage(fixture.file);
    fixture.stores.add(store);
    await store.read((tx) => validateReads(tx, data));
    await store.close();
    equal(fingerprint(await readFile(fixture.file)), sha256, 'restored file remains pristine');
    t.diagnostic(JSON.stringify({ sha256, bytes: source.length, users: data.users.length,
      projects: data.projects.length, sprints: data.sprints.length, todos: data.todos.length,
      summaries: data.sprints.filter((s) => s.summary !== null).length,
      completedSnapshots: data.sprints.filter((s) => s.completedStats !== null).length,
      backlogTodos: data.todos.filter((todo) => todo.sprintId === null).length }));
  } finally {
    equal(fingerprint(await readFile(backup)), sha256, 'backup hash after restore');
  }
});
