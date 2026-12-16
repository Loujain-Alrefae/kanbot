import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { test } from 'node:test';
import { openJsonStorage, initializeJsonStorage } from '../db/json-storage.js';
import { invalidStorageText } from '../lib/storage-text.js';
import { insertProjectFixture, owner, project, projectScope, testFile } from './storage-fixtures.js';

export const validText = 'نص 😀\n\t  "backslash \\ percent % underscore _ literal \\u0000"';

test('storage text preserves valid Unicode and checks nested strings and keys', () => {
  assert.equal(invalidStorageText({ nested: [validText] }), undefined);
  assert.equal(invalidStorageText({ summary: { content: 'bad\u0000value' } })?.path, 'summary.content');
  assert.equal(invalidStorageText({ summary: { ['bad\u0000key']: true } })?.path, 'summary');
  assert.equal(invalidStorageText({ value: 'unpaired\ud800' })?.path, 'value');
  assert.equal(invalidStorageText({ value: '\udc00unpaired' })?.path, 'value');
});

test('legacy JSON opens without rewriting its text', async (t) => {
  const fixture = await testFile(t);
  const legacy = { ...project, description: 'legacy\u0000description' };
  await writeFile(fixture.file, JSON.stringify({ users: [owner], projects: [legacy] }), { flag: 'wx' });
  const store = await openJsonStorage(fixture.file);
  fixture.stores.add(store);
  assert.deepEqual(await store.read((tx) => tx.listOwnedProjects(owner.id)), [legacy]);
  await store.write(projectScope, (tx) => tx.updateProject(project.id, { name: 'New name' }));
  assert.equal((await store.read((tx) => tx.findOwnedProject(owner.id, project.id)))?.description, legacy.description);
});

test('catching invalid text in JSON cannot commit earlier operations', async (t) => {
  const fixture = await testFile(t);
  const store = await initializeJsonStorage(fixture.file);
  fixture.stores.add(store);
  await insertProjectFixture(store);
  await assert.rejects(store.write(projectScope, async (tx) => {
    await tx.updateProject(project.id, { nextTodoNumber: 21 });
    await assert.rejects(tx.updateProject(project.id, { description: 'bad\u0000input' }), { code: 'INVALID_TEXT' });
  }), { code: 'INVALID_TEXT' });
  assert.deepEqual(await store.read((tx) => tx.findOwnedProject(owner.id, project.id)), project);
  await store.write(projectScope, (tx) => tx.updateProject(project.id, { description: validText }));
  assert.equal((await store.read((tx) => tx.findOwnedProject(owner.id, project.id)))?.description, validText);
});
