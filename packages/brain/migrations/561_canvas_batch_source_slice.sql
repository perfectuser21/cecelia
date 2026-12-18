CREATE TABLE canvas_batch_source_slices (
  scope_key text PRIMARY KEY,
  repo text NOT NULL UNIQUE,
  source_repo text NOT NULL,
  source_revision text NOT NULL CHECK (source_revision ~ '^[a-f0-9]{40}$'),
  policy_sha256 text NOT NULL CHECK (policy_sha256 ~ '^[a-f0-9]{64}$'),
  manifest_version_id uuid NOT NULL REFERENCES map_manifest_versions(id),
  projection_digest text NOT NULL CHECK (projection_digest ~ '^[a-f0-9]{64}$'),
  activity_ref_id uuid NOT NULL REFERENCES workflow_activity_refs(id),
  step_id uuid NOT NULL REFERENCES steps(id),
  assertion_cell_id uuid NOT NULL REFERENCES activity_cells(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (scope_key, repo) REFERENCES map_scope_repositories(scope_key, repo)
);

INSERT INTO schema_version (version, description)
VALUES ('561', 'Canvas 批量混剪固定源码切片登记证据')
ON CONFLICT (version) DO NOTHING;
