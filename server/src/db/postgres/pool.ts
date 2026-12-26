import { Pool, type PoolClient } from 'pg';
import { checkServerIdentity } from 'node:tls';
import { ChannelBoundPostgresClient, verifyBoundPostgresClient } from './channel-binding.js';
import { maxPostgresConnectionTimeoutMillis, type PostgresConfig } from './config.js';

const connectionCodes = new Set([
  'ECONNREFUSED', 'ETIMEDOUT', 'ECONNRESET', 'ENETUNREACH', 'EHOSTUNREACH', 'ENOTFOUND', 'EAI_AGAIN',
  'PG_CHANNEL_BINDING_REQUIRED', 'ERR_TLS_CERT_ALTNAME_INVALID', 'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_GET_ISSUER_CERT', 'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'CERT_UNTRUSTED',
]);

function safeConnectionCode(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined;
  const code = 'code' in error ? error.code : undefined;
  if (typeof code === 'string' && (connectionCodes.has(code) ||
      (code.length === 5 && /^[0-9A-Z]{5}$/.test(code)))) return code;
  // The pinned pg client and pool can report these failures without a code.
  if (error.message === 'Connection terminated due to connection timeout' ||
      error.message === 'timeout exceeded when trying to connect' ||
      error.message === 'timeout expired') return 'POSTGRES_CONNECTION_TIMEOUT';
  if (error.message === 'The server does not support SSL connections') return 'POSTGRES_TLS_UNAVAILABLE';
  if (error.message === 'SASL: Only mechanism(s) SCRAM-SHA-256-PLUS and SCRAM-SHA-256 are supported') {
    return 'PG_CHANNEL_BINDING_REQUIRED';
  }
  return undefined;
}

export class PostgresConnectionError extends Error {
  readonly code: string | undefined;

  constructor(message: string, error: unknown) {
    const code = safeConnectionCode(error);
    super(code ? `${message} (${code}).` : `${message}.`);
    this.code = code;
  }
}

/** A caller owns the pool and must await pool.end() at teardown. */
export function createPostgresPool(
  config: PostgresConfig,
  onIdleError: (error: Error) => void = (error) => { console.error(error.message); },
): Pool {
  const { ssl, sslCa, requireChannelBinding, connectionTimeoutMillis = 3_000, ...connection } = config;
  if (!Number.isInteger(connectionTimeoutMillis) || connectionTimeoutMillis < 1 ||
      connectionTimeoutMillis > maxPostgresConnectionTimeoutMillis) {
    throw new Error('PostgreSQL connection timeout must be a positive integer no greater than 30000 ms.');
  }
  if (requireChannelBinding && !ssl) throw new Error('PostgreSQL channel binding requires TLS.');
  const pool = new Pool({
    ...connection,
    ssl: ssl ? {
      rejectUnauthorized: true,
      checkServerIdentity: (_hostname, certificate) => checkServerIdentity(connection.host, certificate),
      ...(sslCa && { ca: sslCa }),
    } : false,
    ...(requireChannelBinding && {
      enableChannelBinding: true,
      Client: ChannelBoundPostgresClient,
      verify: verifyBoundPostgresClient,
    }),
    max: 4,
    connectionTimeoutMillis,
    idleTimeoutMillis: 10_000,
    options: '-c search_path=pg_catalog -c statement_timeout=15000 -c lock_timeout=10000',
  });
  pool.on('connect', (client) => {
    // pg-pool removes its idle error listener during checkout. pg marks a
    // failed client unusable and rejects pending queries before emitting error.
    // Keep the event handled until the pool can discard the client on release.
    client.on('error', () => {});
  });
  pool.on('error', (error) => onIdleError(new PostgresConnectionError('An idle PostgreSQL connection failed', error)));
  return pool;
}

export async function withPostgresClient<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect().catch((error: unknown) => {
    throw new PostgresConnectionError('Could not acquire a PostgreSQL connection', error);
  });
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
