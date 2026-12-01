BEGIN;

CREATE TABLE IF NOT EXISTS audio_source_plans (
  request_id uuid PRIMARY KEY,
  scope_key text NOT NULL UNIQUE CHECK (scope_key = 'toonflow-audio'),
  state text NOT NULL DEFAULT 'planned' CHECK (state = 'planned'),
  plan_sha256 text NOT NULL CHECK (plan_sha256 ~ '^[a-f0-9]{64}$'),
  plan jsonb NOT NULL CHECK (
    jsonb_typeof(plan) = 'object'
    AND plan->>'request_id' IS NOT DISTINCT FROM request_id::text
    AND plan->>'scope_key' IS NOT DISTINCT FROM scope_key
    AND NOT (plan ?| ARRAY['state', 'assertion', 'activation', 'verdict'])
  ),
  registered_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

COMMENT ON TABLE audio_source_plans IS '固定的音轨独立来源计划回执，仅记录 planned，不进入实现、执行、回归或影响范围投影。';

CREATE OR REPLACE FUNCTION audio_source_plans_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audio_source_plans is append-only' USING ERRCODE='55000';
END;
$$;

DROP TRIGGER IF EXISTS audio_source_plans_immutable ON audio_source_plans;
CREATE TRIGGER audio_source_plans_immutable
  BEFORE UPDATE OR DELETE OR TRUNCATE ON audio_source_plans
  FOR EACH STATEMENT EXECUTE FUNCTION audio_source_plans_append_only();

INSERT INTO schema_version (version, description, applied_at)
VALUES ('564', 'Toonflow 音轨独立来源 planned 回执', now()) ON CONFLICT (version) DO NOTHING;

COMMIT;
