-- Shared by psql's production administrator script and the Node identity guard.
WITH database_identity AS (
  SELECT oid, datdba, datacl,
    pg_catalog.shobj_description(oid, 'pg_database') IS NULL AS before_setup
  FROM pg_catalog.pg_database WHERE datname = current_database()
), expected_database_acl(grantee, privilege_type, before_setup) AS (
  VALUES
    ('kanbot_owner', 'CONNECT', NULL::boolean),
    ('kanbot_owner', 'CREATE', NULL),
    ('kanbot_owner', 'TEMPORARY', NULL),
    ('neon_superuser', 'CONNECT', NULL),
    ('neon_superuser', 'CREATE', NULL),
    ('neon_superuser', 'TEMPORARY', NULL),
    ('PUBLIC', 'CONNECT', true),
    ('PUBLIC', 'TEMPORARY', true),
    ('kanbot_prod_migrator', 'CONNECT', false),
    ('kanbot_prod_migrator', 'CREATE', false),
    ('kanbot_prod_app', 'CONNECT', false),
    ('kanbot_prod_reader', 'CONNECT', false)
), expected AS (
  SELECT CASE WHEN e.grantee = 'PUBLIC' THEN 0::oid ELSE r.oid END AS grantee,
    d.datdba AS grantor, e.privilege_type, false AS is_grantable
  FROM database_identity d CROSS JOIN expected_database_acl e
  LEFT JOIN pg_catalog.pg_roles r ON r.rolname = e.grantee
  WHERE e.before_setup IS NULL OR e.before_setup = d.before_setup
), actual AS (
  SELECT acl.grantee, acl.grantor, acl.privilege_type, acl.is_grantable
  FROM database_identity d
  CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(d.datacl, pg_catalog.acldefault('d', d.datdba))) acl
)
SELECT
  NOT EXISTS ((SELECT * FROM actual EXCEPT ALL SELECT * FROM expected)
    UNION ALL (SELECT * FROM expected EXCEPT ALL SELECT * FROM actual))
  AND NOT EXISTS (
    SELECT FROM pg_catalog.pg_depend dep
    JOIN pg_catalog.pg_namespace n ON dep.refobjid = n.oid
    WHERE dep.refclassid = 'pg_catalog.pg_namespace'::regclass AND n.nspname = 'public'
      AND NOT EXISTS (
        SELECT FROM pg_catalog.pg_default_acl a
        JOIN pg_catalog.pg_roles owner_role ON owner_role.oid = a.defaclrole
        JOIN pg_catalog.pg_roles neon_role ON neon_role.rolname = 'neon_superuser'
        WHERE dep.classid = 'pg_catalog.pg_default_acl'::regclass
          AND dep.objsubid = 0 AND dep.refobjsubid = 0 AND dep.deptype = 'a'
          AND a.oid = dep.objid AND a.defaclnamespace = n.oid
          AND owner_role.rolname = 'cloud_admin' AND a.defaclobjtype IN ('r', 'S')
          AND (
            SELECT pg_catalog.bool_and(acl.grantee = neon_role.oid AND acl.grantor = owner_role.oid AND acl.is_grantable)
              AND pg_catalog.array_agg(acl.privilege_type ORDER BY acl.privilege_type COLLATE "C")
                = CASE a.defaclobjtype
                    WHEN 'S' THEN ARRAY['SELECT', 'UPDATE', 'USAGE']
                    WHEN 'r' THEN ARRAY['DELETE', 'INSERT', 'MAINTAIN', 'SELECT', 'TRUNCATE', 'UPDATE']
                  END
            FROM pg_catalog.aclexplode(a.defaclacl) acl
          )
      )
  ) AS approved
\gset neon_acl_
