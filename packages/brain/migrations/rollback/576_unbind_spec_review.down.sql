-- 原本未变动的库只有 migrate.js 写入的默认描述。被人工修改的行保留现场。
DO $$
DECLARE
  receipt text;
BEGIN
  SELECT description INTO receipt FROM schema_version WHERE version = '576' FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;

  IF receipt IS DISTINCT FROM 'unbind_spec_review' THEN
    UPDATE skill_registry
       SET task_types = ARRAY['spec_review']
     WHERE name = 'spec-review'
       AND receipt = 'unbind_spec_review:' || id::text
       AND task_types = '{}'::text[]
       AND dispatch_command = '/spec-review'
       AND task_dispatch_commands = '{}'::jsonb
       AND NOT EXISTS (SELECT 1 FROM skill_registry WHERE 'spec_review' = ANY(task_types));
    IF NOT FOUND THEN
      RAISE EXCEPTION 'spec_review 绑定或迁移凭据已变化，拒绝回退';
    END IF;
  END IF;

  DELETE FROM schema_version WHERE version = '576';
END $$;
