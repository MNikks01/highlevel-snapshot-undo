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

-- A snapshot push we track: before-checkpoints, the push itself (done in HighLevel), after-checkpoints.
CREATE TABLE pushes (
  id uuid PRIMARY KEY,
  snapshot_id text NOT NULL,
  label text,
  status text NOT NULL CHECK (status IN ('capturing_before', 'ready_to_push', 'capturing_after', 'captured', 'failed')),
  error text,
  actor text NOT NULL,
  idempotency_key text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  pushed_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE checkpoints (
  id uuid PRIMARY KEY,
  push_id uuid NOT NULL REFERENCES pushes(id),
  location_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('before', 'after')),
  status text NOT NULL CHECK (status IN ('pending', 'ready', 'failed')),
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  ready_at timestamptz,
  UNIQUE (push_id, location_id, kind)
);

-- Immutable copy of every asset at checkpoint time. hash covers the comparable fields only.
CREATE TABLE checkpoint_assets (
  checkpoint_id uuid NOT NULL REFERENCES checkpoints(id),
  asset_type text NOT NULL,
  asset_id text NOT NULL,
  name text NOT NULL,
  hash text NOT NULL,
  data jsonb NOT NULL,
  PRIMARY KEY (checkpoint_id, asset_type, asset_id)
);

CREATE TABLE reverts (
  id uuid PRIMARY KEY,
  push_id uuid NOT NULL REFERENCES pushes(id),
  dry_run boolean NOT NULL,
  force boolean NOT NULL,
  status text NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'needs_attention', 'failed')),
  actor text NOT NULL,
  idempotency_key text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);
-- Two real reverts of one push at once would fight over the same assets.
CREATE UNIQUE INDEX one_active_revert ON reverts (push_id) WHERE status IN ('queued', 'running') AND NOT dry_run;

CREATE TABLE revert_locations (
  revert_id uuid NOT NULL REFERENCES reverts(id),
  location_id text NOT NULL,
  status text NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'needs_attention', 'failed')),
  error text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (revert_id, location_id)
);

-- The per-asset journal. A retried location job skips done steps and resolves pending ones.
CREATE TABLE revert_steps (
  revert_id uuid NOT NULL,
  location_id text NOT NULL,
  asset_type text NOT NULL,
  asset_id text NOT NULL,
  name text NOT NULL,
  change text NOT NULL CHECK (change IN ('added', 'modified', 'removed')),
  action text NOT NULL CHECK (action IN ('delete', 'restore', 'recreate', 'none', 'conflict', 'manual')),
  status text NOT NULL CHECK (status IN ('planned', 'pending', 'done', 'skipped')),
  new_asset_id text,
  detail text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (revert_id, location_id, asset_type, asset_id)
);

CREATE TABLE audit_log (
  id bigserial PRIMARY KEY,
  push_id uuid,
  revert_id uuid,
  location_id text,
  action text NOT NULL,
  actor text NOT NULL,
  detail jsonb NOT NULL DEFAULT '{}',
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_push ON audit_log (push_id, id);

-- Sandbox HighLevel (sandbox mode only): sub-accounts, their assets, and snapshot templates.
CREATE TABLE sbx_locations (id text PRIMARY KEY, name text NOT NULL);
CREATE TABLE sbx_assets (
  location_id text NOT NULL, asset_type text NOT NULL, id text NOT NULL, name text NOT NULL, data jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (location_id, asset_type, id)
);
CREATE UNIQUE INDEX sbx_assets_name ON sbx_assets (location_id, asset_type, lower(name));
CREATE TABLE sbx_snapshots (id text PRIMARY KEY, name text NOT NULL, assets jsonb NOT NULL);
