import type { PoolClient } from 'pg';
import type { RegistrationChallengeRow } from '../registration-challenge.js';

export const registrationUpdateColumns = [
  'token_hash', 'authorization_hash', 'authorized_at', 'sealed_token', 'issued_at', 'expires_at',
  'last_requested_at', 'issue_count', 'attempts', 'delivery_status', 'next_attempt_at', 'lease_until',
] as const satisfies readonly (keyof RegistrationChallengeRow)[];

export const registrationOtpColumns = [...registrationUpdateColumns, 'otp_failures'] as const;

export const registrationContextColumns = [...registrationOtpColumns, 'recovery_failed'] as const;

export async function grantRegistrationPrivileges(client: PoolClient, schema: string, appRole: string, profile: boolean | 'context' = false) {
  if (![schema, appRole].every((name) => /^[a-z_][a-z0-9_]{0,62}$/.test(name))) {
    throw new Error('Invalid PostgreSQL schema or application role.');
  }
  const updates = profile === 'context' ? registrationContextColumns : profile ? registrationOtpColumns : registrationUpdateColumns;
  await client.query(`
    REVOKE ALL ON "${schema}".registration_challenges FROM PUBLIC;
    GRANT SELECT, INSERT, UPDATE (${updates.join(', ')})
      ON "${schema}".registration_challenges TO "${appRole}";
  `);
}
