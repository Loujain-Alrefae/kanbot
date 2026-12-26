import { assertLocalFinalIdentity, localFinal, readLocalFinalConfig } from '../postgres/local-final.js';
import { readLocalMigrationSettings } from '../local-migration-settings.js';
import { auditSnapshot } from './preflight.js';
import type { SnapshotProof } from './rehearsal-journal.js';
import { createSnapshotTransfer, type SnapshotInput } from './snapshot-transfer.js';

// Shared builds close both gates. A release must approve exact file identities in code.
const release: Readonly<{ preparationApproved: boolean; approvedImportSnapshot?: SnapshotProof }> =
  Object.freeze({ preparationApproved: false });

export function assertLocalFinalPreparation() {
  if (!release.preparationApproved) throw new Error('LOCAL_FINAL_PREPARATION_AWAITING_APPROVAL');
}

export function assertLocalFinalRelease(snapshot?: SnapshotProof) {
  assertLocalFinalPreparation();
  const { approvedImportSnapshot } = release;
  if (!approvedImportSnapshot) throw new Error('LOCAL_FINAL_IMPORT_AWAITING_APPROVAL');
  if (snapshot && (
    snapshot.sha256 !== approvedImportSnapshot.sha256 || snapshot.bytes !== approvedImportSnapshot.bytes ||
    snapshot.sourceId !== approvedImportSnapshot.sourceId || snapshot.snapshotId !== approvedImportSnapshot.snapshotId
  )) throw new Error('LOCAL_FINAL_IMPORT_SNAPSHOT_NOT_APPROVED');
}

export function auditLocalFinal(snapshot: SnapshotProof, bytes: Buffer, source = readLocalMigrationSettings().source) {
  const approvedSha = source.sha256.toLowerCase();
  if (snapshot.sha256 !== approvedSha || snapshot.bytes !== source.bytes || bytes.length !== source.bytes ||
      snapshot.sourceId === snapshot.snapshotId) throw new Error('LOCAL_FINAL_SOURCE_INTEGRITY');
  const { data, report } = auditSnapshot(bytes, approvedSha);
  if (!data) throw new Error('LOCAL_FINAL_PREFLIGHT_FAILED');
  return { data, report };
}

const transfer = createSnapshotTransfer({
  schema: localFinal.schema, database: localFinal.database,
  lockKey: localFinal.marker, toolVersion: 'b4-local-final-1',
  checkTargetBeforeAttempt: true,
  assertIdentity: (client) => assertLocalFinalIdentity(client, 'import'),
  readConfig: (raw) => readLocalFinalConfig(raw, 'import'),
});

export async function importLocalFinal(input: SnapshotInput, raw: string | undefined) {
  assertLocalFinalRelease(input.snapshot);
  return transfer.importSnapshot({ ...input, ...auditLocalFinal(input.snapshot, input.bytes) }, raw);
}

export async function verifyLocalFinal(input: SnapshotInput, raw: string | undefined, phase: 'independent' | 'after-app') {
  return transfer.verifySnapshot({ ...input, ...auditLocalFinal(input.snapshot, input.bytes) }, raw, phase);
}
