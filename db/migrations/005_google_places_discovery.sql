-- Run this if you already deployed an earlier version. Adds Google
-- Places "Discover" support: a column to dedupe doctors added from a
-- discovery search, and a cache table to avoid repeat-billing identical
-- area searches.

ALTER TABLE doctors ADD COLUMN IF NOT EXISTS google_place_id VARCHAR(255) UNIQUE;

CREATE TABLE IF NOT EXISTS google_places_cache (
    id            SERIAL PRIMARY KEY,
    cache_key     VARCHAR(100) UNIQUE NOT NULL,
    lat           DOUBLE PRECISION NOT NULL,
    lng           DOUBLE PRECISION NOT NULL,
    radius_km     NUMERIC(4,1) NOT NULL,
    results_json  JSONB NOT NULL,
    fetched_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_places_cache_fetched ON google_places_cache (fetched_at);
