import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RequestListener } from 'node:http';
import { readEmailConfig } from '../../email/config.js';
import type { MockEmailProvider } from '../../email/provider.js';

function secret(value: string | undefined) {
  const decoded = Buffer.from(value ?? '', 'base64url');
  if (decoded.length !== 32 || decoded.toString('base64url') !== value) {
    throw new Error('NEON_STAGING_M009_SECRET_REQUIRED');
  }
  return decoded;
}

export function readNeon009RuntimeSettings(settings = process.env, now = Date.now()) {
  const origin = settings.NEON_M009_CLIENT_ORIGIN ?? 'http://localhost:5173';
  const port = Number(settings.NEON_M009_HTTP_PORT ?? '4000');
  if (!/^http:\/\/(?:localhost|127\.0\.0\.1):[1-9][0-9]{0,4}$/.test(origin) ||
      !Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error('NEON_STAGING_M009_HTTP_SETTINGS');
  }
  const inboxKey = secret(settings.NEON_M009_INBOX_KEY);
  const email = readEmailConfig({
    EMAIL_PROVIDER: 'mock',
    EMAIL_FROM_ADDRESS: 'kanbot@example.test',
    APP_PUBLIC_URL: origin,
    EMAIL_OUTBOX_KEY: settings.NEON_M009_OUTBOX_KEY,
    EMAIL_OTP_KEY: settings.NEON_M009_OTP_KEY,
  }, 'test');
  if (!email || email.provider !== 'mock' || inboxKey.equals(email.encryptionKey) || inboxKey.equals(email.otpKey)) {
    throw new Error('NEON_STAGING_M009_MOCK_EMAIL_REQUIRED');
  }
  const from = settings.NEON_M009_REMINDERS_FROM;
  const taskId = settings.NEON_M009_REMINDER_TASK_ID;
  const utcDay = new Date(now).toISOString().slice(0, 10);
  const midnight = utcDay + 'T00:00:00Z';
  if ((from !== undefined || taskId !== undefined) &&
      (from !== midnight || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(taskId ?? ''))) {
    throw new Error('NEON_STAGING_M009_REMINDER_SETTINGS');
  }
  const reminderTest = from !== undefined && taskId ? { taskId, utcDay, beginning: Date.parse(midnight) } : undefined;
  return { origin, port, email, inboxKey, reminderTest };
}

/** Run before importing modules that evaluate the shared application environment. */
export function isolateNeon009Process(settings: NodeJS.ProcessEnv, origin: string) {
  for (const key of Object.keys(settings)) {
    if (/^(?:DOTENV|AI_|EMAIL|BREVO_|APP_PUBLIC_URL$|DATABASE_URL$|POSTGRES_SCHEMA$|STORAGE$|DATA_FILE$|JWT_|TASK_|PROJECT_TEAMS$|USER_PROFILE$|PORT$)/i.test(key)) {
      delete settings[key];
    }
  }
  Object.assign(settings, {
    NODE_ENV: 'test',
    AI_API_KEY: '',
    CLIENT_ORIGIN: origin,
    STORAGE: 'postgres',
    JWT_SECRET: randomBytes(32).toString('base64url'),
    DOTENV_CONFIG_PATH: join(tmpdir(), 'kanbot-m009-' + randomUUID() + '.env'),
    DOTENV_CONFIG_OVERRIDE: 'false',
  });
}

export function withNeon009Inbox(app: RequestListener, provider: MockEmailProvider, key: Buffer): RequestListener {
  const expected = Buffer.from('Bearer ' + key.toString('base64url'));
  return (req, res) => {
    if (req.url !== '/__kanbot_m009/inbox') {
      app(req, res);
      return;
    }
    const actual = Buffer.from(req.headers.authorization ?? '');
    if (req.method !== 'GET' || actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      res.writeHead(404, { 'Cache-Control': 'no-store' }).end();
      return;
    }
    const messages = provider.messages.filter(({ recipient }) => recipient.email.toLowerCase().endsWith('.test'));
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff' }).end(JSON.stringify(messages.map(({ recipient, subject, text }) =>
      ({ recipient: recipient.email, subject, text }))));
  };
}
