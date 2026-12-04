BEGIN;

-- 日常开发使用独立仓库授权。旧试点与独立 QA 配置不能启动开发。
INSERT INTO execution_grants (node_version_id, surface, provider, account_id, repo_scope,
                              profile_id, provenance, state, expires_at)
SELECT v.id, g.surface, g.provider, g.account_id, ARRAY['perfectuser21/zenithjoy-workspace'],
       'managed-coding-workspace', 'workspace_managed_coding_rollout', 'active', g.expires_at
FROM execution_nodes n
JOIN execution_node_versions v ON v.id = n.current_version_id
JOIN system_registry r ON r.id = n.machine_registry_id
JOIN execution_grants g ON g.node_version_id = v.id
WHERE n.canonical_id = 'us-mac-m4'
  AND n.machine_registry_id = 'ed3555dc-4777-446c-bdf0-d928d6a08ef1'
  AND v.platform = 'darwin' AND v.state = 'active' AND r.type = 'machine' AND r.status = 'active'
  AND g.surface = 'harness' AND g.provider = 'codex' AND g.account_id = 'team6'
  AND g.profile_id = 'managed-coding' AND g.repo_scope = ARRAY['perfectuser21/cecelia']
  AND g.evidence_task_id IS NULL AND g.state = 'active'
  AND (g.expires_at IS NULL OR g.expires_at > clock_timestamp())
ON CONFLICT (node_version_id, surface, provider, account_id, repo_scope, profile_id) DO NOTHING;

INSERT INTO schema_version (version, description, applied_at)
VALUES ('566', 'Workspace 日常受管编码专用仓库授权', now()) ON CONFLICT (version) DO NOTHING;

COMMIT;
