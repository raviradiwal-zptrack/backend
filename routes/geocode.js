const express = require('express');
const pool = require('../db/pool');
const { requireAuth } = require('../middleware/auth');

const router = express.Router();
router.use(requireAuth);

const NOMINATIM_URL = 'https://nominatim.openstreetmap.org/reverse';
// Nominatim's free usage policy requires a descriptive User-Agent and asks for max ~1 request/second.
// The cache below (one entry per ~110 m, kept for good) is what keeps real usage far below that.
const USER_AGENT = 'ZivantaFieldTracker/1.0 (internal field-force app)';

const cacheKeyFor = (lat, lng) => `${lat.toFixed(3)},${lng.toFixed(3)}`; // ~110 m

// ---- choosing the area ----
// OpenStreetMap often returns administrative labels instead of an area people use:
// "Ward 12", "Prabhag 5", "Sector 7", "Gat No 52", a bare number... Those are never a locality.
const NOISE = /^(ward|prabhag|prabhaag|zone|sector|block|plot|gat|survey|sr\.?\s*no|s\.?\s*no|cts|taluka|tahsil|tehsil|district|\d)/i;
function usable(v) {
  if (v === undefined || v === null) return null;
  const t = String(v).trim();
  if (t.length < 3 || t.length > 60 || NOISE.test(t) || /\bward\b|\bprabhag\b/i.test(t) || /^[\d\s./-]+$/.test(t)) return null;
  return t;
}
// the biggest sensible area first
const LOCALITY_ORDER = ['suburb', 'city_district', 'borough', 'village', 'neighbourhood', 'quarter', 'hamlet', 'residential'];
const ALL_FIELDS = ['suburb', 'city_district', 'borough', 'village', 'neighbourhood', 'quarter', 'hamlet', 'residential', 'road'];

// addr: Nominatim's address object.  known: Map(lowercase name -> name) of areas the company already uses.
// Returns { city, locality, suggestions } — suggestions are the other usable names nearby,
// shown to the MR as one-tap choices in case the guess is not the area they mean.
function pickAreas(addr, known) {
  addr = addr || {}; known = known || new Map();
  const city = usable(addr.city) || usable(addr.town) || usable(addr.municipality) || usable(addr.county) || null;
  const named = ALL_FIELDS.map(f => usable(addr[f])).filter(Boolean);

  let locality = null;
  for (const v of named) { const k = known.get(v.toLowerCase()); if (k) { locality = k; break; } } // a name you already use wins
  if (!locality) for (const f of LOCALITY_ORDER) { const v = usable(addr[f]); if (v) { locality = v; break; } }

  const suggestions = [...new Set(named)].filter(v => v.toLowerCase() !== (locality || '').toLowerCase()).slice(0, 6);
  return { city, locality, suggestions };
}

// Locality names already in use on your doctors and chemists (two or more records share the name).
// Working clusters are a different thing and are NOT used here.
async function knownAreas() {
  const { rows } = await pool.query(
    `SELECT locality AS name FROM (SELECT locality FROM doctors WHERE locality IS NOT NULL GROUP BY locality HAVING COUNT(*) >= 2) a
     UNION SELECT locality FROM (SELECT locality FROM chemists WHERE locality IS NOT NULL GROUP BY locality HAVING COUNT(*) >= 2) b`
  );
  const m = new Map();
  rows.forEach(r => { const v = usable(r.name); if (v) m.set(v.toLowerCase(), v); });
  return m;
}

// GET /api/geocode/known — the localities and cities already used, for the pick-lists on the Add / Edit form
router.get('/known', async (req, res) => {
  try {
    const [loc, cit] = await Promise.all([
      pool.query(`SELECT DISTINCT btrim(x) AS name FROM (SELECT locality AS x FROM doctors UNION ALL SELECT locality FROM chemists) t WHERE x IS NOT NULL AND btrim(x) <> '' ORDER BY 1 LIMIT 500`),
      pool.query(`SELECT DISTINCT btrim(x) AS name FROM (SELECT city AS x FROM doctors UNION SELECT city FROM chemists UNION SELECT name FROM cities WHERE active = TRUE) t WHERE x IS NOT NULL AND btrim(x) <> '' ORDER BY 1 LIMIT 200`)
    ]);
    res.json({ localities: loc.rows.map(r => r.name).filter(n => usable(n)), cities: cit.rows.map(r => r.name) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Fetch failed' });
  }
});

// GET /api/geocode/reverse?lat=&lng=
// Fills city / locality / sub locality (and a few suggestions) from coordinates when adding a doctor or chemist.
// Uses free OpenStreetMap Nominatim, not Google.
// GET /api/geocode/search?q=  — find an address or place by name (India), for the desktop map. Returns up to 6 matches.
router.get('/search', async (req, res) => {
  const q = String(req.query.q || '').trim();
  if (q.length < 3) return res.status(400).json({ error: 'Type at least 3 letters.' });
  try {
    const url = `${NOMINATIM_URL.replace(/\/reverse\/?$/, '/search')}?q=${encodeURIComponent(q)}&format=jsonv2&limit=6&countrycodes=in`;
    const nRes = await fetch(url, { headers: { 'User-Agent': USER_AGENT } });
    const data = await nRes.json();
    if (!nRes.ok || !Array.isArray(data)) return res.status(502).json({ error: 'The address search is not available right now.' });
    res.json(data.map(r => ({ label: r.display_name, lat: Number(r.lat), lng: Number(r.lon) })).filter(r => Number.isFinite(r.lat) && Number.isFinite(r.lng)));
  } catch (err) { console.error(err); res.status(502).json({ error: 'The address search is not available right now.' }); }
});

router.get('/reverse', async (req, res) => {
  const lat = parseFloat(req.query.lat);
  const lng = parseFloat(req.query.lng);
  if (Number.isNaN(lat) || Number.isNaN(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    return res.status(400).json({ error: 'Valid lat and lng required' });
  }
  const cacheKey = cacheKeyFor(lat, lng);
  try {
    const [cached, known] = await Promise.all([pool.query('SELECT * FROM reverse_geocode_cache WHERE cache_key = $1', [cacheKey]), knownAreas()]);
    if (cached.rows[0] && cached.rows[0].address_json) {
      // the saved raw address is re-read against today's list of areas, so it improves as you add areas
      return res.json({ ...pickAreas(cached.rows[0].address_json, known), from_cache: true });
    }

    const url = `${NOMINATIM_URL}?lat=${lat}&lon=${lng}&format=jsonv2&addressdetails=1&zoom=18`;
    const nRes = await fetch(url, { headers: { 'User-Agent': USER_AGENT } });
    const data = await nRes.json();
    if (!nRes.ok || !data || data.error) return res.status(502).json({ error: 'Reverse geocoding failed' });

    const addr = data.address || {};
    const picked = pickAreas(addr, known);
    await pool.query(
      `INSERT INTO reverse_geocode_cache (cache_key, lat, lng, city, locality, address_json)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (cache_key) DO UPDATE SET city = $4, locality = $5, address_json = $6, fetched_at = now()`,
      [cacheKey, lat, lng, picked.city, picked.locality, JSON.stringify(addr)]
    );
    res.json({ ...picked, from_cache: false });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Reverse geocoding failed' });
  }
});

module.exports = router;
module.exports.pickAreas = pickAreas; // for the tests
