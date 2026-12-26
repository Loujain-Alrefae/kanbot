# B3.3 PostgreSQL writes

The standalone adapter is created with an explicitly owned pool and schema. Application composition still uses JSON. A write leases one client, begins a transaction, sets READ COMMITTED and acquires the scope locks before invoking the callback. Each statement sees committed state as of its start, including writes committed by a holder that blocked lock acquisition. Inherited ReadTx operations use the same lease and see writes inside that transaction. Standalone reads retain B3.2 snapshot isolation.

The adapter drains accepted operations before commit or rollback. The first failed operation prevents commit even if caught or unawaited. Stored input is captured when the operation is admitted. The return value is structured-cloned before COMMIT and is returned only after a COMMIT tag. A ROLLBACK tag is a known failure. A PostgreSQL ERROR confirming rejection is a known failure, except connection and explicitly unknown outcomes. Connection loss or an unexpected result after attempting COMMIT is ambiguous. The failing lease is discarded, and rollback attempts before a known failure cannot mask the original error.

## Scope and lock keys

Registration, owner and project locks are exclusive transaction-level advisory locks. They use separate fixed integer namespaces 19031, 19032 and 19033 and hash the validated schema name followed by a colon and the exact scope identifier. The caller supplies the normalized email, as in the JSON contract. Equal logical keys always lock together. Hash collisions only add contention in a namespace. The two-integer key space is separate from the test harness's single-bigint lock. Locks release when the transaction ends.

Owner scope acquires the owner lock. Combined scope acquires Owner → Project. Project scope acquires only the project lock. Every operation verifies the scope of the actual target. SQL constraints and row locks still apply to writes. Insertions of absent rows rely on the corresponding registration or owner lock and constraints, so they do not need to acquire another project lock after an existing project lock. Project fields that identify the owner and child fields that identify the containing project are immutable through patch operations. Callers resolve a child ID to a project in a short read and check eligibility again using WriteTx.

## Explicit locking and operation matrix

Registration and project creation resolve precedence for known duplicate email/key before insertion. Storage methods use the existing `WriteTx` signatures. Missing targets return false for update/delete. SQLSTATE and constraint names distinguish duplicate ID, email, owner/key and active sprint. Foreign-key violations map to invalid relation. Batch order validates shape, safe range, existence and scope before a single update. User values are parameterized.

| Write operation / consumer | WriteScope | Lock type | Lock resource | Acquisition order | Fresh state recheck and SQL | Protected invariants | Test reference |
|---|---|---|---|---|---|---|---|
| `insertUser(UserRecord): void`, registration | Matching registration email | Advisory | Email | Email | SELECT email followed by INSERT users | Unique email, unique ID, duplicate error precedence | Registration race, scope matrix, HTTP |
| `insertProject(ProjectRecord): void`, create project | Matching owner, with optional project | Advisory | Owner and optional project | Owner → Project if supplied | SELECT user and key, INSERT projects | Per-owner keys, existing owner, counters | Owner/key race, scope matrix, HTTP |
| `updateProject(id, ProjectPatch): boolean`, change key | Combined owner and project | Advisory | Owner and project | Owner → Project | SELECT project owner, UPDATE allowed fields | Per-owner uniqueness, historical task keys | Rename versus creation, scope matrix, conformance |
| `updateProject(id, ProjectPatch): boolean`, project fields and counters | Matching project or combined | Advisory | Project and optional owner | Owner → Project if combined | SELECT project owner, UPDATE allowed fields | Fresh counters and patch isolation | Bulk and sprint counter races, scope matrix |
| `deleteProject(id): boolean`, project deletion | Combined owner and project | Advisory | Owner and project | Owner → Project | SELECT owner, DELETE project with cascade | Atomic cascade and surviving unrelated rows | Delete versus update, failure injection, scope matrix |
| `insertSprint(SprintRecord): void`, sprint creation | Matching project or combined | Advisory | Project and optional owner | Owner → Project if combined | SELECT project, check active conflict, INSERT sprint | One active sprint, current counter, child relation | Active and sprint counter races, scope matrix, HTTP |
| `updateSprint(id, SprintPatch): boolean`, edit/start/complete | Matching project or combined | Advisory | Project and optional owner | Owner → Project if combined | SELECT actual project, existing service checks eligibility, UPDATE selected columns | Active uniqueness, historical statistics, atomic carry-over | Sprint races, completion versus edit, failure injection, HTTP |
| `updateSprint(id, SprintPatch): boolean`, AI save | Matching project or combined | Advisory | Project and optional owner | Owner → Project if combined | Re-read authorized eligible sprint after provider returns, UPDATE requested fields | Last committed save, summary/history isolation | Summary race, provider validation, HTTP |
| `deleteSprint(id): boolean`, planned deletion | Matching project or combined | Advisory | Project and optional owner | Owner → Project if combined | SELECT actual project and attached tasks, DELETE after service moves tasks | No stranded tasks, relationship integrity | Delete versus assignment, scope matrix, HTTP |
| `insertTodo(TodoRecord): void`, single or bulk | Matching project or combined | Advisory | Project and optional owner | Owner → Project if combined | SELECT project and candidate sprint, INSERT todo | Current counters, assignment, atomic bulk | Bulk race, conformance, counter failure, HTTP |
| `updateTodo(id, TodoPatch): boolean`, edit or move | Matching project or combined | Advisory | Project and optional owner | Owner → Project if combined | SELECT actual project and candidate sprint, UPDATE selected fields | Membership, patch isolation and correct affected lists | Move/delete races, scope matrix, HTTP |
| `deleteTodo(id): boolean` | Matching project or combined | Advisory | Project and optional owner | Owner → Project if combined | SELECT actual project, DELETE task, service renumbers affected list | Atomic deletion/order | Delete versus edit, scope matrix, HTTP |
| `setTodoOrders(readonly { id, order }[]): void` | Matching project or combined for nonempty batch | Advisory | Project and optional owner | Owner → Project if combined | SELECT IDs as batch, verify scopes, UPDATE with typed unnest | Unique valid IDs, whole-batch validation, stable insertion ordinals | Cross-project batch, failure injection, move race, conformance |

The tests listed here are in `postgres-write.test.ts`, including the shared original conformance cases and the isolated HTTP harness. Cases that deliberately hold a scope lock confirm an actual PostgreSQL blocker before releasing their barrier. Independent projects and pools are exercised separately. Indirect row and uniqueness waits are still possible. No automatic retries or shared application write lock are used.

## Ambiguous commits and shutdown

On an unknown outcome the adapter stores a safe `COMMIT_UNKNOWN` error and fences future writes. Accepted work checks the fence before BEGIN, after waiting for locks, before each queued operation, synchronously before each INSERT, UPDATE or DELETE is sent, and before sending COMMIT. The mutation check runs after any awaited verification queries. It leaves ROLLBACK and connection cleanup available. A SQL command already sent can still complete, and a COMMIT already in flight can still commit. The fence belongs to this adapter instance, so other adapters or processes are not fenced and draining one pool does not close them. Database reads may show a commit whose response was lost. A later successful query cannot prove the earlier result, and restarting clears this in-memory fence. Operators should stop all relevant writers, reconcile observable effects in durable data and only then reopen storage. Do not replay the unknown operation automatically.

Close rejects new work and drains accepted readers and writers, including waiting transactions, before ending the pool once. Nested read/write/close operations fail and helpers reuse the supplied transaction.

## Text compatibility and B4 preflight

Shared validation rejects actual U+0000 and unpaired UTF-16 surrogates at input boundaries. JSON serialization preserves lone surrogate escapes, but UTF-8 encoding in Node replaces lone surrogate code units, and PostgreSQL JSONB rejects incorrect surrogate pairing. Storage checks query values, write scopes and text inside new records and patches, including object keys and arrays. Existing JSON files open under their historical shape rules and unrelated patches can retain historical values. HTTP reports invalid request fields using VALIDATION_ERROR and provider input failure as AI_ERROR. Passwords are validated by their existing request shape because they reach storage only as hashes. Literal backslash escapes and well-formed Unicode are preserved.

B4 must inspect all source records and nested JSON keys and values before import, report incompatible text and field paths without record contents, and stop before changes until the data is reconciled. This phase does not run preflight on real records or transfer data.

## Original runners in PowerShell

From normal PowerShell, use credentials for the approved role and database only. The guard checks the loopback database, role and marker before creating a random schema and cleans up its own schema.

```powershell
Set-Location -LiteralPath '.\server' # From the repository root
$b33Credential = Get-Credential -UserName 'kanbot_b31_runner' -Message 'Isolated Kanbot PostgreSQL test database'
if (-not $b33Credential -or $b33Credential.UserName -ne 'kanbot_b31_runner') { throw 'The approved test role is required.' }
try {
    $b33Password = [uri]::EscapeDataString($b33Credential.GetNetworkCredential().Password)
    $env:TEST_DATABASE_URL = 'postgresql://kanbot_b31_runner:{0}@127.0.0.1:5432/kanbot_b31_test' -f $b33Password
    foreach ($b33Script in @('typecheck','test:postgres-write','test:postgres-schema','test:postgres-read')) {
        npm.cmd run $b33Script
        if ($LASTEXITCODE -ne 0) { throw "$b33Script exited with $LASTEXITCODE" }
    }
} finally {
    Remove-Item Env:TEST_DATABASE_URL -ErrorAction SilentlyContinue
    Remove-Variable b33Credential,b33Password -ErrorAction SilentlyContinue
}

$env:STORAGE = 'json'
$b33Local = & .\scripts\read-local-migration-settings.ps1
$b33Backup = $b33Local.backupPath
$b33Hash = $b33Local.source.sha256.ToUpperInvariant()
foreach ($b33Script in @(
    'test:storage-text','test:auth-storage','test:board-reads','test:board-writes',
    'test:storage','test:json-storage','test:json-recovery','test:backup-restore',
    'test:ai-storage','smoke','contract','test:lifecycle','test:cp5-integration'
)) {
    if ($b33Script -eq 'test:backup-restore') { npm.cmd run $b33Script -- $b33Backup $b33Hash }
    else { npm.cmd run $b33Script }
    if ($LASTEXITCODE -ne 0) { throw "$b33Script exited with $LASTEXITCODE" }
}
```
