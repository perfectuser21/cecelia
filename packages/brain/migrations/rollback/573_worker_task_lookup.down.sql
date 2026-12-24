BEGIN;
SET LOCAL lock_timeout = '3s';
DROP INDEX IF EXISTS idx_tasks_project_sequence;
DROP INDEX IF EXISTS idx_tasks_node_unreconciled;
DROP INDEX IF EXISTS idx_tasks_linux_machine_latest;
DROP INDEX IF EXISTS idx_tasks_linux_renew_due;
DELETE FROM schema_version WHERE version = '573';
COMMIT;
