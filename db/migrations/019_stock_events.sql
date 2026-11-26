-- Run this on an existing v2.10 database (safe to run twice). Adds only; nothing is removed or rewritten.
-- Stock counts and deliveries become events (who, when, products, note, optional photo) so they can show in Comments and Stock.
CREATE TABLE IF NOT EXISTS chemist_stock_events (
    id            SERIAL PRIMARY KEY,
    chemist_id    INTEGER NOT NULL REFERENCES chemists(id) ON DELETE CASCADE,
    kind          VARCHAR(10) NOT NULL CHECK (kind IN ('count','delivery')),
    user_id       INTEGER REFERENCES users(id),
    notes         TEXT,
    evidence_url  TEXT,
    evidence_type VARCHAR(10),
    photo_source  VARCHAR(10) CHECK (photo_source IN ('camera','gallery')),
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_stock_events_chemist ON chemist_stock_events (chemist_id, created_at DESC);
ALTER TABLE chemist_stock_log ADD COLUMN IF NOT EXISTS event_id INTEGER REFERENCES chemist_stock_events(id) ON DELETE CASCADE;
-- Old stock entries (including old "sold" ones) are NOT changed: they stay in the history exactly as recorded.
