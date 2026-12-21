# B4.5 local cutover

For the approved 001–007 startup profiles and the separately approved upgrade, see [Local PostgreSQL upgrade from 001 to 007](./local-upgrade-001-007.md).

## Daily startup

Start the existing local PostgreSQL 17 Windows service if it is stopped. Inspect the service name before starting it. The expected endpoint is `127.0.0.1:5432`. Set up the ignored `server/local-migration.local.json` before using this runbook.

```json
{
  "backupPath": "C:/path/to/kanbot-backups/verified-backup.bak",
  "source": { "sha256": "<approved source fingerprint>", "bytes": 0 },
  "localFinal": { "databaseOid": "<approved database OID>", "schemaOid": "<approved schema OID>" }
}
```

Replace the example metadata with the approved fingerprint, byte count and backup path from the protected source and the destination OIDs recorded in the verified Manifest. The file contains no credentials and should stay local. The runtime validates these OIDs and the migration checksum against PostgreSQL before it starts.

```powershell
Get-Service -Name '*postgres*'
& 'C:\Program Files\PostgreSQL\17\bin\pg_isready.exe' -h 127.0.0.1 -p 5432 -d kanbot_local
```

In the backend console:

```powershell
Set-Location -LiteralPath '.\server' # From the repository root
npm.cmd run build
if ($LASTEXITCODE -ne 0) { throw 'Build failed.' }
powershell.exe -NoProfile -ExecutionPolicy Bypass -File '.\scripts\start-local-postgres.ps1'
```

The owner approved local writes after the committed B4.4 attempt independently matched the protected snapshot and real login succeeded. PostgreSQL is the authority for new changes. The daily launcher checks for earlier Kanbot processes and requests only the `kanbot_local_app` password at a masked local prompt. It uses `STORAGE=postgres`, `POSTGRES_SCHEMA=kanbot` and a process-scoped `DATABASE_URL` pinned to `kanbot_local_app@127.0.0.1:5432/kanbot_local`. The app uses the configured port and binds to IPv4 loopback. Daily startup does not compare the live database with the old JSON snapshot.

The backend checks database and schema OIDs, marker, login and privileges, migration checksum, and table readiness before listening. The composition uses one PostgreSQL adapter for reads and writes and the existing lifecycle. A connection or readiness failure aborts before HTTP startup. Normal startup runs no migrations and has no fallback. Existing JWT, expiration, CORS and AI settings stay in effect. With the local AI key configured, the existing `AI_MODEL=gemini-3.5-flash-lite` is used. Synthetic tests explicitly select mock AI.

In a second console, start the existing Vite dev server. In the example the backend port is the default `4000`. Use the actual backend port if different, and keep the normal frontend origin allowed by backend CORS.

```powershell
Set-Location -LiteralPath '.\client' # From the repository root
$previousApi = [Environment]::GetEnvironmentVariable('VITE_API_URL','Process')
try {
    $env:VITE_API_URL = 'http://127.0.0.1:4000/api'
    npm.cmd run dev
} finally {
    [Environment]::SetEnvironmentVariable('VITE_API_URL',$previousApi,'Process')
}
```

Use the local URL printed by Vite. Check `/api/health` on the backend, then sign in through the UI with the existing user's original password. Check the browser network statuses for `POST /api/auth/login`, `GET /api/auth/me` and `GET /api/projects`. Confirm that the existing two projects, three sprints, 24 tasks and 11 backlog tasks are visible in their expected contexts. View historical stats and the saved summary. Check searches and filters, including existing Arabic or Unicode text. Sign out, confirm access is rejected without the token, submit an incorrect password once and check that login returns 401, then sign in successfully again. Keep tokens, hashes and passwords out of reports.

Press Ctrl+C in each console to stop the frontend and backend. The backend drains request work and closes the pool using the existing lifecycle. If it cannot connect, check the service and inspect the startup code before retrying. Keep JSON writers stopped and retain the original JSON, backups and B4.4 manifests.

## Approved live persistence check

Run the check only against the backend started by the daily launcher. Provide its port when it differs from 4000. The helper uses the existing account and checks an incorrect password once, then creates one test project, two sprints and two todos. It verifies editing, reordering, sprint completion and carry-over. Save the emitted `ProjectId` and `RunId`. If an operation ends ambiguously, keep the test project and reconcile it using those identifiers. Do not rerun Exercise automatically.

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File '.\scripts\check-local-postgres-persistence.ps1' -Mode Exercise
```

In the UI, open only that test project for the real AI check. With the model shown as `gemini-3.5-flash-lite` by `GET /api/ai/status`, request a single suggestion with synthetic text and inspect `source: ai` in the response. Leave the suggestion unsaved. On Seed projects, view an existing summary from the associated sprint details. Avoid opening a summary action that auto-generates missing content or clicking Regenerate on Seed data.

Use the read-only PostgreSQL login for the independent check. When prompted, use the PostgreSQL password for `kanbot_local_reader`.

```powershell
$projectId = Read-Host 'ProjectId from Exercise'
& 'C:\Program Files\PostgreSQL\17\bin\psql.exe' -X -h 127.0.0.1 -p 5432 -U kanbot_local_reader -d kanbot_local -W -v ON_ERROR_STOP=1 -v "probe_id=$projectId"
```

In `psql`:

```sql
BEGIN READ ONLY;
SELECT id, key, next_todo_number, next_sprint_number FROM kanbot.projects WHERE id = :'probe_id';
SELECT id, status, completed_stats->>'carriedOver' AS carried_over
FROM kanbot.sprints WHERE project_id = :'probe_id' ORDER BY insertion_ordinal;
SELECT id, key, sprint_id, status, todo_order, completed_at IS NOT NULL AS completed
FROM kanbot.todos WHERE project_id = :'probe_id' ORDER BY insertion_ordinal;
ROLLBACK;
\quit
```

Stop Backend with Ctrl+C and restart it with the daily launcher. Then enter the two identifiers at the prompts below and compare the IDs printed by Verify to the Exercise output. Check that the existing Seed records are still visible before Cleanup.

```powershell
$projectId = Read-Host 'ProjectId from Exercise'
$runId = Read-Host 'RunId from Exercise'
powershell.exe -NoProfile -ExecutionPolicy Bypass -File '.\scripts\check-local-postgres-persistence.ps1' -Mode Verify -ProjectId $projectId -RunId $runId
if ($LASTEXITCODE -ne 0) { throw 'Persistence verification failed. Preserve the test records.' }
```

After checking persistence and the original records, run Cleanup separately:

```powershell
$projectKey = Read-Host 'ProjectKey from Exercise'
powershell.exe -NoProfile -ExecutionPolicy Bypass -File '.\scripts\check-local-postgres-persistence.ps1' -Mode Cleanup -ProjectId $projectId -RunId $runId -ProjectKey $projectKey
```

Verify prints the failed Exercise checks if the test project was edited manually. Its assertion still requires the exact Exercise result. Cleanup checks the exercise project ID, run marker in its original name and project key before deleting only that project through the authenticated API. Its sprints and todos are removed by the project's foreign keys. Cleanup can be used after manual persistence verification even if the exact Exercise assertions report differences.

After cleanup, close the app and use `local-final.ps1 -Mode Verify` separately if you need to compare the original fields and relationships against B4.4. Inspect the new Manifest. Legitimate edits after cutover appear in `differences` and are retained. The advanced identity sequences can produce `destination-mismatch` and entries in `internalMismatches` for `projects`, `sprints` and `todos`, even when every application row matches. Record these changes and keep the new sequence values. Recheck the JSON and backup fingerprints. Failure, concurrency and other destructive scenarios belong in the synthetic test database.

## Rollback

Before any successful or ambiguous PostgreSQL write, stop the app, independently verify the approved PostgreSQL image and verify the original JSON digest before considering a return to JSON. After writes start, freeze writes and retain PostgreSQL data and evidence. Reconcile or export all new changes and obtain approval before returning to JSON. Treat ambiguous outcomes as potentially committed, and never retry automatically. This local procedure does not change Render.
