# M4.4 invitation and cache preview

The desktop preview runs against temporary JSON, Mock Email and Mock AI. Its backend is already compiled. Use two PowerShell windows.

```powershell
Set-Location -LiteralPath 'C:\Users\NTC\Desktop\kanbot-m44-test\client'
$env:VITE_API_URL = 'http://127.0.0.1:4478/api'
npm.cmd run dev -- --host 127.0.0.1 --port 4477 --strictPort
```

```powershell
Set-Location -LiteralPath 'C:\Users\NTC\Desktop\kanbot-m44-test\client'
$env:KANBOT_TEST_CLIENT_PORT = '4477'
$env:KANBOT_TEST_API_PORT = '4478'
node
```

At the Node prompt, start the local fixture and define the inbox helpers.

```js
const { startInvitationFixture, inviteLink, readCode } = await import('./scripts/invitation-fixture.mjs')
const fixture = await startInvitationFixture()
const listMockMail = () => fixture.inbox.messages.map(({ recipient, subject }) => ({ recipient: recipient.email, subject }))
const linkFor = (email, index) => inviteLink(fixture.inbox, email, index)
const codeFor = (email) => readCode(fixture.inbox, email)
```

Open http://127.0.0.1:4477/login. The Team roadmap accounts use `synthetic-project-password`. The legacy account uses `synthetic-legacy-password`.

| Address | Test access |
| --- | --- |
| m42-owner@example.test | Owner of Team roadmap |
| m42-admin@example.test | Admin of Team roadmap and Owner of Personal roadmap |
| m42-member@example.test | Member of Team roadmap |
| m42-outsider@example.test | Verified recipient, initially without team membership, owns Separate workspace |
| legacy-owner@example.test | Existing account that requires email verification |
| m44-new@example.test | Address for secure registration from an invitation |

The values returned by `linkFor` and `codeFor` are disposable test credentials. Use them only in these local test windows. Keep them out of screenshots and shared logs.

## Manual checklist

1. **Existing recipient.** Run `linkFor('m42-outsider@example.test', 1)`. Open the link in a separate browser profile. Check the fragment disappears. Before signing in, reload and check the page asks you to reopen the email link. Reopen it and log in. The claimed invitation appears under Received Invitations. Reload and verify the invitation is still listed. Click Accept Invitation and verify Team roadmap appears under Shared with Me and in the project switcher with Member access.
2. **New recipient.** Run `linkFor('m44-new@example.test', 0)`. Choose Create account and enter the synthetic address. Run `codeFor('m44-new@example.test')` after requesting the code. Enter the six digits, complete registration, and confirm the invitation awaits a decision. Click Accept Invitation.
3. **Wrong account and legacy OTP.** Open `linkFor('legacy-owner@example.test', 0)` while signed in as Owner. Check the generic error contains no project details. Use Switch account and sign in with the legacy account. Verify Email, request OTP, then enter `codeFor('legacy-owner@example.test')` in the verification form. Choose Continue. Click Decline Invitation and reopen the same link to confirm it can no longer be used.
4. **Unavailable invitations.** Open `linkFor('m42-outsider@example.test', 0)` as the existing recipient for the expired link. Open `linkFor('legacy-owner@example.test', 1)` in the verified legacy session for the revoked link. Check that both show the generic unavailable state.
5. **Account-bound inbox.** Sign in as the existing recipient and open Received Invitations from Projects. Personal roadmap is already claimed and awaiting a decision. Decline it and confirm it never appears among shared projects.
6. **Access revocation.** As the existing recipient after accepting Team roadmap, visit its Backlog, Board, Sprints and Members, and send an Ask AI prompt. In a separate profile sign in as Owner and remove that user. Return focus to the existing recipient's project tab. Check the safe redirect and confirm Separate workspace remains available. Reopening the old invitation must leave Team roadmap inaccessible.
7. **Session isolation.** Sign out and sign in as another role in the same profile. Check projects, received invitations and AI chat are scoped to that user. Open two tabs in the same profile and sign out in one. The second tab must refresh its session-bound state.
8. **Role regression.** Confirm Member can estimate story points and request daily stand-up, and can read a saved summary. Confirm sprint management, team invitations and Regenerate remain unavailable to Member.

Run `await fixture.stop()` and `.exit` at the Node prompt. Stop Vite with Ctrl+C.
