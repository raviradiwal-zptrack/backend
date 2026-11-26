-- ============================================================================
-- Zivanta Field Tracker: upgrade an EXISTING v2.5.x database to v2.6.0
-- Paste ALL of this into the Neon SQL Editor and press Run.
--  * Safe to run more than once. All-or-nothing: if anything fails, nothing changes.
--  * Nothing is deleted except the saved address look-ups (they held wrong areas such as
--    "Ward 12"; the server fills them again, correctly).
-- (A brand-new install does NOT need this: schema.sql already contains everything.)
-- ============================================================================
BEGIN;

-- 1) Payments received from a chemist (MRs record them; only an admin edits / deletes)
CREATE TABLE IF NOT EXISTS chemist_payments (
    id            SERIAL PRIMARY KEY,
    chemist_id    INTEGER NOT NULL REFERENCES chemists(id) ON DELETE CASCADE,
    amount        NUMERIC(12,2) NOT NULL CHECK (amount > 0),
    payment_date  DATE NOT NULL,
    mode          VARCHAR(20) NOT NULL DEFAULT 'cash' CHECK (mode IN ('cash','upi','cheque','bank_transfer','other')),
    reference     VARCHAR(100),
    notes         TEXT,
    evidence_url  TEXT,
    evidence_type VARCHAR(10),
    logged_by     INTEGER REFERENCES users(id),
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_chemist_payments_chemist ON chemist_payments (chemist_id, payment_date DESC);

-- 2) MR profile: e-mail, birthday and photo (phone already exists)
ALTER TABLE users ADD COLUMN IF NOT EXISTS email VARCHAR(120);
ALTER TABLE users ADD COLUMN IF NOT EXISTS birthday DATE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS photo_url TEXT;

-- 3) How the MR said they were feeling at Start Day (5 great .. 1 unwell) + an optional message
ALTER TABLE work_days ADD COLUMN IF NOT EXISTS mood SMALLINT CHECK (mood BETWEEN 1 AND 5);
ALTER TABLE work_days ADD COLUMN IF NOT EXISTS mood_note VARCHAR(300);

-- 4) How many of a product a doctor prescribes per month (optional)
ALTER TABLE doctor_products ADD COLUMN IF NOT EXISTS quantity INTEGER CHECK (quantity > 0);

-- 5) A new doctor starts as Non-RX (a target); existing doctors are not changed
ALTER TABLE doctors ALTER COLUMN rx_status SET DEFAULT 'NON_RX';

-- 6) Forget the saved address look-ups: they held wrong areas such as "Ward 12".
--    The server fills the cache again, correctly, as doctors/chemists are added.
ALTER TABLE reverse_geocode_cache ADD COLUMN IF NOT EXISTS address_json JSONB;
DELETE FROM reverse_geocode_cache;

-- The Google listing columns are no longer used by the app. They are left in your
-- database (harmless). To remove them for good, run these two lines (this cannot be undone):
--   ALTER TABLE doctors  DROP COLUMN IF EXISTS google_listing_name, DROP COLUMN IF EXISTS google_map_url;
--   ALTER TABLE chemists DROP COLUMN IF EXISTS google_listing_name, DROP COLUMN IF EXISTS google_map_url;

COMMIT;
