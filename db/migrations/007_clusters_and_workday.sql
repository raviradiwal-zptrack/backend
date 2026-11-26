-- Run this if you already deployed an earlier version.

CREATE TABLE IF NOT EXISTS clusters (
    id           SERIAL PRIMARY KEY,
    name         VARCHAR(100) UNIQUE NOT NULL,
    active       BOOLEAN NOT NULL DEFAULT TRUE,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS mr_cluster_assignments (
    id           SERIAL PRIMARY KEY,
    user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    cluster_id   INTEGER NOT NULL REFERENCES clusters(id) ON DELETE CASCADE,
    UNIQUE (user_id, cluster_id)
);

CREATE TABLE IF NOT EXISTS work_days (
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
    UNIQUE (user_id, work_date)
);

CREATE TABLE IF NOT EXISTS work_day_clusters (
    id            SERIAL PRIMARY KEY,
    work_day_id   INTEGER NOT NULL REFERENCES work_days(id) ON DELETE CASCADE,
    cluster_id    INTEGER NOT NULL REFERENCES clusters(id),
    UNIQUE (work_day_id, cluster_id)
);

CREATE INDEX IF NOT EXISTS idx_work_days_user_date ON work_days (user_id, work_date DESC);

INSERT INTO clusters (name)
SELECT v FROM (VALUES ('Karadi'), ('Viman Nagar'), ('Chandan Nagar'), ('Kothrud'), ('Camp')) AS t(v)
WHERE NOT EXISTS (SELECT 1 FROM clusters WHERE clusters.name = t.v);
