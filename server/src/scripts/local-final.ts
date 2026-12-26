import { assertLocalFinalPreparation, assertLocalFinalRelease, auditLocalFinal, importLocalFinal, verifyLocalFinal } from '../db/migration/local-final-import.js';
import { runSnapshotEvidence } from '../db/migration/snapshot-evidence.js';

await runSnapshotEvidence({
  evidence: 'Kanbot-B4-LocalFinal-v1',
  importVariable: 'KANBOT_LOCAL_FINAL_IMPORT_URL',
  readerVariable: 'KANBOT_LOCAL_FINAL_READ_URL',
  assertCaptureReleased: assertLocalFinalPreparation,
  assertImportReleased: assertLocalFinalRelease,
  audit: auditLocalFinal,
  importSnapshot: importLocalFinal,
  verify: verifyLocalFinal,
  async prepareReader(raw) {
    const { prepareLocalFinalReadApplication } = await import('../composition.js');
    return prepareLocalFinalReadApplication(raw);
  },
});
