import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import type { Request, Response as ExpressResponse } from 'express';
import { readEmailConfig } from '../email/config.js';
import { BrevoEmailProvider, EmailDeliveryError, EmailService } from '../email/provider.js';
import { verificationMessage } from '../email/templates.js';
import { requestLogger } from '../middleware/requestLogger.js';

const message = verificationMessage({ email: 'kanbot@example.test', name: 'Kanbot' },
  { email: 'receiver@example.test' },
  '012345', 'account');

test('email configuration selects an explicit provider and validates startup settings', () => {
  const settings = { EMAIL_OTP_KEY: randomBytes(32).toString('base64url'), EMAIL_OUTBOX_KEY: randomBytes(32).toString('base64url'), EMAIL_PROVIDER: 'mock',
    EMAIL_FROM_ADDRESS: 'kanbot@example.test', APP_PUBLIC_URL: 'http://localhost:5173' };
  assert.equal(readEmailConfig({}, 'production'), undefined);
  assert.equal(readEmailConfig(settings, 'development')?.provider, 'mock');
  assert.throws(() => readEmailConfig(settings, 'production'), /unavailable/);
  assert.throws(() => readEmailConfig({ ...settings, APP_PUBLIC_URL: 'http://untrusted.example.test' }, 'test'), /APP_PUBLIC_URL/);
  assert.throws(() => readEmailConfig({ ...settings, APP_PUBLIC_URL: 'https://x:y@example.test' }, 'test'), /APP_PUBLIC_URL/);
  assert.throws(() => readEmailConfig({ ...settings, EMAIL_OTP_KEY: settings.EMAIL_OUTBOX_KEY }, 'test'), /EMAIL_OTP_KEY/);
  assert.throws(() => readEmailConfig({ ...settings, EMAIL_OUTBOX_KEY: 'synthetic' }, 'test'), /EMAIL_OUTBOX_KEY/);
  assert.throws(() => readEmailConfig({ ...settings, EMAIL_PROVIDER: 'brevo' }, 'development'), /BREVO_API_KEY/);
  assert.throws(() => readEmailConfig({ ...settings, EMAIL_PROVIDER: 'brevo', BREVO_API_KEY: 'fake' }, 'test'), /unavailable/);
});

test('verification template preserves initial zeroes and provides HTML and plain text', () => {
  assert.match(message.html, /012345/);
  assert.match(message.html, /Verification code/);
  assert.match(message.text, /10 minutes/);
  assert.match(message.text, /ignore this email/);
});

test('verification request logs omit query strings on both valid and mis-cased paths', (t) => {
  const log = t.mock.method(console, 'log', () => {});
  const path = '/API/Auth/Email-Verification/Confirm';
  const response = Object.assign(new EventEmitter(), { statusCode: 400 });
  requestLogger({ path, method: 'POST', originalUrl: `${path}?token=private-value` } as Request,
    response as unknown as ExpressResponse, () => {});
  response.emit('finish');
  assert.equal(log.mock.callCount(), 1);
  assert.match(String(log.mock.calls[0]?.arguments[0]), /Email-Verification\/Confirm/);
  assert.doesNotMatch(String(log.mock.calls[0]?.arguments[0]), /private-value|\?token/);
});

test('Brevo posts both content variants to the pinned HTTPS endpoint', async () => {
  let requests = 0;
  const request: typeof fetch = async (url, options) => {
    requests++;
    assert.equal(url, 'https://api.brevo.com/v3/smtp/email');
    assert.equal(options?.redirect, 'error');
    assert.equal(new Headers(options?.headers).get('api-key'), 'test-key');
    assert.deepEqual(JSON.parse(String(options?.body)), {
      sender: message.sender, to: [message.recipient], subject: message.subject,
      htmlContent: message.html, textContent: message.text,
    });
    return Response.json({ messageId: '<synthetic>' }, { status: 201 });
  };
  await new EmailService(new BrevoEmailProvider('test-key', request), 100).send(message);
  assert.equal(requests, 1);
});

for (const [status, outcome] of [[400, 'permanent'], [401, 'permanent'], [403, 'permanent'],
  [422, 'permanent'], [429, 'temporary'], [408, 'unknown'], [500, 'unknown'], [503, 'unknown']] as const) {
  test(`Brevo HTTP ${status} becomes ${outcome} without exposing provider response`, async () => {
    const request: typeof fetch = async () => new Response('private response body', { status });
    await assert.rejects(new EmailService(new BrevoEmailProvider('test-key', request), 100).send(message),
      { outcome, message: 'Email delivery could not be confirmed.' });
  });
}

test('Brevo treats malformed success, disconnected transport and timeout as unknown', async () => {
  const transports: (typeof fetch)[] = [
    async () => Response.json({}, { status: 201 }),
    async () => new Response('{invalid', { status: 201 }),
    async () => { throw new Error('private request details'); },
    async (_url, options) => new Promise((_resolve, reject) => {
      options?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    }),
  ];
  for (const transport of transports) {
    await assert.rejects(new EmailService(new BrevoEmailProvider('test-key', transport), 20).send(message),
      (error: unknown) => error instanceof EmailDeliveryError && error.outcome === 'unknown');
  }
});
