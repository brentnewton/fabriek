CREATE TABLE IF NOT EXISTS webhook_deliveries (
  source      text        NOT NULL,
  id          text        NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (source, id)
);

CREATE TABLE IF NOT EXISTS stage_runs (
  id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  repo             text        NOT NULL,
  installation_id  bigint      NOT NULL,
  subject_kind     text        NOT NULL CHECK (subject_kind IN ('pr', 'issue')),
  subject_number   integer     NOT NULL,
  stage            text        NOT NULL,
  status           text        NOT NULL CHECK (status IN ('starting','running','finishing','succeeded','failed','over_budget','cancelled')),
  session_id       text        UNIQUE,
  head_sha         text,
  triggered_by     text        NOT NULL,
  list_cost_cents  integer,
  summary          text,
  error            text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);

-- At most one active run per subject and stage: concurrent triggers lose the insert race.
CREATE UNIQUE INDEX IF NOT EXISTS stage_runs_one_active
  ON stage_runs (repo, subject_kind, subject_number, stage)
  WHERE status IN ('starting', 'running', 'finishing');

CREATE INDEX IF NOT EXISTS stage_runs_subject ON stage_runs (repo, subject_kind, subject_number, created_at DESC);
CREATE INDEX IF NOT EXISTS stage_runs_active_updated ON stage_runs (updated_at) WHERE status IN ('starting', 'running', 'finishing');
