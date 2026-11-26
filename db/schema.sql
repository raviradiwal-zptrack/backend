-- Zivanta Field Tracker — PostgreSQL schema
-- Run on Neon (or any Postgres 15+). Requires the "cube" and "earthdistance"
-- extensions for lat/long nearby-search (both are available on Neon).

CREATE EXTENSION IF NOT EXISTS cube;
CREATE EXTENSION IF NOT EXISTS earthdistance;
CREATE EXTENSION IF NOT EXISTS pg_trgm;   -- fuzzy text search for the search box

-- ============ USERS (MRs + admin) ============
CREATE TABLE users (
    id              SERIAL PRIMARY KEY,
    username        VARCHAR(50) UNIQUE NOT NULL,
    password_hash   TEXT NOT NULL,
    full_name       VARCHAR(120) NOT NULL,
    -- 'mr' = Medical Representative, 'super' = Super User, 'admin' = Admin
    role            VARCHAR(20) NOT NULL DEFAULT 'mr' CHECK (role IN ('mr','super','admin')),
    phone           VARCHAR(20),
    -- profile, kept up to date by the person themselves in the MR app
    email           VARCHAR(120),
    -- the admin decides, person by person: is a selfie mandatory (default YES), and may they pick one from the gallery (default NO)
    selfie_mandatory       BOOLEAN NOT NULL DEFAULT TRUE,
    gallery_upload_allowed BOOLEAN NOT NULL DEFAULT FALSE,
    birthday        DATE,
    photo_url       TEXT,
    active          BOOLEAN NOT NULL DEFAULT TRUE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ============ DOCTORS ============
CREATE TABLE doctors (
    id                    SERIAL PRIMARY KEY,
    name                  VARCHAR(150) NOT NULL,
    qualification         VARCHAR(150),
    speciality            VARCHAR(150),
    hospital_name         VARCHAR(200),
    address               TEXT,
    lat                   DOUBLE PRECISION,
    lng                   DOUBLE PRECISION,
    city                  VARCHAR(100),
    locality              VARCHAR(100),
    rx_status             VARCHAR(10) NOT NULL DEFAULT 'NON_RX',  -- RX | NON_RX (a new doctor starts as a target)
    core_status            VARCHAR(10) NOT NULL DEFAULT 'CORE', -- CORE | NON_CORE
    anniversary_date       DATE,
    birthday_date          DATE,
    gifting_details        TEXT,
    prescription_details   TEXT,
    monthly_sales_generation NUMERIC(12,2),
    doctor_commission_details TEXT,
    -- how this doctor is paid: ADVANCE_BILL (advance on bill basis) | ADVANCE_LUMPSUM | MONTHLY | NONE (no commission); NULL = not set yet
    commission_type          VARCHAR(20) CHECK (commission_type IS NULL OR commission_type IN ('ADVANCE_BILL','ADVANCE_LUMPSUM','MONTHLY','NONE')),
    special_notes           TEXT,
    -- 1-5: how seriously this doctor is engaging with the product, set by
    -- the MR, applies whether the doctor is prescribing (RX) or still a
    -- target (Non-RX) — this is about engagement/intent, not RX status.
    rating                   SMALLINT CHECK (rating BETWEEN 1 AND 5),
    -- An MR can flag a doctor record as wrong/invalid (bad listing, doesn't
    -- exist, duplicate) but cannot delete it themselves — only an admin can,
    -- from the admin portal, after reviewing the flag.
    flagged_invalid          BOOLEAN NOT NULL DEFAULT FALSE,
    flag_reason              TEXT,
    flagged_by               INTEGER REFERENCES users(id),
    flagged_at                TIMESTAMPTZ,
    -- MR Day: which weekdays (mon..sat) this doctor takes MR calls and in what
    -- hours, e.g. {"mon":{"available":true,"from":"10:00","to":"13:00"},...}.
    -- NULL = the default: all six days, any time.
    mr_days                   JSONB,
    mobile_number             VARCHAR(20),   -- optional, added after the doctor is created
    created_by             INTEGER REFERENCES users(id),
    owner_id               INTEGER REFERENCES users(id),   -- v2.16: the owner an Admin can change; NULL = the MR who added it
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_doctors_name_trgm ON doctors USING gin (name gin_trgm_ops);
CREATE INDEX idx_doctors_city ON doctors (city);
CREATE INDEX idx_doctors_locality ON doctors (locality);
CREATE INDEX idx_doctors_rx ON doctors (rx_status);
CREATE INDEX idx_doctors_core ON doctors (core_status);
CREATE INDEX idx_doctors_latlng ON doctors USING gist (ll_to_earth(lat, lng));

-- ============ CHEMISTS ============
CREATE TABLE chemists (
    id                    SERIAL PRIMARY KEY,
    chemist_name          VARCHAR(150) NOT NULL,
    is_dummy              BOOLEAN NOT NULL DEFAULT FALSE,   -- the single 'Doctor Billing Chemist' placeholder (RX doctors with no chemist)
    store_name             VARCHAR(200),
    address                 TEXT,
    lat                     DOUBLE PRECISION,
    lng                     DOUBLE PRECISION,
    city                    VARCHAR(100),
    locality                VARCHAR(100),
    -- 1-5, same meaning as a doctor's rating — how engaged/valuable this
    -- chemist relationship is.
    rating                   SMALLINT CHECK (rating BETWEEN 1 AND 5),
    -- How this chemist bills Zivanta's stock through: they buy and bill
    -- directly ('own'), everything routes through a distributor
    -- ('distributor'), or a mix of both ('hybrid').
    billing_category         VARCHAR(20) CHECK (billing_category IN ('own','distributor','hybrid')),
    return_requests          TEXT,
    scheme_commission_details TEXT,
    special_notes             TEXT,
    -- Same flag-don't-delete pattern as doctors — see that table's comment.
    flagged_invalid           BOOLEAN NOT NULL DEFAULT FALSE,
    flag_reason               TEXT,
    flagged_by                INTEGER REFERENCES users(id),
    flagged_at                 TIMESTAMPTZ,
    mobile_number              VARCHAR(20),   -- optional, added after the chemist is created
    created_by               INTEGER REFERENCES users(id),
    owner_id                 INTEGER REFERENCES users(id),   -- v2.16: the owner an Admin can change; NULL = the MR who added it
    created_at                TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at                TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_chemists_name_trgm ON chemists USING gin (chemist_name gin_trgm_ops);
CREATE INDEX idx_chemists_city ON chemists (city);
CREATE INDEX idx_chemists_locality ON chemists (locality);
CREATE INDEX idx_chemists_latlng ON chemists USING gist (ll_to_earth(lat, lng));

-- ============ PRODUCTS (Zivanta's catalog) ============
CREATE TABLE products (
    id           SERIAL PRIMARY KEY,
    name         VARCHAR(150) NOT NULL,
    range        VARCHAR(50),              -- e.g. 'ZivCartiva', 'ZivNeuralth'
    sku_code     VARCHAR(50) UNIQUE,
    unit         VARCHAR(20) DEFAULT 'strip', -- strip | bottle | box | vial etc.
    pack_size    VARCHAR(50),              -- e.g. '10 x 10 tablets'
    mrp          NUMERIC(10,2) CHECK (mrp >= 0),
    description  TEXT,
    -- When FALSE the product is hidden from the MR app's Samples list
    -- (it can still be used for stock tracking).
    sample_available BOOLEAN NOT NULL DEFAULT TRUE,
    active       BOOLEAN NOT NULL DEFAULT TRUE,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_products_range ON products (range);

-- ============ DOCTOR <-> CHEMIST LINKS ============
-- The relationship itself: which chemists a doctor's prescriptions route through.
CREATE TABLE doctor_chemist_links (
    id                    SERIAL PRIMARY KEY,
    doctor_id             INTEGER NOT NULL REFERENCES doctors(id) ON DELETE CASCADE,
    chemist_id            INTEGER NOT NULL REFERENCES chemists(id) ON DELETE CASCADE,
    notes                 TEXT,
    created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (doctor_id, chemist_id)
);

-- ============ DOCTOR <-> CHEMIST <-> PRODUCT ============
-- The specific products that flow from a given doctor through a given
-- chemist — this is what lets you see "Dr. A's ZivCartiva-Forte scripts
-- get filled at Chemist X" vs "Dr. B's ZivNeuralth-CR scripts also go
-- through Chemist X". One row per doctor+chemist+product combination.
CREATE TABLE doctor_chemist_products (
    id            SERIAL PRIMARY KEY,
    doctor_id     INTEGER NOT NULL REFERENCES doctors(id) ON DELETE CASCADE,
    chemist_id    INTEGER NOT NULL REFERENCES chemists(id) ON DELETE CASCADE,
    product_id    INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    notes         TEXT,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (doctor_id, chemist_id, product_id)
);

-- ============ PRODUCTS A DOCTOR PRESCRIBES ============
-- Any MR can add a product to a doctor's list; only an admin can edit its
-- note or remove it.
CREATE TABLE doctor_products (
    id          SERIAL PRIMARY KEY,
    doctor_id   INTEGER NOT NULL REFERENCES doctors(id) ON DELETE CASCADE,
    product_id  INTEGER NOT NULL REFERENCES products(id),
    quantity    INTEGER CHECK (quantity > 0),   -- how many per month the doctor prescribes (optional)
    notes       TEXT,
    added_by    INTEGER REFERENCES users(id),
    added_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (doctor_id, product_id)
);
CREATE INDEX idx_doctor_products_doctor ON doctor_products (doctor_id);

CREATE INDEX idx_dcp_doctor ON doctor_chemist_products (doctor_id);
CREATE INDEX idx_dcp_chemist ON doctor_chemist_products (chemist_id);
CREATE INDEX idx_dcp_product ON doctor_chemist_products (product_id);

-- ============ CHEMIST STOCK (current snapshot per product) ============
-- One row per chemist+product. quantity_available is the current level
-- (updated whenever an MR checks stock); quantity_supplied_total is a
-- running total of everything ever supplied to that chemist for that
-- product, so you can see both "what's on the shelf now" and "how much
-- have we given them overall."
CREATE TABLE chemist_stock (
    id                      SERIAL PRIMARY KEY,
    chemist_id              INTEGER NOT NULL REFERENCES chemists(id) ON DELETE CASCADE,
    product_id              INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    quantity_available       INTEGER NOT NULL DEFAULT 0,
    quantity_supplied_total  INTEGER NOT NULL DEFAULT 0,
    last_checked_at          TIMESTAMPTZ,
    last_supplied_at         TIMESTAMPTZ,
    updated_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (chemist_id, product_id)
);

-- ============ SAMPLES HELD BY EACH MR ============
-- The Admin issues samples to an MR (kind 'issue') or takes some back (kind 'return'), with the date.
-- What the MR gives to doctors is already in visit_samples; the balance = issued - returned - given.
-- ============ v2.15: settings, audit log, call plan, targets ============
CREATE TABLE app_settings (
    key        VARCHAR(60) PRIMARY KEY,
    value      JSONB NOT NULL,
    updated_by INTEGER REFERENCES users(id),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE audit_log (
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
CREATE INDEX idx_audit_at ON audit_log (at DESC);
CREATE INDEX idx_audit_user ON audit_log (user_id, at DESC);
CREATE INDEX idx_audit_action ON audit_log (action, at DESC);
CREATE TABLE call_plan (
    id          SERIAL PRIMARY KEY,
    user_id     INTEGER NOT NULL REFERENCES users(id),
    plan_date   DATE NOT NULL,
    entity_type VARCHAR(10) NOT NULL CHECK (entity_type IN ('doctor','chemist')),
    entity_id   INTEGER NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    assigned_by INTEGER REFERENCES users(id),
    handed_from INTEGER REFERENCES users(id),
    UNIQUE (user_id, plan_date, entity_type, entity_id)
);
CREATE INDEX idx_call_plan_day ON call_plan (plan_date, user_id);
CREATE TABLE mr_targets (
    id       SERIAL PRIMARY KEY,
    user_id  INTEGER NOT NULL REFERENCES users(id),
    month    DATE NOT NULL,
    metric   VARCHAR(30) NOT NULL CHECK (metric IN ('calls','doctor_calls','chemist_calls','unique_doctors','new_doctors','rx_conversions')),
    target   INTEGER NOT NULL CHECK (target >= 0),
    UNIQUE (user_id, month, metric)
);

CREATE TABLE doctor_conversions (
    id SERIAL PRIMARY KEY, doctor_id INTEGER NOT NULL REFERENCES doctors(id) ON DELETE CASCADE, user_id INTEGER REFERENCES users(id),
    changed_by INTEGER REFERENCES users(id), from_status VARCHAR(12), converted_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_doctor_conversions_user ON doctor_conversions (user_id, converted_at);

CREATE TABLE daily_messages (
    id           SERIAL PRIMARY KEY,
    message_date DATE NOT NULL UNIQUE,
    message      TEXT NOT NULL,
    created_by   INTEGER REFERENCES users(id),
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE visit_reminders (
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
CREATE INDEX idx_visit_reminders_user ON visit_reminders (user_id, status, remind_date);
CREATE INDEX idx_visit_reminders_entity ON visit_reminders (entity_type, entity_id);
-- v2.19: to-do tasks the Admin pastes in (one line = one task) for an MR's Wall
CREATE TABLE wall_tasks (
    id           SERIAL PRIMARY KEY,
    user_id      INTEGER NOT NULL REFERENCES users(id),
    title        VARCHAR(200) NOT NULL,
    status       VARCHAR(10) NOT NULL DEFAULT 'open' CHECK (status IN ('open','done')),
    completed_at TIMESTAMPTZ,
    created_by   INTEGER REFERENCES users(id),
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_wall_tasks_user ON wall_tasks (user_id, status, created_at);
CREATE INDEX idx_doctors_owner  ON doctors (owner_id)  WHERE owner_id IS NOT NULL;
CREATE INDEX idx_chemists_owner ON chemists (owner_id) WHERE owner_id IS NOT NULL;

CREATE TABLE mr_sample_issues (
    id          SERIAL PRIMARY KEY,
    user_id     INTEGER NOT NULL REFERENCES users(id),
    product_id  INTEGER NOT NULL REFERENCES products(id),
    kind        VARCHAR(10) NOT NULL DEFAULT 'issue' CHECK (kind IN ('issue','return')),
    quantity    INTEGER NOT NULL CHECK (quantity > 0),
    issued_on   DATE NOT NULL,                 -- the date the samples were handed over
    note        TEXT,
    issued_by   INTEGER REFERENCES users(id),  -- the admin who recorded it
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_mr_sample_issues_mr ON mr_sample_issues (user_id, product_id, issued_on);

-- ============ STOCK COUNTS AND DELIVERIES (one event = who, when, which products, note, optional photo) ============
-- An MR records 'count' (Counted on shelf); only the admin records 'delivery' (newly delivered stock).
CREATE TABLE chemist_stock_events (
    id            SERIAL PRIMARY KEY,
    chemist_id    INTEGER NOT NULL REFERENCES chemists(id) ON DELETE CASCADE,
    kind          VARCHAR(10) NOT NULL CHECK (kind IN ('count','delivery')),
    user_id       INTEGER REFERENCES users(id),
    notes         TEXT,
    evidence_url  TEXT,                 -- optional: a selfie or any photo
    evidence_type VARCHAR(10),
    photo_source  VARCHAR(10) CHECK (photo_source IN ('camera','gallery')),
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_stock_events_chemist ON chemist_stock_events (chemist_id, created_at DESC);

-- ============ CHEMIST STOCK LOG (the ledger / history) ============
-- Every stock check or supply event, so you get real in-depth history —
-- not just a current snapshot. entry_type 'supply' increases the running
-- total and available count; 'check' just records what was counted on
-- shelf without implying anything was delivered.
CREATE TABLE chemist_stock_log (
    id             SERIAL PRIMARY KEY,
    chemist_id     INTEGER NOT NULL REFERENCES chemists(id) ON DELETE CASCADE,
    product_id     INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    entry_type     VARCHAR(10) NOT NULL CHECK (entry_type IN ('supply','check','sold')),   -- 'sold' only exists on OLD entries; it can no longer be recorded
    quantity       INTEGER NOT NULL,
    notes          TEXT,
    user_id        INTEGER REFERENCES users(id),
    logged_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    event_id       INTEGER REFERENCES chemist_stock_events(id) ON DELETE CASCADE   -- the count / delivery this line belongs to
);

CREATE INDEX idx_stock_log_chemist_product ON chemist_stock_log (chemist_id, product_id, logged_at DESC);

-- ============ PAYMENTS RECEIVED FROM A CHEMIST ============
-- Any MR can record one; only an admin edits or deletes it.
CREATE TABLE chemist_payments (
    id            SERIAL PRIMARY KEY,
    chemist_id    INTEGER NOT NULL REFERENCES chemists(id) ON DELETE CASCADE,
    amount        NUMERIC(12,2) NOT NULL CHECK (amount > 0),
    payment_date  DATE NOT NULL,
    mode          VARCHAR(20) NOT NULL DEFAULT 'cash' CHECK (mode IN ('cash','upi','cheque','bank_transfer','other')),
    reference     VARCHAR(100),        -- cheque number, UPI / bank reference
    notes         TEXT,
    evidence_url  TEXT,                -- optional photo or PDF
    evidence_type VARCHAR(10),
    logged_by     INTEGER REFERENCES users(id),
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_chemist_payments_chemist ON chemist_payments (chemist_id, payment_date DESC);


-- ============ VISITS / COMMENTS (the "Instagram feed") ============
-- one table for both doctor and chemist visit-comments
CREATE TABLE visits (
    id             SERIAL PRIMARY KEY,
    entity_type    VARCHAR(10) NOT NULL CHECK (entity_type IN ('doctor','chemist')),
    entity_id      INTEGER NOT NULL,
    user_id        INTEGER NOT NULL REFERENCES users(id),
    comment_text   TEXT,
    photo_url      TEXT,
    photo_source   VARCHAR(10) CHECK (photo_source IN ('camera', 'gallery')),   -- how the picture got there (as the app reported it)
    photo_uploaded_at TIMESTAMPTZ,
    -- 'visit' (default, a regular logged visit) requires lat/lng + a live
    -- selfie — enforced in routes/visits.js. 'samples' is also a regular
    -- visit (same capture rule) but its comment_text is auto-generated
    -- from the products+quantities given, not freely typed. 'gift' only
    -- requires photo_url (any photo, can be from the gallery, not the
    -- live camera) — no location, no selfie.
    category       VARCHAR(10) NOT NULL DEFAULT 'visit' CHECK (category IN ('visit','samples','gift')),
    -- As of v1.3.0, lat/lng and photo_url (a verification selfie) are
    -- REQUIRED on every visit, not just the first — enforced by the API
    -- (routes/visits.js), which rejects a POST missing any of them.
    -- is_first_visit is auto-detected server-side: true only when this is
    -- the first visit ever logged for that doctor/chemist.
    lat            DOUBLE PRECISION,
    lng            DOUBLE PRECISION,
    is_first_visit BOOLEAN NOT NULL DEFAULT FALSE,
    -- Snapshot of the doctor's rx_status at the moment this was logged
    -- (NULL for chemist entries). Lets the feed show, in hindsight, how
    -- many visits happened while a doctor was still a target (amber)
    -- before they converted to prescribing — the doctor's CURRENT status
    -- would overwrite that history, so it's captured once, at insert time.
    doctor_rx_status_at_time VARCHAR(10),
    visited_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    distance_m     INTEGER,                         -- v2.15: metres between the call location and the saved location of the doctor / chemist
    location_status VARCHAR(10) CHECK (location_status IN ('ok','far','unknown')),
    client_request_id VARCHAR(60),                  -- v2.15: set by the phone so a call uploaded later is never saved twice
    is_manager_call BOOLEAN NOT NULL DEFAULT FALSE,  -- v2.23: a call made together with a manager
    manager_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_visits_far ON visits (visited_at) WHERE location_status = 'far';
CREATE UNIQUE INDEX idx_visits_client_request ON visits (user_id, client_request_id) WHERE client_request_id IS NOT NULL;

CREATE INDEX idx_visits_entity ON visits (entity_type, entity_id, visited_at DESC);
CREATE INDEX idx_visits_visited_at ON visits (visited_at);
CREATE INDEX idx_visits_user ON visits (user_id);

-- ============ VISIT REPLIES (admin <-> MR chat thread on a visit) ============
-- Lets you (admin) leave a question or comment directly under a specific
-- visit entry, and the MR replies right there instead of over WhatsApp/
-- phone calls. Any user (admin or MR) can post; both see the same thread.
-- ============ VISIT SAMPLES (which products, how many, per visit) ============
-- Samples used to live only in the comment text. Structured rows let
-- reports filter by product and total up what was given.
CREATE TABLE visit_samples (
    id          SERIAL PRIMARY KEY,
    visit_id    INTEGER NOT NULL REFERENCES visits(id) ON DELETE CASCADE,
    product_id  INTEGER NOT NULL REFERENCES products(id),
    quantity    INTEGER NOT NULL CHECK (quantity > 0)
);
CREATE INDEX idx_visit_samples_visit ON visit_samples (visit_id);
CREATE INDEX idx_visit_samples_product ON visit_samples (product_id);
-- Keeps date-range / per-MR reports fast
CREATE INDEX idx_visits_user_visited_at ON visits (user_id, visited_at DESC);
CREATE INDEX idx_stock_log_user_logged_at ON chemist_stock_log (user_id, logged_at);

CREATE TABLE visit_replies (
    id             SERIAL PRIMARY KEY,
    visit_id       INTEGER NOT NULL REFERENCES visits(id) ON DELETE CASCADE,
    user_id        INTEGER NOT NULL REFERENCES users(id),
    message        TEXT NOT NULL,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_visit_replies_visit ON visit_replies (visit_id, created_at ASC);

-- ============ DOCTOR COMMISSION PAYMENTS ============
-- A structured log of actual commission payments made to a doctor —
-- separate from the regular visit/comment feed, since this is financial
-- record-keeping with evidence attached (a photo or PDF proving the
-- payment), not a conversational note.
CREATE TABLE doctor_commission_payments (
    id             SERIAL PRIMARY KEY,
    doctor_id      INTEGER NOT NULL REFERENCES doctors(id) ON DELETE CASCADE,
    amount         NUMERIC(10,2) NOT NULL,
    payment_date   DATE NOT NULL,
    evidence_url   TEXT,
    evidence_type  VARCHAR(10) CHECK (evidence_type IN ('image','pdf')),
    notes          TEXT,
    logged_by      INTEGER REFERENCES users(id),
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_commission_payments_doctor ON doctor_commission_payments (doctor_id, payment_date DESC);

-- ============ REVERSE GEOCODE CACHE ============
-- Auto-fills city/locality/sub-locality from lat/lng when adding a new
-- doctor or chemist. Uses the free OpenStreetMap Nominatim service (no
-- API key, no billing) rather than Google's Geocoding API, since this
-- fires on every single add/edit and a paid-per-call service here would
-- undercut the point of keeping Google usage tight. Cached indefinitely
-- per ~110m grid cell (2 decimal places) since a place's address doesn't
-- change, and to stay polite to Nominatim's shared free service.
CREATE TABLE reverse_geocode_cache (
    id            SERIAL PRIMARY KEY,
    cache_key     VARCHAR(50) UNIQUE NOT NULL,  -- e.g. "18.51,73.81"
    lat           DOUBLE PRECISION NOT NULL,
    lng           DOUBLE PRECISION NOT NULL,
    city          VARCHAR(100),
    locality      VARCHAR(100),
    address_json  JSONB,                        -- the raw address, re-read against your list of areas
    fetched_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ============ DELETING A RECORD DELETES ITS VISITS ============
-- visits point at a doctor/chemist by type + id (not a normal foreign key),
-- so without this a deleted doctor/chemist left "Deleted record" rows in
-- reports. This removes them (their replies and sample lines go with them).
CREATE OR REPLACE FUNCTION delete_record_visits() RETURNS trigger AS $$
BEGIN
    DELETE FROM visits WHERE entity_type = TG_ARGV[0] AND entity_id = OLD.id;
    RETURN OLD;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_doctors_delete_visits AFTER DELETE ON doctors
    FOR EACH ROW EXECUTE FUNCTION delete_record_visits('doctor');
CREATE TRIGGER trg_chemists_delete_visits AFTER DELETE ON chemists
    FOR EACH ROW EXECUTE FUNCTION delete_record_visits('chemist');

-- ============ CLUSTERS (named territories, e.g. "Karadi", "Viman Nagar") ============
-- ============ CITIES AND CLUSTERS ============
-- The admin keeps these lists. A cluster (a group of areas an MR covers) belongs to a city.
-- MRs pick clusters at Start Day; doctors and chemists belong to a cluster.
CREATE TABLE cities (
    id           SERIAL PRIMARY KEY,
    name         VARCHAR(100) NOT NULL,
    active       BOOLEAN NOT NULL DEFAULT TRUE,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX uq_cities_name ON cities (lower(name));

CREATE TABLE clusters (
    id           SERIAL PRIMARY KEY,
    name         VARCHAR(100) NOT NULL,
    city_id      INTEGER REFERENCES cities(id),
    active       BOOLEAN NOT NULL DEFAULT TRUE,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX uq_clusters_city_name ON clusters (COALESCE(city_id, 0), lower(name));

-- every doctor and chemist can belong to one cluster

-- Which clusters a given MR is allowed to pick from at Start Day. If an
-- MR has no rows here, they see every active cluster (a sensible default
-- until an admin explicitly assigns a subset).
CREATE TABLE mr_cluster_assignments (
    id           SERIAL PRIMARY KEY,
    user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    cluster_id   INTEGER NOT NULL REFERENCES clusters(id) ON DELETE CASCADE,
    UNIQUE (user_id, cluster_id)
);

-- ============ WORK DAYS (Start Day / End Day) ============
-- One row per MR per calendar day. Start Day captures the cluster(s)
-- chosen for that day plus GPS location; End Day captures GPS location
-- again and closes it out. status prevents starting the same day twice
-- or ending a day that was never started.
CREATE TABLE work_days (
    id            SERIAL PRIMARY KEY,
    user_id       INTEGER NOT NULL REFERENCES users(id),
    work_date     DATE NOT NULL,
    status        VARCHAR(10) NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
    start_lat     DOUBLE PRECISION,
    start_lng     DOUBLE PRECISION,
    started_at    TIMESTAMPTZ,
    end_lat       DOUBLE PRECISION,
    end_lng       DOUBLE PRECISION,
    ended_at      TIMESTAMPTZ,
    -- what kind of day: chosen by the MR at Start Day, editable afterwards
    day_type      VARCHAR(20) NOT NULL DEFAULT 'field_work'
                  CHECK (day_type IN ('field_work','team_meeting','team_bonding','training','office_work','travel','other')),
    day_note      VARCHAR(200),
    -- how the MR said they were feeling: 5 great .. 1 unwell (optional), with an optional message
    mood          SMALLINT CHECK (mood BETWEEN 1 AND 5),
    mood_note     VARCHAR(300),
    -- Field-work declaration at Start Day: {helmet,icard,brochure,samples} each true/false
    checklist     JSONB,
    UNIQUE (user_id, work_date)
);

CREATE TABLE work_day_clusters (
    id            SERIAL PRIMARY KEY,
    work_day_id   INTEGER NOT NULL REFERENCES work_days(id) ON DELETE CASCADE,
    cluster_id    INTEGER NOT NULL REFERENCES clusters(id),
    UNIQUE (work_day_id, cluster_id)
);

-- ============ CALENDAR: holidays, leave and non-field days set by the admin ============
-- user_id NULL = applies to every MR.
CREATE TABLE calendar_days (
    id          SERIAL PRIMARY KEY,
    mark_date   DATE NOT NULL,
    user_id     INTEGER REFERENCES users(id) ON DELETE CASCADE,
    day_type    VARCHAR(20) NOT NULL
                CHECK (day_type IN ('holiday','leave','leave_unpaid','team_meeting','team_bonding','training','office_work','travel','other')),
    title       VARCHAR(120),
    created_by  INTEGER REFERENCES users(id),
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX uq_calendar_days ON calendar_days (mark_date, COALESCE(user_id, 0), day_type);
CREATE INDEX idx_calendar_days_date ON calendar_days (mark_date);

CREATE INDEX idx_work_days_user_date ON work_days (user_id, work_date DESC);

-- A few starter clusters so Start Day isn't empty on a fresh install —
-- rename/add more directly in the database, or build an admin screen
-- for this later (same gap as adding MR logins today).
INSERT INTO cities (name) VALUES ('Pune');
INSERT INTO clusters (name, city_id) SELECT n, (SELECT id FROM cities WHERE name = 'Pune') FROM unnest(ARRAY['Karadi', 'Viman Nagar', 'Chandan Nagar', 'Kothrud', 'Camp']) AS n;

-- Handy seed for your own admin login (change the hash via the /auth/seed-admin
-- route or bcrypt it yourself before running this in production)
-- INSERT INTO users (username, password_hash, full_name, role)
-- VALUES ('ravi.admin', '<bcrypt-hash>', 'Ravi', 'admin');

-- v2.17.0: the locality list. These become Working clusters (Admin portal -> Working clusters: you can rename, add, deactivate).
-- A doctor / chemist's locality is chosen from this list only. Names that already exist (any capitals) are skipped, so it is safe to run twice.
INSERT INTO clusters (name, city_id, active)
SELECT v.name, (SELECT id FROM cities WHERE lower(name) = 'pune' LIMIT 1), TRUE
FROM (VALUES
    ('Sadashiv Peth'),
    ('Shaniwar Peth'),
    ('Narayan Peth'),
    ('Shukrawar Peth'),
    ('Budhwar Peth'),
    ('Raviwar Peth'),
    ('Somwar Peth'),
    ('Kasba Peth'),
    ('Rasta Peth'),
    ('Nana Peth'),
    ('Ganj Peth'),
    ('Bhavani Peth'),
    ('Guruwar Peth'),
    ('Deccan Gymkhana'),
    ('Shivajinagar'),
    ('Erandwane'),
    ('Navi Peth'),
    ('Dattawadi'),
    ('Parvati'),
    ('Swargate'),
    ('Gultekdi'),
    ('Market Yard'),
    ('Mukund Nagar'),
    ('Bibwewadi'),
    ('Sahakarnagar'),
    ('Dhankawadi'),
    ('Katraj'),
    ('Ambegaon'),
    ('Sinhagad Road'),
    ('Vadgaon Budruk'),
    ('Dhayari'),
    ('Karve Nagar'),
    ('Kothrud'),
    ('Warje'),
    ('Bavdhan'),
    ('Aundh'),
    ('Baner'),
    ('Pashan'),
    ('Gokhalenagar'),
    ('Model Colony'),
    ('Senapati Bapat Road'),
    ('Khadki'),
    ('Bopodi'),
    ('Dapodi'),
    ('Yerawada'),
    ('Sangamvadi'),
    ('Koregaon Park'),
    ('Kalyani Nagar'),
    ('Ghorpadi'),
    ('Wanowrie'),
    ('Fatima Nagar'),
    ('Kondhwa'),
    ('NIBM Road'),
    ('Undri'),
    ('Hadapsar'),
    ('Mundhwa'),
    ('Kharadi'),
    ('Viman Nagar'),
    ('Wadgaon Sheri'),
    ('Chandan Nagar'),
    ('Ramwadi'),
    ('Tingre Nagar'),
    ('Dhanori'),
    ('Vishrantwadi'),
    ('Lohegaon'),
    ('Wagholi'),
    ('Phursungi'),
    ('Manjari'),
    ('Shewalewadi'),
    ('Pisoli'),
    ('Mohammadwadi'),
    ('Lulla Nagar')
) AS v(name)
WHERE NOT EXISTS (SELECT 1 FROM clusters c WHERE lower(trim(c.name)) = lower(v.name));

-- v2.18.0: faster name search (the search boxes use "contains" matching, which a plain index cannot speed up). Adds only. Safe to run twice.
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE INDEX IF NOT EXISTS idx_doctors_name_trgm  ON doctors  USING gin (name gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_chemists_store_trgm ON chemists USING gin (store_name gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_chemists_name_trgm  ON chemists USING gin (chemist_name gin_trgm_ops);
