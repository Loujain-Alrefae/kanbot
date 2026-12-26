# Kanbot V1 — Final technical documentation

This record describes the shipped application and the evidence available at the V1 handover. Use the [operations guide](KANBOT_V1_OPERATIONS_GUIDE.md) for commands, incident handling, and recovery.

## Contents

1. [Project overview](#1-project-overview)
2. [System architecture](#2-system-architecture)
3. [Frontend](#3-frontend)
4. [Backend](#4-backend)
5. [PostgreSQL migration](#5-postgresql-migration)
6. [Database](#6-database)
7. [Security](#7-security)
8. [Email system](#8-email-system)
9. [AI integration](#9-ai-integration)
10. [Performance](#10-performance)
11. [Testing and validation](#11-testing-and-validation)
12. [Production deployment](#12-production-deployment)
13. [Backup and disaster recovery](#13-backup-and-disaster-recovery)
14. [Known limitations](#14-known-limitations)
15. [Final V1 status](#15-final-v1-status)

## 1. Project overview

Kanbot gives individuals and small project teams one place to manage work from backlog to sprint completion. V1 includes accounts with email verification, projects and shared workspaces, task assignment, a four-column sprint board, completed-sprint history, invitations, notifications and AI-assisted planning. The deployed sample data belongs to a private, verified account.

The client uses React 19, TypeScript, Vite, Tailwind CSS, Base UI primitives, TanStack Query, Zustand, Axios and dnd-kit. The API uses Node.js, Express 5, TypeScript, Zod and raw parameterized SQL via `pg`. Production stores data in Neon PostgreSQL 17. JSON remains an explicit local storage option.

## 2. System architecture

```mermaid
flowchart LR
  Browser["Browser · React SPA on Vercel"]
  API["Express API · Render"]
  Auth["Bearer JWT · project authorization"]
  Storage["Storage read/write transactions"]
  DB[("Neon PostgreSQL · kanbot_prod")]
  Workers["Registration, verification, invitation and notification outboxes · reminder worker"]
  Email["EmailJS"]
  AI["Gemini · OpenAI-compatible API"]
  Browser -->|"HTTPS JSON /api"| API
  API --> Auth
  Auth --> Storage
  Storage --> DB
  API --> Workers
  Workers --> Storage
  Workers --> Email
  API --> AI
```

Registration starts an email challenge, confirms the OTP, then consumes the registration proof to create the account and verification record. Password login or registration completion returns a JWT. Subsequent requests send it as a Bearer token. The API checks the current user and session version, then checks project access for domain operations.

Composition selects the storage adapter and email provider. Production readiness completes before the HTTP listener starts. Routes validate inputs, call authorization and domain services, and serialize records into API views. State changes and their associated notification or delivery records are written transactionally where the feature requires it. Delivery workers lease records and call EmailJS outside the business transaction. AI endpoints build project-scoped context before calling the configured provider and recheck access before returning or persisting results.

Sources: [application composition](../server/src/composition.ts), [route mounting](../server/src/app.ts), [HTTP lifecycle](../server/src/http-lifecycle.ts), [storage contract](../server/src/db/storage.ts).

## 3. Frontend

| Area | Implementation |
|---|---|
| Structure | `api/` holds HTTP adapters, `features/` holds domain screens, `hooks/` holds shared queries and mutations, `components/` holds shared UI and layout, and `store/` holds client state. |
| Routing | React Router separates guest and protected routes. Project routes verify access before mounting project content. Route modules and the authenticated shell load on demand. |
| Session state | Zustand persists the token in browser storage. Auth bootstrap reloads the user via `/auth/me`. A 401 for the current authenticated request clears the session. Session changes invalidate session-bound state and stale responses are ignored. |
| Server state | TanStack Query caches by resource and scope, e.g. project, filters and session. Query cancellation, scoped invalidation and project-specific placeholder data avoid replaying stale data across projects. |
| Errors | Axios normalizes API failures. Route boundaries, loading skeletons, retry states and form validation handle recoverable failures. Project access loss clears affected cache entries. |
| Layout and themes | Tailwind breakpoints provide a collapsible desktop sidebar and mobile menu. CSS tokens control colors in light and dark modes. Theme choice persists locally. The desktop notification trigger sits beside Theme Toggle, while the mobile header keeps its menu, brand and controls. |
| Notifications | One notification component supplies the trigger in the responsive header. It polls unread count while the page is active, lazily fetches the paginated feed when open, and invalidates the feed/count after read actions. |
| Board and DnD | dnd-kit drives pointer dragging. The card menu provides a keyboard-accessible move path. Moves optimistically update the board, serialize scheduler-sensitive operations and reconcile with the API. |

Implemented optimizations include lazy route imports, on-demand AI dialogs and drawer, deferred Markdown renderer, cached sprint data for active-sprint lookup, and memoized Backlog grouping and filters. The CSS-only Sky Blue change for In Review uses existing lane and dot tokens. Vite still emits separate route and feature chunks.

Sources: [router](../client/src/router.tsx), [API client](../client/src/api/client.ts), [auth store](../client/src/store/auth.store.ts), [optimistic moves](../client/src/hooks/useOptimisticMove.ts), [notification bell](../client/src/features/notifications/NotificationBell.tsx), [tokens](../client/src/index.css).

## 4. Backend

`index.ts` starts the lifecycle and `composition.ts` wires storage and services. `routes/` defines validated HTTP entry points, `services/` implements authorization and business operations, `db/` holds adapters and records, and `email/` and `ai/` manage provider integration. On shutdown the lifecycle stops admissions, drains active HTTP work, closes workers and closes storage.

The owner owns project-level destructive actions. Admins can manage sprints, delete tasks and perform allowed team management. Members can read and edit todos and use the permitted assistant actions. Team service rules further restrict admin actions, and accessing shared projects requires a matching verified email and active membership. Assignment targets a project member. Completing a sprint records an immutable historical snapshot of stats and moves unfinished work according to the selected destination. The API applies permissions independently of UI controls.

### Core API endpoints

Paths include the `/api` prefix. Health and registration/login are public; the other operations require a valid session and any resource permissions.

| Methods | Path | Purpose |
|---|---|---|
| GET | `/api/health` | HTTP health and API version. |
| POST | `/api/auth/registration/{start,confirm,complete}` | Request OTP, confirm code, complete registration. |
| POST | `/api/auth/login` | Sign in with email and password. |
| GET | `/api/auth/me`, `/api/auth/email-verification` | Current identity and verification status. |
| POST | `/api/auth/email-verification/{resend,confirm}` | Verify eligible existing accounts. |
| GET, PATCH | `/api/me/profile` | Read or edit account profile. |
| POST | `/api/me/change-password` | Verify current password, rotate password and invalidate existing tokens. |
| GET, POST | `/api/projects` | List owned/shared projects or create a project. |
| GET, PATCH, DELETE | `/api/projects/:projectId` | Read, edit or delete a project under the applicable permission. |
| GET, POST | `/api/projects/:projectId/todos` | List tasks with filters or create a task. |
| POST | `/api/projects/:projectId/todos/bulk` | Insert a batch of tasks. |
| GET, PATCH, DELETE | `/api/todos/:todoId` | Read, edit or delete a task. |
| POST | `/api/todos/:todoId/move` | Move or reorder a task in backlog or sprint. |
| PATCH | `/api/todos/:todoId/assignee` | Assign or unassign a task. |
| GET, POST | `/api/projects/:projectId/sprints` | List or plan sprints. |
| GET, PATCH, DELETE | `/api/sprints/:sprintId` | Read or edit a sprint, or delete an eligible planned sprint. |
| GET | `/api/sprints/:sprintId/todos` | Board columns and sprint data. |
| POST | `/api/sprints/:sprintId/{start,complete}` | Start or complete a sprint. |
| GET | `/api/projects/:projectId/members` | List permitted project members. |
| PATCH, DELETE | `/api/projects/:projectId/members/:userId` | Change a permitted role or remove a member. |
| GET, POST | `/api/projects/:projectId/invitations` | List or create project invitations. |
| POST | `/api/projects/:projectId/invitations/:invitationId/revoke` | Revoke an invitation. |
| GET, POST | `/api/me/invitations` (GET), `/api/me/invitations/claim` (POST) | List received invitations or claim a link. |
| POST | `/api/me/invitations/:invitationId/{accept,decline}` | Resolve a claimed invitation. |
| GET | `/api/me/notifications`, `/api/me/notifications/unread-count` | Read feed and badge count. |
| PATCH, POST | `/api/me/notifications/:id/read` (PATCH), `/api/me/notifications/read-all` (POST) | Mark one or all notices read. |
| GET, PATCH | `/api/me/notification-preferences` | Read or change notification email preferences. |
| GET | `/api/ai/status` | Read configured AI mode and model. |
| POST | `/api/projects/:projectId/ai/{generate-todos,plan-sprint,chat}` | Request AI suggestions, plan or chat. |
| POST | `/api/sprints/:sprintId/ai/summary` | Generate and persist a sprint summary where authorized. |

The legacy `POST /api/auth/register` serves the profile without secure registration. Production uses the OTP routes. Zod and storage-text validation reject malformed input. Error translation preserves domain conflicts and hides SQL details from HTTP clients; uncertain commit has a separate error path. Reminder and outbox workers share storage lifecycle and may pause when Render sleeps.

Sources: [routes](../server/src/routes), [project authorization](../server/src/services/project-authorization.ts), [error handler](../server/src/middleware/errorHandler.ts).

## 5. PostgreSQL migration

1. **Baseline and abstraction.** The JSON backend was backed up and covered by smoke and HTTP contract tests. Record types and the `Storage` interface separated persistence from routes. The JSON adapter retained its own transaction and recovery rules.
2. **Adapters and rehearsals.** The PostgreSQL adapter gained read and write conformance, scoped concurrency controls, readiness and isolated integration tests. JSON snapshot tooling audited exact values, ownership, counters and ordering, then rehearsed import with isolated targets and recovery evidence. These procedures are distinct from the fresh Production database provisioning.
3. **Schema evolution and rollout.** Migrations 001–009 added collaboration, secure email, profiles and notifications. Local cutover and M009 Staging used independently guarded schemas and credentials. Production was provisioned under its own marker, roles and schema. Normal startup runs readiness only.
4. **Integrity and recovery.** The migration runner stores version, filename and normalized SQL SHA-256. Production pins all nine checksums and checks a sealed schema fingerprint, object catalog and effective ACLs. Provisioning is explicit and advisory-locked. The production record documents verified custom-format archives and isolated restores.

PostgreSQL readers use a repeatable-read, read-only transaction. Writes use one leased connection, transaction-scoped advisory locks by business scope, and ordered operations. A confirmed failure rolls back. Loss of the commit acknowledgement yields `COMMIT_UNKNOWN`, discards the lease and fences writes on that storage instance. Availability of a new connection does not establish whether the old transaction committed. Reconcile before reopening writes. The pool handles idle connection errors and keeps a client-level error listener across checkout so a transient leased-client disconnect can fail the query without crashing Node. New reads can acquire a fresh client. Mutations and COMMIT are not retried blindly.

The JSON adapter serializes writers in one process, clones and validates the candidate, syncs a temporary sibling file, then replaces the target and publishes the new in-memory snapshot. Crash drills exercised process termination around replacement on Windows NTFS. The parent directory is not synced under the documented Windows limitation. An OS-wide crash or power-loss verdict was outside those drills.

| Migration | Purpose | Main changes |
|---|---|---|
| `001_initial.sql` | Core work model | Users, projects, sprints and todos, ownership and sprint relations, ordering identities and board indexes. |
| `002_project_members.sql` | Collaboration | Project members, owner membership backfill and deferred checks, invitation state and indexes. |
| `003_email_verification.sql` | Verify existing accounts | User/email-bound verification data, proof and delivery state, due and expiry indexes. |
| `004_secure_registration.sql` | Verify before account creation | Registration challenges, limited authorization and delivery state, normalized user email lookup. |
| `005_project_invitation_delivery.sql` | Durable invitation email | Invitation outbox with sealed secret, state, expiry, retry and lease metadata. |
| `006_email_otp.sql` | Switch to OTP | Invalidates older pending proof state, adds OTP attempt/send constraints and expiry rules. Preserves verified accounts and invitation state. |
| `007_registration_context.sql` | Bind registration to context | Closes earlier in-flight registration challenges and adds bounded recovery state. |
| `008_user_profile.sql` | Profile and credential rotation | Job title, bio and nonnegative session version. |
| `009_task_assignment.sql` | Assignment and notifications | Same-project member assignment, partial deadline indexes, notification feed, preferences and delivery tables. |

Sources: [migration design](../server/src/db/migration/design.md), [JSON storage design](../server/src/db/storage-design.md), [PostgreSQL write design](../server/src/db/postgres/write-design.md), [migration SQL](../server/src/db/postgres/migrations), [production guards](../server/src/db/postgres/production.ts).

## 6. Database

| Table | Responsibility and significant constraints/indexes |
|---|---|
| `users` | Account identity, unique email, password hash, profile and session version. Normalized email lookup supports registration. |
| `projects` | Owner, short key and numbering counters. Key unique per owner. Ownership and updated-time index. Deferred FK requires the owner membership. |
| `project_members` | Composite key `(project_id,user_id)`; Owner/Admin/Member roles. Owner membership must match the project owner. Membership lookup indexed by user. |
| `sprints` | Sprint lifecycle and JSONB completion stats/summary. Partial unique index permits one active sprint per project. Status, history and active-end-date indexes. |
| `todos` | Key, backlog/sprint placement, status, points, order and optional assignee. Composite references keep sprint and assignee in the same project. Assignee removal clears assignment. Indexes support board ordering, assignee lookup and deadlines. |
| `schema_migrations` | Separate migration ledger created by the runner. Version primary key, unique filename, SHA-256 and application time. |
| `project_invitations` | Project, inviter, optional claimant, normalized recipient, proof digest, role and resolution. A partial unique index prevents duplicate pending invitations for a project and recipient. |
| `email_verifications` | Per-user verification, with a composite FK to current user ID/email. Holds proof/session binding, OTP limits and delivery state. |
| `registration_challenges` | Pre-account state keyed by normalized email. Contains OTP and authorization digests, context recovery and delivery state. No user FK. |
| `project_invitation_deliveries` | At most one delivery row per invitation; sealed token, attempts, expiry, next attempt and lease. Cascades on invitation deletion. |
| `notifications` | Recipient/project event plus optional task, sprint or invitation reference. Event identity supports deduplication. Feed and partial unread indexes. |
| `notification_preferences` | At most one row per user for task assignment and deadline/sprint email preferences. |
| `notification_deliveries` | At most one mail delivery per notification, with bounded attempts, lease and due indexes. Cascades on notification deletion. |

```mermaid
erDiagram
  USERS ||--o{ PROJECTS : owns
  USERS ||--o{ PROJECT_MEMBERS : joins
  PROJECTS ||--|{ PROJECT_MEMBERS : includes
  PROJECT_MEMBERS ||--o| PROJECTS : identifies_owner
  PROJECTS ||--o{ SPRINTS : contains
  PROJECTS ||--o{ TODOS : contains
  SPRINTS o|--o{ TODOS : groups
  PROJECT_MEMBERS o|--o{ TODOS : assigned
  PROJECTS ||--o{ PROJECT_INVITATIONS : offers
  USERS ||--o{ PROJECT_INVITATIONS : sends
  USERS o|--o{ PROJECT_INVITATIONS : claims
  PROJECT_INVITATIONS ||--o| PROJECT_INVITATION_DELIVERIES : queues
  USERS ||--o| EMAIL_VERIFICATIONS : proves
  USERS ||--o{ NOTIFICATIONS : receives
  PROJECTS ||--o{ NOTIFICATIONS : scopes
  TODOS o|--o{ NOTIFICATIONS : references
  SPRINTS o|--o{ NOTIFICATIONS : references
  PROJECT_INVITATIONS o|--o{ NOTIFICATIONS : references
  USERS ||--o| NOTIFICATION_PREFERENCES : configures
  NOTIFICATIONS ||--o| NOTIFICATION_DELIVERIES : queues
  REGISTRATION_CHALLENGES {
    text email PK
  }
  SCHEMA_MIGRATIONS {
    integer version PK
    text filename UK
    text checksum
  }
```

The owner membership link applies only to the owner row. An unassigned todo has a null assignee; a backlog todo has a null sprint. Registration challenges and migration history are independent tables.

## 7. Security

- Passwords use salted scrypt. Verification compares fixed-length derived bytes with a timing-safe comparison. JWTs have a configured expiry and include the user ID and session version. Password rotation updates the hash and increments the version in the same account write.
- Six-digit OTPs are random, time-limited, attempt-limited and stored as keyed digests. Registration binds proof to a browser context and consumes it before creating the account. Existing-account verification also binds proof to the session. Outbox secrets needed for delivery are sealed with AES-256-GCM using a key separate from the OTP key.
- Invitations use random opaque tokens and persist their digests. Claim and acceptance validate recipient identity, expiry and state; the invited role is enforced on acceptance. Links use a fragment for the token and the frontend removes it from the visible URL after capture.
- Server checks re-read access for sensitive writes. Nonmembers are denied resource reads. A database role cannot be inferred from a UI role. Production separates migrator, app and backup reader logins. The migrator owns schema objects, the app receives scoped data privileges and the reader receives read access.
- Production uses the approved direct Neon endpoint, certificate and hostname validation, mandatory SCRAM channel binding, and independently checked markers, schema fingerprint and effective ACLs. Staging and local use different target guards and profiles. PUBLIC grants are removed during production setup while observed administrative Neon grants are preserved.
- Keep provider keys, database credentials and signing/encryption keys in the relevant server-side secret stores. Keep production credentials out of Git, process arguments, logs and frontend build variables.

Sources: [password](../server/src/lib/password.ts), [JWT](../server/src/lib/jwt.ts), [OTP secrets](../server/src/email/challenge-secrets.ts), [channel binding](../server/src/db/postgres/channel-binding.ts), [production ACL policy](../server/scripts/production-neon-acl.sql).

## 8. Email system

Production uses EmailJS with an approved sender, service configuration and distinct OTP and shared template IDs. The OTP template handles registration and account verification. The shared template handles invitation links and assignment/deadline/sprint notification messages. Outbox workers lease pending rows, check eligibility again before handoff, and track pending, sending, sent, failed, unknown and closed outcomes. Retryable temporary outcomes use bounded delayed retries before expiry; ambiguous handoff is recorded as unknown and is not automatically replayed. Notification preferences and current membership or assignment can suppress a queued delivery.

**Known deliverability issue:** Gmail placed OTP and invitation test messages in Spam even though EmailJS sent them successfully, according to the operator. Sending-provider success is evidence of handoff; placement in Inbox remains open work.

Sources: [email configuration](../server/src/email/config.ts), [EmailJS adapter](../server/src/email/emailjs.ts), [outbox](../server/src/email/outbox.ts), [notification outbox](../server/src/email/notification-outbox.ts).

## 9. AI integration

The backend sends `POST {AI_BASE_URL}/chat/completions` using an OpenAI-compatible client. Production uses Google Gemini with the operator-selected model. `AI_MODEL`, `AI_BASE_URL` and the private `AI_API_KEY` are server configuration. An empty key selects the local rule-based mock. The configured timeout defaults to 60 seconds; providers, malformed replies, aborts and timeouts are handled through the AI client/service. Structured suggestions and plans are validated against allowed values and available tasks.

V1 exposes chat, todo drafting, capacity-based sprint planning and sprint summaries. Estimate and stand-up workflows use scoped chat. Suggestions and plans remain drafts until the user applies them. An authorized summary operation saves its result. An earlier deployed AI check succeeded according to the operator; the final public acceptance run called no real AI provider.

Sources: [AI client](../server/src/ai/client.ts), [assistant service](../server/src/ai/assistant.service.ts), [AI routes](../server/src/routes/ai.routes.ts).

## 10. Performance

Chunk splitting isolates route and AI UI code from the initial path. Markdown is loaded on demand, Backlog groups are memoized, and board writes update relevant React Query data optimistically. PostgreSQL board and listing code batches assignee identities, shared projects, project stats and sprint todos. Scope-specific partial and compound indexes support membership, board sorting, deadlines and delivery queries. Pool error handling improves resilience and avoids process restarts on observed connection faults. Commit acknowledgement ambiguity still fences writes.

| Production browser capture | Observed value |
|---|---:|
| First Load | ~6.06 s |
| First Finish | 14.14 s |
| Next Finish | 11.93 s |
| Repeat visit Load | 0.943 s |
| Repeat visit Finish | 4.81 s |
| Transferred without cache | 379 KB |
| Transferred on repeat visit | 4.3 KB |

These are operator-reported observations from a small sample. Cache state, network and response time of external services affected the results. They are insufficient to establish a benchmark, capacity limit or proven cold start. In the separate public check, Health took 4.23 s initially and 1.68, 1.79 and 1.19 s on consecutive requests. The Render sleep state was unconfirmed. In Staging, the focused backlog measurement for 30 assigned tasks moved from 10.237 s to 3.404 s. Keep that result scoped to Staging. No Kanbot CLS result is attributed to Moneh, which is a separate project.

Sources: [board read routes](../server/src/routes/board-read.routes.ts), [PostgreSQL read operations](../server/src/db/postgres/read-operations.ts), [query count regression](../server/src/scripts/board-read-query-count.test.ts), [Staging record](../server/src/db/postgres/neon-staging-009-runbook.md).

## 11. Testing and validation

Results below describe prior recorded executions. This documentation pass ran no application tests. `BLOCKED` means the last validation lacked an authorized credential, environment or approval. `NOT RUN` means no execution evidence was supplied for the stated scope. `FAIL` is reserved for an observed failure of the feature or acceptance criterion.

### Local and isolated validation

| Area | Status | Recorded evidence |
|---|---|---|
| Frontend unit tests | PASS | 90/90 with Vitest after the final UI changes. |
| Frontend browser integration | PASS | Local fixture verified desktop/mobile, both themes, notification count, feed and settings, theme toggle and pointer drag-and-drop. |
| API smoke and HTTP contract | PASS | JSON fixture smoke 11/11 and contract 12/12 in the connection-resilience batch. |
| Storage and connection failure regressions | PASS | Eight isolated resilience tests for idle and active disconnects, reads, writes, COMMIT uncertainty, worker recovery and shutdown. Broader adapter suites exist; a fresh full matrix is NOT RUN here. |
| Production config, ACL, lifecycle, M009 and email | PASS | 56/56 in the final local Production review, including synthetic ACL checks on standalone PostgreSQL 17. |
| M009 Staging integration and persistence | PASS | Prior Staging validation reported 19 pass, zero failures, one expected skip, and 13/13 post-restart persistence checks. |
| Backup and recovery | PASS | Operator reported isolated local PostgreSQL restore with table counts and migration history matching. Cluster-wide role/ACL recreation is NOT RUN. |
| Build, typecheck and lint | PASS | Server typecheck/build and client type-checked Build plus ESLint succeeded in recorded reviews. |

### Production validation

| Area | Status | Evidence or remaining prerequisite |
|---|---|---|
| Health, CORS, anonymous API guard | PASS | Public live checks returned Health HTTP 200, correct CORS and anonymous projects HTTP 401. |
| Public UI and lazy routes | PASS | Browser executed Login/Register and observed deferred chunks with zero errors in the successful read-only run. |
| Registration, real OTP, verification, login | PASS | Operator verified the deployed flow, with the Spam placement issue recorded separately. |
| Projects and private Seed | PASS | Operator verified project listing and displayed seeded content. |
| Invitations | PASS | Operator reported receipt of real invitation mail. Acceptance, revocation and invited-role end-to-end coverage remain BLOCKED in the final Production round. |
| Shared with Me, Admin, Member, account isolation | BLOCKED | No final independent multi-account Production evidence. Requires approved accounts and a separate test project. |
| Task assignment and notifications | BLOCKED | Scoped Staging and local evidence exists. Final Production test data and notification-email approval are pending. |
| AI with real provider | BLOCKED | Earlier operator success was recorded. No approved paid request was sent in the final Production validation. |
| Light/Dark | PASS | Operator verified both modes after publishing the refinements. |
| Responsive authenticated UI | NOT RUN | Local desktop/mobile verification passed; equivalent final Production coverage was not recorded. |
| Drag and drop, Backlog/Sprint mutations | BLOCKED | Local drag-and-drop passed. Production writes need an approved non-Seed fixture. |
| Reload and logout/login persistence, session invalidation | NOT RUN | Can verify read-only persistence with an approved existing session. Credential rotation and old-token rejection require an approved test account. |
| Backup/restore | PASS | Operator reported final archive and isolated restore below. Full record equality and production role/ACL restoration are NOT RUN. |

Sources: [server test scripts](../server/package.json), [frontend test scripts](../client/package.json), [browser fixtures](../client/scripts), [production validation record](../server/src/db/postgres/production-runbook.md#production-validation-record). Counts reflect historical runs.

## 12. Production deployment

| Component | Configuration and provenance |
|---|---|
| Backend | [Render API](https://kanbot-m7cu.onrender.com/api). Operator-reported SHA `12949b8ef1c2ab87e7665a458a4bfbc2bbc6c563`, verified as the local merge commit for PostgreSQL V1. Render root `server/`, build `npm ci --include=dev && npm run build`, start `npm start`, Health `/api/health`. |
| Frontend | [Vercel](https://kanbot-five.vercel.app), operator-reported SHA `2a80c1c`. Production branch `main`, frontend root `client/`, Vite build `npm run build`, output `dist/`. Vercel rewrites SPA paths and separately serves the privacy policy. |
| Database | Neon Production PostgreSQL 17.12, database `kanbot`, schema `kanbot_prod`, history 001–009, operator-verified App and Reader access. |

The earlier independent public validation verified the compiled frontend API base and live API compatibility. Public endpoints do not expose deployment SHAs. The short Vercel SHA was unavailable in the local Git objects reviewed, so its commit contents and dashboard deployment metadata remain operator-supplied. Keep the approved settings and deployment revision in the platform records.

## 13. Backup and disaster recovery

| Attribute | Final operator-provided record |
|---|---|
| Format | PostgreSQL Custom Dump |
| Source version and schema | PostgreSQL 17.12, `kanbot_prod` |
| Date and size | 2026-12-26, 84,724 bytes |
| SHA-256 | `B812A4B327F2AFF0204A4CE9E03DCC51EE2B20382D00712D9FB2B2F763FC20E8` |
| Location | Restricted storage on the operator's device, outside this repository |
| Restore | RESTORE SUCCESS in an isolated PostgreSQL 17 cluster |
| Comparison | Row counts matched for 13/13 tables; 9/9 migration records matched, including filenames and checksums |
| Cleanup | Temporary restore cluster shutdown succeeded |

The comparison establishes count and migration-history agreement. It does not establish equality of every field value or test the recreation of Production roles and ACLs. The archive was not opened or rehashed during this documentation pass. See [backup and restore procedures](KANBOT_V1_OPERATIONS_GUIDE.md#8-backup-and-restore).

## 14. Known limitations

- Gmail Spam placement for OTP and invitations remains open. Sender reputation and an authenticated custom sending domain are future work.
- Timing captures are limited. Confirmed Render cold start and load testing remain NOT RUN. Render sleep can pause background workers and affect time-sensitive reminders.
- Final multi-account write, role isolation, assignment mail, real AI, and complete session-lifecycle coverage remain open as recorded in the validation table.
- A data archive alone cannot recreate or validate the operator's Production role grants. Test ACL restoration separately.
- The legacy READMEs describe earlier profiles. The client README's seed instructions no longer match the disabled local seed script or the explicit private-account Production Seed.

## 15. Final V1 status

V1 is deployed with PostgreSQL storage, verified registration and login, populated private demonstration data, and the final visual refinements. The available evidence includes isolated regression tests, public API/browser checks and the operator's final backup/restore record. Remaining work concerns scope-specific Production acceptance testing, deliverability and operational measurements. The documentation records those gaps without treating previous local or Staging results as equivalent to Production coverage.
