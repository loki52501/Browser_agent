-- 014_helper_ceiling.sql: the helper time budget becomes a ceiling. Helpers now stop when
-- nothing changes for a minute; the ceiling is only a safety net, so a saved budget below the
-- new default (600 s) is raised to it, and one above it carries over (at most 3600 s).

UPDATE model_settings
SET limits_json = (limits_json - 'helperBudgetSeconds')
  || jsonb_build_object('helperCeilingSeconds', GREATEST(600, LEAST(3600, (limits_json->>'helperBudgetSeconds')::int)))
WHERE limits_json ? 'helperBudgetSeconds';
