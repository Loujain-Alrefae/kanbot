import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import type { Pool, PoolClient } from 'pg';
import { migrationManifest, readMigrations } from './migrate.js';
import { withPostgresClient } from './pool.js';
import { userProfileUpdateColumns, grantUserProfilePrivileges } from './user-profile-grants.js';
import { deliveryUpdateColumns, grantNotificationPrivileges, notificationUpdateColumns, preferenceUpdateColumns } from './notification-grants.js';

const tables = ['schema_migrations', 'users', 'projects', 'sprints', 'todos', 'project_members',
  'project_invitations', 'email_verifications', 'registration_challenges', 'project_invitation_deliveries'];
const sequences = ['projects', 'sprints', 'todos'].map((name) => name + '_insertion_ordinal_seq');
const grants = {
  users: userProfileUpdateColumns,
  notifications: notificationUpdateColumns,
  notification_preferences: preferenceUpdateColumns,
  notification_deliveries: deliveryUpdateColumns,
};
const additions: Record<string, string[]> = { users: ['job_title', 'bio', 'session_version'], todos: ['assignee_id'] };
const notificationTables = ['notifications', 'notification_preferences', 'notification_deliveries'];
const featureIndexes = ['todos_by_assignee', 'todos_assignment_deadlines', 'sprints_active_end_dates',
  'notifications_feed', 'notifications_unread', 'notification_delivery_due', 'notification_delivery_leases'];
const featureConstraints = ['users_job_title_check', 'users_bio_check', 'users_session_version_check', 'todos_assignee_membership'];

export class UpgradeRefused extends Error {}

export async function verifyUpgradeBackup(path: string, expected: string) {
  const sha = createHash('sha256');
  try {
    for await (const chunk of createReadStream(path)) sha.update(chunk);
  } catch {
    throw new UpgradeRefused('APPROVED_BACKUP_UNREADABLE');
  }
  if (sha.digest('hex') !== expected.toLowerCase()) throw new UpgradeRefused('APPROVED_BACKUP_CHECKSUM_MISMATCH');
}

export async function readUpgradeManifest() {
  const manifest = migrationManifest(await readMigrations());
  if (manifest.length !== 9 ||
      manifest[7]?.filename !== '008_user_profile.sql' ||
      manifest[7].checksum !== 'fd3200fc801653222ddaaaf5f31aeaecd0ecd9fc9fb75fdc759d6f323cf3e794' ||
      manifest[8]?.filename !== '009_task_assignment.sql' ||
      manifest[8].checksum !== '986cf5051560970c6ce31de5d6ec0c3a871627d4befac488d6a7a61e202db0f0') {
    throw new UpgradeRefused('UPGRADE_MIGRATION_FILES_CHANGED');
  }
  return manifest;
}

type Manifest = Awaited<ReturnType<typeof readUpgradeManifest>>;
export interface UpgradeTarget {
  schema: string;
  appRole: string;
  lockKey: string;
  assertIdentity(client: PoolClient): Promise<void>;
}

function identifier(name: string) {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(name)) throw new UpgradeRefused('INVALID_UPGRADE_IDENTIFIER');
  return '"' + name + '"';
}

async function assertIdle(client: PoolClient) {
  await client.query('SELECT pg_stat_clear_snapshot()');
  const { rows } = await client.query<{ idle: boolean }>(`
    SELECT NOT EXISTS (SELECT FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()
      AND backend_type IN ('client backend','logical replication worker'))
      AND NOT EXISTS (SELECT FROM pg_prepared_xacts WHERE database=current_database()) AS idle`);
  if (!rows[0]?.idle) throw new UpgradeRefused('UPGRADE_REQUIRES_STOPPED_WRITERS_AND_CLIENTS');
}

async function history(client: PoolClient, manifest: Manifest) {
  const { rows } = await client.query<{ version: number; filename: string; checksum: string }>(
    'SELECT version, filename, checksum FROM schema_migrations ORDER BY version');
  if (![7, 9].includes(rows.length) || rows.some((row, i) => row.version !== manifest[i]?.version ||
      row.filename !== manifest[i].filename || row.checksum !== manifest[i].checksum)) {
    throw new UpgradeRefused('UPGRADE_UNEXPECTED_OR_PARTIAL_MIGRATION_HISTORY');
  }
  return rows.length;
}

interface CatalogRow { kind: string; table_name: string; name: string; spec: unknown }
export async function readMigrationCatalog(client: PoolClient, schema: string) {
  return (await client.query<CatalogRow>(`
    WITH relations AS (SELECT * FROM pg_class WHERE relnamespace=to_regnamespace($1))
    SELECT 'relation' AS kind, '' AS table_name, relname::text AS name,
      jsonb_build_array(relkind, relpersistence, relrowsecurity, relforcerowsecurity, relreplident, reloptions,
        CASE WHEN relkind IN ('v','m') THEN pg_get_viewdef(oid) END) AS spec
      FROM relations
    UNION ALL SELECT 'column', r.relname, a.attname,
      jsonb_build_array(format_type(a.atttypid,a.atttypmod), a.attnotnull, a.attidentity, a.attgenerated,
        co.collname, pg_get_expr(d.adbin,d.adrelid))
      FROM relations r JOIN pg_attribute a ON a.attrelid=r.oid
      LEFT JOIN pg_attrdef d ON d.adrelid=r.oid AND d.adnum=a.attnum
      LEFT JOIN pg_collation co ON co.oid=a.attcollation
      WHERE r.relkind IN ('r','p','v','m','f') AND a.attnum>0 AND NOT a.attisdropped
    UNION ALL SELECT 'constraint', r.relname, k.conname, jsonb_build_array(pg_get_constraintdef(k.oid),k.convalidated)
      FROM relations r JOIN pg_constraint k ON k.conrelid=r.oid
    UNION ALL SELECT 'index', t.relname, r.relname,
      jsonb_build_array(pg_get_indexdef(r.oid),i.indisvalid,i.indisready)
      FROM relations r JOIN pg_index i ON i.indexrelid=r.oid JOIN relations t ON t.oid=i.indrelid
    UNION ALL SELECT 'trigger', r.relname, t.tgname, jsonb_build_array(pg_get_triggerdef(t.oid),t.tgenabled)
      FROM relations r JOIN pg_trigger t ON t.tgrelid=r.oid WHERE NOT t.tgisinternal
    UNION ALL SELECT 'sequence', '', r.relname, to_jsonb(s)-'seqrelid'
      FROM relations r JOIN pg_sequence s ON s.seqrelid=r.oid
    UNION ALL SELECT 'routine', '', p.oid::regprocedure::text, to_jsonb(pg_get_functiondef(p.oid))
      FROM pg_proc p WHERE p.pronamespace=to_regnamespace($1) AND p.prokind IN ('f','p','w')
    ORDER BY 1,2,3`, [schema])).rows;
}

function featureObject(row: CatalogRow) {
  return notificationTables.includes(row.table_name) || notificationTables.includes(row.name) ||
    featureIndexes.includes(row.name) || featureConstraints.includes(row.name) ||
    (row.kind === 'relation' && notificationTables.some((name) => row.name.startsWith(name + '_'))) ||
    (row.kind === 'column' && additions[row.table_name]?.includes(row.name));
}

export function migrationCatalogDigest(rows: CatalogRow[]) {
  // Catalog row order is independent of database locale.
  return createHash('sha256').update(JSON.stringify(rows.map(row => JSON.stringify(row)).sort())).digest('hex');
}

// Catalog fingerprint for the additions made by the two pinned migrations on PostgreSQL 17.
const expectedFeatureCatalog = '442d502cfed65967fa50abdcfdd772ef0976542c60166289efc32e320681ab5b';

async function assertApplicationBounds(client: PoolClient, { appRole, schema }: UpgradeTarget) {
  const { rows } = await client.query<{ allowed: boolean }>(`
    SELECT r.rolcanlogin AND NOT (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls)
      AND NOT EXISTS (SELECT FROM pg_auth_members WHERE member=r.oid)
      AND NOT has_database_privilege(r.oid,current_database(),'CREATE,TEMP')
      AND has_schema_privilege(r.oid,$2,'USAGE')
      AND NOT EXISTS (SELECT FROM pg_namespace n WHERE n.nspname !~ '^pg_' AND n.nspname<>'information_schema'
        AND has_schema_privilege(r.oid,n.oid,'CREATE'))
      AND NOT EXISTS (SELECT FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname !~ '^pg_' AND n.nspname<>'information_schema' AND (
          (c.relkind='S' AND has_sequence_privilege(r.oid,c.oid,'SELECT,USAGE,UPDATE'))
          OR (c.relkind IN ('r','p','v','m','f') AND (
            c.relowner=r.oid
            OR (NOT (n.nspname=$2 AND c.relname=ANY($3::name[]))
              AND has_any_column_privilege(r.oid,c.oid,'SELECT,INSERT,UPDATE'))
            OR has_table_privilege(r.oid,c.oid,'TRUNCATE,REFERENCES,TRIGGER,MAINTAIN,SELECT WITH GRANT OPTION,INSERT WITH GRANT OPTION,UPDATE WITH GRANT OPTION,DELETE WITH GRANT OPTION')
            OR has_any_column_privilege(r.oid,c.oid,'REFERENCES,SELECT WITH GRANT OPTION,INSERT WITH GRANT OPTION,UPDATE WITH GRANT OPTION')
            OR (NOT (n.nspname=$2 AND c.relname IN ('projects','sprints','todos','project_members'))
              AND has_table_privilege(r.oid,c.oid,'DELETE'))
            OR (n.nspname=$2 AND c.relname='schema_migrations' AND has_any_column_privilege(r.oid,c.oid,'INSERT,UPDATE'))
          ))))
      AND NOT EXISTS (SELECT FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
        WHERE n.nspname !~ '^pg_' AND n.nspname<>'information_schema' AND p.prosecdef
          AND has_function_privilege(r.oid,p.oid,'EXECUTE'))
      AND NOT EXISTS (SELECT FROM pg_foreign_server f WHERE has_server_privilege(r.oid,f.oid,'USAGE')) AS allowed
    FROM pg_roles r WHERE rolname=$1`, [appRole, schema, [...tables, ...notificationTables]]);
  if (!rows[0]?.allowed) throw new UpgradeRefused('UPGRADE_UNEXPECTED_APPLICATION_GRANTS');
}

async function verifyFeatures(client: PoolClient, objects: CatalogRow[], target: UpgradeTarget) {
  if (migrationCatalogDigest(objects.filter(featureObject)) !== expectedFeatureCatalog) {
    throw new UpgradeRefused('UPGRADE_FEATURE_SCHEMA_MISMATCH');
  }
  const { rows } = await client.query<{ clean: boolean }>(`
    SELECT NOT EXISTS (SELECT FROM users WHERE job_title IS NOT NULL OR bio IS NOT NULL OR session_version<>0)
      AND NOT EXISTS (SELECT FROM todos WHERE assignee_id IS NOT NULL)
      AND NOT EXISTS (SELECT FROM notifications) AND NOT EXISTS (SELECT FROM notification_preferences)
      AND NOT EXISTS (SELECT FROM notification_deliveries) AS clean`);
  if (!rows[0]?.clean) throw new UpgradeRefused('UPGRADE_UNEXPECTED_FEATURE_DATA');
  for (const [table, columns] of Object.entries(grants)) {
    const { rows: acl } = await client.query<{ allowed: boolean }>(`
      SELECT c.relowner=(SELECT oid FROM pg_roles WHERE rolname=current_user)
        AND has_table_privilege($1,c.oid,'SELECT') AND has_table_privilege($1,c.oid,'INSERT')
        AND NOT has_table_privilege($1,c.oid,'UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN,SELECT WITH GRANT OPTION,INSERT WITH GRANT OPTION,UPDATE WITH GRANT OPTION')
        AND NOT has_any_column_privilege($1,c.oid,'REFERENCES,SELECT WITH GRANT OPTION,INSERT WITH GRANT OPTION,UPDATE WITH GRANT OPTION')
        AND NOT EXISTS (SELECT FROM pg_attribute a WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
          AND has_column_privilege($1,c.oid,a.attnum,'UPDATE')<>(a.attname=ANY($3::name[])))
        AND ($2='users' OR (
          NOT EXISTS (SELECT FROM aclexplode(c.relacl) g
            WHERE g.grantee<>c.relowner AND (g.grantee<>r.oid OR g.is_grantable OR g.privilege_type NOT IN ('SELECT','INSERT')))
          AND NOT EXISTS (SELECT FROM pg_attribute a CROSS JOIN LATERAL aclexplode(a.attacl) g
            WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
              AND (g.grantee<>r.oid OR g.is_grantable OR g.privilege_type<>'UPDATE'))
        )) AS allowed
      FROM pg_class c CROSS JOIN pg_roles r WHERE c.oid=to_regclass($2) AND r.rolname=$1`, [target.appRole, table, columns]);
    if (!acl[0]?.allowed) throw new UpgradeRefused('UPGRADE_UNEXPECTED_APPLICATION_GRANTS');
  }
}

async function accessBaseline(client: PoolClient, schema: string, appRole: string) {
  const { rows } = await client.query<{ key: string; owner: string; acl: string[] | null; public_acl: boolean }>(`
    WITH rel AS (SELECT * FROM pg_class WHERE relnamespace=to_regnamespace($1)),
      acl AS (
        SELECT 'schema' AS key, nspowner AS owner, nspacl AS entries FROM pg_namespace WHERE nspname=$1
        UNION ALL SELECT 'relation:' || relname, relowner, relacl FROM rel
        UNION ALL SELECT 'column:' || r.relname || '.' || a.attname, r.relowner, a.attacl
          FROM rel r JOIN pg_attribute a ON a.attrelid=r.oid WHERE a.attnum>0 AND NOT a.attisdropped
        UNION ALL SELECT 'routine:' || oid::regprocedure::text, proowner, coalesce(proacl,acldefault('f',proowner))
          FROM pg_proc WHERE pronamespace=to_regnamespace($1)
      )
    SELECT key, pg_get_userbyid(owner) AS owner,
      ARRAY(SELECT item::text FROM unnest(entries) item ORDER BY item::text) AS acl,
      EXISTS (SELECT FROM aclexplode(entries) WHERE grantee=0) AS public_acl
    FROM acl ORDER BY key`, [schema]);
  if (rows.some(row => row.public_acl)) throw new UpgradeRefused('UPGRADE_PUBLIC_ACCESS_PRESENT');
  return rows.map(({ key, owner, acl }) => ({
    key, owner, acl: key.startsWith('column:users.') && userProfileUpdateColumns.some(column => key === 'column:users.' + column)
      ? acl?.filter(item => item !== appRole + '=w/' + owner) : acl,
  }));
}

async function snapshot(client: PoolClient, target: UpgradeTarget, objects: CatalogRow[]) {
  const data = [];
  for (const table of tables) {
    const projection = await client.query<{ record: string }>(`
      SELECT record FROM (SELECT (to_jsonb(t)-$1::text[])::text AS record FROM ${identifier(table)} t
      ${table === 'schema_migrations' ? 'WHERE version<=7' : ''}) AS projected ORDER BY record COLLATE "C"`, [additions[table] ?? []]);
    const digest = createHash('sha256');
    for (const row of projection.rows) digest.update(row.record + '\n');
    data.push({ table, count: projection.rows.length, sha256: digest.digest('hex') });
  }
  const sequenceState = [];
  for (const sequence of sequences) {
    sequenceState.push((await client.query(`SELECT last_value::text, is_called FROM ${identifier(sequence)}`)).rows);
  }
  const existing = objects.filter(row => !featureObject(row));
  const { rows: identities } = await client.query<{ kind: string; table_name: string; name: string; oid: string }>(`
    SELECT 'relation' AS kind, '' AS table_name, c.relname::text AS name, c.oid::text AS oid
      FROM pg_class c WHERE c.relnamespace=to_regnamespace($1)
    UNION ALL SELECT 'constraint', c.relname, k.conname, k.oid::text FROM pg_constraint k
      JOIN pg_class c ON c.oid=k.conrelid WHERE c.relnamespace=to_regnamespace($1)
    UNION ALL SELECT 'routine', '', p.oid::regprocedure::text, p.oid::text
      FROM pg_proc p WHERE p.pronamespace=to_regnamespace($1)
    UNION ALL SELECT 'trigger', c.relname, t.tgname, t.oid::text FROM pg_trigger t
      JOIN pg_class c ON c.oid=t.tgrelid WHERE c.relnamespace=to_regnamespace($1) AND NOT t.tgisinternal
    ORDER BY 1,2,3`, [target.schema]);
  const acl = (await accessBaseline(client, target.schema, target.appRole)).filter(row => {
    const name = row.key.split(':')[1]?.split('.')[0];
    return !name || !notificationTables.includes(name) &&
      !featureIndexes.includes(name) && !notificationTables.some(table => name.startsWith(table + '_')) &&
      !Object.entries(additions).some(([table, columns]) => columns.some(column => row.key === 'column:' + table + '.' + column));
  });
  return { data, sequenceState, existing, objectIds: identities.filter(row => !featureObject({ ...row, spec: null })), acl };
}

async function prepare(client: PoolClient, target: UpgradeTarget) {
  await target.assertIdentity(client);
  await client.query(`SET LOCAL search_path TO pg_catalog, ${identifier(target.schema)}`);
  await client.query("SET LOCAL TIME ZONE 'UTC'");
  await client.query("SET LOCAL DateStyle TO 'ISO, YMD'");
  await assertIdle(client);
}

async function inspect(client: PoolClient, target: UpgradeTarget, manifest: Manifest) {
  const version = await history(client, manifest);
  const objects = await readMigrationCatalog(client, target.schema);
  if (version === 7 && objects.some(featureObject)) throw new UpgradeRefused('UPGRADE_PARTIAL_SCHEMA');
  const expectedTables = version === 7 ? tables : [...tables, ...notificationTables];
  const actualTables = objects.filter(row => row.kind === 'relation' &&
    Array.isArray(row.spec) && ['r', 'p', 'f'].includes(String(row.spec[0]))).map(row => row.name);
  if (!isDeepStrictEqual(actualTables.sort(), [...expectedTables].sort())) {
    throw new UpgradeRefused('UPGRADE_UNEXPECTED_TABLE_INVENTORY');
  }
  await assertApplicationBounds(client, target);
  if (version === 9) await verifyFeatures(client, objects, target);
  return { version, baseline: await snapshot(client, target, objects) };
}

async function readOnly<T>(pool: Pool, target: UpgradeTarget, work: (client: PoolClient) => Promise<T>) {
  return withPostgresClient(pool, async client => {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    try {
      await prepare(client, target);
      const result = await work(client);
      await assertIdle(client);
      return result;
    } finally { await client.query('ROLLBACK'); }
  });
}

export async function inspectUpgrade009(pool: Pool, target: UpgradeTarget) {
  const manifest = await readUpgradeManifest();
  return (await readOnly(pool, target, client => inspect(client, target, manifest))).version;
}

type Checkpoint = '008-applied' | '008-granted' | '009-applied' | '009-granted' | 'pre-commit';
interface UpgradeHooks {
  checkpoint?: (point: Checkpoint, client: PoolClient) => void | Promise<void>;
  commit?: (client: PoolClient) => Promise<void>;
}

export async function upgrade009(pool: Pool, target: UpgradeTarget, hooks: UpgradeHooks = {}) {
  const manifest = await readUpgradeManifest();
  let before: Awaited<ReturnType<typeof snapshot>> | undefined;
  let commitSent = false;
  try {
    await withPostgresClient(pool, async client => {
      await client.query('BEGIN');
      try {
        await prepare(client, target);
        const { rows } = await client.query<{ locked: boolean }>(
          'SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS locked', [target.lockKey]);
        if (!rows[0]?.locked) throw new UpgradeRefused('UPGRADE_ADVISORY_LOCK_HELD');
        await client.query(`LOCK TABLE ${tables.map(table => identifier(table)).join(', ')} IN ACCESS EXCLUSIVE MODE NOWAIT`);
        await assertIdle(client);
        const initial = await inspect(client, target, manifest);
        if (initial.version !== 7) throw new UpgradeRefused('UPGRADE_ALREADY_AT_009');
        before = initial.baseline;
        // The reviewed migrations create unqualified objects in the selected schema.
        await client.query(`SET LOCAL search_path TO ${identifier(target.schema)}, pg_catalog`);
        for (const version of [8, 9] as const) {
          const migration = manifest[version - 1]!;
          await client.query(migration.sql);
          await client.query('INSERT INTO schema_migrations(version,filename,checksum) VALUES ($1,$2,$3)',
            [version, migration.filename, migration.checksum]);
          await hooks.checkpoint?.(version === 8 ? '008-applied' : '009-applied', client);
          await (version === 8 ? grantUserProfilePrivileges : grantNotificationPrivileges)(client, target.schema, target.appRole);
          await hooks.checkpoint?.(version === 8 ? '008-granted' : '009-granted', client);
        }
        await client.query(`SET LOCAL search_path TO pg_catalog, ${identifier(target.schema)}`);
        await client.query('SET CONSTRAINTS ALL IMMEDIATE');
        const verified = await inspect(client, target, manifest);
        if (verified.version !== 9 || !isDeepStrictEqual(before, verified.baseline)) {
          throw new UpgradeRefused('UPGRADE_PRECOMMIT_BASELINE_CHANGED');
        }
        await hooks.checkpoint?.('pre-commit', client);
        await assertIdle(client);
        commitSent = true;
        if (hooks.commit) await hooks.commit(client);
        else if ((await client.query('COMMIT')).command !== 'COMMIT') throw new UpgradeRefused('UPGRADE_COMMIT_NOT_ACKNOWLEDGED');
      } catch (error) {
        if (!commitSent) {
          try { await client.query('ROLLBACK'); }
          catch { throw new UpgradeRefused('UPGRADE_PRECOMMIT_ROLLBACK_NOT_ACKNOWLEDGED'); }
        }
        throw error;
      }
    });
    return 'committed';
  } catch (error) {
    if (!commitSent) throw error;
    // The failed lease is discarded before leasing an independent, read-only client.
    const final = await readOnly(pool, target, client => inspect(client, target, manifest)).catch(() => undefined);
    if (!final || !isDeepStrictEqual(before, final.baseline)) throw new UpgradeRefused('UPGRADE_COMMIT_OUTCOME_UNRESOLVED_DO_NOT_RETRY');
    if (final.version === 7) throw new UpgradeRefused('UPGRADE_COMMIT_RECONCILED_ROLLED_BACK_NO_REPLAY');
    return 'committed-reconciled';
  }
}
