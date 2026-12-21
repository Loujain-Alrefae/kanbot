import { z } from 'zod';
import { StorageError, type WriteScope } from './storage.js';

const time = z.number().int().nonnegative();
const hash = z.string().regex(/^[0-9a-f]{64}$/).nullable();
export const registrationChallengeTtl = 15 * 60_000;
export const registrationAuthorizationTtl = 10 * 60_000;
export const registrationWindow = 60 * 60_000;
export const normalizeEmail = (value: string) => value.trim().toLowerCase();

export const registrationChallengeRow = z.strictObject({
  recovery_failed: z.boolean().nullish(),
  otp_failures: z.number().int().min(0).max(5).nullish(),
  email: z.email().max(254).refine((email) => email === normalizeEmail(email)),
  token_hash: hash,
  authorization_hash: hash,
  authorized_at: time.nullable(),
  sealed_token: z.string().regex(/^[A-Za-z0-9_-]+$/).nullable(),
  issued_at: time,
  expires_at: time,
  last_requested_at: time,
  issue_count: z.number().int().min(1).max(3),
  attempts: z.number().int().min(0).max(3),
  delivery_status: z.enum(['pending', 'sending', 'sent', 'failed', 'unknown', 'closed']),
  next_attempt_at: time,
  lease_until: time.nullable(),
}).refine((row) => {
  if (row.recovery_failed != null && (row.otp_failures == null ||
      row.otp_failures - Number(row.recovery_failed) < 0 || row.otp_failures - Number(row.recovery_failed) > 4)) return false;
  const open = row.delivery_status !== 'closed';
  return row.expires_at === row.issued_at + (row.otp_failures == null ? registrationChallengeTtl : 600_000) &&
    row.issued_at <= row.last_requested_at &&
    row.next_attempt_at >= row.last_requested_at &&
    (row.lease_until === null || row.lease_until > row.last_requested_at) &&
    (row.token_hash !== null) === open && (row.sealed_token !== null) === open &&
    (row.authorization_hash === null) === (row.authorized_at === null) &&
    (row.authorized_at === null || !open && row.authorized_at >= row.issued_at && row.authorized_at < row.expires_at) &&
    (row.lease_until !== null) === (row.delivery_status === 'sending') &&
    (row.delivery_status !== 'sending' || row.attempts > 0);
});

export type RegistrationChallengeRow = z.infer<typeof registrationChallengeRow>;

export function parseRegistrationChallenge(input: unknown) {
  const result = registrationChallengeRow.safeParse(input);
  if (!result.success) throw new StorageError('INVALID_RELATION', 'Invalid registration challenge.');
  return result.data;
}

export function requireRegistrationScope(scope: WriteScope, email: string) {
  if (scope.kind !== 'registration' || !scope.emailRegistration || scope.email !== email) {
    throw new StorageError('WRITE_SCOPE', 'Registration challenges require their matching write scope.');
  }
}

export function registrationWorkDue(row: RegistrationChallengeRow, now: number) {
  return row.token_hash !== null && (row.expires_at <= now ||
    row.delivery_status === 'pending' && row.next_attempt_at <= now ||
    row.delivery_status === 'sending' && row.lease_until !== null && row.lease_until <= now);
}
