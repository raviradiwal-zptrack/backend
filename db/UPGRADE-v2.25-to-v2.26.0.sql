-- v2.26.0: the call form records whether the doctor / chemist was met. Paste ALL into the Neon SQL Editor and press Run. Safe to run twice.
-- Old calls keep an empty value. Nothing else is changed.
ALTER TABLE visits ADD COLUMN IF NOT EXISTS meet_status VARCHAR(10);
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'visits_meet_status_chk') THEN
    ALTER TABLE visits ADD CONSTRAINT visits_meet_status_chk CHECK (meet_status IS NULL OR meet_status IN ('met', 'not_met', 'assistant'));
  END IF;
END $$;
