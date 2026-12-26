import { assertLocalFinalPreparation } from '../db/migration/local-final-import.js';
import { localFinal, readLocalFinalConfig } from '../db/postgres/local-final.js';
import { provisionLocalFinalSchema } from '../db/postgres/migrate.js';
import { createPostgresPool } from '../db/postgres/pool.js';

try {
  if (process.argv.length !== 3 || process.argv[2] !== '--schema-only') throw new Error('LOCAL_FINAL_SCHEMA_ONLY_REQUIRED');
  assertLocalFinalPreparation();
  const pool = createPostgresPool(readLocalFinalConfig(process.env.KANBOT_LOCAL_FINAL_IMPORT_URL, 'import'));
  try {
    const versions = await provisionLocalFinalSchema(pool);
    console.log(JSON.stringify({ schema: localFinal.schema, appliedVersions: versions, applicationRowsImported: 0 }));
  } finally { await pool.end(); }
} catch (error) {
  const message = error instanceof Error && /^LOCAL_FINAL_[A-Z_]+$/.test(error.message)
    ? error.message : 'LOCAL_FINAL_PROVISIONING_REFUSED_OR_FAILED';
  console.error(message);
  process.exitCode = 1;
}
