import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { open, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { test, type TestContext } from 'node:test';
import { JsonCommitUnknownError, openJsonStorage, type JsonStorageFaults } from '../db/json-storage.js';
import type { Data } from '../db/records.js';
import { gate, owner, project, projectScope, registration, testFile, todo, withDeadline } from './storage-fixtures.js';

const empty: Data = { users: [], projects: [], sprints: [], todos: [] };

async function setup(t: TestContext, faults?: JsonStorageFaults, initial: Data = empty) {
  const fixture = await testFile(t);
  await writeFile(fixture.file, JSON.stringify(initial), { flag: 'wx' });
  const store = await openJsonStorage(fixture.file, faults);
  fixture.stores.add(store);
  return { ...fixture, store };
}

test('01, 16, 17 and 18 replace an existing file with the real rename, clean up, and reopen', async (t) => {
  const { file, directory, store, stores } = await setup(t);
  const before = await readFile(file, 'utf8');
  await store.write(registration, (tx) => tx.insertUser(owner));
  await store.close();
  const after = await readFile(file, 'utf8');
  assert.notEqual(after, before);
  assert.deepEqual(JSON.parse(after), { ...empty, users: [owner] });
  assert.deepEqual(await readdir(directory), ['db.json']);
  const reopened = await openJsonStorage(file);
  stores.add(reopened);
  assert.deepEqual(await reopened.read((tx) => tx.findUserById(owner.id)), owner);
  t.diagnostic(`real replacement and reopen on ${process.platform}, ${process.version}`);
});

test('09 reads still see the committed snapshot while the real replacement is pending', async (t) => {
  const pending = gate();
  const proceed = gate();
  const { file, store } = await setup(t, {
    async replace(source, target) {
      pending.release();
      await proceed.ready;
      await rename(source, target);
    },
  });
  const writing = store.write(registration, (tx) => tx.insertUser(owner));
  try {
    await withDeadline(pending.ready);
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), empty);
    assert.equal(await store.read((tx) => tx.findUserById(owner.id)), undefined);
  } finally {
    proceed.release();
    await writing;
  }
  assert.deepEqual(await store.read((tx) => tx.findUserById(owner.id)), owner);
});

const failures: { title: string; hooks: JsonStorageFaults; error: RegExp | { code: string } }[] = [
  { title: '11 partial temporary write', hooks: { async writeTemp(handle, content) {
    await handle.writeFile(content.slice(0, 20));
    throw new Error('injected temporary write failure');
  } }, error: /injected temporary write/ },
  { title: '12 real OS rename rejection', hooks: { replace: (source: string, target: string) => rename(`${source}.missing`, target) }, error: { code: 'ENOENT' } },
];

for (const { title, hooks, error } of failures) {
  test(`${title} also proves 13 rollback, 14 queue recovery, and 18 cleanup`, async (t) => {
    let fail = true;
    const { file, store, directory } = await setup(t, {
      writeTemp: (handle, content) => fail && hooks.writeTemp ? hooks.writeTemp(handle, content) : handle.writeFile(content, 'utf8'),
      replace: (source, target) => fail && hooks.replace ? hooks.replace(source, target) : rename(source, target),
    });
    const before = await readFile(file, 'utf8');
    let checked = false;
    const failed = store.write(registration, (tx) => tx.insertUser(owner));
    const recovered = store.write(registration, async (tx) => {
      assert.equal(await readFile(file, 'utf8'), before);
      assert.equal(await tx.findUserById(owner.id), undefined);
      assert.deepEqual(await readdir(directory), ['db.json']);
      checked = true;
      fail = false;
      await tx.insertUser(owner);
    });
    await assert.rejects(failed, error);
    await recovered;
    assert.equal(checked, true);
    assert.deepEqual(await store.read((tx) => tx.findUserById(owner.id)), owner);
    assert.deepEqual(await readdir(directory), ['db.json']);
  });
}

test('10 JSON.stringify fails on a cyclic work copy, preserving the previous version', async (t) => {
  const { store, file, directory } = await setup(t, undefined, { ...empty, users: [owner], projects: [project] });
  const before = await readFile(file, 'utf8');
  const cyclic = todo('cyclic');
  assert.equal(Reflect.set(cyclic, 'testCycle', cyclic), true);
  await assert.rejects(store.write(projectScope, (tx) => tx.insertTodo(cyclic)), /circular structure/i);
  assert.equal(await readFile(file, 'utf8'), before);
  assert.deepEqual(await readdir(directory), ['db.json']);
  assert.deepEqual(await store.read((tx) => tx.listProjectTodos(project.id)), []);
  await store.write(projectScope, (tx) => tx.insertTodo(todo('recovered')));
  assert.equal((await store.read((tx) => tx.listProjectTodos(project.id))).length, 1);
});

test('12 and 13 a Windows sharing violation leaves the original intact', { skip: process.platform !== 'win32' }, async (t) => {
  const { spawn } = await import('node:child_process');
  const { once } = await import('node:events');
  const { file, store, directory } = await setup(t);
  const previous = await readFile(file, 'utf8');
  const locker = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', [
    "$ErrorActionPreference = 'Stop'",
    '$handle = [IO.File]::Open($env:KANBOT_B1_LOCK_TARGET, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)',
    "try { [Console]::WriteLine('locked'); [void][Console]::ReadLine() } finally { $handle.Dispose() }",
  ].join('; ')], {
    env: { ...process.env, KANBOT_B1_LOCK_TARGET: file },
    windowsHide: true,
  });
  const exited = once(locker, 'close');
  try {
    const [ready] = await withDeadline(Promise.race([once(locker.stdout, 'data'), exited]));
    assert.equal(String(ready).trim(), 'locked');
    await assert.rejects(store.write(registration, (tx) => tx.insertUser(owner)), (error: unknown) => {
      assert.ok(error instanceof Error && 'code' in error);
      assert.ok(error.code === 'EPERM' || error.code === 'EACCES' || error.code === 'EBUSY');
      t.diagnostic(`Windows rejected rename over the locked destination with ${String(error.code)}`);
      return true;
    });
    assert.equal(await readFile(file, 'utf8'), previous);
    assert.equal(await store.read((tx) => tx.findUserById(owner.id)), undefined);
    assert.deepEqual(await readdir(directory), ['db.json']);
  } finally {
    locker.stdin.end();
    try { await withDeadline(exited); } finally { if (locker.exitCode === null) locker.kill(); }
  }
  await store.write(registration, (tx) => tx.insertUser(owner));
});

test('15 an ambiguous replacement rejects queued and new writes without retry', async (t) => {
  let replacements = 0;
  let callbacks = 0;
  const { store, file, stores } = await setup(t, {
    async replace(source, target) {
      replacements++;
      await rename(source, target);
      throw new Error('injected lost rename result');
    },
  });
  const update = () => store.write(registration, (tx) => {
    callbacks++;
    return tx.insertUser(owner);
  });
  const original = update();
  const queued = update();
  await Promise.all([
    assert.rejects(original, (error: unknown) => {
      assert.ok(error instanceof JsonCommitUnknownError);
      assert.match(error.previousSha256 ?? '', /^[0-9a-f]{64}$/);
      assert.match(error.candidateSha256, /^[0-9a-f]{64}$/);
      return true;
    }),
    assert.rejects(queued, { code: 'COMMIT_UNKNOWN' }),
  ]);
  await assert.rejects(update(), { code: 'COMMIT_UNKNOWN' });
  assert.deepEqual({ replacements, callbacks }, { replacements: 1, callbacks: 1 });
  assert.equal(await store.read((tx) => tx.findUserById(owner.id)), undefined);
  await store.close();
  const reopened = await openJsonStorage(file);
  stores.add(reopened);
  assert.deepEqual(await reopened.read((tx) => tx.findUserById(owner.id)), owner);
});

test('15 and 18 preserve the candidate when the failed replacement cannot be reconciled', async (t) => {
  const { store, file, directory } = await setup(t, {
    async replace(_source, target) {
      await writeFile(target, 'unexpected external bytes');
      throw new Error('injected ambiguous replace');
    },
  });
  await assert.rejects(store.write(registration, (tx) => tx.insertUser(owner)), { code: 'COMMIT_UNKNOWN' });
  await assert.rejects(store.write(registration, (tx) => tx.insertUser(owner)), { code: 'COMMIT_UNKNOWN' });
  assert.equal(await readFile(file, 'utf8'), 'unexpected external bytes');
  const candidates = (await readdir(directory)).filter((name) => name.endsWith('.tmp'));
  assert.equal(candidates.length, 1);
  const [candidate] = candidates;
  assert.ok(candidate);
  assert.deepEqual(JSON.parse(await readFile(join(directory, candidate), 'utf8')), { ...empty, users: [owner] });
  await assert.rejects(openJsonStorage(file), {
    code: 'JSON_TARGET_INVALID', message: /Invalid Kanbot JSON storage syntax/,
  });
});

test('16 concurrent real file readers observe complete images and sharing failures preserve the old file', async (t) => {
  const initial: Data = { ...empty, users: [owner], projects: [project] };
  const { store, file } = await setup(t, undefined, initial);
  let confirmed = await readFile(file, 'utf8');
  let description = project.description;
  const fingerprint = (image: string) => createHash('sha256').update(image).digest('hex');
  const hashes = new Set([fingerprint(confirmed)]);
  const seen = new Set<string>();
  let refused = 0;
  let committed = 0;
  let done = false;
  const reading = gate();
  const reader = (async () => {
    try {
      do {
        const image = await readFile(file, 'utf8');
        assert.equal(JSON.parse(image).projects.length, 1);
        seen.add(fingerprint(image));
        reading.release();
        await new Promise<void>((resolve) => setTimeout(resolve, 1));
      } while (!done);
    } finally {
      reading.release();
    }
  })();
  // Keep the rejection observable in the finally block without leaving an unhandled promise.
  void reader.catch(() => {});
  try {
    await withDeadline(reading.ready);
    for (let index = 0; index < 12; index++) {
      const next = String(index).repeat(1000);
      try {
        await store.write(projectScope, (tx) => tx.updateProject(project.id, { description: next }));
      } catch (error) {
        if (process.platform !== 'win32' || !(error instanceof Error) || !('code' in error) ||
            !['EPERM', 'EACCES', 'EBUSY'].some((code) => code === error.code)) throw error;
        assert.equal(await readFile(file, 'utf8'), confirmed);
        assert.equal((await store.read((tx) => tx.findOwnedProject(owner.id, project.id)))?.description, description);
        refused++;
        continue;
      }
      description = next;
      confirmed = await readFile(file, 'utf8');
      assert.equal(JSON.parse(confirmed).projects[0].description, description);
      hashes.add(fingerprint(confirmed));
      committed++;
    }
  } finally {
    done = true;
    await reader;
  }
  assert.ok(seen.size > 0);
  for (const hash of seen) assert.ok(hashes.has(hash), 'unexpected or partial disk image');
  assert.equal(committed + refused, 12);
  t.diagnostic(`${seen.size} complete images, ${committed} replacements, ${refused} safely rejected on ${process.platform}`);
});

test('Windows directory fsync capability probe', { skip: process.platform !== 'win32' }, async (t) => {
  const { directory } = await testFile(t);
  try {
    const handle = await open(directory, 'r');
    try {
      await handle.sync();
      t.diagnostic('directory handle sync returned success; crash durability was not tested');
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error)) throw error;
    t.diagnostic(`directory open/sync unavailable through Node on this host: ${String(error.code)}`);
  }
});

test('25 measures cloning and synced file replacement with synthetic data', async (t) => {
  for (const size of [100, 1_000, 10_000]) {
    const initial: Data = { ...empty, users: [owner], projects: [project],
      todos: Array.from({ length: size }, (_, i) => todo(String(i), { order: i, description: 'Synthetic payload'.repeat(6) })) };
    const cloneTimes: number[] = [];
    const writeTimes: number[] = [];
    const { store, file } = await setup(t, undefined, initial);
    for (let sample = 0; sample < 3; sample++) {
      const cloneStart = performance.now();
      const cloned = structuredClone(initial);
      cloneTimes.push(performance.now() - cloneStart);
      assert.equal(cloned.todos.length, size);
      const writeStart = performance.now();
      await store.write(projectScope, (tx) => tx.updateProject(project.id, { description: `sample ${sample}` }));
      writeTimes.push(performance.now() - writeStart);
    }
    const median = (values: number[]) => values.sort((a, b) => a - b)[1]?.toFixed(2);
    t.diagnostic(`${size} todos, ${(await readFile(file)).length} bytes: clone median ${median(cloneTimes)} ms; committed write median ${median(writeTimes)} ms (n=3)`);
  }
});
