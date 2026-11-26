-- ============================================================================
-- Zivanta Field Tracker: upgrade an EXISTING v2.15 database to v2.16.0
-- Paste ALL of this into the Neon SQL Editor and press Run.
--  * It only ADDS tables, columns and indexes. Nothing is deleted, dropped or rewritten.
--  * Safe to run more than once, and safe if you already ran the v2.15 script. All-or-nothing: if anything fails, nothing changes.
-- (A brand-new install does NOT need this: schema.sql already contains everything.)
-- ============================================================================
BEGIN;

-- Who OWNS a doctor / chemist. NULL = the MR who added it (created_by), which is how every record behaved until now.
-- created_by is never changed: it stays the record of who really added it (and who gets the credit for "new doctors" targets).
ALTER TABLE doctors  ADD COLUMN IF NOT EXISTS owner_id INTEGER REFERENCES users(id);
ALTER TABLE chemists ADD COLUMN IF NOT EXISTS owner_id INTEGER REFERENCES users(id);
CREATE INDEX IF NOT EXISTS idx_doctors_owner  ON doctors (owner_id)  WHERE owner_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_chemists_owner ON chemists (owner_id) WHERE owner_id IS NOT NULL;

-- The message the Admin publishes for the MRs' Wall (one per day; the Wall shows the latest published one)
CREATE TABLE IF NOT EXISTS daily_messages (
    id           SERIAL PRIMARY KEY,
    message_date DATE NOT NULL UNIQUE,
    message      TEXT NOT NULL,
    created_by   INTEGER REFERENCES users(id),
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Visit reminders an MR sets on a doctor or chemist
CREATE TABLE IF NOT EXISTS visit_reminders (
    id           SERIAL PRIMARY KEY,
    user_id      INTEGER NOT NULL REFERENCES users(id),
    entity_type  VARCHAR(10) NOT NULL CHECK (entity_type IN ('doctor','chemist')),
    entity_id    INTEGER NOT NULL,
    remind_date  DATE NOT NULL,
    remind_time  TIME NOT NULL DEFAULT '09:00',
    purpose      VARCHAR(200) NOT NULL,
    status       VARCHAR(10) NOT NULL DEFAULT 'open' CHECK (status IN ('open','done')),
    completed_at TIMESTAMPTZ,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_visit_reminders_user ON visit_reminders (user_id, status, remind_date);
CREATE INDEX IF NOT EXISTS idx_visit_reminders_entity ON visit_reminders (entity_type, entity_id);

COMMIT;
