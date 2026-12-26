# B4.4 local migration runbook

## Approval and destination

The shared build closes preparation and import in `local-final-import.ts`. Preparation and a single import each require a separately reviewed release for the local destination. Import approval must pin the prepared source and snapshot file identities, SHA-256 and size, and still requires the local phrase `IMPORT APPROVED LOCAL FINAL`. Local settings cannot release either gate.

The target is `127.0.0.1:5432/kanbot_local`, schema `kanbot`, marker `kanbot:b4:local-final:v1` and database owner `postgres`. The targets `kanbot_b31_test` and `kanbot_b4_rehearsal` are outside this procedure. PostgreSQL 17 and UTF-8 are checked by the importer and reader. The schema owner and three dedicated logins have the following privileges.

| Login | Privileges on the approved destination |
| --- | --- |
| `kanbot_local_migrator` | CONNECT and ownership of schema `kanbot` and its migrated objects. This role applies versioned DDL, imports rows and checks the identity counters. |
| `kanbot_local_app` | CONNECT, schema USAGE, SELECT on history and all four application tables, INSERT on users, and INSERT/UPDATE/DELETE on projects, sprints and todos. Authentication reads and registration write the users table. |
| `kanbot_local_reader` | CONNECT, schema USAGE and SELECT on history and the four application tables. The verification application uses this login. |

The non-owner roles receive no DDL, temporary-table, administrative, role membership, GRANT OPTION or direct sequence privileges. Application INSERTs use the implicit identity values. Prove this with the exact grants and runtime queries on synthetic rows in an isolated disposable environment before enabling the application login for live use. Test successful registration and project, sprint and todo writes, identity generation, denied user updates/deletes and denied DDL, sequence calls and migration-history writes. Reader verification must reject DML. Keep the synthetic proof outside the actual destination. The admin owns the database and delegates schema ownership to the migrator.

## Prepare the destination after approval

Confirm PostgreSQL listens on the approved endpoint. Under the local PostgreSQL administrator, arrange first matching HBA rules for this database and the three new logins. Review load order with `pg_hba_file_rules` and reload only if changes are needed. Keep the existing rules for other projects and roles. The final database rules can precede broad defaults:

```text
host  kanbot_local  postgres,kanbot_local_migrator,kanbot_local_app,kanbot_local_reader  127.0.0.1/32  scram-sha-256
host  kanbot_local  all  0.0.0.0/0  reject
host  kanbot_local  all  ::/0       reject
host  all  kanbot_local_migrator,kanbot_local_app,kanbot_local_reader  0.0.0.0/0  reject
host  all  kanbot_local_migrator,kanbot_local_app,kanbot_local_reader  ::/0       reject
```

Open `psql` from Windows PowerShell. All password entry stays local.

```powershell
Set-Location -LiteralPath '.\server' # From the repository root
$psql = 'C:\Program Files\PostgreSQL\17\bin\psql.exe'
& $psql -X -h 127.0.0.1 -p 5432 -U postgres -d postgres -W -v ON_ERROR_STOP=1
```

```sql
DO $guard$
BEGIN
    IF EXISTS (SELECT FROM pg_database WHERE datname = 'kanbot_local')
       OR EXISTS (SELECT FROM pg_roles WHERE rolname IN
          ('kanbot_local_migrator', 'kanbot_local_app', 'kanbot_local_reader')) THEN
        RAISE EXCEPTION 'A proposed database or role name exists. Stop for inspection.';
    END IF;
END;
$guard$;
SET password_encryption = 'scram-sha-256';
CREATE ROLE kanbot_local_migrator LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE ROLE kanbot_local_app LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE ROLE kanbot_local_reader LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
\password kanbot_local_migrator
\password kanbot_local_app
\password kanbot_local_reader
CREATE DATABASE kanbot_local OWNER postgres TEMPLATE template0 ENCODING 'UTF8' ALLOW_CONNECTIONS false;
REVOKE ALL ON DATABASE kanbot_local FROM PUBLIC;
GRANT CONNECT ON DATABASE kanbot_local TO kanbot_local_migrator, kanbot_local_app, kanbot_local_reader;
COMMENT ON DATABASE kanbot_local IS 'kanbot:b4:local-final:v1';
ALTER DATABASE kanbot_local ALLOW_CONNECTIONS true;
\connect kanbot_local
REVOKE ALL ON SCHEMA public FROM PUBLIC;
CREATE SCHEMA kanbot AUTHORIZATION kanbot_local_migrator;
REVOKE ALL ON SCHEMA kanbot FROM PUBLIC;
\quit
```

After the preparation release, apply the checked-in migrations through the schema-only command. The preparation gate can be checked before providing credentials.

```powershell
npm.cmd run build
if ($LASTEXITCODE -ne 0) { throw 'Build failed.' }
node dist/scripts/local-final.js prepare-release
if ($LASTEXITCODE -ne 0) { throw 'Preparation has not been released.' }
$localFinalPrevious = [Environment]::GetEnvironmentVariable('KANBOT_LOCAL_FINAL_IMPORT_URL','Process')
try {
    $localFinalCredential = Get-Credential -UserName kanbot_local_migrator -Message 'Local final schema only'
    if (-not $localFinalCredential -or $localFinalCredential.UserName -cne 'kanbot_local_migrator') {
        throw 'Unexpected local identity.'
    }
    $localFinalPassword = [Uri]::EscapeDataString($localFinalCredential.GetNetworkCredential().Password)
    if (-not $localFinalPassword) { throw 'A local password is required.' }
    $env:KANBOT_LOCAL_FINAL_IMPORT_URL = 'postgresql://kanbot_local_migrator:{0}@127.0.0.1:5432/kanbot_local' -f $localFinalPassword
    node dist/scripts/provision-local-final.js --schema-only
    if ($LASTEXITCODE -ne 0) { throw 'Schema preparation failed.' }
} finally {
    [Environment]::SetEnvironmentVariable('KANBOT_LOCAL_FINAL_IMPORT_URL',$localFinalPrevious,'Process')
    Remove-Variable localFinalPrevious,localFinalCredential,localFinalPassword -ErrorAction SilentlyContinue
}
& $psql -X -h 127.0.0.1 -p 5432 -U kanbot_local_migrator -d kanbot_local -W -v ON_ERROR_STOP=1
```

```sql
BEGIN;
\set acl_schema kanbot
\i scripts/local-final-grants.sql
COMMIT;
\i scripts/verify-local-final-empty.sql
\quit
```

Expect one history record for `001_initial.sql` with checksum `55e8eccaa47bab95002ecf0f99cd43b0ecb31f959ef7c6a2a8d8eed6e1124942` and four zero counts. Inspect any pre-existing objects or nonzero count. Leave them in place.

## Freeze, backup and capture after preparation approval

Stop the backend and watcher and keep all JSON writers stopped through the B4.5 decision. If writes resume, invalidate the capture and preserve the evidence. Audit the updated source and get renewed approval before another capture. The launcher checks Windows writer visibility and refuses missing process information. It also checks for recovery candidates, linked paths and unexpected hard links. The operator owns the freeze between operations. The tool holds an exclusive input handle during capture and import.

```powershell
& .\scripts\local-final.ps1 -Mode Capture
& .\scripts\local-final.ps1 -Mode Preflight
```

Capture creates a new private `%LOCALAPPDATA%\Kanbot-B4-LocalFinal-v1` directory using the current user and SYSTEM ACL. It copies the approved bytes under the exclusive source handle into distinct `backup.json` and `snapshot.json` files using exclusive creation. The backup is flushed and verified by size and SHA-256. A separate disposable restore file is restored from backup bytes and checked before it closes. The persistent snapshot is flushed, checked and anchored by file identity in `attempt.jsonl`. A pre-existing evidence directory or partial attempt is retained for review. The previous backup stays available. A changed source digest or file identity blocks import.

## Import and independent verification after separate import approval

Keep JSON writers stopped and close other clients connected to the destination. Run one Import, type `IMPORT APPROVED LOCAL FINAL` and provide the `kanbot_local_migrator` password at the masked console prompt. The launcher uses `Read-Host -AsSecureString` for the final destination and restores its process-scoped connection settings on exit. Verify prompts for the migrator; ReadOnly also prompts for `kanbot_local_reader`, which is the only login used by the app. Proceed to Verify after a confirmed commit, or invoke Verify separately for reconciliation. The launcher passes the locked snapshot bytes over standard input.

```powershell
& .\scripts\local-final.ps1 -Mode Import
& .\scripts\local-final.ps1 -Mode Verify
& .\scripts\local-final.ps1 -Mode ReadOnly
```

The importer validates identity, migration history and table state, checks the attempt journal and obtains the destination advisory lock. It takes table locks before DML and rechecks emptiness inside the transaction. It restarts identity counters transactionally, inserts exact rows with constraints active, and compares data, relations, order and counters before COMMIT. It records confirmed, rejected or ambiguous outcomes. Any unresolved outcome requires independent reconciliation. Retain the journal, fence, backup, snapshot and manifests. Do not repeat Import.

Verify uses a separate connection and a read-only repeatable snapshot after acquiring the advisory lock. It compares with the captured bytes and remains available for reconciliation if the operational JSON changes. Accept only the complete comparison with `status: matching` and empty `differences` and `internalMismatches` plus the confirmed journal outcome. ReadOnly requires a confirmed commit and full match first. The reader runs bounded, loopback-only GET comparisons using a signed local token and no live AI. It closes the app and then verifies independently again. Record actual password login as pending for B4.5 and perform it only through the approved local app without sharing credentials.

## Rollback before and after B4.5

Before cutover, keep the frozen JSON and verified backup as the operational recovery point. If the migration is rejected or ambiguous, preserve PostgreSQL and the evidence, reconcile via Verify, close any temporary app and review the JSON recovery state before any resumption. A new capture requires explicit acceptance if JSON writes resume.

After cutover and new PostgreSQL writes, freeze writers on both sides. Preserve a consistent PostgreSQL backup and the before-cutover JSON. Reconcile or export all newer changes with an independently verified representation and explicit operator approval before reopening JSON. An old JSON snapshot omits those writes. Keep the system paused if the changes cannot be represented or reconciled.

## PostgreSQL regression with synthetic data

The regression commands use the original runner and may create only throwaway schemas in the approved synthetic database. Run them separately from any final migration session. The test credential stays in the test process and the prior process setting is restored.

```powershell
$testPrevious = [Environment]::GetEnvironmentVariable('TEST_DATABASE_URL','Process')
try {
    $testCredential = Get-Credential -UserName kanbot_b31_runner -Message 'Local PostgreSQL synthetic regression'
    if (-not $testCredential -or $testCredential.UserName -cne 'kanbot_b31_runner') { throw 'Unexpected test identity.' }
    $testPassword = [Uri]::EscapeDataString($testCredential.GetNetworkCredential().Password)
    if (-not $testPassword) { throw 'A local test password is required.' }
    $env:TEST_DATABASE_URL = 'postgresql://kanbot_b31_runner:{0}@127.0.0.1:5432/kanbot_b31_test' -f $testPassword
    foreach ($testScript in @('test:postgres-schema','test:postgres-application','test:migration-rehearsal')) {
        npm.cmd run $testScript
        if ($LASTEXITCODE -ne 0) { throw "Regression failed: $testScript" }
    }
} finally {
    [Environment]::SetEnvironmentVariable('TEST_DATABASE_URL',$testPrevious,'Process')
    Remove-Variable testPrevious,testCredential,testPassword -ErrorAction SilentlyContinue
}
```

The exact grant proof runs on the marked synthetic database using the test administrator session. It applies the same grants as the final destination to its own schema, switches locally to the app and reader roles, and rolls back the transaction. It requires the new roles to exist on that cluster. A failure closes the connection and rolls back the disposable schema. Keep the existing HBA and database rules for previous roles.

```powershell
& $psql -X -h 127.0.0.1 -p 5432 -U postgres -d kanbot_b31_test -W -v ON_ERROR_STOP=1 -f '.\scripts\test-local-final-acl.sql'
if ($LASTEXITCODE -ne 0) { throw 'Synthetic ACL proof failed.' }
```

For an isolated PostgreSQL 17 cluster on another loopback port, create the marked synthetic database and the two restricted test roles there. The proof uses local role switching, so those scratch roles can be NOLOGIN. Record the role, positive write and implicit identity results, and rejected operations using SQLSTATE, without persisting credentials.
