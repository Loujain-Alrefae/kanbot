\set ON_ERROR_STOP on
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
DO $verify$
DECLARE
    role_row record;
    table_name text;
    qualified text;
    app constant text := 'kanbot_local_app';
    reader constant text := 'kanbot_local_reader';
BEGIN
    IF NOT EXISTS (
        SELECT FROM pg_database d CROSS JOIN pg_namespace n
        WHERE d.datname = current_database() AND d.datname = 'kanbot_local' AND n.nspname = 'kanbot'
          AND current_user = 'kanbot_local_migrator' AND current_user = session_user
          AND host(inet_server_addr()) = '127.0.0.1' AND host(inet_client_addr()) = '127.0.0.1'
          AND inet_server_port() = 5432 AND current_setting('server_version_num')::int BETWEEN 170000 AND 179999
          AND pg_encoding_to_char(d.encoding) = 'UTF8'
          AND shobj_description(d.oid, 'pg_database') = 'kanbot:b4:local-final:v1'
          AND pg_get_userbyid(d.datdba) = 'postgres' AND pg_get_userbyid(n.nspowner) = current_user
          AND NOT has_database_privilege('public', d.oid, 'CONNECT,TEMP,CREATE')
    ) THEN RAISE EXCEPTION 'Final database identity or ownership mismatch.'; END IF;

    FOR role_row IN SELECT * FROM pg_roles WHERE rolname IN (current_user, app, reader) LOOP
        IF NOT role_row.rolcanlogin OR role_row.rolinherit OR role_row.rolsuper OR role_row.rolcreatedb OR
           role_row.rolcreaterole OR role_row.rolreplication OR role_row.rolbypassrls OR
           EXISTS (SELECT FROM pg_auth_members WHERE member = role_row.oid) OR
           NOT has_database_privilege(role_row.oid, current_database(), 'CONNECT') OR
           has_database_privilege(role_row.oid, current_database(), 'CREATE,TEMP') OR
           NOT has_schema_privilege(role_row.oid, 'kanbot', 'USAGE') THEN
            RAISE EXCEPTION 'Unexpected attributes or privileges for %.', role_row.rolname;
        END IF;
    END LOOP;

    IF (SELECT count(*) FROM kanbot.schema_migrations) <> 1 OR NOT EXISTS (
        SELECT FROM kanbot.schema_migrations WHERE version = 1 AND filename = '001_initial.sql'
            AND checksum = '55e8eccaa47bab95002ecf0f99cd43b0ecb31f959ef7c6a2a8d8eed6e1124942'
    ) THEN RAISE EXCEPTION 'Migration history mismatch.'; END IF;

    FOREACH table_name IN ARRAY ARRAY['schema_migrations','users','projects','sprints','todos'] LOOP
        qualified := format('kanbot.%I', table_name);
        IF NOT EXISTS (SELECT FROM pg_class WHERE oid = to_regclass(qualified) AND relkind = 'r'
            AND relowner = (SELECT oid FROM pg_roles WHERE rolname = current_user) AND NOT relrowsecurity) OR
           NOT has_table_privilege(app, qualified, 'SELECT') OR NOT has_table_privilege(reader, qualified, 'SELECT') OR
           has_table_privilege(reader, qualified, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN') OR
           has_any_column_privilege(reader, qualified, 'INSERT,UPDATE,REFERENCES,SELECT WITH GRANT OPTION') OR
           has_table_privilege(app, qualified, 'TRUNCATE,REFERENCES,TRIGGER,MAINTAIN,SELECT WITH GRANT OPTION,INSERT WITH GRANT OPTION,UPDATE WITH GRANT OPTION,DELETE WITH GRANT OPTION') OR
           has_table_privilege(app, qualified, 'INSERT') IS DISTINCT FROM (table_name <> 'schema_migrations') OR
           has_table_privilege(app, qualified, 'UPDATE') IS DISTINCT FROM (table_name IN ('projects','sprints','todos')) OR
           has_table_privilege(app, qualified, 'DELETE') IS DISTINCT FROM (table_name IN ('projects','sprints','todos')) OR
           has_any_column_privilege(app, qualified, 'REFERENCES,SELECT WITH GRANT OPTION,INSERT WITH GRANT OPTION,UPDATE WITH GRANT OPTION') OR
           (table_name = 'schema_migrations' AND has_any_column_privilege(app, qualified, 'INSERT,UPDATE')) OR
           (table_name = 'users' AND has_any_column_privilege(app, qualified, 'UPDATE')) THEN
            RAISE EXCEPTION 'Unexpected owner or grants on %.', qualified;
        END IF;
    END LOOP;

    IF EXISTS (SELECT FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname <> 'information_schema'
        AND (has_schema_privilege(app, oid, 'CREATE') OR has_schema_privilege(reader, oid, 'CREATE'))) OR
       EXISTS (SELECT FROM pg_class WHERE relnamespace = 'kanbot'::regnamespace AND relkind = 'S'
        AND (has_sequence_privilege(app, oid, 'USAGE,SELECT,UPDATE') OR has_sequence_privilege(reader, oid, 'USAGE,SELECT,UPDATE'))) THEN
        RAISE EXCEPTION 'Unexpected schema or direct sequence grants.';
    END IF;

    IF EXISTS (SELECT FROM kanbot.users) OR EXISTS (SELECT FROM kanbot.projects) OR
       EXISTS (SELECT FROM kanbot.sprints) OR EXISTS (SELECT FROM kanbot.todos) THEN
        RAISE EXCEPTION 'Final application tables are not empty.';
    END IF;
END;
$verify$;
SELECT current_database() AS database, 'kanbot' AS schema, current_user AS schema_owner,
       shobj_description(oid, 'pg_database') AS marker
FROM pg_database WHERE datname = current_database();
SELECT version, filename, checksum FROM kanbot.schema_migrations;
SELECT 0 AS users, 0 AS projects, 0 AS sprints, 0 AS todos;
ROLLBACK;
