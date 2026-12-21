# M4.1.2 local verification

Use Node.js 22+ and Chrome or Edge. Work in a disposable copy with its dependencies installed and with no production environment or data files. The fixture starts the compiled server on 127.0.0.1:4178 with an isolated JSON file, an in-memory MockEmailProvider, independent temporary keys, and a synthetic legacy account with one project.

1. In server/, run `npm.cmd run build`.
2. Run Vite from client/ in a dedicated PowerShell terminal.

       $env:VITE_API_URL = 'http://127.0.0.1:4178/api'
       npm.cmd run dev -- --host 127.0.0.1 --port 4177 --strictPort

3. For manual testing, open http://127.0.0.1:4177/register in a fresh browser profile. Open a separate terminal in client/ and run `node`, then enter:

       const { startAuthFixture, legacy } = await import('./scripts/auth-fixture.mjs')
       const fixture = await startAuthFixture()
       const readCode = (email) => fixture.inbox.messages.findLast((mail) => mail.recipient.email === email)?.text.match(/Verification code: ([0-9]{6})/)?.[1]

4. Enter a name, a synthetic address such as `owner@example.test`, and an eight-character or longer password twice. Click **Create account**. Once the mock worker delivers, enter `readCode('owner@example.test')` in the fixture REPL to view the synthetic code. Paste it into the browser and click **Verify & create account**. Log out and confirm that email and password alone work at **Log in**.
   To test a refresh, return to the registration form, re-enter the details, and use the latest active code. A second tab shares the recovery allowance and cannot spend the attempts in the original tab.

5. Log in using the synthetic `legacy.email` and `legacy.password` exposed by the REPL fixture. Open the fixture project before verification. Click **Verify email** and **Send verification code**, then use `readCode(legacy.email)`. Submit the code from the same browser session and confirm that the notice disappears on return to Projects.
6. In the REPL, run `await fixture.stop()` when finished. Stop Vite and close the test browser.

To run the Chrome regression instead of the manual fixture, start Chrome with a fresh profile and a local DevTools port, then run `node scripts/secure-auth-browser.mjs` from client/. The regression owns its fixture and disposable browser contexts.

    $chromePath = 'C:\Program Files\Google\Chrome\Application\chrome.exe'
    $profile = Join-Path ([System.IO.Path]::GetTempPath()) ('kanbot-m412-browser-' + [guid]::NewGuid().ToString('N'))
    & $chromePath "--user-data-dir=$profile" --remote-debugging-address=127.0.0.1 --remote-debugging-port=9228 about:blank

## Operational follow-ups

- Select an alternative live email provider and evaluate delivery reconciliation, webhooks, and provider idempotency.
- Measure one-second Email Outbox polling on Neon.
- Evaluate advanced abuse monitoring when deployment telemetry is available.
- Define legacy unverified account recovery, registration record retention, distributed rate limiting, and seed verification.
- Review Vite configuration warnings and JavaScript bundle size.