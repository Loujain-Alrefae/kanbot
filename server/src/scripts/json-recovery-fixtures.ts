import assert from 'node:assert/strict';
import { parseJsonData } from '../db/json-data.js';
import type { Data } from '../db/records.js';
import type { Storage, WriteTx } from '../db/storage.js';
import { owner, project, projectScope, sprint, todo } from './storage-fixtures.js';

export const crashPhases = ['before-write', 'partial-write', 'before-rename', 'after-rename', 'after-result'] as const;
export type CrashPhase = typeof crashPhases[number];

const iteration = sprint('Recovery test');
const originalTodo = todo('original', { key: 'PRJ-22', sprintId: iteration.id });
const previous = parseJsonData(JSON.stringify({ users: [owner], projects: [project], sprints: [iteration], todos: [originalTodo] }));

export function newTodo(title: string, number: number) {
  return todo(title, { key: `${project.key}-${number}`, sprintId: iteration.id, order: number - 22 });
}

export function image(titles: readonly string[]): Data {
  let data = structuredClone(previous);
  for (const title of titles) {
    data = parseJsonData(JSON.stringify(data));
    const current = data.projects[0];
    assert.ok(current);
    data.todos.push(newTodo(title, current.nextTodoNumber));
    current.nextTodoNumber++;
  }
  return data;
}

export function imageBytes(titles: readonly string[]) {
  return Buffer.from(JSON.stringify(image(titles), null, 2));
}

export function addTodo(storage: Storage, title: string) {
  return storage.write(projectScope, async (tx: WriteTx) => {
    const current = await tx.findOwnedProject(owner.id, project.id);
    assert.ok(current);
    const record = newTodo(title, current.nextTodoNumber);
    await tx.insertTodo(record);
    assert.equal(await tx.updateProject(project.id, { nextTodoNumber: current.nextTodoNumber + 1 }), true);
    return record;
  });
}

export function readRecoveryState(storage: Storage) {
  return storage.read(async (tx) => ({
    owner: await tx.findUserById(owner.id),
    project: await tx.findOwnedProject(owner.id, project.id),
    sprint: await tx.findOwnedSprint(owner.id, iteration.id),
    todos: await tx.listProjectTodos(project.id),
    ordered: await tx.listOrderedTodos(project.id, iteration.id),
  }));
}

export function assertRecoveryState(actual: unknown, titles: readonly string[]) {
  const expected = image(titles);
  assert.deepEqual(actual, {
    owner: expected.users[0], project: expected.projects[0],
    sprint: { sprint: expected.sprints[0], project: expected.projects[0] },
    todos: expected.todos, ordered: expected.todos,
  });
}
