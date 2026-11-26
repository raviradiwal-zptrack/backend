-- Run this on an existing database (safe to run twice).
-- 1) MR Day: which weekdays a doctor takes MR calls (NULL = all six days, any time)
ALTER TABLE doctors ADD COLUMN IF NOT EXISTS mr_days JSONB;
-- 2) Products a doctor prescribes
CREATE TABLE IF NOT EXISTS doctor_products (
    id          SERIAL PRIMARY KEY,
    doctor_id   INTEGER NOT NULL REFERENCES doctors(id) ON DELETE CASCADE,
    product_id  INTEGER NOT NULL REFERENCES products(id),
    notes       TEXT,
    added_by    INTEGER REFERENCES users(id),
    added_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (doctor_id, product_id)
);
CREATE INDEX IF NOT EXISTS idx_doctor_products_doctor ON doctor_products (doctor_id);
