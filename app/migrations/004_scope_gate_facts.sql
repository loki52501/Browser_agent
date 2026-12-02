ALTER TABLE tasks ADD COLUMN IF NOT EXISTS scope TEXT NOT NULL DEFAULT 'action'
  CHECK (scope IN ('lookup', 'action'));
ALTER TABLE approvals ADD COLUMN IF NOT EXISTS facts_json JSONB;
