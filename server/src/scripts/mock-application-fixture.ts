import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runApplication } from '../http-lifecycle.js';
import { readStorageMode } from '../db/postgres/config.js';
import { withPostgresApplicationSchema } from './postgres-application-fixture.js';
import { gate } from './storage-fixtures.js';

/** Standalone smoke and contract suites share the real composition and an isolated target. */
export async function startMockApplication() {
  if (process.env.NODE_ENV === 'production') throw new Error('Refusing to run application tests with NODE_ENV=production.');
  const storage = readStorageMode(process.env.STORAGE);
  const parent = await realpath(tmpdir());
  const configuredData = fileURLToPath(new URL('../../data', import.meta.url));
  const appData = await realpath(configuredData).catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return configuredData;
    throw error;
  });
  const fromData = relative(appData, parent);
  assert.ok(fromData === '..' || fromData.startsWith(`..${sep}`) || isAbsolute(fromData));
  const directory = await mkdtemp(join(parent, 'kanbot-full-test-'));
  async function removeFixture() {
    const actual = await realpath(directory);
    assert.equal(dirname(actual), parent);
    assert.ok(basename(actual).startsWith('kanbot-full-test-'));
    await rm(actual, { recursive: true, force: true });
  }

  try {
    const file = join(directory, 'db.json');
    process.env.DATA_FILE = file;
    process.env.NODE_ENV = 'test';
    process.env.DOTENV_CONFIG_PATH = join(directory, 'unused.env');
    process.env.DOTENV_CONFIG_OVERRIDE = 'false';
    process.env.AI_API_KEY = '';
    if (storage === 'json') {
      await writeFile(file, JSON.stringify({ users: [], projects: [], sprints: [], todos: [] }), { flag: 'wx' });
    }
    const { env } = await import('../config/env.js');
    assert.equal(env.DATA_FILE, file);
    assert.equal(env.aiEnabled, false);
    const { prepareApplication } = await import('../composition.js');
    const host = '127.0.0.1';
    const listen = { host, port: 0 };
    if (storage === 'json') {
      const runtime = runApplication(() => prepareApplication({ listen, storage, dataFile: file }));
      const address = (await runtime.ready)?.address();
      assert.ok(address && typeof address !== 'string');
      return { base: `http://${host}:${address.port}/api`, async stop() {
        try { await runtime.shutdown(); } finally { await removeFixture(); }
      } };
    }

    const finished = gate();
    return await new Promise<{ base: string; stop(): Promise<void> }>((ready, reject) => {
      const execution = withPostgresApplicationSchema(async (postgresTest) => {
        const runtime = runApplication(() => prepareApplication({ listen, storage, postgresTest }));
        try {
          const address = (await runtime.ready)?.address();
          assert.ok(address && typeof address !== 'string');
          ready({ base: `http://${host}:${address.port}/api`, async stop() {
            finished.release();
            try { await execution; } finally { await removeFixture(); }
          } });
          await finished.ready;
        } finally { await runtime.shutdown(); }
      });
      void execution.catch(reject);
    });
  } catch (error) {
    await removeFixture();
    throw error;
  }
}
