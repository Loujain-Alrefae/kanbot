import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import test from 'node:test';
import { promisify } from 'node:util';
import { createPostgresPool, withPostgresClient } from '../db/postgres/pool.js';
import { createPostgresStorage } from '../db/postgres/reader.js';
import { EmailOutbox } from '../email/outbox.js';
import { runApplication } from '../http-lifecycle.js';
import { ReminderWorker } from '../services/reminder-worker.js';

function message(type: string, payload = Buffer.alloc(0)) {
  const header = Buffer.alloc(5);
  header.write(type);
  header.writeInt32BE(payload.length + 4, 1);
  return Buffer.concat([header, payload]);
}

// Minimal PostgreSQL wire peer. Only the protocol paths exercised here are supported.
async function fixture() {
  const sockets = new Set<Socket>();
  const statements: string[] = [];
  let connections = 0;
  let drop: ((sql: string) => boolean) | undefined;
  let stall: string | undefined;
  const server = createServer((socket) => {
    connections++;
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ECONNRESET') throw error;
    });
    let startup = true;
    let sql = '';
    let transaction = false;
    let pending = Buffer.alloc(0);
    const ready = () => message('Z', Buffer.from(transaction ? 'T' : 'I'));
    function execute() {
      statements.push(sql);
      if (sql === stall) return false;
      if (drop?.(sql)) {
        drop = undefined;
        socket.destroy();
        return false;
      }
      const verb = sql.trimStart().split(/\s/, 1)[0]!;
      if (verb === 'BEGIN') transaction = true;
      if (verb === 'COMMIT' || verb === 'ROLLBACK') transaction = false;
      const tag = verb === 'INSERT' ? 'INSERT 0 1' : verb === 'SELECT' ? 'SELECT 0' : verb;
      socket.write(message('C', Buffer.from(tag + '\0')));
      return true;
    }
    socket.on('data', (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= (startup ? 4 : 5)) {
        const offset = startup ? 0 : 1;
        const size = pending.readInt32BE(offset) + offset;
        if (pending.length < size) return;
        const type = String.fromCharCode(pending[0]!);
        const body = pending.subarray(offset + 4, size);
        pending = pending.subarray(size);
        if (startup) {
          startup = false;
          socket.write(Buffer.concat([message('R', Buffer.alloc(4)), ready()]));
        } else if (type === 'Q') {
          sql = body.toString('utf8', 0, body.length - 1);
          if (!execute()) return;
          socket.write(ready());
        } else if (type === 'P') {
          const begin = body.indexOf(0) + 1;
          sql = body.toString('utf8', begin, body.indexOf(0, begin));
          socket.write(message('1'));
        } else if (type === 'B') socket.write(message('2'));
        else if (type === 'D') socket.write(message('n'));
        else if (type === 'E') {
          if (!execute()) return;
        } else if (type === 'S') socket.write(ready());
        else if (type === 'X') socket.end();
        else assert.fail('Unexpected wire message ' + type);
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const idleErrors: Error[] = [];
  const port = (server.address() as AddressInfo).port;
  const pool = createPostgresPool({
    host: '127.0.0.1', port,
    database: 'synthetic', user: 'synthetic', password: 'unused', ssl: false,
  }, (error) => idleErrors.push(error));
  const storage = createPostgresStorage(pool, 'synthetic');
  return {
    pool, storage, statements, idleErrors, port,
    get connections() { return connections; },
    disconnectOn(predicate: (sql: string) => boolean) { drop = predicate; },
    stallOn(sql: string) { stall = sql; },
    disconnectIdle() {
      for (const socket of sockets) socket.destroy();
    },
    async close() {
      await storage.close();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => { if (error) reject(error); else resolve(); });
        for (const socket of sockets) socket.destroy();
      });
    },
  };
}

const user = {
  id: 'synthetic-user', name: 'Synthetic', email: 'synthetic@example.test',
  passwordHash: 'unused', createdAt: '2026-01-01T00:00:00.000Z',
};
const scope = { kind: 'registration', email: user.email } as const;
const isInsert = (sql: string) => sql.startsWith('INSERT INTO');

test('a plain Node child survives a dropped active query and reconnects', { timeout: 5000 }, async () => {
  const f = await fixture();
  try {
    f.disconnectOn((sql) => sql === 'SELECT 1');
    f.stallOn('SELECT 3');
    await promisify(execFile)(process.execPath, ['--unhandled-rejections=strict', '--input-type=module', '--eval', `
      import assert from 'node:assert/strict';
      import { createPostgresPool, withPostgresClient } from ${JSON.stringify(new URL('../db/postgres/pool.js', import.meta.url).href)};
      const pool = createPostgresPool({
        host: '127.0.0.1', port: ${f.port}, database: 'synthetic', user: 'synthetic', password: 'unused', ssl: false,
      });
      try {
        await assert.rejects(withPostgresClient(pool, client => client.query('SELECT 1')),
          { message: 'Connection terminated unexpectedly' });
        await withPostgresClient(pool, client => client.query('SELECT 2'));
        await assert.rejects(withPostgresClient(pool, async client => {
          const query = client.query('SELECT 3');
          client.connection.stream.destroy(Object.assign(new Error('Synthetic socket reset'), { code: 'ECONNRESET' }));
          await query;
        }), { code: 'ECONNRESET' });
        await withPostgresClient(pool, client => client.query('SELECT 4'));
      } finally {
        await pool.end();
      }
    `], { timeout: 3000 });
    assert.equal(f.connections, 3);
    assert.deepEqual(f.statements.filter((sql) => sql !== 'SELECT 3'), ['SELECT 1', 'SELECT 2', 'SELECT 4']);
    assert.ok(f.statements.filter((sql) => sql === 'SELECT 3').length <= 1);
  } finally { await f.close(); }
});

test('idle disconnect is reported safely, evicted and replaced', { timeout: 5000 }, async () => {
  const f = await fixture();
  try {
    await f.storage.read(async () => {});
    assert.equal(f.pool.idleCount, 1);
    const removed = once(f.pool, 'remove');
    f.disconnectIdle();
    await removed;
    assert.equal(f.pool.totalCount, 0);
    assert.deepEqual(f.idleErrors.map((error) => error.message), ['An idle PostgreSQL connection failed.']);
    await f.storage.read(async () => {});
    assert.equal(f.connections, 2);
  } finally { await f.close(); }
});

test('active read disconnect rejects the request and the running HTTP server recovers', { timeout: 5000 }, async () => {
  const f = await fixture();
  const runtime = runApplication(async () => ({
    listen: { host: '127.0.0.1', port: 0 },
    close: f.close,
    createApp: () => (_req, res) => {
      void f.storage.read((tx) => tx.findUserById(user.id)).then(
        () => { res.writeHead(200).end(); },
        () => { res.writeHead(500).end(); },
      );
    },
  }));
  try {
    const server = await runtime.ready;
    const url = 'http://127.0.0.1:' + (server?.address() as AddressInfo).port;
    f.disconnectOn((sql) => sql.includes('WHERE id = $1'));
    assert.equal((await fetch(url)).status, 500);
    assert.equal(f.pool.totalCount, 0);
    assert.equal((await fetch(url)).status, 200);
    assert.equal(f.connections, 2);
    assert.deepEqual(f.idleErrors, []);
    await runtime.shutdown();
    assert.equal(server?.listening, false);
    assert.equal(f.pool.totalCount, 0);
    await assert.rejects(f.storage.read(async () => {}), { code: 'CLOSED' });
  } finally { await runtime.shutdown(); }
});

test('a disconnect after checkout and between queries evicts the leased client', { timeout: 5000 }, async () => {
  const f = await fixture();
  try {
    await withPostgresClient(f.pool, async (client) => {
      // events.once would install an error listener and mask the regression.
      const ended = new Promise<void>((resolve) => client.once('end', resolve));
      f.disconnectIdle();
      await ended;
    });
    assert.equal(f.pool.totalCount, 0);
    await f.storage.read(async () => {});
    assert.equal(f.connections, 2);
  } finally { await f.close(); }
});

test('disconnect before COMMIT never repeats DML and permits a later explicit write', { timeout: 5000 }, async () => {
  const f = await fixture();
  try {
    f.disconnectOn(isInsert);
    await assert.rejects(f.storage.write(scope, (tx) => tx.insertUser(user)), {
      message: 'Connection terminated unexpectedly',
    });
    assert.equal(f.pool.totalCount, 0);
    assert.equal(f.statements.filter(isInsert).length, 1);
    assert.equal(f.statements.includes('COMMIT'), false);
    await f.storage.write(scope, (tx) => tx.insertUser(user));
    assert.equal(f.statements.filter(isInsert).length, 2);
    assert.equal(f.statements.filter((sql) => sql === 'COMMIT').length, 1);
    assert.equal(f.connections, 2);
  } finally { await f.close(); }
});

test('disconnect awaiting COMMIT fences writes even after a new read succeeds', { timeout: 5000 }, async () => {
  const f = await fixture();
  try {
    f.disconnectOn((sql) => sql === 'COMMIT');
    await assert.rejects(f.storage.write(scope, (tx) => tx.insertUser(user)), { code: 'COMMIT_UNKNOWN' });
    assert.equal(f.pool.totalCount, 0);
    assert.equal(f.statements.includes('ROLLBACK'), false);
    await f.storage.read((tx) => tx.findUserById(user.id));
    assert.equal(f.connections, 2);
    await assert.rejects(f.storage.write(scope, async () => assert.fail('fenced write ran')), { code: 'COMMIT_UNKNOWN' });
    assert.equal(f.statements.filter(isInsert).length, 1);
    assert.equal(f.statements.filter((sql) => sql === 'COMMIT').length, 2); // One write and one read.
  } finally { await f.close(); }
});

for (const name of ['reminder', 'outbox'] as const) {
  test(name + ' worker handles a temporary read disconnect and continues polling', { timeout: 5000 }, async (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    const f = await fixture();
    const reminder = new ReminderWorker(f.storage, 0);
    const outbox = new EmailOutbox(f.storage, {
      async due() { return undefined; },
      async find() { return assert.fail('Unexpected find'); },
      async save() { assert.fail('Unexpected save'); },
      scope() { return { kind: 'email' }; },
      async eligible() { return assert.fail('Unexpected eligibility check'); },
      close() { return assert.fail('Unexpected row close'); },
      async deliver() { assert.fail('Unexpected delivery'); },
    }, Date.now);
    const worker = name === 'reminder' ? reminder : outbox;
    const poll = () => name === 'reminder' ? reminder.runOnce() : outbox.processOne();
    try {
      f.disconnectOn((sql) => sql.includes('pg_current_snapshot'));
      worker.start();
      await assert.rejects(poll(), { message: 'Connection terminated unexpectedly' });
      t.mock.timers.tick(30_000);
      const queriesBefore = f.statements.length;
      const recovered = once(f.pool, 'release');
      await recovered;
      assert.ok(f.statements.length > queriesBefore);
      assert.equal(f.connections, 2);
      await worker.close();
      const queriesAfter = f.statements.length;
      t.mock.timers.tick(30_000);
      assert.equal(await poll(), name === 'reminder' ? 0 : false);
      assert.equal(f.statements.length, queriesAfter);
    } finally {
      await worker.close();
      await f.close();
    }
  });
}
