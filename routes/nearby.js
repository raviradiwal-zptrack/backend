const express = require('express');
const pool = require('../db/pool');
const { chemistLabel, doctorLabel, doctorOwner, chemistOwner, ownerIdOf } = require('../utils/labels');
const { hasColumn } = require('../utils/schemaFlags');
const { requireAuth, requireStaff } = require('../middleware/auth');
const { pointInPolygon, polygonSelfIntersects } = require('../utils/geo');

const router = express.Router();
router.use(requireAuth);

// Extra facts the portal's map filters and pop-up use: who owns it, last call, mobile / chemist-link gaps, and (doctors) the commission type
const extraCols = (a, kind, hasCt) => `, ${ownerIdOf(a)} AS owner_id, (trim(COALESCE(${a}.mobile_number, '')) <> '') AS has_mobile, ${a}.mobile_number,
  (SELECT MAX(vx.visited_at) FROM visits vx WHERE vx.entity_type = '${kind}' AND vx.entity_id = ${a}.id AND vx.category IN ('visit', 'samples', 'gift') AND (vx.meet_status IS NULL OR vx.meet_status = 'met')) AS last_visit_at${kind === 'doctor'
    ? `, (SELECT COUNT(*) FROM doctor_chemist_links lk WHERE lk.doctor_id = ${a}.id)::int AS chem_links, ${hasCt ? a + '.commission_type' : 'NULL::text'} AS commission_type, ${a}.doctor_commission_details`
    : ''}`;

const MAX_RADIUS_KM = 25;
const DEFAULT_LIMIT = 500;
const MAX_LIMIT = 1000;

// GET /api/nearby?lat=18.52&lng=73.85&radius_km=3&type=doctor|chemist|both&q=&limit=500
// Returns everything within radius_km of the given point, nearest first,
// each row carrying distance_m. Uses the gist earth index, so it stays fast
// even with thousands of doctors. If more rows match than `limit`, the
// response sets truncated=true so the app can tell the MR to shrink the radius.
router.get('/', async (req, res) => {
  const lat = parseFloat(req.query.lat);
  const lng = parseFloat(req.query.lng);
  const type = req.query.type || 'both';
  const q = (req.query.q || '').trim();

  if (Number.isNaN(lat) || Number.isNaN(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    return res.status(400).json({ error: 'Valid lat and lng required' });
  }

  let radiusKm = parseFloat(req.query.radius_km);
  if (Number.isNaN(radiusKm) || radiusKm <= 0) radiusKm = 3;
  radiusKm = Math.min(radiusKm, MAX_RADIUS_KM);
  const radiusMeters = radiusKm * 1000;

  let limit = parseInt(req.query.limit, 10);
  if (Number.isNaN(limit) || limit <= 0) limit = DEFAULT_LIMIT;
  limit = Math.min(limit, MAX_LIMIT);

  try {
    const hasCt = await hasColumn('doctors', 'commission_type');
    const result = { center: { lat, lng }, radius_km: radiusKm, truncated: false };

    // type='both' is the default (and most-used) search — previously this
    // ran the doctor query, waited for it to fully finish, THEN ran the
    // chemist query, doubling the wait for the common case. Neither query
    // depends on the other, so they now run concurrently instead.
    const wantDoctors = type === 'doctor' || type === 'both';
    const wantChemists = type === 'chemist' || type === 'both';

    const doctorPromise = wantDoctors ? (() => {
      const params = [lat, lng, radiusMeters, limit + 1];
      if (q) params.push(`%${q}%`);
      return pool.query(
        `SELECT d.id, d.name, d.speciality, d.hospital_name, d.locality, d.rating, d.rx_status, d.core_status, d.lat, d.lng, ${doctorOwner('d')} AS added_by_name${extraCols('d', 'doctor', hasCt)},
                earth_distance(ll_to_earth($1,$2), ll_to_earth(d.lat,d.lng)) AS distance_m
         FROM doctors d
         WHERE d.lat IS NOT NULL AND d.lng IS NOT NULL
           AND earth_box(ll_to_earth($1,$2), $3) @> ll_to_earth(d.lat,d.lng)
           AND earth_distance(ll_to_earth($1,$2), ll_to_earth(d.lat,d.lng)) < $3
           ${q ? 'AND (d.name ILIKE $5 OR d.hospital_name ILIKE $5 OR d.speciality ILIKE $5)' : ''}
         ORDER BY distance_m ASC
         LIMIT $4`,
        params
      );
    })() : Promise.resolve(null);

    const chemistPromise = wantChemists ? (() => {
      const params = [lat, lng, radiusMeters, limit + 1];
      if (q) params.push(`%${q}%`);
      return pool.query(
        `SELECT c.id, c.chemist_name, c.store_name, ${chemistLabel('c')} AS display_name, c.locality, c.rating, c.lat, c.lng, ${chemistOwner('c')} AS added_by_name${extraCols('c', 'chemist', hasCt)},
                earth_distance(ll_to_earth($1,$2), ll_to_earth(c.lat,c.lng)) AS distance_m
         FROM chemists c
         WHERE c.lat IS NOT NULL AND c.lng IS NOT NULL
           AND earth_box(ll_to_earth($1,$2), $3) @> ll_to_earth(c.lat,c.lng)
           AND earth_distance(ll_to_earth($1,$2), ll_to_earth(c.lat,c.lng)) < $3
           ${q ? 'AND (c.chemist_name ILIKE $5 OR c.store_name ILIKE $5)' : ''}
         ORDER BY distance_m ASC
         LIMIT $4`,
        params
      );
    })() : Promise.resolve(null);

    const [doctorResult, chemistResult] = await Promise.all([doctorPromise, chemistPromise]);

    if (doctorResult) {
      let rows = doctorResult.rows;
      if (rows.length > limit) { result.truncated = true; rows = rows.slice(0, limit); }
      result.doctors = rows;
    }
    if (chemistResult) {
      let rows = chemistResult.rows;
      if (rows.length > limit) { result.truncated = true; rows = rows.slice(0, limit); }
      result.chemists = rows;
    }

    res.json(result);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Nearby search failed' });
  }
});

// POST /api/nearby/polygon  { points: [{lat, lng}, ...], type: 'both'|'doctor'|'chemist', q: '' }   (Admin / Super User: the portal's "Draw area")
// Everything whose saved location is INSIDE the drawn boundary (the last point is joined to the first); everything outside is left out.
// The 1 / 2 / 3 / 5 km search above is untouched. Records with no saved location cannot be placed on a map, so they are never in an area.
const MAX_AREA_DEG = 0.5, MAX_POINTS = 200;
router.post('/polygon', requireStaff, async (req, res) => {
  const body = req.body || {}, raw = Array.isArray(body.points) ? body.points : [];
  if (raw.length > MAX_POINTS) return res.status(400).json({ error: `Too many corners (at most ${MAX_POINTS}).` });
  let pts = raw.map(p => (Array.isArray(p) ? [Number(p[0]), Number(p[1])] : [Number(p && p.lat), Number(p && p.lng)]));
  if (pts.some(p => !Number.isFinite(p[0]) || !Number.isFinite(p[1]) || p[0] < -90 || p[0] > 90 || p[1] < -180 || p[1] > 180)) return res.status(400).json({ error: 'The corners must be valid map points.' });
  pts = pts.filter((p, i) => i === 0 || p[0] !== pts[i - 1][0] || p[1] !== pts[i - 1][1]);      // ignore a double click on the same spot
  if (pts.length > 1 && pts[0][0] === pts[pts.length - 1][0] && pts[0][1] === pts[pts.length - 1][1]) pts.pop();
  if (pts.length < 3) return res.status(400).json({ error: 'Click at least 3 points to make an area.' });
  const lats = pts.map(p => p[0]), lngs = pts.map(p => p[1]);
  const minLat = Math.min(...lats), maxLat = Math.max(...lats), minLng = Math.min(...lngs), maxLng = Math.max(...lngs);
  if (maxLat - minLat > MAX_AREA_DEG || maxLng - minLng > MAX_AREA_DEG) return res.status(400).json({ error: 'That area is too large. Draw a smaller one (up to about 50 km across).' });
  if (polygonSelfIntersects(pts)) return res.status(400).json({ error: 'The boundary crosses itself. Clear it and draw again without the lines crossing.' });
  const type = body.type === 'doctor' || body.type === 'chemist' ? body.type : 'both', q = String(body.q || '').trim();
  const LIMIT = 1000;
  try {
    const hasCt = await hasColumn('doctors', 'commission_type');
    const params = [minLat, maxLat, minLng, maxLng];
    if (q) params.push(`%${q}%`);
    const [dr, cr] = await Promise.all([
      type === 'chemist' ? null : pool.query(
        `SELECT d.id, d.name, d.speciality, d.hospital_name, d.locality, d.rating, d.rx_status, d.core_status, d.lat, d.lng, ${doctorOwner('d')} AS added_by_name${extraCols('d', 'doctor', hasCt)}
           FROM doctors d WHERE d.lat BETWEEN $1 AND $2 AND d.lng BETWEEN $3 AND $4
           ${q ? 'AND (d.name ILIKE $5 OR d.hospital_name ILIKE $5 OR d.speciality ILIKE $5)' : ''} ORDER BY d.name, d.id`, params),
      type === 'doctor' ? null : pool.query(
        `SELECT c.id, c.chemist_name, c.store_name, ${chemistLabel('c')} AS display_name, c.locality, c.rating, c.lat, c.lng, ${chemistOwner('c')} AS added_by_name${extraCols('c', 'chemist', hasCt)}
           FROM chemists c WHERE c.lat BETWEEN $1 AND $2 AND c.lng BETWEEN $3 AND $4
           ${q ? 'AND (c.chemist_name ILIKE $5 OR c.store_name ILIKE $5)' : ''} ORDER BY c.store_name, c.id`, params)
    ]);
    const inside = (r) => pointInPolygon(Number(r.lat), Number(r.lng), pts);
    let doctors = dr ? dr.rows.filter(inside) : [], chemists = cr ? cr.rows.filter(inside) : [];
    const truncated = doctors.length > LIMIT || chemists.length > LIMIT;
    res.json({ area: true, points: pts.length, truncated, doctors: doctors.slice(0, LIMIT), chemists: chemists.slice(0, LIMIT) });
  } catch (err) { console.error(err); res.status(500).json({ error: 'Area search failed' }); }
});

// GET /api/nearby/all   (Admin / Super User: the portal's "Show all")
// Every doctor and chemist that has a saved location, with no radius or area limit (up to 5000 of each). Records without a location cannot be placed on a map.
router.get('/all', requireStaff, async (req, res) => {
  const LIMIT = 5000;
  try {
    const hasCt = await hasColumn('doctors', 'commission_type');
    const hasDummy = await hasColumn('chemists', 'is_dummy');
    const [dr, cr] = await Promise.all([
      pool.query(
        `SELECT d.id, d.name, d.speciality, d.hospital_name, d.locality, d.rating, d.rx_status, d.core_status, d.lat, d.lng, ${doctorOwner('d')} AS added_by_name${extraCols('d', 'doctor', hasCt)}
           FROM doctors d WHERE d.lat IS NOT NULL AND d.lng IS NOT NULL AND d.flagged_invalid IS NOT TRUE ORDER BY d.name, d.id LIMIT ${LIMIT + 1}`),
      pool.query(
        `SELECT c.id, c.chemist_name, c.store_name, ${chemistLabel('c')} AS display_name, c.locality, c.rating, c.lat, c.lng, ${chemistOwner('c')} AS added_by_name${extraCols('c', 'chemist', hasCt)}
           FROM chemists c WHERE c.lat IS NOT NULL AND c.lng IS NOT NULL AND c.flagged_invalid IS NOT TRUE${hasDummy ? ' AND c.is_dummy IS NOT TRUE' : ''} ORDER BY c.store_name, c.id LIMIT ${LIMIT + 1}`)
    ]);
    const truncated = dr.rows.length > LIMIT || cr.rows.length > LIMIT;
    res.json({ all: true, area: true, truncated, doctors: dr.rows.slice(0, LIMIT), chemists: cr.rows.slice(0, LIMIT) });
  } catch (err) { console.error(err); res.status(500).json({ error: 'Fetch failed' }); }
});

// GET /api/nearby/mr-locations   (Admin / Super User)
// The last place each active MR was seen, from what the app already records: a call (with its photo location) or Start / End Day.
// This is NOT live tracking: it is the most recent recorded point and its time, within the last 30 days.
router.get('/mr-locations', requireStaff, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `WITH ev AS (
         SELECT v.user_id, v.lat, v.lng, v.visited_at AS at, 'call' AS source, v.entity_type, v.entity_id
           FROM visits v WHERE v.lat IS NOT NULL AND v.lng IS NOT NULL AND v.visited_at > now() - interval '30 days'
         UNION ALL
         SELECT w.user_id, w.start_lat, w.start_lng, w.started_at, 'day_start', NULL, NULL
           FROM work_days w WHERE w.start_lat IS NOT NULL AND w.start_lng IS NOT NULL AND w.started_at > now() - interval '30 days'
         UNION ALL
         SELECT w.user_id, w.end_lat, w.end_lng, w.ended_at, 'day_end', NULL, NULL
           FROM work_days w WHERE w.end_lat IS NOT NULL AND w.end_lng IS NOT NULL AND w.ended_at IS NOT NULL AND w.ended_at > now() - interval '30 days'
       )
       SELECT DISTINCT ON (e.user_id) e.user_id, u.full_name, u.role, e.lat, e.lng, e.at, e.source,
              CASE WHEN e.entity_type = 'doctor' THEN (SELECT ${doctorLabel('d')} FROM doctors d WHERE d.id = e.entity_id)
                   WHEN e.entity_type = 'chemist' THEN (SELECT ${chemistLabel('c')} FROM chemists c WHERE c.id = e.entity_id) END AS place
         FROM ev e JOIN users u ON u.id = e.user_id AND u.active = TRUE
        ORDER BY e.user_id, e.at DESC`);
    res.json(rows);
  } catch (err) { console.error(err); res.status(500).json({ error: 'Fetch failed' }); }
});

module.exports = router;
