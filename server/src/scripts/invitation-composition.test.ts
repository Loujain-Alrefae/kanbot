import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { initializeJsonStorage, openJsonStorage } from '../db/json-storage.js';
import { runApplication } from '../http-lifecycle.js';
import { owner, ownerScope, project, fixtureId, testFile } from './storage-fixtures.js';

Object.assign(process.env, {
  NODE_ENV: 'development', DOTENV_CONFIG_PATH: 'nonexistent-m72-invitation-test.env',
  AI_API_KEY: '', TASK_ASSIGNMENT: 'false',
  EMAIL_FROM_ADDRESS: 'kanbot@example.test', EMAIL_FROM_NAME: 'Kanbot', APP_PUBLIC_URL: 'http://127.0.0.1:4797',
  EMAIL_OUTBOX_KEY: randomBytes(32).toString('base64url'), EMAIL_OTP_KEY: randomBytes(32).toString('base64url'),
  EMAILJS_SERVICE_ID: 'fixture-service', EMAILJS_PUBLIC_KEY: 'fixture-public', EMAILJS_PRIVATE_KEY: 'fixture-private',
  EMAILJS_OTP_TEMPLATE_ID: 'fixture-otp', EMAILJS_SHARED_TEMPLATE_ID: 'fixture-shared', BREVO_API_KEY: 'fixture-brevo',
});
const recipient = { ...owner, id: fixtureId('invitation recipient'), email: 'recipient@example.test', name: 'Recipient' };
const password = 'synthetic-invitation-password';

for (const provider of ['emailjs', 'mock', 'off', 'brevo'] as const) {
  test(`invitation composition with ${provider}`, async (t) => {
    process.env.EMAIL_PROVIDER = provider;
    const { file } = await testFile(t);
    const { hashPassword } = await import('../lib/password.js');
    const { prepareApplication } = await import('../composition.js');
    const initial = await initializeJsonStorage(file);
    try {
      const now = Date.now();
      const passwordHash = await hashPassword(password);
      for (const actor of [owner, recipient]) {
        await initial.write({ kind: 'registration', email: actor.email, emailVerification: true }, async (tx) => {
          await tx.insertUser({ ...actor, passwordHash });
          await tx.saveEmailVerification({
            user_id: actor.id, email: actor.email, verified_at: now, issued_at: now, expires_at: now + 3_600_000,
            window_start: now, issue_count: 1, attempts: 0, token_hash: null, session_hash: null,
            sealed_token: null, delivery_status: 'closed', next_attempt_at: now, lease_until: null,
          });
        });
      }
      await initial.write(ownerScope, (tx) => tx.insertProject(project));
    } finally { await initial.close(); }

    const requests: { url: string; method?: string; body: { template_id: string; template_params: Record<string, unknown> } }[] = [];
    const loopbackFetch = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', async (input: unknown, init?: RequestInit) => {
      requests.push({ url: String(input), method: init?.method, body: JSON.parse(String(init?.body)) });
      return new Response('OK');
    });
    const store = await openJsonStorage(file);
    const runtime = runApplication(() => prepareApplication({
      storage: 'json', dataFile: file, listen: { host: '127.0.0.1', port: 0 },
    }, async () => store));
    try {
      const address = (await runtime.ready)?.address();
      assert.ok(address && typeof address === 'object');
      const base = `http://127.0.0.1:${address.port}/api`;
      const post = (route: string, body: unknown, token?: string) => loopbackFetch(base + route, {
        method: 'POST', headers: { 'content-type': 'application/json', ...(token && { authorization: 'Bearer ' + token }) },
        body: JSON.stringify(body),
      });
      async function login(email: string) {
        const response = await post('/auth/login', { email, password });
        assert.equal(response.status, 200);
        return (await response.json() as { token: string }).token;
      }
      const actor = await login(owner.email);
      const response = await post('/projects/' + project.id + '/invitations', { email: recipient.email, role: 'member' }, actor);
      const result = await response.json() as { error?: { code: string }; invitation?: { id: string } };
      const membership = () => store.read((tx) => tx.findProjectMember(project.id, recipient.id));
      assert.equal(await membership(), undefined);
      if (provider === 'off' || provider === 'brevo') {
        assert.equal(response.status, 503);
        assert.equal(result.error?.code, 'EMAIL_UNAVAILABLE');
        assert.equal(requests.length, 0);
        return;
      }

      assert.equal(response.status, 201);
      assert.ok(result.invitation);
      const id = result.invitation.id;
      const readDelivery = () => store.read((tx) => tx.findInvitationDelivery(id));
      let delivery = await readDelivery();
      const deadline = Date.now() + 8_000;
      while (delivery?.delivery_status !== 'sent' && Date.now() < deadline) {
        await delay(50);
        delivery = await readDelivery();
      }
      assert.equal(delivery?.delivery_status, 'sent');
      assert.equal(delivery.attempts, 1);
      assert.equal(await membership(), undefined);
      if (provider === 'mock') {
        assert.equal(requests.length, 0);
        return;
      }

      assert.equal(requests.length, 1);
      const [request] = requests;
      assert.equal(request!.url, 'https://api.emailjs.com/api/v1.0/email/send');
      assert.equal(request!.method, 'POST');
      assert.equal(request!.body.template_id, 'fixture-shared');
      const params = request!.body.template_params;
      assert.equal(params.email, recipient.email);
      assert.equal(params.is_invitation, true);
      assert.equal(params.is_notification, false);
      const link = new URL(String(params.invitation_url));
      assert.equal(link.origin, process.env.APP_PUBLIC_URL);
      assert.equal(link.pathname, '/invitations/view');
      const token = new URLSearchParams(link.hash.slice(1)).get('token');
      assert.ok(token);
      const target = await login(recipient.email);
      assert.equal((await post('/me/invitations/claim', { token }, target)).status, 200);
      assert.equal(await membership(), undefined);
      assert.equal((await post('/me/invitations/' + id + '/accept', {}, target)).status, 200);
      assert.equal((await membership())?.role, 'member');
    } finally {
      try { await runtime.shutdown(); } finally { await store.close(); }
    }
  });
}
