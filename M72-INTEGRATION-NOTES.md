# M7.2 integration notes

The historical manifest remains in the approved kanbot-m72-test workspace. Its SHA-256 at verification was 1397562D966BFE1B2BDC43454A23532ED08300491EEF88A10823BB0321AEB830.

All eight manifest entries under server/src and all nine migration hashes matched the original workspace. The upgraded local PostgreSQL profile still requires Mock Email. The backend environment example documents the five EmailJS settings with placeholders. A verified disposable PostgreSQL test database was unavailable, so PostgreSQL registration, team, and task-notification coverage remains pending.

The original workspace includes the approved Profile navigation, scroll and highlight behavior in NotificationBell.tsx, NotificationPreferences.tsx, preferences-navigation.ts, and ProfilePage.tsx. The browser fixtures use workspace-local screenshots and cover the approved navigation. The manual backlog bulk dialog was removed. Its bulk API remains in use by AI Task Generation. Preview-only notes, the root preview launcher, and the live EmailJS sender from the historical manifest were excluded from the integration.

The bell now uses the theme button’s outline surface, 40px button, and 20px icon. The unread badge is still absolutely positioned. The prior versions of server/.env.example and NotificationBell.tsx are recorded in [the backup hash ledger](backups/m72-final-20261224-001959-267/sha256.txt).

Run the m72-final-browser.mjs script with the after argument from client using Chrome configured for the existing browser fixture. The script starts the integrated application with temporary synthetic JSON, Mock Email, and Mock AI. Its screenshots are in [client/screenshots/m72-final](client/screenshots/m72-final).

Backend typecheck and build, frontend build and lint, and the targeted Chrome run passed. Chrome measured the feed refresh at 59.8 seconds after the initial requests settled, observed the unread-count refresh and the new synthetic assignment, and verified settings navigation and preference persistence after reload.
