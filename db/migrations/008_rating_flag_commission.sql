-- Run this if you already deployed an earlier version.

ALTER TABLE doctors ADD COLUMN IF NOT EXISTS seriousness_rating SMALLINT CHECK (seriousness_rating BETWEEN 1 AND 5);
ALTER TABLE doctors ADD COLUMN IF NOT EXISTS flagged_invalid BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE doctors ADD COLUMN IF NOT EXISTS flag_reason TEXT;
ALTER TABLE doctors ADD COLUMN IF NOT EXISTS flagged_by INTEGER REFERENCES users(id);
ALTER TABLE doctors ADD COLUMN IF NOT EXISTS flagged_at TIMESTAMPTZ;

ALTER TABLE chemists ADD COLUMN IF NOT EXISTS flagged_invalid BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE chemists ADD COLUMN IF NOT EXISTS flag_reason TEXT;
ALTER TABLE chemists ADD COLUMN IF NOT EXISTS flagged_by INTEGER REFERENCES users(id);
ALTER TABLE chemists ADD COLUMN IF NOT EXISTS flagged_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS doctor_commission_payments (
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
CREATE INDEX IF NOT EXISTS idx_commission_payments_doctor ON doctor_commission_payments (doctor_id, payment_date DESC);
