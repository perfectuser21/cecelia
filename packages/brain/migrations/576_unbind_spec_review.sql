-- #7452 已退役 spec_review。只解除迁移 470 留下的原始单一绑定。
-- migrate.js 在同一事务登记版本。记录实际变动的行，避免回退时凭空恢复绑定。
WITH unbound AS (
  UPDATE skill_registry
     SET task_types = '{}'::text[]
   WHERE name = 'spec-review'
     AND task_types = ARRAY['spec_review']
     AND dispatch_command = '/spec-review'
     AND task_dispatch_commands = '{}'::jsonb
     AND NOT EXISTS (SELECT 1 FROM schema_version WHERE version = '576')
  RETURNING id
)
INSERT INTO schema_version (version, description)
SELECT '576', 'unbind_spec_review:' || id::text FROM unbound;
