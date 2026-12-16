import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { ReadTx, Storage, WriteTx } from '../db/storage.js';
import { fixtureId, gate, insertProjectFixture, later, now, owner, ownerProjectScope, ownerScope, project, projectScope, registration, sprint, todo, withDeadline } from './storage-fixtures.js';

/** The factory supplies a fresh isolated database for each test. No JSON imports here. */
export function registerStorageConformance(makeStorage: (t: TestContext) => Promise<Storage>) {
  test('02 rolls back multiple partial changes after a callback fails', async (t) => {
    const store = await makeStorage(t);
    await insertProjectFixture(store);
    const partial = todo('partial');
    await assert.rejects(store.write(projectScope, async (tx) => {
      await tx.insertTodo(partial);
      await tx.updateProject(project.id, { nextTodoNumber: 999 });
      throw new Error('test rollback');
    }), /test rollback/);
    await store.read(async (tx) => {
      assert.equal(await tx.findTodoInProject(project.id, partial.id), undefined);
      assert.equal((await tx.findOwnedProject(owner.id, project.id))?.nextTodoNumber, project.nextTodoNumber);
    });
  });

  test('03 reads keep their original snapshot while another transaction commits', async (t) => {
    const store = await makeStorage(t);
    await insertProjectFixture(store);
    const started = gate();
    const proceed = gate();
    const reader = store.read(async (tx) => {
      const before = await tx.listProjectTodos(project.id);
      started.release();
      await proceed.ready;
      assert.deepEqual(await tx.listProjectTodos(project.id), before);
    });
    try {
      await withDeadline(started.ready);
      await withDeadline(store.write(projectScope, (tx) => tx.insertTodo(todo('new'))));
      assert.equal((await store.read((tx) => tx.listProjectTodos(project.id))).length, 1);
    } finally {
      proceed.release();
      await reader;
    }
  });

  test('04 concurrent writers do not lose increments or inserted rows', async (t) => {
    const store = await makeStorage(t);
    await insertProjectFixture(store);
    const entered = gate();
    const proceed = gate();
    const add = (id: string, pause: boolean) => store.write(projectScope, async (tx) => {
      const row = await tx.findOwnedProject(owner.id, project.id);
      assert.ok(row);
      if (pause) {
        entered.release();
        await proceed.ready;
      }
      await tx.insertTodo(todo(id, { key: `${row.key}-${row.nextTodoNumber}` }));
      await tx.updateProject(project.id, { nextTodoNumber: row.nextTodoNumber + 1 });
    });
    const first = add('first', true);
    let second: Promise<void> | undefined;
    try {
      await withDeadline(entered.ready);
      second = add('second', false);
    } finally {
      proceed.release();
      await Promise.all(second ? [first, second] : [first]);
    }
    await store.read(async (tx) => {
      assert.equal((await tx.findOwnedProject(owner.id, project.id))?.nextTodoNumber, 25);
      assert.deepEqual((await tx.listProjectTodos(project.id)).map((row) => row.key), ['PRJ-23', 'PRJ-24']);
    });
  });

  test('05 reads see earlier writes within the same transaction', async (t) => {
    const store = await makeStorage(t);
    await insertProjectFixture(store);
    const first = todo('one');
    await store.write(projectScope, async (tx) => {
      await tx.insertTodo(first);
      assert.equal((await tx.listOrderedTodos(project.id, null)).length, 1);
      await tx.updateTodo(first.id, { labels: ['new'] });
      assert.deepEqual((await tx.findTodoInProject(project.id, first.id))?.labels, ['new']);
      await tx.deleteTodo(first.id);
      assert.deepEqual(await tx.listProjectTodos(project.id), []);
    });
  });

  test('06 inputs, nested read results, and write responses cannot mutate stored data', async (t) => {
    const store = await makeStorage(t);
    await insertProjectFixture(store);
    const input = todo('one');
    const patch = ['patch'];
    const response = await store.write(projectScope, async (tx) => {
      await tx.insertTodo(input);
      input.labels.push('changed after insert');
      assert.deepEqual((await tx.findTodoInProject(project.id, input.id))?.labels, ['fixture']);
      await tx.updateTodo(input.id, { labels: patch });
      patch.push('changed after patch');
      const row = await tx.findTodoInProject(project.id, input.id);
      assert.ok(row);
      // Avoid bypassing the API's readonly types to perform the runtime check.
      Reflect.set(row.labels, 0, 'changed during write read');
      return patch;
    });
    response.push('changed response');
    assert.equal(patch.length, 2);
    await store.read(async (tx) => {
      const row = await tx.findTodoInProject(project.id, input.id);
      assert.ok(row);
      Reflect.set(row.labels, 0, 'changed public read');
      assert.deepEqual((await tx.findTodoInProject(project.id, input.id))?.labels, ['patch']);
    });
  });

  test('07 expired read and write handles reject new operations', async (t) => {
    const store = await makeStorage(t);
    let read: ReadTx | undefined;
    let write: WriteTx | undefined;
    await store.read(async (tx) => { read = tx; });
    await store.write(registration, async (tx) => { write = tx; });
    assert.ok(read && write);
    await assert.rejects(read.findUserById(owner.id), { code: 'TRANSACTION_ENDED' });
    await assert.rejects(write.insertUser(owner), { code: 'TRANSACTION_ENDED' });
    assert.equal(await store.read((tx) => tx.findUserById(owner.id)), undefined);
  });

  test('08 nested reads, writes and close reject without deadlock', async (t) => {
    const store = await makeStorage(t);
    await withDeadline(store.write(registration, async (tx) => {
      await assert.rejects(store.read(async () => null), { code: 'NESTED_TRANSACTION' });
      await assert.rejects(store.write(registration, async () => null), { code: 'NESTED_TRANSACTION' });
      await assert.rejects(store.close(), { code: 'NESTED_TRANSACTION' });
      await tx.insertUser(owner);
    }));
    await withDeadline(store.read(async () => {
      await assert.rejects(store.write(registration, async () => null), { code: 'NESTED_TRANSACTION' });
    }));
  });

  test('19 and 20 close drains accepted readers and writers and rejects new work', async (t) => {
    const store = await makeStorage(t);
    const reader = gate();
    const writer = gate();
    const entered = gate();
    const reading = store.read(async () => { await reader.ready; return 'read'; });
    const writing = store.write(registration, async (tx) => {
      entered.release();
      await writer.ready;
      await tx.insertUser(owner);
    });
    let queued: Promise<string | undefined> | undefined;
    let closing: Promise<void> | undefined;
    let closed = false;
    try {
      await withDeadline(entered.ready);
      queued = store.write(registration, async (tx) => (await tx.findUserById(owner.id))?.id);
      closing = store.close();
      void closing.then(() => { closed = true; });
      await assert.rejects(store.read(async () => null), { code: 'CLOSED' });
      await assert.rejects(store.write(registration, async () => null), { code: 'CLOSED' });
      assert.equal(closed, false);
      reader.release();
      assert.equal(await reading, 'read');
      assert.equal(closed, false);
    } finally {
      reader.release();
      writer.release();
      await withDeadline(closing ?? store.close());
    }
    await writing;
    assert.equal(await queued, owner.id);
    await store.close();
    assert.equal(closed, true);
  });

  test('21 an unawaited failed operation aborts the transaction and is observed', async (t) => {
    const store = await makeStorage(t);
    await insertProjectFixture(store);
    await assert.rejects(store.write(projectScope, async (tx) => {
      await tx.insertTodo(todo('partial'));
      void tx.insertTodo(todo('invalid', { sprintId: fixtureId('missing') }));
    }), { code: 'INVALID_RELATION' });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(await store.read((tx) => tx.listProjectTodos(project.id)), []);
  });

  test('22 identifiers, counters, nulls and nested summary and completed stats round-trip', async (t) => {
    const store = await makeStorage(t);
    await insertProjectFixture(store);
    const completed = sprint('completed', {
      status: 'completed', completedAt: later,
      completedStats: { totalTodos: 1, doneTodos: 1, totalPoints: 3, donePoints: 3, byStatus: { todo: 0, in_progress: 0, in_review: 0, done: 1 }, carriedOver: 0 },
      summary: { content: 'Summary', generatedAt: later, source: 'mock' },
    });
    const entry = todo('entry', { sprintId: completed.id, storyPoints: null, dueDate: null });
    await store.write(projectScope, async (tx) => {
      await tx.insertSprint(completed);
      await tx.insertTodo(entry);
    });
    const stored = await store.read(async (tx) => ({
      sprint: await tx.findSprintInProject(project.id, completed.id),
      todo: await tx.findTodoInProject(project.id, entry.id),
      project: await tx.findOwnedProject(owner.id, project.id),
    }));
    assert.deepEqual(stored, { sprint: completed, todo: entry, project });
  });

  test('23 keeps backlog, sprint column, and stable insertion tie ordering', async (t) => {
    const store = await makeStorage(t);
    await insertProjectFixture(store);
    const active = sprint('active', { status: 'active' });
    const z = todo('z');
    const a = todo('a', { status: 'done' });
    const last = todo('last', { order: 4 });
    await store.write(projectScope, async (tx) => {
      for (const row of [sprint('z-planned'), sprint('a-planned'), sprint('completed', { status: 'completed', completedAt: now }), active]) {
        await tx.insertSprint(row);
      }
      for (const row of [z, a, todo('later', { createdAt: later }), last,
        todo('open', { sprintId: active.id }), todo('done', { sprintId: active.id, status: 'done' })]) {
        await tx.insertTodo(row);
      }
      assert.deepEqual((await tx.listOrderedTodos(project.id, null, { status: 'todo' })).map((r) => r.title), ['z', 'a', 'later', 'last']);
      assert.deepEqual((await tx.listOrderedTodos(project.id, active.id, { status: 'done' })).map((r) => r.title), ['done']);
      await tx.setTodoOrders([{ id: z.id, order: 6 }, { id: a.id, order: 1 }]);
    });
    await store.read(async (tx) => {
      assert.deepEqual((await tx.listProjectSprints(project.id)).map((row) => row.name), ['active', 'z-planned', 'a-planned', 'completed']);
      assert.deepEqual((await tx.listOrderedTodos(project.id, null, { exceptId: last.id })).map((row) => row.title), ['later', 'a', 'z']);
      assert.deepEqual((await tx.listProjectTodos(project.id, null)).map((row) => row.title), ['z', 'a', 'later', 'last']);
    });
  });

  test('24 route matrix operations cover scope, constraints, carry-over, and deletion', async (t) => {
    const store = await makeStorage(t);
    await insertProjectFixture(store);
    const second = { ...project, id: fixtureId('second-project'), key: 'TWO', updatedAt: later };
    const foreign = fixtureId('another-user');
    const planned = sprint('planned');
    const task = todo('move', { sprintId: planned.id });
    await store.write(ownerScope, (tx) => tx.insertProject(second));
    await assert.rejects(store.write(ownerScope, (tx) => tx.insertProject({ ...project, id: fixtureId('duplicate-project') })), { code: 'DUPLICATE_PROJECT_KEY' });
    await assert.rejects(store.write(registration, (tx) => tx.insertUser({ ...owner, id: fixtureId('duplicate-user') })), { code: 'DUPLICATE_EMAIL' });
    await store.write(projectScope, async (tx) => {
      await tx.insertSprint(planned);
      await tx.updateSprint(planned.id, { status: 'active' });
      await tx.insertTodo(task);
      assert.equal((await tx.findOwnedSprint(owner.id, planned.id))?.project.id, project.id);
      assert.equal(await tx.findOwnedSprint(foreign, planned.id), undefined);
      assert.equal((await tx.findOwnedTodo(owner.id, task.id))?.todo.id, task.id);
      assert.equal(await tx.findOwnedTodo(foreign, task.id), undefined);
      assert.equal((await tx.findActiveSprint(project.id))?.id, planned.id);
    });
    await assert.rejects(store.write(projectScope, (tx) => tx.insertSprint(sprint('second-active', { status: 'active' }))), { code: 'ACTIVE_SPRINT_EXISTS' });
    await assert.rejects(store.write({ ...projectScope, projectId: second.id }, (tx) =>
      tx.insertTodo(todo('cross-project', { projectId: second.id, sprintId: planned.id }))), { code: 'INVALID_RELATION' });
    await assert.rejects(store.write(projectScope, (tx) => tx.updateProject(project.id, { key: 'MOVE' })), { code: 'WRITE_SCOPE' });
    await assert.rejects(store.write(projectScope, (tx) => tx.deleteSprint(planned.id)), { code: 'INVALID_RELATION' });
    await store.write(projectScope, async (tx) => {
      await tx.updateSprint(planned.id, { status: 'planned' });
      await tx.updateTodo(task.id, { sprintId: null });
      assert.equal(await tx.deleteSprint(planned.id), true);
      await tx.insertSprint(sprint('for-cascade'));
    });
    await store.write(ownerProjectScope, (tx) => tx.updateProject(project.id, { key: 'MOVE' }));
    await store.read(async (tx) => {
      assert.equal((await tx.findUserByEmail(owner.email))?.id, owner.id);
      assert.deepEqual((await tx.listOwnedProjects(owner.id)).map((row) => row.id), [second.id, project.id]);
      assert.equal((await tx.findProjectByKey(owner.id, 'MOVE'))?.id, project.id);
      assert.equal(await tx.findProjectByKey(owner.id, project.key), undefined);
      assert.equal(await tx.findOwnedProject(foreign, project.id), undefined);
      assert.equal(await tx.findOwnedSprint(owner.id, 'not-a-uuid'), undefined);
      assert.equal((await tx.findTodoInProject(project.id, task.id))?.key, task.key);
    });
    await store.write(ownerProjectScope, (tx) => tx.deleteProject(project.id));
    await store.read(async (tx) => {
      assert.deepEqual(await tx.listProjectTodos(project.id), []);
      assert.deepEqual(await tx.listProjectSprints(project.id), []);
      assert.equal((await tx.findOwnedProject(owner.id, second.id))?.id, second.id);
    });
  });
}
