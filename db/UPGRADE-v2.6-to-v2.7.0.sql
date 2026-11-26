-- ============================================================================
-- Zivanta Field Tracker: upgrade an EXISTING v2.6.x database to v2.7.0
-- Paste ALL of this into the Neon SQL Editor and press Run.
--  * Safe to run more than once. All-or-nothing: if anything fails, nothing changes.
--  * Nothing is deleted. It adds cities, puts each cluster in a city, and gives every doctor
--    and chemist a cluster where the locality has the same name as a cluster.
-- (A brand-new install does NOT need this: schema.sql already contains everything.)
-- ============================================================================
BEGIN;

-- Cities, clusters that belong to a city, and a cluster on every doctor and chemist.

-- 1) cities: filled from the cities already written on your doctors and chemists
CREATE TABLE IF NOT EXISTS cities (
    id          SERIAL PRIMARY KEY,
    name        VARCHAR(100) NOT NULL,
    active      BOOLEAN NOT NULL DEFAULT TRUE,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_cities_name ON cities (lower(name));
INSERT INTO cities (name)
  SELECT DISTINCT btrim(c) FROM (SELECT city AS c FROM doctors UNION SELECT city FROM chemists) t
  WHERE c IS NOT NULL AND btrim(c) <> ''
ON CONFLICT DO NOTHING;

-- 2) a cluster belongs to a city; the same cluster name may exist in two cities
ALTER TABLE clusters ADD COLUMN IF NOT EXISTS city_id INTEGER REFERENCES cities(id);
ALTER TABLE clusters DROP CONSTRAINT IF EXISTS clusters_name_key;
CREATE UNIQUE INDEX IF NOT EXISTS uq_clusters_city_name ON clusters (COALESCE(city_id, 0), lower(name));

-- 3) doctors and chemists belong to a cluster
ALTER TABLE doctors  ADD COLUMN IF NOT EXISTS cluster_id INTEGER REFERENCES clusters(id);
ALTER TABLE chemists ADD COLUMN IF NOT EXISTS cluster_id INTEGER REFERENCES clusters(id);
CREATE INDEX IF NOT EXISTS idx_doctors_cluster  ON doctors (cluster_id);
CREATE INDEX IF NOT EXISTS idx_chemists_cluster ON chemists (cluster_id);

-- 4) fill in what we can from what you already have
--    a) each cluster gets the city most often written on records whose locality has the cluster's name
UPDATE clusters c SET city_id = sub.city_id FROM (
  SELECT DISTINCT ON (cl.id) cl.id AS cluster_id, ci.id AS city_id
  FROM clusters cl
  JOIN (SELECT city, locality FROM doctors UNION ALL SELECT city, locality FROM chemists) r ON lower(r.locality) = lower(cl.name)
  JOIN cities ci ON lower(ci.name) = lower(r.city)
  GROUP BY cl.id, ci.id
  ORDER BY cl.id, COUNT(*) DESC
) sub WHERE c.id = sub.cluster_id AND c.city_id IS NULL;
--    b) if you only have one city, every cluster without a city belongs to it
UPDATE clusters SET city_id = (SELECT id FROM cities LIMIT 1) WHERE city_id IS NULL AND (SELECT COUNT(*) FROM cities) = 1;
--    c) a doctor / chemist whose locality has the same name as a cluster (in the same city) joins that cluster
UPDATE doctors d SET cluster_id = c.id FROM clusters c
 WHERE d.cluster_id IS NULL AND lower(d.locality) = lower(c.name)
   AND (c.city_id IS NULL OR lower(d.city) = (SELECT lower(name) FROM cities WHERE id = c.city_id));
UPDATE chemists d SET cluster_id = c.id FROM clusters c
 WHERE d.cluster_id IS NULL AND lower(d.locality) = lower(c.name)
   AND (c.city_id IS NULL OR lower(d.city) = (SELECT lower(name) FROM cities WHERE id = c.city_id));

COMMIT;
