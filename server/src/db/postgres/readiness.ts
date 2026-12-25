import { notificationUpdateColumns, preferenceUpdateColumns, deliveryUpdateColumns as notificationDeliveryUpdates } from "./notification-grants.js";
import { userProfileUpdateColumns } from './user-profile-grants.js';
import type { Pool, PoolClient } from 'pg';
import { deliveryUpdateColumns } from './invitation-delivery-grants.js';
import { registrationContextColumns, registrationOtpColumns, registrationUpdateColumns } from './registration-grants.js';
import { migrationManifest, readInitialMigration, readMigrations, readProjectMembersMigrations } from './migrate.js';
import { verificationOtpColumns, verificationUpdateColumns } from './email-verification-grants.js';
import { inPostgresTransaction, withPostgresClient } from './pool.js';
import { assertRealRehearsalReadOnly, realRehearsal } from './real-rehearsal.js';
import { assertLocalFinalReadOnly, localFinal } from './local-final.js';
import { assertLocalCutoverReadiness, type LocalCutoverVersion } from './local-cutover.js';

const tables = {
  schema_migrations: 'version:int4 filename checksum applied_at:timestamptz',
  users: 'id name email password_hash created_at',
  projects: 'id user_id name key description next_todo_number:int8 next_sprint_number:int8 created_at updated_at insertion_ordinal:int8!',
  sprints: 'id project_id name goal start_date? end_date? status started_at? completed_at? completed_stats:jsonb? summary:jsonb? created_at updated_at insertion_ordinal:int8!',
  todos: 'id project_id sprint_id? key title description type status priority story_points:int2? labels:_text due_date? todo_order:int8 created_at updated_at completed_at? insertion_ordinal:int8!',
};
const requiredObjects = [
  'schema_migrations_pkey', 'schema_migrations_filename_key', 'schema_migrations_version_check', 'schema_migrations_checksum_check',
  'users_pkey', 'users_email_key', 'projects_pkey', 'projects_user_id_fkey', 'projects_user_id_key_key',
  'projects_next_todo_number_check', 'projects_next_sprint_number_check', 'projects_insertion_ordinal_key', 'projects_insertion_ordinal_check',
  'sprints_pkey', 'sprints_project_id_fkey', 'sprints_project_id_id_key', 'sprints_status_check',
  'sprints_completed_stats_check', 'sprints_summary_check', 'sprints_insertion_ordinal_key', 'sprints_insertion_ordinal_check',
  'todos_pkey', 'todos_project_id_fkey', 'todos_sprint_in_project', 'todos_todo_order_check',
  'todos_insertion_ordinal_key', 'todos_insertion_ordinal_check', 'todos_labels_check', 'todos_status_check',
  'todos_type_check', 'todos_priority_check', 'todos_story_points_check',
  'projects_by_owner_updated', 'one_active_sprint_per_project', 'sprints_by_project_status',
  'completed_sprints_by_project', 'todos_by_project_sprint_order', 'todos_by_board_column',
];

const memberTables = {
  project_members: 'project_id user_id role joined_at:timestamptz owner_user_id:text~',
  project_invitations: 'id project_id email_normalized role invited_by_user_id claimed_by_user_id? token_hash:bytea status created_at:timestamptz expires_at:timestamptz resolved_at:timestamptz?',
};
const memberObjects = [
  'projects_id_owner_key', 'projects_require_owner_membership', 'project_members_owner_matches_project',
  'project_members_pkey', 'project_members_project_id_fkey', 'project_members_user_id_fkey',
  'project_members_role_check', 'project_members_joined_at_check', 'project_members_owner_key', 'project_members_by_user',
  'project_invitations_pkey', 'project_invitations_project_id_fkey', 'project_invitations_invited_by_user_id_fkey',
  'project_invitations_claimed_by_user_id_fkey', 'project_invitations_email_normalized_check',
  'project_invitations_role_check', 'project_invitations_token_hash_key', 'project_invitations_token_hash_check',
  'project_invitations_status_check', 'project_invitations_timestamps_check', 'project_invitations_resolution_check',
  'project_invitations_one_pending_email', 'project_invitations_by_project', 'project_invitations_by_recipient',
  'project_invitations_by_inviter',
];
const verificationColumns = 'user_id email token_hash? session_hash? sealed_token? issued_at:int8 expires_at:int8 verified_at:int8? window_start:int8 issue_count:int4 attempts:int4 delivery_status next_attempt_at:int8 lease_until:int8?';
const verificationObjects = [
  'users_id_email_key', 'email_verifications_pkey', 'email_verifications_token_hash_key',
  'email_verifications_token_hash_check', 'email_verifications_session_hash_check', 'email_verifications_issued_at_check',
  'email_verifications_issue_count_check', 'email_verifications_attempts_check', 'email_verifications_delivery_status_check',
  'email_verifications_account_fkey', 'email_verifications_times_check', 'email_verifications_state_check',
  'email_verifications_delivery_due', 'email_verifications_expiration',
];

const registrationColumns = 'email token_hash? authorization_hash? authorized_at:int8? sealed_token? issued_at:int8 expires_at:int8 last_requested_at:int8 issue_count:int4 attempts:int4 delivery_status next_attempt_at:int8 lease_until:int8?';
const registrationObjects = [
  'registration_challenges_pkey', 'registration_challenges_email_check', 'registration_challenges_token_hash_key',
  'registration_challenges_token_hash_check', 'registration_challenges_authorization_hash_check',
  'registration_challenges_times_check', 'registration_challenges_state_check', 'registration_challenges_issue_count_check',
  'registration_challenges_attempts_check', 'registration_challenges_delivery_status_check',
  'registration_challenges_delivery_due', 'registration_challenges_expiration', 'users_registration_email_lookup',
];

const deliveryColumns = 'invitation_id sealed_token? delivery_status next_attempt_at:int8 lease_until:int8? attempts:int4';
const deliveryObjects = ['project_invitation_deliveries_pkey', 'project_invitation_deliveries_invitation_id_fkey',
  'project_invitation_deliveries_delivery_status_check', 'project_invitation_deliveries_next_attempt_at_check',
  'project_invitation_deliveries_attempts_check', 'project_invitation_deliveries_state_check', 'project_invitation_deliveries_due'];

export async function verifyProjectTeamsReadiness(pool: Pool, schema: string, database: string) {
  return verifyReadiness(pool, schema, database, undefined, undefined, 5);
}

export async function verifyEmailOtpReadiness(pool: Pool, schema: string, database: string, userProfile = false, taskAssignment = false) {
  return verifyReadiness(pool, schema, database, undefined, undefined, taskAssignment ? 9 : userProfile ? 8 : 7);
}

export async function verifyNeon009ApplicationReadiness(pool: Pool, schema: string, database: string,
  check: (client: PoolClient) => Promise<void>) {
  return verifyReadiness(pool, schema, database, undefined, undefined, 9, check);
}

export async function verifyRegistrationReadiness(pool: Pool, schema: string, database: string) {
  return verifyReadiness(pool, schema, database, undefined, undefined, 4);
}

function notReady(code: string, message: string) {
  return Object.assign(new Error(message), { code });
}

export async function verifyPostgresReadiness(pool: Pool, schema: string, database: string) {
  return verifyReadiness(pool, schema, database);
}

/** The membership schema is checked separately until the application writes owner memberships. */
export async function verifyProjectMembersReadiness(pool: Pool, schema: string, database: string) {
  return verifyReadiness(pool, schema, database, undefined, undefined, 2);
}

export async function verifyEmailVerificationReadiness(pool: Pool, schema: string, database: string) {
  return verifyReadiness(pool, schema, database, undefined, undefined, 3);
}

export async function verifyLocalCutoverApplicationReadiness(pool: Pool, version: LocalCutoverVersion = 1) {
  return verifyReadiness(pool, localFinal.schema, localFinal.database, undefined,
    (client) => assertLocalCutoverReadiness(client, version), version);
}

export async function verifyRealRehearsalReadiness(pool: Pool) {
  return verifyReadiness(pool, realRehearsal.schema, realRehearsal.database, assertRealRehearsalReadOnly);
}

export async function verifyLocalFinalReadiness(pool: Pool) {
  return verifyReadiness(pool, localFinal.schema, localFinal.database, assertLocalFinalReadOnly);
}

async function verifyReadiness(pool: Pool, schema: string, database: string,
  checkReader?: (client: PoolClient) => Promise<void>,
  checkApplication?: (client: PoolClient) => Promise<void>, version: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 = 1,
  checkTarget?: (client: PoolClient) => Promise<void>) {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(schema)) throw notReady('POSTGRES_SCHEMA_INVALID', 'Invalid PostgreSQL schema.');
  const expected = migrationManifest(await (version >= 3 ? (await readMigrations()).slice(0, version) :
    version === 2 ? readProjectMembersMigrations() : readInitialMigration()));
  if (expected.length !== version || expected[0]?.filename !== '001_initial.sql' ||
      (version >= 2 && expected[1]?.filename !== '002_project_members.sql') || (version >= 3 && expected[2]?.filename !== '003_email_verification.sql') ||
      (version >= 4 && expected[3]?.filename !== '004_secure_registration.sql') ||
      (version >= 5 && expected[4]?.filename !== '005_project_invitation_delivery.sql') ||
      (version >= 6 && expected[5]?.filename !== '006_email_otp.sql') ||
      (version >= 7 && expected[6]?.filename !== '007_registration_context.sql') ||
      (version >= 8 && expected[7]?.filename !== '008_user_profile.sql') ||
      (version === 9 && expected[8]?.filename !== '009_task_assignment.sql')) {
    throw notReady('POSTGRES_MIGRATION_HISTORY', 'PostgreSQL application migration profile is incompatible.');
  }
  await withPostgresClient(pool, (client) => inPostgresTransaction(client, async () => {
    await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    if (checkTarget) await checkTarget(client);
    if (checkReader) await checkReader(client);
    if (checkApplication) await checkApplication(client);
    const catalog = await client.query<{ target: boolean; history: boolean }>(`
      SELECT current_database() = $2 AND EXISTS (
        SELECT FROM pg_catalog.pg_namespace WHERE nspname = $1 AND has_schema_privilege(oid, 'USAGE')
      ) AS target, EXISTS (
        SELECT FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = $1 AND c.relname = 'schema_migrations' AND c.relkind = 'r'
      ) AS history`, [schema, database]);
    if (!catalog.rows[0]?.target) throw notReady('POSTGRES_SCHEMA_INVALID', 'Database or schema does not match the selected target.');
    if (!catalog.rows[0]?.history) throw notReady('POSTGRES_MIGRATIONS_REQUIRED', 'The selected schema has no migration history.');
    const history = await client.query<{ version: number; filename: string; checksum: string }>(
      `SELECT version, filename, checksum FROM "${schema}".schema_migrations ORDER BY version`,
    ).catch(() => { throw notReady('POSTGRES_MIGRATION_HISTORY', 'PostgreSQL migration history cannot be read.'); });
    if (history.rows.length !== expected.length || history.rows.some((row, i) =>
      row.version !== expected[i]?.version || row.filename !== expected[i]?.filename || row.checksum !== expected[i]?.checksum)) {
      throw notReady('POSTGRES_MIGRATION_HISTORY', 'PostgreSQL migration history or checksum is incompatible.');
    }

    const { rows } = await client.query<{ table_name: string; column_name: string; data_type: string; required: boolean; identity: string; generated: string }>(`
      SELECT c.relname AS table_name, a.attname AS column_name, t.typname AS data_type,
             a.attnotnull AS required, a.attidentity AS identity, a.attgenerated AS generated
      FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
      WHERE n.nspname = $1 AND c.relkind = 'r' AND NOT c.relrowsecurity
        AND a.attnum > 0 AND NOT a.attisdropped AND t.typnamespace = 'pg_catalog'::regnamespace
        AND has_table_privilege(c.oid, 'SELECT')
        AND ($2::boolean OR c.relname IN ('schema_migrations','project_members','project_invitations','email_verifications','registration_challenges','project_invitation_deliveries','notifications','notification_preferences','notification_deliveries') OR (has_table_privilege(c.oid,'INSERT')
          AND ((c.relname = 'users') OR
               (has_table_privilege(c.oid,'UPDATE') AND has_table_privilege(c.oid,'DELETE')))))`,
      [schema, Boolean(checkReader)]);
    const actualColumns = new Set(rows.map(({ table_name, column_name, data_type, required, identity, generated }) =>
      `${table_name}.${column_name}:${data_type}${identity === 'd' ? '!' : generated === 's' ? '~' : required ? '' : '?'}`));
    const expectedTables = { ...tables, ...(version === 9 && {
      todos: tables.todos + " assignee_id:text?",
      notifications: "id user_id project_id todo_id? sprint_id? invitation_id? type event_key created_at:int8 read_at:int8?",
      notification_preferences: "user_id task_assigned:bool task_due_soon:bool task_overdue:bool sprint_ending_soon:bool",
      notification_deliveries: "notification_id delivery_status next_attempt_at:int8 lease_until:int8? expires_at:int8 attempts:int4",
    }), ...(version >= 8 && { users: tables.users + ' job_title:text? bio:text? session_version:int4' }), ...(version >= 2 && memberTables),
      ...(version >= 3 && { email_verifications: verificationColumns + (version >= 6 ? ' otp_failures:int4? otp_sends:int4? otp_requested_at:int8?' : '') }),
      ...(version >= 4 && { registration_challenges: registrationColumns + (version >= 6 ? ' otp_failures:int4?' : '') + (version >= 7 ? ' recovery_failed:bool?' : '') }),
      ...(version >= 5 && { project_invitation_deliveries: deliveryColumns }) };
    const expectedColumns = Object.entries(expectedTables).flatMap(([table, columns]) =>
      columns.split(' ').map((column) => `${table}.${column.includes(':') ? column : column.replace(/(\?)?$/, ':text$1')}`));
    const { rows: objects } = await client.query<{ name: string }>(`
      SELECT con.conname::text AS name
      FROM pg_catalog.pg_constraint con JOIN pg_catalog.pg_namespace ns ON ns.oid = con.connamespace
      WHERE ns.nspname = $1 AND con.convalidated
        AND (con.conname NOT IN ('projects_require_owner_membership', 'project_members_owner_matches_project')
             OR (con.contype = 'f' AND con.condeferrable AND con.condeferred AND con.confdeltype = 'a'))
        AND (NOT $2::boolean OR CASE con.conname
          WHEN 'projects_require_owner_membership' THEN
            con.conrelid = to_regclass(format('%I.projects', $1::text))
            AND pg_get_constraintdef(con.oid) = format('FOREIGN KEY (id, user_id) REFERENCES %I.project_members(project_id, owner_user_id) DEFERRABLE INITIALLY DEFERRED', $1::text)
          WHEN 'project_members_owner_matches_project' THEN
            con.conrelid = to_regclass(format('%I.project_members', $1::text))
            AND pg_get_constraintdef(con.oid) = format('FOREIGN KEY (project_id, owner_user_id) REFERENCES %I.projects(id, user_id) DEFERRABLE INITIALLY DEFERRED', $1::text)
          WHEN 'registration_challenges_recovery_budget_check' THEN
            con.contype = 'c' AND con.conrelid = to_regclass(format('%I.registration_challenges', $1::text))
            AND pg_get_constraintdef(con.oid) = 'CHECK (((recovery_failed IS NULL) OR ((otp_failures IS NOT NULL) AND (((otp_failures - (recovery_failed)::integer) >= 0) AND ((otp_failures - (recovery_failed)::integer) <= 4)))))'
          ELSE CASE
            WHEN right(con.conname, 5) = '_pkey' THEN
              con.contype = 'p' AND con.conrelid = to_regclass(format('%I.%I', $1::text, left(con.conname, -5)))
              AND pg_get_constraintdef(con.oid) = CASE con.conname
                WHEN 'schema_migrations_pkey' THEN 'PRIMARY KEY (version)'
                WHEN 'project_members_pkey' THEN 'PRIMARY KEY (project_id, user_id)'
                WHEN 'email_verifications_pkey' THEN 'PRIMARY KEY (user_id)'
                WHEN 'registration_challenges_pkey' THEN 'PRIMARY KEY (email)'
                WHEN 'project_invitation_deliveries_pkey' THEN 'PRIMARY KEY (invitation_id)'
                WHEN 'notification_preferences_pkey' THEN 'PRIMARY KEY (user_id)'
                WHEN 'notification_deliveries_pkey' THEN 'PRIMARY KEY (notification_id)'
                ELSE 'PRIMARY KEY (id)'
              END
            WHEN right(con.conname, 5) = '_fkey' THEN con.contype = 'f'
            ELSE true
          END
        END)
      UNION
      SELECT idx.relname::text FROM pg_catalog.pg_class idx JOIN pg_catalog.pg_namespace ns ON ns.oid = idx.relnamespace
      JOIN pg_catalog.pg_index i ON i.indexrelid = idx.oid
      WHERE ns.nspname = $1 AND i.indisvalid AND i.indisready
        AND (NOT $2::boolean OR (right(idx.relname, 5) NOT IN ('_pkey', '_fkey')
          AND idx.relname NOT IN ('projects_require_owner_membership', 'project_members_owner_matches_project', 'registration_challenges_recovery_budget_check')))
        AND (idx.relname <> 'one_active_sprint_per_project' OR
          (i.indisunique AND i.indpred IS NOT NULL AND i.indrelid = to_regclass(format('%I.sprints', $1::text))
           AND pg_get_indexdef(i.indexrelid, 1, false) = 'project_id'
           AND pg_get_expr(i.indpred, i.indrelid) = '(status = ''active''::text)'))
        AND (idx.relname <> 'project_invitations_one_pending_email' OR
          (i.indisunique AND i.indnkeyatts = 2 AND i.indrelid = to_regclass(format('%I.project_invitations', $1::text))
           AND pg_get_indexdef(i.indexrelid, 1, false) = 'project_id'
           AND pg_get_indexdef(i.indexrelid, 2, false) = 'email_normalized'
           AND pg_get_expr(i.indpred, i.indrelid) = '(status = ''pending''::text)'))`, [schema, Boolean(checkApplication)]);
    const objectNames = new Set(objects.map(({ name }) => name));
    const otpObjects = ['registration_challenges_otp_failures_check', 'email_verifications_otp_failures_check', 'email_verifications_otp_state_check'];
    const expectedObjects = [...requiredObjects,
      ...(version === 9 ? ["todos_assignee_membership", "todos_by_assignee", "todos_assignment_deadlines", "sprints_active_end_dates", "notifications_feed", "notifications_unread", "notification_delivery_due", "notification_delivery_leases", "notifications_user_id_type_event_key_key", "notification_deliveries_notification_id_fkey"] : []), ...(version >= 7 ? ['registration_challenges_recovery_budget_check'] : []),
      ...(version >= 8 ? ['users_job_title_check', 'users_bio_check', 'users_session_version_check'] : []), ...(version >= 6 ? otpObjects : []), ...(version >= 2 ? memberObjects : []),
      ...(version >= 3 ? verificationObjects : []), ...(version >= 4 ? registrationObjects : []), ...(version >= 5 ? deliveryObjects : [])];
    if (expectedColumns.some((column) => !actualColumns.has(column)) || expectedObjects.some((name) => !objectNames.has(name))) {
      throw notReady('POSTGRES_SCHEMA_INCOMPLETE', 'PostgreSQL schema is incomplete or inaccessible.');
    }
    if (version >= 2) await verifyProjectMembersPrivileges(client, schema);
    if (version >= 3) await verifyColumnUpdatePrivileges(client, schema, 'email_verifications', version >= 6 ? verificationOtpColumns : verificationUpdateColumns);
    if (version >= 4) await verifyColumnUpdatePrivileges(client, schema, 'registration_challenges', version >= 7 ? registrationContextColumns : version >= 6 ? registrationOtpColumns : registrationUpdateColumns);
    if (version >= 5) await verifyColumnUpdatePrivileges(client, schema, 'project_invitation_deliveries', deliveryUpdateColumns);
    if (version === 9) {
      await verifyColumnUpdatePrivileges(client, schema, 'notifications', notificationUpdateColumns);
      await verifyColumnUpdatePrivileges(client, schema, 'notification_preferences', preferenceUpdateColumns);
      await verifyColumnUpdatePrivileges(client, schema, 'notification_deliveries', notificationDeliveryUpdates);
      const { rows } = await client.query<{ valid: boolean }>(`
        SELECT EXISTS (SELECT FROM pg_constraint
          WHERE conrelid = to_regclass(format('%I.todos', $1::text)) AND conname='todos_assignee_membership'
            AND convalidated AND contype='f' AND confdeltype='n'
            AND confrelid = to_regclass(format('%I.project_members', $1::text))
            AND conkey = ARRAY[
              (SELECT attnum FROM pg_attribute WHERE attrelid=conrelid AND attname='project_id'),
              (SELECT attnum FROM pg_attribute WHERE attrelid=conrelid AND attname='assignee_id')]
            AND confkey = ARRAY[
              (SELECT attnum FROM pg_attribute WHERE attrelid=confrelid AND attname='project_id'),
              (SELECT attnum FROM pg_attribute WHERE attrelid=confrelid AND attname='user_id')]
            AND confdelsetcols = ARRAY[(SELECT attnum FROM pg_attribute WHERE attrelid=conrelid AND attname='assignee_id')]) AS valid`, [schema]);
      if (!rows[0]?.valid) throw notReady('POSTGRES_SCHEMA_INCOMPLETE', 'Task assignment membership constraint is invalid.');
    }
    if (version >= 8) {
      const { rows } = await client.query<{ initial_version: string }>(`
        SELECT pg_get_expr(d.adbin, d.adrelid) AS initial_version
        FROM pg_attrdef d JOIN pg_attribute a ON a.attrelid=d.adrelid AND a.attnum=d.adnum
        WHERE a.attrelid=to_regclass(format('%I.users', $1::text)) AND a.attname='session_version'`, [schema]);
      if (rows[0]?.initial_version !== '0') throw notReady('POSTGRES_SCHEMA_INCOMPLETE', 'Invalid initial session version.');
      await verifyColumnUpdatePrivileges(client, schema, 'users', userProfileUpdateColumns);
    }
  }));
}

async function verifyColumnUpdatePrivileges(client: PoolClient, schema: string, table: string, updateColumns: readonly string[]) {
  const { rows } = await client.query<{ allowed: boolean }>(`
    SELECT has_table_privilege(c.oid, 'SELECT') AND has_table_privilege(c.oid, 'INSERT')
      AND pg_get_userbyid(c.relowner) <> current_user AND NOT has_schema_privilege($1, 'CREATE')
      AND NOT has_table_privilege(c.oid, 'DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN, SELECT WITH GRANT OPTION, INSERT WITH GRANT OPTION, UPDATE WITH GRANT OPTION')
      AND NOT has_any_column_privilege(c.oid, 'REFERENCES, SELECT WITH GRANT OPTION, INSERT WITH GRANT OPTION, UPDATE WITH GRANT OPTION')
      AND NOT EXISTS (
        SELECT FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
          AND has_column_privilege(c.oid, a.attnum, 'UPDATE') <> (a.attname::text = ANY($2::text[]))
      ) AS allowed
    FROM pg_class c WHERE c.oid = to_regclass(format('%I.%I', $1::text, $3::text))
  `, [schema, updateColumns, table]);
  if (!rows[0]?.allowed) throw notReady('POSTGRES_SCHEMA_PRIVILEGES', 'Unexpected application column privileges.');
}

async function verifyProjectMembersPrivileges(client: PoolClient, schema: string) {
  const { rows } = await client.query<{ allowed: boolean }>(`
    SELECT NOT has_schema_privilege($1, 'CREATE')
      AND has_table_privilege(members, 'DELETE')
      AND NOT has_table_privilege(members, 'INSERT')
      AND NOT has_column_privilege(members, 'owner_user_id', 'INSERT')
      AND has_column_privilege(members, 'project_id', 'INSERT')
      AND has_column_privilege(members, 'user_id', 'INSERT')
      AND has_column_privilege(members, 'joined_at', 'INSERT')
      AND has_column_privilege(members, 'role', 'INSERT')
      AND has_column_privilege(members, 'role', 'UPDATE')
      AND NOT has_column_privilege(members, 'project_id', 'UPDATE')
      AND NOT has_column_privilege(members, 'user_id', 'UPDATE')
      AND NOT has_column_privilege(members, 'joined_at', 'UPDATE')
      AND NOT has_column_privilege(members, 'owner_user_id', 'UPDATE')
      AND has_table_privilege(invitations, 'INSERT')
      AND has_column_privilege(invitations, 'status', 'UPDATE')
      AND has_column_privilege(invitations, 'claimed_by_user_id', 'UPDATE')
      AND has_column_privilege(invitations, 'resolved_at', 'UPDATE')
      AND NOT has_table_privilege(invitations, 'DELETE')
      AND NOT EXISTS (
        SELECT FROM pg_attribute
        WHERE attrelid = invitations AND attnum > 0 AND NOT attisdropped
          AND attname NOT IN ('status', 'claimed_by_user_id', 'resolved_at')
          AND has_column_privilege(invitations, attnum, 'UPDATE')
      )
      AND NOT EXISTS (
        SELECT FROM pg_class WHERE oid IN (members, invitations)
          AND (pg_get_userbyid(relowner) = current_user
            OR has_table_privilege(oid, 'TRUNCATE, REFERENCES, TRIGGER, MAINTAIN, SELECT WITH GRANT OPTION, INSERT WITH GRANT OPTION, UPDATE WITH GRANT OPTION, DELETE WITH GRANT OPTION')
            OR has_any_column_privilege(oid, 'REFERENCES, SELECT WITH GRANT OPTION, INSERT WITH GRANT OPTION, UPDATE WITH GRANT OPTION'))
      ) AS allowed
    FROM (SELECT to_regclass(format('%I.project_members', $1::text)) AS members,
                 to_regclass(format('%I.project_invitations', $1::text)) AS invitations) AS relation
  `, [schema]);
  if (!rows[0]?.allowed) throw notReady('POSTGRES_SCHEMA_PRIVILEGES', 'Unexpected membership schema privileges.');
}
