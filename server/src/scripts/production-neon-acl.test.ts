import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readProductionIdentityQuery, readProductionNeonAclQuery } from '../db/postgres/production.js';

const postgresBin = process.env.KANBOT_OFFLINE_POSTGRES_BIN;

test('production Neon ACL guards on PostgreSQL 17 synthetic catalogs', {
  skip: postgresBin ? false : 'Set KANBOT_OFFLINE_POSTGRES_BIN for an isolated, standalone PostgreSQL 17 test.',
  timeout: 30_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'kanbot-neon-acl-'));
  try {
    const executable = (name: string) => join(postgresBin!, name + (process.platform === 'win32' ? '.exe' : ''));
    const init = spawnSync(executable('initdb'), [
      '-D', directory, '-U', 'acl_test_admin', '-A', 'trust', '--no-locale', '--encoding=UTF8', '--no-sync',
    ], { encoding: 'utf8', timeout: 15_000 });
    assert.ifError(init.error);
    assert.equal(init.status, 0, init.stderr);

    const acl = await readProductionNeonAclQuery();
    const identity = await readProductionIdentityQuery();
    const check = (label: string, expected: boolean, runtime = false) => `
      DO $check$
      DECLARE result boolean;
      BEGIN
        EXECUTE $query$${runtime ? identity : acl}$query$ INTO result
          ${runtime ? `USING 'postgres', current_user, 'kanbot:production:database:v1', 'kanbot_owner',
            ARRAY['kanbot_prod_migrator','kanbot_prod_app','kanbot_prod_reader'], 'kanbot_prod_migrator', 'kanbot_prod'` : ''};
        IF result IS DISTINCT FROM ${expected} THEN RAISE EXCEPTION 'ACL regression: ${label}'; END IF;
      END;
      $check$;`;
    const statements = [
      'CREATE ROLE kanbot_owner;',
      'CREATE ROLE neon_superuser;',
      'CREATE ROLE cloud_admin;',
      'CREATE ROLE acl_outsider;',
      'ALTER DATABASE postgres OWNER TO kanbot_owner;',
      'SET ROLE kanbot_owner;',
      'COMMENT ON DATABASE postgres IS NULL;',
      'GRANT CONNECT, TEMPORARY ON DATABASE postgres TO PUBLIC;',
      'GRANT CONNECT, CREATE, TEMPORARY ON DATABASE postgres TO neon_superuser;',
      'RESET ROLE;',
      'ALTER DEFAULT PRIVILEGES FOR ROLE cloud_admin IN SCHEMA public GRANT SELECT, UPDATE, USAGE ON SEQUENCES TO neon_superuser WITH GRANT OPTION;',
      'ALTER DEFAULT PRIVILEGES FOR ROLE cloud_admin IN SCHEMA public GRANT DELETE, INSERT, MAINTAIN, SELECT, TRUNCATE, UPDATE ON TABLES TO neon_superuser WITH GRANT OPTION;',
      check('observed before setup', true),
    ];
    const runtimeCases: string[][] = [];
    const deny = (label: string, sql: string, runtime = false) => {
      const scenario = ['BEGIN;', sql];
      if (runtime) scenario.push('RESET ROLE;', 'SET SESSION AUTHORIZATION kanbot_prod_app;');
      scenario.push(check(label, false, runtime), 'ROLLBACK;');
      if (runtime) runtimeCases.push(scenario);
      else statements.push(...scenario);
    };
    deny('unexpected public relation', 'CREATE TABLE public.unexpected (id int);');
    deny('unexpected default object type',
      'ALTER DEFAULT PRIVILEGES FOR ROLE cloud_admin IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO neon_superuser WITH GRANT OPTION;');
    deny('another default ACL owner',
      'ALTER DEFAULT PRIVILEGES FOR ROLE acl_outsider IN SCHEMA public GRANT USAGE ON SEQUENCES TO neon_superuser WITH GRANT OPTION;');
    deny('additional grantee',
      'ALTER DEFAULT PRIVILEGES FOR ROLE cloud_admin IN SCHEMA public GRANT SELECT ON SEQUENCES TO acl_outsider WITH GRANT OPTION;');
    deny('additional privilege',
      'ALTER DEFAULT PRIVILEGES FOR ROLE cloud_admin IN SCHEMA public GRANT REFERENCES ON TABLES TO neon_superuser WITH GRANT OPTION;');
    deny('missing privilege',
      'ALTER DEFAULT PRIVILEGES FOR ROLE cloud_admin IN SCHEMA public REVOKE USAGE ON SEQUENCES FROM neon_superuser;');
    deny('missing grant option',
      'ALTER DEFAULT PRIVILEGES FOR ROLE cloud_admin IN SCHEMA public REVOKE GRANT OPTION FOR USAGE ON SEQUENCES FROM neon_superuser;');
    // GRANT syntax derives this grantor from the owner. Model the catalog drift directly in the scratch server only.
    deny('different default ACL grantor', `
      UPDATE pg_catalog.pg_default_acl SET defaclacl = ARRAY(
        SELECT replace(item::text, '/cloud_admin', '/acl_outsider')::aclitem FROM unnest(defaclacl) item
      ) WHERE defaclrole = 'cloud_admin'::regrole AND defaclobjtype = 'S';`);
    deny('administrative database grant option', `
      SET LOCAL ROLE kanbot_owner;
      GRANT TEMPORARY ON DATABASE postgres TO neon_superuser WITH GRANT OPTION;`);
    deny('unexpected database grantee', 'GRANT CONNECT ON DATABASE postgres TO acl_outsider;');
    deny('different database ACL grantor', `
      UPDATE pg_catalog.pg_database SET datacl = ARRAY(
        SELECT CASE WHEN item::text LIKE 'neon_superuser=%'
          THEN replace(item::text, '/kanbot_owner', '/acl_outsider')::aclitem ELSE item END
        FROM unnest(datacl) item
      ) WHERE datname = current_database();`);

    statements.push(
      'CREATE ROLE kanbot_prod_migrator LOGIN NOINHERIT;',
      'CREATE ROLE kanbot_prod_app LOGIN NOINHERIT;',
      'CREATE ROLE kanbot_prod_reader LOGIN NOINHERIT;',
      'SET ROLE kanbot_owner;',
      'REVOKE ALL ON DATABASE postgres FROM PUBLIC;',
      'REVOKE ALL ON SCHEMA public FROM PUBLIC;',
      'GRANT CONNECT ON DATABASE postgres TO kanbot_prod_migrator, kanbot_prod_app, kanbot_prod_reader;',
      'GRANT CREATE ON DATABASE postgres TO kanbot_prod_migrator;',
      "COMMENT ON DATABASE postgres IS 'kanbot:production:database:v1';",
      'RESET ROLE;',
      check('observed after setup', true),
    );
    for (const role of ['kanbot_prod_migrator', 'kanbot_prod_app', 'kanbot_prod_reader']) {
      runtimeCases.push([`SET SESSION AUTHORIZATION ${role};`, check(role, true, true)]);
    }
    deny('PUBLIC connect restored', 'SET LOCAL ROLE kanbot_owner;\nGRANT CONNECT ON DATABASE postgres TO PUBLIC;', true);
    deny('app gains CREATE', 'SET LOCAL ROLE kanbot_owner;\nGRANT CREATE ON DATABASE postgres TO kanbot_prod_app;', true);
    deny('administrative role inherited or assumable', 'GRANT neon_superuser TO kanbot_prod_app;', true);
    deny('app effective public schema usage', 'GRANT USAGE ON SCHEMA public TO kanbot_prod_app;', true);
    // Standalone mode opens no listening socket. -j uses blank lines to end statements.
    for (const scenario of [statements, ...runtimeCases]) {
      const result = spawnSync(executable('postgres'), ['--single', '-D', directory, '-j', 'postgres'], {
        input: [...scenario, "SELECT 'ACL_FIXTURE_COMPLETE';", ''].join('\n\n'),
        encoding: 'utf8', timeout: 15_000,
      });
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(result.stderr.split(/\r?\n/).filter((line) => /\b(?:ERROR|FATAL|PANIC):/.test(line)), []);
      assert.match(result.stdout, /ACL_FIXTURE_COMPLETE/);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
