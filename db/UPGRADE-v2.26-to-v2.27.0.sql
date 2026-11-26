-- v2.27.0: doctors converted to RX are logged, and "Doctors converted to RX" becomes a target type.
-- The server also does this by itself when it starts; running it by hand is optional and safe to repeat.
CREATE TABLE IF NOT EXISTS doctor_conversions (
  id SERIAL PRIMARY KEY, doctor_id INTEGER NOT NULL REFERENCES doctors(id) ON DELETE CASCADE, user_id INTEGER REFERENCES users(id),
  changed_by INTEGER REFERENCES users(id), from_status VARCHAR(12), converted_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS idx_doctor_conversions_user ON doctor_conversions (user_id, converted_at);
ALTER TABLE mr_targets DROP CONSTRAINT IF EXISTS mr_targets_metric_check;
ALTER TABLE mr_targets ADD CONSTRAINT mr_targets_metric_check CHECK (metric IN ('calls','doctor_calls','chemist_calls','unique_doctors','new_doctors','rx_conversions'));
