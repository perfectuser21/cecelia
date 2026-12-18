BEGIN;

-- 停采后不再有新快照触发缺席清理。保留最后采集的 enabled、运行历史和关联。
UPDATE ops_agents
SET status = 'offline', updated_at = NOW()
WHERE source = 'openclaw' AND status = 'active';

UPDATE ops_schedule_entries
SET active = FALSE, updated_at = NOW()
WHERE source = 'openclaw' AND active = TRUE;

INSERT INTO schema_version (version, description, applied_at)
VALUES ('569', '退役 OpenClaw 代理和排程快照', NOW())
ON CONFLICT (version) DO NOTHING;

COMMIT;
