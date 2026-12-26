import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, readFile, readdir, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { initializeJsonStorage, JsonCommitUnknownError, openJsonStorage } from '../db/json-storage.js';
import { addTodo, assertRecoveryState, crashPhases, imageBytes, newTodo, readRecoveryState } from './json-recovery-fixtures.js';
import { startChild, waitForChildStartup } from './child-process-fixtures.js';
import { gate, owner, project, projectScope, registration, testFile, withDeadline } from './storage-fixtures.js';

const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

function runWorker(t: TestContext, action: string, directory: string) {
  const startup = performance.now();
  const child = fork(fileURLToPath(new URL('./json-recovery-worker.ts', import.meta.url)), [action, directory], {
    execArgv: ['--import', import.meta.resolve('tsx')],
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    windowsHide: true,
  });
  const exited = once(child, 'close');
  void exited.catch(() => {});
  async function receive(phase: string) {
    const message = await withDeadline(Promise.race([
      once(child, 'message').then(([value]): unknown => value),
      exited.then(([code, signal]) => { throw new Error(`Worker exited before ${phase} (${code ?? signal}).`); }),
    ]));
    assert.ok(message && typeof message === 'object' && 'phase' in message && 'memory' in message);
    assert.equal(message.phase, phase);
    return message;
  }
  return {
    child, exited, receive,
    async start(phase: string) {
      await waitForChildStartup(child, exited);
      const operation = performance.now();
      const [message] = await Promise.all([receive(phase), startChild(child)]);
      t.diagnostic(JSON.stringify({ action, pid: child.pid, phase,
        startupMs: Math.round(operation - startup), operationMs: Math.round(performance.now() - operation) }));
      return message;
    },
    async stop() {
      if (child.exitCode === null && child.signalCode === null && child.pid !== undefined) child.kill('SIGKILL');
      await withDeadline(exited);
    },
  };
}

async function assertImage(file: string, expected: Buffer) {
  const observed = await readFile(file);
  assert.equal(hash(observed), hash(expected));
  assert.ok(observed.equals(expected), 'The complete file differs from the exact expected image.');
}

async function temporaryImages(directory: string) {
  const files = (await readdir(directory)).filter((name) => name !== 'db.json').sort();
  for (const file of files) assert.match(file, /^\.db\.json\..+\.tmp$/);
  return Promise.all(files.map(async (name) => ({ name, bytes: await readFile(join(directory, name)) })));
}

for (const phase of crashPhases) {
  test(`process crash at ${phase}`, async (t) => {
    const { directory, file } = await testFile(t);
    const previous = imageBytes([]);
    const next = imageBytes(['interrupted']);
    const committed = phase === 'after-rename' || phase === 'after-result';
    const titles = committed ? ['interrupted'] : [];
    const expected = committed ? next : previous;
    const expectedTemporary = phase === 'before-write' ? Buffer.alloc(0)
      : phase === 'partial-write' ? next.subarray(0, 17) : phase === 'before-rename' ? next : undefined;
    await writeFile(file, previous, { flag: 'wx' });

    const crashing = runWorker(t, phase, directory);
    try {
      const message = await crashing.start(phase);
      assert.ok('acknowledged' in message);
      assert.equal(message.acknowledged, phase === 'after-result');
      assertRecoveryState(message.memory, phase === 'after-result' ? titles : []);
      if (phase === 'after-result') assert.deepEqual('result' in message && message.result, newTodo('interrupted', project.nextTodoNumber));
      else assert.equal('result' in message, false);
      await assertImage(file, expected);
      assert.equal(crashing.child.kill('SIGKILL'), true);
      assert.deepEqual(await withDeadline(crashing.exited), [null, 'SIGKILL']);
    } finally {
      await crashing.stop();
    }

    await assertImage(file, expected);
    const remnants = await temporaryImages(directory);
    assert.equal(remnants.length, expectedTemporary === undefined ? 0 : 1);
    if (expectedTemporary !== undefined) assert.deepEqual(remnants[0]?.bytes, expectedTemporary);

    const reopened = runWorker(t, 'recover', directory);
    try {
      assert.notEqual(reopened.child.pid, crashing.child.pid);
      const opened = await reopened.start('opened');
      assertRecoveryState(opened.memory, titles);
      await assertImage(file, expected);
      assert.deepEqual(await temporaryImages(directory), remnants);
      const written = reopened.receive('written');
      reopened.child.send('write-fresh');
      const result = await written;
      assertRecoveryState(result.memory, [...titles, 'fresh']);
      assert.deepEqual('result' in result && result.result, newTodo('fresh', project.nextTodoNumber + titles.length));
      assert.deepEqual(await withDeadline(reopened.exited), [0, null]);
      await assertImage(file, imageBytes([...titles, 'fresh']));
      assert.deepEqual(await temporaryImages(directory), remnants);
    } finally {
      await reopened.stop();
    }
    t.diagnostic(`disk=${committed ? 'new' : 'previous'}, temporary=${expectedTemporary?.length ?? 'none'}, acknowledged=${phase === 'after-result'}`);
  });
}

const orphans = [
  { name: 'partial temporary file', names: ['partial'], contents: [imageBytes(['interrupted']).subarray(0, 17)] },
  { name: 'invalid JSON temporary file', names: ['invalid'], contents: [Buffer.from('not JSON')] },
  { name: 'complete uncommitted candidate', names: ['complete'], contents: [imageBytes(['interrupted'])] },
  { name: 'newer temporary file', names: ['newer'], contents: [imageBytes(['interrupted'])] },
  { name: 'multiple temporary files', names: ['partial', 'invalid', 'complete'], contents: [Buffer.from('{'), Buffer.from('not JSON'), imageBytes(['interrupted'])] },
];

for (const fixture of orphans) {
  test(`reopen ignores ${fixture.name}`, async (t) => {
    const { directory, file, stores } = await testFile(t);
    const previous = imageBytes([]);
    await writeFile(file, previous, { flag: 'wx' });
    await utimes(file, new Date('2026-03-01'), new Date('2026-03-01'));
    for (const [index, name] of fixture.names.entries()) {
      const bytes = fixture.contents[index];
      assert.ok(bytes);
      const temporary = join(directory, `.db.json.${name}.tmp`);
      await writeFile(temporary, bytes, { flag: 'wx' });
      await utimes(temporary, new Date('2026-03-02'), new Date('2026-03-02'));
    }
    const evidence = await temporaryImages(directory);
    const reopened = await openJsonStorage(file);
    stores.add(reopened);
    assertRecoveryState(await readRecoveryState(reopened), []);
    await assertImage(file, previous);
    assert.deepEqual(await temporaryImages(directory), evidence);
  });
}

test('preserves evidence from an unknown commit through manual verification and reopen', async (t) => {
  const { directory, file, stores } = await testFile(t);
  await writeFile(file, imageBytes([]), { flag: 'wx' });
  const store = await openJsonStorage(file, { async replace(source, target) {
    // Simulate an ambiguous I/O result with both the target and candidate available.
    await copyFile(source, target);
    throw new Error('injected unknown replacement result');
  } });
  stores.add(store);
  let unknown: JsonCommitUnknownError | undefined;
  await assert.rejects(addTodo(store, 'interrupted'), (error: unknown) => {
    assert.ok(error instanceof JsonCommitUnknownError);
    unknown = error;
    return true;
  });
  await assert.rejects(store.write(projectScope, async () => assert.fail('Unexpected retry')), { code: 'COMMIT_UNKNOWN' });
  await store.close();
  assert.ok(unknown);
  assert.equal(hash(await readFile(file)), unknown.candidateSha256);
  assert.equal(hash(await readFile(unknown.temporaryFile)), unknown.candidateSha256);
  const evidence = await temporaryImages(directory);
  assert.equal(evidence.length, 1);
  const reopened = await openJsonStorage(file);
  stores.add(reopened);
  assertRecoveryState(await readRecoveryState(reopened), ['interrupted']);
  await assertImage(file, imageBytes(['interrupted']));
  assert.deepEqual(await temporaryImages(directory), evidence);
});

test('refuses a corrupt target even if a complete candidate remains', async (t) => {
  const { directory, file } = await testFile(t);
  const corrupt = Buffer.from('{"users":');
  await writeFile(file, corrupt, { flag: 'wx' });
  await writeFile(join(directory, '.db.json.valid.tmp'), imageBytes(['interrupted']), { flag: 'wx' });
  const evidence = await temporaryImages(directory);
  await assert.rejects(openJsonStorage(file), {
    code: 'JSON_TARGET_INVALID', message: /Invalid Kanbot JSON storage syntax/,
  });
  await assertImage(file, corrupt);
  assert.deepEqual(await temporaryImages(directory), evidence);
});

test('missing target with a candidate must refuse to open an empty database', async (t) => {
  const { directory, file } = await testFile(t);
  await writeFile(join(directory, '.db.json.valid.tmp'), imageBytes(['interrupted']), { flag: 'wx' });
  const evidence = await temporaryImages(directory);
  await assert.rejects(openJsonStorage(file), { code: 'JSON_RECOVERY_REQUIRED' });
  await assert.rejects(readFile(file), { code: 'ENOENT' });
  assert.deepEqual(await temporaryImages(directory), evidence);
});

for (const fixture of orphans.filter(({ name }) => name !== 'complete uncommitted candidate' && name !== 'newer temporary file')) {
  test(`missing target rejects ${fixture.name} and preserves evidence`, async (t) => {
    const { directory, file } = await testFile(t);
    for (const [index, name] of fixture.names.entries()) {
      const bytes = fixture.contents[index];
      assert.ok(bytes);
      await writeFile(join(directory, `.db.json.${name}.tmp`), bytes, { flag: 'wx' });
    }
    const evidence = await temporaryImages(directory);
    await assert.rejects(openJsonStorage(file), { code: 'JSON_RECOVERY_REQUIRED' });
    await assert.rejects(initializeJsonStorage(file), { code: 'JSON_RECOVERY_REQUIRED' });
    await assert.rejects(readFile(file), { code: 'ENOENT' });
    assert.deepEqual(await temporaryImages(directory), evidence);
  });
}

test('plain open of a missing target rejects before a write callback can run', async (t) => {
  const { file, directory, stores } = await testFile(t);
  let writeRan = false;
  const attempt = openJsonStorage(file).then((store) => {
    stores.add(store);
    return store.write(registration, async (tx) => {
      writeRan = true;
      await tx.insertUser(owner);
    });
  });
  await assert.rejects(attempt, { code: 'JSON_TARGET_MISSING' });
  assert.equal(writeRan, false);
  assert.deepEqual(await readdir(directory), []);
  await assert.rejects(readFile(file), { code: 'ENOENT' });
});

test('explicit initialization publishes an empty database that can reopen and write', async (t) => {
  const { file, directory, stores } = await testFile(t);
  const unrelated = join(directory, '.other.json.unrelated.tmp');
  const unrelatedBytes = Buffer.from('Unrelated file');
  await writeFile(unrelated, unrelatedBytes, { flag: 'wx' });
  const initial = await initializeJsonStorage(file);
  stores.add(initial);
  const empty = { users: [], projects: [], sprints: [], todos: [] };
  await assertImage(file, Buffer.from(JSON.stringify(empty, null, 2)));
  await initial.close();
  const reopened = await openJsonStorage(file);
  stores.add(reopened);
  assert.equal(await reopened.read((tx) => tx.findUserById(owner.id)), undefined);
  await reopened.write(registration, (tx) => tx.insertUser(owner));
  assert.deepEqual(await reopened.read((tx) => tx.findUserById(owner.id)), owner);
  await assertImage(unrelated, unrelatedBytes);
  assert.deepEqual((await readdir(directory)).sort(), ['.other.json.unrelated.tmp', 'db.json']);
});

for (const [label, bytes, invalidMessage] of [
  ['valid target', imageBytes([]), undefined],
  ['corrupt JSON', Buffer.from('{"users":'), /syntax/],
  ['invalid record structure', Buffer.from('{"users":"invalid"}'), /structure/],
] as const) {
  test(`initialization refuses an existing ${label}`, async (t) => {
    const { file, directory } = await testFile(t);
    await writeFile(file, bytes, { flag: 'wx' });
    if (invalidMessage) {
      await assert.rejects(openJsonStorage(file), { code: 'JSON_TARGET_INVALID', message: invalidMessage });
      await assertImage(file, bytes);
    }
    await assert.rejects(initializeJsonStorage(file), { code: 'JSON_TARGET_EXISTS' });
    await assertImage(file, bytes);
    assert.deepEqual(await readdir(directory), ['db.json']);
  });
}

for (const arrival of ['target', 'temporary evidence'] as const) {
  test(`initialization preserves ${arrival} appearing after its initial checks`, async (t) => {
    const { file, directory, stores } = await testFile(t);
    const staged = gate();
    const proceed = gate();
    const attempt = initializeJsonStorage(file, { async writeTemp(handle, content) {
      await handle.writeFile(content, 'utf8');
      staged.release();
      await proceed.ready;
    } }).then((store) => { stores.add(store); return store; });
    void attempt.catch(() => {});
    const arrived = arrival === 'target' ? file : join(directory, '.db.json.arrived.tmp');
    const bytes = imageBytes(['interrupted']);
    try {
      await withDeadline(staged.ready);
      await writeFile(arrived, bytes, { flag: 'wx' });
      if (arrival === 'target') await assertImage(file, bytes);
      else await assert.rejects(readFile(file), { code: 'ENOENT' });
    } finally {
      proceed.release();
      await assert.rejects(attempt, { code: arrival === 'target' ? 'JSON_TARGET_EXISTS' : 'JSON_RECOVERY_REQUIRED' });
    }
    await assertImage(arrived, bytes);
    if (arrival !== 'target') await assert.rejects(readFile(file), { code: 'ENOENT' });
    assert.deepEqual(await readdir(directory), [arrival === 'target' ? 'db.json' : '.db.json.arrived.tmp']);
  });
}
