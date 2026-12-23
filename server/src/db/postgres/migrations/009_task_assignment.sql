ALTER TABLE todos
    ADD COLUMN assignee_id text COLLATE "C",
    ADD CONSTRAINT todos_assignee_membership
        FOREIGN KEY (project_id, assignee_id)
        REFERENCES project_members (project_id, user_id)
        ON DELETE SET NULL (assignee_id);

CREATE INDEX todos_by_assignee ON todos (project_id, assignee_id)
    WHERE assignee_id IS NOT NULL;

CREATE INDEX todos_assignment_deadlines ON todos (due_date, id)
    WHERE assignee_id IS NOT NULL AND due_date IS NOT NULL AND status <> 'done';

CREATE INDEX sprints_active_end_dates ON sprints (end_date, id)
    WHERE status = 'active' AND end_date IS NOT NULL;


CREATE TABLE notifications (
    id text COLLATE "C" PRIMARY KEY,
    user_id text COLLATE "C" NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    project_id text COLLATE "C" NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    todo_id text COLLATE "C" REFERENCES todos(id) ON DELETE CASCADE,
    sprint_id text COLLATE "C" REFERENCES sprints(id) ON DELETE CASCADE,
    invitation_id text COLLATE "C" REFERENCES project_invitations(id) ON DELETE CASCADE,
    type text NOT NULL CHECK (type IN ('task_assigned','task_due_soon','task_overdue','sprint_ending_soon','project_invitation')),
    event_key text COLLATE "C" NOT NULL,
    created_at bigint NOT NULL CHECK (created_at >= 0),
    read_at bigint CHECK (read_at >= created_at),
    UNIQUE(user_id, type, event_key),
    CHECK (num_nonnulls(todo_id,sprint_id,invitation_id) = 1)
);
CREATE INDEX notifications_feed ON notifications (user_id, created_at DESC, id DESC);
CREATE INDEX notifications_unread ON notifications (user_id, created_at DESC, id DESC) WHERE read_at IS NULL;

CREATE TABLE notification_preferences (
    user_id text COLLATE "C" PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    task_assigned boolean NOT NULL DEFAULT false,
    task_due_soon boolean NOT NULL DEFAULT false,
    task_overdue boolean NOT NULL DEFAULT false,
    sprint_ending_soon boolean NOT NULL DEFAULT false
);

CREATE TABLE notification_deliveries (
    notification_id text COLLATE "C" PRIMARY KEY REFERENCES notifications(id) ON DELETE CASCADE,
    delivery_status text NOT NULL CHECK (delivery_status IN ('pending','sending','sent','failed','unknown','closed')),
    next_attempt_at bigint NOT NULL CHECK (next_attempt_at >= 0),
    lease_until bigint,
    expires_at bigint NOT NULL CHECK (expires_at > 0),
    attempts integer NOT NULL CHECK (attempts BETWEEN 0 AND 3),
    CHECK ((lease_until IS NOT NULL) = (delivery_status = 'sending'))
);
CREATE INDEX notification_delivery_due ON notification_deliveries (next_attempt_at, notification_id)
    WHERE delivery_status = 'pending';
CREATE INDEX notification_delivery_leases ON notification_deliveries (lease_until, notification_id)
    WHERE delivery_status = 'sending';
