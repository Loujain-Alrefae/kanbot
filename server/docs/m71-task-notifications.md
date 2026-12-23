# M7.1 task assignment and notifications

## HTTP contracts

All routes require an authenticated Bearer token. Project roles are rechecked inside the assignment transaction. Owner and Admin can assign any current member, reassign and clear an assignment. A verified Member can claim an unassigned task for themselves or release their own assignment. Other field edits still use the existing task API and permissions.

| Request | Successful response |
| --- | --- |
| `PATCH /api/todos/:todoId/assignee` with `{"assigneeId":"user-id"}` or `{"assigneeId":null}` | `{"changed":true,"assignee":{"id":"user-id","name":"Example"}}`. Null returns an empty assignment. A permitted no-op returns `changed:false`. |
| `GET /api/projects/:projectId/todos?assignee=me` | Existing backlog response with each result's `assignee`. Use `unassigned` or an explicit user ID as needed. |
| `GET /api/sprints/:sprintId/todos?assignee=unassigned` | Existing board columns filtered without changing their order. Sprint totals describe the whole sprint. |
| `GET /api/me/notifications?limit=25&unread=true` | `{"notifications":[...],"nextCursor":null}`. Pass a returned cursor as `cursor` on the next request. Order is newest first, with ID as the tie-breaker. |
| `GET /api/me/notifications/unread-count` | `{"count":2}` |
| `PATCH /api/me/notifications/:id/read` | 204. Repeating the operation keeps the first read timestamp. A hidden or foreign notification returns 404. |
| `POST /api/me/notifications/read-all` | 204. Updates visible notifications for the current account. |
| `GET /api/me/notification-preferences` | `{"preferences":{"task_assigned":false,"task_due_soon":false,"task_overdue":false,"sprint_ending_soon":false}}` |
| `PATCH /api/me/notification-preferences` with `{"task_assigned":true}` | The updated preferences. Fields are optional, but the object must contain at least one supported boolean. |

A notification contains `id`, `type`, `title`, `message`, ISO `createdAt` and nullable `readAt`. Task and sprint entries include authorized project and resource IDs. Invitation entries include only the invitation ID and are available through the existing received-invitations flow. The application adds the invitation alert only after a successful claim and uses the existing invitation email process. Server errors use the regular API envelope.

## Persistence and processing

Migration `009_task_assignment.sql` adds a nullable assignee and a composite membership foreign key. Removing membership clears the assignee in the same transaction. PostgreSQL and JSON keep names on user records. A task assignment event exists only for a changed, nonempty assignment. Notification preferences default to false for optional email, and in-app entries remain enabled. Self-assignment creates an in-app entry without an email. OTP and invitation email keep their existing behavior.

Task and sprint date-only values run through **the end of their UTC calendar day**. The due-soon and sprint windows start at midnight at the beginning of that date. Overdue runs once in the day following the deadline. The scheduler evaluates at most 50 candidates per batch, every 30 seconds. Project locks and unique recipient/type/event keys fence duplicate inserts. Editing a date changes the reminder key. The current assignee and current sprint status are verified again before creating an event and before email delivery. A claimed invitation is visible only while it remains available to that account.

Set `TASK_ASSIGNMENT=true` to enable M7.1. On PostgreSQL, also set `USER_PROFILE=true` and the existing team/OTP mock settings. By default, each start suppresses reminder windows that began before that start. To retain an explicit rollout cutoff across restarts, set `TASK_REMINDERS_FROM` to the same ISO UTC timestamp for all workers. Processing is intentionally limited to live windows to avoid flooding users with historical alerts. JSON scans task and sprint candidates in bounded slices. PostgreSQL uses the deadline indexes. The existing email outbox supplies leases, retries for known temporary failures and terminal handling for ambiguous sends. A verified address and a live preference are required at delivery. Email contains generic text, since a membership change can race the external provider after final validation.

## Separate PostgreSQL rollout

Schedule a separate approved maintenance window. Use the existing identity checks, backup verification, writer shutdown and advisory lock. Begin with the exact installed history. Apply 008 and its grants if the database is on 007, then 009 and `grantNotificationPrivileges`, in the ordered upgrade transaction. Existing todo privileges support assignment updates. Compare existing rows, new defaults, constraints, indexes, effective grants and normalized migration hashes before commit. If commit acknowledgement is lost, inspect the new state through an independent verified connection before deciding whether to retry. Once committed, enable the flags and verify read-only readiness using the actual application login. Local and isolated tests should use the mock provider.
