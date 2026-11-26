-- ============================================================================
-- Zivanta Field Tracker: upgrade an EXISTING v2.18 database to v2.19.0. Paste ALL into the Neon SQL Editor and press Run.
-- It only ADDS one new table (the Wall tasks). No existing data is touched. Safe to run twice.
-- ============================================================================
CREATE TABLE IF NOT EXISTS wall_tasks (
    id           SERIAL PRIMARY KEY,
    user_id      INTEGER NOT NULL REFERENCES users(id),
    title        VARCHAR(200) NOT NULL,
    status       VARCHAR(10) NOT NULL DEFAULT 'open' CHECK (status IN ('open','done')),
    completed_at TIMESTAMPTZ,
    created_by   INTEGER REFERENCES users(id),
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_wall_tasks_user ON wall_tasks (user_id, status, created_at);
