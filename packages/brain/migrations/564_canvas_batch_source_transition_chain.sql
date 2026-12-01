BEGIN;

ALTER TABLE canvas_batch_source_slices
  DROP CONSTRAINT canvas_batch_source_slices_source_version_check,
  ADD CONSTRAINT canvas_batch_source_slices_source_version_check CHECK (source_version IN (1, 2, 3));

ALTER TABLE canvas_batch_source_transitions
  DROP CONSTRAINT canvas_batch_source_transitions_scope_key_key,
  ADD CONSTRAINT canvas_batch_source_transitions_allowed_edge CHECK (COALESCE(
    (previous_binding->'source_version' = '1'::jsonb AND current_binding->'source_version' = '2'::jsonb)
    OR
    (previous_binding->'source_version' = '2'::jsonb AND current_binding->'source_version' = '3'::jsonb),
    false
  ));

CREATE UNIQUE INDEX canvas_batch_source_transitions_scope_edge ON canvas_batch_source_transitions
  (scope_key, ((current_binding->>'source_version')::smallint));

CREATE FUNCTION require_canvas_source_transition_predecessor()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM canvas_batch_source_transitions predecessor
     WHERE predecessor.scope_key = NEW.scope_key
       AND predecessor.current_binding->'source_version' = NEW.previous_binding->'source_version'
       AND predecessor.current_binding->>'source_revision' = NEW.previous_binding->>'source_revision'
       AND predecessor.current_binding->>'source_tree' = NEW.previous_binding->>'source_tree'
       AND predecessor.current_binding->>'policy_sha256' = NEW.previous_binding->>'policy_sha256'
  ) THEN
    RAISE EXCEPTION 'canvas_batch_source_transition_predecessor_required' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER canvas_batch_source_transitions_require_predecessor
BEFORE INSERT ON canvas_batch_source_transitions
FOR EACH ROW WHEN (NEW.current_binding->'source_version' = '3'::jsonb)
EXECUTE FUNCTION require_canvas_source_transition_predecessor();

INSERT INTO schema_version (version, description)
VALUES ('564', 'Canvas 固定来源 v3 与逐代前滚历史')
ON CONFLICT (version) DO NOTHING;

COMMIT;
