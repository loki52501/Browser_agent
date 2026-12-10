-- The owner's IANA time zone from the settings page ("today" for the lead and the finish check).
-- NULL means the environment's OWNER_TIMEZONE (default UTC).
ALTER TABLE model_settings ADD COLUMN IF NOT EXISTS time_zone TEXT;
