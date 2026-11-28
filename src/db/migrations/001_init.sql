-- Job queue (leases, fencing, backoff, dead-letter).
CREATE TABLE jobs (
  id bigserial PRIMARY KEY,
  kind text NOT NULL,
  payload jsonb NOT NULL,
  idempotency_key text NOT NULL UNIQUE,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'dead')),
  attempts int NOT NULL DEFAULT 0,
  max_attempts int NOT NULL,
  run_at timestamptz NOT NULL DEFAULT now(),
  locked_by text,
  lease_until timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX jobs_ready ON jobs (run_at, id) WHERE status = 'queued';

-- One row per import request. phase + page is the resume checkpoint.
CREATE TABLE imports (
  id uuid PRIMARY KEY,
  repo text NOT NULL,
  workspace_slug text NOT NULL,
  project_id text NOT NULL,
  dry_run boolean NOT NULL,
  options jsonb NOT NULL,
  status text NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled')),
  phase text NOT NULL DEFAULT 'labels' CHECK (phase IN ('labels', 'issues', 'comments', 'done')),
  page int NOT NULL DEFAULT 1,
  skipped jsonb NOT NULL DEFAULT '{}',
  dry_counts jsonb NOT NULL DEFAULT '{}',
  unmapped_users jsonb NOT NULL DEFAULT '[]',
  error text,
  cancel_requested boolean NOT NULL DEFAULT false,
  actor text NOT NULL,
  idempotency_key text NOT NULL UNIQUE,
  resumes int NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  finished_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);
-- Two real imports into the same project would race on the id map.
CREATE UNIQUE INDEX one_active_import ON imports (workspace_slug, project_id) WHERE status IN ('queued', 'running') AND NOT dry_run;

-- GitHub id -> Plane id per target project. The source of truth for "never duplicate".
-- state=pending means a create was sent but its result was not recorded (crash window).
CREATE TABLE id_map (
  target text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('label', 'issue', 'comment', 'link')),
  source_id text NOT NULL,
  source_ref text,
  plane_id text,
  source_updated_at timestamptz,
  state text NOT NULL CHECK (state IN ('pending', 'done')),
  created_import_id uuid NOT NULL,
  last_import_id uuid NOT NULL,
  last_outcome text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (target, kind, source_id)
);
CREATE INDEX id_map_ref ON id_map (target, kind, source_ref);
CREATE INDEX id_map_import ON id_map (last_import_id);

-- ETag of each fully processed GitHub page, so unchanged pages cost a free 304 on re-runs.
CREATE TABLE page_etags (
  target text NOT NULL,
  repo text NOT NULL,
  endpoint text NOT NULL,
  page int NOT NULL,
  etag text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (target, repo, endpoint, page)
);

-- Items Plane rejected (4xx). The import continues; these are reported, not silently dropped.
CREATE TABLE import_failures (
  import_id uuid NOT NULL,
  kind text NOT NULL,
  source_id text NOT NULL,
  source_ref text,
  error text NOT NULL,
  at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (import_id, kind, source_id)
);

CREATE TABLE audit_log (
  id bigserial PRIMARY KEY,
  import_id uuid,
  action text NOT NULL,
  actor text NOT NULL,
  detail jsonb NOT NULL DEFAULT '{}',
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_import ON audit_log (import_id, id);

-- Sandbox GitHub repository (sandbox mode only).
CREATE TABLE sbx_gh_labels (id bigint PRIMARY KEY, repo text NOT NULL, name text NOT NULL, color text NOT NULL, description text);
CREATE TABLE sbx_gh_issues (
  id bigint PRIMARY KEY, repo text NOT NULL, number int NOT NULL, title text NOT NULL, body text,
  state text NOT NULL, state_reason text, user_login text NOT NULL, assignees text[] NOT NULL DEFAULT '{}',
  labels text[] NOT NULL DEFAULT '{}', is_pr boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL, closed_at timestamptz,
  UNIQUE (repo, number)
);
CREATE TABLE sbx_gh_comments (
  id bigint PRIMARY KEY, repo text NOT NULL, issue_number int NOT NULL, user_login text NOT NULL, body text NOT NULL,
  created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL
);

-- Sandbox Plane workspace (sandbox mode only).
CREATE TABLE sbx_plane_members (workspace_slug text NOT NULL, id text NOT NULL, email text NOT NULL, display_name text NOT NULL, PRIMARY KEY (workspace_slug, id));
CREATE TABLE sbx_plane_states (id text PRIMARY KEY, project_id text NOT NULL, name text NOT NULL, grp text NOT NULL, is_default boolean NOT NULL DEFAULT false);
CREATE TABLE sbx_plane_labels (id text PRIMARY KEY, project_id text NOT NULL, name text NOT NULL, color text, external_id text, external_source text);
CREATE UNIQUE INDEX sbx_plane_labels_name ON sbx_plane_labels (project_id, lower(name));
CREATE TABLE sbx_plane_work_items (
  id text PRIMARY KEY, project_id text NOT NULL, sequence_id int NOT NULL, name text NOT NULL, description_html text,
  state text, labels text[] NOT NULL DEFAULT '{}', assignees text[] NOT NULL DEFAULT '{}', created_by text,
  external_id text, external_source text, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX sbx_plane_wi_ext ON sbx_plane_work_items (project_id, external_source, external_id);
CREATE TABLE sbx_plane_comments (
  id text PRIMARY KEY, work_item_id text NOT NULL, comment_html text NOT NULL, external_id text, external_source text,
  seq bigserial, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX sbx_plane_comments_ext ON sbx_plane_comments (work_item_id, external_source, external_id);
CREATE TABLE sbx_plane_links (id text PRIMARY KEY, work_item_id text NOT NULL, url text NOT NULL, title text);
CREATE UNIQUE INDEX sbx_plane_links_url ON sbx_plane_links (work_item_id, url);
