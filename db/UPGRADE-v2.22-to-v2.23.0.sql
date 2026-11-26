-- v2.23.0: "Manager call" + leave without pay - a call made together with a manager (super user / admin), so major doctors can be tracked for manager coverage.
-- A manager call is an ordinary call (it still counts as a visit) with two extra facts. Safe to run more than once.
ALTER TABLE visits ADD COLUMN IF NOT EXISTS is_manager_call BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE visits ADD COLUMN IF NOT EXISTS manager_id INTEGER REFERENCES users(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_visits_manager_calls ON visits (entity_type, entity_id, visited_at DESC) WHERE is_manager_call;

-- Leave without pay (LWP): a new calendar mark. (Old rows saved as 'office_work' / 'travel' stay valid; those two are simply no longer offered.)
DO $$
DECLARE c TEXT;
BEGIN
  FOR c IN SELECT conname FROM pg_constraint WHERE conrelid = 'calendar_days'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%day_type%' AND conname <> 'calendar_days_day_type_v223_chk'
  LOOP EXECUTE format('ALTER TABLE calendar_days DROP CONSTRAINT %I', c); END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'calendar_days_day_type_v223_chk') THEN
    ALTER TABLE calendar_days ADD CONSTRAINT calendar_days_day_type_v223_chk
      CHECK (day_type IN ('holiday','leave','leave_unpaid','team_meeting','team_bonding','training','office_work','travel','other'));
  END IF;
END $$;
