BEGIN;

SELECT pg_advisory_xact_lock(hashtextextended('harness_attempt_machine:us-mac-m4', 0));

WITH own_grants AS (
  SELECT g.id
  FROM execution_grants g
  JOIN execution_node_versions v ON v.id = g.node_version_id
  WHERE v.machine_registry_id = 'ed3555dc-4777-446c-bdf0-d928d6a08ef1'
    AND g.provenance = 'toonflow_managed_coding_rollout'
    AND g.surface = 'harness' AND g.provider = 'codex' AND g.account_id = 'team6'
    AND g.repo_scope = ARRAY['perfectuser21/zenithjoy-toonflow']
    AND g.profile_id IN ('managed-coding-toonflow', 'managed-coding-toonflow-qa')
)
UPDATE execution_grants g SET state = 'revoked'
FROM execution_node_versions v
WHERE v.id = g.node_version_id
  AND v.machine_registry_id = 'ed3555dc-4777-446c-bdf0-d928d6a08ef1'
  AND g.surface = 'harness' AND g.provider = 'codex' AND g.account_id = 'team6'
  AND g.repo_scope = ARRAY['perfectuser21/zenithjoy-toonflow']
  AND g.profile_id IN ('managed-coding-toonflow', 'managed-coding-toonflow-qa')
  AND g.state <> 'revoked'
  AND EXISTS (SELECT 1 FROM own_grants grant_root
              WHERE g.id = grant_root.id OR g.provenance = 'baseline_clone/v1:' || grant_root.id::text);

DELETE FROM schema_version WHERE version = '567';

COMMIT;
