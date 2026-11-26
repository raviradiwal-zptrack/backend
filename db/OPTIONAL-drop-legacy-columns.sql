-- ============================================================================
-- OPTIONAL clean-up. v2.15.0 works with or without this. Run it only when you are sure.
-- It permanently removes columns that nothing in the app uses any more:
--   doctors.doctor_photo_url, doctors.clinic_photo_url, chemists.chemist_photo_url   (old photo links; no screen uploads them)
--   doctors.cluster_id, chemists.cluster_id                                          (replaced in v2.9 by the MR's working cluster)
-- STEP 1: take a Neon branch first (Branches -> Create branch), then run the CHECK below and read the numbers.
-- ============================================================================

-- CHECK (run this first, on its own). All the numbers are 0 if nothing would be lost:
SELECT
  (SELECT COUNT(*) FROM doctors  WHERE doctor_photo_url  IS NOT NULL AND doctor_photo_url  <> '') AS doctor_photos,
  (SELECT COUNT(*) FROM doctors  WHERE clinic_photo_url  IS NOT NULL AND clinic_photo_url  <> '') AS clinic_photos,
  (SELECT COUNT(*) FROM chemists WHERE chemist_photo_url IS NOT NULL AND chemist_photo_url <> '') AS chemist_photos,
  (SELECT COUNT(*) FROM doctors  WHERE cluster_id IS NOT NULL)                                    AS doctors_with_cluster,
  (SELECT COUNT(*) FROM chemists WHERE cluster_id IS NOT NULL)                                    AS chemists_with_cluster;

-- If a photo count is above 0, those are old links to pictures that no screen can show or change; you can still keep the columns.
-- Only when you are happy, run the block below:
BEGIN;
ALTER TABLE doctors  DROP CONSTRAINT IF EXISTS doctors_cluster_fk;
ALTER TABLE chemists DROP CONSTRAINT IF EXISTS chemists_cluster_fk;
DROP INDEX IF EXISTS idx_doctors_cluster;
DROP INDEX IF EXISTS idx_chemists_cluster;
ALTER TABLE doctors  DROP COLUMN IF EXISTS doctor_photo_url;
ALTER TABLE doctors  DROP COLUMN IF EXISTS clinic_photo_url;
ALTER TABLE doctors  DROP COLUMN IF EXISTS cluster_id;
ALTER TABLE chemists DROP COLUMN IF EXISTS chemist_photo_url;
ALTER TABLE chemists DROP COLUMN IF EXISTS cluster_id;
COMMIT;
-- To undo: restore the Neon branch you took in step 1.
