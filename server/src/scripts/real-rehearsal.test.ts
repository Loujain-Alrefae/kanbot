import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { appendFile, unlink } from 'node:fs/promises';
import { test } from 'node:test';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { auditRealSnapshot, importRealRehearsal, realImportReleased } from '../db/migration/real-rehearsal-import.js';
import { journalFor, type SnapshotProof } from '../db/migration/rehearsal-journal.js';
import { auditSnapshot, sha256 } from '../db/migration/preflight.js';
import { readRuntimePostgresConfig } from '../db/postgres/config.js';
import { readRealRehearsalConfig } from '../db/postgres/real-rehearsal.js';
import { syntheticDestination } from '../db/migration/synthetic-import.js';
import { testFile, withDeadline } from './storage-fixtures.js';

const snapshot: SnapshotProof = { bytes: 2, sha256: sha256(Buffer.from('{}')),
  sourceId: '00000001:0000000000000001', snapshotId: '00000001:0000000000000002' };
const target = { databaseOid: '42', schemaOid: '43', migrationChecksum: 'a'.repeat(64) };

test('shared build refuses real rehearsal import and the audit checks its source fingerprint', async () => {
  const expected = { sha256: 'a'.repeat(64), bytes: 24 };
  assert.throws(() => auditRealSnapshot(snapshot, Buffer.from('{}'), expected), /SOURCE_INTEGRITY/);
  assert.throws(() => auditRealSnapshot({ ...snapshot, ...expected }, Buffer.alloc(expected.bytes), expected), /PREFLIGHT_FAILED/);
  const fixture = Buffer.from('{}');
  assert.ok(auditSnapshot(fixture, snapshot.sha256).data);
  assert.equal(auditSnapshot(Buffer.from('[]'), snapshot.sha256).data, undefined);
  const raw = 'postgresql://kanbot_b4_import:synthetic@127.0.0.1:5432/kanbot_b4_rehearsal';
  assert.equal(realImportReleased, false);
  await assert.rejects(importRealRehearsal({ directory: 'not-used', snapshot, bytes: fixture }, raw), /AWAITING_SEPARATE_APPROVAL/);
  assert.throws(() => readRealRehearsalConfig(raw, 'reader'));
  assert.throws(() => readRuntimePostgresConfig(raw, 'rehearsal'));
  assert.throws(() => syntheticDestination({ TEST_DATABASE_URL: raw }));
});

test('a concurrent attempt cannot acquire a second journal fence', async (t) => {
  const dir = (await testFile(t)).directory;
  const file = journalFor(dir);
  await file.initialize(snapshot);
  const attempts = await Promise.allSettled([journalFor(dir).start(target), journalFor(dir).start(target)]);
  assert.equal(attempts.filter((attempt) => attempt.status === 'fulfilled').length, 1);
  const current = await journalFor(dir).load();
  assert.ok(current.started);
  assert.equal(current.outcome, undefined);
  await file.finish(current.started.attemptId, 'unknown');
  assert.equal((await journalFor(dir).load()).outcome?.state, 'unknown');
  await assert.rejects(journalFor(dir).start(target), /JOURNAL_BLOCKED/);
  await assert.rejects(file.initialize(snapshot));
});

test('unreadable, torn or missing journal evidence blocks reuse', async (t) => {
  const dir = (await testFile(t)).directory;
  const file = journalFor(dir);
  await assert.rejects(file.start(target), /JOURNAL_BLOCKED/);
  await file.initialize(snapshot);
  await file.start(target);
  await appendFile(join(dir, 'attempt.jsonl'), '{"state":"committed"');
  await assert.rejects(file.start(target), /JOURNAL_BLOCKED/);
  await unlink(join(dir, 'attempt.jsonl'));
  await assert.rejects(file.start(target), /JOURNAL_BLOCKED/);
});

test('process termination after syncing the attempt keeps a new process fenced', async (t) => {
  const dir = (await testFile(t)).directory;
  await journalFor(dir).initialize(snapshot);
  const worker = join(dirname(fileURLToPath(import.meta.url)), 'rehearsal-journal-worker.ts');
  const child = fork(worker, [dir], { execArgv: ['--import', import.meta.resolve('tsx')], stdio: ['ignore','ignore','ignore','ipc'] });
  const exit = once(child, 'exit');
  try {
    const [message] = await withDeadline(once(child, 'message'));
    assert.equal(message, 'started-record-synced');
  } finally {
    child.kill();
    await withDeadline(exit);
  }
  const saved = await journalFor(dir).load();
  assert.ok(saved.started);
  assert.equal(saved.outcome, undefined);
  await assert.rejects(journalFor(dir).start(target), /JOURNAL_BLOCKED/);
});
