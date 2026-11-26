-- Run this if you already deployed an earlier version.

-- 1. Richer product records (Products tab in the admin portal)
ALTER TABLE products ADD COLUMN IF NOT EXISTS pack_size VARCHAR(50);
ALTER TABLE products ADD COLUMN IF NOT EXISTS mrp NUMERIC(10,2) CHECK (mrp >= 0);
ALTER TABLE products ADD COLUMN IF NOT EXISTS description TEXT;
ALTER TABLE products ADD COLUMN IF NOT EXISTS sample_available BOOLEAN NOT NULL DEFAULT TRUE;

-- 2. Remove visits left behind by records deleted earlier (they showed up in
--    reports as "Deleted record"). Replies and sample lines go with them.
DELETE FROM visits v
WHERE (v.entity_type = 'doctor'  AND NOT EXISTS (SELECT 1 FROM doctors  d WHERE d.id = v.entity_id))
   OR (v.entity_type = 'chemist' AND NOT EXISTS (SELECT 1 FROM chemists c WHERE c.id = v.entity_id));

-- 3. From now on, deleting a doctor/chemist always deletes its visits too
CREATE OR REPLACE FUNCTION delete_record_visits() RETURNS trigger AS $$
BEGIN
    DELETE FROM visits WHERE entity_type = TG_ARGV[0] AND entity_id = OLD.id;
    RETURN OLD;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_doctors_delete_visits ON doctors;
CREATE TRIGGER trg_doctors_delete_visits AFTER DELETE ON doctors
    FOR EACH ROW EXECUTE FUNCTION delete_record_visits('doctor');
DROP TRIGGER IF EXISTS trg_chemists_delete_visits ON chemists;
CREATE TRIGGER trg_chemists_delete_visits AFTER DELETE ON chemists
    FOR EACH ROW EXECUTE FUNCTION delete_record_visits('chemist');
