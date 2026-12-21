import { z } from 'zod';
import { StorageError, type WriteScope } from './storage.js';

const time = z.number().int().nonnegative();
const digest = z.string().regex(/^[0-9a-f]{64}$/).nullable();

export const emailVerificationRow = z.strictObject({
  otp_failures: z.number().int().min(0).max(5).nullish(),
  otp_requested_at: time.nullish(),
  otp_sends: z.number().int().min(1).max(3).nullish(),
  user_id: z.string().min(1),
  email: z.string().min(1),
  token_hash: digest,
  session_hash: digest,
  sealed_token: z.string().regex(/^[A-Za-z0-9_-]+$/).nullable(),
  issued_at: time,
  expires_at: time,
  verified_at: time.nullable(),
  window_start: time,
  issue_count: z.number().int().min(1).max(5),
  attempts: z.number().int().min(0).max(3),
  delivery_status: z.enum(['pending', 'sending', 'sent', 'failed', 'unknown', 'closed']),
  next_attempt_at: time,
  lease_until: time.nullable(),
}).refine((row) => {
  const otp = row.otp_failures != null;
  if (otp !== (row.otp_sends != null) || otp !== (row.otp_requested_at != null)) return false;
  if (row.otp_requested_at != null && (row.otp_requested_at < row.issued_at || row.otp_requested_at >= row.expires_at)) return false;
  const activeDelivery = row.delivery_status === 'pending' || row.delivery_status === 'sending';
  return row.expires_at === row.issued_at + (otp ? 600_000 : 3_600_000) && row.window_start <= row.issued_at &&
    row.next_attempt_at >= row.issued_at && (row.lease_until === null || row.lease_until > row.issued_at) &&
    (row.verified_at === null || row.verified_at >= row.issued_at && row.verified_at < row.expires_at) &&
    (row.token_hash === null) === (row.session_hash === null) &&
    (row.token_hash === null) === (row.delivery_status === 'closed') &&
    (row.verified_at === null || row.delivery_status === 'closed') &&
    (row.sealed_token !== null) === (otp ? row.delivery_status !== 'closed' : activeDelivery) &&
    (row.lease_until !== null) === (row.delivery_status === 'sending') &&
    (row.delivery_status !== 'sending' || row.attempts > 0);
});

export type EmailVerificationRow = z.infer<typeof emailVerificationRow>;

export function requireEmailWriteScope(scope: WriteScope, row: EmailVerificationRow) {
  if (scope.kind === 'email' && (scope.userId === undefined || scope.userId === row.user_id)) return;
  if (scope.kind === 'registration' && scope.emailVerification && scope.email === row.email) return;
  throw new StorageError('WRITE_SCOPE', 'Email verification requires its matching write scope.');
}

export function parseEmailVerification(input: unknown): EmailVerificationRow {
  const result = emailVerificationRow.safeParse(input);
  if (!result.success) throw new StorageError('INVALID_RELATION', 'Invalid email verification record.');
  return result.data;
}

export function emailWorkDue(row: EmailVerificationRow, now: number): boolean {
  return row.token_hash !== null && (row.expires_at <= now ||
    (row.delivery_status === 'pending' && row.next_attempt_at <= now) ||
    (row.delivery_status === 'sending' && row.lease_until !== null && row.lease_until <= now));
}
