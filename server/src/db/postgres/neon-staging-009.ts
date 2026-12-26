import type { Pool, PoolClient } from 'pg';
import { grantEmailVerificationPrivileges, verificationOtpColumns } from './email-verification-grants.js';
import { grantInvitationDeliveryPrivileges, deliveryUpdateColumns } from './invitation-delivery-grants.js';
import { applyMigrations } from './migrate.js';
import { assertNeonStagingIdentity, neon009Roles, readNeonStagingTarget, type NeonStagingTarget } from './neon-staging.js';
import { grantNotificationPrivileges, notificationUpdateColumns, preferenceUpdateColumns,
  deliveryUpdateColumns as notificationDeliveryUpdates } from './notification-grants.js';
import { createPostgresPool, inPostgresTransaction, withPostgresClient } from './pool.js';
import { grantProjectMembersPrivileges } from './project-members-grants.js';
import { grantRegistrationPrivileges, registrationContextColumns } from './registration-grants.js';
import { migrationCatalogDigest, readMigrationCatalog, readUpgradeManifest } from './upgrade009.js';
import { grantUserProfilePrivileges, userProfileUpdateColumns } from './user-profile-grants.js';

export interface M009SchemaProfile {
  roles: { migrator: string; app: string; reader: string };
  marker: string;
}

const stagingProfile = { roles: neon009Roles, marker: 'kanbot:m009:synthetic-schema:v1:' };
const marker = stagingProfile.marker;
const baseWrites = ['projects', 'sprints', 'todos'];
const updates = {
  users: userProfileUpdateColumns,
  project_members: ['role'],
  project_invitations: ['claimed_by_user_id', 'status', 'resolved_at'],
  email_verifications: verificationOtpColumns,
  registration_challenges: registrationContextColumns,
  project_invitation_deliveries: deliveryUpdateColumns,
  notifications: notificationUpdateColumns,
  notification_preferences: preferenceUpdateColumns,
  notification_deliveries: notificationDeliveryUpdates,
};
const tables = ['schema_migrations', ...baseWrites, ...Object.keys(updates)];
const sequences = baseWrites.map((table) => table + '_insertion_ordinal_seq');
const memberInsert = ['project_id', 'user_id', 'role', 'joined_at'];

const filenames = [
  '001_initial.sql', '002_project_members.sql', '003_email_verification.sql', '004_secure_registration.sql',
  '005_project_invitation_delivery.sql', '006_email_otp.sql', '007_registration_context.sql',
  '008_user_profile.sql', '009_task_assignment.sql',
];

export function assertNeon009Manifest(manifest: readonly { filename: string; version: number }[]) {
  if (manifest.length !== filenames.length || manifest.some((entry, index) =>
    entry.filename !== filenames[index] || entry.version !== index + 1)) {
    throw new Error('NEON_STAGING_M009_MANIFEST');
  }
}

async function readManifest() {
  const manifest = await readUpgradeManifest();
  assertNeon009Manifest(manifest);
  return manifest;
}

function schemaName(target: NeonStagingTarget) {
  if (target.profile !== 9 || !/^kanbot_m009_[a-f0-9]{32}$/.test(target.schema)) {
    throw new Error('NEON_STAGING_M009_TARGET');
  }
  return '"' + target.schema + '"';
}

export async function readM009SchemaIdentity(client: PoolClient, schema: string) {
  return (await client.query<{ owner: string; marker: string | null }>(`
    SELECT pg_get_userbyid(nspowner) AS owner, obj_description(oid, 'pg_namespace') AS marker
    FROM pg_namespace WHERE nspname=$1`, [schema])).rows[0];
}

/** Catalog baseline sealed in the schema comment on fresh provisioning by the trusted migrator. */
async function fingerprint(client: PoolClient, schema: string, owner: string) {
  await client.query('SET LOCAL search_path TO pg_catalog');
  const catalog = await readMigrationCatalog(client, schema);
  const { rows } = await client.query<{ clean: boolean }>(`
    WITH ns AS (SELECT oid FROM pg_namespace WHERE nspname=$1),
      rel AS (SELECT * FROM pg_class WHERE relnamespace=(SELECT oid FROM ns))
    SELECT
      (SELECT array_agg(relname::text ORDER BY relname::text COLLATE "C") FROM rel WHERE relkind='r')
        = ARRAY(SELECT item FROM unnest($3::text[]) item ORDER BY item COLLATE "C")
      AND (SELECT array_agg(relname::text ORDER BY relname::text COLLATE "C") FROM rel WHERE relkind='S')
        = ARRAY(SELECT item FROM unnest($4::text[]) item ORDER BY item COLLATE "C")
      AND NOT EXISTS (SELECT FROM rel WHERE pg_get_userbyid(relowner)<>$2
        OR relkind NOT IN ('r','i','S'))
      AND NOT EXISTS (SELECT FROM pg_type t WHERE t.typnamespace=(SELECT oid FROM ns) AND
        (pg_get_userbyid(t.typowner)<>$2 OR NOT EXISTS
          (SELECT FROM rel r JOIN pg_type rt ON rt.oid=r.reltype WHERE t.oid IN (rt.oid, rt.typarray))))
      AND NOT EXISTS (SELECT FROM pg_depend d WHERE d.refclassid='pg_namespace'::regclass
        AND d.refobjid=(SELECT oid FROM ns) AND d.classid NOT IN ('pg_class'::regclass,'pg_type'::regclass,'pg_constraint'::regclass))
      AND NOT EXISTS (SELECT FROM pg_proc WHERE pronamespace=(SELECT oid FROM ns))
      AND NOT EXISTS (SELECT FROM pg_policy WHERE polrelid IN (SELECT oid FROM rel))
      AND NOT EXISTS (SELECT FROM pg_rewrite WHERE ev_class IN (SELECT oid FROM rel))
      AND NOT EXISTS (SELECT FROM pg_inherits WHERE inhrelid IN (SELECT oid FROM rel)
        OR inhparent IN (SELECT oid FROM rel)) AS clean`, [schema, owner, tables, sequences]);
  if (!rows[0]?.clean) throw new Error('NEON_STAGING_M009_OBJECTS');
  return migrationCatalogDigest(catalog);
}

export async function grantM009Privileges(client: PoolClient, name: string, profile: M009SchemaProfile) {
  const schema = sqlIdentifier(name);
  const { app, reader } = profile.roles;
  const relations = (names: readonly string[]) => names.map((name) => schema + '.' + name).join(', ');
  await client.query(`
    GRANT USAGE ON SCHEMA ${schema} TO ${sqlIdentifier(app)}, ${sqlIdentifier(reader)};
    GRANT SELECT ON ${relations(tables)} TO ${sqlIdentifier(reader)};
    GRANT SELECT ON ${relations(sequences)} TO ${sqlIdentifier(reader)};
    GRANT SELECT ON ${relations(['schema_migrations', 'users', ...baseWrites])} TO ${sqlIdentifier(app)};
    GRANT INSERT ON ${schema}.users TO ${sqlIdentifier(app)};
    GRANT INSERT, UPDATE, DELETE ON ${relations(baseWrites)} TO ${sqlIdentifier(app)};
  `);
  await grantProjectMembersPrivileges(client, name, app);
  await grantEmailVerificationPrivileges(client, name, app, true);
  await grantRegistrationPrivileges(client, name, app, 'context');
  await grantInvitationDeliveryPrivileges(client, name, app);
  await grantUserProfilePrivileges(client, name, app);
  await grantNotificationPrivileges(client, name, app);
}

export async function assertNeon009Privileges(client: PoolClient, target: NeonStagingTarget, role: 'app' | 'reader') {
  schemaName(target);
  return assertM009Privileges(client, target.schema, role, stagingProfile);
}

export async function assertM009Privileges(client: PoolClient, schema: string, role: 'app' | 'reader', profile: M009SchemaProfile) {
  const { rows } = await client.query<{ approved: boolean }>(`
    WITH actor AS (SELECT * FROM pg_roles WHERE rolname=$2),
    relations AS (
      SELECT c.*, n.nspname, n.nspname=$1 AND c.relname=ANY($4::name[]) AS application_table
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname !~ '^pg_' AND n.nspname<>'information_schema'
    )
    SELECT r.rolcanlogin AND NOT (r.rolinherit OR r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls)
      AND NOT EXISTS (
        SELECT FROM pg_auth_members m
        WHERE m.member=r.oid
          OR (
            m.roleid=r.oid
            AND NOT (
              m.member=(SELECT datdba FROM pg_database WHERE datname=current_database())
              AND m.admin_option
              AND NOT m.inherit_option
              AND NOT m.set_option
            )
          )
      )
      AND NOT has_database_privilege(r.oid,current_database(),'CREATE,TEMP,CONNECT WITH GRANT OPTION')
      AND has_database_privilege(r.oid,current_database(),'CONNECT')
      AND has_schema_privilege(r.oid,$1,'USAGE')
      AND NOT EXISTS (SELECT FROM pg_namespace n WHERE n.nspname !~ '^pg_' AND n.nspname<>'information_schema'
        AND (n.nspowner=r.oid OR has_schema_privilege(r.oid,n.oid,'CREATE,USAGE WITH GRANT OPTION')
          OR (n.nspname<>$1 AND has_schema_privilege(r.oid,n.oid,'USAGE'))))
      AND NOT EXISTS (SELECT FROM relations c WHERE c.relowner=r.oid OR
        (c.relkind='S' AND (
          has_sequence_privilege(r.oid,c.oid,'USAGE,UPDATE,SELECT WITH GRANT OPTION')
          OR has_sequence_privilege(r.oid,c.oid,'SELECT') <> (NOT $3 AND c.nspname=$1 AND c.relname=ANY($5::name[]))))
        OR (c.relkind IN ('r','p','v','m','f') AND (
          has_table_privilege(r.oid,c.oid,'SELECT') <> c.application_table
          OR has_table_privilege(r.oid,c.oid,'INSERT') <> ($3 AND c.application_table AND c.relname NOT IN ('schema_migrations','project_members'))
          OR has_table_privilege(r.oid,c.oid,'UPDATE') <> ($3 AND c.application_table AND c.relname=ANY($6::name[]))
          OR has_table_privilege(r.oid,c.oid,'DELETE') <> ($3 AND c.application_table AND (c.relname=ANY($6::name[]) OR c.relname='project_members'))
          OR has_table_privilege(r.oid,c.oid,'TRUNCATE,REFERENCES,TRIGGER,MAINTAIN,SELECT WITH GRANT OPTION,INSERT WITH GRANT OPTION,UPDATE WITH GRANT OPTION,DELETE WITH GRANT OPTION')
          OR has_any_column_privilege(r.oid,c.oid,'REFERENCES,SELECT WITH GRANT OPTION,INSERT WITH GRANT OPTION,UPDATE WITH GRANT OPTION')
          OR EXISTS (SELECT FROM pg_attribute a WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped AND (
            has_column_privilege(r.oid,c.oid,a.attnum,'SELECT') <> c.application_table
            OR has_column_privilege(r.oid,c.oid,a.attnum,'INSERT') <> ($3 AND c.application_table AND c.relname<>'schema_migrations'
              AND (c.relname<>'project_members' OR a.attname=ANY($8::name[])))
            OR has_column_privilege(r.oid,c.oid,a.attnum,'UPDATE') <> ($3 AND c.application_table
              AND (c.relname=ANY($6::name[]) OR COALESCE(($7::jsonb -> c.relname::text) ? a.attname::text,false)))
          ))
        )))
      AND NOT EXISTS (SELECT FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
        WHERE n.nspname !~ '^pg_' AND n.nspname<>'information_schema'
          AND (p.proowner=r.oid OR (p.prosecdef AND has_function_privilege(r.oid,p.oid,'EXECUTE'))))
      AND NOT EXISTS (SELECT FROM pg_foreign_server f WHERE has_server_privilege(r.oid,f.oid,'USAGE'))
      AS approved FROM actor r`,
    [schema, profile.roles[role], role === 'app', tables, sequences, baseWrites, JSON.stringify(updates), memberInsert]);
  if (!rows[0]?.approved) throw new Error('NEON_STAGING_M009_GRANTS');
}

async function assertSchemaAcl(client: PoolClient, schema: string, profile: M009SchemaProfile) {
  const { rows } = await client.query<{ clean: boolean }>(`
    WITH ns AS (SELECT * FROM pg_namespace WHERE nspname=$1),
    rel AS (SELECT * FROM pg_class WHERE relnamespace=(SELECT oid FROM ns)),
    grants AS (
      SELECT nspowner AS owner, g.* FROM ns CROSS JOIN LATERAL aclexplode(nspacl) g
      UNION ALL SELECT relowner, g.* FROM rel CROSS JOIN LATERAL aclexplode(relacl) g
      UNION ALL SELECT relowner, g.* FROM rel JOIN pg_attribute a ON a.attrelid=rel.oid
        CROSS JOIN LATERAL aclexplode(a.attacl) g
    )
    SELECT NOT EXISTS (SELECT FROM grants WHERE grantor<>owner OR (grantee<>owner
      AND (is_grantable OR grantee NOT IN (SELECT oid FROM pg_roles WHERE rolname=ANY($2::name[])))))
      AS clean`, [schema, [profile.roles.app, profile.roles.reader]]);
  if (!rows[0]?.clean) throw new Error('NEON_STAGING_M009_GRANTS');
}

function sqlIdentifier(value: string) {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(value)) throw new Error('M009_INVALID_IDENTIFIER');
  return '"' + value + '"';
}

export async function assertNeon009Schema(client: PoolClient, target: NeonStagingTarget) {
  schemaName(target);
  return assertM009Schema(client, target.schema, stagingProfile, await readManifest());
}

export async function sealM009Schema(client: PoolClient, schema: string, profile: M009SchemaProfile) {
  const digest = await fingerprint(client, schema, profile.roles.migrator);
  if (!/^kanbot:[a-z0-9:-]+:$/.test(profile.marker)) throw new Error('M009_INVALID_MARKER');
  await client.query(`COMMENT ON SCHEMA ${sqlIdentifier(schema)} IS '${profile.marker}${digest}'`);
}

export async function assertM009Schema(client: PoolClient, schema: string, profile: M009SchemaProfile,
  manifest: readonly { version: number; filename: string; checksum: string }[]) {
  const name = sqlIdentifier(schema);
  const identity = await readM009SchemaIdentity(client, schema);
  if (identity?.owner !== profile.roles.migrator || !identity.marker?.startsWith(profile.marker)) {
    throw new Error('NEON_STAGING_M009_SCHEMA_IDENTITY');
  }
  if (identity.marker !== profile.marker + await fingerprint(client, schema, profile.roles.migrator)) {
    throw new Error('NEON_STAGING_M009_OBJECTS');
  }
  const { rows } = await client.query<{ version: number; filename: string; checksum: string }>(
    `SELECT version, filename, checksum FROM ${name}.schema_migrations ORDER BY version`);
  if (rows.length !== manifest.length || rows.some(({ version, filename, checksum }, index) =>
    version !== manifest[index]?.version || filename !== manifest[index].filename || checksum !== manifest[index].checksum)) {
    throw new Error('NEON_STAGING_M009_HISTORY');
  }
  await assertSchemaAcl(client, schema, profile);
}

export async function provisionNeon009Schema() {
  const target = readNeonStagingTarget('migrator', process.env, 9);
  const pool = createPostgresPool(target.connection);
  try { return await provisionNeon009WithPool(pool, target); }
  finally { await pool.end(); }
}

export async function provisionNeon009WithPool(pool: Pool, target: NeonStagingTarget) {
  if (target.role !== 'migrator') throw new Error('NEON_STAGING_M009_TARGET');
  const name = schemaName(target);
  const manifest = await readManifest();
  return withPostgresClient(pool, (client) => inPostgresTransaction(client, async () => {
    await assertNeonStagingIdentity(client, target);
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [marker + target.schema]);
    const existing = await readM009SchemaIdentity(client, target.schema);
    let applied: number[] = [];
    if (existing) {
      await assertNeon009Schema(client, target);
      await client.query(`LOCK TABLE ${tables.map((table) => name + '.' + table).join(', ')} IN SHARE MODE`);
      await assertNeon009Schema(client, target);
    } else {
      await client.query(`CREATE SCHEMA ${name}`);
      applied = await applyMigrations(client, target.schema, manifest);
      await grantM009Privileges(client, target.schema, stagingProfile);
      await sealM009Schema(client, target.schema, stagingProfile);
      await assertNeon009Schema(client, target);
    }
    for (const table of tables.filter((table) => table !== 'schema_migrations')) {
      if ((await client.query(`SELECT 1 FROM ${name}.${table} LIMIT 1`)).rowCount) {
        throw new Error('NEON_STAGING_M009_SCHEMA_NOT_EMPTY');
      }
    }
    await assertNeon009Privileges(client, target, 'app');
    await assertNeon009Privileges(client, target, 'reader');
    return applied;
  }));
}
