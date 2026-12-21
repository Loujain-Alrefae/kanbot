# M4.3.1 permission preview

This preview uses disposable JSON data, Mock Email, and Mock AI. Use two PowerShell windows and keep both processes open during testing.

```powershell
Set-Location -LiteralPath 'C:\Users\NTC\Desktop\kanbot-m431-test\client'
$env:VITE_API_URL = 'http://127.0.0.1:4378/api'
npm.cmd run dev -- --host 127.0.0.1 --port 4377 --strictPort
```

```powershell
Set-Location -LiteralPath 'C:\Users\NTC\Desktop\kanbot-m431-test\client'
$env:KANBOT_TEST_CLIENT_PORT = '4377'
$env:KANBOT_TEST_API_PORT = '4378'
node
```

Enter these commands at the Node prompt.

```js
const { startAuthFixture } = await import('./scripts/auth-fixture.mjs')
const fixture = await startAuthFixture({ permissionDemo: true })
const deliveredInvitations = () => fixture.inbox.messages.filter(m => m.subject === 'Kanbot project invitation').map(m => ({ recipient: m.recipient.email, subject: m.subject }))
```

Open http://127.0.0.1:4377/login. All accounts below use `synthetic-project-password`.

| Account | Role |
| --- | --- |
| m42-owner@example.test | Owner of Team roadmap |
| m42-admin@example.test | Admin in Team roadmap and Owner of Personal roadmap |
| m42-member@example.test | Member in Team roadmap |
| m43-collaborator@example.test | Member for role changes and removal |

- Owner: open Members and Pending Invitations. Check both seeded invitations, invite an Admin, change the Collaborator role, or remove a member. Open Demo sprint to review Regenerate. In Empty sprint, confirm the saved summary reports insufficient activity.
- Admin: check that Pending Invitations contains your own Member invitation. Open Backlog to plan a sprint, then switch to Personal roadmap to check that its owner-only actions become available.
- Member: verify that team inviting and management actions, task deletion, sprint administration, and project settings actions are absent. Open the Board, choose Estimate notification settings, then select Estimate with AI and Apply. Use the form's save action to persist the chosen points. Open Ask AI on the board and request Daily stand-up. In Backlog, generate drafts and confirm explicitly before adding them.
- Member: open Sprints and select Demo sprint for a saved summary, Unwritten history for a completed sprint without a summary, and Empty sprint for the insufficient activity message. On the Board, View summary for Current sprint opens a read-only empty state.
- Role refresh: use separate browser profiles. Keep an administrative dialog open as Admin and demote the Admin as Owner. Return focus to the Admin window and check the dialog closes. Promote again and return focus. Confirm permissions update, then test removal with the disposable Collaborator. Refresh also occurs every 30 seconds in a focused project tab.

Run `await fixture.stop()` and then `.exit` at the Node prompt. Stop Vite with Ctrl+C.
