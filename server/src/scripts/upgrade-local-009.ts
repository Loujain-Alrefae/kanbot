import { readLocalMigrationSettings } from '../db/local-migration-settings.js';
import { localFinal } from '../db/postgres/local-final.js';
import { createPostgresPool, withPostgresClient } from '../db/postgres/pool.js';
import { assertDedicatedMigrationIdentity, readDedicatedMigrationConfig } from '../db/postgres/real-rehearsal.js';
import { verifyEmailOtpReadiness, verifyLocalCutoverApplicationReadiness } from '../db/postgres/readiness.js';
import { inspectUpgrade009, upgrade009, UpgradeRefused, verifyUpgradeBackup } from '../db/postgres/upgrade009.js';

const rehearsal = Object.freeze({ ...localFinal,
  database: 'kanbot_restore_m71_20261224023123',
  marker: 'kanbot:m71:upgrade-rehearsal:v1',
});
const backup = 'C:/Users/NTC/Desktop/kanbot-backups/kanbot_local-before-008-009-20261224-022915.dump';
const backupSha256 = '0B358DD3C0F1B1D4916D00ADDA112CE45CF855092EC785BCCC1799E54176DDF7';
const approval = 'APPLY-008-009-TO-kanbot_local';

async function main(args: string[]) {
  const [command, selected, confirmation, token] = args;
  const readOnly = (command === 'preflight' || command === 'verify') &&
    (selected === 'original' || selected === 'rehearsal') && args.length === 2;
  const writeRehearsal = command === 'upgrade-rehearsal' && args.length === 2 && selected === '--writers-stopped';
  const writeOriginal = command === 'upgrade-original' && args.length === 4 && selected === '--writers-stopped' &&
    confirmation === '--confirm' && token === approval;
  if (!readOnly && !writeRehearsal && !writeOriginal) throw new UpgradeRefused('UPGRADE_ARGUMENTS_OR_APPROVAL_REFUSED');

  const target = writeOriginal || selected === 'original' ? localFinal : rehearsal;
  const migration = readDedicatedMigrationConfig(target, process.env.KANBOT_UPGRADE_MIGRATOR_URL, 'import');
  const app = readDedicatedMigrationConfig(target, process.env.KANBOT_UPGRADE_APP_URL, 'app');
  await verifyUpgradeBackup(backup, backupSha256);
  let identity = target === localFinal ? readLocalMigrationSettings().localFinal : undefined;

  const guard = {
    schema: target.schema, appRole: target.roles.app, lockKey: target.marker,
    async assertIdentity(client: Parameters<typeof assertDedicatedMigrationIdentity>[1]) {
      await assertDedicatedMigrationIdentity(target, client, 'import');
      const { rows } = await client.query<{ databaseOid: string; schemaOid: string }>(`
        SELECT d.oid::text AS "databaseOid", n.oid::text AS "schemaOid"
        FROM pg_database d CROSS JOIN pg_namespace n CROSS JOIN pg_roles r
        WHERE d.datname=current_database() AND n.nspname=$1 AND r.rolname=$2
          AND r.rolcanlogin AND NOT (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls)
          AND NOT EXISTS (SELECT FROM pg_auth_members WHERE member=r.oid)
          AND NOT has_database_privilege(r.oid,d.oid,'CREATE,TEMP')`, [target.schema, target.roles.reader]);
      const found = rows[0];
      if (!found || (identity && (found.databaseOid !== identity.databaseOid || found.schemaOid !== identity.schemaOid))) {
        throw new UpgradeRefused('UPGRADE_DATABASE_OR_SCHEMA_OID_MISMATCH');
      }
      identity ??= found;
    },
  };
  async function appReadiness(version: 7 | 9) {
    const pool = createPostgresPool(app);
    try {
      if (target === localFinal) await verifyLocalCutoverApplicationReadiness(pool, version);
      else {
        await withPostgresClient(pool, client => assertDedicatedMigrationIdentity(target, client, 'app'));
        await verifyEmailOtpReadiness(pool, target.schema, target.database, version === 9, version === 9);
        await withPostgresClient(pool, client => assertDedicatedMigrationIdentity(target, client, 'app'));
      }
    } finally { await pool.end(); }
  }

  const pool = createPostgresPool(migration);
  let outcome: string | undefined;
  let version: number;
  try {
    version = await inspectUpgrade009(pool, guard);
  } finally { await pool.end(); }
  if (command === 'verify' && version !== 9) throw new UpgradeRefused('UPGRADE_POST_VERIFICATION_REQUIRES_009');
  if (!readOnly && version !== 7) throw new UpgradeRefused('UPGRADE_ALREADY_AT_009');
  await appReadiness(version === 9 ? 9 : 7);

  if (!readOnly) {
    const writer = createPostgresPool(migration);
    try { outcome = await upgrade009(writer, guard); }
    finally { await writer.end(); }
    try { await appReadiness(9); }
    catch { throw new UpgradeRefused('UPGRADE_COMMITTED_APP_READINESS_FAILED_DO_NOT_REPLAY'); }
    version = 9;
  }
  console.log(JSON.stringify({ database: target.database, schema: target.schema, version,
    backupSha256, applicationReadiness: 'verified', ...(outcome && { outcome }) }));
}

try { await main(process.argv.slice(2)); }
catch (error) {
  console.error(error instanceof UpgradeRefused ? error.message : 'UPGRADE009_REFUSED_OR_FAILED');
  process.exitCode = 1;
}
