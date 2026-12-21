import type { ProjectRole } from '../db/project-team.js';
import type { ReadTx, Storage, WriteTx } from '../db/storage.js';
import { AppError, notFound } from '../lib/errors.js';

const common = ['read', 'editTodo', 'aiChat', 'aiGenerate', 'aiEstimate', 'aiStandup'] as const;
const lead = [...common, 'deleteTodo', 'sprint', 'editProject', 'aiPlan', 'aiSummary', 'manageTeam'] as const;
const permissions = {
  owner: [...lead, 'manageProject'],
  admin: lead,
  member: common,
} as const;

export type ProjectPermission = typeof permissions.owner[number];

export function forbidden(message = 'You do not have permission for this operation.') {
  return new AppError(403, 'FORBIDDEN', message);
}

export async function verifiedEmail(tx: ReadTx, actorId: string) {
  const account = await tx.findUserById(actorId);
  if (!account) return;
  const proof = await tx.findEmailVerification(actorId);
  return proof?.email === account.email && proof.verified_at !== null ? account.email : undefined;
}

export async function projectRoleFor(tx: ReadTx, actorId: string, projectId: string): Promise<ProjectRole | undefined> {
  const role = (await tx.findProjectMember(projectId, actorId))?.role;
  if (role === 'owner') return role;
  if (role && await verifiedEmail(tx, actorId)) return role;
}

export async function requireProjectPermission(tx: ReadTx, actorId: string,
  projectId: string | string[] | undefined, permission: ProjectPermission, resource = 'Project') {
  if (typeof projectId !== 'string') throw notFound(resource);
  const project = await tx.findProject(projectId);
  const member = project && await tx.findProjectMember(projectId, actorId);
  if (!project || !member) throw notFound(resource);
  const { role } = member;
  const checkEmail = role !== 'owner' || permission === 'manageTeam';
  const verified = checkEmail && await verifiedEmail(tx, actorId);
  if (role !== 'owner' && !verified) throw notFound(resource);
  const allowed: readonly ProjectPermission[] = permissions[role];
  if (!allowed.includes(permission)) throw forbidden();
  if (permission === 'manageTeam' && !verified) {
    throw forbidden('Verify your email before managing the project team.');
  }
  const authorizationVersion = role === 'owner' ? 'owner' : JSON.stringify([role, member.joinedAt, member.revision]);
  return { project, role, authorizationVersion };
}

export async function writeAuthorizedProject<T>(storage: Storage, actorId: string, projectId: string,
  permission: ProjectPermission, run: (tx: WriteTx, access: Awaited<ReturnType<typeof requireProjectPermission>>) => Promise<T>,
  resource = 'Project') {
  // Resolve the actual owner only for the existing storage scope. Authority is re-read under the project lock.
  const ownerId = await storage.read(async (tx) => (await tx.findProject(projectId))?.userId);
  if (!ownerId) throw notFound(resource);
  const kind = permission === 'manageProject' ? 'owner' : 'project';
  return storage.write({ kind, ownerId, projectId }, async (tx) => {
    const access = await requireProjectPermission(tx, actorId, projectId, permission, resource);
    if (access.project.userId !== ownerId) throw notFound(resource);
    return run(tx, access);
  });
}
