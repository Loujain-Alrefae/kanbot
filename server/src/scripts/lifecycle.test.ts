import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer, request, type Server, type ServerResponse } from 'node:http';
import { connect, Server as NetServer } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { openJsonStorage } from '../db/json-storage.js';
import { runApplication } from '../http-lifecycle.js';
import { startChild, waitForChildStartup } from './child-process-fixtures.js';
import { gate, owner, project, sprint, testFile, todo, withDeadline } from './storage-fixtures.js';

const loopback = '127.0.0.1';
const ephemeral = { host: loopback, port: 0 };

function port(server: Server) {
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return address.port;
}

function close(server: Server) {
  return new Promise<void>((resolve, reject) => {
    server.close((error) => { if (error) reject(error); else resolve(); });
  });
}

async function prepareTestApplication() {
  const { prepareApplication } = await import('../composition.js');
  return prepareApplication({ listen: ephemeral });
}

test('unified application composition and lifecycle', async (t) => {
  const fixture = await testFile(t);
  const iteration = sprint('Ready', { status: 'active' });
  await writeFile(fixture.file, JSON.stringify({
    users: [owner], projects: [project], sprints: [iteration], todos: [todo('Estimate fixture task', { sprintId: iteration.id, storyPoints: 3 })],
  }), { flag: 'wx' });

  // The actual AI route awaits a local test endpoint. Neither .env nor a real
  // provider participates, and the test controls exactly when the reply is sent.
  let receiveProvider: ((response: ServerResponse) => void) | undefined;
  const provider = createServer((req, res) => {
    req.resume();
    req.once('end', () => {
      if (req.url === '/chat/completions' && receiveProvider) receiveProvider(res);
      else res.writeHead(500).end();
    });
  });
  provider.listen(ephemeral);
  await withDeadline(once(provider, 'listening'));
  t.after(async () => { await close(provider); });

  process.env.DATA_FILE = fixture.file;
  process.env.DOTENV_CONFIG_PATH = join(fixture.directory, 'unused.env');
  process.env.DOTENV_CONFIG_OVERRIDE = 'false';
  process.env.NODE_ENV = 'test';
  process.env.AI_API_KEY = 'synthetic-only';
  process.env.AI_BASE_URL = `http://${loopback}:${port(provider)}`;
  process.env.AI_MODEL = 'local-test';
  process.env.AI_TIMEOUT_MS = '10000';

  await t.test('app import and construction never invoke listen', async (child) => {
    const listen = child.mock.method(NetServer.prototype, 'listen', () => assert.fail('Unexpected listen'));
    const { createApp } = await import('../app.js');
    assert.equal(typeof createApp, 'function');
    const resources = await prepareTestApplication();
    try {
      assert.equal(typeof await resources.createApp(), 'function');
      assert.equal(listen.mock.callCount(), 0);
    } finally { await resources.close(); }
  });

  const { signToken } = await import('../lib/jwt.js');
  const token = signToken(owner.id);
  const summaryPath = `/api/sprints/${iteration.id}/ai/summary`;

  await t.test('real startup announces readiness only once listening, and shutdown drains and closes once', async () => {
    const composing = gate();
    const proceed = gate();
    const finalizing = gate();
    const finish = gate();
    let prepares = 0;
    let closes = 0;
    let ready = false;
    let stopped = false;
    const runtime = runApplication(async () => {
      prepares++;
      const current = await prepareTestApplication();
      return {
        ...current,
        async createApp() {
          composing.release();
          await proceed.ready;
          return current.createApp();
        },
        async close() {
          closes++;
          finalizing.release();
          await finish.ready;
          await current.close();
        },
      };
    });
    const listening = runtime.ready.then((server) => { ready = true; return server; });
    try {
      await withDeadline(composing.ready);
      assert.equal(ready, false);
      proceed.release();
      const server = await withDeadline(listening);
      assert.ok(server?.listening);
      const response = await fetch(`http://${loopback}:${port(server)}/api/health`);
      assert.equal(response.status, 200);
      assert.match(await response.text(), /"status":"ok"/);
      const stop = runtime.shutdown();
      assert.equal(runtime.shutdown(), stop);
      void stop.then(() => { stopped = true; });
      await withDeadline(finalizing.ready);
      assert.equal(stopped, false);
      assert.equal(server.listening, false);
    } finally {
      proceed.release();
      finish.release();
      await withDeadline(runtime.shutdown());
    }
    assert.deepEqual({ prepares, closes, stopped }, { prepares: 1, closes: 1, stopped: true });
  });

  await t.test('failed app construction preserves both the original and the cleanup error', async () => {
    const startupError = new Error('injected creation failure');
    const closeError = new Error('injected cleanup failure');
    let closes = 0;
    const runtime = runApplication(async () => ({
      ...await prepareTestApplication(),
      createApp() { throw startupError; },
      async close() { closes++; throw closeError; },
    }));
    await assert.rejects(runtime.ready, (error: unknown) =>
      error instanceof AggregateError && error.errors[0] === startupError && error.errors[1] === closeError);
    await assert.rejects(runtime.shutdown(), AggregateError);
    assert.equal(closes, 1);
  });

  await t.test('port conflict cleans the initialized app and its CLI exits nonzero without a readiness banner', async (conflict) => {
    const blocker = createServer();
    blocker.listen(0);
    await withDeadline(once(blocker, 'listening'));
    conflict.after(() => close(blocker));
    const occupiedPort = port(blocker);
    let closes = 0;
    const runtime = runApplication(async () => {
      const current = await prepareTestApplication();
      return {
        ...current, listen: { port: occupiedPort },
        async close() { closes++; await current.close(); },
      };
    });
    await assert.rejects(runtime.ready, { code: 'EADDRINUSE' });
    await assert.rejects(runtime.shutdown(), { code: 'EADDRINUSE' });
    assert.equal(closes, 1);

    const compiled = import.meta.url.endsWith('.js');
    const entry = fileURLToPath(new URL(compiled ? '../index.js' : '../index.ts', import.meta.url));
    const preload = new URL(compiled ? './lifecycle-cli-preload.js' : './lifecycle-cli-preload.ts', import.meta.url).href;
    const startup = performance.now();
    const child = fork(entry, [], {
      execArgv: [...(compiled ? [] : ['--import', import.meta.resolve('tsx')]), '--import', preload],
      env: { ...process.env, PORT: String(occupiedPort) },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true,
    });
    const exited = once(child, 'close');
    let output = '';
    child.stdout!.on('data', (data) => { output += String(data); });
    child.stderr!.on('data', (data) => { output += String(data); });
    try {
      await waitForChildStartup(child, exited);
      const operation = performance.now();
      const [status] = await Promise.all([withDeadline(exited), startChild(child)]);
      assert.deepEqual(status, [1, null]);
      conflict.diagnostic(JSON.stringify({ pid: child.pid, port: occupiedPort,
        startupMs: Math.round(operation - startup), operationMs: Math.round(performance.now() - operation) }));
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await withDeadline(exited);
    }
    assert.match(output, /EADDRINUSE/);
    assert.doesNotMatch(output, /listening on/);
  });

  await t.test('repeated SIGTERM and SIGINT during app creation prevent listening and clean up once', async () => {
    const composing = gate();
    const proceed = gate();
    const sigint = process.listenerCount('SIGINT');
    const sigterm = process.listenerCount('SIGTERM');
    let closes = 0;
    const runtime = runApplication(async () => {
      const current = await prepareTestApplication();
      return { ...current,
        async createApp() { composing.release(); await proceed.ready; return current.createApp(); },
        async close() { closes++; await current.close(); },
      };
    }, { signals: true });
    try {
      await withDeadline(composing.ready);
      assert.equal(process.listenerCount('SIGINT'), sigint + 1);
      process.emit('SIGTERM');
      process.emit('SIGINT');
    } finally {
      proceed.release();
      await withDeadline(runtime.shutdown());
    }
    assert.equal(await runtime.ready, undefined);
    assert.equal(closes, 1);
    assert.equal(process.listenerCount('SIGINT'), sigint);
    assert.equal(process.listenerCount('SIGTERM'), sigterm);
  });

  for (const disconnect of [false, true]) {
    await t.test(disconnect ? 'drains the actual AI write after the client disconnects'
      : 'drains the actual AI write and refuses additional HTTP on a live keep-alive connection', async () => {
      const providerReached = gate();
      const lateSeen = gate();
      const clientDisconnected = gate();
      const events: string[] = [];
      let heldReply: ServerResponse | undefined;
      const summary = disconnect ? 'Committed after client disconnected' : 'Committed while HTTP drained';
      receiveProvider = (res) => { heldReply = res; providerReached.release(); };
      const reply = () => {
        heldReply?.writeHead(200, { 'Content-Type': 'application/json' })
          .end(JSON.stringify({ choices: [{ message: { content: summary } }] }));
        heldReply = undefined;
      };
      let lateAccepted = 0;
      const runtime = runApplication(async () => {
        const current = await prepareTestApplication();
        return {
          ...current,
          async createApp() {
            const app = await current.createApp();
            return (req, res) => { if (req.url === '/api/health') lateAccepted++; app(req, res); };
          },
          async close() {
            events.push('storage-close');
            await current.close();
            events.push('saved');
          },
        };
      });
      const server = await withDeadline(runtime.ready);
      assert.ok(server);
      const portBeforeStop = port(server);
      server.prependListener('request', (req, res) => {
        if (req.url === '/api/health') lateSeen.release();
        if (req.url === summaryPath) res.once('close', () => clientDisconnected.release());
      });
      const socket = connect(portBeforeStop, loopback);
      const closed = once(socket, 'close');
      void closed.catch(() => {});
      const httpClosed = once(server, 'close');
      let wire = '';
      socket.on('data', (data) => { wire += String(data); });
      try {
        await withDeadline(once(socket, 'connect'));
        socket.write(`POST ${summaryPath} HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer ${token}\r\nContent-Length: 0\r\nConnection: keep-alive\r\n\r\n`);
        await withDeadline(providerReached.ready);
        const stop = runtime.shutdown();
        void stop.catch(() => {});
        if (disconnect) {
          socket.resetAndDestroy();
          await withDeadline(clientDisconnected.ready).catch((cause: unknown) => {
            throw new Error('The active server response did not observe the client disconnect.', { cause });
          });
          await withDeadline(httpClosed);
        } else {
          socket.write('GET /api/health HTTP/1.1\r\nHost: localhost\r\nConnection: keep-alive\r\n\r\n');
          await withDeadline(lateSeen.ready);
        }
        // A second socket must be refused at transport or at the HTTP admission gate.
        const lateResponse = new Promise<number | string>((resolve, reject) => {
          const late = request({ host: loopback, port: portBeforeStop, path: '/api/health', agent: false }, (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          });
          late.once('error', (error: NodeJS.ErrnoException) => {
            if (error.code === 'ECONNREFUSED' || error.code === 'ECONNRESET') resolve(error.code);
            else reject(error);
          });
          late.end();
        });
        assert.ok([503, 'ECONNREFUSED', 'ECONNRESET'].includes(await withDeadline(lateResponse)));
        assert.equal(events.length, 0);
        events.push('provider-released');
        reply();
        await withDeadline(stop);
        await withDeadline(closed);
        assert.deepEqual(events, ['provider-released', 'storage-close', 'saved']);
        assert.equal(lateAccepted, 0);
        if (!disconnect) {
          assert.match(wire, /^HTTP\/1\.1 200/);
          assert.match(wire, /Committed while HTTP drained/);
          assert.equal((wire.match(/HTTP\/1\.1 200/g) ?? []).length, 1);
        }
        const saved = JSON.parse(await readFile(fixture.file, 'utf8'));
        assert.equal(saved.sprints[0].summary.content, summary);
        assert.equal(saved.sprints.length, 1);
      } finally {
        reply();
        receiveProvider = undefined;
        socket.destroy();
        await withDeadline(closed);
        await withDeadline(runtime.shutdown());
      }
    });
  }

  await t.test('a known save rejection returns 500 and preserves persisted data', async () => {
    const bytes = await readFile(fixture.file);
    const { prepareApplication } = await import('../composition.js');
    const injectedFailure = new Error('synthetic known replacement failure');
    let attempts = 0;
    const runtime = runApplication(() => prepareApplication({ listen: ephemeral }, (file) =>
      openJsonStorage(file, { async replace() { attempts++; throw injectedFailure; } })));
    const server = await withDeadline(runtime.ready);
    assert.ok(server);
    try {
      const response = await fetch(`http://${loopback}:${port(server)}/api/auth/register`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Test failure', email: 'fault@example.test', password: 'synthetic-password' }),
      });
      assert.equal(response.status, 500); // Storage must commit before registration can acknowledge success.
      assert.equal((await response.json() as { error: { code: string } }).error.code, 'INTERNAL_ERROR');
      assert.equal(attempts, 1);
      await runtime.shutdown();
      assert.equal(server.listening, false);
      assert.deepEqual(await readFile(fixture.file), bytes);
    } finally {
      await runtime.shutdown();
    }
  });

  await t.test('Storage close failure rejects shutdown even after the listener stops', async () => {
    const expected = new Error('synthetic close failure');
    let closes = 0;
    const runtime = runApplication(async () => {
      const resources = await prepareTestApplication();
      return {
        ...resources,
        async close() {
          closes++;
          await resources.close();
          throw expected;
        },
      };
    });
    const server = await withDeadline(runtime.ready);
    assert.ok(server);
    const stop = runtime.shutdown();
    assert.equal(runtime.shutdown(), stop);
    await assert.rejects(stop, (error) => error === expected);
    assert.equal(server.listening, false);
    assert.equal(closes, 1);
  });
});
