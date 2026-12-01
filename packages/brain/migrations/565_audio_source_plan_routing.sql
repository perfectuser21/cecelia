BEGIN;

ALTER TABLE work_routing_receipts
  ADD COLUMN audio_source_plan_id uuid REFERENCES audio_source_plans(request_id);

CREATE UNIQUE INDEX uq_work_routing_audio_source_plan
  ON work_routing_receipts (audio_source_plan_id) WHERE audio_source_plan_id IS NOT NULL;

ALTER TABLE work_routing_receipts
  DROP CONSTRAINT work_routing_receipts_map_scope_validation_version_check,
  ADD CONSTRAINT work_routing_receipts_map_scope_validation_version_check CHECK (
    CASE WHEN audio_source_plan_id IS NOT NULL THEN
      map_scope_validation_version IS NOT DISTINCT FROM 'audio-source-planned-v1'
      AND source = 'api' AND work_kind = 'coding_mutation'
      AND canonical_task_type = 'dev' AND pipeline = 'headed_development'
      AND orchestrator = 'headed-session' AND impact_contract_required
      AND change_kind IS NOT DISTINCT FROM 'capability_change'
      AND execution_profile_override IS NULL AND direct_contract_seed IS NULL
      AND repo IS NOT DISTINCT FROM 'perfectuser21/zenithjoy-toonflow'
      AND map_scope = '["video_editing"]'::jsonb
      AND anchor_generation = 1 AND supersedes_receipt_id IS NULL
      AND COALESCE(evidence->>'branch' ~ '^cp-[a-zA-Z0-9]', false)
      AND evidence->>'base_sha' IS NOT DISTINCT FROM '3d78ec80b2810be4bf32fb23e9279b3944066828'
      AND NOT (evidence ? 'canvas_source_slice')
    ELSE
      NOT (evidence ? 'audio_source_plan')
      AND map_scope_validation_version IS DISTINCT FROM 'audio-source-planned-v1'
      AND (work_kind <> 'coding_mutation'
        OR map_scope_validation_version IS NOT DISTINCT FROM 'active-business-node-v1')
    END
  ) NOT VALID;

CREATE FUNCTION guard_audio_source_plan_routing_receipt() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.audio_source_plan_id IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM work_routing_receipts WHERE task_id=NEW.task_id)
       OR NOT EXISTS (
         SELECT 1 FROM audio_source_plans p
         JOIN tasks t ON t.id=NEW.task_id AND t.project_id=(p.plan->'product'->>'project_id')::uuid
         WHERE p.request_id=NEW.audio_source_plan_id
           AND t.task_type='dev' AND t.status='queued' AND t.claimed_by IS NULL AND t.claimed_at IS NULL
           AND t.executor_kind='headed-session'
           AND NEW.evidence->'audio_source_plan' = jsonb_build_object(
             'request_id', p.request_id, 'plan_sha256', p.plan_sha256
           )
       ) THEN
      RAISE EXCEPTION 'audio_source_plan_route_mismatch' USING ERRCODE='23514';
    END IF;
  ELSIF EXISTS (
    SELECT 1 FROM work_routing_receipts
    WHERE (task_id=NEW.task_id OR id=NEW.supersedes_receipt_id) AND audio_source_plan_id IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'audio_source_plan_route_immutable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER audio_source_plan_routing_receipt_guard
  BEFORE INSERT ON work_routing_receipts FOR EACH ROW EXECUTE FUNCTION guard_audio_source_plan_routing_receipt();

CREATE FUNCTION guard_audio_source_plan_task_projection() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  planned_evidence jsonb;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (OLD.payload ? 'audio_source_plan') OR (NEW.payload ? 'audio_source_plan') THEN
      SELECT evidence INTO planned_evidence
      FROM work_routing_receipts WHERE task_id=NEW.id AND audio_source_plan_id IS NOT NULL;
    END IF;
  END IF;

  IF planned_evidence IS NULL THEN
    IF NEW.payload ? 'audio_source_plan' THEN
      RAISE EXCEPTION 'audio_source_plan_route_required' USING ERRCODE='23514';
    END IF;
  ELSIF NEW.status NOT IN ('queued','in_progress')
     OR (NEW.status = 'queued' AND (NEW.claimed_by IS NOT NULL OR NEW.claimed_at IS NOT NULL)) THEN
    RAISE EXCEPTION 'audio_source_plan_status_unsupported' USING ERRCODE='23514';
  ELSIF NEW.payload ?| ARRAY['commander_protocol', 'foundation_request', 'headed_takeover']
     OR NEW.payload->'audio_source_plan' IS DISTINCT FROM planned_evidence->'audio_source_plan'
     OR NEW.payload->>'base_sha' IS DISTINCT FROM planned_evidence->>'base_sha'
     OR NEW.payload->>'branch' IS DISTINCT FROM planned_evidence->>'branch'
     OR NEW.payload->>'headed_manual' IS DISTINCT FROM 'true'
     OR NEW.payload->>'orchestrator' IS DISTINCT FROM 'headed-session'
     OR NEW.title IS DISTINCT FROM OLD.title OR NEW.goal_id IS DISTINCT FROM OLD.goal_id
     OR NEW.project_id IS DISTINCT FROM 'ef2f820d-c869-42b9-adbf-fbea9598313a'::uuid
     OR NEW.executor_kind IS DISTINCT FROM 'headed-session'
     OR (NEW.claimed_by IS NOT NULL AND NEW.claimed_by <> 'openmausbot-zenithjoy-product-rd-audio-8fbf39eb')
     OR (NEW.status = 'in_progress' AND (NEW.claimed_by IS NULL OR NEW.claimed_at IS NULL)) THEN
    RAISE EXCEPTION 'audio_source_plan_task_projection_immutable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER audio_source_plan_task_projection_guard
  BEFORE INSERT OR UPDATE OF payload, title, goal_id, project_id, executor_kind, claimed_by, claimed_at, status ON tasks
  FOR EACH ROW EXECUTE FUNCTION guard_audio_source_plan_task_projection();

INSERT INTO schema_version (version, description, applied_at)
VALUES ('565', 'Toonflow 音轨计划绑定唯一有头任务路由', now()) ON CONFLICT (version) DO NOTHING;

COMMIT;
