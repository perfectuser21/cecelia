SET LOCAL lock_timeout = '3s';

CREATE TABLE IF NOT EXISTS mcp_event_subscriptions (
  id TEXT PRIMARY KEY CHECK (id ~ '^sub_[0-9a-f]{40}$'),
  owner_principal TEXT NOT NULL,
  area_id UUID NOT NULL REFERENCES areas(id),
  project_id UUID NOT NULL REFERENCES projects(id),
  task_id UUID REFERENCES tasks(id),
  event_name TEXT NOT NULL CHECK (event_name IN ('task.blocked','task.result_ready','task.decision_required')),
  arguments JSONB NOT NULL,
  url TEXT NOT NULL,
  encrypted_secret TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  verified_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS mcp_events (
  id TEXT PRIMARY KEY CHECK (id ~ '^evt_[0-9a-f]{40}$'),
  event_name TEXT NOT NULL CHECK (event_name IN ('task.blocked','task.result_ready','task.decision_required')),
  project_id UUID NOT NULL REFERENCES projects(id),
  task_id UUID NOT NULL REFERENCES tasks(id),
  data JSONB NOT NULL,
  source_revision TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS mcp_event_callback_verifications (
  owner_principal TEXT NOT NULL,
  url TEXT NOT NULL,
  verified_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY(owner_principal,url)
);

CREATE TABLE IF NOT EXISTS mcp_event_delivery_attempts (
  subscription_id TEXT NOT NULL REFERENCES mcp_event_subscriptions(id),
  event_id TEXT NOT NULL REFERENCES mcp_events(id),
  status TEXT NOT NULL CHECK (status IN ('pending','retry','delivering','accepted','failed')),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count BETWEEN 0 AND 5),
  next_attempt_at TIMESTAMPTZ,
  http_status INTEGER,
  last_error_code TEXT,
  accepted_at TIMESTAMPTZ,
  lease_until TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY(subscription_id,event_id)
);

CREATE INDEX IF NOT EXISTS idx_mcp_delivery_due ON mcp_event_delivery_attempts(next_attempt_at) WHERE status IN ('pending','retry');

CREATE OR REPLACE FUNCTION task_result_is_readable(task_status TEXT, task_result JSONB) RETURNS BOOLEAN
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT task_status IN ('completed','completed_no_pr') OR (
    jsonb_typeof(task_result) = 'object' AND COALESCE((
      NULLIF(BTRIM(task_result->>'summary'),'') IS NOT NULL
      OR task_result->>'status' IN ('completed','success','failed')
      OR COALESCE(jsonb_typeof(task_result->'handoff') = 'object' AND task_result->'handoff' <> '{}'::jsonb,FALSE)
      OR COALESCE(jsonb_typeof(task_result->'ship_candidate') = 'object' AND task_result->'ship_candidate' <> '{}'::jsonb,FALSE)
      OR COALESCE(jsonb_typeof(task_result->'ship_terminal') = 'object' AND task_result->'ship_terminal' <> '{}'::jsonb,FALSE)
      OR COALESCE(jsonb_typeof(task_result->'director_delivery') = 'object' AND task_result->'director_delivery' <> '{}'::jsonb,FALSE)
      OR COALESCE(jsonb_typeof(task_result->'foundation_reconciliation') = 'object' AND task_result->'foundation_reconciliation' <> '{}'::jsonb,FALSE)
      OR NULLIF(task_result#>>'{merge,merged_at}','') IS NOT NULL
    ),FALSE)
  )
$$;

CREATE OR REPLACE FUNCTION record_task_mcp_event() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE ev_name TEXT; event_data JSONB; event_id TEXT; revision TEXT;
BEGIN
  IF NEW.project_id IS NULL THEN RETURN NEW; END IF;
  IF NEW.status IS DISTINCT FROM OLD.status AND NEW.status = 'blocked' AND NEW.blocked_reason = 'owner_decision' THEN
    ev_name := 'task.decision_required'; event_data := jsonb_build_object('project_id',NEW.project_id,'task_id',NEW.id,'reason_code','owner_decision');
  ELSIF NEW.status IS DISTINCT FROM OLD.status AND NEW.status = 'blocked' THEN
    ev_name := 'task.blocked'; event_data := jsonb_build_object('project_id',NEW.project_id,'task_id',NEW.id,'reason_code',COALESCE(NEW.blocked_reason,NEW.error_message,'blocked'));
  ELSIF NEW.status IS DISTINCT FROM OLD.status AND NEW.status IN ('completed','completed_no_pr') THEN
    ev_name := 'task.result_ready'; event_data := jsonb_build_object('project_id',NEW.project_id,'task_id',NEW.id,'result_state','completed','acceptance',CASE WHEN NEW.pr_merged_at IS NOT NULL OR NULLIF(NEW.result#>>'{merge,merged_at}','') IS NOT NULL OR NULLIF(NEW.result#>>'{ship_terminal,merge_sha}','') IS NOT NULL THEN 'code_merged' ELSE 'runtime_accepted' END);
  ELSIF NEW.result IS DISTINCT FROM OLD.result AND task_result_is_readable(NEW.status,NEW.result)
        AND NOT task_result_is_readable(OLD.status,OLD.result) THEN
    ev_name := 'task.result_ready'; event_data := jsonb_build_object('project_id',NEW.project_id,'task_id',NEW.id,'result_state','readable','acceptance',CASE WHEN NEW.pr_merged_at IS NOT NULL OR NULLIF(NEW.result#>>'{merge,merged_at}','') IS NOT NULL OR NULLIF(NEW.result#>>'{ship_terminal,merge_sha}','') IS NOT NULL THEN 'code_merged' ELSE 'runtime_accepted' END);
  ELSE RETURN NEW;
  END IF;
  revision := NEW.updated_at::text || ':' || NEW.status;
  event_id := 'evt_' || substr(encode(digest(ev_name || ':' || NEW.id::text || ':' || revision,'sha256'),'hex'),1,40);
  INSERT INTO mcp_events(id,event_name,project_id,task_id,data,source_revision) VALUES(event_id,ev_name,NEW.project_id,NEW.id,event_data,revision) ON CONFLICT DO NOTHING;
  INSERT INTO mcp_event_delivery_attempts(subscription_id,event_id,status,next_attempt_at)
    SELECT id,event_id,'pending',NOW() FROM mcp_event_subscriptions WHERE event_name=ev_name AND project_id=NEW.project_id AND (task_id IS NULL OR task_id=NEW.id) AND revoked_at IS NULL AND expires_at>NOW() ON CONFLICT DO NOTHING;
  PERFORM pg_notify('mcp_event_ready',event_id);
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_record_task_mcp_event ON tasks;
CREATE TRIGGER trg_record_task_mcp_event AFTER UPDATE OF status,result,pr_merged_at ON tasks FOR EACH ROW EXECUTE FUNCTION record_task_mcp_event();

CREATE OR REPLACE FUNCTION record_pending_action_mcp_event() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE task_uuid UUID; project_uuid UUID; event_id TEXT; revision TEXT; event_data JSONB;
BEGIN
  IF NEW.status <> 'pending_approval' OR (TG_OP='UPDATE' AND NEW.status IS NOT DISTINCT FROM OLD.status) THEN RETURN NEW; END IF;
  BEGIN task_uuid := COALESCE(NEW.params->>'task_id',NEW.context->>'task_id')::uuid; EXCEPTION WHEN invalid_text_representation THEN RETURN NEW; END;
  IF task_uuid IS NULL THEN RETURN NEW; END IF;
  SELECT project_id INTO project_uuid FROM tasks WHERE id=task_uuid;
  IF project_uuid IS NULL THEN RETURN NEW; END IF;
  revision := NEW.id::text || ':' || NEW.created_at::text || ':' || NEW.status;
  event_id := 'evt_' || substr(encode(digest('task.decision_required:' || task_uuid::text || ':' || revision,'sha256'),'hex'),1,40);
  event_data := jsonb_build_object('project_id',project_uuid,'task_id',task_uuid,'reason_code',COALESCE(NULLIF(NEW.action_type,''),'owner_decision'));
  INSERT INTO mcp_events(id,event_name,project_id,task_id,data,source_revision)
    VALUES(event_id,'task.decision_required',project_uuid,task_uuid,event_data,revision) ON CONFLICT DO NOTHING;
  INSERT INTO mcp_event_delivery_attempts(subscription_id,event_id,status,next_attempt_at)
    SELECT id,event_id,'pending',NOW() FROM mcp_event_subscriptions WHERE event_name='task.decision_required' AND project_id=project_uuid
      AND (task_id IS NULL OR task_id=task_uuid) AND revoked_at IS NULL AND expires_at>NOW() ON CONFLICT DO NOTHING;
  PERFORM pg_notify('mcp_event_ready',event_id);
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_record_pending_action_mcp_event ON pending_actions;
CREATE TRIGGER trg_record_pending_action_mcp_event AFTER INSERT OR UPDATE OF status ON pending_actions
  FOR EACH ROW EXECUTE FUNCTION record_pending_action_mcp_event();
