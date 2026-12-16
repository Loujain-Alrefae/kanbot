import { auditRealSnapshot, importRealRehearsal, realImportReleased, verifyRealRehearsal } from '../db/migration/real-rehearsal-import.js';
import { runSnapshotEvidence } from '../db/migration/snapshot-evidence.js';

await runSnapshotEvidence({
  evidence: 'Kanbot-B4-Rehearsal-v1',
  importVariable: 'KANBOT_REHEARSAL_IMPORT_URL',
  readerVariable: 'KANBOT_REHEARSAL_READ_URL',
  assertImportReleased() {
    if (!realImportReleased) throw new Error('REHEARSAL_IMPORT_AWAITING_SEPARATE_APPROVAL');
  },
  audit: auditRealSnapshot,
  importSnapshot: importRealRehearsal,
  verify: verifyRealRehearsal,
  async prepareReader(raw) {
    const { prepareRealRehearsalApplication } = await import('../composition.js');
    return prepareRealRehearsalApplication(raw);
  },
});
