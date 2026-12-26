import { readFile } from 'node:fs/promises';
import type { Pool, PoolClient } from 'pg';
import { verifyBoundPostgresClient } from './channel-binding.js';
import { readRuntimePostgresConfig, type PostgresConfig } from './config.js';
import { applyMigrations, migrationManifest, readMigrations } from './migrate.js';
import { assertM009Privileges, assertM009Schema, assertNeon009Manifest, grantM009Privileges,
  readM009SchemaIdentity, sealM009Schema } from './neon-staging-009.js';
import { inPostgresTransaction, withPostgresClient } from './pool.js';
import { verifyNeon009ApplicationReadiness } from './readiness.js';

export const production = Object.freeze({
  database: 'kanbot',
  owner: 'kanbot_owner',
  schema: 'kanbot_prod',
  databaseMarker: 'kanbot:production:database:v1',
  marker: 'kanbot:production:schema:v1:',
  roles: Object.freeze({ migrator: 'kanbot_prod_migrator', app: 'kanbot_prod_app', reader: 'kanbot_prod_reader' }),
});

export type ProductionRole = keyof typeof production.roles;
export interface ProductionTarget {
  role: ProductionRole;
  connection: PostgresConfig;
}

const direct = /^ep-(?![a-z0-9-]*-pooler\.)[a-z0-9-]+(?:\.[a-z0-9-]+)+\.neon\.tech$/;

export function readProductionTarget(role: ProductionRole, env = process.env): ProductionTarget {
  const host = env.NEON_PROD_HOST;
  const staging = env.NEON_PROD_EXCLUDED_STAGING_HOST;
  const raw = env[`NEON_PROD_${role.toUpperCase()}_URL`];
  if (!host || !staging || !direct.test(host) || !direct.test(staging) || host === staging ||
      env.NEON_PROD_SCHEMA !== production.schema || !raw) throw new Error('PRODUCTION_TARGET');
  const { connection } = readRuntimePostgresConfig(raw, production.schema);
  if (connection.host !== host || connection.port !== 5432 || connection.database !== production.database ||
      connection.user !== production.roles[role] || !connection.requireChannelBinding ||
      new URL(raw).searchParams.get('sslmode') !== 'verify-full') throw new Error('PRODUCTION_TARGET');
  return { role, connection: { ...connection, connectionTimeoutMillis: 30_000 } };
}

const checksums = [
  '55e8eccaa47bab95002ecf0f99cd43b0ecb31f959ef7c6a2a8d8eed6e1124942',
  '784b7da05f0cfbb7303b02d95afb2c5d42ebaaed6e746134fec045454718c2ab',
  'f6f16d677ea440b6edab4121265c8ebe1e4c249e23f97614d4de8472185f88e4',
  '918c8cff81fdbd98f352e49bc4043ed0c32676f1aa6cc9978f59884076c32fd4',
  '915b9b00fb320e45d1918efc426ba1c0ef4ae0756825d3d457074e0de7816da3',
  '974d6bca3218684379af40cfdd04e9a65963da7a3f3ee20037df896c2a92a755',
  'c9d3344d2b347d0ef6e43570b54334e2368563d3665d346da72656f9f7d75d9a',
  'fd3200fc801653222ddaaaf5f31aeaecd0ecd9fc9fb75fdc759d6f323cf3e794',
  '986cf5051560970c6ce31de5d6ec0c3a871627d4befac488d6a7a61e202db0f0',
];

export async function readProductionManifest() {
  const manifest = migrationManifest(await readMigrations());
  assertNeon009Manifest(manifest);
  if (manifest.some((item, index) => item.checksum !== checksums[index])) {
    throw new Error('PRODUCTION_MIGRATION_DRIFT');
  }
  return manifest;
}

export async function assertProductionIdentity(client: PoolClient, target: ProductionTarget) {
  if (client.host !== target.connection.host) throw new Error('PRODUCTION_TLS');
  await new Promise<void>((resolve, reject) => {
    verifyBoundPostgresClient(client, (error) => { if (error) reject(error); else resolve(); });
  });
  const { rows } = await client.query<{ approved: boolean }>(await readProductionIdentityQuery(),
    [production.database, production.roles[target.role], production.databaseMarker, production.owner,
      Object.values(production.roles), production.roles.migrator, production.schema]);
  if (!rows[0]?.approved) throw new Error('PRODUCTION_IDENTITY');
}

export async function readProductionIdentityQuery() {
  const aclCheck = await readProductionNeonAclQuery();
  return `
    SELECT current_database()=$1 AND current_user=$2 AND session_user=current_user
      AND current_setting('server_version_num')::int BETWEEN 170000 AND 179999
      AND pg_encoding_to_char(d.encoding)='UTF8' AND shobj_description(d.oid,'pg_database')=$3
      AND pg_get_userbyid(d.datdba)=$4
      AND (SELECT count(*) FROM pg_roles WHERE rolname=ANY($5::name[]))=3
      AND NOT EXISTS (SELECT FROM pg_roles r WHERE r.rolname=ANY($5::name[]) AND (
        NOT r.rolcanlogin OR r.rolinherit OR r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls
        OR NOT has_database_privilege(r.oid,d.oid,'CONNECT')
        OR has_database_privilege(r.oid,d.oid,'TEMP,CONNECT WITH GRANT OPTION,CREATE WITH GRANT OPTION')
        OR has_database_privilege(r.oid,d.oid,'CREATE')<>(r.rolname=$6)
        OR EXISTS (SELECT FROM pg_namespace n WHERE n.nspname='public'
          AND has_schema_privilege(r.oid,n.oid,'USAGE,CREATE'))
        OR EXISTS (SELECT FROM pg_auth_members m WHERE m.member=r.oid OR
          (m.roleid=r.oid AND NOT (m.member=d.datdba AND m.admin_option AND NOT m.inherit_option AND NOT m.set_option)))
      ))
      AND NOT EXISTS (SELECT FROM pg_namespace WHERE nspname NOT IN ('information_schema','public',$7)
        AND nspname !~ '^pg_')
      AND (${aclCheck})
      AND NOT EXISTS (SELECT FROM pg_event_trigger)
      AND NOT EXISTS (SELECT FROM pg_default_acl a JOIN pg_roles r ON r.oid=a.defaclrole
        WHERE r.rolname=ANY($5::name[]))
      AS approved FROM pg_database d WHERE d.datname=$1`;
}

export async function readProductionNeonAclQuery() {
  const source = await readFile(new URL('../../../scripts/production-neon-acl.sql', import.meta.url), 'utf8');
  const terminator = '\\gset neon_acl_';
  const sql = source.trimEnd();
  if (!sql.endsWith('\n' + terminator)) throw new Error('PRODUCTION_ACL_QUERY');
  return sql.slice(0, -terminator.length).trimEnd();
}

type Manifest = Awaited<ReturnType<typeof readProductionManifest>>;

async function verifyProvisioned(client: PoolClient, manifest: Manifest) {
  await assertM009Schema(client, production.schema, production, manifest);
  await assertM009Privileges(client, production.schema, 'app', production);
  await assertM009Privileges(client, production.schema, 'reader', production);
}

export async function verifyProductionApplicationReadiness(pool: Pool, target: ProductionTarget) {
  if (target.role !== 'app') throw new Error('PRODUCTION_ROLE');
  const manifest = await readProductionManifest();
  await verifyNeon009ApplicationReadiness(pool, production.schema, production.database, async (client) => {
    await assertProductionIdentity(client, target);
    await verifyProvisioned(client, manifest);
  });
}

export async function operateProduction(pool: Pool, target: ProductionTarget, mode: 'preflight' | 'provision' | 'verify',
  assertIdentity = assertProductionIdentity) {
  if (mode === 'provision' && target.role !== 'migrator') throw new Error('PRODUCTION_ROLE');
  const manifest = await readProductionManifest();
  return withPostgresClient(pool, (client) => inPostgresTransaction(client, async () => {
    if (mode !== 'provision') await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    await assertIdentity(client, target);
    if (mode === 'provision') {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [production.marker + production.schema]);
    }
    if (await readM009SchemaIdentity(client, production.schema)) {
      await verifyProvisioned(client, manifest);
      return [];
    }
    if (mode === 'preflight') return [];
    if (mode !== 'provision') throw new Error('PRODUCTION_SCHEMA_MISSING');
    await client.query('CREATE SCHEMA "kanbot_prod"');
    const applied = await applyMigrations(client, production.schema, manifest);
    await grantM009Privileges(client, production.schema, production);
    await sealM009Schema(client, production.schema, production);
    await verifyProvisioned(client, manifest);
    return applied;
  }));
}
