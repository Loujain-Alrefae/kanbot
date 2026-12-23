import type { ProjectRole } from './project-team.js';

export function canChangeAssignee(role: ProjectRole, actorId: string, previous: string | null, next: string | null) {
  if (role === 'owner' || role === 'admin') return true;
  return (previous === null && next === actorId) || (previous === actorId && next === null) ||
    (previous === actorId && next === actorId);
}
