import { StorageError } from '../db/storage.js';
import { createPostgresPool, PostgresConnectionError } from '../db/postgres/pool.js';
import { seedProductionDemo } from '../db/postgres/production-demo.js';
import { operateProduction, readProductionTarget, type ProductionRole } from '../db/postgres/production.js';

async function main() {
  const [mode, ...rest] = process.argv.slice(2);
  if (rest.length || (mode !== 'preflight' && mode !== 'provision' && mode !== 'verify' && mode !== 'seed-demo')) {
    throw new Error('PRODUCTION_USAGE');
  }
  const roles: ProductionRole[] = mode === 'verify' ? ['app', 'reader'] : [mode === 'seed-demo' ? 'app' : 'migrator'];
  const targets = roles.map((role) => readProductionTarget(role));
  for (const target of targets) {
    const pool = createPostgresPool(target.connection);
    try {
      const result = mode === 'seed-demo'
        ? await seedProductionDemo(pool, target, process.env.KANBOT_PROD_DEMO_OWNER_ID ?? '')
        : await operateProduction(pool, target, mode);
      console.log(JSON.stringify({ mode, role: target.role, result }));
    } finally { await pool.end(); }
  }
}

try {
  await main();
} catch (error) {
  const tag = error instanceof PostgresConnectionError || error instanceof StorageError ? error.code :
    error instanceof Error && /^(?:PRODUCTION_|NEON_STAGING_M009_)[A-Z_]{1,60}$/.test(error.message) ? error.message :
    undefined;
  console.error(tag ?? 'PRODUCTION_OPERATION_FAILED');
  process.exitCode = 1;
}
