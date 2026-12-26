# Real-data rehearsal destination

This procedure provisions only the approved rehearsal destination. It is separate from the synthetic test database and must not become the operating database. It imports no application records.

| Item | Proposed value |
|---|---|
| Server | Local PostgreSQL 17.12 at `127.0.0.1:5432` |
| Database | `kanbot_b4_rehearsal` |
| Schema | `rehearsal` |
| Database comment marker | `kanbot:b4:real-data-rehearsal:v1` |
| Import login and schema owner | `kanbot_b4_import` |
| Read-only application login | `kanbot_b4_reader` |

## 1. Create the database, roles and schema manually

Open the administrative `psql` session from PowerShell. Use your existing local provisioning administrator. The customer password prompts stay in the local terminal.

```powershell
Set-Location -LiteralPath '.\server' # From the repository root
$psql = 'C:\Program Files\PostgreSQL\17\bin\psql.exe'
$adminRole = 'postgres'
& $psql -X -h 127.0.0.1 -p 5432 -U $adminRole -d postgres -W
```

In that session run:

```sql
\set ON_ERROR_STOP on
DO $$
BEGIN
    IF EXISTS (SELECT FROM pg_database WHERE datname = 'kanbot_b4_rehearsal')
        OR EXISTS (SELECT FROM pg_roles WHERE rolname IN ('kanbot_b4_import', 'kanbot_b4_reader')) THEN
        RAISE EXCEPTION 'A rehearsal name already exists. Stop for inspection.';
    END IF;
END;
$$;
SET password_encryption = 'scram-sha-256';
CREATE ROLE kanbot_b4_import LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT;
CREATE ROLE kanbot_b4_reader LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT;
\password kanbot_b4_import
\password kanbot_b4_reader
CREATE DATABASE kanbot_b4_rehearsal WITH TEMPLATE template0 ENCODING 'UTF8' ALLOW_CONNECTIONS false;
REVOKE ALL ON DATABASE kanbot_b4_rehearsal FROM PUBLIC;
GRANT CONNECT ON DATABASE kanbot_b4_rehearsal TO kanbot_b4_import, kanbot_b4_reader;
COMMENT ON DATABASE kanbot_b4_rehearsal IS 'kanbot:b4:real-data-rehearsal:v1';
ALTER DATABASE kanbot_b4_rehearsal ALLOW_CONNECTIONS true;
\connect kanbot_b4_rehearsal
REVOKE ALL ON SCHEMA public FROM PUBLIC;
CREATE SCHEMA rehearsal AUTHORIZATION kanbot_b4_import;
REVOKE ALL ON SCHEMA rehearsal FROM PUBLIC;
GRANT USAGE ON SCHEMA rehearsal TO kanbot_b4_reader;
SHOW hba_file;
\quit
```

The server currently listens on all IPv4 interfaces. Before the rehearsal, confirm that the first matching `pg_hba.conf` rules for this database restrict both roles to loopback. If equivalent rules are absent, apply only the following database-specific rules in the authorized local configuration procedure, above broader rules. Do this after the administrative setup above. Windows applies valid edits to subsequent new connections. Leave all rules for `kanbot_b31_test` and other databases unchanged.

```text
host  kanbot_b4_rehearsal  kanbot_b4_import,kanbot_b4_reader  127.0.0.1/32  scram-sha-256
host  kanbot_b4_rehearsal  all                              0.0.0.0/0     reject
host  kanbot_b4_rehearsal  all                              ::/0          reject
```

## 2. Apply the versioned schema and grant SELECT

Run this in the same PowerShell session from the `server` directory. The credential prompt stays local. The function restores the prior process variable even if the command fails.

```powershell
npm.cmd run build
if ($LASTEXITCODE -ne 0) { throw 'Build failed.' }

function Invoke-RehearsalSetup($Role, $Variable, [string[]]$NodeArgs) {
    $previous = [Environment]::GetEnvironmentVariable($Variable, 'Process')
    try {
        $credential = Get-Credential -UserName $Role -Message 'Local PostgreSQL rehearsal'
        if (-not $credential -or $credential.UserName -cne $Role) { throw 'Unexpected rehearsal login.' }
        $encoded = [Uri]::EscapeDataString($credential.GetNetworkCredential().Password)
        if (-not $encoded) { throw 'A local password is required.' }
        $url = 'postgresql://{0}:{1}@127.0.0.1:5432/kanbot_b4_rehearsal' -f $Role, $encoded
        [Environment]::SetEnvironmentVariable($Variable, $url, 'Process')
        node @NodeArgs
        if ($LASTEXITCODE -ne 0) { throw "Rehearsal command failed with exit code $LASTEXITCODE." }
    } finally {
        [Environment]::SetEnvironmentVariable($Variable, $previous, 'Process')
        Remove-Variable credential,encoded,url,previous -ErrorAction SilentlyContinue
    }
}

Invoke-RehearsalSetup 'kanbot_b4_import' 'KANBOT_REHEARSAL_IMPORT_URL' @(
    'dist/scripts/provision-real-rehearsal.js', '--schema-only'
)
& $psql -X -h 127.0.0.1 -p 5432 -U kanbot_b4_import -d kanbot_b4_rehearsal -W -v ON_ERROR_STOP=1
```

Expected output from the schema-only command on a fresh target is `{"schema":"rehearsal","appliedVersions":[1],"applicationRowsImported":0}`. Its guards cover the exact database, local endpoint, marker, login and schema owner. It shares the existing versioned migration and checksum code. Use the import-owner `psql` session to grant and verify the empty tables:

```sql
GRANT SELECT ON TABLE rehearsal.schema_migrations, rehearsal.users, rehearsal.projects,
  rehearsal.sprints, rehearsal.todos TO kanbot_b4_reader;
SELECT version, filename, checksum FROM rehearsal.schema_migrations ORDER BY version;
SELECT (SELECT count(*) FROM rehearsal.users) AS users,
       (SELECT count(*) FROM rehearsal.projects) AS projects,
       (SELECT count(*) FROM rehearsal.sprints) AS sprints,
       (SELECT count(*) FROM rehearsal.todos) AS todos;
\quit
```

## 3. Check reader readiness

```powershell
Invoke-RehearsalSetup 'kanbot_b4_reader' 'KANBOT_REHEARSAL_READ_URL' @(
    'dist/scripts/check-real-rehearsal-reader.js'
)
```

Report only the successful steps, the four zero counts and any sanitized error. Do not send the connection URLs or passwords. This checks identity, migration history, schema and effective ACLs without writing. A write-refusal exercise belongs on separate synthetic data. Stop here before any real-data import.

- `CONNECT` allows each login to reach this database. Revoking the default database grant to `PUBLIC` removes inherited connect and temporary-table privileges for unrelated roles, including the synthetic runner.
- The import login owns the isolated schema and objects it provisions. Ownership is needed to initialize the existing identity counters transactionally. The login has no database ownership or cluster administration privileges.
- The application reader needs schema `USAGE` for name resolution and table `SELECT` for migration history, authentication and domain reads. It receives no table/column writes, sequence privileges, schema creation, database creation or administrator membership. Verify these effective privileges, absence of role-switch paths and absence of writable security-definer routines before using it. Prove write rejection against separate synthetic data under equivalent privileges.
- The normal application readiness check still expects write privileges. The explicit rehearsal entry point checks read-only privileges and uses a read-only adapter under the same composition root. It is not selectable through the operating application's `STORAGE` or `DATABASE_URL`.

All existing PostgreSQL test consumers use `TEST_DATABASE_URL`, which is allowlisted to `127.0.0.1:5432/kanbot_b31_test` as `kanbot_b31_runner`. The test schema guard also verifies the server-side database, role, owner and synthetic marker before creating a schema. Keep rehearsal credentials in a separate process-scoped configuration.

Once the identity and privileges are approved, capture one protected snapshot and keep its journal and manifest in a private local directory outside the repository. Verify the destination is empty and idle before import and keep it for independent verification, read-only HTTP checks and reconciliation. Snapshot and evidence retention or cleanup require a separate decision.
