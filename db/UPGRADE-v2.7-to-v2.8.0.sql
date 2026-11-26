-- ============================================================================
-- Zivanta Field Tracker: upgrade an EXISTING v2.7.x database to v2.8.0
-- Paste ALL of this into the Neon SQL Editor and press Run.
--  * It only ADDS columns. Nothing is deleted, dropped or rewritten.
--  * Safe to run more than once. All-or-nothing: if anything fails, nothing changes.
--  * Every existing user keeps the selfie MANDATORY; the gallery starts OFF for everyone.
-- (A brand-new install does NOT need this: schema.sql already contains everything.)
-- ============================================================================
BEGIN;

-- 1) optional mobile numbers, entered later on the Details screens
ALTER TABLE doctors  ADD COLUMN IF NOT EXISTS mobile_number VARCHAR(20);
ALTER TABLE chemists ADD COLUMN IF NOT EXISTS mobile_number VARCHAR(20);

-- 2) per-person selfie settings. Every existing and new user keeps selfies MANDATORY; the gallery is OFF.
ALTER TABLE users ADD COLUMN IF NOT EXISTS selfie_mandatory BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS gallery_upload_allowed BOOLEAN NOT NULL DEFAULT FALSE;

-- 3) how each picture arrived and when it was uploaded (older visits stay blank)
ALTER TABLE visits ADD COLUMN IF NOT EXISTS photo_source VARCHAR(10) CHECK (photo_source IN ('camera', 'gallery'));
ALTER TABLE visits ADD COLUMN IF NOT EXISTS photo_uploaded_at TIMESTAMPTZ;

-- Sub-locality is no longer used by the app. The column and every value already saved stay in your database
-- (nothing is deleted); the app simply stops reading and writing it.

COMMIT;
