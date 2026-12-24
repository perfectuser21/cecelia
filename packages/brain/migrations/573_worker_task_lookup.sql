SET LOCAL lock_timeout = '3s';

CREATE INDEX idx_tasks_linux_renew_due ON tasks
  ((COALESCE(payload->'linux_onboarding'->>'identity_checked_at', '')))
  WHERE status = 'completed'
    AND payload->'linux_onboarding'->>'phase' = 'active'
    AND result->>'actor' = 'linux-pool-onboarding';

CREATE INDEX idx_tasks_linux_machine_latest ON tasks
  ((payload->'linux_onboarding'->>'machine_registry_id'), created_at DESC, id DESC)
  WHERE payload->'linux_onboarding'->>'machine_registry_id' IS NOT NULL;

CREATE INDEX idx_tasks_node_unreconciled ON tasks (created_at)
  WHERE payload->'node_onboarding' IS NOT NULL
    AND COALESCE(payload->'node_onboarding'->>'reconciled', 'false') = 'false'
    AND status IN ('completed', 'completed_no_pr', 'failed', 'cancelled');

CREATE INDEX idx_tasks_project_sequence ON tasks (project_id, sequence_no, created_at)
  WHERE project_id IS NOT NULL;
