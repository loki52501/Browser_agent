-- CATScan telemetry. No foreign keys to the app's tables: a telemetry write can never block a
-- task write, and these rows are deleted on their own schedule (spans 180 days, payloads 14
-- days, metrics 30 days, summaries kept). Ids are TEXT: a trace id is a task id or, for a
-- message that started no task, a fresh id.

-- One row per finished span. Columns hold what the screens filter and add up; the rest is attrs.
CREATE TABLE IF NOT EXISTS trace_spans (
  span_id            TEXT PRIMARY KEY,
  trace_id           TEXT NOT NULL,
  parent_span_id     TEXT,
  kind               TEXT NOT NULL,
  layer              TEXT NOT NULL,
  name               TEXT NOT NULL,
  agent              TEXT NOT NULL,
  phase              TEXT NOT NULL,
  status             TEXT NOT NULL,
  error              TEXT,
  started_at         TIMESTAMPTZ NOT NULL,
  duration_ms        INTEGER NOT NULL,
  self_ms            INTEGER NOT NULL,
  model              TEXT,
  provider_id        TEXT,
  input_tokens       INTEGER,
  output_tokens      INTEGER,
  cache_read_tokens  INTEGER,
  cache_write_tokens INTEGER,
  cost_usd           DOUBLE PRECISION,
  site               TEXT,
  ref_table          TEXT,
  ref_id             TEXT,
  attrs              JSONB NOT NULL DEFAULT '{}'::jsonb,
  has_payload        BOOLEAN NOT NULL DEFAULT false
);
CREATE INDEX IF NOT EXISTS trace_spans_trace_idx ON trace_spans (trace_id, started_at);
CREATE INDEX IF NOT EXISTS trace_spans_started_idx ON trace_spans (started_at);
CREATE INDEX IF NOT EXISTS trace_spans_kind_idx ON trace_spans (kind, started_at);

-- The large part of a span (prompt and reply, a helper's tool input and result), scrubbed and
-- cut at 256 KB per side. A system prompt or tool list shared by many calls is one row whose id
-- is "sha256:<hex>"; created_at is refreshed while calls still use it.
CREATE TABLE IF NOT EXISTS trace_payloads (
  span_id      TEXT PRIMARY KEY,
  trace_id     TEXT NOT NULL DEFAULT '',
  input        JSONB,
  output       JSONB,
  input_bytes  INTEGER NOT NULL DEFAULT 0,
  output_bytes INTEGER NOT NULL DEFAULT 0,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS trace_payloads_created_idx ON trace_payloads (created_at);

-- One row per trace, rewritten when the task ends again (resume, a late delivery).
CREATE TABLE IF NOT EXISTS trace_summaries (
  trace_id      TEXT PRIMARY KEY,
  task_id       TEXT,
  channel       TEXT,
  status        TEXT NOT NULL,
  started_at    TIMESTAMPTZ NOT NULL,
  ended_at      TIMESTAMPTZ,
  code_version  TEXT NOT NULL DEFAULT '',
  settings_hash TEXT NOT NULL DEFAULT '',
  wall_ms       INTEGER NOT NULL DEFAULT 0,
  cost_usd      DOUBLE PRECISION NOT NULL DEFAULT 0,
  summary       JSONB NOT NULL,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS trace_summaries_started_idx ON trace_summaries (started_at);

-- Small time series, one row per minute and name: store time per method, free memory, queue
-- lengths, dropped spans, short browser commands that were counted and not stored.
CREATE TABLE IF NOT EXISTS monitor_metrics (
  name   TEXT NOT NULL,
  minute TIMESTAMPTZ NOT NULL,
  value  DOUBLE PRECISION NOT NULL DEFAULT 0,
  count  INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (name, minute)
);
CREATE INDEX IF NOT EXISTS monitor_metrics_minute_idx ON monitor_metrics (minute);
