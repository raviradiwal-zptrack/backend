-- ============================================================================
-- Zivanta Field Tracker: upgrade an EXISTING v2.12 database straight to v2.16.0 (includes the v2.15 changes)
-- Paste ALL of this into the Neon SQL Editor and press Run.
--  * It only ADDS tables, columns and indexes. Nothing is deleted, dropped or rewritten.
--  * Safe to run more than once, and safe if you already ran the v2.15 script. All-or-nothing: if anything fails, nothing changes.
-- (A brand-new install does NOT need this: schema.sql already contains everything.)
-- ============================================================================
BEGIN;

-- ----- v2.15 -----

-- Settings the Admin can change (call-location distance, visit frequency, alert times ...)
CREATE TABLE IF NOT EXISTS app_settings (
    key        VARCHAR(60) PRIMARY KEY,
    value      JSONB NOT NULL,
    updated_by INTEGER REFERENCES users(id),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Call-location check: how far the MR was from the doctor's / chemist's saved location when the call was logged
ALTER TABLE visits ADD COLUMN IF NOT EXISTS distance_m INTEGER;
ALTER TABLE visits ADD COLUMN IF NOT EXISTS location_status VARCHAR(10) CHECK (location_status IN ('ok','far','unknown'));
CREATE INDEX IF NOT EXISTS idx_visits_far ON visits (visited_at) WHERE location_status = 'far';

-- Offline mode: a call saved on the phone and uploaded later must never be saved twice
ALTER TABLE visits ADD COLUMN IF NOT EXISTS client_request_id VARCHAR(60);
CREATE UNIQUE INDEX IF NOT EXISTS idx_visits_client_request ON visits (user_id, client_request_id) WHERE client_request_id IS NOT NULL;

-- Audit log: who changed or deleted what, and when
CREATE TABLE IF NOT EXISTS audit_log (
    id          BIGSERIAL PRIMARY KEY,
    at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    user_id     INTEGER,
    user_name   TEXT,
    role        VARCHAR(10),
    action      VARCHAR(60) NOT NULL,
    entity_type VARCHAR(20),
    entity_id   INTEGER,
    summary     TEXT NOT NULL,
    details     JSONB
);
CREATE INDEX IF NOT EXISTS idx_audit_at ON audit_log (at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_user ON audit_log (user_id, at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_action ON audit_log (action, at DESC);

-- Daily call plan: the doctors / chemists an MR plans to call on a day
CREATE TABLE IF NOT EXISTS call_plan (
    id          SERIAL PRIMARY KEY,
    user_id     INTEGER NOT NULL REFERENCES users(id),
    plan_date   DATE NOT NULL,
    entity_type VARCHAR(10) NOT NULL CHECK (entity_type IN ('doctor','chemist')),
    entity_id   INTEGER NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (user_id, plan_date, entity_type, entity_id)
);
CREATE INDEX IF NOT EXISTS idx_call_plan_day ON call_plan (plan_date, user_id);

-- Monthly targets per MR
CREATE TABLE IF NOT EXISTS mr_targets (
    id       SERIAL PRIMARY KEY,
    user_id  INTEGER NOT NULL REFERENCES users(id),
    month    DATE NOT NULL,                       -- the first day of the month
    metric   VARCHAR(30) NOT NULL CHECK (metric IN ('calls','doctor_calls','chemist_calls','unique_doctors','new_doctors')),
    target   INTEGER NOT NULL CHECK (target >= 0),
    UNIQUE (user_id, month, metric)
);

-- ----- v2.16 -----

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
