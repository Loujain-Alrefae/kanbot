\set ON_ERROR_STOP on
BEGIN;
DO $target$
BEGIN
    IF NOT EXISTS (
        SELECT FROM pg_database
        WHERE datname = current_database() AND datname = 'kanbot_b31_test'
          AND shobj_description(oid, 'pg_database') = 'kanbot:b31:disposable-test:v1'
    ) OR current_user <> 'postgres' OR session_user <> current_user OR
        host(inet_server_addr()) IS DISTINCT FROM '127.0.0.1' OR
        host(inet_client_addr()) IS DISTINCT FROM '127.0.0.1' OR
        current_setting('server_version_num')::int NOT BETWEEN 170000 AND 179999 THEN
        RAISE EXCEPTION 'ACL proof requires the marked local synthetic database and its test administrator.';
    END IF;
    IF EXISTS (SELECT FROM pg_roles WHERE rolname IN ('kanbot_local_app','kanbot_local_reader')
        AND (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls OR
             EXISTS (SELECT FROM pg_auth_members WHERE member = pg_roles.oid))) THEN
        RAISE EXCEPTION 'The proof roles have unexpected capabilities.';
    END IF;
END;
$target$;

CREATE SCHEMA kanbot_b44_acl_proof;
SET LOCAL search_path TO kanbot_b44_acl_proof, pg_catalog;
\ir ../src/db/postgres/migrations/001_initial.sql
CREATE TABLE schema_migrations (version integer PRIMARY KEY);
INSERT INTO schema_migrations VALUES (1);
\set acl_schema kanbot_b44_acl_proof
\ir local-final-grants.sql

SET LOCAL ROLE kanbot_local_app;
DO $app$
DECLARE
    probe text;
    ordinal bigint;
BEGIN
    IF current_user <> 'kanbot_local_app' OR NOT EXISTS (SELECT FROM schema_migrations WHERE version = 1) THEN
        RAISE EXCEPTION 'Unexpected app role or unreadable migration history.';
    END IF;
    PERFORM pg_advisory_xact_lock(44004, hashtext('synthetic'));
    INSERT INTO users (id,name,email,password_hash,created_at)
        VALUES ('u','Synthetic','synthetic@example.invalid','synthetic-marker','2026-01-01');
    IF NOT EXISTS (SELECT FROM users WHERE email = 'synthetic@example.invalid' AND password_hash = 'synthetic-marker') THEN
        RAISE EXCEPTION 'Registration readback failed.';
    END IF;
    INSERT INTO projects (id,user_id,name,key,description,next_todo_number,next_sprint_number,created_at,updated_at)
        VALUES ('p','u','Synthetic','P','',1,1,'2026-01-01','2026-01-01') RETURNING insertion_ordinal INTO ordinal;
    IF ordinal IS DISTINCT FROM 1 THEN RAISE EXCEPTION 'Project identity failed.'; END IF;
    INSERT INTO sprints (id,project_id,name,goal,status,created_at,updated_at)
        VALUES ('s','p','Synthetic','','planned','2026-01-01','2026-01-01') RETURNING insertion_ordinal INTO ordinal;
    IF ordinal IS DISTINCT FROM 1 THEN RAISE EXCEPTION 'Sprint identity failed.'; END IF;
    INSERT INTO todos (id,project_id,sprint_id,key,title,description,type,status,priority,labels,todo_order,created_at,updated_at)
        VALUES ('t','p','s','P-1','Synthetic','','task','todo','medium',ARRAY[]::text[],0,'2026-01-01','2026-01-01')
        RETURNING insertion_ordinal INTO ordinal;
    IF ordinal IS DISTINCT FROM 1 THEN RAISE EXCEPTION 'Todo identity failed.'; END IF;
    UPDATE projects SET next_todo_number = 2 WHERE id = 'p';
    UPDATE sprints SET status = 'active' WHERE id = 's';
    UPDATE todos SET status = 'in_progress' WHERE id = 't';
    UPDATE todos AS t SET todo_order = changes.new_order
        FROM unnest(ARRAY['t']::text[], ARRAY[3]::bigint[]) AS changes(id,new_order) WHERE t.id = changes.id;
    IF NOT EXISTS (SELECT FROM projects p JOIN sprints s ON s.project_id = p.id
        JOIN todos t ON t.project_id = p.id AND t.sprint_id = s.id
        WHERE p.id = 'p' AND p.next_todo_number = 2 AND s.status = 'active'
            AND t.status = 'in_progress' AND t.todo_order = 3) THEN
        RAISE EXCEPTION 'App update or readback failed.';
    END IF;
    FOREACH probe IN ARRAY ARRAY[
        'UPDATE users SET name = name', 'DELETE FROM users', 'UPDATE schema_migrations SET version = version',
        'TRUNCATE todos', 'ALTER TABLE projects ADD COLUMN acl_probe integer', 'CREATE TABLE denied_acl_probe (id int)',
        'SELECT nextval(''projects_insertion_ordinal_seq'')', 'SELECT setval(''projects_insertion_ordinal_seq'', 9)'
    ] LOOP
        BEGIN
            EXECUTE probe;
            RAISE EXCEPTION 'App operation should have returned SQLSTATE 42501: %', probe;
        EXCEPTION WHEN insufficient_privilege THEN NULL;
        END;
    END LOOP;
END;
$app$;
SET CONSTRAINTS ALL IMMEDIATE;
SET LOCAL ROLE kanbot_local_reader;
DO $reader$
DECLARE probe text;
BEGIN
    IF current_user <> 'kanbot_local_reader' OR NOT EXISTS (SELECT FROM schema_migrations WHERE version = 1) OR
        NOT EXISTS (SELECT FROM users u JOIN projects p ON p.user_id = u.id
            JOIN sprints s ON s.project_id = p.id JOIN todos t ON t.sprint_id = s.id
            WHERE u.id = 'u' AND t.todo_order = 3) THEN
        RAISE EXCEPTION 'Reader role or readback failed.';
    END IF;
    FOREACH probe IN ARRAY ARRAY[
        'INSERT INTO users SELECT * FROM users', 'UPDATE projects SET name = name',
        'DELETE FROM todos', 'TRUNCATE sprints', 'CREATE TABLE denied_acl_probe (id int)',
        'SELECT nextval(''todos_insertion_ordinal_seq'')'
    ] LOOP
        BEGIN
            EXECUTE probe;
            RAISE EXCEPTION 'Reader operation should have returned SQLSTATE 42501: %', probe;
        EXCEPTION WHEN insufficient_privilege THEN NULL;
        END;
    END LOOP;
END;
$reader$;
SET LOCAL ROLE kanbot_local_app;
DO $deletes$
BEGIN
    DELETE FROM todos WHERE id = 't';
    IF NOT FOUND THEN RAISE EXCEPTION 'Todo delete failed.'; END IF;
    DELETE FROM sprints WHERE id = 's';
    IF NOT FOUND THEN RAISE EXCEPTION 'Sprint delete failed.'; END IF;
    DELETE FROM projects WHERE id = 'p';
    IF NOT FOUND THEN RAISE EXCEPTION 'Project delete failed.'; END IF;
END;
$deletes$;
RESET ROLE;
ROLLBACK;
DO $$ BEGIN
    IF to_regnamespace('kanbot_b44_acl_proof') IS NOT NULL THEN
        RAISE EXCEPTION 'The isolated ACL proof schema outlived its transaction.';
    END IF;
END $$;
SELECT 'app storage writes and all three identities verified; reader SELECT verified; 14 denied probes returned 42501; proof rolled back' AS result;
