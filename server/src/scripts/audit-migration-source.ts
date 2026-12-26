import { auditSnapshot } from '../db/migration/preflight.js';

// The Windows launcher supplies bytes captured under its read-only exclusive handle.
// This command has no PostgreSQL dependencies or writable source path.
try {
  if (process.argv.length !== 3 || process.stdin.isTTY) throw new Error();
  const chunks: Buffer[] = [];
  let characters = 0;
  for await (const chunk of process.stdin) {
    const bytes = Buffer.from(chunk);
    characters += bytes.length;
    if (characters > 32 * 1024 * 1024) throw new Error();
    chunks.push(bytes);
  }
  const encoded = Buffer.concat(chunks).toString('ascii').trim();
  if (!encoded || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw new Error();
  const { report, data } = auditSnapshot(Buffer.from(encoded, 'base64'), process.argv[2]!);
  process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  if (!data) process.exitCode = 1;
} catch {
  console.error('MIGRATION_PREFLIGHT_FAILED');
  process.exitCode = 1;
}
