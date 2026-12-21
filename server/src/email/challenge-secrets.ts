import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';

export const secretPattern = /^[A-Za-z0-9_-]{43}$/;
export const otpTtl = 600_000;
export const otpMaxFailures = 5;
export const otpPattern = /^[0-9]{6}$/;
export const newOtp = () => String(randomInt(1_000_000)).padStart(6, '0');
export const otpDigest = (key: Buffer, binding: readonly (string | number)[], code: string) =>
  createHmac('sha256', key).update(JSON.stringify([...binding, code])).digest('hex');

export const newSecret = () => randomBytes(32).toString('base64url');
export const digest = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');

export function matches(expected: string | null, actual: string) {
  return expected !== null && timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(actual, 'hex'));
}

export function seal(token: string, key: Buffer, binding: string[]) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(JSON.stringify(binding)));
  const ciphertext = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString('base64url');
}

export function unseal(sealed: string, key: Buffer, binding: string[]) {
  const bytes = Buffer.from(sealed, 'base64url');
  const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
  decipher.setAAD(Buffer.from(JSON.stringify(binding)));
  decipher.setAuthTag(bytes.subarray(12, 28));
  return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8');
}
