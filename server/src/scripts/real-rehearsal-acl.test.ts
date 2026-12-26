import assert from 'node:assert/strict';
import { test } from 'node:test';
import { testDatabaseMarker, testDatabaseName, testDatabaseRole } from '../db/postgres/config.js';
import { createPostgresPool, withPostgresClient } from '../db/postgres/pool.js';
import { assertRehearsalReaderGrants, realRehearsal } from '../db/postgres/real-rehearsal.js';
import { withPostgresApplicationSchema } from './postgres-application-fixture.js';

test('the rehearsal reader is denied write privileges on newly generated synthetic objects only', async () => {
  const raw = process.env.KANBOT_SYNTHETIC_ACL_READER_URL;
  const user = realRehearsal.roles.reader;
  let password: string;
  try {
    if (!raw || /[?#\u0000-\u0020\u007f]/.test(raw)) throw new Error();
    const url = new URL(raw);
    password = decodeURIComponent(url.password);
    if (!['postgres:','postgresql:'].includes(url.protocol) || url.hostname !== '127.0.0.1' ||
        Number(url.port || 5432) !== 5432 || url.pathname !== `/${testDatabaseName}` ||
        decodeURIComponent(url.username) !== user || !password || password.includes('\u0000')) throw new Error();
  } catch { throw new Error('The ACL proof requires the rehearsal reader on the synthetic loopback database only.'); }
  await withPostgresApplicationSchema(async (target) => {
    const reader = createPostgresPool({ host: '127.0.0.1', port: 5432, database: testDatabaseName, user, password });
    try {
      await withPostgresClient(reader, async (client) => {
        const guard = await client.query<{ ok: boolean }>(`
          SELECT current_database() = $1 AND current_user = $2 AND session_user = current_user
            AND host(inet_server_addr()) = '127.0.0.1' AND inet_server_port() = 5432
            AND shobj_description(d.oid, 'pg_database') = $3
            AND pg_get_userbyid(n.nspowner) = $5
            AND NOT (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls)
            AND NOT EXISTS (SELECT FROM pg_auth_members m WHERE m.member = r.oid) AS ok
          FROM pg_database d CROSS JOIN pg_namespace n CROSS JOIN pg_roles r
          WHERE d.datname = current_database() AND n.nspname = $4 AND r.rolname = current_user`,
          [testDatabaseName,user,testDatabaseMarker,target.name,testDatabaseRole]);
        assert.equal(guard.rows[0]?.ok, true);
      });
      const qualified = `"${target.name}"`;
      await target.pool.query(`GRANT USAGE ON SCHEMA ${qualified} TO "${user}"`);
      await target.pool.query(`GRANT SELECT ON ALL TABLES IN SCHEMA ${qualified} TO "${user}"`);
      await withPostgresClient(reader, async (client) => {
        await assertRehearsalReaderGrants(client, target.name, testDatabaseRole);
        assert.equal((await client.query(`SELECT 1 FROM ${qualified}.users`)).rowCount, 0);
        for (const sql of [
          `INSERT INTO ${qualified}.users(id,name,email,password_hash,created_at)
            VALUES ('acl-fixture','fixture','fixture@example.test','synthetic-hash','2026-01-01')`,
          `UPDATE ${qualified}.users SET name='fixture'`,
          `DELETE FROM ${qualified}.users`,
          `TRUNCATE ${qualified}.users`,
          `CREATE TABLE ${qualified}.acl_fixture_denied(id integer)`,
          `SELECT nextval('${qualified}.todos_insertion_ordinal_seq')`,
          `SET ROLE "${testDatabaseRole}"`,
        ]) {
          // The server must refuse based on ACL. This transaction is READ WRITE
          // on purpose, and is rolled back even if an unexpected grant exists.
          await client.query('BEGIN READ WRITE');
          try { await assert.rejects(client.query(sql), { code: '42501' }); }
          finally { await client.query('ROLLBACK'); }
        }
      });
    } finally { await reader.end(); }
  });
});
