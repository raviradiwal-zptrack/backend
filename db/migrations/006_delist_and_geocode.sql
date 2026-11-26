-- Run this if you already deployed an earlier version.

CREATE TABLE IF NOT EXISTS discovered_place_dismissals (
    id             SERIAL PRIMARY KEY,
    google_place_id VARCHAR(255) UNIQUE NOT NULL,
    dismissed_by   INTEGER REFERENCES users(id),
    reason         TEXT,
    dismissed_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS reverse_geocode_cache (
    id            SERIAL PRIMARY KEY,
    cache_key     VARCHAR(50) UNIQUE NOT NULL,
    lat           DOUBLE PRECISION NOT NULL,
    lng           DOUBLE PRECISION NOT NULL,
    city          VARCHAR(100),
    locality      VARCHAR(100),
    sub_locality  VARCHAR(100),
    fetched_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
