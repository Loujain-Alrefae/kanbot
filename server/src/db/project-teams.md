# M3.2 project teams

## Authorization

The authenticated user ID is the actor. Project IDs, including those resolved from todo and sprint IDs, identify the project. Keys remain unique per owner. The project record still owns the project and has exactly one owner membership. PostgreSQL uses Migration 002's deferred foreign keys. A JSON fixture without the membership collection derives owners from its projects. Once a collection is present, inconsistent ownership or references are rejected.

| Permission | Owner | Admin | Member |
| --- | --- | --- | --- |
| Read project, board, tasks, sprints, members, saved summaries | Yes | Yes | Yes |
| Create, edit, move, reorder and bulk-create tasks | Yes | Yes | Yes |
| Delete tasks, manage sprints, edit project name and description, plan sprints and generate sprint summaries with AI | Yes | Yes | No |
| AI chat and generating todo suggestions | Yes | Yes | Yes |
| Rename project key, delete project, change non-owner roles | Yes | No | No |
| Remove members | Admin or Member | Member only | No |
| Create, list, revoke invitations | All project invitations | Own Member invitations | No |

Shared access, management and use of recipient invitations require verified email. Owners can still access their existing projects without email verification. Membership writes and authorization checks use the project lock. Operations that change or delete the owner-scoped key acquire the owner lock first. AI releases storage before waiting on its provider, then checks the current authorization again before persisting a summary and returning a result. The authorization comparison includes a membership version for non-owners.

## HTTP contracts

All paths are relative to /api and require bearer authentication. Team responses carry Cache-Control: no-store. Use immutable project IDs when linking to shared projects.

- GET /projects keeps { projects } and includes role on every list entry.
- GET /projects/:projectId/members returns { members } with userId, name, role and joinedAt.
- PATCH /projects/:projectId/members/:userId accepts { role: "admin" | "member" } and returns { member: { userId, role } }.
- DELETE /projects/:projectId/members/:userId returns 204.
- GET /projects/:projectId/invitations returns { invitations }. POST on the same path accepts { email, role } and returns 201 with { invitation }.
- POST /projects/:projectId/invitations/:invitationId/revoke returns { invitation }.
- POST /me/invitations/claim accepts { token } and returns { invitation } plus projectName inside the invitation. It creates no membership.
- GET /me/invitations returns { invitations } for the actor's still-pending, eligible claims. POST /me/invitations/:invitationId/accept and /decline return { invitation }.
- Invitation views include id, projectId, email, role, inviterId, status, createdAt, expiresAt and resolvedAt. The mail challenge, digest, encryption metadata, account-existence checks, and delivery attempts have no public field.
- Errors use the existing envelope. A private or missing resource returns 404, a visible resource with an insufficient permission returns 403, conflicting states return 409, and team mutation requests are limited per account. Initiating an invitation with delivery unavailable returns 503; existing email verification requirements still apply.

M4 should show an invitation landing page at /invitations/view. Read the token from the fragment without logging or persisting it and clear it from the URL. Complete secure registration or sign in with the invited address, verify email, and explicitly POST the claim. Show separate Accept and Decline actions after claiming. A GET request must have no activation effect.

## Delivery and storage

Migration 005_project_invitation_delivery.sql adds a delivery table with a cascading invitation foreign key. Migration 002 remains the source of membership and invitation integrity. PostgreSQL uses the exact migration profile and column-specific grants. Teams with email enabled require the current email OTP and registration context schema through Migration 007. The teams-only profile uses Migration 005 when PROJECT_TEAMS=true and email is off. The historical Migration 001 path retains owner-only access, and PostgreSQL fixtures explicitly pinned to older profiles retain their compatibility. JSON uses its existing transactional adapter. Historical import tools keep their original allowlist and reject newer collections they cannot preserve.

The invitation stores a token digest. Its associated outbox row stores the sealed token. The invitation and a runnable delivery are committed in the same transaction. The 201 response confirms creation. The worker polls durable storage at startup and once per second, independently of HTTP. It also recovers the M3.2 placeholder where a zero-attempt pending row has its next attempt set to the invitation expiry. The worker still checks expiry, invitation state and inviter eligibility before claiming under the project lock. Existing rows need no backfill or schema change.

A lost invitation commit acknowledgement still yields 500 and fences that adapter. The application does not repeat the write. A healthy PostgreSQL adapter can process an invitation and delivery that it independently observes committed. If an adapter is fenced, follow the existing reconciliation procedure before reopening it. JSON requires a reconciled file and a single writer. Recovery only uses durable committed work.

A durable claim precedes the provider call. The worker releases the project lock during the call, then persists the outcome only while it still owns the lease. A confirmed transient provider failure or a read failure known to precede sending schedules the same challenge with bounded backoff. A permanent failure ends automatic delivery. A provider timeout, an expired sending lease or a lost record of the outcome can leave status unknown. Unknown sends are never automatically repeated. Inspect provider evidence when available, and coordinate revoke and replacement only if still needed. Revocation, decline, acceptance, expiry and loss of inviter eligibility stop future sends. A previously started provider call may still deliver a link whose invitation is no longer usable.

The application does not expose a delivery status in M4's invitation API. Pending describes the invitation, and submitted describes only provider acceptance, which does not establish mailbox delivery. There is no resend API in this phase.

Accept checks verified ownership of the claimed invitation, current inviter authority and membership under the project lock. It commits membership and invitation status together. Decline and revoke use the same lock and invalidate pending delivery. Demotion or removal revokes invitations from a user that no longer has the right to issue them.

## Release boundaries

Live email remains deferred. Brevo sending is permanently disabled on the current account and no alternate provider is selected. Post-production work includes the separate legacy address recovery policy, retention of inactive registration and invitation records, cross-instance rate limits, seed validation, and deployment/migration for the approved target. Tests use synthetic data, mock mail, mock AI, temporary JSON, and a dedicated local PostgreSQL test database.
