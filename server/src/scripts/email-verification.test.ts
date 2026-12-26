import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile, rename } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { initializeJsonStorage, openJsonStorage } from '../db/json-storage.js';
import type { Storage } from '../db/storage.js';
import type { EmailConfig } from '../email/config.js';
import { EmailDeliveryError, EmailService, MockEmailProvider } from '../email/provider.js';
import { EmailVerification } from '../email/verification.js';
import { runApplication } from '../http-lifecycle.js';
import type { AuthResponse } from '../types/api.js';
import { gate, owner, project, registration, testFile, withDeadline } from './storage-fixtures.js';

const config: EmailConfig = {
  provider: 'mock', sender: { email: 'kanbot@example.test', name: 'Kanbot' },
  publicUrl: new URL('http://localhost:5173/kanbot'), encryptionKey: randomBytes(32), otpKey: randomBytes(32),
  timeoutMs: 500, apiKey: '',
};
const scope = { ...registration, emailVerification: true } as const;
const session = 'synthetic-bearer-session';

async function fixture(t: TestContext) {
  const { file, stores } = await testFile(t);
  const store = await initializeJsonStorage(file);
  stores.add(store);
  return { file, store, stores };
}

function tokenFrom(mock: MockEmailProvider, index = 0) {
  const code = mock.messages[index]?.text.match(/Verification code: ([0-9]{6})/)?.[1];
  assert.ok(code);
  return code;
}

function issue(store: Storage, verifier: EmailVerification) {
  return store.write(scope, async (tx) => {
    await tx.insertUser(owner);
    await verifier.issue(tx, owner, session);
  });
}

test('outbox remains invisible before commit, rolls back with registration and survives reopening the JSON store', async (t) => {
  const { file, store, stores } = await fixture(t);
  const mock = new MockEmailProvider();
  const verifier = new EmailVerification(store, new EmailService(mock, 500), config);
  await assert.rejects(store.write(scope, async (tx) => {
    await tx.insertUser(owner);
    await verifier.issue(tx, owner, session);
    throw new Error('forced rollback');
  }), /forced rollback/);
  assert.equal(await verifier.processOne(), false);
  const queued = gate();
  const commit = gate();
  const pending = store.write(scope, async (tx) => {
    await tx.insertUser(owner);
    await verifier.issue(tx, owner, session);
    queued.release();
    await commit.ready;
  });
  try {
    await withDeadline(queued.ready);
    assert.equal(await verifier.processOne(), false);
    assert.equal(mock.messages.length, 0);
  } finally { commit.release(); }
  await pending;
  const sealed = await readFile(file, 'utf8');
  await store.close();
  const reopened = await openJsonStorage(file);
  stores.add(reopened);
  const recovered = new EmailVerification(reopened, new EmailService(mock, 500), config);
  assert.equal(await recovered.processOne(), true);
  const token = tokenFrom(mock);
  assert.ok(!sealed.includes(session) && !sealed.includes('/verify-email'));
  const state = await reopened.read((tx) => tx.findEmailVerification(owner.id));
  assert.notEqual(state?.token_hash, token);
  assert.ok(state?.sealed_token);
});

test('confirmation binds token, account, address and session, with atomic one-time success', async (t) => {
  const { store } = await fixture(t);
  const mock = new MockEmailProvider();
  const verifier = new EmailVerification(store, new EmailService(mock, 500), config);
  await issue(store, verifier);
  await verifier.processOne();
  const token = tokenFrom(mock);
  for (const [user, bearer, code] of [[owner, session, randomBytes(32).toString('base64url')],
    [owner, 'unrelated-session', token], [{ ...owner, id: 'victim' }, session, token],
    [{ ...owner, email: 'victim@example.test' }, session, token]] as const) {
    await assert.rejects(verifier.verify(user, bearer, code), { status: 400 });
  }
  assert.deepEqual(await verifier.status(owner), { emailVerifiedAt: null });
  const results = await Promise.allSettled([verifier.verify(owner, session, token), verifier.verify(owner, session, token)]);
  assert.equal(results.filter(({ status }) => status === 'fulfilled').length, 1);
  assert.ok((await verifier.status(owner)).emailVerifiedAt);
  await assert.rejects(verifier.verify(owner, session, token), { status: 400 });
  await verifier.resend(owner, session);
  assert.equal(await verifier.processOne(), false);
});

test('resend preserves the code and attempts, then expires after ten minutes', async (t) => {
  const { store } = await fixture(t);
  let time = Date.now();
  const mock = new MockEmailProvider();
  const verifier = new EmailVerification(store, new EmailService(mock, 500), config, () => time);
  await issue(store, verifier);
  await verifier.processOne();
  const code = tokenFrom(mock);
  const wrong = code === '000000' ? '000001' : '000000';
  await assert.rejects(verifier.verify(owner, session, wrong), { status: 400 });
  await assert.rejects(verifier.resend(owner, session), { status: 429 });
  time += 60_000;
  const concurrent = await Promise.allSettled([verifier.resend(owner, session), verifier.resend(owner, session)]);
  assert.equal(concurrent.filter(({ status }) => status === 'fulfilled').length, 1);
  await verifier.processOne();
  assert.equal(tokenFrom(mock, 1), code);
  assert.equal((await store.read((tx) => tx.findEmailVerification(owner.id)))?.otp_failures, 1);
  time += 60_000;
  await verifier.resend(owner, session);
  await verifier.processOne();
  time += 60_000;
  await assert.rejects(verifier.resend(owner, session), { status: 429 });
  time += 420_000;
  await assert.rejects(verifier.verify(owner, session, code), { status: 400 });
  await verifier.processOne();
  assert.equal((await store.read((tx) => tx.findEmailVerification(owner.id)))?.token_hash, null);
});

test('temporary delivery failures use bounded retries without replaying registration', async (t) => {
  const { store } = await fixture(t);
  let time = Date.now();
  const mock = new MockEmailProvider(async () => { throw new EmailDeliveryError('temporary'); });
  const verifier = new EmailVerification(store, new EmailService(mock, 500), config, () => time);
  await issue(store, verifier);
  for (const backoff of [10_000, 30_000, 90_000]) {
    assert.equal(await verifier.processOne(), true);
    assert.equal(await verifier.processOne(), false);
    time += backoff;
  }
  assert.equal(await verifier.processOne(), false);
  assert.equal(mock.messages.length, 3);
  assert.deepEqual(await store.read((tx) => tx.findUserById(owner.id)), owner);
  const final = await store.read((tx) => tx.findEmailVerification(owner.id));
  assert.equal(final?.attempts, 3);
  assert.equal(final?.delivery_status, 'failed');
  assert.ok(final?.sealed_token);
});

test('a concurrent worker cannot take a live claim and shutdown drains a send', async (t) => {
  const { store } = await fixture(t);
  const entered = gate();
  const release = gate();
  const slow = new MockEmailProvider(async () => {
    entered.release();
    await release.ready;
  });
  const other = new MockEmailProvider();
  const verifier = new EmailVerification(store, new EmailService(slow, 3000), config);
  const competing = new EmailVerification(store, new EmailService(other, 500), config);
  await issue(store, verifier);
  const sending = verifier.processOne();
  try {
    await withDeadline(entered.ready);
    assert.equal(await competing.processOne(), false);
    let closed = false;
    const closing = verifier.close().then(() => { closed = true; });
    await delay(10);
    assert.equal(closed, false);
    release.release();
    await closing;
  } finally { release.release(); }
  await sending;
  assert.equal(other.messages.length, 0);
  assert.equal((await store.read((tx) => tx.findEmailVerification(owner.id)))?.delivery_status, 'sent');
});

test('expired leases and unknown delivery outcomes stop automatic repeats', async (t) => {
  const { store } = await fixture(t);
  let time = Date.now();
  const mock = new MockEmailProvider(async () => { throw new EmailDeliveryError('unknown'); });
  const verifier = new EmailVerification(store, new EmailService(mock, 500), config, () => time);
  await issue(store, verifier);
  await verifier.processOne();
  assert.equal(await verifier.processOne(), false);
  assert.equal((await store.read((tx) => tx.findEmailVerification(owner.id)))?.delivery_status, 'unknown');
  time += 60_000;
  await verifier.resend(owner, session);
  await store.write({ kind: 'email', userId: owner.id }, async (tx) => {
    const row = await tx.findEmailVerification(owner.id);
    assert.ok(row);
    await tx.saveEmailVerification({ ...row, delivery_status: 'sending', attempts: 1, lease_until: time + 90_000 });
  });
  time += 90_000;
  await verifier.processOne();
  assert.equal(mock.messages.length, 1);
  const row = await store.read((tx) => tx.findEmailVerification(owner.id));
  assert.equal(row?.delivery_status, 'unknown');
  assert.ok(row?.sealed_token);
});

test('unknown JSON commit fences an unacknowledged claim before the provider runs', async (t) => {
  const { file, store, stores } = await fixture(t);
  const mock = new MockEmailProvider();
  await issue(store, new EmailVerification(store, new EmailService(mock, 500), config));
  await store.close();
  let replacements = 0;
  const opened = await openJsonStorage(file, {
    async replace(from, to) {
      replacements++;
      await rename(from, to);
      throw new Error('lost commit acknowledgement');
    },
  });
  stores.add(opened);
  const verifier = new EmailVerification(opened, new EmailService(mock, 500), config);
  await assert.rejects(verifier.processOne(), { code: 'COMMIT_UNKNOWN' });
  await assert.rejects(verifier.processOne(), { code: 'COMMIT_UNKNOWN' });
  assert.equal(replacements, 1);
  assert.equal(mock.messages.length, 0);
});

test('HTTP integration preserves legacy access and requires the initiating session for confirmation', async (t) => {
  const { file, store } = await fixture(t);
  const mock = new MockEmailProvider();
  process.env.NODE_ENV = 'test';
  process.env.DOTENV_CONFIG_PATH = 'nonexistent-m31-verification.env';
  process.env.EMAIL_PROVIDER = 'mock';
  process.env.EMAIL_FROM_ADDRESS = config.sender.email;
  process.env.EMAIL_OTP_KEY = config.otpKey.toString('base64url');
  process.env.EMAIL_OUTBOX_KEY = config.encryptionKey.toString('base64url');
  process.env.APP_PUBLIC_URL = config.publicUrl.href;
  const { prepareApplication } = await import('../composition.js');
  const { hashPassword } = await import('../lib/password.js');
  const password = 'legacy-password-synthetic';
  const passwordHash = await hashPassword(password);
  await store.write(registration, (tx) => tx.insertUser({ ...owner, passwordHash }));
  await store.write({ kind: 'owner', ownerId: owner.id }, (tx) => tx.insertProject(project));
  await store.close();
  const runtime = runApplication(() => prepareApplication({
    dataFile: file, storage: 'json', listen: { host: '127.0.0.1', port: 0 }, testEmailProvider: mock,
  }));
  try {
    const listener = (await runtime.ready)?.address();
    assert.ok(listener && typeof listener === 'object');
    const port = listener.port;
    function call(path: string, method = 'GET', body?: unknown, bearer?: string) {
      return fetch(`http://127.0.0.1:${port}/api/${path}`, { method, headers: {
        'content-type': 'application/json', ...(bearer && { authorization: `Bearer ${bearer}` }),
      }, ...(body !== undefined && { body: JSON.stringify(body) }) });
    }
    const login = await call('auth/login', 'POST', { email: owner.email, password });
    assert.equal(login.status, 200);
    const { token: legacy } = await login.json() as AuthResponse;
    assert.equal((await call('projects', 'GET', undefined, legacy)).status, 200);
    const legacyStatus = await call('auth/email-verification', 'GET', undefined, legacy);
    assert.deepEqual(await legacyStatus.json(), { emailVerifiedAt: null });
    const route = 'auth/email-verification';
    const bearer = legacy;
    assert.equal((await call(route + '/resend', 'POST', {}, bearer)).status, 202);
    await withDeadline((async () => {
      for (let poll = 0; poll < 80 && !mock.messages.length; poll++) await delay(20);
    })());
    const verificationCode = tokenFrom(mock);
    assert.equal(mock.messages[0]?.recipient.email, owner.email);
    const unauth = await call(`${route}/resend`, 'POST', { email: owner.email });
    assert.equal(unauth.status, 401);
    const missing = await call(`${route}/resend`, 'POST', { email: 'missing@example.test' });
    assert.deepEqual(await missing.json(), await unauth.json());
    assert.equal(unauth.headers.get('cache-control'), 'no-store');
    const secondSession = await call('auth/login', 'POST', { email: owner.email, password });
    const { token: otherSession } = await secondSession.json() as AuthResponse;
    assert.equal((await call(`${route}/confirm`, 'POST', { code: verificationCode }, otherSession)).status, 400);
    assert.equal((await call(`${route}/confirm?token=${verificationCode}`, 'GET', undefined, bearer)).status, 404);
    assert.equal((await call(`${route}/resend`, 'POST', { email: owner.email }, bearer)).status, 400);
    assert.equal((await call(`${route}/resend`, 'POST', {}, bearer)).status, 429);
    const verified = await call(`${route}/confirm`, 'POST', { code: verificationCode }, bearer);
    assert.equal(verified.status, 200);
    assert.match((await verified.json() as { emailVerifiedAt: string }).emailVerifiedAt, /^\d{4}-/);
    const limited = await Promise.all(Array.from({ length: 22 }, () => call(route, 'GET', undefined, bearer)));
    assert.ok(limited.some((reply) => reply.status === 429));
  } finally { await runtime.shutdown(); }
});
