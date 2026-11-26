-- v2.22.0: doctor commission type (MR-editable) + the "Doctor Billing Chemist" placeholder used for RX doctors who have no chemist.
-- Safe to run more than once.
ALTER TABLE doctors  ADD COLUMN IF NOT EXISTS commission_type VARCHAR(20);
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'doctors_commission_type_chk') THEN
    ALTER TABLE doctors ADD CONSTRAINT doctors_commission_type_chk
      CHECK (commission_type IS NULL OR commission_type IN ('ADVANCE_BILL','ADVANCE_LUMPSUM','MONTHLY','NONE'));
  END IF;
END $$;

ALTER TABLE chemists ADD COLUMN IF NOT EXISTS is_dummy BOOLEAN NOT NULL DEFAULT FALSE;
INSERT INTO chemists (chemist_name, store_name, is_dummy)
SELECT 'Doctor Billing Chemist', 'Doctor Billing Chemist', TRUE
WHERE NOT EXISTS (SELECT 1 FROM chemists WHERE is_dummy);
