BEGIN;

-- 登记的红到绿验收只授予一个任务，期限随正式迁移开始计算。
INSERT INTO execution_grants (node_version_id, surface, provider, account_id, repo_scope,
                              profile_id, provenance, evidence_task_id, state, expires_at)
SELECT v.id, g.surface, g.provider, g.account_id, ARRAY['perfectuser21/zenithjoy-workspace'],
       g.profile_id, 'workspace_managed_recovery_pilot', t.id, 'active',
       LEAST(g.expires_at, clock_timestamp() + interval '4 hours')
FROM execution_nodes n
JOIN execution_node_versions v ON v.id = n.current_version_id
JOIN system_registry r ON r.id = n.machine_registry_id
JOIN execution_grants g ON g.node_version_id = v.id
JOIN tasks t ON t.id = '15931ded-fb89-4954-a841-699503755420'
WHERE n.canonical_id = 'us-mac-m4'
  AND n.machine_registry_id = 'ed3555dc-4777-446c-bdf0-d928d6a08ef1'
  AND v.state = 'active' AND r.type = 'machine' AND r.status = 'active'
  AND g.surface = 'harness' AND g.provider = 'codex' AND g.account_id = 'team6'
  AND g.profile_id = 'managed-coding' AND g.repo_scope = ARRAY['perfectuser21/cecelia']
  AND g.state = 'active' AND (g.expires_at IS NULL OR g.expires_at > clock_timestamp())
  AND t.status = 'blocked' AND t.task_type = 'codex_dev'
  AND t.payload->>'repo' = 'zenithjoy-workspace'
  AND t.payload->>'branch' = 'cp-12032032-workspace-real-ci-recovery'
ON CONFLICT (node_version_id, surface, provider, account_id, repo_scope, profile_id) DO NOTHING;

INSERT INTO schema_version (version, description, applied_at)
VALUES ('565', 'Workspace 单任务受管失败续跑试点授权', now()) ON CONFLICT (version) DO NOTHING;

COMMIT;
