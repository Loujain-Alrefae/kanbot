import { readPostgresTestConfig } from '../db/postgres/config.js';
import { migrateTestSchema, readInitialMigration } from '../db/postgres/migrate.js';
import { createPostgresPool } from '../db/postgres/pool.js';
import { withPostgresTestSchema, type PostgresTestSchema } from '../db/postgres/test-database.js';

export async function withPostgresApplicationSchema<T>(work: (target: PostgresTestSchema) => Promise<T>, migrate = true) {
  const config = readPostgresTestConfig();
  if (config.host !== '127.0.0.1' || config.port !== 5432 || config.user !== 'kanbot_b31_runner') {
    throw new Error('Integration tests require the approved PostgreSQL test endpoint and role.');
  }
  const control = createPostgresPool(config);
  try {
    return await withPostgresTestSchema(control, config, async (target) => {
      if (migrate) await migrateTestSchema(target, await readInitialMigration());
      return work(target);
    });
  } finally { await control.end(); }
}
