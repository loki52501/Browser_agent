-- 009_accounts.sql: users, invites, sessions, phone checks, audit log and login throttle.
-- The approval secrets in auth_secrets move onto the owner's row, and every row the agent reads
-- or writes gets a user_id that points at the owner until each user has a harness of their own.

CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  username TEXT NOT NULL UNIQUE CHECK (username ~ '^[a-z0-9][a-z0-9_.-]{2,31}$'),
  phone_e164 TEXT UNIQUE CHECK (phone_e164 ~ '^\+[1-9][0-9]{6,14}$'),
  phone_verified_at TIMESTAMPTZ,
  password_hash TEXT,
  role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'member')),
  status TEXT NOT NULL CHECK (status IN ('invited', 'active', 'disabled')),
  totp_secret_enc TEXT,
  approval_passcode_hash TEXT,
  email_fallback_hash TEXT,
  email_fallback_expires_at TIMESTAMPTZ,
  telegram_chat_id BIGINT UNIQUE,
  time_zone TEXT,
  daily_spend_cap_usd NUMERIC(12, 2) CHECK (daily_spend_cap_usd >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (status <> 'active' OR (password_hash IS NOT NULL AND phone_e164 IS NOT NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS users_one_owner_idx ON users (role) WHERE role = 'owner';

CREATE TABLE IF NOT EXISTS invites (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL CHECK (role IN ('admin', 'member')),
  phone_e164 TEXT NOT NULL CHECK (phone_e164 ~ '^\+[1-9][0-9]{6,14}$'),
  created_by UUID NOT NULL REFERENCES users(id),
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id),
  token_hash TEXT NOT NULL UNIQUE,
  reauth_at TIMESTAMPTZ NOT NULL,
  ip TEXT,
  user_agent TEXT,
  created_at TIMESTAMPTZ NOT NULL,
  last_seen_at TIMESTAMPTZ NOT NULL,
  idle_expires_at TIMESTAMPTZ NOT NULL,
  absolute_expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS sessions_user_live_idx ON sessions (user_id) WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS phone_checks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id),
  phone_e164 TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  attempts INT NOT NULL DEFAULT 0,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS audit_log (
  id BIGSERIAL PRIMARY KEY,
  at TIMESTAMPTZ NOT NULL DEFAULT now(),
  user_id UUID REFERENCES users(id),
  action TEXT NOT NULL,
  target TEXT,
  ip TEXT,
  outcome TEXT NOT NULL CHECK (outcome IN ('ok', 'fail', 'denied')),
  detail_json JSONB NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS audit_log_at_idx ON audit_log (at);
CREATE INDEX IF NOT EXISTS audit_log_user_at_idx ON audit_log (user_id, at) WHERE user_id IS NOT NULL;

DROP TRIGGER IF EXISTS audit_log_append_only ON audit_log;
CREATE TRIGGER audit_log_append_only
  BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION prevent_log_mutation();

CREATE TABLE IF NOT EXISTS login_throttle (
  key TEXT PRIMARY KEY,
  window_start TIMESTAMPTZ NOT NULL,
  count INT NOT NULL,
  next_at TIMESTAMPTZ NOT NULL
);

-- The owner exists from here on, so the harness columns below can point at it. It stays
-- 'invited' (no login) until `npm run user:bootstrap` gives it a username, phone and password.
INSERT INTO users (username, role, status, approval_passcode_hash, totp_secret_enc,
                   email_fallback_hash, email_fallback_expires_at)
SELECT 'owner', 'owner', 'invited', a.passcode_hash, a.totp_secret_enc,
       a.email_fallback_hash, a.email_fallback_expires_at
FROM (SELECT 1) AS one
LEFT JOIN auth_secrets a ON a.id = 1
WHERE NOT EXISTS (SELECT 1 FROM users WHERE role = 'owner');

DROP TABLE IF EXISTS auth_secrets;

-- Adding the column with the owner as a constant default fills every existing row in one step
-- (no UPDATE, so the append-only triggers never fire). The default stays until rows are written
-- with an explicit user.
DO $$
DECLARE
  owner_id UUID;
  t TEXT;
BEGIN
  SELECT id INTO STRICT owner_id FROM users WHERE role = 'owner';

  FOREACH t IN ARRAY ARRAY[
    'conversations', 'tasks', 'messages', 'llm_calls', 'tool_calls', 'approvals', 'handoffs',
    'calls', 'outbox', 'episodes', 'knowledge_entries', 'knowledge_history', 'skills',
    'persona_facts', 'persona_preferences', 'retrieval_logs'
  ] LOOP
    EXECUTE format(
      'ALTER TABLE %I ADD COLUMN IF NOT EXISTS user_id UUID NOT NULL DEFAULT %L REFERENCES users(id)',
      t, owner_id);
  END LOOP;

  -- Telemetry keeps no foreign keys (006), so a telemetry write never blocks a task write.
  FOREACH t IN ARRAY ARRAY['trace_spans', 'trace_summaries'] LOOP
    EXECUTE format(
      'ALTER TABLE %I ADD COLUMN IF NOT EXISTS user_id UUID NOT NULL DEFAULT %L',
      t, owner_id);
  END LOOP;
END $$;
