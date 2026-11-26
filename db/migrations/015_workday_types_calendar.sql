-- Run this on an existing database (safe to run twice).
-- 1) what kind of day each Start Day was (existing days become Field work)
ALTER TABLE work_days ADD COLUMN IF NOT EXISTS day_type VARCHAR(20) NOT NULL DEFAULT 'field_work'
  CHECK (day_type IN ('field_work','team_meeting','team_bonding','training','office_work','travel','other'));
ALTER TABLE work_days ADD COLUMN IF NOT EXISTS day_note VARCHAR(200);
-- 2) holidays, leave and non-field days set by the admin (user_id NULL = every MR)
CREATE TABLE IF NOT EXISTS calendar_days (
    id          SERIAL PRIMARY KEY,
    mark_date   DATE NOT NULL,
    user_id     INTEGER REFERENCES users(id) ON DELETE CASCADE,
    day_type    VARCHAR(20) NOT NULL
                CHECK (day_type IN ('holiday','leave','team_meeting','team_bonding','training','office_work','travel','other')),
    title       VARCHAR(120),
    created_by  INTEGER REFERENCES users(id),
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_calendar_days ON calendar_days (mark_date, COALESCE(user_id, 0), day_type);
CREATE INDEX IF NOT EXISTS idx_calendar_days_date ON calendar_days (mark_date);
