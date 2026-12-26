# Kanbot production provisioning and deployment

Execute these steps after production approval with the exact reviewed revision. Stop on any unexpected identity, permission, migration, or commit result. Keep the existing P1 and M009 staging environments separate. Use no transcripts or shell history entries containing credentials.

## Production validation record

- Production operator checks passed for `preflight`, `provision` with Migrations 001–009, and `verify` with both the app and reader logins.
- A production archive was backed up and restored into an isolated PostgreSQL 17 instance. All 13 tables, their row counts, and all nine migration records and checksums matched. The isolated instance was stopped after verification.
- The restore did not recreate or verify database roles, ownership, or ACLs. Production role access was checked separately by `verify`.
- Render, Vercel, and EmailJS settings were reviewed. AI passed on the currently deployed release. The smoke checks below apply to the new production release.

For this provisioned target, proceed to deployment after approval. Keep the preparation and backup commands for future approved operations.

## 1. Confirm production and prepare the database roles

In the Neon dashboard verify project `kanbot`, branch `production`, direct endpoint, database `kanbot`, and owner `kanbot_owner`. Compare the endpoint with Staging using the dashboard before opening a connection. Confirm the empty PostgreSQL 17 UTF-8 database, NULL marker, and absence of production roles. Start from the repository root in an isolated PowerShell session with PostgreSQL 17 client tools on PATH.

```powershell
$env:NEON_PROD_HOST = Read-Host 'Approved direct production hostname'
$env:NEON_PROD_EXCLUDED_STAGING_HOST = Read-Host 'Direct staging hostname for exclusion'
$env:NEON_PROD_SCHEMA = 'kanbot_prod'
$direct = '^ep-(?![a-z0-9-]*-pooler\.)[a-z0-9-]+(?:\.[a-z0-9-]+)+\.neon\.tech$'
if ($env:NEON_PROD_HOST -cnotmatch $direct -or $env:NEON_PROD_EXCLUDED_STAGING_HOST -cnotmatch $direct -or
    $env:NEON_PROD_HOST -eq $env:NEON_PROD_EXCLUDED_STAGING_HOST) { throw 'Incorrect endpoints' }
foreach ($name in @('PGHOSTADDR','PGSERVICE','PGSERVICEFILE','PGOPTIONS','PGPASSWORD','PGPASSFILE')) {
    [Environment]::SetEnvironmentVariable($name, $null, 'Process')
}
$env:PGSSLROOTCERT = 'system' # Or an approved external Mozilla CA bundle for native tools.
$env:PGSSLMODE = 'verify-full'
$env:PGCHANNELBINDING = 'require'
$env:PGCONNECT_TIMEOUT = '30'
psql -X -W -h $env:NEON_PROD_HOST -p 5432 -U kanbot_owner -d kanbot -v ON_ERROR_STOP=1
```

In psql run `\conninfo` and compare the host, TLS status, user and database to the approved values. Check the baseline with read-only queries before any writes.

```sql
SELECT version(), current_database(), current_user, pg_encoding_to_char(encoding),
       pg_get_userbyid(datdba), shobj_description(oid, 'pg_database')
FROM pg_database WHERE datname=current_database();
SELECT n.nspname, c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema';
SELECT rolname FROM pg_roles WHERE rolname IN ('kanbot_prod_migrator','kanbot_prod_app','kanbot_prod_reader');
```

If this is the approved first setup and both object and role lists are empty, run the reviewed administrator script from the psql session. It revokes PUBLIC database and public-schema grants, creates the roles with LOGIN disabled, and records the production database marker. The database owner is the only allowed administrator membership, with ADMIN enabled and INHERIT and SET disabled. Unexplained memberships or grants require investigation.

The administrator script loads `production-neon-acl.sql` from its own directory, and the Node production checks use the same policy. Keep this file with the deployment's server scripts. The policy checks the observed Neon grants from `cloud_admin` to `neon_superuser` on defaults for relations and sequences in `public`, and the observed database ACL. Before setup PUBLIC has CONNECT and TEMPORARY. After setup those privileges are removed, the migrator has CONNECT and CREATE, and the app and reader have CONNECT only. The observed Neon administrative grants are preserved. If either ACL check refuses the target, inspect the catalog with a read-only query and reconcile the exact difference before proceeding.

```sql
\i server/scripts/production-admin.sql
```

Neon rejected psql's `\password` because its password management requires plaintext input and psql submits a pre-encrypted password verifier. The final passwords were assigned using **Reset Password** in the Neon Dashboard on the approved production branch. Use distinct random passwords stored in the production password manager. Keep them out of SQL, command history, and logs. Skip role creation and password changes for the provisioned target. A partial administrator setup requires reconciliation before proceeding.

Complete the following login step for new roles and use the Dashboard reset action to establish their passwords. If the Dashboard requires LOGIN before it exposes the reset action, enable it only for these new roles, then complete each reset before opening any operator or application connection with those roles.

```sql
BEGIN;
ALTER ROLE kanbot_prod_migrator LOGIN;
ALTER ROLE kanbot_prod_app LOGIN;
ALTER ROLE kanbot_prod_reader LOGIN;
COMMIT;
\quit
```

## 2. Run preflight, provision, and verify

Use masked prompts to load the approved role URLs. Each URL identifies the approved direct production endpoint on port 5432, database `kanbot`, and the corresponding role, with `sslmode=verify-full&channel_binding=require`. URL-encode the password component before entering the URL. The Node CLI uses Node's trusted CA roots and validates both hostname and SCRAM channel binding. Resolve any trust failure before continuing.

```powershell
function Set-ProductionSecret([string]$Name, [string]$Prompt) {
    $secret = Read-Host $Prompt -AsSecureString
    try {
        if (!$secret.Length) { throw 'A value is required' }
        $credential = [pscredential]::new('production', $secret)
        [Environment]::SetEnvironmentVariable($Name, $credential.GetNetworkCredential().Password, 'Process')
    } finally { $secret.Dispose() }
}
npm.cmd --prefix server run build
if ($LASTEXITCODE) { throw 'Build failed' }

Set-ProductionSecret NEON_PROD_MIGRATOR_URL 'Production migrator URL'
node .\server\dist\scripts\production-postgres.js preflight
if ($LASTEXITCODE) { throw 'Preflight failed' }
node .\server\dist\scripts\production-postgres.js provision
if ($LASTEXITCODE) { throw 'Provisioning failed. Reconcile catalog and history before proceeding.' }
Remove-Item Env:NEON_PROD_MIGRATOR_URL

Set-ProductionSecret NEON_PROD_APP_URL 'Production app URL'
Set-ProductionSecret NEON_PROD_READER_URL 'Production reader URL'
node .\server\dist\scripts\production-postgres.js verify
if ($LASTEXITCODE) { throw 'App or reader verification failed' }
```

First provisioning reports versions 1 through 9. On an existing production schema, `provision` verifies the sealed catalog, all nine checksums and effective ACLs under the advisory lock and returns an empty list. Use `verify` for routine read-only checks with the app and reader logins. Runtime startup checks identity and readiness with the app login. The migration command is a separate operator action.

## 3. Back up before deployment and establish rollback

Use the independent reader and native client TLS settings above. Create the archive in an approved restricted directory outside Git.

```powershell
$backupDirectory = (Resolve-Path -LiteralPath (Read-Host 'Restricted production backup directory')).Path
$archive = Join-Path $backupDirectory ('kanbot-production-' + [Guid]::NewGuid().ToString('N') + '.dump')
pg_dump -W -h $env:NEON_PROD_HOST -p 5432 -U kanbot_prod_reader -d kanbot --format=custom --schema=kanbot_prod "--file=$archive"
if ($LASTEXITCODE) { throw 'Backup failed' }
pg_restore --list $archive
if ($LASTEXITCODE) { throw 'Archive inspection failed' }
Get-FileHash -LiteralPath $archive -Algorithm SHA256
```

Verify restore procedures on a separately approved disposable PostgreSQL 17 instance and compare migration history and table counts there. Use the existing validation record for this release. Restoring roles, ownership, or ACLs requires separate preparation and validation. Keep the pre-deploy backend revision and configuration available for rollback. If verification or smoke tests fail, stop the rollout. Roll back the frontend and backend only to revisions compatible with the current schema. A data restore needs separate approval and reconciliation of writes since the backup. Use read-only verification before deciding how to proceed after a lost commit response.

## 4. Merge and deploy after approval

1. Review and merge the approved provisioning revision only after the offline checks and production preparation are accepted. Keep automated deployment paused until the database checks succeed and both services have reviewed settings.
2. Set up Render Free in Oregon with root directory `server/`, build command `npm ci --include=dev && npm run build`, start command `npm start`, and health check `/api/health`. Remove the old seed invocation from the Render build command before enabling deployment.
3. Configure the Render variables below and deploy the backend. Verify the readiness log and HTTPS health.
4. On Vercel use the existing `client/` application and set `VITE_API_URL` to the approved Render HTTPS base ending in `/api`. Deploy after the backend is healthy. Use the same approved Vercel HTTPS origin in Render `CLIENT_ORIGIN` and `APP_PUBLIC_URL`.
5. After the frontend deploys, register and verify the private demo account, then run the explicit seed command below.
6. Run the final production smoke checks against the new release.

| Render variables | Configuration |
|---|---|
| `NODE_ENV`, `STORAGE`, `POSTGRES_SCHEMA` | `production`, `postgres`, `kanbot_prod` |
| `DATABASE_URL` | App role only, with the verified TLS and binding URL options |
| `NEON_PROD_HOST`, `NEON_PROD_EXCLUDED_STAGING_HOST` | Independently verified direct hostnames |
| `USER_PROFILE`, `TASK_ASSIGNMENT` | `true` for the M009 application profile |
| `JWT_SECRET`, `CLIENT_ORIGIN`, `APP_PUBLIC_URL` | Strong private signing secret and approved HTTPS frontend addresses |
| `EMAIL_PROVIDER`, `EMAIL_FROM_ADDRESS` | `emailjs` and the approved sender |
| `EMAIL_OUTBOX_KEY`, `EMAIL_OTP_KEY` | Independent persistent base64url keys, each 32 decoded bytes |
| `EMAILJS_SERVICE_ID`, `EMAILJS_PUBLIC_KEY`, `EMAILJS_PRIVATE_KEY`, `EMAILJS_OTP_TEMPLATE_ID`, `EMAILJS_SHARED_TEMPLATE_ID` | Approved EmailJS settings with distinct OTP and shared templates |
| `AI_API_KEY`, `AI_MODEL` | Approved provider credentials and model for real AI. An empty key selects mock AI. |
| Optional `AI_BASE_URL`, `AI_TIMEOUT_MS`, `EMAIL_FROM_NAME`, `EMAIL_TIMEOUT_MS`, `JWT_EXPIRES_IN`, `TASK_REMINDERS_FROM` | Configure for the approved provider and operational policy. Render supplies `PORT`. |

Keep the owner, migrator and reader credentials out of Render and Vercel, and all server-side secrets out of Vercel build variables. Save the JWT and email keys securely and preserve the email keys across restarts. Confirm approved EmailJS sender, destinations and template variables before exercising real delivery. Free instance sleep pauses workers. Outbox and reminders resume on wake subject to expiry and eligibility windows, so delivery and scheduled reminder timing cannot be guaranteed on an idle free service.

## 5. Private demo seed and final smoke

First register a private demo owner through the deployed frontend, complete normal email verification, and confirm the exact user ID privately with the signed-in account. Keep the user out of concurrent demo editing during the seed. In an approved operator session set the production host, excluded staging host, and schema as in step 1, and load the matching `NEON_PROD_APP_URL` with the masked prompt from step 2. Run the seed only as an explicit operator action, with the account owner's agreement.

```powershell
$env:KANBOT_PROD_DEMO_OWNER_ID = Read-Host 'Verified private demo owner user ID'
node .\server\dist\scripts\production-postgres.js seed-demo
if ($LASTEXITCODE) { throw 'Demo seed failed. Reconcile before another attempt.' }
Remove-Item Env:KANBOT_PROD_DEMO_OWNER_ID
```

The seed writes two projects, three sprints and 24 tasks in one transaction using app-role storage operations. It uses stable project IDs for the owner, refuses partial or conflicting prior seeds, and returns `already-present` when both projects are present. It preserves later edits. After deletion of both demo projects, an explicitly requested run can recreate them. The seed does not create login credentials, verification rows, notifications, or email jobs. The active demo sprint has no end date and the tasks have no assignee or due date.

Verify both projects and sprint history as the private owner, check backlog and board relationships, and confirm another verified account cannot read them without an invitation. Exercise a synthetic invitation or email and an approved AI request with real provider configuration. Confirm health, login and persistent reads after a normal service restart and wake. Exercise reminders within their eligible window while the service is awake. Take a new verified backup after accepted demo and smoke activity, then close the operator sessions.
