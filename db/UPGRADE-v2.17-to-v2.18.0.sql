-- ============================================================================
-- Zivanta Field Tracker: upgrade an EXISTING v2.17 database to v2.18.0. Paste ALL into the Neon SQL Editor and press Run.
-- It only ADDS a search extension and three indexes (no data is touched). Safe to run twice. It may take a few seconds.
-- ============================================================================
-- v2.18.0: faster name search (the search boxes use "contains" matching, which a plain index cannot speed up). Adds only. Safe to run twice.
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE INDEX IF NOT EXISTS idx_doctors_name_trgm  ON doctors  USING gin (name gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_chemists_store_trgm ON chemists USING gin (store_name gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_chemists_name_trgm  ON chemists USING gin (chemist_name gin_trgm_ops);
