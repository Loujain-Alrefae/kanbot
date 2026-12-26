import assert from 'node:assert/strict';
import { once } from 'node:events';
import { realpath, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { openJsonStorage, type JsonStorageFaults } from '../db/json-storage.js';
import { addTodo, crashPhases, readRecoveryState, type CrashPhase } from './json-recovery-fixtures.js';
import { waitForTestParent } from './child-process-fixtures.js';
import { gate } from './storage-fixtures.js';

function send(message: Record<string, unknown>) {
  return new Promise<void>((resolve, reject) => {
    assert.ok(process.send && process.connected, 'The test worker requires its parent IPC channel.');
    process.send(message, (error) => { if (error) reject(error); else resolve(); });
  });
}

async function crash(file: string, phase: CrashPhase) {
  const reached = gate();
  const blocked = gate();
  const pause = async () => { reached.release(); await blocked.ready; };
  const faults: JsonStorageFaults = {};
  if (phase === 'before-write' || phase === 'partial-write') {
    faults.writeTemp = async (handle, content) => {
      if (phase === 'partial-write') await handle.writeFile(content.slice(0, 17), 'utf8');
      await pause();
    };
  } else if (phase === 'before-rename' || phase === 'after-rename') {
    faults.replace = async (source, target) => {
      if (phase === 'after-rename') await rename(source, target);
      await pause();
    };
  }

  const store = await openJsonStorage(file, faults);
  const writing = addTodo(store, 'interrupted');
  const waitingForParent = once(process, 'disconnect');
  if (phase === 'after-result') {
    const result = await writing;
    await send({ phase, acknowledged: true, result, memory: await readRecoveryState(store) });
  } else {
    await Promise.race([reached.ready, writing.then(() => assert.fail('Write resolved before its failpoint.'))]);
    // This read starts outside the writer's AsyncLocalStorage context.
    await send({ phase, acknowledged: false, memory: await readRecoveryState(store) });
  }
  await waitingForParent;
  throw new Error('Parent disconnected without terminating its crash-test worker.');
}

async function recover(file: string) {
  const store = await openJsonStorage(file);
  try {
    const request = once(process, 'message');
    await send({ phase: 'opened', memory: await readRecoveryState(store) });
    const [command] = await request;
    assert.equal(command, 'write-fresh');
    const result = await addTodo(store, 'fresh');
    await send({ phase: 'written', result, memory: await readRecoveryState(store) });
  } finally {
    await store.close();
    process.disconnect?.();
  }
}

const [action, directory] = process.argv.slice(2);
assert.ok(process.connected && directory, 'Launch only from the isolated recovery test.');
const root = await realpath(directory);
assert.equal(dirname(root), await realpath(tmpdir()));
assert.ok(basename(root).startsWith('kanbot-b1-'));
const file = join(root, 'db.json');
assert.equal(await realpath(file), file, 'The target must be an existing direct child of the test directory.');
await waitForTestParent();
if (action === 'recover') await recover(file);
else {
  const phase = crashPhases.find((value) => value === action);
  assert.ok(phase, 'Unknown crash phase.');
  await crash(file, phase);
}
