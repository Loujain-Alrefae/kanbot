import { Pool, type PoolClient } from 'pg';
import type { PostgresConfig } from './config.js';

function connectionError(message: string, error: unknown) {
  const code = error instanceof Error && 'code' in error ? error.code : undefined;
  const safe = typeof code === 'string' && /^(?:[0-9A-Z]{5}|ECONNREFUSED|ETIMEDOUT|ECONNRESET)$/.test(code) ? code : undefined;
  return new Error(safe ? `${message} (${safe}).` : `${message}.`);
}

/** A caller owns the pool and must await pool.end() at teardown. */
export function createPostgresPool(
  config: PostgresConfig,
  onIdleError: (error: Error) => void = (error) => { console.error(error.message); },
): Pool {
  const pool = new Pool({
    ...config,
    ssl: config.ssl ?? false,
    max: 4,
    connectionTimeoutMillis: 3_000,
    idleTimeoutMillis: 10_000,
    options: '-c search_path=pg_catalog -c statement_timeout=15000 -c lock_timeout=10000',
  });
  pool.on('error', (error) => onIdleError(connectionError('An idle PostgreSQL connection failed', error)));
  return pool;
}

export async function withPostgresClient<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect().catch((error: unknown) => { throw connectionError('Could not acquire a PostgreSQL connection', error); });
  let discard = true;
  try {
    const result = await work(client);
    discard = false;
    return result;
  } finally {
    client.release(discard);
  }
}

/** The callback uses one leased client, with no business transactions or retries. */
export async function inPostgresTransaction<T>(client: PoolClient, work: () => Promise<T>): Promise<T> {
  await client.query('BEGIN');
  try {
    const result = await work();
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try { await client.query('ROLLBACK'); }
    catch { /* The lease discards this connection when the error escapes. */ }
    throw error;
  }
}
