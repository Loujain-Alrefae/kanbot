import { provisionRealRehearsalSchema } from '../db/postgres/migrate.js';
import { createPostgresPool } from '../db/postgres/pool.js';
import { readRealRehearsalConfig } from '../db/postgres/real-rehearsal.js';

try {
  if (process.argv.length !== 3 || process.argv[2] !== '--schema-only') throw new Error();
  const pool = createPostgresPool(readRealRehearsalConfig(process.env.KANBOT_REHEARSAL_IMPORT_URL, 'import'));
  try {
    const versions = await provisionRealRehearsalSchema(pool);
    console.log(JSON.stringify({ schema: 'rehearsal', appliedVersions: versions, applicationRowsImported: 0 }));
  } finally { await pool.end(); }
} catch (error) {
  const code = error instanceof Error && 'code' in error && typeof error.code === 'string' &&
    /^[0-9A-Z]{5}$/.test(error.code) ? ` (${error.code})` : '';
  console.error(`Rehearsal schema provisioning refused or failed${code}. Verify the approved endpoint, marker, role, schema and migration history.`);
  process.exitCode = 1;
}
