# B3.4 application integration

The existing composition root selects one adapter. `STORAGE=json` is the default and uses the existing JSON target guards. `STORAGE=postgres` requires an explicit `DATABASE_URL` and uses `POSTGRES_SCHEMA` (default `public`). The URL requires a host, database and credentials, with no URI options or overrides. Remote runtime hosts use verified TLS. Configure credentials only in the runtime environment. Merely providing a URL leaves the default unchanged. Startup does not create, migrate, repair or populate any database and has no fallback. Changing storage does not transfer records.

The PostgreSQL application pool uses `search_path=pg_catalog` and schema-qualified queries. Startup first checks the database and schema identity, schema usage, the complete migration history and recorded checksums, and the required stored columns, permissions, constraints and usable indexes. This is a read-only check. Once it succeeds the composition root gives ownership of the pool to Storage. The existing HTTP lifecycle constructs the app, announces readiness only after listening, stops accepting requests on shutdown, waits for tracked work including disconnected clients, and then closes storage and its pool. The build copies versioned SQL into the compiled module layout so startup can verify the same checksums after compilation. The startup check detects missing or incompatible required structures, but is not a full catalog-drift or deployment audit.

## Test safety and commands

Use the existing dedicated loopback database `kanbot_b31_test` and restricted role `kanbot_b31_runner`. `TEST_DATABASE_URL` is separate from application settings. The suite validates identity, ownership, permissions and marker before creating a random schema under the existing database-level test lock. The B3.1 runner applies the unmodified migrations explicitly within that owned schema. The application opens a separate pool, and the fixture drops only the schema it created after the applications have shut down. The restart test opens a fresh pool on the same owned schema before teardown.

Run the complete original-runner verification from normal PowerShell:

```powershell
Set-Location -LiteralPath '.\server' # From the repository root
& .\scripts\verify-b34.ps1
```

The script checks the package scripts and both file fingerprints, prompts for the existing test role, runs the PostgreSQL regressions and full-app tests, then sets `STORAGE=postgres` for `smoke` (11 checks) and `contract` (12 checks). It runs both again with `STORAGE=json` as part of JSON regression. It stops on the first failure, restores environment variables and checks both fingerprints in cleanup. The approved backup restore script alone reads the actual backup and restores to an isolated temporary destination.

## Evidence and limits

| Area | Test coverage |
|---|---|
| Configuration and startup | Mode and URL validation, JSON-only and PG-only selection, unowned target, absent schema history, incompatible history/checksum, missing column/index, injected connection/auth/construction failure and actual port conflict |
| HTTP compatibility | Original Smoke and Contract on both adapters, and shared write scenario comparing registration, projects, tasks, board, sprint completion, summary, errors, state and cascade deletion |
| Concurrency | Two applications and independent pools, database lock waits for registration, project keys, todo bulk/create, moves, starts, completion versus edits and project deletion versus edits |
| AI and data | Loopback mock provider for status, draft, planning, chat and summaries, prior summary preserved on invalid input, stale save after cascade rejected, and history checked again after graceful restart |
| Failure and lifecycle | HTTP fault injection around COMMIT acknowledgement, persisted outcome observable through reads, subsequent writes fenced, graceful pool cleanup, shutdown during lock wait after client disconnection. Existing lifecycle tests cover signal and listener behavior through the same HTTP lifecycle. |

The PostgreSQL tests are in-process integration with independent application pools. They do not model OS crash or network partition. A lost acknowledgement is fault injection, and the scope-lock tests query PostgreSQL for real blockers. There are no production load or latency claims.

The existing [write policy](write-design.md#ambiguous-commits-and-shutdown) applies unchanged. An ambiguous acknowledgement fences writes on the affected adapter; reads can see a commit the database completed. Stop writers and reconcile before reopening. The fence does not coordinate other processes or survive a restart. Text compatibility and the B4 preflight remain as documented in the write design. B3.4 never imports real JSON records or performs production cutover.
