-- 011_channel_links.sql: phone checks placed as calls, and one-time Telegram link codes (P4).
-- A user's phone is theirs once a call to it read a code they typed back; a Telegram chat is
-- theirs once it sent a code their account page showed. Both lookups go through `users`.

-- The call that read a check's code, so its webhooks are told apart from a caller's.
ALTER TABLE phone_checks ADD COLUMN IF NOT EXISTS vapi_call_id TEXT;
CREATE INDEX IF NOT EXISTS phone_checks_user_created_idx ON phone_checks (user_id, created_at);
CREATE INDEX IF NOT EXISTS phone_checks_phone_created_idx ON phone_checks (phone_e164, created_at);
CREATE INDEX IF NOT EXISTS phone_checks_call_idx ON phone_checks (vapi_call_id) WHERE vapi_call_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS telegram_link_codes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id),
  code_hash TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  -- The chat that used it.
  chat_id BIGINT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

GRANT SELECT, INSERT, UPDATE, DELETE ON telegram_link_codes TO agent_rls;
