import type { EmailJsSettings } from './emailjs.js';
import { z } from 'zod';
import type { EmailAddress } from './provider.js';

type Settings = Partial<Pick<NodeJS.ProcessEnv,
  'EMAIL_PROVIDER' | 'EMAIL_FROM_ADDRESS' | 'EMAIL_FROM_NAME' | 'APP_PUBLIC_URL' |
  'EMAIL_OUTBOX_KEY' | 'EMAIL_OTP_KEY' | 'EMAIL_TIMEOUT_MS' | 'BREVO_API_KEY' | 'EMAILJS_SERVICE_ID' | 'EMAILJS_PUBLIC_KEY' | 'EMAILJS_PRIVATE_KEY' |
  'EMAILJS_OTP_TEMPLATE_ID' | 'EMAILJS_SHARED_TEMPLATE_ID'>>;

export interface EmailConfig {
  provider: 'mock' | 'brevo' | 'emailjs';
  emailJs?: EmailJsSettings;
  sender: EmailAddress;
  publicUrl: URL;
  encryptionKey: Buffer;
  otpKey: Buffer;
  timeoutMs: number;
  apiKey: string;
}

export function readEmailConfig(settings: Settings, mode: 'development' | 'test' | 'production'): EmailConfig | undefined {
  const provider = settings.EMAIL_PROVIDER ?? 'off';
  if (provider === 'off') return undefined;
  if (provider !== 'mock' && provider !== 'brevo' && provider !== 'emailjs') throw new Error('EMAIL_PROVIDER must be off, mock, brevo or emailjs.');
  if (provider === 'mock' && mode === 'production') throw new Error('EMAIL_PROVIDER=mock is unavailable in production.');
  if (provider === 'brevo' && mode === 'test') throw new Error('Brevo networking is unavailable in test mode.');
  if (provider === 'emailjs' && mode === 'test') throw new Error('EmailJS networking is unavailable in test mode.');
  const address = z.email().safeParse(settings.EMAIL_FROM_ADDRESS);
  const name = (settings.EMAIL_FROM_NAME ?? 'Kanbot').trim();
  if (!address.success || !name || name.length > 100 || /[\r\n]/.test(name)) {
    throw new Error('Valid EMAIL_FROM_ADDRESS and EMAIL_FROM_NAME are required.');
  }
  let url: URL | undefined;
  try { url = new URL(settings.APP_PUBLIC_URL ?? ''); }
  catch { /* Report only the setting name below. */ }
  const loopback = url && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (!url || url.username || url.password || url.search || url.hash ||
      (url.protocol !== 'https:' && !(mode !== 'production' && loopback && url.protocol === 'http:'))) {
    throw new Error('APP_PUBLIC_URL must identify a trusted HTTPS app or a local HTTP app in development.');
  }
  const encoded = settings.EMAIL_OUTBOX_KEY ?? '';
  const encryptionKey = Buffer.from(encoded, 'base64url');
  if (encryptionKey.length !== 32 || encryptionKey.toString('base64url') !== encoded) {
    throw new Error('EMAIL_OUTBOX_KEY must be 32 random bytes encoded as unpadded base64url.');
  }
  const otpEncoded = settings.EMAIL_OTP_KEY ?? '';
  const otpKey = Buffer.from(otpEncoded, 'base64url');
  if (otpKey.length !== 32 || otpKey.toString('base64url') !== otpEncoded || otpKey.equals(encryptionKey)) {
    throw new Error('EMAIL_OTP_KEY must be an independent 32-byte random key encoded as unpadded base64url.');
  }
  const timeoutMs = Number(settings.EMAIL_TIMEOUT_MS ?? 10_000);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 30_000) {
    throw new Error('EMAIL_TIMEOUT_MS must be between 100 and 30000 milliseconds.');
  }
  const apiKey = settings.BREVO_API_KEY?.trim() ?? '';
  if (provider === 'brevo' && (!apiKey || /[\s\x00-\x1f\x7f]/.test(apiKey))) throw new Error('A valid BREVO_API_KEY is required.');
  function requireSetting(key: keyof Settings) {
    const value = settings[key]?.trim();
    if (!value || /[^\x21-\x7e]/.test(value)) throw new Error(`A valid ${key} is required.`);
    return value;
  }
  const emailJs = provider === 'emailjs' ? {
    serviceId: requireSetting('EMAILJS_SERVICE_ID'), publicKey: requireSetting('EMAILJS_PUBLIC_KEY'),
    privateKey: requireSetting('EMAILJS_PRIVATE_KEY'), otpTemplateId: requireSetting('EMAILJS_OTP_TEMPLATE_ID'),
    sharedTemplateId: requireSetting('EMAILJS_SHARED_TEMPLATE_ID'),
  } : undefined;
  if (emailJs && emailJs.otpTemplateId === emailJs.sharedTemplateId) throw new Error('EmailJS requires distinct OTP and shared templates.');
  return { provider, emailJs, sender: { email: address.data, name }, publicUrl: url, encryptionKey, otpKey, timeoutMs, apiKey };
}
