-- Run this only if you already created the visits table before geotagging
-- was added. Safe to run once; skip if you're doing a fresh schema.sql load.

ALTER TABLE visits ADD COLUMN IF NOT EXISTS lat DOUBLE PRECISION;
ALTER TABLE visits ADD COLUMN IF NOT EXISTS lng DOUBLE PRECISION;
ALTER TABLE visits ADD COLUMN IF NOT EXISTS is_first_visit BOOLEAN NOT NULL DEFAULT FALSE;
