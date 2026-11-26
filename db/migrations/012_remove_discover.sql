-- OPTIONAL cleanup for a database that already has the old Discover feature.
-- The app no longer uses any of this; leaving it in place is harmless.
DROP TABLE IF EXISTS google_places_cache;
DROP TABLE IF EXISTS discovered_place_dismissals;
ALTER TABLE doctors DROP COLUMN IF EXISTS google_place_id;
