-- Read-only capacity facts for choosing an isolated restore target. No rows.
BEGIN READ ONLY;
SELECT current_setting('server_version') AS server_version, current_setting('max_connections') AS max_connections,
       (SELECT count(*) FROM pg_stat_activity) AS current_connections,
       pg_size_pretty(pg_database_size(current_database())) AS app_database_size,
       (SELECT rolcreatedb OR rolsuper FROM pg_roles WHERE rolname = current_user) AS can_create_database;
SELECT count(*) AS databases_on_cluster, pg_size_pretty(sum(pg_database_size(datname))) AS total_cluster_size
FROM pg_database WHERE NOT datistemplate;
SELECT name, default_version, installed_version FROM pg_available_extensions WHERE name IN ('vector', 'plpgsql') ORDER BY name;
COMMIT;
