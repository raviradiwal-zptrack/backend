-- Run this on an existing v2.11 database (safe to run twice). Adds one table; nothing is changed or removed.
CREATE TABLE IF NOT EXISTS mr_sample_issues (
    id          SERIAL PRIMARY KEY,
    user_id     INTEGER NOT NULL REFERENCES users(id),
    product_id  INTEGER NOT NULL REFERENCES products(id),
    kind        VARCHAR(10) NOT NULL DEFAULT 'issue' CHECK (kind IN ('issue','return')),
    quantity    INTEGER NOT NULL CHECK (quantity > 0),
    issued_on   DATE NOT NULL,
    note        TEXT,
    issued_by   INTEGER REFERENCES users(id),
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_mr_sample_issues_mr ON mr_sample_issues (user_id, product_id, issued_on);
-- Samples already logged to doctors are NOT touched. They count against an MR's balance only from the date of the first issue to that MR (per product).
