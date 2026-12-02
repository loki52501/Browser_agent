-- 003_auth_channels.sql: Approvals, handoffs, phone calls, outbox, and auth secrets

CREATE TABLE IF NOT EXISTS approvals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id UUID NOT NULL REFERENCES tasks(id),
  level TEXT NOT NULL CHECK (level IN ('one_tap', 'full')),
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'denied', 'expired', 'locked', 'used')),
  site TEXT NOT NULL,
  amount_text TEXT,
  action_label TEXT NOT NULL,
  summary TEXT NOT NULL,
  step_json JSONB NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  failed_attempts INT NOT NULL DEFAULT 0,
  expires_at TIMESTAMPTZ NOT NULL,
  resolved_at TIMESTAMPTZ,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS approvals_task_status_idx
  ON approvals (task_id, status);

CREATE INDEX IF NOT EXISTS approvals_status_expires_idx
  ON approvals (status, expires_at);

CREATE TABLE IF NOT EXISTS handoffs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id UUID NOT NULL REFERENCES tasks(id),
  reason TEXT NOT NULL,
  url TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('pending', 'resumed', 'cancelled', 'expired')),
  expires_at TIMESTAMPTZ NOT NULL,
  resolved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS handoffs_task_status_idx
  ON handoffs (task_id, status);

CREATE INDEX IF NOT EXISTS handoffs_status_expires_idx
  ON handoffs (status, expires_at);

CREATE TABLE IF NOT EXISTS calls (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  vapi_call_id TEXT NOT NULL UNIQUE,
  conversation_id UUID REFERENCES conversations(id),
  task_id UUID REFERENCES tasks(id),
  direction TEXT NOT NULL,
  control_url TEXT,
  started_at TIMESTAMPTZ,
  ended_at TIMESTAMPTZ,
  ended_reason TEXT,
  transcript TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS calls_conversation_idx
  ON calls (conversation_id)
  WHERE conversation_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS calls_task_idx
  ON calls (task_id)
  WHERE task_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS outbox (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id UUID REFERENCES tasks(id),
  conversation_id UUID REFERENCES conversations(id),
  channel TEXT NOT NULL,
  kind TEXT NOT NULL,
  payload_json JSONB NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'sent', 'failed')),
  attempts INT NOT NULL DEFAULT 0,
  max_attempts INT NOT NULL DEFAULT 3,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at TIMESTAMPTZ,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS outbox_pending_next_attempt_idx
  ON outbox (status, next_attempt_at)
  WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS outbox_task_idx
  ON outbox (task_id)
  WHERE task_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS auth_secrets (
  id INT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  passcode_hash TEXT,
  totp_secret_enc TEXT,
  email_fallback_hash TEXT,
  email_fallback_expires_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
