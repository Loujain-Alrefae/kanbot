import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout } from 'node:timers/promises';

// Windows import initialization can take nearly six seconds in the M5 fixture.
const startupTimeoutMs = process.platform === 'win32' ? 12_000 : 3_000;

export async function waitForChildStartup(child: ChildProcess, closed: Promise<unknown>) {
  const wait = new AbortController();
  try {
    const [message] = await Promise.race([
      once(child, 'message', { signal: wait.signal }),
      closed.then((status) => {
        throw new Error('Test child exited before startup: ' + JSON.stringify(status));
      }),
      setTimeout(startupTimeoutMs, undefined, { signal: wait.signal }).then(() => {
        throw new Error('Test child did not finish startup within ' + startupTimeoutMs + ' ms.');
      }),
    ]);
    assert.deepEqual(message, { ready: true });
  } finally {
    wait.abort();
  }
}

export function startChild(child: ChildProcess) {
  return new Promise<void>((resolve, reject) => {
    child.send('start', (error) => { if (error) reject(error); else resolve(); });
  });
}

export async function waitForTestParent() {
  assert.ok(process.send && process.connected, 'The test child requires parent IPC.');
  const wait = new AbortController();
  try {
    const command = Promise.race([
      once(process, 'message', { signal: wait.signal }),
      once(process, 'disconnect', { signal: wait.signal }).then(() => {
        throw new Error('Test parent disconnected before starting the child.');
      }),
    ]);
    process.send({ ready: true });
    const [message] = await command;
    assert.equal(message, 'start');
  } finally {
    wait.abort();
  }
}
