const express = require('express');
const pool = require('../db/pool');
const { requireAuth, requireStaff } = require('../middleware/auth');
const { doctorLabel, chemistLabel } = require('../utils/labels');
const { validDate, istToday } = require('../utils/dates');
const { getSettings } = require('../utils/settings');

const router = express.Router();
router.use(requireAuth);
const TZ = "'Asia/Kolkata'";
const isId = (v) => /^\d+$/.test(String(v));
const addDays = (ymd, n) => new Date(Date.UTC(+ymd.slice(0, 4), +ymd.slice(5, 7) - 1, +ymd.slice(8, 10) + n)).toISOString().slice(0, 10);

// ---- Which doctors / chemists are DUE for a call: no call (by anyone) for longer than the visit frequency the Admin set ----
// GET /api/plan/due?type=doctor|chemist&lat=&lng=&sort=overdue|near&q=&limit=
router.get('/due', async (req, res) => {
  const type = req.query.type === 'chemist' ? 'chemist' : 'doctor';
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 30, 1), 100);
  const lat = req.query.lat !== undefined && req.query.lat !== '' ? Number(req.query.lat) : null, lng = req.query.lng !== undefined && req.query.lng !== '' ? Number(req.query.lng) : null;
  if ((lat !== null && !Number.isFinite(lat)) || (lng !== null && !Number.isFinite(lng))) return res.status(400).json({ error: 'lat and lng must be numbers' });
  try {
    const f = (await getSettings()).visit_frequency, isDoc = type === 'doctor', a = isDoc ? 'd' : 'c';
    const p = [], add = (v) => { p.push(v); return `$${p.length}`; };
    const target = isDoc ? `(CASE WHEN d.core_status = 'CORE' THEN ${add(f.doctor_core)}::int ELSE ${add(f.doctor_non_core)}::int END)` : `${add(f.chemist)}::int`;
    const dist = lat !== null && lng !== null ? `earth_distance(ll_to_earth(${a}.lat, ${a}.lng), ll_to_earth(${add(lat)}, ${add(lng)}))::int` : 'NULL::int';
    const me = add(req.user.id), today = add(istToday());
    let search = '';
    if (req.query.q) search = `AND ${isDoc ? 'd.name' : 'c.store_name'} ILIKE ${add('%' + String(req.query.q).trim().replace(/[%_\\]/g, m => '\\' + m) + '%')}`;
    const cols = isDoc ? `${doctorLabel('d')} AS name, d.speciality AS detail, d.rx_status, d.core_status, d.rating` : `${chemistLabel('c')} AS name, c.chemist_name AS detail, NULL::text AS rx_status, NULL::text AS core_status, c.rating`;
    const order = req.query.sort === 'near' && lat !== null ? 't.distance_m ASC NULLS LAST' : `(t.days_since IS NULL) DESC, (t.days_since - t.target_days) DESC NULLS LAST, t.distance_m ASC NULLS LAST`;
    const { rows } = await pool.query(
      `SELECT * FROM (
         SELECT ${a}.id, ${cols}, ${a}.locality, ${a}.city, lv.last_at,
                CASE WHEN lv.last_at IS NULL THEN NULL ELSE FLOOR(EXTRACT(EPOCH FROM (now() - lv.last_at)) / 86400)::int END AS days_since,
                ${target} AS target_days, ${dist} AS distance_m,
                EXISTS (SELECT 1 FROM call_plan cp WHERE cp.user_id = ${me} AND cp.plan_date = ${today}::date AND cp.entity_type = '${type}' AND cp.entity_id = ${a}.id) AS in_plan
           FROM ${isDoc ? 'doctors d' : 'chemists c'}
           LEFT JOIN LATERAL (SELECT MAX(v.visited_at) AS last_at FROM visits v WHERE v.entity_type = '${type}' AND v.entity_id = ${a}.id AND v.category IN ('visit', 'samples', 'gift') AND (v.meet_status IS NULL OR v.meet_status = 'met')) lv ON TRUE
          WHERE ${a}.flagged_invalid IS NOT TRUE ${search}
            AND (lv.last_at IS NULL OR lv.last_at < now() - make_interval(days => ${target}))
       ) t ORDER BY ${order} LIMIT ${limit}`, p);
    res.json({ type, rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Fetch failed' });
  }
});

// ---- A day's plan ----
// GET /api/plan?date=&user_id=   (my plan; staff may look at an MR's plan)
router.get('/', async (req, res) => {
  const date = req.query.date || istToday();
  if (!validDate(date)) return res.status(400).json({ error: 'date must look like 2026-10-06.' });
  let uid = req.user.id;
  if (req.query.user_id) {
    if (!isId(req.query.user_id)) return res.status(400).json({ error: 'user_id must be a number' });
    if (Number(req.query.user_id) !== req.user.id) { if (!['admin', 'super'].includes(req.user.role)) return res.status(403).json({ error: 'Not allowed' }); uid = Number(req.query.user_id); }
  }
  try {
    const { rows } = await pool.query(
      `SELECT cp.id, cp.entity_type, cp.entity_id, cp.plan_date::text AS plan_date,
              CASE WHEN cp.entity_type = 'doctor' THEN ${doctorLabel('d')} ELSE ${chemistLabel('c')} END AS name,
              COALESCE(d.locality, c.locality) AS locality,
              EXISTS (SELECT 1 FROM visits v WHERE v.user_id = cp.user_id AND v.entity_type = cp.entity_type AND v.entity_id = cp.entity_id
                        AND v.category IN ('visit', 'samples', 'gift') AND (v.meet_status IS NULL OR v.meet_status = 'met') AND (v.visited_at AT TIME ZONE ${TZ})::date = cp.plan_date) AS done
         FROM call_plan cp
         LEFT JOIN doctors d ON cp.entity_type = 'doctor' AND d.id = cp.entity_id
         LEFT JOIN chemists c ON cp.entity_type = 'chemist' AND c.id = cp.entity_id
        WHERE cp.user_id = $1 AND cp.plan_date = $2::date AND (d.id IS NOT NULL OR c.id IS NOT NULL)
        ORDER BY done, name`, [uid, date]);
    res.json({ date, planned: rows.length, done: rows.filter(r => r.done).length, rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Fetch failed' });
  }
});

// POST /api/plan  { items: [{ entity_type, entity_id }], plan_date? }  — add to MY plan (today up to 14 days ahead)
router.post('/', async (req, res) => {
  const date = req.body.plan_date || istToday();
  if (!validDate(date)) return res.status(400).json({ error: 'plan_date must look like 2026-10-06.' });
  if (date < istToday() || date > addDays(istToday(), 14)) return res.status(400).json({ error: 'You can plan from today up to 14 days ahead.' });
  const items = Array.isArray(req.body.items) ? req.body.items : (req.body.entity_type ? [{ entity_type: req.body.entity_type, entity_id: req.body.entity_id }] : []);
  if (!items.length) return res.status(400).json({ error: 'Choose at least one doctor or chemist.' });
  if (items.length > 50) return res.status(400).json({ error: 'Too many at once (50 at most).' });
  for (const it of items) if (!['doctor', 'chemist'].includes(it.entity_type) || !isId(it.entity_id)) return res.status(400).json({ error: 'Each item needs entity_type (doctor or chemist) and entity_id.' });
  try {
    let added = 0;
    for (const it of items) {
      const ok = await pool.query(`SELECT 1 FROM ${it.entity_type === 'doctor' ? 'doctors' : 'chemists'} WHERE id = $1`, [Number(it.entity_id)]);
      if (!ok.rows[0]) continue;
      const r = await pool.query(`INSERT INTO call_plan (user_id, plan_date, entity_type, entity_id) VALUES ($1, $2::date, $3, $4) ON CONFLICT DO NOTHING RETURNING id`, [req.user.id, date, it.entity_type, Number(it.entity_id)]);
      added += r.rows.length;
    }
    res.status(201).json({ added, date });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not save the plan' });
  }
});

// DELETE /api/plan/:id — take one off MY plan
router.delete('/:id', async (req, res) => {
  if (!isId(req.params.id)) return res.status(400).json({ error: 'Invalid id' });
  try {
    const r = await pool.query(`DELETE FROM call_plan WHERE id = $1 AND user_id = $2 RETURNING id`, [req.params.id, req.user.id]);
    if (!r.rows[0]) return res.status(404).json({ error: 'Not found' });
    res.status(204).end();
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Delete failed' });
  }
});

// GET /api/plan/report?from=&to=&user_id=  — planned vs done per MR per day (Admin / Super User)
router.get('/report', requireStaff, async (req, res) => {
  const from = req.query.from || addDays(istToday(), -6), to = req.query.to || istToday();
  if (!validDate(from) || !validDate(to) || from > to) return res.status(400).json({ error: 'from and to must be dates like 2026-10-06, from before to.' });
  if (req.query.user_id && !isId(req.query.user_id)) return res.status(400).json({ error: 'user_id must be a number' });
  const p = [from, to], who = req.query.user_id ? (p.push(Number(req.query.user_id)), 'AND cp.user_id = $3') : '', who2 = req.query.user_id ? 'AND v.user_id = $3' : '';
  try {
    const { rows } = await pool.query(
      `WITH plan AS (
         SELECT cp.user_id, cp.plan_date AS day, COUNT(*)::int AS planned,
                COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM visits v WHERE v.user_id = cp.user_id AND v.entity_type = cp.entity_type AND v.entity_id = cp.entity_id
                                   AND v.category IN ('visit', 'samples', 'gift') AND (v.meet_status IS NULL OR v.meet_status = 'met') AND (v.visited_at AT TIME ZONE ${TZ})::date = cp.plan_date))::int AS done
           FROM call_plan cp WHERE cp.plan_date BETWEEN $1::date AND $2::date ${who} GROUP BY cp.user_id, cp.plan_date),
       calls AS (
         SELECT user_id, d AS day, COUNT(*)::int AS calls FROM (
           SELECT DISTINCT v.user_id, v.entity_type, v.entity_id, (v.visited_at AT TIME ZONE ${TZ})::date AS d FROM visits v
            WHERE v.category IN ('visit', 'samples', 'gift') AND (v.meet_status IS NULL OR v.meet_status = 'met') AND (v.visited_at AT TIME ZONE ${TZ})::date BETWEEN $1::date AND $2::date ${who2}) x GROUP BY user_id, d)
       SELECT p.user_id, u.full_name AS mr_name, p.day::text AS day, p.planned, p.done, COALESCE(c.calls, 0) AS calls, GREATEST(COALESCE(c.calls, 0) - p.done, 0) AS unplanned
         FROM plan p JOIN users u ON u.id = p.user_id LEFT JOIN calls c ON c.user_id = p.user_id AND c.day = p.day
        ORDER BY p.day DESC, u.full_name`, p);
    res.json({ from, to, rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Fetch failed' });
  }
});

module.exports = router;
