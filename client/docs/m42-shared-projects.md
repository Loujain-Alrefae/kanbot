# M4.2 local preview on Windows

Use a disposable copy of Kanbot containing the current client and server sources and dependencies. Keep environment and runtime data files outside the copy. The fixture uses loopback HTTP, temporary JSON, Mock Email and the built-in offline Mock AI. Its synthetic data is discarded by `fixture.stop()`.

Build the server from PowerShell in the disposable copy.

    Set-Location -LiteralPath 'C:\path\to\disposable\kanbot\server'
    npm.cmd run build

Start Vite in a dedicated PowerShell window.

    Set-Location -LiteralPath 'C:\path\to\disposable\kanbot\client'
    $env:VITE_API_URL = 'http://127.0.0.1:4178/api'
    npm.cmd run dev -- --host 127.0.0.1 --port 4177 --strictPort

Start Node in another PowerShell window from the same client directory. Enter the following in the Node REPL.

    const { startAuthFixture, legacy } = await import('./scripts/auth-fixture.mjs')
    const { actors, projectPassword, projects } = await import('./scripts/project-fixture.mjs')
    const fixture = await startAuthFixture({ teams: true })
    const readCode = (email) => fixture.inbox.messages.findLast((mail) => mail.recipient.email === email)?.text.match(/Verification code: ([0-9]{6})/)?.[1]

Open http://127.0.0.1:4177/register in a fresh browser profile. Enter a name, an address such as `owner@example.test` and a test password. Run `readCode('owner@example.test')` after requesting the code, paste the digits into any box, then select **Verify & create account**.

Use http://127.0.0.1:4177/login to try the following accounts. The four M4.2 accounts use `synthetic-project-password`.

| Address | Local projects |
| --- | --- |
| m42-owner@example.test | Owner of Team roadmap |
| m42-admin@example.test | Admin in Team roadmap and Owner of Personal roadmap |
| m42-member@example.test | Member in Team roadmap |
| m42-outsider@example.test | No projects |
| legacy-owner@example.test | Owner of Fixture project, with email verification pending |

The legacy account uses `synthetic-legacy-password`. Sign out between accounts, or use separate browser profiles. Compare the three project filters and switch between the two roadmaps with the admin account. They intentionally have the same project key. For the legacy account, choose **Verify email** and **Send verification code**, then run `readCode(legacy.email)` and confirm in the same login session.

Create a sprint from the Team roadmap backlog using the Owner or Admin account, start it, and select **Summarize** on the board to save a Mock AI summary. The Member can open that summary under **Sprints**. Use **Add multiple todos** to create backlog entries and use the drag handles to move or reorder them.

For the automated scenarios, stop the manual fixture with `await fixture.stop()` and start Chrome with a disposable profile and a local DevTools port. The scripts each start and stop their own fixture. Run them sequentially from client/.

    $chromePath = 'C:\Program Files\Google\Chrome\Application\chrome.exe'
    $profile = Join-Path ([System.IO.Path]::GetTempPath()) ('kanbot-m42-browser-' + [guid]::NewGuid().ToString('N'))
    & $chromePath "--user-data-dir=$profile" --remote-debugging-address=127.0.0.1 --remote-debugging-port=9228 about:blank
    node scripts/secure-auth-browser.mjs
    node scripts/project-access-browser.mjs

At the end, execute `await fixture.stop()` if the manual fixture is still running, close the test browser, and stop Vite with Ctrl+C.

## Project access refresh

The list returned by GET /projects is the source of roles. Project create, read and update responses return project details. The client refreshes the list on relevant mutations and rejected access, and uses React Query focus and reconnect refreshes for changes made in other sessions. Confirmed project access loss returns to Projects and discards project-scoped cache entries. Role updates made by another client are visible after the next refresh or access check.