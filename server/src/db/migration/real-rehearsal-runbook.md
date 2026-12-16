# Real-data rehearsal operation

The dedicated destination is the local `kanbot_b4_rehearsal.rehearsal` and the separate import and reader logins in [the provisioning record](real-rehearsal-destination.md). The shared build closes the real-data import gate. A separately reviewed local release must approve the protected snapshot and destination. Process variables, local settings and command options cannot override the gate.

## Synthetic verification

From authorized local PowerShell in `server`:

```powershell
& .\scripts\verify-real-rehearsal.ps1
```

This runs the original TypeScript runner for the guard and journal tests and the existing B4 runner for typecheck, build, PostgreSQL regression, synthetic migration rehearsal, Smoke and Contract on both adapters and JSON regression. The source audit is read-only. This launcher cannot invoke real import.

Run the separate live permission proof with `& .\scripts\verify-real-rehearsal.ps1 -VerifyAcl` only if the existing `kanbot_b4_reader` can already connect to the disposable synthetic database under its current configuration. The ACL test validates the real synthetic database and marker before granting SELECT and schema USAGE on newly generated disposable objects. It issues actual write probes in transactions and expects SQLSTATE 42501. It never probes the real rehearsal database. If current authentication rules prevent this connection, leave the permission exercise pending and arrange a separately approved synthetic role or access plan. The rehearsed role's database-level ACL and membership are still checked separately by the real read-only readiness code.

## Capture one snapshot

Close the local Kanbot writer and watcher. Verify both expected SHA-256 fingerprints. From the same PowerShell context, run build and capture:

```powershell
npm.cmd run build
if ($LASTEXITCODE -ne 0) { throw 'Build failed.' }
& .\scripts\real-rehearsal.ps1 -Mode Capture
& .\scripts\real-rehearsal.ps1 -Mode Preflight
```

Capture creates a private current-user/SYSTEM ACL directory in the Windows Local AppData directory outside the repository. It uses exclusive Windows sharing and verifies native volume/file IDs, link counts, recovery evidence, size and digest before using the captured bytes. It writes the snapshot with exclusive creation and a durable file flush, reads it back and anchors its identity and digest in the prepared journal. The same in-memory payload is hashed, audited and, on a later approved run, mapped to SQL. A later command reopens the captured file exclusively and compares its ID and digest to the prepared record. Mode selection never accepts a source path or replacement snapshot. A partial capture is preserved and blocks automatic recapture.

## Import approval gate and independent verification

After separately approving the exact prepared snapshot and destination and reviewing the synthetic results, release the gate in a reviewed change. From `server`, rebuild with `npm.cmd run build` and check the exit code. Once the pre-import checks pass, run `& .\scripts\real-rehearsal.ps1 -Mode Import`, type `IMPORT APPROVED REAL REHEARSAL`, and use the `kanbot_b4_import` login in the local credential prompt. Close other clients connected to the rehearsal database before starting the import. A build with a closed release gate rejects before requesting credentials or connecting.

The importer leases one approved connection, verifies database/schema identities and migration history and takes a non-overriding advisory lock. It syncs the exclusive fence and the start event before BEGIN, then verifies the destination is idle and locks the empty tables. It initializes identities before DML, inserts exact rows, checks deferred constraints and compares records and ordinals before COMMIT. There are no automatic repeats. A rejected transaction records rollback, an ambiguous acknowledgement records unknown, and a crash or a failure to persist the outcome leaves a started-only attempt. All of these fence another import of this snapshot into this destination. Evidence is retained on both success and failure.

`-Mode Verify` uses a fresh connection and a read-only repeatable-read transaction, after waiting for the migration lock. It checks the original destination OIDs, history checksum, data, ordinal positions and next identities. The result is matching, empty, different or unavailable, and it records an independent manifest. A result does not authorize a repeat or resolve an unknown commit automatically. The owner performs independent verification in a read-only SQL transaction because the application login has no sequence privileges. The portable local journal syncs file contents. Windows directory-entry durability and machine power-loss behavior have not been demonstrated. Fail closed if missing, replaced, corrupt or incomplete evidence is found. The documented threat model trusts the local Windows account and OS administrator, which can change code or ACLs.

`-Mode ReadOnly` requires a recorded confirmed commit and an independent match before serving HTTP. It verifies with the dedicated reader, generates a process-local signing secret, binds only to a random loopback port, uses GET requests and compares identity, project, board, ownership where applicable, task filter and historical results with reads of the in-memory JSON snapshot. It shuts down in a finally block, verifies the destination again, and records both results. It does not use an actual user's password. Hash equality is verified separately in the data comparison and local token checks prove the authentication/read path.

Do not remove the evidence directory, journal, fence, snapshot, manifests or destination automatically. Operator review is required for reconciliation, retention or cleanup. Neither this procedure nor the implementation includes actual migration or final cutover.
