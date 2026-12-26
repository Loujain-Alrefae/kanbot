import assert from 'node:assert/strict';
import { copyFile, link, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { auditSnapshot, sha256 } from '../db/migration/preflight.js';
import { syntheticDestination, withSyntheticMigration } from '../db/migration/synthetic-import.js';
import { readRuntimePostgresConfig } from '../db/postgres/config.js';
import { readRealRehearsalConfig } from '../db/postgres/real-rehearsal.js';
import { owner, project, sprint, testFile, todo } from './storage-fixtures.js';

const sample = { users: [owner], projects: [project], sprints: [sprint('Sample')], todos: [todo('Sample')] };
function audit(text: string) {
  const bytes = Buffer.from(text);
  return auditSnapshot(bytes, sha256(bytes)).report;
}

test('preflight recognizes exact snapshots and preserves accepted text', () => {
  const text = JSON.stringify({ ...sample, projects: [{ ...project, description: 'نص😀\n\t %_ \\u0000' }] });
  assert.deepEqual(audit(text).issues, []);
  const bytes = Buffer.from(text);
  assert.equal(auditSnapshot(bytes, '0'.repeat(64)).report.issues[0]?.code, 'SOURCE_CHECKSUM');
  const changed = Buffer.from(text + '\n');
  assert.equal(auditSnapshot(changed, sha256(bytes)).report.issues[0]?.code, 'SOURCE_CHECKSUM');
});

test('preflight rejects malformed JSON, shapes, ambiguous keys, text and numeric precision without disclosing values', () => {
  const candidates = [
    ['{"users":[', 'INVALID_JSON'],
    ['{"users":42}', 'INVALID_SHAPE'],
    ['{"users":[],"us\\u0065rs":[]}', 'DUPLICATE_JSON_KEY'],
    [JSON.stringify({ ...sample, users: [{ ...owner, unsupportedSensitiveField: 'private' }] }), 'UNMAPPED_FIELD'],
    [JSON.stringify({ ...sample, projects: [{ ...project, description: 'bad\u0000text' }] }), 'UNREPRESENTABLE_TEXT'],
    [JSON.stringify({ ...sample, users: [{ ...owner, name: 'lone\ud800' }] }), 'UNREPRESENTABLE_TEXT'],
    ['{"left":{"\\u0000":1}}', 'UNREPRESENTABLE_TEXT_KEY'],
    ['{"extra":1.00000000000000001}', 'NUMERIC_PRECISION'],
    ['{"extra":9007199254740993}', 'NUMERIC_PRECISION'],
    ['{"extra":-0}', 'NUMERIC_PRECISION'],
  ] as const;
  for (const [source, code] of candidates) {
    const report = audit(source);
    assert.ok(report.issues.some((issue) => issue.code === code), code);
    assert.doesNotMatch(JSON.stringify(report), /unsupportedSensitiveField|private|bad.*text/);
  }
  const invalid = Uint8Array.of(0xff);
  assert.equal(auditSnapshot(invalid, sha256(invalid)).report.issues[0]?.code, 'INVALID_UTF8');
});

test('preflight rejects duplicate identities, cross-project relationships and competing active sprints', () => {
  const report = audit(JSON.stringify({
    ...sample, users: [owner, { ...owner }],
    projects: [project, { ...project, id: 'foreign-project' }],
    sprints: [sprint('active-1', { status: 'active' }), sprint('active-2', { status: 'active' })],
    todos: [
      todo('missing sprint', { sprintId: 'missing' }),
      todo('cross-project', { projectId: 'foreign-project', sprintId: sprint('active-1').id }),
      todo('missing project', { projectId: 'missing' }),
    ],
  }));
  for (const code of ['DUPLICATE_VALUE','INVALID_SPRINT_RELATION','MULTIPLE_ACTIVE_SPRINTS','MISSING_PROJECT']) {
    assert.ok(report.issues.some((issue) => issue.code === code));
  }
});

test('synthetic import has no external source selector or destination override', async () => {
  const approved = 'postgresql://kanbot_b31_runner:synthetic@127.0.0.1:5432/kanbot_b31_test';
  const invalid = [
    approved.replace('127.0.0.1','localhost'),
    approved.replace('127.0.0.1','192.0.2.1'),
    approved.replace(':5432', ':6432'),
    approved.replace('kanbot_b31_runner','other'),
    approved.replace('kanbot_b31_test','postgres'),
    approved + '?host=192.0.2.1',
  ];
  assert.throws(() => syntheticDestination({ DATABASE_URL: approved, FORCE: '1' }));
  for (const TEST_DATABASE_URL of invalid) assert.throws(() => syntheticDestination({ TEST_DATABASE_URL, FORCE: '1' }));
  assert.equal(syntheticDestination({ TEST_DATABASE_URL: approved }).database, 'kanbot_b31_test');
  for (const source of ['server/data/db.json','kanbot-backups/db.json.bak','arbitrary.json','copy-of-source.json','hard-link.json','symlink.json']) {
    await assert.rejects(Reflect.apply(withSyntheticMigration, undefined, [source]), { code: 'MIGRATION_SYNTHETIC_SOURCE_ONLY' });
    await assert.rejects(Reflect.apply(withSyntheticMigration, undefined, [() => assert.fail('Unexpected connection'), source, '--force']),
      { code: 'MIGRATION_SYNTHETIC_SOURCE_ONLY' });
  }
});

test('external files, copies, hard links and linked-directory aliases cannot be selected as import sources', async (t) => {
  const fixture = await testFile(t);
  const simulatedSource = join(fixture.directory, 'simulated-protected.json');
  const copy = join(fixture.directory, 'copy.json');
  const hard = join(fixture.directory, 'hard.json');
  const nested = join(fixture.directory, 'alias');
  await writeFile(simulatedSource, JSON.stringify(sample), { flag: 'wx' });
  await copyFile(simulatedSource, copy);
  await link(simulatedSource, hard);
  await symlink(fixture.directory, nested, process.platform === 'win32' ? 'junction' : 'dir');
  for (const path of [simulatedSource, copy, hard, join(nested, 'simulated-protected.json'), join(fixture.directory, 'missing.json')]) {
    await assert.rejects(Reflect.apply(withSyntheticMigration, undefined, [path]), { code: 'MIGRATION_SYNTHETIC_SOURCE_ONLY' });
  }
});

test('real rehearsal credentials are gated by endpoint, role and application entry point before connecting', () => {
  const reader = 'postgresql://kanbot_b4_reader:fixture-only@127.0.0.1:5432/kanbot_b4_rehearsal';
  const importer = reader.replace('kanbot_b4_reader', 'kanbot_b4_import');
  assert.equal(readRealRehearsalConfig(reader, 'reader').user, 'kanbot_b4_reader');
  assert.equal(readRealRehearsalConfig(importer, 'import').database, 'kanbot_b4_rehearsal');
  for (const unsafe of [undefined, importer, reader.replace('127.0.0.1', 'localhost'),
    reader.replace(':5432', ':6432'), reader.replace('kanbot_b4_rehearsal', 'kanbot_b31_test'), reader + '?options=unsafe']) {
    assert.throws(() => readRealRehearsalConfig(unsafe, 'reader'), (error: unknown) =>
      error instanceof Error && !error.message.includes('fixture-only'));
  }
  assert.throws(() => readRuntimePostgresConfig(importer, 'rehearsal'), { code: 'INVALID_POSTGRES_CONFIGURATION' });
  assert.throws(() => syntheticDestination({ TEST_DATABASE_URL: importer }));
});
