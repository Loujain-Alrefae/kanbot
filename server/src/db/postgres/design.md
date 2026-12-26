# B3.1 PostgreSQL schema and isolated verification

Kanbot still uses the JSON adapter at runtime. B3.1 adds a standalone PostgreSQL pool, an isolated-test guard, versioned migrations and a relational schema. The application composition imports none of them. The verification host has PostgreSQL 17.12. Dependencies are pg 8.23.1 and @types/pg 8.23.1.

## Relationships

```mermaid
erDiagram
    USERS ||--o{ PROJECTS : owns
    PROJECTS ||--o{ SPRINTS : contains
    PROJECTS ||--o{ TODOS : contains
    SPRINTS o|--o{ TODOS : "same project, optional"
    USERS {
        text id PK
        text email UK
    }
    PROJECTS {
        text id PK
        text user_id FK
        text key
        bigint next_todo_number
        bigint next_sprint_number
        bigint insertion_ordinal UK
    }
    SPRINTS {
        text id PK
        text project_id FK
        text status
        jsonb completed_stats
        jsonb summary
        bigint insertion_ordinal UK
    }
    TODOS {
        text id PK
        text project_id FK
        text sprint_id FK
        text key
        bigint todo_order
        bigint insertion_ordinal UK
    }
```

## Field mapping

NN means NOT NULL. A dash means no SQL default. NULL is the implicit default on nullable columns. App-side defaults are supplied by the existing callers. No application data is backfilled by the initial migration.

| Record field | Table.column | SQL type | Nullability | Default | Constraint and future conversion |
|---|---|---|---|---|---|
| User.id | users.id | text | NN | — | PK. Copy ID verbatim. |
| User.name | users.name | text | NN | — | Preserve text. |
| User.email | users.email | text | NN | — | Unique, exact comparison. Keep normalization in JavaScript. |
| User.passwordHash | users.password_hash | text | NN | — | Copy opaque hash. Public views omit it. |
| User.createdAt | users.created_at | text | NN | — | Preserve timestamp string. |
| Project.id | projects.id | text | NN | — | PK. Copy ID verbatim. |
| Project.userId | projects.user_id | text | NN | — | FK to users. |
| Project.name | projects.name | text | NN | — | Preserve text. |
| Project.key | projects.key | text | NN | — | Unique per user via (user_id, key). Preserve spelling. |
| Project.description | projects.description | text | NN | — | Preserve empty strings. |
| Project.nextTodoNumber | projects.next_todo_number | bigint | NN | — | Nonnegative safe integer. Convert pg int8 string after range checking. The create route supplies 1. |
| Project.nextSprintNumber | projects.next_sprint_number | bigint | NN | — | Same safe range. The create route supplies 1. |
| Project.createdAt | projects.created_at | text | NN | — | Preserve timestamp string. |
| Project.updatedAt | projects.updated_at | text | NN | — | Preserve string and use in list ordering. |
| Sprint.id | sprints.id | text | NN | — | PK. Also part of (project_id, id), the composite FK target. |
| Sprint.projectId | sprints.project_id | text | NN | — | FK to projects. |
| Sprint.name | sprints.name | text | NN | — | Custom and duplicate names remain representable. |
| Sprint.goal | sprints.goal | text | NN | — | Preserve empty strings. |
| Sprint.startDate | sprints.start_date | text | nullable | NULL | Preserve the date-only string, without time zone conversion. |
| Sprint.endDate | sprints.end_date | text | nullable | NULL | Same date-only rule. |
| Sprint.status | sprints.status | text | NN | — | CHECK planned/active/completed, plus partial uniqueness for active rows. |
| Sprint.startedAt | sprints.started_at | text | nullable | NULL | Preserve timestamp string or SQL NULL. |
| Sprint.completedAt | sprints.completed_at | text | nullable | NULL | Preserve timestamp string or SQL NULL. |
| Sprint.completedStats | sprints.completed_stats | jsonb | nullable | NULL | Object or SQL NULL. Preserve totalTodos, doneTodos, totalPoints, donePoints, byStatus and carriedOver as a historical snapshot. |
| Sprint.summary | sprints.summary | jsonb | nullable | NULL | Object or SQL NULL. Preserve content, source and the generatedAt string. |
| Sprint.createdAt | sprints.created_at | text | NN | — | Preserve timestamp string. |
| Sprint.updatedAt | sprints.updated_at | text | NN | — | Preserve timestamp string. |
| Todo.id | todos.id | text | NN | — | PK. Copy ID verbatim. |
| Todo.projectId | todos.project_id | text | NN | — | FK to projects and part of the composite sprint FK. |
| Todo.sprintId | todos.sprint_id | text | nullable | NULL | Composite FK with project ID. SQL NULL is backlog. |
| Todo.key | todos.key | text | NN | — | Preserve historical prefix and suffix after project key changes. |
| Todo.title | todos.title | text | NN | — | Preserve text. |
| Todo.description | todos.description | text | NN | — | Preserve empty strings. |
| Todo.type | todos.type | text | NN | — | CHECK task/story/bug. |
| Todo.status | todos.status | text | NN | — | CHECK todo/in_progress/in_review/done. |
| Todo.priority | todos.priority | text | NN | — | CHECK low/medium/high/urgent. |
| Todo.storyPoints | todos.story_points | smallint | nullable | NULL | CHECK 1, 2, 3, 5, 8, 13. |
| Todo.labels | todos.labels | text[] | NN | — | One-dimensional, one-based array of non-null strings. Preserve sequence and empty arrays. |
| Todo.dueDate | todos.due_date | text | nullable | NULL | Preserve date-only string. |
| Todo.order | todos.todo_order | bigint | NN | — | Nonnegative safe integer. Ties are allowed. Convert the int8 string with range checking. |
| Todo.createdAt | todos.created_at | text | NN | — | Preserve timestamp string. |
| Todo.updatedAt | todos.updated_at | text | NN | — | Preserve timestamp string. |
| Todo.completedAt | todos.completed_at | text | nullable | NULL | Preserve timestamp string or SQL NULL. |
| Internal ordinal | projects/sprints/todos.insertion_ordinal | bigint identity | NN | identity | Positive and unique within each table. Hidden from the API. |

## Compatibility and ordering

- IDs remain strings. Routes generate UUID strings, while the existing parser accepts legacy non-UUID IDs. The database supplies no public ID defaults.
- Sprint numbers live in the project counter and default-name expression. Custom names need not encode a number and can repeat. Todo numbers are issued from the project counter and incorporated into a historical key, with no separate number field. The JSON adapter does not validate uniqueness of extracted suffixes. Future writers must allocate numbers and increment the project counters atomically. Deletion leaves counters unchanged.
- Text preserves date-only semantics, original timestamp spelling, offsets, precision and historical strings accepted by JSON. Byte equality and canonical ISO string ordering use the C collation. B3.2 must retain the existing JS comparator when exact localeCompare compatibility is required for noncanonical strings.
- Owners' projects sort by descending update time. Sprint lists use the existing status rank, then creation or completion time. Board/task lists use order then creation time. Use insertion_ordinal as the final tiebreaker. Gaps after rollback are harmless to ordering. A future importer should assign ordinals from each source JSON array and then advance the identity sequence. This sequence does not allocate business numbers.
- Record-level nullable summary/statistics map to SQL NULL and non-null values map to JSONB objects. Nested values, including nulls, survive JSONB; key order is immaterial. The JSON parser accepts unknown top-level record properties. A future importer must flag these extensions and PostgreSQL-incompatible text such as U+0000 before moving data. The migration stores empty strings and arrays as values.
- Project deletion cascades to tasks and sprints. A user with owned projects cannot be deleted. The same-project sprint FK is deferred, allowing both project cascades to complete before the commit check. Direct deletion of a referenced sprint fails at commit. A future writer must check eligibility and explicitly move and reorder tasks before deleting a planned sprint. Completion must snapshot historical stats, transfer unfinished tasks, keep finished tasks and the current summary, and commit all changes together. There are no business triggers.

## Indexes

| Table | Columns and predicate | Type and purpose |
|---|---|---|
| users | id; email | PK and unique B-tree for ID and normalized email lookup. |
| projects | id; (user_id, key) | PK and unique B-tree for ID and owner-key lookup. |
| projects | (user_id, updated_at DESC, insertion_ordinal) | B-tree for projects by owner in display order. |
| sprints | id; (project_id, id) | PK for owned lookup, composite unique key for the todo FK. |
| sprints | project_id WHERE active | Partial unique B-tree for active lookup and one active sprint. |
| sprints | (project_id, status, created_at, insertion_ordinal) | B-tree for project/state reads and creation ties. |
| sprints | (project_id, coalesce(completed_at, '') DESC, insertion_ordinal) WHERE completed | Partial B-tree for completed history and ties. |
| todos | id | PK for task lookup. |
| todos | (project_id, sprint_id, todo_order, created_at, insertion_ordinal) | B-tree for project/sprint/backlog reads and composite FK lookup. |
| todos | (project_id, sprint_id, status, todo_order, created_at, insertion_ordinal) WHERE sprint_id IS NOT NULL | Partial B-tree for ordered board columns. |
| projects, sprints, todos | insertion_ordinal | Unique B-trees protect internal tiebreakers. |
| schema_migrations | version; filename | PK and unique B-tree for migration history. |

Keep actual search semantics in the adapter and route layer. Current task filtering, including case-insensitive substring search across labels, uses JavaScript. No full-text index, extension or measured speedup is assumed.

## Pool, migrations and future locking

The caller creates a bounded pg pool explicitly and awaits end() at teardown. Client leases release in finally and discard failed connections. A transaction uses one connection and rolls back on failure, without retries. Connection failures and idle-connection errors produce sanitized messages.

The runner loads consecutive numbered SQL files, fingerprints their contents with SHA‑256 after normalizing CRLF to LF, and validates history before applying pending files. PostgreSQL's advisory transaction lock serializes runners for the same schema; SQL and history changes commit together. Failed SQL is rolled back without a success record. No migration runs at application startup. The source-based test suite reads the checked-in SQL files from this directory.

For B3.3, registration can serialize on a transaction-scoped lock keyed by normalized email before a user row exists. A unique constraint remains the backstop. Project creation can lock the persisted user before the new project exists. Owner-plus-project operations lock owner first and project second. Project-only operations lock the project without subsequently requesting the owner lock. Read current state after acquiring a lock that may have waited, and use one leased connection per transaction. The schema alone does not establish production lock ordering or business transaction isolation.

## Local test database

Use an authorized local PostgreSQL instance and a new empty dedicated database named kanbot_b31_test. Check that the intended database and role names are unclaimed before creation. If either exists and ownership is uncertain, stop without reusing, changing or dropping it. An authorized bootstrap administrator can provision the following using psql. The admin database is only used for provisioning. The test suite never connects to it. The psql password prompt does not echo the password.

```sql
CREATE ROLE kanbot_b31_runner LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
\password kanbot_b31_runner
CREATE DATABASE kanbot_b31_test OWNER kanbot_b31_runner;
COMMENT ON DATABASE kanbot_b31_test IS 'kanbot:b31:disposable-test:v1';
```

In normal PowerShell, use the actual local port and enter the dedicated role credentials in a prompt.

```powershell
Set-Location -LiteralPath '.\server' # From the repository root
$b31Credential = Get-Credential -UserName 'kanbot_b31_runner' -Message 'Isolated PostgreSQL test owner'
$b31Port = 5432
if (-not $b31Credential) { throw 'No test credentials were entered.' }
try {
    $b31UserUri = [uri]::EscapeDataString($b31Credential.UserName)
    $b31PasswordUri = [uri]::EscapeDataString($b31Credential.GetNetworkCredential().Password)
    $env:TEST_DATABASE_URL = 'postgresql://{0}:{1}@127.0.0.1:{2}/kanbot_b31_test' -f $b31UserUri, $b31PasswordUri, $b31Port
    npm.cmd run test:postgres-schema
    if ($LASTEXITCODE -ne 0) { throw 'PostgreSQL schema tests failed to complete.' }
} finally {
    Remove-Item Env:TEST_DATABASE_URL -ErrorAction SilentlyContinue
    Remove-Variable b31Credential,b31PasswordUri,b31UserUri -ErrorAction SilentlyContinue
}
```

The suite accepts only explicit loopback credentials from TEST_DATABASE_URL, with no URI options or fallback to DATABASE_URL. It checks actual server address, port, database name, restricted owner and marker before checking for existing objects. A database-level test-run lock coordinates cooperating suites. The suite creates a randomly named schema and drops only that schema after the run. The dedicated database remains available for reuse when empty. No reset or drop-database command is supplied.

A private Windows cluster was provisioned during B3.1 and PostgreSQL 17.12 authenticated the restricted role on 127.0.0.1. The original PostgreSQL and JSON test launchers both stopped before running cases because tsx encountered uv_os_get_passwd ENOMEM. The private cluster was stopped and removed. Final suite results are pending a run from normal PowerShell.
