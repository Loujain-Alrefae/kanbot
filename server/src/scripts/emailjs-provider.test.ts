import { randomBytes } from 'node:crypto';
import { initializeJsonStorage } from '../db/json-storage.js';
import { readEmailConfig } from '../email/config.js';
import { EmailVerification } from '../email/verification.js';
import { owner, registration, testFile } from './storage-fixtures.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { EmailJsProvider } from '../email/emailjs.js';
import { EmailDeliveryError, EmailService } from '../email/provider.js';
import { projectInvitationMessage, verificationMessage } from '../email/templates.js';

const settings = { serviceId: 'service_test', publicKey: 'public_fixture', privateKey: 'private_fixture',
  otpTemplateId: 'otp_fixture', sharedTemplateId: 'shared_fixture' };
const sender = { email: 'sender@example.test' };
const recipient = { email: 'user@example.test' };
const otp = verificationMessage(sender, recipient, '029780', 'registration');

test('EmailJS config is provider-specific and rejects missing credentials without echo', () => {
  const common = { EMAIL_FROM_ADDRESS: sender.email, APP_PUBLIC_URL: 'https://kanbot.example.test',
    EMAIL_OUTBOX_KEY: randomBytes(32).toString('base64url'), EMAIL_OTP_KEY: randomBytes(32).toString('base64url') };
  assert.equal(readEmailConfig({ ...common, EMAIL_PROVIDER: 'mock' }, 'test')?.emailJs, undefined);
  const config = { ...common, EMAIL_PROVIDER: 'emailjs', EMAILJS_SERVICE_ID: settings.serviceId,
    EMAILJS_PUBLIC_KEY: settings.publicKey, EMAILJS_PRIVATE_KEY: settings.privateKey,
    EMAILJS_OTP_TEMPLATE_ID: settings.otpTemplateId };
  assert.throws(() => readEmailConfig(config, 'development'), /EMAILJS_SHARED_TEMPLATE_ID/);
  assert.throws(() => readEmailConfig(config, 'test'), /unavailable/);
  assert.deepEqual(readEmailConfig({ ...config, EMAILJS_SHARED_TEMPLATE_ID: settings.sharedTemplateId }, 'development')?.emailJs, settings);
});

test('EmailJS ambiguous responses are terminal in the existing verification outbox', async (t) => {
  const { file, stores } = await testFile(t);
  const store = await initializeJsonStorage(file);
  stores.add(store);
  let sends = 0;
  let now = Date.now();
  const provider = new EmailJsProvider(settings, async () => {
    sends++;
    return new Response('synthetic ambiguous result', { status: 503 });
  });
  const verifier = new EmailVerification(store, new EmailService(provider, 500), {
    provider: 'emailjs', emailJs: settings, sender, publicUrl: new URL('https://kanbot.example.test'),
    encryptionKey: randomBytes(32), otpKey: randomBytes(32), timeoutMs: 500, apiKey: '',
  }, () => now);
  try {
    assert.equal(await verifier.processOne(), false);
    await store.write({ ...registration, emailVerification: true }, async (tx) => {
      await tx.insertUser(owner);
      await verifier.issue(tx, owner, 'synthetic-session');
    });
    assert.equal(await verifier.processOne(), true);
    now += 60_000;
    assert.equal(await verifier.processOne(), false);
    assert.equal(sends, 1);
  } finally { await verifier.close(); }
});

test('EmailJS sends only the selected template parameters', async () => {
  const bodies: unknown[] = [];
  const provider = new EmailJsProvider(settings, async (url, init) => {
    assert.equal(url, 'https://api.emailjs.com/api/v1.0/email/send');
    assert.equal(init?.method, 'POST');
    assert.equal(init?.redirect, 'error');
    bodies.push(JSON.parse(String(init?.body)));
    return new Response('OK');
  });
  const service = new EmailService(provider, 1000);
  await service.send(otp);
  const link = new URL('https://kanbot.example.test/invitations/view#fixture');
  await service.send(projectInvitationMessage(sender, recipient, link, {
    inviterName: 'Inviter', projectName: 'Project', role: 'member',
  }));
  const common = { service_id: settings.serviceId, user_id: settings.publicKey, accessToken: settings.privateKey };
  assert.deepEqual(bodies, [
    { ...common, template_id: settings.otpTemplateId, template_params: { email: recipient.email, otp: '029780' } },
    { ...common, template_id: settings.sharedTemplateId, template_params: {
      email: recipient.email, subject: "You've been invited to join a project on Kanbot",
      is_invitation: true, is_notification: false, inviter_name: 'Inviter', project_name: 'Project',
      role: 'Member', invitation_url: link.href,
    } },
  ]);
  for (const [type, title, body] of [
    ['task_assigned', 'Task Assigned', 'A task has been assigned to you.'],
    ['task_due_soon', 'Task Due Soon', 'A task assigned to you is due soon.'],
    ['task_overdue', 'Task Overdue', 'A task assigned to you is overdue.'],
    ['sprint_ending_soon', 'Sprint Ending Soon', 'A sprint is ending soon.'],
  ] as const) {
    await service.send({ ...otp, template: { kind: 'notification', type, url: link.origin } });
    assert.deepEqual(bodies.at(-1), {
      ...common, template_id: settings.sharedTemplateId, template_params: {
        email: recipient.email, subject: 'Kanbot - ' + title, is_invitation: false, is_notification: true,
        notification_title: title, notification_message: body, action_url: link.origin,
      },
    });
  }
});
test('EmailJS classifies response status without exposing body or retrying', async () => {
  for (const [status, outcome] of [[401, 'permanent'], [402, 'permanent'], [404, 'permanent'],
    [422, 'permanent'], [429, 'temporary'], [408, 'unknown'], [500, 'unknown'], [200, 'unknown']] as const) {
    let calls = 0;
    const service = new EmailService(new EmailJsProvider(settings, async () => {
      calls++;
      return new Response('private_fixture request details', { status });
    }), 1000);
    await assert.rejects(service.send(otp), (error) => error instanceof EmailDeliveryError &&
      error.outcome === outcome && !JSON.stringify(error).includes('private_fixture'));
    assert.equal(calls, 1);
  }
});
test('EmailJS network errors and timeout retain an unknown delivery outcome', async () => {
  const lost = new EmailService(new EmailJsProvider(settings, async () => { throw new Error('private_fixture'); }), 100);
  await assert.rejects(lost.send(otp), { outcome: 'unknown', message: 'Email delivery could not be confirmed.' });
  const timeout = new EmailService(new EmailJsProvider(settings, async (_, init) => new Promise((_, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new Error('Aborted')), { once: true });
  })), 100);
  await assert.rejects(timeout.send(otp), { outcome: 'unknown' });
});
