# M4.3 team and AI preview

The disposable Kanbot copy uses temporary JSON, Mock Email and the built-in Mock AI. Its backend is already compiled in the delivered preview. Use two PowerShell windows.

Start Vite in the first window.

    Set-Location -LiteralPath 'C:\Users\NTC\Desktop\kanbot-m43-test\client'
    $env:VITE_API_URL = 'http://127.0.0.1:4278/api'
    npm.cmd run dev -- --host 127.0.0.1 --port 4277 --strictPort

Start Node in the second window.

    Set-Location -LiteralPath 'C:\Users\NTC\Desktop\kanbot-m43-test\client'
    $env:KANBOT_TEST_CLIENT_PORT = '4277'
    $env:KANBOT_TEST_API_PORT = '4278'
    node

Enter these commands at the Node prompt.

    const { startAuthFixture } = await import('./scripts/auth-fixture.mjs')
    const fixture = await startAuthFixture({ teamDemo: true })
    const deliveredInvitations = () => fixture.inbox.messages.filter(m => m.subject === 'Kanbot project invitation').map(m => ({ recipient: m.recipient.email, subject: m.subject }))
    const readCode = (email) => fixture.inbox.messages.findLast(m => m.recipient.email === email)?.text.match(/Verification code: ([0-9]{6})/)?.[1]

Open http://127.0.0.1:4277/login. Each m42 account uses `synthetic-project-password`. Use separate browser profiles or sign out when switching identities.

| Address | Test access |
| --- | --- |
| m42-owner@example.test | Owner of Team roadmap |
| m42-admin@example.test | Admin in Team roadmap, Owner of Personal roadmap |
| m42-member@example.test | Member in Team roadmap |
| m42-outsider@example.test | No team membership |
| m43-collaborator@example.test | Extra Member for role changes and removal |

Open **Team roadmap → Members**. Search the directory. As Owner, open **Invite Member**, choose a role and enter an address under `example.test`. After the invitation is created, **Pending Invitations** shows its current status. Run `deliveredInvitations()` in the fixture terminal to verify that the Mock Email provider received the message. Matching recipient metadata confirms receipt by the mock. The function only prints the recipient and subject. Use the row menu to change the Collaborator role and confirm it. Use the Revoke action for a pending invitation and view its status in history.

As Admin, compare the Owner and Admin pending invitations. The Admin sees their own Member invitations and can select Member when creating a new one. As Member, open **Backlog → Ask AI** or **Generate todos with AI**, review suggested titles, then explicitly add the selected todos. Open **Sprints → Demo sprint** to view the saved summary. Owners and Admins can also plan sprints or generate summaries in the existing UI.

The legacy account `legacy-owner@example.test` uses `synthetic-legacy-password`. Open **Fixture project → Members**, follow **Verify Email**, request a code, and enter the digits returned by `readCode('legacy-owner@example.test')`. After verification, use **Continue** to return to the same Members page.

Run `await fixture.stop()` at the Node prompt to shut down the backend and delete its temporary JSON. Then use `.exit`, stop Vite with Ctrl+C and close the preview browser.

## Deferred work

- AI usage limits per user and distributed rate limiting.
- Delivery reconciliation, provider webhooks and idempotency, and live Mailjet integration.
- Measure Email Outbox polling costs on Neon.
- Revisit M4.1.2 recovery allowance exhaustion and resend delays using deployment telemetry before changing the total guessing cap.