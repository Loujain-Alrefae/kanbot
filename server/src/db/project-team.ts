import { z } from 'zod';
import { normalizeEmail } from './registration-challenge.js';

export const projectRole = z.enum(['owner', 'admin', 'member']);
export const invitedRole = z.enum(['admin', 'member']);
const id = z.string().min(1);
const time = z.number().int().nonnegative();
export const invitationTtl = 168 * 60 * 60_000;
export const memberRow = z.strictObject({
  projectId: id, userId: id, role: projectRole, revision: id.optional(), joinedAt: z.iso.datetime({ offset: true }),
});
export const invitationRow = z.strictObject({
  id, projectId: id, email: z.email().max(254).refine((value) => normalizeEmail(value) === value),
  role: invitedRole, inviterId: id, claimantId: id.nullable(), tokenHash: z.string().regex(/^[0-9a-f]{64}$/),
  status: z.enum(['pending', 'accepted', 'declined', 'revoked', 'expired']),
  createdAt: time, expiresAt: time, resolvedAt: time.nullable(),
}).refine((row) => row.expiresAt === row.createdAt + invitationTtl &&
  (row.status === 'pending') === (row.resolvedAt === null) &&
  (row.resolvedAt === null || row.resolvedAt >= row.createdAt) &&
  (row.status !== 'expired' || row.resolvedAt! >= row.expiresAt) &&
  (!['accepted', 'declined'].includes(row.status) || row.claimantId !== null && row.resolvedAt! < row.expiresAt));

export const invitationDeliveryRow = z.strictObject({
  invitation_id: id, project_id: id, expires_at: time,
  token_hash: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
  sealed_token: z.string().regex(/^[A-Za-z0-9_-]+$/).nullable(),
  delivery_status: z.enum(['pending', 'sending', 'sent', 'failed', 'unknown', 'closed']),
  next_attempt_at: time, lease_until: time.nullable(), attempts: z.number().int().min(0).max(3),
}).refine((row) => (row.lease_until !== null) === (row.delivery_status === 'sending') &&
  (row.delivery_status !== 'sending' || row.attempts > 0) &&
  (row.token_hash !== null) === (row.delivery_status !== 'closed') &&
  (row.sealed_token !== null) === ['pending', 'sending'].includes(row.delivery_status));

export type ProjectRole = z.infer<typeof projectRole>;
export type InvitedRole = z.infer<typeof invitedRole>;
export type ProjectMember = z.infer<typeof memberRow>;
export type ProjectInvitation = z.infer<typeof invitationRow>;
export type InvitationDelivery = z.infer<typeof invitationDeliveryRow>;
export type InvitationResolution = Pick<ProjectInvitation, 'claimantId' | 'status' | 'resolvedAt'>;

export function isDormantInvitationDelivery(row: InvitationDelivery) {
  // M3.2 saved the invitation's expiry as a placeholder before its separate admission write.
  return row.delivery_status === 'pending' && row.attempts === 0 && row.next_attempt_at === row.expires_at;
}

export function invitationWorkDue(row: InvitationDelivery, now: number) {
  return row.token_hash !== null && (row.expires_at <= now ||
    (row.delivery_status === 'pending' && (row.next_attempt_at <= now || isDormantInvitationDelivery(row))) ||
    (row.delivery_status === 'sending' && row.lease_until !== null && row.lease_until <= now));
}
