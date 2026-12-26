import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import express from 'express';
import { hashPassword, verifyPassword } from '../lib/password.js';
import { requestLogger } from '../middleware/requestLogger.js';

test('password verification accepts generated records and rejects malformed storage', async () => {
  const password = 'synthetic-password-for-local-test';
  const stored = await hashPassword(password);
  assert.equal(await verifyPassword(password, stored), true);
  assert.equal(await verifyPassword('different synthetic password', stored), false);
  for (const invalid of ['', 'invalid-record', stored + '.trailing-data', stored.slice(0, -1), 'invalid.' + stored.split('.')[1]]) {
    assert.equal(await verifyPassword(password, invalid), false);
  }
});

test('request logging records the route template and excludes request data', async (t) => {
  const logger = t.mock.method(console, 'log', () => undefined);
  const app = express();
  app.use(requestLogger);
  app.get('/api/projects/:id', (_req, res) => res.status(204).end());
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const base = 'http://127.0.0.1:' + address.port;
    assert.equal((await fetch(base + '/api/projects/mock-resource?field=synthetic-query-field')).status, 204);
    const entries = logger.mock.calls.map(({ arguments: args }) => String(args[0])).join('\n');
    assert.match(entries, /\/api\/projects\/:id/);
    assert.doesNotMatch(entries, /mock-resource|synthetic-query-field/);
  } finally { await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
});


test('valid legacy and malformed credential records have safe HTTP outcomes on both adapters', async (t) => {
  const { testFile } = await import('./storage-fixtures.js');
  const fixture = await testFile(t);
  process.env.NODE_ENV = 'test';
  process.env.DOTENV_CONFIG_PATH = 'unused-m5-fixture.env';
  const { initializeJsonStorage } = await import('../db/json-storage.js');
  const { createPostgresStorage } = await import('../db/postgres/reader.js');
  const { withPostgresApplicationSchema } = await import('./postgres-application-fixture.js');
  const { createAuthRouter } = await import('../routes/auth.routes.js');
  const { errorHandler } = await import('../middleware/errorHandler.js');

  async function check(store: import('../db/storage.js').Storage) {
    const password = 'synthetic-legacy-login-password';
    const validHash = await hashPassword(password);
    for (const [name, passwordHash] of [['legacy', validHash], ['malformed', 'unsupported-storage-format']] as const) {
      const email = name + '@example.test';
      await store.write({ kind: 'registration', email }, (tx) => tx.insertUser({
        id: name, name, email, passwordHash, createdAt: '2025-01-21T11:00:00.000Z',
      }));
    }
    const app = express();
    app.use(express.json(), createAuthRouter(store), errorHandler);
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const address = server.address();
      assert.ok(address && typeof address !== 'string');
      for (const [name, status] of [['legacy', 200], ['malformed', 401]] as const) {
        const response = await fetch('http://127.0.0.1:' + address.port + '/login', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: name + '@example.test', password }),
        });
        assert.equal(response.status, status);
        const body = await response.text();
        assert.doesNotMatch(body, /passwordHash|unsupported-storage-format/);
        if (status === 401) assert.deepEqual(JSON.parse(body), {
          error: { code: 'UNAUTHORIZED', message: 'Incorrect email or password.' },
        });
      }
    } finally { await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
  }

  await t.test('JSON', async () => {
    const store = await initializeJsonStorage(fixture.file);
    try { await check(store); } finally { await store.close(); }
  });
  await t.test('PostgreSQL', () => withPostgresApplicationSchema(async (target) => {
    const store = createPostgresStorage(target.openApplicationPool(), target.name);
    try { await check(store); } finally { await store.close(); }
  }));
});
