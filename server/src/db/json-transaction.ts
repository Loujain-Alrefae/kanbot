import { randomUUID } from 'node:crypto';
import { invitationDeliveryRow, invitationRow, invitationWorkDue, memberRow, type ProjectMember } from './project-team.js';
import type { JsonData as Data, ProjectRecord, SprintRecord, TodoRecord } from './records.js';
import { StorageError, type ReadTx, type WriteScope, type WriteTx } from './storage.js';
import { assertStorageText } from './storage-text.js';
import { normalizeEmail, parseRegistrationChallenge, registrationWorkDue, requireRegistrationScope } from './registration-challenge.js';
import { emailWorkDue, parseEmailVerification, requireEmailWriteScope } from './email-verification.js';

import { defaultPreferences, notificationDeliveryRow, notificationRow, preferenceSchema, type ReminderCandidate } from "./notifications.js";

const projectFields = ['name', 'key', 'description', 'nextTodoNumber', 'nextSprintNumber', 'updatedAt'] as const;
const sprintFields = ['name', 'goal', 'startDate', 'endDate', 'status', 'startedAt', 'completedAt', 'completedStats', 'summary', 'updatedAt'] as const;
const todoFields = ['sprintId', 'title', 'description', 'type', 'status', 'priority', 'storyPoints', 'labels', 'dueDate', 'assigneeId', 'updatedAt', 'completedAt'] as const;
const sprintRank = { active: 0, planned: 1, completed: 2 };

function applyPatch<T, K extends keyof T>(target: T, patch: Partial<Pick<T, K>>, keys: readonly K[]) {
  for (const key of keys) {
    const value = patch[key];
    if (value !== undefined) target[key] = structuredClone(value);
  }
}

function insert<T extends { id: string }>(rows: T[], record: T) {
  if (rows.some((row) => row.id === record.id)) throw new StorageError('DUPLICATE_ID', 'Record ID is already in use.');
  rows.push(structuredClone(record));
}

function remove<T extends { id: string }>(rows: T[], id: string) {
  const index = rows.findIndex((row) => row.id === id);
  if (index < 0) return false;
  rows.splice(index, 1);
  return true;
}

type Perform = <T>(operation: () => T) => Promise<T>;

function members(data: Data): ProjectMember[] {
  return data.projectMembers ?? data.projects.map(({ id, userId, createdAt }) => ({ projectId: id, userId, joinedAt: createdAt, role: 'owner' as const }));
}

function visibleNotifications(data: Data, userId: string, now: number) {
  const account = data.users.find((user) => user.id === userId);
  const verified = account && data.emailVerifications?.some((proof) => proof.user_id === userId && proof.email === account.email && proof.verified_at !== null);
  const projects = new Set(members(data).filter((row) => row.userId === userId && (row.role === "owner" || verified)).map((row) => row.projectId));
  const claimant = data.users.find((user) => user.id === userId);
  const pending = new Set((data.projectInvitations ?? []).filter((row) => {
    if (row.claimantId !== userId || row.status !== 'pending' || row.expiresAt <= now ||
        !claimant || normalizeEmail(claimant.email) !== row.email) return false;
    const inviter = data.users.find((user) => user.id === row.inviterId);
    const role = members(data).find((member) => member.projectId === row.projectId && member.userId === row.inviterId)?.role;
    return inviter && (role === 'owner' || role === 'admin' && row.role === 'member') &&
      data.emailVerifications?.some((proof) => proof.user_id === inviter.id && proof.email === inviter.email && proof.verified_at !== null);
  }).map((row) => row.id));
  const todos = new Set(data.todos.map((todo) => todo.id));
  const sprints = new Set(data.sprints.map((sprint) => sprint.id));
  return (data.notifications ?? []).filter((row) => row.user_id === userId &&
    (row.invitation_id !== null ? pending.has(row.invitation_id) : projects.has(row.project_id)) &&
    (row.todo_id === null || todos.has(row.todo_id)) && (row.sprint_id === null || sprints.has(row.sprint_id)));
}

const reminderOffsets = new WeakMap<Data, { task: number; sprint: number }>();

function readOperations(data: Data, perform: Perform): ReadTx {
  function read<T>(params: unknown, lookup: () => T) {
    return perform(() => {
      assertStorageText(params);
      return structuredClone(lookup());
    });
  }
  const ownedProject = (ownerId: string, projectId: string) =>
    data.projects.find((project) => project.id === projectId && project.userId === ownerId);

  return {
    findProject: (id) => read(id, () => data.projects.find((row) => row.id === id)),
    findTodoProject: (id) => read(id, () => data.todos.find((row) => row.id === id)?.projectId),
    findSprintProject: (id) => read(id, () => data.sprints.find((row) => row.id === id)?.projectId),
    findProjectMember: (projectId, userId) => read([projectId, userId], () => members(data).find((row) => row.projectId === projectId && row.userId === userId)),
    listProjectMembers: (projectId) => read(projectId, () => members(data).filter((row) => row.projectId === projectId)),
    listMemberProjectIds: (userId) => read(userId, () => members(data).filter((row) => row.userId === userId && row.role !== 'owner').map((row) => row.projectId)),
    listSharedProjects: (userId) => read(userId, () => {
      const byId = new Map(data.projects.map(project => [project.id, project]));
      return members(data).flatMap(({ userId: memberId, projectId, role }) => {
        const project = byId.get(projectId);
        return memberId === userId && project && role !== 'owner' ? [{ project, role }] : [];
      });
    }),
    listProjectStats: (ids) => read(ids, () => {
      const byId = new Map(ids.map(projectId => [projectId, { backlogCount: 0, totalTodos: 0,
        activeSprint: null as { id: string; name: string } | null }]));
      for (const task of data.todos) {
        const stats = byId.get(task.projectId);
        if (!stats) continue;
        stats.totalTodos++;
        if (task.sprintId === null) stats.backlogCount++;
      }
      for (const sprint of data.sprints) {
        const stats = byId.get(sprint.projectId);
        if (stats && !stats.activeSprint && sprint.status === 'active') stats.activeSprint = { id: sprint.id, name: sprint.name };
      }
      return [...byId].map(([projectId, stats]) => ({ projectId, stats }));
    }),
    findInvitation: (id) => read(id, () => data.projectInvitations?.find((row) => row.id === id)),
    findInvitationByHash: (hash) => read(hash, () => data.projectInvitations?.find((row) => row.tokenHash === hash)),
    listProjectInvitations: (id) => read(id, () => (data.projectInvitations ?? []).filter((row) => row.projectId === id)),
    listClaimedInvitations: (id) => read(id, () => (data.projectInvitations ?? []).filter((row) => row.claimantId === id)),
    findInvitationDelivery: (id) => read(id, () => data.invitationDeliveries?.find((row) => row.invitation_id === id)),
    findDueInvitationDelivery: (now) => read(now, () => data.invitationDeliveries?.find((row) => invitationWorkDue(row, now))),
    findRegistration: (email) => read(email, () => data.registrationChallenges?.find((row) => row.email === email)),
    findDueRegistration: (now) => read(now, () => data.registrationChallenges?.find((row) => registrationWorkDue(row, now))),
    registrationEmailExists: (email) => read(email, () => data.users.some((user) => normalizeEmail(user.email) === email)),
    findEmailVerification: (id) => read(id, () => data.emailVerifications?.find((row) => row.user_id === id)),
    findNotification: (id) => read(id, () => data.notifications?.find((row) => row.id === id)),
    findNotificationDelivery: (id) => read(id, () => data.notificationDeliveries?.find((row) => row.notification_id === id)),
    dueNotificationDelivery: (now) => read(now, () => data.notificationDeliveries?.find((row) =>
      (row.delivery_status === 'pending' && row.next_attempt_at <= now ||
       row.delivery_status === 'sending' && (row.lease_until ?? Infinity) <= now) &&
      data.notifications?.some((event) => event.id === row.notification_id &&
        data.projects.some((project) => project.id === event.project_id)))),
    reminderCandidates: (day, previousDay, startDay, limit, taskId) => read([day, previousDay, startDay, limit, taskId], () => {
      const queued = new Set((data.notifications ?? []).map((r) => JSON.stringify([r.user_id, r.type, r.event_key])));
      const candidates: ReminderCandidate[] = [];
      const accounts = new Map(data.users.map(({ id, email }) => [id, email]));
      const verified = new Set((data.emailVerifications ?? []).filter((row) =>
        row.verified_at !== null && accounts.get(row.user_id) === row.email).map((row) => row.user_id));
      const eligibleMembers = new Set(members(data).filter((row) => row.role === 'owner' || verified.has(row.userId))
        .map((row) => JSON.stringify([row.projectId, row.userId])));
      const add = (candidate: ReminderCandidate) => {
        if (eligibleMembers.has(JSON.stringify([candidate.projectId, candidate.userId])) &&
          !queued.has(JSON.stringify([candidate.userId, candidate.type, candidate.resourceId + ':' + candidate.date]))) candidates.push(candidate);
      };
      const offsets = reminderOffsets.get(data) ?? { task: 0, sprint: 0 };
      reminderOffsets.set(data, offsets);
      const tasks = taskId === undefined ? data.todos : data.todos.filter(task => task.id === taskId);
      for (let scanned = 0; scanned < Math.min(256, tasks.length) && candidates.length < limit; scanned++) {
        const index = taskId === undefined ? offsets.task++ % tasks.length : scanned;
        const task = tasks[index]!;
        if (!task.assigneeId || !task.dueDate || task.status === 'done') continue;
        const type = task.dueDate === day && day > startDay ? 'task_due_soon'
          : task.dueDate === previousDay && day > startDay ? 'task_overdue' : undefined;
        if (type) add({ type, userId: task.assigneeId, projectId: task.projectId, resourceId: task.id, date: task.dueDate });
      }
      if (taskId === undefined && day > startDay && candidates.length < limit) {
        for (let scanned = 0; scanned < Math.min(128, data.sprints.length) && candidates.length < limit; scanned++) {
          const sprint = data.sprints[offsets.sprint++ % data.sprints.length]!;
          if (sprint.status !== 'active' || sprint.endDate !== day) continue;
          for (const member of members(data)) {
            if (candidates.length >= limit) break;
            if (member.projectId === sprint.projectId) add({ type: 'sprint_ending_soon', userId: member.userId,
              projectId: sprint.projectId, resourceId: sprint.id, date: day });
          }
        }
      }
      return candidates;
    }),
    listNotifications: (userId, page) => read([userId, page], () => visibleNotifications(data, userId, page.now)
      .filter((row) => (!page.unreadOnly || row.read_at === null) && (!page.before || row.created_at < page.before.time ||
        row.created_at === page.before.time && row.id < page.before.id))
      .sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)).slice(0, page.limit)),
    unreadNotifications: (userId, now) => read([userId, now], () => visibleNotifications(data, userId, now).filter((row) => row.read_at === null).length),
    notificationPreferences: (userId) => read(userId, () => Object.hasOwn(data.notificationPreferences ?? {}, userId)
      ? data.notificationPreferences![userId]! : defaultPreferences),
    findDueEmailVerification: (now) => read(now, () => data.emailVerifications?.find((row) => emailWorkDue(row, now))),
    findUserById: (id) => read(id, () => data.users.find((user) => user.id === id)),
    listAssigneeIdentities: (ids) => read(ids, () => {
      const selected = new Set(ids);
      return data.users.filter(user => selected.has(user.id)).map(({ id, name }) => ({ id, name }));
    }),
    findUserByEmail: (email) => read(email, () => data.users.find((user) => user.email === email)),
    findOwnedProject: (ownerId, id) => read([ownerId, id], () => ownedProject(ownerId, id)),
    findProjectByKey: (ownerId, key) => read([ownerId, key], () => data.projects.find((p) => p.userId === ownerId && p.key === key)),
    listOwnedProjects: (ownerId) => read(ownerId, () => data.projects.filter((p) => p.userId === ownerId)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))),
    findOwnedSprint: (ownerId, id) => read([ownerId, id], () => {
      const sprint = data.sprints.find((row) => row.id === id);
      const project = sprint && ownedProject(ownerId, sprint.projectId);
      return sprint && project ? { sprint, project } : undefined;
    }),
    findOwnedTodo: (ownerId, id) => read([ownerId, id], () => {
      const todo = data.todos.find((row) => row.id === id);
      const project = todo && ownedProject(ownerId, todo.projectId);
      return todo && project ? { todo, project } : undefined;
    }),
    findSprintInProject: (projectId, id) => read([projectId, id], () => data.sprints.find((s) => s.projectId === projectId && s.id === id)),
    findTodoInProject: (projectId, id) => read([projectId, id], () => data.todos.find((t) => t.projectId === projectId && t.id === id)),
    listProjectSprints: (projectId) => read(projectId, () => data.sprints.filter((s) => s.projectId === projectId)
      .sort((a, b) => sprintRank[a.status] - sprintRank[b.status] || (a.status === 'completed'
        ? (b.completedAt ?? '').localeCompare(a.completedAt ?? '') : a.createdAt.localeCompare(b.createdAt)))),
    findActiveSprint: (projectId) => read(projectId, () => data.sprints.find((s) => s.projectId === projectId && s.status === 'active')),
    listProjectTodos: (projectId, sprintId) => read([projectId, sprintId], () => data.todos.filter((t) =>
      t.projectId === projectId && (sprintId === undefined || t.sprintId === sprintId))),
    listSprintTodos: (projectId, sprintIds) => read([projectId, sprintIds], () => {
      const selected = new Set(sprintIds);
      return data.todos.filter(t => t.projectId === projectId && t.sprintId !== null && selected.has(t.sprintId));
    }),
    listOrderedTodos: (projectId, sprintId, options) => read([projectId, sprintId, options], () => data.todos.filter((t) =>
      t.projectId === projectId && t.sprintId === sprintId && t.id !== options?.exceptId &&
      (sprintId === null || options?.status === undefined || t.status === options.status))
      .sort((a, b) => a.order - b.order || a.createdAt.localeCompare(b.createdAt))),
  };
}

function writeOperations(data: Data, scope: WriteScope, perform: Perform): Omit<WriteTx, keyof ReadTx> {
  function account() {
    if (scope.kind !== 'account') throw new StorageError('WRITE_SCOPE', 'An account write scope is required.');
    return data.users.find((user) => user.id === scope.userId && (user.sessionVersion ?? 0) === scope.sessionVersion);
  }

  function removeNotifications(matches: (row: import('./notifications.js').Notification) => boolean) {
    if (!data.notifications) return;
    const ids = new Set(data.notifications.filter(matches).map((row) => row.id));
    data.notifications = data.notifications.filter((row) => !ids.has(row.id));
    if (data.notificationDeliveries) data.notificationDeliveries = data.notificationDeliveries.filter((row) => !ids.has(row.notification_id));
  }

  function assertAssignee(projectId: string, userId: string | null | undefined) {
    if (userId == null) return;
    if (data.users.some((user) => user.id === userId) && (
      data.projects.some((project) => project.id === projectId && project.userId === userId) ||
      data.projectMembers?.some((member) => member.projectId === projectId && member.userId === userId)
    )) return;
    throw new StorageError('INVALID_RELATION', 'Task assignee must be a current project member.');
  }

  function requireOwner(ownerId: string) {
    if (scope.kind !== 'owner' || scope.ownerId !== ownerId) {
      throw new StorageError('WRITE_SCOPE', 'This operation requires the owner write scope.');
    }
  }

  function requireProject(id: string) {
    if (scope.kind === 'registration' || scope.kind === 'email' || scope.kind === 'account' || scope.projectId !== id) {
      throw new StorageError('WRITE_SCOPE', 'This operation requires the matching project write scope.');
    }
    const project = data.projects.find((row) => row.id === id && row.userId === scope.ownerId);
    if (!project) throw new StorageError('WRITE_SCOPE', 'The write scope does not own this project.');
    return project;
  }

  function assertUniqueKey(ownerId: string, key: string, exceptId?: string) {
    if (data.projects.some((row) => row.userId === ownerId && row.key === key && row.id !== exceptId)) {
      throw new StorageError('DUPLICATE_PROJECT_KEY', 'Project key is already in use.');
    }
  }

  function assertActiveSprint(candidate: Pick<SprintRecord, 'id' | 'projectId' | 'status'>) {
    if (candidate.status === 'active' && data.sprints.some((s) =>
      s.projectId === candidate.projectId && s.status === 'active' && s.id !== candidate.id)) {
      throw new StorageError('ACTIVE_SPRINT_EXISTS', 'The project already has an active sprint.');
    }
  }

  function assertSprintAssignment(projectId: string, sprintId: string | null) {
    if (sprintId !== null && !data.sprints.some((s) => s.id === sprintId && s.projectId === projectId)) {
      throw new StorageError('INVALID_RELATION', 'The todo sprint must belong to the same project.');
    }
  }

  return {
    addProjectMember: (input) => perform(() => {
      const row = memberRow.parse(input);
      requireProject(row.projectId);
      const rows = data.projectMembers ??= members(data);
      if (row.role === 'owner' || rows.some((current) => current.projectId === row.projectId && current.userId === row.userId)) {
        throw new StorageError('INVALID_RELATION', 'Invalid project membership.');
      }
      rows.push({ ...row, revision: randomUUID() });
    }),
    setProjectMemberRole: (projectId, userId, role) => perform(() => {
      requireProject(projectId);
      const row = data.projectMembers?.find((row) => row.projectId === projectId && row.userId === userId && row.role !== 'owner');
      if (!row) throw new StorageError('INVALID_RELATION', 'Project member not found.');
      if (row.role !== role) {
        row.role = role;
        row.revision = randomUUID();
      }
    }),
    removeProjectMember: (projectId, userId) => perform(() => {
      requireProject(projectId);
      const index = data.projectMembers?.findIndex((row) => row.projectId === projectId && row.userId === userId && row.role !== 'owner') ?? -1;
      if (index < 0) throw new StorageError('INVALID_RELATION', 'Project member not found.');
      data.projectMembers!.splice(index, 1);
      for (const todo of data.todos) {
        if (todo.projectId === projectId && todo.assigneeId === userId) todo.assigneeId = null;
      }
    }),
    insertInvitation: (input) => perform(() => {
      const row = invitationRow.parse(input);
      requireProject(row.projectId);
      insert(data.projectInvitations ??= [], row);
    }),
    resolveInvitation: (projectId, id, patch) => perform(() => {
      requireProject(projectId);
      const row = data.projectInvitations?.find((row) => row.projectId === projectId && row.id === id && row.status === 'pending');
      if (!row) throw new StorageError('INVALID_RELATION', 'Pending invitation not found.');
      Object.assign(row, invitationRow.parse({ ...row, ...patch }));
    }),
    saveInvitationDelivery: (input) => perform(() => {
      const row = invitationDeliveryRow.parse(input);
      requireProject(row.project_id);
      const rows = data.invitationDeliveries ??= [];
      const index = rows.findIndex((current) => current.invitation_id === row.invitation_id);
      if (index < 0) rows.push(row);
      else rows[index] = row;
    }),
    saveRegistration: (input) => {
      const snapshot = structuredClone(input);
      return perform(() => {
        const row = parseRegistrationChallenge(snapshot);
        requireRegistrationScope(scope, row.email);
        const rows = data.registrationChallenges ??= [];
        if (row.token_hash !== null && rows.some((current) => current.email !== row.email && current.token_hash === row.token_hash)) {
          throw new StorageError('DUPLICATE_ID', 'Registration digest is already in use.');
        }
        const index = rows.findIndex(({ email }) => email === row.email);
        if (index < 0) rows.push(row);
        else rows[index] = row;
      });
    },
    saveEmailVerification: (input) => {
      const snapshot = structuredClone(input);
      return perform(() => {
        const row = parseEmailVerification(snapshot);
        requireEmailWriteScope(scope, row);
        if (!data.users.some((user) => user.id === row.user_id && user.email === row.email)) {
          throw new StorageError('INVALID_RELATION', 'Verification account does not match.');
        }
        const rows = data.emailVerifications ??= [];
        if (row.token_hash !== null && rows.some((current) => current.user_id !== row.user_id && current.token_hash === row.token_hash)) {
          throw new StorageError('DUPLICATE_ID', 'Verification digest is already in use.');
        }
        const index = rows.findIndex(({ user_id }) => user_id === row.user_id);
        if (index < 0) rows.push(row);
        else rows[index] = row;
      });
    },
    insertNotification: (input) => perform(() => {
      const row = notificationRow.parse(input);
      requireProject(row.project_id);
      const rows = data.notifications ??= [];
      if (rows.some((item) => item.user_id === row.user_id && item.type === row.type && item.event_key === row.event_key)) return false;
      rows.push(row);
      return true;
    }),
    saveNotificationDelivery: (input) => perform(() => {
      const row = notificationDeliveryRow.parse(input);
      const event = data.notifications?.find((entry) => entry.id === row.notification_id);
      if (!event) return;
      requireProject(event.project_id);
      const queue = data.notificationDeliveries ??= [];
      const index = queue.findIndex((entry) => entry.notification_id === row.notification_id);
      if (index === -1) queue.push(row);
      else queue[index] = row;
    }),
    closeTaskAssignmentDeliveries: (todoId) => perform(() => {
      const todo = data.todos.find((item) => item.id === todoId);
      if (!todo) return;
      requireProject(todo.projectId);
      const ids = new Set((data.notifications ?? []).filter((row) => row.todo_id === todoId && row.type === 'task_assigned').map((row) => row.id));
      for (const row of data.notificationDeliveries ?? []) {
        if (ids.has(row.notification_id) && (row.delivery_status === 'pending' || row.delivery_status === 'sending')) {
          row.delivery_status = 'closed';
          row.lease_until = null;
        }
      }
    }),
    markNotificationsRead: (id, now) => perform(() => {
      if (scope.kind !== 'account' || !account()) throw new StorageError('WRITE_SCOPE', 'An active account scope is required.');
      const rows = visibleNotifications(data, scope.userId, now).filter((row) => id === null || row.id === id);
      for (const row of rows) row.read_at ??= Math.max(now, row.created_at);
      return id === null || rows.length > 0;
    }),
    saveNotificationPreferences: (changes) => perform(() => {
      if (scope.kind !== 'account' || !account()) throw new StorageError('WRITE_SCOPE', 'An active account scope is required.');
      const all = data.notificationPreferences ??= {};
      const current = Object.hasOwn(all, scope.userId) ? all[scope.userId] : defaultPreferences;
      const next = preferenceSchema.parse({ ...current, ...changes });
      data.notificationPreferences = { ...all, [scope.userId]: next };
      return next;
    }),
    updateUserProfile: (changes) => perform(() => {
      assertStorageText(changes);
      const user = account();
      if (!user) return false;
      if (changes.name !== undefined) user.name = changes.name;
      if (changes.jobTitle !== undefined) user.jobTitle = changes.jobTitle;
      if (changes.bio !== undefined) user.bio = changes.bio;
      return true;
    }),
    rotateUserPassword: (passwordHash) => perform(() => {
      assertStorageText(passwordHash);
      const user = account();
      if (!user) return false;
      const version = (user.sessionVersion ?? 0) + 1;
      if (version > 2147483647) throw new Error('Session version exhausted.');
      user.passwordHash = passwordHash;
      user.sessionVersion = version;
      return true;
    }),
    insertUser: (user) => perform(() => {
      assertStorageText(user);
      if (scope.kind !== 'registration' || scope.email !== user.email) {
        throw new StorageError('WRITE_SCOPE', 'This operation requires the matching registration scope.');
      }
      if (data.users.some((row) => row.email === user.email)) {
        throw new StorageError('DUPLICATE_EMAIL', 'Email is already in use.');
      }
      insert(data.users, user);
    }),
    insertProject: (project) => perform(() => {
      assertStorageText(project);
      requireOwner(project.userId);
      if (!data.users.some((user) => user.id === project.userId)) {
        throw new StorageError('INVALID_RELATION', 'Project owner does not exist.');
      }
      assertUniqueKey(project.userId, project.key);
      const rows = data.projectMembers ??= members(data);
      insert(data.projects, project);
      rows.push({ projectId: project.id, userId: project.userId, role: 'owner', joinedAt: project.createdAt });
    }),
    updateProject: (id, changes) => perform(() => {
      assertStorageText([id, changes]);
      const project = data.projects.find((row) => row.id === id);
      if (!project) return false;
      requireProject(id);
      if (changes.key !== undefined) {
        requireOwner(project.userId);
        assertUniqueKey(project.userId, changes.key, id);
      }
      applyPatch<ProjectRecord, typeof projectFields[number]>(project, changes, projectFields);
      return true;
    }),
    deleteProject: (id) => perform(() => {
      assertStorageText(id);
      const project = data.projects.find((row) => row.id === id);
      if (!project) return false;
      requireProject(id);
      requireOwner(project.userId);
      data.todos = data.todos.filter((t) => t.projectId !== id);
      data.sprints = data.sprints.filter((s) => s.projectId !== id);
      if (data.projectMembers) data.projectMembers = data.projectMembers.filter((row) => row.projectId !== id);
      removeNotifications((row) => row.project_id === id);
      if (data.projectInvitations) data.projectInvitations = data.projectInvitations.filter((row) => row.projectId !== id);
      if (data.invitationDeliveries) data.invitationDeliveries = data.invitationDeliveries.filter((row) => row.project_id !== id);
      return remove(data.projects, id);
    }),
    insertSprint: (sprint) => perform(() => {
      assertStorageText(sprint);
      requireProject(sprint.projectId);
      assertActiveSprint(sprint);
      insert(data.sprints, sprint);
    }),
    updateSprint: (id, changes) => perform(() => {
      assertStorageText([id, changes]);
      const sprint = data.sprints.find((row) => row.id === id);
      if (!sprint) return false;
      requireProject(sprint.projectId);
      if (changes.status !== undefined) assertActiveSprint({ ...sprint, status: changes.status });
      applyPatch<SprintRecord, typeof sprintFields[number]>(sprint, changes, sprintFields);
      return true;
    }),
    deleteSprint: (id) => perform(() => {
      assertStorageText(id);
      const sprint = data.sprints.find((row) => row.id === id);
      if (!sprint) return false;
      requireProject(sprint.projectId);
      if (data.todos.some((todo) => todo.sprintId === id)) {
        throw new StorageError('INVALID_RELATION', 'Move the sprint todos before deleting the sprint.');
      }
      removeNotifications((row) => row.sprint_id === id);
      return remove(data.sprints, id);
    }),
    insertTodo: (todo) => perform(() => {
      assertStorageText(todo);
      requireProject(todo.projectId);
      assertSprintAssignment(todo.projectId, todo.sprintId);
      assertAssignee(todo.projectId, todo.assigneeId);
      insert(data.todos, todo);
    }),
    updateTodo: (id, changes) => perform(() => {
      assertStorageText([id, changes]);
      const todo = data.todos.find((row) => row.id === id);
      if (!todo) return false;
      requireProject(todo.projectId);
      if (changes.sprintId !== undefined) assertSprintAssignment(todo.projectId, changes.sprintId);
      assertAssignee(todo.projectId, changes.assigneeId);
      applyPatch<TodoRecord, typeof todoFields[number]>(todo, changes, todoFields);
      return true;
    }),
    deleteTodo: (id) => perform(() => {
      assertStorageText(id);
      const todo = data.todos.find((row) => row.id === id);
      if (!todo) return false;
      requireProject(todo.projectId);
      removeNotifications((row) => row.todo_id === id);
      return remove(data.todos, id);
    }),
    setTodoOrders: (changes) => perform(() => {
      assertStorageText(changes);
      const orders = new Map(changes.map(({ id, order }) => [id, order]));
      if (orders.size !== changes.length || changes.some(({ order }) => !Number.isSafeInteger(order) || order < 0)) {
        throw new StorageError('INVALID_ORDER', 'Each todo must have one valid order.');
      }
      const rows = data.todos.filter((todo) => orders.has(todo.id));
      if (rows.length !== orders.size) throw new StorageError('INVALID_RELATION', 'Order batch contains an unknown todo.');
      for (const todo of rows) {
        requireProject(todo.projectId);
        todo.order = orders.get(todo.id) ?? todo.order;
      }
    }),
  };
}

export function readJsonTransaction<T>(data: Data, run: (tx: ReadTx) => Promise<T>): Promise<T> {
  return runTransaction((perform) => run(readOperations(data, perform)));
}

export function writeJsonTransaction<T>(data: Data, scope: WriteScope, run: (tx: WriteTx) => Promise<T>): Promise<T> {
  return runTransaction((perform) => run({ ...readOperations(data, perform), ...writeOperations(data, scope, perform) }));
}

async function runTransaction<T>(run: (perform: Perform) => Promise<T>): Promise<T> {
  let active = true;
  let failure: { error: unknown } | undefined;
  const perform: Perform = <Result>(operation: () => Result): Promise<Result> => {
    try {
      if (!active) throw new StorageError('TRANSACTION_ENDED', 'The transaction has ended.');
      if (failure) throw failure.error;
      const value = operation();
      return new Promise<Result>((resolve) => resolve(value));
    } catch (error) {
      if (active) failure ??= { error };
      const result = Promise.reject<Result>(error);
      // Also observe errors from accidentally unawaited operations. A failed
      // operation still aborts the callback's transaction below.
      void result.catch(() => {});
      return result;
    }
  };

  try {
    const result = await run(perform);
    if (failure) throw failure.error;
    return result;
  } finally {
    active = false;
  }
}
