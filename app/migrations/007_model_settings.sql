-- The settings page (plan §7.4): model providers the owner adds, the model per role, and limits.
-- Nothing saved (no provider rows, no roles, no limits) means the app runs on the environment's
-- models (PLANNER_MODEL, HELPER_MODEL, SEEK_MODEL) exactly as before.
CREATE TABLE IF NOT EXISTS model_providers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('anthropic', 'openai_compatible')),
  base_url TEXT NOT NULL,
  -- AES-256-GCM with AUTH_ENCRYPTION_KEY (auth/crypto.ts); the plain key is never stored.
  api_key_enc TEXT,
  key_hint TEXT,
  headers_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  timeout_ms INTEGER NOT NULL CHECK (timeout_ms > 0),
  max_retries INTEGER NOT NULL CHECK (max_retries >= 0),
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  builtin BOOLEAN NOT NULL DEFAULT FALSE,
  models_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One row: the model per role (RoleAssignment[]) and the limits (AgentLimits, NULL = defaults).
CREATE TABLE IF NOT EXISTS model_settings (
  id SMALLINT PRIMARY KEY CHECK (id = 1),
  roles_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  limits_json JSONB,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO model_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
