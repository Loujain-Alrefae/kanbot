import type { ProjectRecord, SprintRecord, TodoRecord, UserRecord } from './records.js';
import type { RegistrationChallengeRow } from './registration-challenge.js';
import type { EmailVerificationRow } from './email-verification.js';

import type { InvitationDelivery, InvitationResolution, InvitedRole, ProjectInvitation, ProjectMember } from './project-team.js';
import type { ProjectWithStats } from '../types/api.js';

import type { Notification, NotificationPage, NotificationPreferences, ReminderCandidate, NotificationDelivery } from "./notifications.js";

export type Snapshot<T> = T extends object ? { readonly [K in keyof T]: Snapshot<T[K]> } : T;

export type WriteScope =
  | { readonly kind: 'registration'; readonly email: string; readonly emailVerification?: true; readonly emailRegistration?: true }
  | { readonly kind: 'email'; readonly userId?: string }
  | { readonly kind: 'account'; readonly userId: string; readonly sessionVersion: number }
  | { readonly kind: 'owner'; readonly ownerId: string; readonly projectId?: string }
  | { readonly kind: 'project'; readonly ownerId: string; readonly projectId: string };

export type UserProfilePatch = Partial<Pick<UserRecord, 'name' | 'jobTitle' | 'bio'>>;
export type ProjectPatch = Partial<Pick<ProjectRecord,
  'name' | 'key' | 'description' | 'nextTodoNumber' | 'nextSprintNumber' | 'updatedAt'>>;
export type SprintPatch = Partial<Omit<SprintRecord, 'id' | 'projectId' | 'createdAt'>>;
export type TodoPatch = Partial<Omit<TodoRecord, 'id' | 'projectId' | 'key' | 'order' | 'createdAt'>>;

export interface TodoOrderOptions {
  readonly status?: TodoRecord['status'];
  readonly exceptId?: string;
}

export interface ReadTx {
  findNotification(id: string): Promise<Notification | undefined>;
  findNotificationDelivery(id: string): Promise<NotificationDelivery | undefined>;
  dueNotificationDelivery(now: number): Promise<NotificationDelivery | undefined>;
  reminderCandidates(day: string, previousDay: string, startDay: string, limit: number, taskId?: string): Promise<ReminderCandidate[]>;
  listNotifications(userId: string, page: NotificationPage): Promise<Notification[]>;
  unreadNotifications(userId: string, now: number): Promise<number>;
  notificationPreferences(userId: string): Promise<NotificationPreferences>;
  findProject(id: string): Promise<Snapshot<ProjectRecord> | undefined>;
  findTodoProject(id: string): Promise<string | undefined>;
  findSprintProject(id: string): Promise<string | undefined>;
  findProjectMember(projectId: string, userId: string): Promise<ProjectMember | undefined>;
  listProjectMembers(projectId: string): Promise<ProjectMember[]>;
  listMemberProjectIds(userId: string): Promise<string[]>;
  findInvitation(id: string): Promise<ProjectInvitation | undefined>;
  findInvitationByHash(hash: string): Promise<ProjectInvitation | undefined>;
  listProjectInvitations(projectId: string): Promise<ProjectInvitation[]>;
  listClaimedInvitations(userId: string): Promise<ProjectInvitation[]>;
  findInvitationDelivery(id: string): Promise<InvitationDelivery | undefined>;
  findDueInvitationDelivery(now: number): Promise<InvitationDelivery | undefined>;
  findRegistration(email: string): Promise<RegistrationChallengeRow | undefined>;
  findDueRegistration(now: number): Promise<RegistrationChallengeRow | undefined>;
  registrationEmailExists(email: string): Promise<boolean>;
  findEmailVerification(userId: string): Promise<EmailVerificationRow | undefined>;
  findDueEmailVerification(now: number): Promise<EmailVerificationRow | undefined>;
  findUserById(id: string): Promise<Snapshot<UserRecord> | undefined>;
  listAssigneeIdentities(ids: readonly string[]): Promise<Snapshot<Pick<UserRecord, 'id' | 'name'>[]>>;
  findUserByEmail(email: string): Promise<Snapshot<UserRecord> | undefined>;
  findOwnedProject(ownerId: string, projectId: string): Promise<Snapshot<ProjectRecord> | undefined>;
  findProjectByKey(ownerId: string, key: string): Promise<Snapshot<ProjectRecord> | undefined>;
  listOwnedProjects(ownerId: string): Promise<Snapshot<ProjectRecord[]>>;
  listSharedProjects(userId: string): Promise<Snapshot<{ project: ProjectRecord; role: InvitedRole }[]>>;
  listProjectStats(ids: readonly string[]): Promise<{ projectId: string; stats: ProjectWithStats['stats'] }[]>;
  findOwnedSprint(ownerId: string, id: string): Promise<Snapshot<{ sprint: SprintRecord; project: ProjectRecord }> | undefined>;
  findOwnedTodo(ownerId: string, id: string): Promise<Snapshot<{ todo: TodoRecord; project: ProjectRecord }> | undefined>;
  findSprintInProject(projectId: string, id: string): Promise<Snapshot<SprintRecord> | undefined>;
  findTodoInProject(projectId: string, id: string): Promise<Snapshot<TodoRecord> | undefined>;
  listProjectSprints(projectId: string): Promise<Snapshot<SprintRecord[]>>;
  findActiveSprint(projectId: string): Promise<Snapshot<SprintRecord> | undefined>;
  /** Omitted sprint selects the entire project; null selects the backlog. */
  listProjectTodos(projectId: string, sprintId?: string | null): Promise<Snapshot<TodoRecord[]>>;
  listSprintTodos(projectId: string, sprintIds: readonly string[]): Promise<Snapshot<TodoRecord[]>>;
  /** Backlog ordering ignores status. Sprint ordering can be limited to a column. */
  listOrderedTodos(projectId: string, sprintId: string | null, options?: TodoOrderOptions): Promise<Snapshot<TodoRecord[]>>;
}

export interface WriteTx extends ReadTx {
  insertNotification(row: Notification): Promise<boolean>;
  saveNotificationDelivery(row: NotificationDelivery): Promise<void>;
  closeTaskAssignmentDeliveries(todoId: string): Promise<void>;
  markNotificationsRead(id: string | null, now: number): Promise<boolean>;
  saveNotificationPreferences(changes: Partial<NotificationPreferences>): Promise<NotificationPreferences>;
  addProjectMember(row: ProjectMember): Promise<void>;
  setProjectMemberRole(projectId: string, userId: string, role: InvitedRole): Promise<void>;
  removeProjectMember(projectId: string, userId: string): Promise<void>;
  insertInvitation(row: ProjectInvitation): Promise<void>;
  resolveInvitation(projectId: string, id: string, patch: InvitationResolution): Promise<void>;
  saveInvitationDelivery(row: InvitationDelivery): Promise<void>;
  saveRegistration(row: RegistrationChallengeRow): Promise<void>;
  saveEmailVerification(row: EmailVerificationRow): Promise<void>;
  insertUser(user: UserRecord): Promise<void>;
  updateUserProfile(changes: UserProfilePatch): Promise<boolean>;
  rotateUserPassword(passwordHash: string): Promise<boolean>;
  insertProject(project: ProjectRecord): Promise<void>;
  updateProject(id: string, changes: ProjectPatch): Promise<boolean>;
  deleteProject(id: string): Promise<boolean>;
  insertSprint(sprint: SprintRecord): Promise<void>;
  updateSprint(id: string, changes: SprintPatch): Promise<boolean>;
  /** Move attached tasks before deleting a sprint. */
  deleteSprint(id: string): Promise<boolean>;
  insertTodo(todo: TodoRecord): Promise<void>;
  updateTodo(id: string, changes: TodoPatch): Promise<boolean>;
  deleteTodo(id: string): Promise<boolean>;
  setTodoOrders(changes: readonly { readonly id: string; readonly order: number }[]): Promise<void>;
}

export interface Storage {
  /** A consistent snapshot for the lifetime of the callback. */
  read<T>(run: (tx: ReadTx) => Promise<T>): Promise<T>;
  /** Run once, see earlier writes, and resolve after commit with a structured-cloneable result. */
  write<T>(scope: WriteScope, run: (tx: WriteTx) => Promise<T>): Promise<T>;
  /** Drain accepted work. Refuse new work as soon as close starts. */
  close(): Promise<void>;
}

export type StorageErrorCode =
  | 'CLOSED' | 'NESTED_TRANSACTION' | 'TRANSACTION_ENDED' | 'WRITE_SCOPE'
  | 'DUPLICATE_ID' | 'DUPLICATE_EMAIL' | 'DUPLICATE_PROJECT_KEY'
  | 'JSON_TARGET_MISSING' | 'JSON_TARGET_INVALID' | 'JSON_TARGET_EXISTS' | 'JSON_RECOVERY_REQUIRED'
  | 'ACTIVE_SPRINT_EXISTS' | 'INVALID_RELATION' | 'INVALID_ORDER' | 'INVALID_TEXT' | 'COMMIT_UNKNOWN';

export class StorageError extends Error {
  constructor(readonly code: StorageErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'StorageError';
  }
}
