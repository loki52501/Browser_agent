-- run_script: each primitive a script calls is its own tool_calls row, pointing at the
-- run_script call. No foreign key: the children are written before the run_script row.
ALTER TABLE tool_calls ADD COLUMN IF NOT EXISTS parent_tool_call_id UUID;
CREATE INDEX IF NOT EXISTS tool_calls_parent_idx ON tool_calls (parent_tool_call_id)
  WHERE parent_tool_call_id IS NOT NULL;
