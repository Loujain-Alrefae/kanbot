import { randomUUID } from 'node:crypto';
import { invitationTtl, type InvitationDelivery, type InvitedRole, type ProjectInvitation } from '../db/project-team.js';
import { normalizeEmail } from '../db/registration-challenge.js';
import type { ReadTx, Storage, WriteTx } from '../db/storage.js';
import type { ProjectInvitationView, ProjectMemberView } from '../types/api.js';
import { AppError, conflict, notFound } from '../lib/errors.js';
import { digest, newSecret, seal } from '../email/challenge-secrets.js';
import { forbidden, projectRoleFor, requireProjectPermission, verifiedEmail, writeAuthorizedProject } from './project-authorization.js';

export function invitationView(row: ProjectInvitation, now: number): ProjectInvitationView {
  const status = row.status === 'pending' && row.expiresAt <= now ? 'expired' : row.status;
  return { id: row.id, projectId: row.projectId, email: row.email, role: row.role, inviterId: row.inviterId,
    status, createdAt: new Date(row.createdAt).toISOString(), expiresAt: new Date(row.expiresAt).toISOString(),
    resolvedAt: row.resolvedAt === null ? null : new Date(row.resolvedAt).toISOString() };
}

export function inviteBinding(row: Pick<ProjectInvitation, 'projectId' | 'id' | 'tokenHash'>) {
  return ['kanbot-project-invitation', row.projectId, row.id, row.tokenHash];
}

export async function inviterEligible(tx: ReadTx, row: ProjectInvitation) {
  const role = await projectRoleFor(tx, row.inviterId, row.projectId);
  return (role === 'owner' || role === 'admin' && row.role === 'member') && Boolean(await verifiedEmail(tx, row.inviterId));
}

export function closedDelivery(row: InvitationDelivery): InvitationDelivery {
  return { ...row, token_hash: null, delivery_status: 'closed', sealed_token: null, lease_until: null };
}

async function endInvitation(tx: WriteTx, row: ProjectInvitation,
  status: Exclude<ProjectInvitation['status'], 'pending'>, now: number) {
  const patch = { claimantId: row.claimantId, status, resolvedAt: now };
  await tx.resolveInvitation(row.projectId, row.id, patch);
  const delivery = await tx.findInvitationDelivery(row.id);
  if (delivery?.token_hash) await tx.saveInvitationDelivery(closedDelivery(delivery));
  return { ...row, ...patch };
}

function pending(row: ProjectInvitation, now: number) {
  return row.status === 'pending' && row.expiresAt > now;
}

function managesInvitation(actor: string, role: string, row: ProjectInvitation) {
  return role === 'owner' || role === 'admin' && row.inviterId === actor && row.role === 'member';
}

async function checkedRecipient(tx: ReadTx, actor: string) {
  const email = await verifiedEmail(tx, actor);
  if (!email) throw forbidden('Verify your email before using invitations.');
  return normalizeEmail(email);
}

export class ProjectTeams {
  constructor(private readonly storage: Storage, private readonly key?: Buffer, private readonly now = Date.now, private readonly notifications = false) {}

  listMembers(actor: string, projectId: string) {
    return this.storage.read(async (tx) => {
      await requireProjectPermission(tx, actor, projectId, 'read');
      const views: ProjectMemberView[] = [];
      for (const row of await tx.listProjectMembers(projectId)) {
        const user = await tx.findUserById(row.userId);
        if (user) views.push({ userId: user.id, name: user.name, role: row.role, joinedAt: row.joinedAt });
      }
      return views;
    });
  }

  changeRole(actor: string, projectId: string, userId: string, role: InvitedRole) {
    return writeAuthorizedProject(this.storage, actor, projectId, 'manageTeam', async (tx, access) => {
      if (access.role !== 'owner') throw forbidden();
      const member = await tx.findProjectMember(projectId, userId);
      if (!member) throw notFound('Member');
      if (member.role === 'owner') throw forbidden();
      await tx.setProjectMemberRole(projectId, userId, role);
      await this.invalidateInviter(tx, projectId, userId);
      return { userId, role };
    });
  }

  removeMember(actor: string, projectId: string, userId: string) {
    return writeAuthorizedProject(this.storage, actor, projectId, 'manageTeam', async (tx, access) => {
      const member = await tx.findProjectMember(projectId, userId);
      if (!member) throw notFound('Member');
      if (member.role === 'owner' || access.role === 'admin' && member.role !== 'member') throw forbidden();
      await tx.removeProjectMember(projectId, userId);
      await this.invalidateInviter(tx, projectId, userId);
    });
  }

  private async invalidateInviter(tx: WriteTx, projectId: string, inviterId: string) {
    const now = this.now();
    for (const row of await tx.listProjectInvitations(projectId)) {
      if (row.inviterId === inviterId && row.status === 'pending' && !await inviterEligible(tx, row)) {
        await endInvitation(tx, row, row.expiresAt <= now ? 'expired' : 'revoked', now);
      }
    }
  }

  listInvitations(actor: string, projectId: string) {
    return this.storage.read(async (tx) => {
      const { role } = await requireProjectPermission(tx, actor, projectId, 'manageTeam');
      return (await tx.listProjectInvitations(projectId)).filter((row) => managesInvitation(actor, role, row))
        .map((row) => invitationView(row, this.now()));
    });
  }

  async invite(actor: string, projectId: string, email: string, role: InvitedRole) {
    const row = await writeAuthorizedProject(this.storage, actor, projectId, 'manageTeam', async (tx, access) => {
      if (access.role === 'admin' && role !== 'member') throw forbidden();
      if (!this.key) throw new AppError(503, 'EMAIL_UNAVAILABLE', 'Invitation email delivery is unavailable.');
      for (const member of await tx.listProjectMembers(projectId)) {
        const user = await tx.findUserById(member.userId);
        if (user && normalizeEmail(user.email) === email) throw conflict('An invitation cannot be created for this address.');
      }
      const now = this.now();
      for (const row of await tx.listProjectInvitations(projectId)) {
        if (row.email !== email || row.status !== 'pending') continue;
        if (pending(row, now)) throw conflict('An invitation cannot be created for this address.');
        await endInvitation(tx, row, 'expired', now);
      }
      const token = newSecret();
      const row = { id: randomUUID(), projectId, email, role, inviterId: actor, claimantId: null, status: 'pending',
        tokenHash: digest(token), createdAt: now, expiresAt: now + invitationTtl, resolvedAt: null } satisfies ProjectInvitation;
      await tx.insertInvitation(row);
      // Persist runnable work with the invitation. Workers only claim rows visible in storage.
      await tx.saveInvitationDelivery({ invitation_id: row.id, project_id: projectId, token_hash: row.tokenHash,
        sealed_token: seal(token, this.key, inviteBinding(row)), delivery_status: 'pending', attempts: 0,
        lease_until: null, expires_at: row.expiresAt, next_attempt_at: now });
      return row;
    });
    return invitationView(row, this.now());
  }

  revoke(actor: string, projectId: string, id: string) {
    return writeAuthorizedProject(this.storage, actor, projectId, 'manageTeam', async (tx, { role }) => {
      const row = await tx.findInvitation(id);
      if (!row || row.projectId !== projectId || !managesInvitation(actor, role, row)) throw notFound('Invitation');
      const now = this.now();
      if (!pending(row, now)) throw conflict('The invitation is no longer available.');
      const result = await endInvitation(tx, row, 'revoked', now);
      return invitationView(result, now);
    });
  }

  async claim(actor: string, token: string) {
    const hash = digest(token);
    const target = await this.storage.read(async (tx) => {
      const email = await checkedRecipient(tx, actor);
      const row = await tx.findInvitationByHash(hash);
      const project = row?.email === email && await tx.findProject(row.projectId);
      if (!row || !project) throw notFound('Invitation');
      return { id: row.id, project };
    });
    return this.storage.write({ kind: 'project', ownerId: target.project.userId, projectId: target.project.id }, async (tx) => {
      const row = await tx.findInvitation(target.id);
      const email = await checkedRecipient(tx, actor);
      const now = this.now();
      const project = await tx.findProject(target.project.id);
      if (!row || !project || row.projectId !== project.id || row.email !== email || row.tokenHash !== hash || !pending(row, now) ||
          row.claimantId !== null && row.claimantId !== actor || !await inviterEligible(tx, row)) throw notFound('Invitation');
      if (row.claimantId === null) {
        await tx.resolveInvitation(row.projectId, row.id, { claimantId: actor, status: 'pending', resolvedAt: null });
        if (this.notifications) await tx.insertNotification({ id: randomUUID(), user_id: actor, project_id: row.projectId,
          todo_id: null, sprint_id: null, invitation_id: row.id, type: 'project_invitation', event_key: row.id, created_at: now, read_at: null });
      }
      return { ...invitationView(row, now), projectName: project.name };
    });
  }

  mine(actor: string) {
    return this.storage.read(async (tx) => {
      const email = await checkedRecipient(tx, actor);
      const now = this.now();
      const result = [];
      for (const row of await tx.listClaimedInvitations(actor)) {
        if (row.email !== email || !pending(row, now) || !await inviterEligible(tx, row)) continue;
        const project = await tx.findProject(row.projectId);
        if (project) result.push({ ...invitationView(row, now), projectName: project.name });
      }
      return result;
    });
  }

  async respond(actor: string, id: string, status: 'accepted' | 'declined') {
    const project = await this.storage.read(async (tx) => {
      const email = await checkedRecipient(tx, actor);
      const row = await tx.findInvitation(id);
      const project = row?.claimantId === actor && row.email === email && await tx.findProject(row.projectId);
      if (!project) throw notFound('Invitation');
      return project;
    });
    return this.storage.write({ kind: 'project', ownerId: project.userId, projectId: project.id }, async (tx) => {
      const email = await checkedRecipient(tx, actor);
      const row = await tx.findInvitation(id);
      if (!row || row.projectId !== project.id || row.claimantId !== actor || row.email !== email) throw notFound('Invitation');
      const now = this.now();
      if (!pending(row, now) || status === 'accepted' && !await inviterEligible(tx, row)) {
        throw conflict('The invitation is no longer available.');
      }
      if (status === 'accepted') {
        if (await tx.findProjectMember(project.id, actor)) throw conflict('You are already a project member.');
        await tx.addProjectMember({ projectId: project.id, userId: actor, role: row.role, joinedAt: new Date(now).toISOString() });
      }
      return invitationView(await endInvitation(tx, row, status, now), now);
    });
  }
}
