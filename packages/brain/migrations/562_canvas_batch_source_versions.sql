BEGIN;

ALTER TABLE canvas_batch_source_slices
  ADD COLUMN source_version smallint NOT NULL DEFAULT 1 CHECK (source_version IN (1, 2));

ALTER TABLE activity_cells
  ADD COLUMN assertion_source_commit text CHECK (assertion_source_commit ~ '^[a-f0-9]{40}$');

UPDATE activity_cells c
   SET assertion_source_commit = s.source_revision
  FROM canvas_batch_source_slices s
 WHERE c.id = s.assertion_cell_id;

CREATE OR REPLACE FUNCTION bump_journey_assertion_revision()
RETURNS trigger AS $$
BEGIN
  IF ROW(NEW.assertion_ref, NEW.cell_kind, NEW.cell_key, NEW.feature_id, NEW.na_reason, NEW.assertion_source_commit)
     IS DISTINCT FROM
     ROW(OLD.assertion_ref, OLD.cell_kind, OLD.cell_key, OLD.feature_id, OLD.na_reason, OLD.assertion_source_commit) THEN
    NEW.assertion_revision := OLD.assertion_revision + 1;
  ELSE
    NEW.assertion_revision := OLD.assertion_revision;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TABLE canvas_batch_source_transitions (
  request_id uuid PRIMARY KEY,
  scope_key text NOT NULL UNIQUE REFERENCES canvas_batch_source_slices(scope_key),
  previous_binding jsonb NOT NULL,
  current_binding jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE FUNCTION reject_canvas_source_transition_mutation()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'canvas_batch_source_transitions_append_only';
END;
$$;

CREATE TRIGGER canvas_batch_source_transitions_immutable
BEFORE UPDATE OR DELETE ON canvas_batch_source_transitions
FOR EACH ROW EXECUTE FUNCTION reject_canvas_source_transition_mutation();

CREATE UNIQUE INDEX work_routing_receipts_canvas_migration_request
  ON work_routing_receipts ((evidence->'canvas_source_migration'->>'request_id'))
  WHERE evidence ? 'canvas_source_migration';

INSERT INTO schema_version (version, description)
VALUES ('562', 'Canvas 固定来源前滚版本与历史')
ON CONFLICT (version) DO NOTHING;

COMMIT;
