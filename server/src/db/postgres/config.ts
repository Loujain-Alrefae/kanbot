import { realRehearsal } from './real-rehearsal.js';

export const testDatabaseName = 'kanbot_b31_test';
export const testDatabaseMarker = 'kanbot:b31:disposable-test:v1';
export const testDatabaseRole = 'kanbot_b31_runner';
const testHost = '127.0.0.1';
const testPort = 5432;
export const maxPostgresConnectionTimeoutMillis = 30_000;

export interface PostgresConfig {
  readonly host: string;
  readonly port: number;
  readonly database: string;
  readonly user: string;
  readonly password: string;
  readonly ssl?: boolean;
  readonly sslCa?: string[];
  readonly requireChannelBinding?: boolean;
  readonly connectionTimeoutMillis?: number;
}

export function readStorageMode(raw = 'json'): 'json' | 'postgres' {
  const mode = raw.trim().toLowerCase();
  if (mode === 'json' || mode === 'postgres') return mode;
  throw Object.assign(new Error('STORAGE must be json or postgres.'), { code: 'INVALID_STORAGE_MODE' });
}

export function readRuntimePostgresConfig(raw: string | undefined, schema: string) {
  try {
    if (!raw || /[#\u0000-\u0020\u007f]/.test(raw)) throw new Error();
    const url = new URL(raw);
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const database = decodeURIComponent(url.pathname.slice(1));
    const user = decodeURIComponent(url.username);
    const password = decodeURIComponent(url.password);
    const port = Number(url.port || 5432);
    if (!['postgres:', 'postgresql:'].includes(url.protocol) || !host || !user || !password ||
        !database || database === testDatabaseName || database === realRehearsal.database || /[/\\\u0000]/.test(database) ||
        /[\u0000]/.test(user + password) || port < 1 ||
        !/^[a-z_][a-z0-9_]{0,62}$/.test(schema) || /^(pg_|information_schema$|kanbot_b31_)/.test(schema)) throw new Error();
    const options = new Map<string, string>();
    for (const [key, value] of url.searchParams) {
      if (options.has(key) || !(
        (key === 'sslmode' && (value === 'require' || value === 'verify-full')) ||
        (key === 'channel_binding' && value === 'require')
      )) throw new Error();
      options.set(key, value);
    }
    const requireChannelBinding = options.has('channel_binding');
    const ssl = !['127.0.0.1', '::1', 'localhost'].includes(host) || options.has('sslmode');
    if (requireChannelBinding && !ssl) throw new Error();
    return { connection: { host, port, database, user, password, ssl, requireChannelBinding } satisfies PostgresConfig, schema };
  } catch {
    throw Object.assign(new Error('PostgreSQL requires an explicit DATABASE_URL and a valid POSTGRES_SCHEMA.'), {
      code: 'INVALID_POSTGRES_CONFIGURATION',
    });
  }
}

function invalidTarget(): never {
  throw new Error('TEST_DATABASE_URL must identify kanbot_b31_test at 127.0.0.1:5432 as kanbot_b31_runner, with explicit credentials and no URI options.');
}

export function isApprovedPostgresTestTarget({ host, port, database, user }: PostgresConfig): boolean {
  return host === testHost && port === testPort && database === testDatabaseName && user === testDatabaseRole;
}

/** Ignore DATABASE_URL as a source of credentials. This phase only connects to a dedicated test database. */
export function readPostgresTestConfig(environment: NodeJS.ProcessEnv = process.env): PostgresConfig {
  const raw = environment.TEST_DATABASE_URL;
  if (!raw) throw new Error('Set TEST_DATABASE_URL for the isolated PostgreSQL tests.');
  if (raw === environment.DATABASE_URL) throw new Error('The PostgreSQL test and application URLs must be separate.');

  try {
    const url = new URL(raw);
    const user = decodeURIComponent(url.username);
    const password = decodeURIComponent(url.password);
    const config = { host: url.hostname, port: Number(url.port || testPort), database: url.pathname.slice(1), user, password };
    if (!['postgres:', 'postgresql:'].includes(url.protocol) || !isApprovedPostgresTestTarget(config) || !password ||
        /[?#]/.test(raw) || /[\u0000-\u0020\u007f]/.test(raw) || /[\u0000]/.test(user + password)) invalidTarget();
    return config;
  } catch {
    return invalidTarget();
  }
}

