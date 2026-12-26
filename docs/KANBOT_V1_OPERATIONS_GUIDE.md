# Kanbot V1 — Operations guide

Commands assume Windows PowerShell, an approved checkout and an operator authorized for the target. Commands under deployment or recovery are procedures for future execution. Refer to the [technical record](KANBOT_V1_FINAL_DOCUMENTATION.md) for architecture, evidence and known gaps.

## Contents

1. [Prerequisites](#1-prerequisites)
2. [Run locally](#2-run-locally)
3. [Environment settings](#3-environment-settings)
4. [Build and test](#4-build-and-test)
5. [Database and migrations](#5-database-and-migrations)
6. [Deployment](#6-deployment)
7. [Health and startup diagnosis](#7-health-and-startup-diagnosis)
8. [Backup and restore](#8-backup-and-restore)
9. [Recover from a database outage](#9-recover-from-a-database-outage)

## 1. Prerequisites

- Node.js and npm for both workspaces. The server declares Node `>=20`; use a maintained Node version compatible with the locked client Vite and lint dependencies. The recorded local verification used Node 22.19.0. Use the lockfiles and `npm ci`.
- PostgreSQL 17 tools for PostgreSQL development, isolated database tests, provisioning, dump and restore. Use an approved isolated PostgreSQL target for database tests.
- Two PowerShell terminals for local client and API. PowerShell uses `$env:NAME = 'value'` and `npm.cmd`; in a POSIX shell use `export NAME=value` and `npm`.
- V1 has no Redis dependency or Redis setup step. PostgreSQL holds the durable queues and transaction locks. The frontend cache lives in the browser.

## 2. Run locally

### Backend with disposable JSON and mock AI

From the repository root in an isolated development terminal, use a fresh fixture path and development-only settings. To avoid inheriting production settings, start from a clean environment with no production credentials loaded. dotenv is used at startup. The explicit nonexistent config path below keeps this run independent of any repository `.env`.

```powershell
Set-Location .\server
npm.cmd ci --include=dev
if ($LASTEXITCODE) { throw 'Backend install failed' }

$fixture = Join-Path ([System.IO.Path]::GetTempPath()) ('kanbot-dev-' + [Guid]::NewGuid().ToString('N') + '.json')
'{"users":[],"projects":[],"sprints":[],"todos":[]}' | Set-Content -LiteralPath $fixture -Encoding ascii
$env:DOTENV_CONFIG_PATH = "$fixture.unused"
$env:NODE_ENV = 'development'
$env:STORAGE = 'json'
$env:DATA_FILE = $fixture
$env:PORT = '4000'
$env:CLIENT_ORIGIN = 'http://localhost:5173'
$env:EMAIL_PROVIDER = 'off'
$env:AI_API_KEY = ''
$env:TASK_ASSIGNMENT = 'false'
npm.cmd run dev
```

Use the local registration flow to create a disposable account. The historical `npm run seed` exits with `SEED_DISABLED`. To exercise OTP and team delivery, use an approved synthetic mock-email fixture and the [email runbook](../server/src/email/runbook.md). The regular local launcher is not a mock inbox API. Do not select an operator's JSON data or backup file as a test target.

### Frontend

In the second terminal from the repository root:

```powershell
Set-Location .\client
npm.cmd ci --include=dev
if ($LASTEXITCODE) { throw 'Frontend install failed' }
$env:VITE_API_URL = 'http://localhost:4000/api'
npm.cmd run dev -- --host localhost --port 5173 --strictPort
```

Open `http://localhost:5173`. Keep that origin identical to `CLIENT_ORIGIN`; `localhost` and `127.0.0.1` are distinct browser origins. Vite compiles the API base into the client bundle, so rebuild after changing it.

### PostgreSQL local profiles

Use the [application design](../server/src/db/postgres/application-design.md) for the disposable test database and the [local cutover runbook](../server/src/db/migration/local-cutover-runbook.md) for the separately guarded local application. The local launcher is `server/scripts/start-local-postgres.ps1`. Its target and schema must be prepared and verified first. Upgraded local runtime uses mock email with the feature profile matching installed migrations. Staging and Production have independent scripts and identities.

## 3. Environment settings

The names and examples below use placeholders for operator-provided values. Enter secrets in the applicable platform or protected process environment. Never paste connection strings, keys, OTPs, or JWTs into chat, terminal transcripts or source files.

| Scope | Variables | Setting |
|---|---|---|
| Server HTTP | `NODE_ENV`, `PORT`, `CLIENT_ORIGIN` | Development or production profile, port, and approved frontend origin. Render supplies `PORT`. |
| Storage | `STORAGE`, `DATA_FILE` | Select `json` with <isolated JSON path>, or `postgres` with the database config below. |
| PostgreSQL runtime | `DATABASE_URL`, `POSTGRES_SCHEMA` | <runtime app URL>, approved schema. Production uses `kanbot_prod` and only the app login. |
| Production pinning | `NEON_PROD_HOST`, `NEON_PROD_EXCLUDED_STAGING_HOST` | <approved direct Production hostname> and <direct Staging hostname>. |
| Production feature profile | `USER_PROFILE`, `TASK_ASSIGNMENT` | Both `true`. Team routes are enabled with the configured email profile. |
| Session | `JWT_SECRET`, `JWT_EXPIRES_IN` | <production signing secret> and optional expiry, default `7d`. |
| Email | `EMAIL_PROVIDER`, `EMAIL_FROM_ADDRESS`, `EMAIL_FROM_NAME`, `APP_PUBLIC_URL` | `emailjs` for current Production, <approved sender>, optional sender name, <frontend HTTPS origin>. |
| Email protection | `EMAIL_OUTBOX_KEY`, `EMAIL_OTP_KEY`, `EMAIL_TIMEOUT_MS` | Two distinct persistent secrets, each 32 random bytes encoded as unpadded base64url; optional delivery timeout. Preserve the keys across restarts. |
| EmailJS | `EMAILJS_SERVICE_ID`, `EMAILJS_PUBLIC_KEY`, `EMAILJS_PRIVATE_KEY`, `EMAILJS_OTP_TEMPLATE_ID`, `EMAILJS_SHARED_TEMPLATE_ID` | Approved service/key/template settings from the operator. OTP and shared template IDs must differ. |
| AI | `AI_API_KEY`, `AI_BASE_URL`, `AI_MODEL`, `AI_TIMEOUT_MS` | <provider secret>, <OpenAI-compatible base URL>, <Gemini model ID>, and optional timeout. Empty key selects mock AI. |
| Reminders | `TASK_REMINDERS_FROM` | Optional valid date/timestamp cutoff where assignment is enabled. |
| Frontend | `VITE_API_URL` | <backend HTTPS origin>/api. This is a public build setting. |
| Operator CLI only | `NEON_PROD_SCHEMA`, `NEON_PROD_MIGRATOR_URL`, `NEON_PROD_APP_URL`, `NEON_PROD_READER_URL`, `KANBOT_PROD_DEMO_OWNER_ID` | Use only the specific roles required by the approved command. Keep operator settings out of Render and Vercel. |

Production URLs require the approved direct endpoint, certificate and hostname validation, and `sslmode=verify-full&channel_binding=require`. The [production runbook](../server/src/db/postgres/production-runbook.md) provides masked input for operator CLI variables. Database tests accept dedicated test configuration and must never fall back to `DATABASE_URL`.

## 4. Build and test

Commands below assume the repository root. Use an isolated environment for tests. The client Build includes TypeScript checks; the server has a separate Typecheck script. A separate server lint command is not defined.

```powershell
npm.cmd --prefix client run lint
npm.cmd --prefix client run test
npm.cmd --prefix client run build
npm.cmd --prefix server run typecheck
npm.cmd --prefix server run build
```

Select relevant server suites from [server/package.json](../server/package.json). For smoke and contract runs on the JSON fixture, explicitly set `STORAGE=json`; their scripts create test data independently.

```powershell
$env:STORAGE = 'json'
npm.cmd --prefix server run smoke
npm.cmd --prefix server run contract
npm.cmd --prefix server run test:json-storage
npm.cmd --prefix server run test:json-recovery
npm.cmd --prefix server run test:lifecycle
```

After building the server, run relevant compiled Production regression tests directly from the repository root. The ACL suite requires an explicitly approved local PostgreSQL 17 binary directory. It creates a temporary cluster in standalone mode with synthetic catalogs and opens no network listener. Without the variable it is reported as skipped.

```powershell
$env:KANBOT_OFFLINE_POSTGRES_BIN = Read-Host 'Approved local PostgreSQL 17 bin directory'
node --test .\server\dist\scripts\production-neon-acl.test.js .\server\dist\scripts\production-postgres.test.js
node --test .\server\dist\scripts\postgres-resilience.test.js
```

Storage conformance suites that need PostgreSQL require the separately provisioned isolated test target. Read the suite's fixture before running it. Staging M009 integration and benchmark scripts are operator tools tied to the Staging profile. They can write fixtures and should never point at Production.

## 5. Database and migrations

Application startup never applies migrations. The build copies the SQL into the compiled server layout and readiness compares the approved history before listening. The nine approved files are immutable for this release.

| Target | Procedure |
|---|---|
| Isolated PostgreSQL tests | Use the test ownership/target guards and setup in the [application design](../server/src/db/postgres/application-design.md). |
| Local PostgreSQL application | Follow the [local cutover](../server/src/db/migration/local-cutover-runbook.md) and reviewed local upgrade procedures. The local-final provisioner is for the original schema profile. |
| Staging M009 | Follow the dedicated [Staging runbook](../server/src/db/postgres/neon-staging-009-runbook.md). |
| Fresh Production target | After explicit approval, follow the [Production runbook](../server/src/db/postgres/production-runbook.md) for administrator SQL, Dashboard password setup, masked URLs and the commands below. |

The approved V1 Production target already contains Migrations 001–009. Reuse it for deployment and routine verification. For a separately approved fresh target, the explicit sequence from the repository root after Build is:

```powershell
node .\server\dist\scripts\production-postgres.js preflight
if ($LASTEXITCODE) { throw 'Production preflight failed' }
node .\server\dist\scripts\production-postgres.js provision
if ($LASTEXITCODE) { throw 'Provisioning failed; reconcile before retrying' }
node .\server\dist\scripts\production-postgres.js verify
if ($LASTEXITCODE) { throw 'App or Reader verification failed' }
```

`preflight` and `provision` use the operator's migrator URL. `verify` opens separate App and Reader connections. When verifying an existing target, use the read-only `verify` mode. Keep the shared `server/scripts/production-neon-acl.sql` asset in the deployed checkout. Startup reads the same ACL policy used by the administrator script.

## 6. Deployment

1. Confirm the approved commits and effective platform settings. Coordinate both deployments and retain the prior known-good compatible releases for rollback.
2. Deploy Backend to Render from the approved `main` revision. Root Directory `server/`, Build Command `npm ci --include=dev && npm run build`, Start Command `npm start`, Health Check `/api/health`. Keep migrations, owner/migrator/reader credentials, and Seed out of the service's build/start path.
3. Confirm the Render deployment SHA, startup readiness and HTTPS health. Run an authorized read against projects if a session is available. See [health and startup diagnosis](#7-health-and-startup-diagnosis).
4. Deploy the approved Frontend to Vercel from `main` with the `client/` root, Vite Build and `dist/` output. Set `VITE_API_URL=https://kanbot-m7cu.onrender.com/api`. Confirm that `CLIENT_ORIGIN` and `APP_PUBLIC_URL` point to `https://kanbot-five.vercel.app`. The platform's configured build controls govern when a deployment runs.
5. If approved and still needed, register and verify a private sample owner, obtain the owner's ID from their authenticated `GET /api/auth/me` response, then use `node .\server\dist\scripts\production-postgres.js seed-demo` from the protected operator session described in the runbook. The CLI uses the app role, verifies the account and caps the operation to the existing sample recipe. V1's Production Seed has already been reported successful.
6. Perform release smoke checks with an agreed scope. Keep authenticated test writes, real email and paid AI calls behind explicit approval. Confirm the backup and acceptance records.

## 7. Health and startup diagnosis

To check the approved public endpoint without credentials after release:

```powershell
Invoke-RestMethod -Uri 'https://kanbot-m7cu.onrender.com/api/health' -TimeoutSec 60
```

Expect HTTP 200, `status: ok`, V1 API version `1.0.0`, and an ISO timestamp. The route itself is an HTTP liveness check. Production database readiness is enforced before the listener starts. Confirm the deployment revision and approved Render configuration, then verify the startup line:

```text
Kanbot API listening on http://localhost:<PORT>/api
```

For a database-backed read, use the normal UI to list projects under an approved account. Keep the Authorization header and response data private.

| Signal | Operator check |
|---|---|
| No listener or Health fails after the deploy | Confirm deploy SHA, command, root directory and supplied port. Check first startup error tag and deployment logs. Allow for natural Render wake-up before grading the service unavailable. |
| `POSTGRES_PRODUCTION_PROFILE` or startup configuration refusal | Verify `NODE_ENV`, storage, schema, profile flags and EmailJS settings. Confirm private settings are available to the Backend process. |
| `POSTGRES_STARTUP_FAILED`, timeout, refused or reset connection | Check provider/network status, verified endpoint, runtime role and target port. Check CA trust, hostname and SCRAM channel binding. Review safe error tags. |
| Migration history, catalog or ACL error | Stop the rollout, capture safe diagnostic tags and verify target identity, filenames/checksums and expected grants with the approved read-only procedure. Keep startup free of migration actions. |
| Frontend network/CORS error | Confirm compiled API base (ending in `/api`), scheme and exact allowed origin, plus the active deployments. |
| Slow first request | Record client timing and check Render logs for a wake-up. Compare only with succeeding warm requests in the same region and session. Render Free can pause in-process workers while sleeping. |

If a new release fails readiness, hold the Frontend rollout and restore the prior compatible Backend release/configuration through the approved platform procedure. Treat a database restore as a separate incident decision.

## 8. Backup and restore

### Backup with the approved Reader

Use an authorized operator PowerShell session and native PostgreSQL 17 tools. Confirm the approved Production hostname independently. Follow the [runbook TLS settings](../server/src/db/postgres/production-runbook.md#1-confirm-production-and-prepare-the-database-roles). New archives go to restricted storage outside the checkout.

```powershell
if (-not $env:NEON_PROD_HOST) { throw 'Approved Production host required' }
$backupDir = (Resolve-Path -LiteralPath (Read-Host 'Restricted archive directory outside the repository')).Path
$archive = Join-Path $backupDir ('kanbot-' + [Guid]::NewGuid().ToString('N') + '.dump')
pg_dump -W -h $env:NEON_PROD_HOST -p 5432 -U kanbot_prod_reader -d kanbot --format=custom --schema=kanbot_prod "--file=$archive"
if ($LASTEXITCODE) { throw 'Backup failed' }
pg_restore --list $archive
if ($LASTEXITCODE) { throw 'Archive inspection failed' }
Get-FileHash -LiteralPath $archive -Algorithm SHA256
```

Record UTC date, approved revision/target, byte count and hash in a restricted operator log. Backups can contain personal data and retained protected state. Keep them out of source control and public sharing. For comparison with the source, record counts from a consistent observation and account for concurrent writes between the dump and the count queries.

### Validate restore on a disposable instance

Use a **separate** PowerShell session and a separately approved loopback PostgreSQL 17 cluster. Confirm host, port and data directory are isolated from existing app instances. The example uses port 55439 and a fresh database name. Use the local administrator of that disposable cluster and its approved client authentication settings.

```powershell
foreach ($name in @('PGHOSTADDR','PGSERVICE','PGSERVICEFILE','PGOPTIONS','PGPASSWORD','PGPASSFILE')) {
    [Environment]::SetEnvironmentVariable($name, $null, 'Process')
}
# The following two settings apply only to this confirmed disposable loopback instance.
$env:PGSSLMODE = 'disable'
$env:PGCHANNELBINDING = 'disable'
$restoreUser = Read-Host 'Disposable cluster administrator'
$restoreDb = 'kanbot_restore_' + [Guid]::NewGuid().ToString('N')
$archive = (Resolve-Path -LiteralPath (Read-Host 'Restricted archive path')).Path
Get-FileHash -LiteralPath $archive -Algorithm SHA256
# Compare the hash with the recorded value before continuing.
createdb -W -h 127.0.0.1 -p 55439 -U $restoreUser -T template0 $restoreDb
if ($LASTEXITCODE) { throw 'Disposable database creation failed' }
pg_restore -W -h 127.0.0.1 -p 55439 -U $restoreUser -d $restoreDb --exit-on-error --single-transaction --no-owner --no-privileges $archive
if ($LASTEXITCODE) { throw 'Restore failed' }
psql -X -W -h 127.0.0.1 -p 55439 -U $restoreUser -d $restoreDb -v ON_ERROR_STOP=1 -c 'SELECT version, filename, checksum FROM kanbot_prod.schema_migrations ORDER BY version'
if ($LASTEXITCODE) { throw 'History validation failed' }
```

Compare all nine history rows and checksums and the counts for all thirteen tables listed in the [database reference](KANBOT_V1_FINAL_DOCUMENTATION.md#6-database). Investigate differences before accepting the archive. Count comparison is distinct from full row comparison. The restore options above omit ownership and ACL reconstruction. After recording the results, stop the isolated cluster using its verified data directory. Any actual Production restore needs separate approval, a cutover plan and an examination of writes made since the archive.

## 9. Recover from a database outage

1. Capture the onset, safe error tags, affected operation types and whether the HTTP process remains available. Check Neon service state and the expected direct endpoint from the authorized operator environment.
2. If the failure was a temporary connection drop, let the pool discard broken leases. After connectivity returns, test Health and a permitted read through the application. This validates fresh connections without replaying writes.
3. If logs or responses report `COMMIT_UNKNOWN`, pause affected writes and preserve the original operation context in restricted incident records. Reconcile against committed database state when read access returns. A successful read or reconnect does not resolve an uncertain write. Keep the write fence in place until the operator explicitly confirms a safe recovery.
4. If the process is stopped or its storage remains fenced after reconciliation, follow the authorized Render restart or redeploy procedure for the approved compatible revision. Verify startup logs, Health, an authenticated read and a separately approved smoke write. Observe worker recovery and outstanding delivery states without replaying ambiguous mail or AI operations.
5. If correctness or integrity is in doubt, keep writers paused and verify a candidate backup in an isolated cluster. Switching to the historical JSON file after Production writes would omit newer PostgreSQL state. Production restoration and return to service require an approved reconciliation and cutover plan.
