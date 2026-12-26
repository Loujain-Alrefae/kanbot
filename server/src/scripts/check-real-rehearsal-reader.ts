import { createPostgresPool } from '../db/postgres/pool.js';
import { verifyRealRehearsalReadiness } from '../db/postgres/readiness.js';
import { readRealRehearsalConfig } from '../db/postgres/real-rehearsal.js';

try {
  if (process.argv.length !== 2) throw new Error();
  const pool = createPostgresPool(readRealRehearsalConfig(process.env.KANBOT_REHEARSAL_READ_URL, 'reader'));
  try {
    await verifyRealRehearsalReadiness(pool);
    console.log('Rehearsal reader identity, effective privileges and schema readiness verified.');
  } finally { await pool.end(); }
} catch {
  console.error('Rehearsal reader readiness was not established.');
  process.exitCode = 1;
}
