import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { auditStage, connectAudit, diagnostic, loadPostgresModules, preflight } from './m009-integration.mjs';

const env = {
  NEON_M009_HOST: 'ep-staging.example.aws.neon.tech',
  NEON_M009_SCHEMA: 'kanbot_m009_' + 'a'.repeat(32),
  NEON_PRODUCTION_HOST: 'ep-offline.example.aws.neon.tech',
  NEON_M009_INBOX_KEY: Buffer.alloc(32, 1).toString('base64url'),
};
env.KANBOT_M009_EXPECTED_HOST = env.NEON_M009_HOST;
env.KANBOT_M009_EXPECTED_SCHEMA = env.NEON_M009_SCHEMA;
env.NEON_M009_READER_URL = 'postgresql://kanbot_m009_reader:offline-placeholder@' +
  env.NEON_M009_HOST + '/kanbot_m009?sslmode=verify-full&channel_binding=require';

function fixture(overrides = {}) {
  const calls = [];
  const connection = { fixture: true };
  const target = { connection, role: 'reader', profile: 9 };
  const client = {
    async query(sql) { calls.push(sql); },
    release(destroy) { calls.push('release:' + destroy); },
  };
  const pool = {
    async connect() { calls.push('connect'); return client; },
    async end() { calls.push('end'); },
    query() { assert.fail('Unexpected standalone SQL'); },
  };
  const modules = {
    readNeonStagingTarget(role, settings, profile) {
      assert.equal(role, 'reader');
      assert.equal(settings, env);
      assert.equal(profile, 9);
      return target;
    },
    createPostgresPool(config, onIdleError) {
      assert.equal(config, connection);
      assert.equal(typeof onIdleError, 'function');
      return pool;
    },
    async assertNeonStagingIdentity(lease, staging) {
      assert.equal(lease, client);
      assert.equal(staging, target);
      calls.push('identity');
    },
    async assertNeon009Schema(lease, staging) {
      assert.equal(lease, client);
      assert.equal(staging, target);
      calls.push('schema');
    },
    async assertNeon009Privileges(lease, staging, role) {
      assert.equal(lease, client);
      assert.equal(staging, target);
      assert.equal(role, 'reader');
      calls.push('acl');
    },
  };
  async function fetchHttp(url, options) {
    calls.push(url);
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'error');
    assert.equal(options.body, undefined);
    if (url.endsWith('/api/health')) {
      assert.equal(options.headers.Authorization, undefined);
      return Response.json({ status: 'ok', version: '1.0.0' });
    }
    assert.equal(options.headers.Authorization, 'Bearer ' + env.NEON_M009_INBOX_KEY);
    return Response.json([]);
  }
  return { calls, modules, pool, options: { env, loadModules: async () => modules, fetchHttp, ...overrides } };
}

async function rejectsWith(work, verify) {
  await assert.rejects(work, error => {
    verify(diagnostic(error));
    return true;
  });
}

test('compiled reader target and pool construct offline with the expected exports', async () => {
  const { readNeonStagingTarget, createPostgresPool, assertNeonStagingIdentity,
    assertNeon009Schema, assertNeon009Privileges } = await loadPostgresModules();
  const target = readNeonStagingTarget('reader', env, 9);
  assert.equal(target.role, 'reader');
  assert.equal(target.connection.database, 'kanbot_m009');
  assert.equal(target.connection.ssl, true);
  assert.equal(target.connection.requireChannelBinding, true);
  for (const guard of [assertNeonStagingIdentity, assertNeon009Schema, assertNeon009Privileges]) {
    assert.equal(typeof guard, 'function');
  }
  const pool = createPostgresPool(target.connection, () => {});
  assert.equal(pool.totalCount, 0);
  await pool.end();
});

test('read-only preflight accepts health without a time field and performs only GETs and reader checks', async () => {
  const { calls, options } = fixture();
  await preflight(() => connectAudit(options));
  assert.deepEqual(calls, ['connect', 'BEGIN READ ONLY', 'identity', 'schema', 'acl', 'ROLLBACK', 'release:true',
    'http://127.0.0.1:4000/api/health', 'http://127.0.0.1:4000/__kanbot_m009/inbox', 'end']);
});

test('unsupported reader URL option surfaces the real compiled error code', async () => {
  await rejectsWith(() => connectAudit({
    env: { ...env, NEON_M009_READER_URL: env.NEON_M009_READER_URL + '&application_name=offline' },
  }), result => {
    assert.equal(result.stage, 'reader-configuration-and-ca');
    assert.equal(result.code, 'INVALID_POSTGRES_CONFIGURATION');
    assert.equal(result.category, 'CONFIGURATION');
    assert.equal(result.file, 'config.js');
    assert.ok(result.line > 0);
  });
});

test('missing CA bundle fails in the actual configuration guard before connecting', async () => {
  await rejectsWith(() => connectAudit({
    env: { ...env, NEON_M009_CA_BUNDLE: 'invalid\0offline-path' },
  }), result => {
    assert.equal(result.stage, 'reader-configuration-and-ca');
    assert.equal(result.code, 'NEON_STAGING_M009_CA_BUNDLE');
  });
});

test('wrong SSL mode is rejected before creating a pool', async () => {
  await rejectsWith(() => connectAudit({
    env: { ...env, NEON_M009_READER_URL: env.NEON_M009_READER_URL.replace('verify-full', 'require') },
  }), result => {
    assert.equal(result.stage, 'reader-configuration-and-ca');
    assert.equal(result.label, 'READER_VERIFY_FULL_REQUIRED');
  });
});

test('missing compiled export is diagnosed before opening connections', async () => {
  const { options, modules, calls } = fixture();
  delete modules.assertNeon009Schema;
  await rejectsWith(() => connectAudit(options), result => {
    assert.equal(result.stage, 'compiled-postgres-modules');
    assert.match(result.label, /MISSING_COMPILED_EXPORT/);
  });
  assert.deepEqual(calls, []);
});

test('TLS and nested connection errors keep only allowlisted diagnostics', async () => {
  for (const [code, category] of [['ECONNRESET', 'CONNECTION'], ['CERT_HAS_EXPIRED', 'TLS_OR_CHANNEL_BINDING'],
    ['PG_CHANNEL_BINDING_REQUIRED', 'TLS_OR_CHANNEL_BINDING']]) {
    const { options, pool } = fixture();
    pool.connect = async () => {
      const cause = Object.assign(new Error('secret URL and SQL parameters'), { code });
      throw new AggregateError([cause], 'secret aggregate message');
    };
    await rejectsWith(() => connectAudit(options), result => {
      assert.equal(result.stage, 'reader-connect-tls-and-channel-binding');
      assert.equal(result.code, code);
      assert.equal(result.category, category);
      assert.doesNotMatch(JSON.stringify(result), /secret|URL|SQL parameters/);
    });
  }
});

test('schema and ACL failures stop before HTTP and preserve the original error during cleanup', async () => {
  for (const [guard, stage, code] of [
    ['assertNeon009Schema', 'schema-fingerprint-and-history', 'NEON_STAGING_M009_HISTORY'],
    ['assertNeon009Privileges', 'reader-acl', 'NEON_STAGING_M009_GRANTS'],
  ]) {
    const { options, pool, modules, calls } = fixture();
    modules[guard] = async () => { throw new Error(code); };
    pool.end = async () => { throw new Error('cleanup contained secret'); };
    await rejectsWith(() => connectAudit(options), result => {
      assert.equal(result.stage, stage);
      assert.equal(result.code, code);
    });
    assert.ok(calls.includes('release:true'));
    assert.ok(!calls.some(call => call.startsWith('http:')));
  }
});

test('inbox rejection reports only stage and status', async () => {
  const { options } = fixture();
  const fetchHttp = options.fetchHttp;
  options.fetchHttp = async (url, init) => url.endsWith('/inbox') ?
    new Response('private response body', { status: 404 }) : fetchHttp(url, init);
  await rejectsWith(() => connectAudit(options), result => {
    assert.equal(result.stage, 'mock-inbox');
    assert.equal(result.label, 'mock inbox HTTP_404 EXPECTED_200');
    assert.doesNotMatch(JSON.stringify(result), /private response body/);
  });
});

test('unknown errors cannot print raw message, code, stack or paths', async () => {
  await rejectsWith(() => auditStage('reader-identity', () => {
    const error = new TypeError('secret token and password');
    error.code = 'secret-code';
    throw error;
  }), result => {
    assert.equal(result.label, 'UNEXPECTED_ERROR');
    assert.equal(result.errorType, 'TypeError');
    assert.equal(result.stage, 'reader-identity');
    assert.doesNotMatch(JSON.stringify(result), /secret|password|file:\/|:\\/);
  });
});

test('both CLI preflights run without an audit password and fail closed on an invalid host', () => {
  for (const name of ['m009-integration.mjs', 'm009-benchmark.mjs']) {
    const settings = { ...process.env, NEON_M009_HOST: 'invalid.test' };
    delete settings.KANBOT_M009_AUDIT_PASSWORD;
    const run = spawnSync(process.execPath, ['server/scripts/' + name, 'preflight'],
      { env: settings, cwd: new URL('../../', import.meta.url), encoding: 'utf8' });
    assert.equal(run.status, 1);
    assert.equal(run.stderr, '');
    const result = JSON.parse(run.stdout);
    assert.equal(result.stage, 'environment');
    assert.equal(result.label, 'EXPECTED_M009_HOST_AND_SCHEMA_REQUIRED');
  }
});
