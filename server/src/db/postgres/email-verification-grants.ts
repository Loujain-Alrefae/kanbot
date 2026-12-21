import type { PoolClient } from 'pg';
import type { EmailVerificationRow } from '../email-verification.js';

export const verificationUpdateColumns = [
  'token_hash', 'session_hash', 'sealed_token', 'issued_at', 'expires_at', 'verified_at', 'window_start',
  'issue_count', 'attempts', 'delivery_status', 'next_attempt_at', 'lease_until',
] as const satisfies readonly (keyof EmailVerificationRow)[];

export const verificationOtpColumns = [...verificationUpdateColumns, 'otp_failures', 'otp_sends', 'otp_requested_at'] as const;

export async function grantEmailVerificationPrivileges(client: PoolClient, schema: string, appRole: string, otp = false) {
  if (![schema, appRole].every((name) => /^[a-z_][a-z0-9_]{0,62}$/.test(name))) {
    throw new Error('Invalid PostgreSQL schema or application role.');
  }
  await client.query(`
    REVOKE ALL ON "${schema}".email_verifications FROM PUBLIC;
    GRANT SELECT, INSERT, UPDATE (${(otp ? verificationOtpColumns : verificationUpdateColumns).join(', ')})
      ON "${schema}".email_verifications TO "${appRole}";
  `);
}
