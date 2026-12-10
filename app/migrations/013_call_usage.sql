-- 013_call_usage.sql: which voice stack carried a call, and its billed seconds (talking and
-- standby) and cost, as the provider reported them. Vapi calls leave these empty.

ALTER TABLE calls ADD COLUMN IF NOT EXISTS voice_provider TEXT;
ALTER TABLE calls ADD COLUMN IF NOT EXISTS active_seconds NUMERIC(10, 1);
ALTER TABLE calls ADD COLUMN IF NOT EXISTS standby_seconds NUMERIC(10, 1);
ALTER TABLE calls ADD COLUMN IF NOT EXISTS cost_usd NUMERIC(10, 4);
