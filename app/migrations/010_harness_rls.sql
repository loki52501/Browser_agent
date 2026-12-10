-- 010_harness_rls.sql: each user's harness rows are theirs alone.
--
-- The app talks to Postgres as agent_rls, which cannot bypass row-level security. Each of its
-- connections names one user (app.user_id) or, for the cross-user work the app does on purpose
-- (the one task queue, token pages, the outbox worker, the admin monitor), every user
-- (app.all_users = 'on'). A query that forgets its user filter then sees no other user's rows.
-- Migrations and admin scripts keep connecting as the superuser, which bypasses these policies.

DO $$
BEGIN
  CREATE ROLE agent_rls NOLOGIN NOBYPASSRLS NOSUPERUSER NOCREATEDB NOCREATEROLE;
EXCEPTION
  -- The role is cluster-wide; another database (or a parallel test schema) made it first.
  WHEN duplicate_object OR unique_violation THEN NULL;
END $$;

DO $$
DECLARE
  s TEXT := current_schema();
BEGIN
  EXECUTE format('GRANT USAGE ON SCHEMA %I TO agent_rls', s);
  EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA %I TO agent_rls', s);
  EXECUTE format('GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA %I TO agent_rls', s);
  EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO agent_rls', s);
  EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I GRANT USAGE, SELECT ON SEQUENCES TO agent_rls', s);
END $$;

-- Keys that were unique for the one owner are unique per user now.
ALTER TABLE persona_facts DROP CONSTRAINT IF EXISTS persona_facts_fact_key_key;
CREATE UNIQUE INDEX IF NOT EXISTS persona_facts_user_key_uidx ON persona_facts (user_id, fact_key);
ALTER TABLE persona_preferences DROP CONSTRAINT IF EXISTS persona_preferences_key_key;
CREATE UNIQUE INDEX IF NOT EXISTS persona_preferences_user_key_uidx ON persona_preferences (user_id, key);
DROP INDEX IF EXISTS messages_channel_message_id_uidx;
CREATE UNIQUE INDEX IF NOT EXISTS messages_user_channel_message_id_uidx
  ON messages (user_id, channel, channel_message_id)
  WHERE channel_message_id IS NOT NULL;

-- The queue and the trace list read by user first.
CREATE INDEX IF NOT EXISTS tasks_user_status_idx ON tasks (user_id, status);
CREATE INDEX IF NOT EXISTS trace_summaries_user_started_idx ON trace_summaries (user_id, started_at);

DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'conversations', 'tasks', 'messages', 'llm_calls', 'tool_calls', 'approvals', 'handoffs',
    'calls', 'outbox', 'episodes', 'knowledge_entries', 'knowledge_history', 'skills',
    'persona_facts', 'persona_preferences', 'retrieval_logs', 'trace_spans', 'trace_summaries'
  ] LOOP
    -- No default owner any more: a write that names no user fails instead of landing on the owner.
    EXECUTE format('ALTER TABLE %I ALTER COLUMN user_id DROP DEFAULT', t);
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS harness_user ON %I', t);
    EXECUTE format(
      $p$CREATE POLICY harness_user ON %I TO agent_rls
         USING (current_setting('app.all_users', true) = 'on'
                OR user_id = NULLIF(current_setting('app.user_id', true), '')::uuid)
         WITH CHECK (current_setting('app.all_users', true) = 'on'
                OR user_id = NULLIF(current_setting('app.user_id', true), '')::uuid)$p$,
      t);
  END LOOP;
END $$;

-- A span outside any user's work (the outbox poll, a startup check) belongs to no user, and only
-- the all-users view shows it.
ALTER TABLE trace_spans ALTER COLUMN user_id DROP NOT NULL;
ALTER TABLE trace_summaries ALTER COLUMN user_id DROP NOT NULL;
