import { randomUUID } from 'node:crypto';
import { lstat, open, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';

const digest = z.string().regex(/^[0-9a-f]{64}$/i);
const identity = z.string().regex(/^[0-9a-f]{8}:[0-9a-f]{16}$/i);
export const snapshotProof = z.object({
  sha256: digest, bytes: z.number().int().positive(), sourceId: identity, snapshotId: identity,
}).strict();
export type SnapshotProof = z.infer<typeof snapshotProof>;
const destination = z.object({
  databaseOid: z.string().regex(/^\d+$/), schemaOid: z.string().regex(/^\d+$/),
  migrationChecksum: digest,
}).strict();
export type DestinationProof = z.infer<typeof destination>;
const event = z.discriminatedUnion('state', [
  z.object({ state: z.literal('prepared'), at: z.iso.datetime(), snapshot: snapshotProof }).strict(),
  z.object({ state: z.literal('started'), at: z.iso.datetime(), attemptId: z.uuid(), destination }).strict(),
  z.object({ state: z.enum(['committed', 'rolled-back', 'unknown']), at: z.iso.datetime(), attemptId: z.uuid() }).strict(),
]);
type Event = z.infer<typeof event>;
const blocked = () => new Error('REHEARSAL_JOURNAL_BLOCKED');

async function safeFile(path: string) {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 64 * 1024) throw blocked();
}

export async function writeEvidence(path: string, value: unknown, append = false) {
  if (append) await safeFile(path);
  const file = await open(path, append ? 'a' : 'wx', 0o600);
  try {
    await file.writeFile(JSON.stringify(value) + '\n', 'utf8');
    await file.sync();
  } finally { await file.close(); }
}

export function journalFor(directory: string) {
  const path = join(directory, 'attempt.jsonl');
  const marker = join(directory, 'attempt-fence.json');
  async function load() {
    try {
      await safeFile(path);
      const text = await readFile(path, 'utf8');
      if (!text.endsWith('\n')) throw blocked();
      const entries: Event[] = text.slice(0, -1).split('\n').map((line) => event.parse(JSON.parse(line)));
      const [prepared, started, outcome] = entries;
      if (entries.length > 3 || prepared?.state !== 'prepared' ||
          (started && started.state !== 'started') ||
          (outcome && (outcome.state === 'started' || outcome.state === 'prepared' || outcome.attemptId !== started?.attemptId))) {
        throw blocked();
      }
      let fenced: unknown;
      const fenceExists = await lstat(marker).then(() => true, (error: unknown) => {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false;
        throw error;
      });
      if (fenceExists) {
        await safeFile(marker);
        fenced = JSON.parse(await readFile(marker, 'utf8'));
        if (!started || fenced !== started.attemptId) throw blocked();
      } else if (started) throw blocked();
      return { snapshot: prepared.snapshot, started, outcome };
    } catch { throw blocked(); }
  }
  return {
    load,
    initialize: (snapshot: SnapshotProof) => writeEvidence(path, { state: 'prepared', at: new Date().toISOString(), snapshot }),
    async start(target: DestinationProof) {
      if ((await load()).started) throw blocked();
      const attemptId = randomUUID();
      // The one-shot fence is synced before recording the attempt. A crash between
      // the two writes leaves a blocked journal rather than an eligible destination.
      await writeEvidence(marker, attemptId);
      await writeEvidence(path, { state: 'started', at: new Date().toISOString(), attemptId, destination: target }, true);
      if ((await load()).started?.attemptId !== attemptId) throw blocked();
      return attemptId;
    },
    async finish(attemptId: string, state: 'committed' | 'rolled-back' | 'unknown') {
      const saved = await load();
      if (saved.started?.attemptId !== attemptId || saved.outcome) throw blocked();
      await writeEvidence(path, { state, at: new Date().toISOString(), attemptId }, true);
      if ((await load()).outcome?.state !== state) throw blocked();
    },
  };
}
