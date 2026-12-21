import { compare, insertRows } from './rows.js';
import { randomUUID, scryptSync } from 'node:crypto';
import { mkdtemp, open, realpath, rm, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseError, type PoolClient } from 'pg';
import type { Data } from '../records.js';
import { readPostgresTestConfig, testDatabaseMarker, testDatabaseName } from '../postgres/config.js';
import { migrateTestSchema, readInitialMigration } from '../postgres/migrate.js';
import { createPostgresPool, withPostgresClient } from '../postgres/pool.js';
import { verifyPostgresReadiness } from '../postgres/readiness.js';
import { isOwnedPostgresTestSchema, retainOwnedPostgresTestSchema, withPostgresTestSchema, type PostgresTestSchema } from '../postgres/test-database.js';
import { auditSnapshot, collections, counts, sha256 } from './preflight.js';

const createdAt = '2026-02-01T10:00:00.001+03:00';
const fixture = (): Data => {
  const salt = Buffer.alloc(16, 1);
  const passwordHash = `${salt.toString('hex')}.${scryptSync('fixture-only-password', salt, 64).toString('hex')}`;
  const project = { id: 'synthetic-project', userId: 'synthetic-owner', name: 'خطة 😀', key: 'SYN',
    description: 'Line\n\t %_ literal \\u0000', nextTodoNumber: 14, nextSprintNumber: 9, createdAt, updatedAt: createdAt };
  const sprint = { id: 'synthetic-sprint', projectId: project.id, name: 'Sprint 4', goal: '', status: 'completed' as const,
    startDate: '2026-01-21', endDate: '2026-02-03', startedAt: createdAt, completedAt: createdAt,
    completedStats: { totalTodos: 2, doneTodos: 1, totalPoints: 3, donePoints: 3, carriedOver: 1,
      byStatus: { todo: 1, in_progress: 0, in_review: 0, done: 1 } },
    summary: { content: '## Historical fixture', source: 'mock' as const, generatedAt: createdAt }, createdAt, updatedAt: createdAt };
  const todo = { id: 'z-first', projectId: project.id, sprintId: null, key: 'OLD-2', title: 'مهمة %_', description: '',
    type: 'task' as const, status: 'todo' as const, priority: 'medium' as const, storyPoints: null, labels: ['fixture', 'عربي'],
    dueDate: null, order: 4, createdAt, updatedAt: createdAt, completedAt: null };
  return {
    users: [{ id: project.userId, email: 'synthetic@example.test', name: 'Fixture', passwordHash, createdAt }],
    projects: [project, { ...project, id: 'a-empty-project', key: 'EMPTY' }],
    sprints: [sprint, { ...sprint, id: 'synthetic-planned', name: 'Sprint 8', status: 'planned', startedAt: null, completedAt: null,
      completedStats: null, summary: null, startDate: null, endDate: null }],
    todos: [todo, { ...todo, id: 'a-second', key: 'SYN-5' },
      { ...todo, id: 'synthetic-done', key: 'SYN-9', sprintId: sprint.id, status: 'done', storyPoints: 3, completedAt: createdAt }],
  };
};

function failure(code: string, stage?: string, error?: unknown) {
  const sqlState = error instanceof DatabaseError && error.code && /^[0-9A-Z]{5}$/.test(error.code) ? error.code : undefined;
  const constraint = error instanceof DatabaseError && error.constraint && /^[a-z_][a-z0-9_]{0,62}$/.test(error.constraint)
    ? error.constraint : undefined;
  const message = code === 'MIGRATION_COMMIT_UNKNOWN' ? 'MIGRATION_COMMIT_UNKNOWN — RECONCILIATION REQUIRED' : code;
  const diagnostics = [stage, sqlState, constraint].filter(Boolean).join(', ');
  // Keep the stage and safe identifiers, without PostgreSQL's message, detail, SQL or values.
  return Object.assign(new Error(diagnostics ? `${message} (${diagnostics})` : message), { code, stage, sqlState, constraint });
}

async function safeJournalParent() {
  const parent = await realpath(tmpdir());
  const server = resolve(fileURLToPath(new URL('../../../', import.meta.url)));
  const backupDirectory = join(dirname(dirname(server)), 'kanbot-backups');
  for (const protectedPath of [join(server, 'data'), backupDirectory]) {
    const canonical = await realpath(protectedPath).catch((error: unknown) => {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return protectedPath;
      throw error;
    });
    const difference = relative(canonical, parent);
    if (!isAbsolute(difference) && difference !== '..' && !difference.startsWith(`..${sep}`)) {
      throw failure('MIGRATION_JOURNAL_LOCATION_NOT_ISOLATED');
    }
  }
  return parent;
}

export function syntheticDestination(environment = process.env) {
  const config = readPostgresTestConfig(environment);
  if (new URL(environment.TEST_DATABASE_URL!).hostname !== '127.0.0.1' ||
      config.host !== '127.0.0.1' || config.port !== 5432 || config.user !== 'kanbot_b31_runner') {
    throw failure('MIGRATION_DESTINATION_NOT_APPROVED');
  }
  return config;
}

async function assertTarget(client: PoolClient, target: PostgresTestSchema) {
  if (!isOwnedPostgresTestSchema(target)) throw failure('MIGRATION_SCHEMA_NOT_OWNED');
  const { rows } = await client.query<{ approved: boolean }>(`
    SELECT current_database() = $2 AND inet_server_addr() = '127.0.0.1'::inet AND inet_server_port() = 5432
        AND current_user = 'kanbot_b31_runner' AND session_user = current_user AND n.nspowner = r.oid AND d.datdba = r.oid
        AND shobj_description(d.oid, 'pg_database') = $3
        AND r.rolcanlogin AND NOT (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls) AS approved
    FROM pg_namespace n CROSS JOIN pg_database d CROSS JOIN pg_roles r
    WHERE n.nspname = $1 AND d.datname = current_database() AND r.rolname = current_user`,
    [target.name, testDatabaseName, testDatabaseMarker]);
  if (!rows[0]?.approved) throw failure('MIGRATION_DESTINATION_NOT_APPROVED');
}

function lock(client: PoolClient, schema: string) {
  return client.query("SELECT pg_advisory_xact_lock(hashtextextended('kanbot:b4:import:' || $1, 0))", [schema]);
}

async function commit(client: PoolClient, target: PostgresTestSchema) {
  try {
    const { command } = await client.query('COMMIT');
    if (command === 'COMMIT') return;
    if (command === 'ROLLBACK') throw failure('MIGRATION_COMMIT_REJECTED');
    throw failure('MIGRATION_UNEXPECTED_COMMIT_RESULT');
  } catch (error) {
    if ((error instanceof Error && 'code' in error && error.code === 'MIGRATION_COMMIT_REJECTED') ||
        (error instanceof DatabaseError && error.severity === 'ERROR' && error.code &&
          !/^(08|57P|40003)/.test(error.code))) throw failure('MIGRATION_COMMIT_REJECTED', 'commit', error);
    retainOwnedPostgresTestSchema(target, true);
    throw failure('MIGRATION_COMMIT_UNKNOWN', 'commit', error);
  }
}

/** Entry point intentionally accepts no path, externally supplied records, credentials, or schema. */
export async function withSyntheticMigration<T>(run: (session: {
  readonly sourceSha256: string;
  readonly journal: string;
  readonly target: PostgresTestSchema;
  importFixture(expectedSha256: string, confirmation: 'synthetic-only'): Promise<unknown>;
  verifyFixture(): Promise<Awaited<ReturnType<typeof compare>>>;
  reconcileFixture(): Promise<'matching' | 'empty' | 'different'>;
}) => Promise<T>) {
  if (arguments.length !== 1 || typeof run !== 'function') throw failure('MIGRATION_SYNTHETIC_SOURCE_ONLY');
  const config = syntheticDestination();
  const parent = await safeJournalParent();
  const control = createPostgresPool(config);
  const source = fixture();
  const bytes = Buffer.from(JSON.stringify(source));
  const sourceSha256 = sha256(bytes);
  let applicationReady = false;
  try {
    return await withPostgresTestSchema(control, config, async (target) => {
      await migrateTestSchema(target, await readInitialMigration());
      const directory = await mkdtemp(join(parent, 'kanbot-b4-synthetic-'));
      const journal = join(directory, 'attempt.json');
      let unknown = false;
      let reconciled = false;
      const verifyFixture = async () => {
        const pool = createPostgresPool(config);
        try {
          return await withPostgresClient(pool, async (client) => {
            // Wait before taking the snapshot, including when a previous COMMIT is still finishing.
            await client.query("SELECT pg_advisory_lock(hashtextextended('kanbot:b4:import:' || $1, 0))", [target.name]);
            try {
              await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY');
              try {
                await assertTarget(client, target);
                const verified = await compare(client, target.name, source);
                await client.query('COMMIT');
                return verified;
              } catch (error) {
                try { await client.query('ROLLBACK'); } catch { /* Discard the lease. */ }
                throw error;
              }
            } finally {
              await client.query("SELECT pg_advisory_unlock(hashtextextended('kanbot:b4:import:' || $1, 0))", [target.name]);
            }
          });
        } finally { await pool.end(); }
      };
      try { return await run({
        sourceSha256, journal, target, verifyFixture,
        async reconcileFixture() {
          if (!unknown) throw failure('MIGRATION_NO_UNCERTAIN_ATTEMPT');
          const verified = await verifyFixture();
          const empty = collections.every((name) => verified.counts[name] === 0) &&
            verified.differences.every(({ kind }) => kind === 'missing');
          if (!verified.differences.length || empty) {
            retainOwnedPostgresTestSchema(target, false);
            reconciled = true;
          }
          return !verified.differences.length ? 'matching' : empty ? 'empty' : 'different';
        },
        async importFixture(expectedSha256, confirmation) {
          if (arguments.length !== 2 || confirmation !== 'synthetic-only') throw failure('MIGRATION_SYNTHETIC_CONFIRMATION_REQUIRED');
          const { data } = auditSnapshot(bytes, expectedSha256);
          if (!data) throw failure('MIGRATION_PREFLIGHT_FAILED');
          const pool = createPostgresPool(config);
          try {
            await verifyPostgresReadiness(pool, target.name, testDatabaseName);
            return await withPostgresClient(pool, async (client) => {
              let stage = 'begin';
              try {
                await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
                stage = 'destination';
                await assertTarget(client, target);
                await lock(client, target.name);
                const tables = collections.map((name) => `"${target.name}".${name}`);
                await client.query(`LOCK TABLE ${tables.join(', ')} IN SHARE ROW EXCLUSIVE MODE`);
                for (const table of tables) {
                  if ((await client.query(`SELECT 1 FROM ${table} LIMIT 1`)).rowCount) throw failure('MIGRATION_DESTINATION_NOT_EMPTY');
                }
                // Exclusive creation persists the attempt before DML. An existing or incomplete
                // journal also blocks re-entry; PostgreSQL's pristine guard covers process loss.
                stage = 'journal';
                const evidence = await open(journal, 'wx').catch(() => { throw failure('MIGRATION_ATTEMPT_ALREADY_RECORDED'); });
                try {
                  await evidence.writeFile(JSON.stringify({ version: 1, schemaVersion: 1, importId: randomUUID(), sourceSha256,
                    schema: target.name, database: testDatabaseName, startedAt: new Date().toISOString(), counts: counts(data) }));
                  await evidence.sync();
                } finally { await evidence.close(); }
                await insertRows(client, target.name, data, (phase) => { stage = phase; });
                stage = 'verify';
                const verified = await compare(client, target.name, data);
                if (verified.differences.length) throw failure('MIGRATION_VERIFICATION_FAILED', stage);
                await commit(client, target);
                applicationReady = true;
                return verified;
              } catch (error) {
                if (error instanceof Error && 'code' in error && error.code === 'MIGRATION_COMMIT_UNKNOWN') {
                  unknown = true;
                  throw error;
                }
                try { await client.query('ROLLBACK'); } catch { /* Discard the lease. */ }
                if (error instanceof Error && 'code' in error && typeof error.code === 'string' && error.code.startsWith('MIGRATION_')) throw error;
                throw failure('MIGRATION_WRITE_FAILED', stage, error);
              }
            });
          } finally { await pool.end(); }
        },
      }); } finally {
        if (!unknown || reconciled) {
          const resolved = await realpath(directory);
          if (resolved !== directory || dirname(resolved) !== parent) throw failure('MIGRATION_JOURNAL_CLEANUP_SCOPE');
          // Remove only the two paths created here, never a recursive tree supplied by a caller.
          await rm(journal, { force: true });
          await rmdir(directory);
        }
      }
    }, () => applicationReady);
  } finally { await control.end(); }
}
