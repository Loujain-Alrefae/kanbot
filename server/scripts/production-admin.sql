-- Run once as kanbot_owner on the independently verified production endpoint.
-- Set each role password with psql's \password after this transaction.
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL search_path TO pg_catalog;
DO $guard$
BEGIN
  IF current_database() <> 'kanbot' OR current_user <> 'kanbot_owner' OR session_user <> current_user
    OR current_setting('server_version_num')::integer NOT BETWEEN 170000 AND 179999
    OR NOT EXISTS (
      SELECT FROM pg_database WHERE datname=current_database() AND pg_get_userbyid(datdba)=current_user
        AND pg_encoding_to_char(encoding)='UTF8' AND shobj_description(oid,'pg_database') IS NULL
    )
    OR EXISTS (SELECT FROM pg_roles WHERE rolname IN ('kanbot_prod_migrator','kanbot_prod_app','kanbot_prod_reader'))
    OR EXISTS (SELECT FROM pg_namespace WHERE nspname NOT IN ('information_schema','public') AND nspname !~ '^pg_')
    OR EXISTS (SELECT FROM pg_event_trigger)
  THEN
    RAISE EXCEPTION 'PRODUCTION_ADMIN_TARGET';
  END IF;
END;
$guard$;

\ir production-neon-acl.sql
\if :neon_acl_approved
\else
DO $$BEGIN RAISE EXCEPTION 'PRODUCTION_ADMIN_TARGET_ACL'; END;$$;
\endif

CREATE ROLE kanbot_prod_migrator NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE ROLE kanbot_prod_app NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE ROLE kanbot_prod_reader NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;

-- PostgreSQL 17 may automatically add the role creator as an administrator.
DO $memberships$
BEGIN
  IF EXISTS (
    SELECT FROM pg_auth_members m
    WHERE m.member IN (SELECT oid FROM pg_roles WHERE rolname IN ('kanbot_prod_migrator','kanbot_prod_app','kanbot_prod_reader'))
      OR (m.roleid IN (SELECT oid FROM pg_roles WHERE rolname IN ('kanbot_prod_migrator','kanbot_prod_app','kanbot_prod_reader'))
        AND NOT (m.member=(SELECT datdba FROM pg_database WHERE datname=current_database())
          AND m.admin_option AND NOT m.inherit_option AND NOT m.set_option))
  ) THEN
    RAISE EXCEPTION 'PRODUCTION_ADMIN_ROLE_MEMBERSHIP';
  END IF;
END;
$memberships$;

REVOKE ALL ON DATABASE kanbot FROM PUBLIC;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT CONNECT ON DATABASE kanbot TO kanbot_prod_migrator, kanbot_prod_app, kanbot_prod_reader;
GRANT CREATE ON DATABASE kanbot TO kanbot_prod_migrator;
COMMENT ON DATABASE kanbot IS 'kanbot:production:database:v1';
\ir production-neon-acl.sql
\if :neon_acl_approved
\else
DO $$BEGIN RAISE EXCEPTION 'PRODUCTION_ADMIN_RESULT_ACL'; END;$$;
\endif
COMMIT;
