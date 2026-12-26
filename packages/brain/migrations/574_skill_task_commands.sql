SET LOCAL lock_timeout = '3s';

-- 同一技能可承担多个子命令。命令与 task_types 同属派发配置，不能放入技能接口可写的 metadata。
ALTER TABLE skill_registry ADD COLUMN IF NOT EXISTS task_dispatch_commands JSONB NOT NULL DEFAULT '{}';

INSERT INTO skill_registry (name, task_types, dispatch_command, task_dispatch_commands)
SELECT name, ARRAY[task_type], cmd, overrides
FROM (VALUES
  ('knowledge', 'knowledge', '/knowledge', '{}'::jsonb),
  ('arch-review', 'arch_review', '/arch-review review', '{}'::jsonb),
  ('architect', 'architecture_scan', '/architect', '{"architecture_scan":"/architect scan"}'::jsonb)
) AS seed(name, task_type, cmd, overrides)
WHERE NOT EXISTS (
  SELECT 1 FROM skill_registry WHERE task_type = ANY(task_types)
)
ON CONFLICT (name) DO UPDATE SET
  task_types = skill_registry.task_types || EXCLUDED.task_types,
  dispatch_command = COALESCE(skill_registry.dispatch_command, EXCLUDED.dispatch_command),
  task_dispatch_commands = EXCLUDED.task_dispatch_commands || skill_registry.task_dispatch_commands;
