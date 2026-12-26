import { assertRealRehearsalIdentity, readRealRehearsalConfig, realRehearsal } from '../postgres/real-rehearsal.js';
import { readLocalMigrationSettings } from '../local-migration-settings.js';
import { auditSnapshot } from './preflight.js';
import { createSnapshotTransfer, type SnapshotInput } from './snapshot-transfer.js';
import type { SnapshotProof } from './rehearsal-journal.js';

// Shared builds require a separate reviewed release. Local settings do not open the gate.
export const realImportReleased: boolean = false;

export function auditRealSnapshot(snapshot: SnapshotProof, bytes: Buffer, source = readLocalMigrationSettings().source) {
  const approvedSha = source.sha256.toLowerCase();
  if (snapshot.sha256 !== approvedSha || snapshot.bytes !== source.bytes || bytes.length !== source.bytes ||
      snapshot.sourceId === snapshot.snapshotId) throw new Error('REHEARSAL_SOURCE_INTEGRITY');
  const { data, report } = auditSnapshot(bytes, approvedSha);
  if (!data) throw new Error('REHEARSAL_PREFLIGHT_FAILED');
  return { data, report };
}

const transfer = createSnapshotTransfer({
  schema: realRehearsal.schema, database: realRehearsal.database,
  lockKey: realRehearsal.marker, toolVersion: 'b4-real-rehearsal-1',
  assertIdentity: (client) => assertRealRehearsalIdentity(client, 'import'),
  readConfig: (raw) => readRealRehearsalConfig(raw, 'import'),
});

export async function importRealRehearsal(input: SnapshotInput, raw: string | undefined) {
  if (!realImportReleased) throw new Error('REHEARSAL_IMPORT_AWAITING_SEPARATE_APPROVAL');
  return transfer.importSnapshot({ ...input, ...auditRealSnapshot(input.snapshot, input.bytes) }, raw);
}

export async function verifyRealRehearsal(input: SnapshotInput, raw: string | undefined, phase: 'independent' | 'post-commit' | 'after-app') {
  return transfer.verifySnapshot({ ...input, ...auditRealSnapshot(input.snapshot, input.bytes) }, raw, phase);
}
