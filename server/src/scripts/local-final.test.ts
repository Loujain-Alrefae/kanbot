import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertLocalFinalPreparation, assertLocalFinalRelease, auditLocalFinal, importLocalFinal } from '../db/migration/local-final-import.js';
import { journalFor, type SnapshotProof } from '../db/migration/rehearsal-journal.js';
import { assertEmptyMigrationDestination } from '../db/migration/snapshot-transfer.js';
import { readLocalFinalConfig } from '../db/postgres/local-final.js';
import { testFile } from './storage-fixtures.js';

const proof: SnapshotProof = {
  sha256: 'b'.repeat(64), bytes: 24,
  sourceId: '00000001:0000000000000001', snapshotId: '00000001:0000000000000002',
};
const approvedFixture = { sha256: proof.sha256, bytes: proof.bytes };
const allowed = 'postgresql://kanbot_local_migrator:fixture@127.0.0.1:5432/kanbot_local';

test('final migration accepts only the pinned local roles and destination', () => {
  assert.equal(readLocalFinalConfig(allowed, 'import').database, 'kanbot_local');
  assert.equal(readLocalFinalConfig(allowed.replace('_migrator', '_reader'), 'reader').user, 'kanbot_local_reader');
  for (const database of ['kanbot_b31_test', 'kanbot_b4_rehearsal', 'postgres']) {
    assert.throws(() => readLocalFinalConfig(allowed.replace(/\/kanbot_local$/, '/' + database), 'import'));
  }
  for (const wrong of [
    allowed.replace('127.0.0.1', 'localhost'), allowed.replace('5432', '5433'),
    allowed.replace('_migrator', '_app'), allowed + '?sslmode=disable',
  ]) assert.throws(() => readLocalFinalConfig(wrong, 'import'));
  assert.throws(() => readLocalFinalConfig(allowed, 'reader'));
});

test('shared build refuses preparation and import before reading source or connecting', async () => {
  assert.throws(assertLocalFinalPreparation, /LOCAL_FINAL_PREPARATION_AWAITING_APPROVAL/);
  assert.throws(() => assertLocalFinalRelease(proof), /LOCAL_FINAL_PREPARATION_AWAITING_APPROVAL/);
  await assert.rejects(importLocalFinal({ directory: 'not-used', snapshot: proof, bytes: Buffer.alloc(proof.bytes) }, allowed),
    /LOCAL_FINAL_PREPARATION_AWAITING_APPROVAL/);
});

test('final audit refuses wrong source proof and altered bytes', () => {
  assert.throws(() => auditLocalFinal({ ...proof, sha256: 'a'.repeat(64) }, Buffer.alloc(proof.bytes), approvedFixture), /SOURCE_INTEGRITY/);
  assert.throws(() => auditLocalFinal({ ...proof, snapshotId: proof.sourceId }, Buffer.alloc(proof.bytes), approvedFixture), /SOURCE_INTEGRITY/);
  assert.throws(() => auditLocalFinal(proof, Buffer.alloc(proof.bytes), approvedFixture), /PREFLIGHT_FAILED/);
});

test('empty destination guard rejects any populated table and ambiguous query results', async () => {
  const queried: string[] = [];
  await assertEmptyMigrationDestination('kanbot', async (sql) => {
    queried.push(sql);
    return { rowCount: 0 };
  });
  assert.deepEqual(queried.map((sql) => sql.split(' ')[3]), ['users', 'projects', 'sprints', 'todos'].map((name) => '"kanbot".' + name));
  for (const populated of queried) {
    await assert.rejects(assertEmptyMigrationDestination('kanbot', async (sql) => ({ rowCount: Number(sql === populated) })),
      /DESTINATION_NOT_EMPTY/);
  }
  await assert.rejects(assertEmptyMigrationDestination('kanbot', async () => ({ rowCount: null })), /DESTINATION_NOT_EMPTY/);
});

test('the final journal remains independent and blocks repeat after a missing or recorded outcome', async (t) => {
  const rehearsalDir = (await testFile(t)).directory;
  const finalDir = (await testFile(t)).directory;
  assert.notEqual(finalDir, rehearsalDir);
  const rehearsal = journalFor(rehearsalDir);
  const final = journalFor(finalDir);
  await rehearsal.initialize(proof);
  await final.initialize(proof);
  const target = { databaseOid: '42', schemaOid: '43', migrationChecksum: 'a'.repeat(64) };
  const id = await final.start(target);
  assert.deepEqual((await final.load()).started?.destination, target);
  assert.equal((await final.load()).outcome, undefined);
  assert.equal((await rehearsal.load()).started, undefined);
  await assert.rejects(final.start(target), /JOURNAL_BLOCKED/);
  await final.finish(id, 'unknown');
  assert.equal((await final.load()).outcome?.state, 'unknown');
  await assert.rejects(final.start(target), /JOURNAL_BLOCKED/);
});
