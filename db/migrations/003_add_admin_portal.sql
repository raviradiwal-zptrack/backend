-- Run this if you already deployed v1.0.0/v1.1.0. Adds the reply-thread
-- table (admin <-> MR chat on a visit) and a couple of indexes the new
-- admin daily-activity query relies on for performance.

CREATE TABLE IF NOT EXISTS visit_replies (
    id             SERIAL PRIMARY KEY,
    visit_id       INTEGER NOT NULL REFERENCES visits(id) ON DELETE CASCADE,
    user_id        INTEGER NOT NULL REFERENCES users(id),
    message        TEXT NOT NULL,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_visit_replies_visit ON visit_replies (visit_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_visits_visited_at ON visits (visited_at);
CREATE INDEX IF NOT EXISTS idx_visits_user ON visits (user_id);
