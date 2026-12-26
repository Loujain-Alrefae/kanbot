import { isDormantInvitationDelivery, type InvitationDelivery } from '../db/project-team.js';
import type { ReadTx, Storage } from '../db/storage.js';
import { closedDelivery, inviteBinding, inviterEligible } from '../services/project-teams.js';
import { unseal } from './challenge-secrets.js';
import type { EmailConfig } from './config.js';
import { EmailOutbox } from './outbox.js';
import { EmailDeliveryError, type EmailService } from './provider.js';
import { projectInvitationMessage } from './templates.js';

export function createInvitationOutbox(storage: Storage, email: EmailService, config: EmailConfig, now = Date.now) {
  async function eligible(tx: ReadTx, row: InvitationDelivery) {
    const invitation = await tx.findInvitation(row.invitation_id);
    return invitation && invitation.status === 'pending' && invitation.expiresAt > now() &&
      invitation.projectId === row.project_id && invitation.tokenHash === row.token_hash &&
      await inviterEligible(tx, invitation) ? invitation : undefined;
  }
  return new EmailOutbox<InvitationDelivery>(storage, {
    due: (tx, now) => tx.findDueInvitationDelivery(now),
    find: (tx, row) => tx.findInvitationDelivery(row.invitation_id),
    save: async (tx, row) => {
      if (row.delivery_status === 'closed' && row.expires_at <= now()) {
        const invitation = await tx.findInvitation(row.invitation_id);
        if (invitation?.status === 'pending') await tx.resolveInvitation(row.project_id, row.invitation_id, {
          claimantId: invitation.claimantId, status: 'expired', resolvedAt: now(),
        });
      }
      await tx.saveInvitationDelivery(row);
    },
    scope: (row) => storage.read(async (tx) => {
      const project = await tx.findProject(row.project_id);
      return project && { kind: 'project', ownerId: project.userId, projectId: project.id };
    }),
    eligible: async (tx, row) => Boolean(await eligible(tx, row)),
    close: closedDelivery,
    recoverPending: isDormantInvitationDelivery,
    deliver: async (row) => {
      const context = await storage.read(async (tx) => {
        const invitation = await eligible(tx, row);
        if (!invitation) return;
        const project = await tx.findProject(invitation.projectId);
        if (!project) return;
        const inviter = await tx.findUserById(invitation.inviterId);
        return { invitation, project, inviterName: inviter?.name };
      }).catch(() => {
        // Hydrating the message failed before calling the provider.
        throw new EmailDeliveryError('temporary');
      });
      if (!context) throw new EmailDeliveryError('permanent');
      const { invitation, project, inviterName } = context;
      let token: string;
      try { token = unseal(row.sealed_token!, config.encryptionKey, inviteBinding(invitation)); }
      catch { throw new EmailDeliveryError('permanent'); }
      const link = new URL(config.publicUrl);
      link.pathname = link.pathname.replace(/\/$/, '') + '/invitations/view';
      link.hash = new URLSearchParams({ token }).toString();
      await email.send(projectInvitationMessage(config.sender, { email: invitation.email }, link,
        { projectName: project.name, inviterName, role: invitation.role }));
    },
  }, now);
}
