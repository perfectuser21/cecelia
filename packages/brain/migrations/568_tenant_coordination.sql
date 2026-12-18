BEGIN;
CREATE TABLE IF NOT EXISTS tenant_coordination (
  tenant_id text NOT NULL,
  request_id uuid NOT NULL,
  org_digest text NOT NULL,
  department text NOT NULL,
  goal text NOT NULL,
  phase text NOT NULL CHECK (phase IN ('manager','head','work','review','report','done','escalated')),
  version integer NOT NULL DEFAULT 1,
  workflow text,
  revisions integer NOT NULL DEFAULT 0,
  paused boolean NOT NULL DEFAULT false,
  reason text,
  task_id uuid UNIQUE REFERENCES tasks(id),
  history jsonb NOT NULL DEFAULT '[]',
  due_at timestamptz NOT NULL,
  checked_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(tenant_id, request_id)
);
CREATE INDEX IF NOT EXISTS tenant_coordination_due ON tenant_coordination(tenant_id,checked_at)
  WHERE NOT paused AND phase NOT IN ('done','escalated');
INSERT INTO schema_version(version,description,applied_at)
VALUES ('568','企业经营交接及待复核记录',now()) ON CONFLICT (version) DO NOTHING;
COMMIT;
