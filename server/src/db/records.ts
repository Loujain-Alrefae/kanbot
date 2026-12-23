/**
 * Internal record shapes stored by the database layer.
 * Types only: importing this file has no side effects (it never reads db.json).
 */
import type {
    SprintStats,
    SprintStatus,
    SprintSummary,
    StoryPoints,
    TodoPriority,
    TodoStatus,
    TodoType,
} from '../types/api.js';

// ── Records (internal shapes — convert with serializers before sending) ──

export interface UserRecord {
    jobTitle?: string | null;
    bio?: string | null;
    sessionVersion?: number;
    id: string;
    name: string;
    email: string;
    passwordHash: string;
    createdAt: string;
}

export interface ProjectRecord {
    id: string;
    userId: string;
    name: string;
    key: string;
    description: string;
    /** Next number for todo keys (KAN-<n>). */
    nextTodoNumber: number;
    /** Next number for default sprint names (Sprint <n>). */
    nextSprintNumber: number;
    createdAt: string;
    updatedAt: string;
}

export interface SprintRecord {
    id: string;
    projectId: string;
    name: string;
    goal: string;
    startDate: string | null;
    endDate: string | null;
    status: SprintStatus;
    startedAt: string | null;
    completedAt: string | null;
    /** Snapshot taken when the sprint is completed. */
    completedStats: (SprintStats & { carriedOver: number }) | null;
    summary: SprintSummary | null;
    createdAt: string;
    updatedAt: string;
}

export interface TodoRecord {
    id: string;
    projectId: string;
    sprintId: string | null;
    key: string;
    title: string;
    description: string;
    type: TodoType;
    status: TodoStatus;
    priority: TodoPriority;
    storyPoints: StoryPoints | null;
    labels: string[];
    dueDate: string | null;
    assigneeId?: string | null;
    order: number;
    createdAt: string;
    updatedAt: string;
    completedAt: string | null;
}

export interface Data {
    users: UserRecord[];
    projects: ProjectRecord[];
    sprints: SprintRecord[];
    todos: TodoRecord[];
}

export interface JsonData extends Data {
    notificationDeliveries?: import("./notifications.js").NotificationDelivery[];
    notifications?: import("./notifications.js").Notification[];
    notificationPreferences?: Record<string, import("./notifications.js").NotificationPreferences>;
    projectMembers?: import('./project-team.js').ProjectMember[];
    projectInvitations?: import('./project-team.js').ProjectInvitation[];
    invitationDeliveries?: import('./project-team.js').InvitationDelivery[];
    registrationChallenges?: import('./registration-challenge.js').RegistrationChallengeRow[];
    emailVerifications?: import('./email-verification.js').EmailVerificationRow[];
}

