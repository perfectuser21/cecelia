BEGIN;

-- 已上线的 Mac Worker 仅登记 team6 和 Cecelia 仓库。
-- 账号供受管编码入口独占使用，现有通用 Harness 授权不变。
INSERT INTO execution_grants (node_version_id, surface, provider, account_id, repo_scope, profile_id, provenance, state)
SELECT v.id, 'harness', 'codex', 'team6', ARRAY['perfectuser21/cecelia'], 'managed-coding', 'managed_coding_rollout', 'active'
FROM execution_nodes n
JOIN execution_node_versions v ON v.id = n.current_version_id
JOIN system_registry r ON r.id = n.machine_registry_id
WHERE n.canonical_id = 'us-mac-m4'
  AND n.machine_registry_id = 'ed3555dc-4777-446c-bdf0-d928d6a08ef1'
  AND v.identity_mode = 'legacy-v1' AND v.state = 'active'
  AND r.type = 'machine' AND r.status = 'active'
ON CONFLICT (node_version_id, surface, provider, account_id, repo_scope, profile_id) DO NOTHING;

INSERT INTO schema_version (version, description, applied_at)
VALUES ('563', '受管编码专用账号与仓库授权', now()) ON CONFLICT (version) DO NOTHING;

COMMIT;
