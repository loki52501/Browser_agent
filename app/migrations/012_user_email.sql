-- 012_user_email.sql: an optional email address per user, set once a link sent to it is opened.
-- users.email holds only a confirmed address; a requested change waits in email_changes until
-- its link is used. A user has at most one change waiting: a new request cancels the old one.

ALTER TABLE users ADD COLUMN IF NOT EXISTS email TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified_at TIMESTAMPTZ;
CREATE UNIQUE INDEX IF NOT EXISTS users_email_idx ON users (email) WHERE email IS NOT NULL;

CREATE TABLE IF NOT EXISTS email_changes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id),
  email TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  cancelled_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS email_changes_one_waiting_idx ON email_changes (user_id)
  WHERE used_at IS NULL AND cancelled_at IS NULL;
CREATE INDEX IF NOT EXISTS email_changes_user_created_idx ON email_changes (user_id, created_at);

GRANT SELECT, INSERT, UPDATE, DELETE ON email_changes TO agent_rls;
