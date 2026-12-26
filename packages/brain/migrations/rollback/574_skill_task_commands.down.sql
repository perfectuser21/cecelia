BEGIN;
SET LOCAL lock_timeout = '3s';
UPDATE skill_registry SET task_types = array_remove(task_types, 'architecture_scan')
 WHERE name = 'architect' AND task_dispatch_commands->>'architecture_scan' = '/architect scan';
UPDATE skill_registry SET task_types = array_remove(task_types, 'knowledge')
 WHERE name = 'knowledge' AND dispatch_command = '/knowledge';
UPDATE skill_registry SET task_types = array_remove(task_types, 'arch_review')
 WHERE name = 'arch-review' AND dispatch_command = '/arch-review review';
ALTER TABLE skill_registry DROP COLUMN IF EXISTS task_dispatch_commands;
DELETE FROM schema_version WHERE version = '574';
COMMIT;
