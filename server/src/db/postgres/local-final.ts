import type { PoolClient } from 'pg';
import { assertDedicatedMigrationIdentity, assertRehearsalReaderGrants, readDedicatedMigrationConfig } from './real-rehearsal.js';

export const localFinal = Object.freeze({
  database: 'kanbot_local',
  schema: 'kanbot',
  marker: 'kanbot:b4:local-final:v1',
  host: '127.0.0.1',
  port: 5432,
  databaseOwner: 'postgres',
  roles: Object.freeze({ import: 'kanbot_local_migrator', reader: 'kanbot_local_reader', app: 'kanbot_local_app' }),
});

export function readLocalFinalConfig(raw: string | undefined, role: 'import' | 'reader') {
  return readDedicatedMigrationConfig(localFinal, raw, role);
}

export function assertLocalFinalIdentity(client: PoolClient, role: 'import' | 'reader') {
  return assertDedicatedMigrationIdentity(localFinal, client, role);
}

export async function assertLocalFinalReadOnly(client: PoolClient) {
  await assertLocalFinalIdentity(client, 'reader');
  await assertRehearsalReaderGrants(client, localFinal.schema, localFinal.roles.import);
}
