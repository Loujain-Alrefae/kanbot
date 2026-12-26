import { randomBytes } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import type { ApplicationResources } from '../../http-lifecycle.js';
import type { Data } from '../records.js';
import { journalFor, snapshotProof, writeEvidence, type SnapshotProof } from './rehearsal-journal.js';
import type { SnapshotInput } from './snapshot-transfer.js';

interface EvidenceProfile {
  evidence: string;
  importVariable: string;
  readerVariable: string;
  assertImportReleased(): void;
  assertCaptureReleased?(): void;
  audit(snapshot: SnapshotProof, bytes: Buffer): { data: Data; report: unknown };
  importSnapshot(input: SnapshotInput, raw: string | undefined): Promise<unknown>;
  verify(input: SnapshotInput, raw: string | undefined, phase: 'independent' | 'after-app'): Promise<{ status: string }>;
  prepareReader(raw: string): Promise<ApplicationResources>;
}

const envelope = z.object({ snapshot: snapshotProof, encoded: z.string().regex(/^[A-Za-z0-9+/]+={0,2}$/) }).strict();
export async function runSnapshotEvidence(profile: EvidenceProfile) {
  const mode = process.argv[2];
  try {
    if (process.argv.length !== 3 || !mode || !['capture','preflight','import','verify','readonly','import-release','prepare-release'].includes(mode)) throw new Error('REHEARSAL_MODE_REQUIRED');
    if (mode === 'import-release' || mode === 'import') profile.assertImportReleased();
    if (mode === 'prepare-release' && !profile.assertCaptureReleased) throw new Error('REHEARSAL_MODE_REQUIRED');
    if (mode === 'prepare-release' || mode === 'capture') profile.assertCaptureReleased?.();
    if (mode !== 'import-release' && mode !== 'prepare-release') {
      const parent = process.env.LOCALAPPDATA;
      if (process.platform !== 'win32' || !parent || !isAbsolute(parent) || process.stdin.isTTY) throw new Error('REHEARSAL_SOURCE_INTEGRITY');
      const canonicalParent = await realpath(parent);
      const directory = join(canonicalParent, profile.evidence);
      if (await realpath(directory) !== directory || dirname(directory) !== canonicalParent || !(await lstat(directory)).isDirectory()) {
        throw new Error('REHEARSAL_EVIDENCE_LOCATION');
      }
      const repository = resolve(import.meta.dirname, '..', '..', '..', '..');
      const fromRepo = relative(repository, directory);
      if (!(isAbsolute(fromRepo) || fromRepo === '..' || fromRepo.startsWith('..' + sep))) throw new Error('REHEARSAL_EVIDENCE_LOCATION');
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of process.stdin) {
        const part = Buffer.from(chunk);
        if ((size += part.length) > 40000) throw new Error('REHEARSAL_SOURCE_INTEGRITY');
        chunks.push(part);
      }
      const { snapshot, encoded } = envelope.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      const bytes = Buffer.from(encoded, 'base64');
      const input = { directory, snapshot, bytes };
      const { report, data } = profile.audit(snapshot, bytes);
      const journal = journalFor(directory);
      if (mode === 'capture') {
        await journal.initialize(snapshot);
        console.log(JSON.stringify(report));
      } else {
        const current = await journal.load();
        if (current.snapshot.sha256 !== snapshot.sha256 || current.snapshot.snapshotId !== snapshot.snapshotId ||
            current.snapshot.sourceId !== snapshot.sourceId || current.snapshot.bytes !== snapshot.bytes) throw new Error('REHEARSAL_SNAPSHOT_CHANGED');
        const raw = process.env[profile.importVariable];
        if (mode === 'preflight') console.log(JSON.stringify(report));
        if (mode === 'import') console.log(JSON.stringify(await profile.importSnapshot(input, raw)));
        if (mode === 'verify') {
          const result = await profile.verify(input, raw, 'independent');
          console.log(JSON.stringify(result));
          if (result.status !== 'matching') process.exitCode = 1;
        }
        if (mode === 'readonly') {
          const reader = process.env[profile.readerVariable];
          if (!reader || current.outcome?.state !== 'committed') throw new Error('REHEARSAL_COMMIT_NOT_CONFIRMED');
          if ((await profile.verify(input, raw, 'independent')).status !== 'matching') throw new Error('REHEARSAL_DESTINATION_MISMATCH');
          process.env.NODE_ENV = 'test';
          process.env.AI_API_KEY = '';
          process.env.JWT_SECRET = randomBytes(32).toString('hex');
          process.env.DOTENV_CONFIG_PATH = join(directory, 'disabled.env');
          process.env.DOTENV_CONFIG_OVERRIDE = 'false';
          console.error = () => { process.stderr.write('REHEARSAL_APPLICATION_DIAGNOSTIC\n'); };
          const { verifyRehearsalHttp } = await import('./rehearsal-http.js');
          const http = await verifyRehearsalHttp(data, () => profile.prepareReader(reader));
          const final = await profile.verify(input, raw, 'after-app');
          await writeEvidence(join(directory, `http-${Date.now()}-${process.pid}.json`), { ...http, status: final.status });
          console.log(JSON.stringify({ http, final }));
          if (final.status !== 'matching') process.exitCode = 1;
        }
      }
    }
  } catch (error) {
    // Never emit parser diagnostics, user data or errors returned by the DB driver.
    const tag = error instanceof Error && /^(REHEARSAL_[A-Z_]+|LOCAL_FINAL_[A-Z_]+|MIGRATION_COMMIT_UNKNOWN)(?: \([a-z-]+\))?$/.test(error.message)
      ? error.message : 'REHEARSAL_COMMAND_REFUSED_OR_FAILED';
    if (mode === 'verify') console.log(JSON.stringify({ failureCode: tag }));
    else process.stderr.write(tag + '\n');
    process.exitCode = 1;
  }
}
