\set ON_ERROR_STOP on

SELECT (
    (current_database() = 'kanbot_local' AND current_user = 'kanbot_local_migrator'
        AND :'acl_schema' = 'kanbot'
        AND shobj_description(d.oid, 'pg_database') = 'kanbot:b4:local-final:v1')
    OR
    (current_database() = 'kanbot_b31_test' AND current_user = 'postgres'
        AND :'acl_schema' = 'kanbot_b44_acl_proof'
        AND shobj_description(d.oid, 'pg_database') = 'kanbot:b31:disposable-test:v1')
) IS TRUE AS acl_target_approved
FROM pg_database AS d WHERE d.datname = current_database()
\gset
\if :acl_target_approved
    GRANT USAGE ON SCHEMA :"acl_schema" TO kanbot_local_app, kanbot_local_reader;
    GRANT SELECT ON :"acl_schema".schema_migrations, :"acl_schema".users, :"acl_schema".projects,
        :"acl_schema".sprints, :"acl_schema".todos TO kanbot_local_app, kanbot_local_reader;
    GRANT INSERT ON :"acl_schema".users TO kanbot_local_app;
    GRANT INSERT, UPDATE, DELETE ON :"acl_schema".projects, :"acl_schema".sprints, :"acl_schema".todos TO kanbot_local_app;
\else
    DO $$ BEGIN RAISE EXCEPTION 'Unapproved target for local final grants.'; END $$;
\endif
