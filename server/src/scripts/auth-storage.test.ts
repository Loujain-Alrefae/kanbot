import assert from 'node:assert/strict';
import { once } from 'node:events';
import { copyFile, readFile, readdir, rename, stat } from 'node:fs/promises';
import { request, type Server, type ServerResponse } from 'node:http';
import { basename, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import express, { type RequestHandler } from 'express';
import { z } from 'zod';
import { parseJsonData } from '../db/json-data.js';
import { initializeJsonStorage, type JsonStorageFaults } from '../db/json-storage.js';
import type { Storage } from '../db/storage.js';
import { runApplication } from '../http-lifecycle.js';
import { trackHandler } from '../request-work.js';
import { fixtureId, gate, testFile, withDeadline } from './storage-fixtures.js';

const loopback = '127.0.0.1';
const password = 'synthetic-password';
const email = 'reader@example.test';
const registration = { name: 'Test Reader', email, password };
const invalidCredentials = { error: { code: 'UNAUTHORIZED', message: 'Incorrect email or password.' } };
const invalidSession = { error: { code: 'UNAUTHORIZED', message: 'Your session has expired. Please sign in again.' } };
const internalError = { error: { code: 'INTERNAL_ERROR', message: 'Something went wrong on our side.' } };
const userFields = ['createdAt', 'email', 'id', 'name'];
const sessionShape = z.strictObject({
  token: z.string().min(1),
  user: z.strictObject({ id: z.string(), name: z.string(), email: z.string(), createdAt: z.string() }),
});

function origin(server: Server) {
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return `http://${loopback}:${address.port}`;
}

function post(base: string, url: string, body: object) {
  return fetch(base + url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
}

function get(base: string, url: string, token: string) {
  return fetch(base + url, { headers: { Authorization: `Bearer ${token}` } });
}

function pauseFirstReads(storage: Storage, pause: () => Promise<void>, count: number): Storage {
  return {
    async read(run) {
      const paused = count > 0;
      if (paused) count--;
      const result = await storage.read(run);
      if (paused) await pause();
      return result;
    },
    write: (scope, run) => storage.write(scope, run),
    close: () => storage.close(),
  };
}

function beginRequest(base: string, path: string, method: 'GET' | 'POST', token?: string) {
  const body = method === 'POST' ? JSON.stringify(registration) : undefined;
  const client = request(base + path, { method, headers: body === undefined
    ? { Authorization: `Bearer ${token}` }
    : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } });
  client.on('response', (res) => res.resume());
  client.on('error', () => {}); // The test intentionally drops the transport.
  const closed = new Promise<void>((resolve) => client.once('close', resolve));
  client.end(body);
  return { client, closed };
}

interface FixtureOptions {
  faults?: JsonStorageFaults;
  wrapStorage?(storage: Storage): Storage;
  protectedHandler?: RequestHandler;
  terminalResponse?: Promise<void>;
  observeClose?(): void;
}

async function setup(t: TestContext, options: FixtureOptions = {}) {
  const fixture = await testFile(t);
  // Only test-created targets are passed to either factory.
  const storage = await initializeJsonStorage(fixture.file, options.faults);
  fixture.stores.add(storage);
  const injected = options.wrapStorage?.(storage) ?? storage;
  const { createAuthRouter } = await import('../routes/auth.routes.js');
  const { createRequireAuth } = await import('../middleware/auth.js');
  const { errorHandler } = await import('../middleware/errorHandler.js');
  const app = express();
  app.use(express.json());
  app.use('/api/auth', createAuthRouter(injected));
  if (options.protectedHandler) {
    app.get('/protected', (_req, res, next) => {
      if (options.terminalResponse) void options.terminalResponse.then(() => res.end());
      next();
    }, createRequireAuth(injected), options.protectedHandler);
  }
  app.use(errorHandler);

  const runtime = runApplication(async () => ({
    listen: { host: loopback, port: 0 },
    createApp: () => app,
    close: async () => { options.observeClose?.(); await injected.close(); },
  }));
  const server = await withDeadline(runtime.ready);
  assert.ok(server);
  return { ...fixture, storage, runtime, server, base: origin(server), disk: async () => parseJsonData(await readFile(fixture.file, 'utf8')) };
}

test('CP1 auth using a single JSON adapter and isolated HTTP fixtures', async (t) => {
  const guard = await testFile(t);
  const legacyDirectory = join(guard.directory, 'legacy-must-remain-absent');
  process.env.DOTENV_CONFIG_PATH = join(guard.directory, 'unused.env');
  process.env.DOTENV_CONFIG_OVERRIDE = 'false';
  process.env.NODE_ENV = 'test';
  process.env.JWT_SECRET = 'cp1-synthetic-test-signing-key-only';
  process.env.DATA_FILE = join(legacyDirectory, 'db.json');
  process.env.AI_API_KEY = '';
  const { signToken } = await import('../lib/jwt.js');
  const { hashPassword } = await import('../lib/password.js');

  async function seed(storage: Storage) {
    const user = { id: fixtureId('reader'), ...registration, createdAt: '2026-03-01T10:00:00.000Z' };
    const { password: secret, ...identity } = user;
    const passwordHash = await hashPassword(secret);
    await storage.write({ kind: 'registration', email }, (tx) => tx.insertUser({ ...identity, passwordHash }));
    return signToken(identity.id);
  }

  await t.test('register, duplicate, login errors, JWT, and public identity preserve the HTTP contract', async (child) => {
    const f = await setup(child);
    try {
      const created = await post(f.base, '/api/auth/register', { ...registration, email: 'READER@EXAMPLE.TEST' });
      assert.equal(created.status, 201);
      const session = sessionShape.parse(await created.json());
      assert.deepEqual(Object.keys(session).sort(), ['token', 'user']);
      assert.deepEqual(Object.keys(session.user).sort(), userFields);
      assert.equal(session.user.email, email);
      const disk = await f.disk();
      assert.equal(disk.users.length, 1);
      assert.equal(disk.users[0]?.id, session.user.id);
      assert.ok(disk.users[0]?.passwordHash && disk.users[0].passwordHash !== password);

      const duplicate = await post(f.base, '/api/auth/register', registration);
      assert.equal(duplicate.status, 409);
      const message = 'An account with this email already exists.';
      assert.deepEqual(await duplicate.json(), { error: {
        code: 'CONFLICT', message, details: [{ path: 'email', message }],
      } });
      const invalid = await post(f.base, '/api/auth/register', { ...registration, password: 'short' });
      assert.equal(invalid.status, 400);
      const validation = z.object({ error: z.object({ details: z.array(z.object({ path: z.string() })) }) });
      assert.ok(validation.parse(await invalid.json()).error.details.some((item) => item.path === 'password'));
      const login = await post(f.base, '/api/auth/login', { email: 'READER@EXAMPLE.TEST', password });
      assert.equal(login.status, 200);
      assert.deepEqual(sessionShape.parse(await login.json()).user, session.user);
      for (const body of [{ email, password: 'incorrect' }, { email: 'missing@example.test', password }]) {
        const rejected = await post(f.base, '/api/auth/login', body);
        assert.equal(rejected.status, 401);
        assert.deepEqual(await rejected.json(), invalidCredentials);
      }
      for (const token of ['invalid-token', signToken(fixtureId('missing'))]) {
        const unauthorized = await get(f.base, '/api/auth/me', token);
        assert.equal(unauthorized.status, 401);
        assert.deepEqual(await unauthorized.json(), invalidSession);
      }
      const me = await get(f.base, '/api/auth/me', session.token);
      assert.equal(me.status, 200);
      assert.deepEqual(await me.json(), { user: session.user });
    } finally { await withDeadline(f.runtime.shutdown()); }
  });

  await t.test('normalized duplicates race before hashing and only one registration commits', async (child) => {
    const arrived = gate();
    const proceed = gate();
    let reads = 0;
    const f = await setup(child, { wrapStorage: (storage) => pauseFirstReads(storage, async () => {
      if (++reads === 2) arrived.release();
      await proceed.ready;
    }, 2) });
    const responses = Promise.all([post(f.base, '/api/auth/register', registration),
      post(f.base, '/api/auth/register', { ...registration, email: 'READER@EXAMPLE.TEST' })]);
    void responses.catch(() => {});
    try {
      await withDeadline(arrived.ready);
      assert.equal((await f.disk()).users.length, 0);
      proceed.release();
      const replies = await withDeadline(responses);
      assert.deepEqual(replies.map((res) => res.status).sort(), [201, 409]);
      for (const res of replies) await res.json();
      assert.deepEqual((await f.disk()).users.map((user) => user.email), [email]);
    } finally { proceed.release(); await withDeadline(f.runtime.shutdown()); }
  });

  await t.test('registration cannot acknowledge or publish before real replacement', async (child) => {
    const staged = gate();
    const proceed = gate();
    const f = await setup(child, { faults: { async replace(source, target) {
      staged.release();
      await proceed.ready;
      await rename(source, target);
    } } });
    let responseStream: ServerResponse | undefined;
    f.server.prependOnceListener('request', (_req, res) => { responseStream = res; });
    let responded = false;
    const pending = post(f.base, '/api/auth/register', registration).then((response) => {
      responded = true;
      return response;
    });
    void pending.catch(() => {});
    try {
      await withDeadline(staged.ready);
      assert.equal(responded, false);
      assert.equal(responseStream?.headersSent, false);
      assert.equal(await f.storage.read((tx) => tx.findUserByEmail(email)), undefined);
      assert.deepEqual((await f.disk()).users, []);
      proceed.release();
      const response = await withDeadline(pending);
      assert.equal(response.status, 201);
      const session = sessionShape.parse(await response.json());
      assert.equal((await f.disk()).users[0]?.id, session.user.id);
    } finally { proceed.release(); await withDeadline(f.runtime.shutdown()); }
  });

  for (const unknown of [false, true]) {
    await t.test(unknown ? 'unknown registration never retries and leaves evidence and the confirmed snapshot'
      : 'known write failure neither publishes nor persists the account', async (child) => {
      let attempts = 0;
      let candidate: string | undefined;
      const f = await setup(child, { faults: { async replace(source, target) {
        attempts++;
        if (unknown) {
          candidate = source;
          await copyFile(source, target);
        }
        throw new Error('injected persistence result');
      } } });
      const log = child.mock.method(console, 'error', () => {});
      try {
        const response = await post(f.base, '/api/auth/register', registration);
        assert.equal(response.status, 500);
        assert.deepEqual(await response.json(), internalError);
        assert.equal(attempts, 1);
        assert.equal(await f.storage.read((tx) => tx.findUserByEmail(email)), undefined);
        const after = await f.disk();
        if (unknown) {
          assert.ok(candidate);
          assert.equal(after.users.length, 1);
          assert.equal(after.users[0]?.email, email);
          assert.deepEqual(await readFile(candidate), await readFile(f.file));
          assert.ok((await readdir(f.directory)).includes(basename(candidate)));
          assert.ok(log.mock.calls.some((call) => String(call.arguments[0]).includes('COMMIT_UNKNOWN')));
          const later = await post(f.base, '/api/auth/register', { ...registration, email: 'another@example.test' });
          assert.equal(later.status, 500);
          assert.deepEqual(await later.json(), internalError);
          assert.equal(attempts, 1);
          assert.deepEqual(await f.disk(), after);
        } else {
          assert.deepEqual(after.users, []);
          assert.deepEqual(await readdir(f.directory), ['db.json']);
        }
      } finally { await withDeadline(f.runtime.shutdown()); }
    });
  }

  await t.test('accepted registration reaches storage after disconnect and before shutdown closes the adapter', async (child) => {
    const waiting = gate();
    const proceed = gate();
    let closed = false;
    const f = await setup(child, {
      wrapStorage: (storage) => pauseFirstReads(storage, async () => { waiting.release(); await proceed.ready; }, 1),
      observeClose: () => { closed = true; },
    });
    const socketClosed = once(f.server, 'close');
    const req = beginRequest(f.base, '/api/auth/register', 'POST');
    try {
      await withDeadline(waiting.ready);
      const stopped = f.runtime.shutdown();
      req.client.destroy();
      await withDeadline(req.closed);
      await withDeadline(socketClosed);
      assert.equal(closed, false);
      assert.deepEqual((await f.disk()).users, []);
      proceed.release();
      await withDeadline(stopped);
      assert.equal(closed, true);
      assert.deepEqual((await f.disk()).users.map((user) => user.email), [email]);
    } finally { proceed.release(); req.client.destroy(); await withDeadline(f.runtime.shutdown()); }
  });

  for (const end of ['disconnect', 'ended', 'handoff'] as const) {
    await t.test(`auth tracking respects ${end} without dispatching from a dead response`, async (child) => {
      const waiting = gate();
      const proceed = gate();
      const endResponse = gate();
      const handlerEntered = gate();
      const releaseHandler = gate();
      let closed = false;
      let called = 0;
      let storageAfterHandoff: Storage | undefined;
      const f = await setup(child, {
        wrapStorage: (storage) => {
          storageAfterHandoff = storage;
          return pauseFirstReads(storage, async () => { waiting.release(); await proceed.ready; }, 1);
        },
        terminalResponse: end === 'ended' ? endResponse.ready : undefined,
        observeClose: () => { closed = true; },
        protectedHandler: trackHandler(async (_req, res) => {
          called++;
          handlerEntered.release();
          await releaseHandler.ready;
          assert.ok(storageAfterHandoff);
          assert.ok(await storageAfterHandoff.read((tx) => tx.findUserByEmail(email)));
          res.json({ ok: true });
        }),
      });
      const token = await seed(f.storage);
      const socketClosed = once(f.server, 'close');
      const req = beginRequest(f.base, '/protected', 'GET', token);
      try {
        await withDeadline(waiting.ready);
        if (end === 'handoff') {
          proceed.release();
          await withDeadline(handlerEntered.ready);
        }
        const stopped = f.runtime.shutdown();
        if (end === 'ended') endResponse.release();
        else req.client.destroy();
        await withDeadline(req.closed);
        await withDeadline(socketClosed);
        assert.equal(closed, false);
        assert.equal(called, end === 'handoff' ? 1 : 0);
        proceed.release();
        releaseHandler.release();
        await withDeadline(stopped);
        assert.equal(called, end === 'handoff' ? 1 : 0);
        assert.equal(closed, true);
      } finally {
        proceed.release(); endResponse.release(); releaseHandler.release(); req.client.destroy();
        await withDeadline(f.runtime.shutdown());
      }
    });
  }

  await t.test('storage read errors are not authentication errors and never start the legacy store', async (child) => {
    const f = await setup(child);
    await f.storage.close();
    child.mock.method(console, 'error', () => {});
    try {
      const response = await get(f.base, '/api/auth/me', signToken(fixtureId('reader')));
      assert.equal(response.status, 500);
      assert.deepEqual(await response.json(), internalError);
    } finally { await withDeadline(f.runtime.shutdown()); }
    const { prepareApplication } = await import('../composition.js');
    assert.equal(typeof prepareApplication, 'function');
    const { createApp } = await import('../app.js');
    assert.equal(typeof createApp, 'function');
    await assert.rejects(stat(legacyDirectory), { code: 'ENOENT' });
  });
});
