-- 001_core.sql: Core conversations, tasks, messages, append-only call/tool logs, and settings

CREATE TABLE IF NOT EXISTS conversations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  channel TEXT NOT NULL,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_message_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  ended_at TIMESTAMPTZ,
  status TEXT NOT NULL DEFAULT 'open'
);

CREATE INDEX IF NOT EXISTS conversations_status_last_msg_idx
  ON conversations (status, last_message_at);

CREATE TABLE IF NOT EXISTS tasks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  goal TEXT NOT NULL,
  mode TEXT NOT NULL,
  channel TEXT NOT NULL,
  status TEXT NOT NULL,
  turn_count INT NOT NULL DEFAULT 0,
  consecutive_failed_turns INT NOT NULL DEFAULT 0,
  checkpoint_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  pending_question TEXT,
  summary TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS tasks_conversation_created_idx
  ON tasks (conversation_id, created_at);

CREATE INDEX IF NOT EXISTS tasks_status_updated_idx
  ON tasks (status, updated_at);

CREATE TABLE IF NOT EXISTS messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  task_id UUID REFERENCES tasks(id) ON DELETE SET NULL,
  channel TEXT NOT NULL,
  channel_message_id TEXT,
  direction TEXT NOT NULL CHECK (direction IN ('in', 'out')),
  content TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS messages_channel_message_id_uidx
  ON messages (channel, channel_message_id)
  WHERE channel_message_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS messages_conversation_created_idx
  ON messages (conversation_id, created_at);

CREATE INDEX IF NOT EXISTS messages_task_created_idx
  ON messages (task_id, created_at)
  WHERE task_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS llm_calls (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id UUID NOT NULL REFERENCES tasks(id),
  turn INT NOT NULL,
  purpose TEXT NOT NULL,
  model TEXT NOT NULL,
  request_json JSONB NOT NULL,
  response_json JSONB NOT NULL,
  input_tokens INT NOT NULL DEFAULT 0,
  output_tokens INT NOT NULL DEFAULT 0,
  cache_read_tokens INT NOT NULL DEFAULT 0,
  cache_write_tokens INT NOT NULL DEFAULT 0,
  duration_ms INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS llm_calls_task_turn_created_idx
  ON llm_calls (task_id, turn, created_at);

CREATE TABLE IF NOT EXISTS tool_calls (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id UUID NOT NULL REFERENCES tasks(id),
  turn INT NOT NULL,
  tool_name TEXT NOT NULL,
  args_json JSONB NOT NULL,
  result_json JSONB NOT NULL,
  status TEXT NOT NULL,
  screenshot_path TEXT,
  duration_ms INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS tool_calls_task_turn_created_idx
  ON tool_calls (task_id, turn, created_at);

CREATE TABLE IF NOT EXISTS settings (
  id INT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  full_turns_in_context INT NOT NULL,
  max_prompt_tokens INT NOT NULL,
  retrieval_token_budget INT NOT NULL,
  max_turns INT NOT NULL,
  max_consecutive_failed_turns INT NOT NULL,
  max_finish_rejections INT NOT NULL,
  conversation_idle_hours INT NOT NULL,
  phone_callback_threshold_sec INT NOT NULL,
  phone_callback_max_retries INT NOT NULL,
  approval_timeout_ms INT NOT NULL,
  handoff_timeout_ms INT NOT NULL,
  approval_max_attempts INT NOT NULL,
  retrieval_weights_json JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO settings (
  id,
  full_turns_in_context,
  max_prompt_tokens,
  retrieval_token_budget,
  max_turns,
  max_consecutive_failed_turns,
  max_finish_rejections,
  conversation_idle_hours,
  phone_callback_threshold_sec,
  phone_callback_max_retries,
  approval_timeout_ms,
  handoff_timeout_ms,
  approval_max_attempts,
  retrieval_weights_json,
  updated_at
) VALUES (
  1,
  4,
  24000,
  800,
  120,
  4,
  2,
  6,
  45,
  1,
  300000,
  300000,
  5,
  '{"tagMatch": 2.0, "goalMatch": 3.0, "confidence": 1.0, "recency": 0.5, "novelty": 0.25, "priorityRule": 5.0, "priorityPitfall": 4.0, "prioritySkill": 3.5, "prioritySiteFact": 3.0, "priorityPreference": 2.5, "priorityEpisode": 1.5}'::jsonb,
  now()
) ON CONFLICT (id) DO NOTHING;

CREATE OR REPLACE FUNCTION prevent_log_mutation()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION '% is append-only and cannot be %', TG_TABLE_NAME, TG_OP;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS llm_calls_append_only ON llm_calls;
CREATE TRIGGER llm_calls_append_only
  BEFORE UPDATE OR DELETE ON llm_calls
  FOR EACH ROW EXECUTE FUNCTION prevent_log_mutation();

DROP TRIGGER IF EXISTS tool_calls_append_only ON tool_calls;
CREATE TRIGGER tool_calls_append_only
  BEFORE UPDATE OR DELETE ON tool_calls
  FOR EACH ROW EXECUTE FUNCTION prevent_log_mutation();
