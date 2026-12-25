# Neon staging for Migration 009

Run these commands only after approval to connect to Neon. Use the Neon project `kanbot`, a dedicated `staging-m009` branch with a direct PostgreSQL 17 compute endpoint, and an empty UTF-8 database named `kanbot_m009`. Check the branch and database in Neon before opening a connection. Use a branch with synthetic data only. Keep the P1 target and production credentials in their own sessions.

## 1. Prepare the staging target

From the repository root in a fresh, non-transcribed PowerShell session, set the public target identifiers. Save the generated schema name for future sessions. Reuse that exact name on restart.

```powershell
Set-Location -LiteralPath '.\server'
$env:NEON_M009_HOST = Read-Host 'Direct staging-m009 hostname from the Neon dashboard'
$env:NEON_PRODUCTION_HOST = Read-Host 'Direct production hostname for exclusion only'
if ($env:NEON_M009_HOST -eq $env:NEON_PRODUCTION_HOST) { throw 'Hostnames must differ.' }
$env:NEON_M009_SCHEMA = 'kanbot_m009_' + [Guid]::NewGuid().ToString('N')
$env:NEON_M009_SCHEMA
$pgBin = 'C:\Program Files\PostgreSQL\17\bin'
foreach ($variable in @('PGHOSTADDR','PGSERVICE','PGOPTIONS','PGPASSWORD','PGPASSFILE')) {
    [Environment]::SetEnvironmentVariable($variable, $null, 'Process')
}
$env:PGSSLMODE = 'verify-full'
$env:PGSSLROOTCERT = 'system'
$env:PGCHANNELBINDING = 'require'
$env:PGCONNECT_TIMEOUT = '30'
```

Create the empty database on the confirmed staging branch if needed. Open a staging administrator session with a masked password prompt. The connection and inspection commands below are read-only.

```powershell
$stagingAdmin = Read-Host 'Staging administrator login'
& "$pgBin\psql.exe" -X -W -h $env:NEON_M009_HOST -p 5432 -d kanbot_m009 -U $stagingAdmin -v ON_ERROR_STOP=1
```

```sql
\conninfo
SELECT current_database(), current_user, current_setting('server_version'), current_setting('server_encoding');
SELECT shobj_description(oid, 'pg_database') FROM pg_database WHERE datname = current_database();
SELECT n.nspname, c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema';
SELECT rolname FROM pg_roles WHERE rolname IN ('kanbot_m009_migrator','kanbot_m009_app','kanbot_m009_reader');
```

Stop if the hostname, branch, database, version, encoding, marker, roles, or objects differ from what you expect. On a first setup the marker, application objects, and dedicated roles should be absent. On a subsequent session skip administrator writes and reuse the original schema name and roles. Investigate any partial setup separately.

The administrator statements below **create roles and change ACLs and the database marker**. Use them only on a freshly prepared dedicated database after the preceding checks. Create three restricted logins using the same Neon procedure as P1. Substitute independent throwaway random values locally and rotate each password in the staging branch dashboard before enabling LOGIN. Review current role memberships and stop if Neon added any membership or administrative role attributes. [Neon restricted-role procedure](https://neon.com/docs/manage/roles#create-a-restricted-role-without-exposing-its-password)

```sql
BEGIN;
CREATE ROLE kanbot_m009_migrator NOLOGIN NOINHERIT PASSWORD '<independent throwaway value>';
CREATE ROLE kanbot_m009_app NOLOGIN NOINHERIT PASSWORD '<independent throwaway value>';
CREATE ROLE kanbot_m009_reader NOLOGIN NOINHERIT PASSWORD '<independent throwaway value>';
REVOKE ALL ON DATABASE kanbot_m009 FROM PUBLIC;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT CONNECT ON DATABASE kanbot_m009 TO kanbot_m009_migrator, kanbot_m009_app, kanbot_m009_reader;
GRANT CREATE ON DATABASE kanbot_m009 TO kanbot_m009_migrator;
COMMENT ON DATABASE kanbot_m009 IS 'kanbot:m009:neon-staging:v1';
COMMIT;
-- Run after rotating all three passwords in the staging dashboard.
ALTER ROLE kanbot_m009_migrator LOGIN;
ALTER ROLE kanbot_m009_app LOGIN;
ALTER ROLE kanbot_m009_reader LOGIN;
\quit
```

## 2. Verify the connection and provision

Paste only direct staging URLs, one per role, with `sslmode=verify-full&channel_binding=require`. The runtime guards check the exact hostname, database, login, PostgreSQL version, marker, certificate, and SCRAM channel binding. Use the masked prompts below. Keep secrets out of command arguments, profiles, transcripts, and source control.

```powershell
function Set-M009Secret([string]$Name, [string]$Prompt) {
    $secret = Read-Host $Prompt -AsSecureString
    try {
        if (!$secret.Length) { throw 'A value is required.' }
        $credential = [System.Management.Automation.PSCredential]::new('staging', $secret)
        [Environment]::SetEnvironmentVariable($Name, $credential.GetNetworkCredential().Password, 'Process')
    } finally { $secret.Dispose() }
}
foreach ($role in @('MIGRATOR','APP','READER')) {
    Set-M009Secret "NEON_M009_${role}_URL" "Direct staging URL for $role"
}
npm.cmd run build
if ($LASTEXITCODE) { throw 'Build failed.' }
node dist/scripts/neon-staging.js m009-check
if ($LASTEXITCODE) { throw 'Read-only connection verification failed.' }
```

The next command **creates the approved schema, Migration 001–009 objects, and grants** in one advisory-locked transaction. Repeating it immediately should report an empty list of applied versions. The command refuses partial history, changed checksums, schema or ACL drift, and any application record. After creating synthetic application records, skip provisioning on later restarts.

```powershell
node dist/scripts/neon-staging.js m009-schema
if ($LASTEXITCODE) { throw 'Schema provisioning failed.' }
node dist/scripts/neon-staging.js m009-schema
if ($LASTEXITCODE) { throw 'Empty-schema repeat verification failed.' }
```

The permission check reads catalogs and migration history and tests denied statements in a transaction. If a forbidden statement succeeds, the transaction rolls back and the command fails. Neither this command nor runtime startup reapplies migrations.

```powershell
node dist/scripts/neon-staging.js m009-permissions
if ($LASTEXITCODE) { throw 'Permission verification failed.' }
```

The migrator owns the schema and its objects. The schema comment contains the identity prefix `kanbot:m009:synthetic-schema:v1:` and a catalog fingerprint written by the trusted migrator during initial provisioning. Keep the original comment. The app can read migration history, insert users, update only profile and session-related user columns, and perform the required project, board, membership, invitation, OTP, and notification operations. It has no direct sequence rights. The reader has SELECT on all application tables, migration history, and the three identity sequences.

## 3. Start and exercise the full application

Keep three independent 32-byte random secrets encoded as unpadded base64url in the staging password manager. Generate them there or with its approved tooling. Use the same outbox and OTP keys after every intentional restart. The inbox key gates inspection of synthetic mock email. The app creates a fresh JWT signing secret on each start, so users sign in again after restart.

```powershell
Set-M009Secret NEON_M009_OUTBOX_KEY 'Staging email outbox key'
Set-M009Secret NEON_M009_OTP_KEY 'Staging email OTP key'
Set-M009Secret NEON_M009_INBOX_KEY 'Staging mock inbox inspection key'
$env:NEON_M009_CLIENT_ORIGIN = 'http://localhost:5173'
$env:NEON_M009_HTTP_PORT = '4000'
node dist/scripts/neon-staging.js m009-serve
```

Wait for `NEON_STAGING_HTTP http://127.0.0.1:4000/api`. In another terminal, use an existing development frontend pointed at this API. From the repository root in that terminal:

```powershell
Set-Location -LiteralPath '.\client'
$env:VITE_API_URL = 'http://127.0.0.1:4000/api'
npm.cmd run dev -- --host localhost --port 5173 --strictPort
```

The backend uses mock email and mock AI. Use unique `@example.test` accounts and synthetic text throughout. To inspect an OTP or invitation, set the same inbox key using the masked PowerShell function in a second protected terminal, then request the loopback mock inbox. It displays only synthetic `.test` recipients and is in memory. Read the intended message privately without retaining or sharing its contents.

```powershell
Set-M009Secret NEON_M009_INBOX_KEY 'Staging mock inbox inspection key'
$headers = @{ Authorization = 'Bearer ' + $env:NEON_M009_INBOX_KEY }
Invoke-RestMethod -Uri 'http://127.0.0.1:4000/__kanbot_m009/inbox' -Headers $headers
Remove-Variable headers
```

1. Register two users by OTP. Check login, profile edits, and password change invalidation of an earlier session.
2. Create a project, invite the second user, accept as that user, and verify member permissions.
3. Create backlog items and a sprint, move a task through the Kanban board, and assign the second user. Check notifications, notification preferences, and simulated reminders and email outbox delivery. Use mock AI on synthetic project content.
4. Stop the backend with Ctrl+C. Restart with the same schema name and keys, sign in again, and verify project, profile, membership, task, and notification persistence. To exercise persisted email state, leave an unconsumed OTP before a brief restart and complete confirmation within the OTP window. The mock inbox itself starts empty.

Stop on an unexpected hostname or certificate, missing binding, role escalation, changed marker or checksum, non-synthetic data, incorrect role access, or any hint of a real provider being used. Preserve the safe error tag and investigate without printing URLs, keys, OTPs, or tokens. Check port conflicts locally and confirm the fixed frontend origin. A SQL failure or drift check requires investigation before any retry. Close the dedicated PowerShell sessions when finished.

## 4. Logical backup and isolated restore

Run the permission verification first. The following source operation reads staging using the independent reader login and prompts for its password. It creates a new local archive containing synthetic staging data. Store it in an approved restricted directory outside the repository and keep it out of source control.

```powershell
$backupDir = Read-Host 'Absolute path to the approved restricted backup directory'
$backup = Join-Path -Path (Resolve-Path -LiteralPath $backupDir).Path -ChildPath ('kanbot-m009-' + [Guid]::NewGuid().ToString('N') + '.dump')
& "$pgBin\pg_dump.exe" -W -h $env:NEON_M009_HOST -p 5432 -d kanbot_m009 -U kanbot_m009_reader `
    --format=custom "--schema=$env:NEON_M009_SCHEMA" "--file=$backup"
if ($LASTEXITCODE) { throw 'Independent reader backup failed.' }
& "$pgBin\pg_restore.exe" --list $backup
if ($LASTEXITCODE) { throw 'Archive inspection failed.' }
```

In a separate PowerShell session, use a separately approved disposable **local PostgreSQL 17 instance** bound to `127.0.0.1:55439`. Confirm that host and port identify the disposable instance before the following commands. The commands **create a new local database and restore into it**, using its local administrator login. Keep the random database name and avoid reusing a target. Use this restore for inspection only.

```powershell
$pgBin = 'C:\Program Files\PostgreSQL\17\bin'
foreach ($variable in @('PGHOSTADDR','PGSERVICE','PGOPTIONS','PGPASSWORD','PGPASSFILE')) {
    [Environment]::SetEnvironmentVariable($variable, $null, 'Process')
}
$restoreDb = 'kanbot_m009_restore_' + [Guid]::NewGuid().ToString('N')
$restoreUser = Read-Host 'Disposable PostgreSQL administrator login'
$restoreSchema = Read-Host 'Staging schema name from the backup'
if ($restoreSchema -cnotmatch '^kanbot_m009_[a-f0-9]{32}$') { throw 'Unexpected schema.' }
$backup = (Resolve-Path -LiteralPath (Read-Host 'Absolute path to the archive')).Path
& "$pgBin\createdb.exe" -W -h 127.0.0.1 -p 55439 -U $restoreUser -T template0 $restoreDb
if ($LASTEXITCODE) { throw 'Disposable database creation failed.' }
& "$pgBin\pg_restore.exe" -W -h 127.0.0.1 -p 55439 -U $restoreUser -d $restoreDb `
    --exit-on-error --single-transaction --no-owner --no-privileges $backup
if ($LASTEXITCODE) { throw 'Restore failed.' }
& "$pgBin\psql.exe" -X -W -h 127.0.0.1 -p 55439 -U $restoreUser -d $restoreDb -v ON_ERROR_STOP=1 `
    -c "SELECT version, filename, checksum FROM $restoreSchema.schema_migrations ORDER BY version"
```

Confirm nine rows and compare checksums and representative synthetic records against the source. Treat restore ACLs and identity as local inspection settings.

## Future production prerequisites

Provision and verify production separately with a production-approved migrator, restricted app and backup roles, and Migration 001–009 history and ACLs. Test the direct TLS endpoint, SCRAM binding, backup restore, and deployment before a cutover decision. The staging commands require their dedicated identity and mock providers.

The normal backend uses `NODE_ENV=production`, `STORAGE=postgres`, `DATABASE_URL`, `POSTGRES_SCHEMA`, `USER_PROFILE=true`, and `TASK_ASSIGNMENT=true`. Email configuration enables project teams. Use a verified remote TLS endpoint with `sslmode=verify-full&channel_binding=require`, a strong `JWT_SECRET`, the intended `CLIENT_ORIGIN`, and a trusted HTTPS `APP_PUBLIC_URL`. `PORT`, `JWT_EXPIRES_IN`, `TASK_REMINDERS_FROM`, and `EMAIL_TIMEOUT_MS` are optional. Review the reminder cutoff when migrating an existing application.

Full task email requires `EMAIL_PROVIDER=emailjs`, `EMAIL_FROM_ADDRESS`, independent persistent `EMAIL_OUTBOX_KEY` and `EMAIL_OTP_KEY`, `EMAILJS_SERVICE_ID`, `EMAILJS_PUBLIC_KEY`, `EMAILJS_PRIVATE_KEY`, `EMAILJS_OTP_TEMPLATE_ID`, and `EMAILJS_SHARED_TEMPLATE_ID`. `EMAIL_FROM_NAME` is optional. The OTP and shared templates must be distinct. Validate sender identity, templates, delivery, outbox retries, worker shutdown and real traffic before declaring production ready. Configure `AI_API_KEY` and `AI_MODEL` only if production real AI is approved. The runtime uses mock AI with an empty key. Production provisioning and deployment still require separate approval.
