-- Run this if you already deployed an earlier version. This is a bigger
-- migration — rename, remove, and three additive changes. Read through
-- before running against production data (the priority DROP is
-- destructive — back up first if you want to keep that data anywhere).

-- 1. Rename seriousness_rating -> rating on doctors
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema='public' AND table_name='doctors' AND column_name='seriousness_rating') THEN
    ALTER TABLE doctors RENAME COLUMN seriousness_rating TO rating;
  END IF;
END $$;
-- If 008 was never run there is nothing to rename, so create it directly:
ALTER TABLE doctors ADD COLUMN IF NOT EXISTS rating SMALLINT CHECK (rating BETWEEN 1 AND 5);

-- 2. Remove priority entirely (doctors + chemists)
DROP INDEX IF EXISTS idx_doctors_priority;
ALTER TABLE doctors DROP COLUMN IF EXISTS priority;
DROP INDEX IF EXISTS idx_chemists_priority;
ALTER TABLE chemists DROP COLUMN IF EXISTS priority;

-- 3. Chemists: add rating (same meaning as doctors') and billing category
ALTER TABLE chemists ADD COLUMN IF NOT EXISTS rating SMALLINT CHECK (rating BETWEEN 1 AND 5);
ALTER TABLE chemists ADD COLUMN IF NOT EXISTS billing_category VARCHAR(20) CHECK (billing_category IN ('own','distributor','hybrid'));

-- 4. Visits: comment categories (visit/samples/gift) + RX-status-at-time snapshot
ALTER TABLE visits ADD COLUMN IF NOT EXISTS category VARCHAR(10) NOT NULL DEFAULT 'visit' CHECK (category IN ('visit','samples','gift'));
ALTER TABLE visits ADD COLUMN IF NOT EXISTS doctor_rx_status_at_time VARCHAR(10);

-- 5. Chemist stock log: add 'sold' as a third entry type
ALTER TABLE chemist_stock_log DROP CONSTRAINT IF EXISTS chemist_stock_log_entry_type_check;
ALTER TABLE chemist_stock_log ADD CONSTRAINT chemist_stock_log_entry_type_check CHECK (entry_type IN ('supply','check','sold'));
