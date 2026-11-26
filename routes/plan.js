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
const isStaff = (u) => ['admin', 'super'].includes(u.role);
const MR_AHEAD = 31, STAFF_AHEAD = 92;
const dayLabel = (ymd) => new Date(ymd + 'T12:00:00Z').toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'UTC' });
const pushTo = (uid, title, body) => { try { const push = require('../utils/push'); if (push.available()) push.sendToUser(uid, { title, body, url: '/#home', tag: 'zv-plan' }).catch(() => {}); } catch (e) { /* the plan is saved either way */ } };
// planned calls in a period, with who did the planning / hand-over and whether the call has been made (a MET call by the person it is planned for, on that day)
async function planRows(from, to, uid) {
  const p = [from, to]; let who = '';
  if (uid) { p.push(uid); who = 'AND cp.user_id = $3'; }
  const { rows } = await pool.query(
    `SELECT cp.id, cp.user_id, u.full_name AS mr_name, cp.entity_type, cp.entity_id, cp.plan_date::text AS plan_date,
            CASE WHEN cp.entity_type = 'doctor' THEN ${doctorLabel('d')} ELSE ${chemistLabel('c')} END AS name,
            COALESCE(d.locality, c.locality) AS locality, d.rx_status,
            ab.full_name AS assigned_by_name, hf.full_name AS handed_from_name, cp.assigned_by, cp.handed_from,
            EXISTS (SELECT 1 FROM visits v WHERE v.user_id = cp.user_id AND v.entity_type = cp.entity_type AND v.entity_id = cp.entity_id
                      AND v.category IN ('visit', 'samples', 'gift') AND (v.meet_status IS NULL OR v.meet_status = 'met') AND (v.visited_at AT TIME ZONE ${TZ})::date = cp.plan_date) AS done
       FROM call_plan cp JOIN users u ON u.id = cp.user_id
       LEFT JOIN users ab ON ab.id = cp.assigned_by LEFT JOIN users hf ON hf.id = cp.handed_from
       LEFT JOIN doctors d ON cp.entity_type = 'doctor' AND d.id = cp.entity_id
       LEFT JOIN chemists c ON cp.entity_type = 'chemist' AND c.id = cp.entity_id
      WHERE cp.plan_date BETWEEN $1::date AND $2::date ${who} AND (d.id IS NOT NULL OR c.id IS NOT NULL)
      ORDER BY cp.plan_date, done, u.full_name, name`, p);
  return rows;
}
// GET /api/plan?date=  (my plan for a day)   ·  ?from=&to= (a period, up to 92 days)   ·  &user_id= or &all=1 (Admin / Super User: another MR, or everyone)
router.get('/', async (req, res) => {
  const single = !req.query.from && !req.query.to;
  const from = single ? (req.query.date || istToday()) : (req.query.from || istToday()), to = single ? from : (req.query.to || addDays(from, 20));
  if (!validDate(from) || !validDate(to)) return res.status(400).json({ error: 'Dates must look like 2026-10-06.' });
  if (from > to) return res.status(400).json({ error: 'The start date must be on or before the end date.' });
  if (Math.round((new Date(to) - new Date(from)) / 86400000) + 1 > 92) return res.status(400).json({ error: 'Choose a period of 92 days or less.' });
  let uid = req.user.id;
  if (req.query.all === '1' || req.query.user_id) {
    if (req.query.user_id && !isId(req.query.user_id)) return res.status(400).json({ error: 'user_id must be a number' });
    const other = req.query.all === '1' || Number(req.query.user_id) !== req.user.id;
    if (other && !isStaff(req.user)) return res.status(403).json({ error: 'Not allowed' });
    uid = req.query.all === '1' ? null : Number(req.query.user_id);
  }
  try {
    const rows = await planRows(from, to, uid);
    res.json({ date: from, from, to, planned: rows.length, done: rows.filter(r => r.done).length, rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Fetch failed' });
  }
});

// POST /api/plan  { items: [{ entity_type, entity_id }], plan_date | dates: [..], user_id? }
// An MR plans for himself (today up to 31 days ahead); an Admin / Super User can plan for any MR (up to 92 days ahead) and the MR is told.
router.post('/', async (req, res) => {
  const staff = isStaff(req.user), ahead = staff ? STAFF_AHEAD : MR_AHEAD, today = istToday();
  const dates = [...new Set(Array.isArray(req.body.dates) && req.body.dates.length ? req.body.dates : [req.body.plan_date || today])].sort();
  if (dates.length > 31) return res.status(400).json({ error: 'Choose 31 dates or fewer at a time.' });
  for (const d of dates) {
    if (!validDate(d)) return res.status(400).json({ error: 'Each date must look like 2026-10-06.' });
    if (d < today || d > addDays(today, ahead)) return res.status(400).json({ error: `You can plan from today up to ${ahead} days ahead.` });
  }
  const items = Array.isArray(req.body.items) ? req.body.items : (req.body.entity_type ? [{ entity_type: req.body.entity_type, entity_id: req.body.entity_id }] : []);
  if (!items.length) return res.status(400).json({ error: 'Choose at least one doctor or chemist.' });
  if (items.length > 50) return res.status(400).json({ error: 'Too many at once (50 at most).' });
  for (const it of items) if (!['doctor', 'chemist'].includes(it.entity_type) || !isId(it.entity_id)) return res.status(400).json({ error: 'Each item needs entity_type (doctor or chemist) and entity_id.' });
  let target = req.user.id;
  if (req.body.user_id !== undefined && req.body.user_id !== null && req.body.user_id !== '') {
    if (!isId(req.body.user_id)) return res.status(400).json({ error: 'user_id must be a number' });
    if (Number(req.body.user_id) !== req.user.id) { if (!staff) return res.status(403).json({ error: 'You can plan calls for yourself. To pass a call to someone else, use Hand over on it.' }); target = Number(req.body.user_id); }
  }
  try {
    if (target !== req.user.id) { const u = await pool.query('SELECT 1 FROM users WHERE id = $1 AND active = TRUE', [target]); if (!u.rows[0]) return res.status(400).json({ error: 'That user is not active.' }); }
    const by = target === req.user.id ? null : req.user.id;
    let added = 0, existing = 0; const names = [];
    for (const it of items) {
      const ok = await pool.query(it.entity_type === 'doctor' ? `SELECT ${doctorLabel('d')} AS n FROM doctors d WHERE d.id = $1` : `SELECT ${chemistLabel('c')} AS n FROM chemists c WHERE c.id = $1`, [Number(it.entity_id)]);
      if (!ok.rows[0]) continue;
      for (const d of dates) {
        const r = await pool.query(`INSERT INTO call_plan (user_id, plan_date, entity_type, entity_id, assigned_by) VALUES ($1, $2::date, $3, $4, $5) ON CONFLICT DO NOTHING RETURNING id`, [target, d, it.entity_type, Number(it.entity_id), by]);
        if (r.rows.length) { added++; if (!names.includes(ok.rows[0].n)) names.push(ok.rows[0].n); } else existing++;
      }
    }
    if (by && added) pushTo(target, added > 1 ? `${added} calls planned for you` : 'A call is planned for you', `${names.slice(0, 3).join(', ')}${names.length > 3 ? '…' : ''} · ${dates.length === 1 ? dayLabel(dates[0]) : dayLabel(dates[0]) + ' – ' + dayLabel(dates[dates.length - 1])}`);
    res.status(201).json({ added, already_planned: existing, date: dates[0], dates, user_id: target });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not save the plan' });
  }
});

// PUT /api/plan/:id  { user_id?, plan_date? } — hand a planned call to another MR and/or move it to another day.
// The MR it is planned for can do this ("I can't make it, please take this one"); an Admin / Super User can do it for anyone. The new MR is told.
router.put('/:id', async (req, res) => {
  if (!isId(req.params.id)) return res.status(400).json({ error: 'Invalid id' });
  const b = req.body || {}, today = istToday(), staff = isStaff(req.user);
  if (b.user_id === undefined && b.plan_date === undefined) return res.status(400).json({ error: 'Nothing to change.' });
  if (b.user_id !== undefined && !isId(b.user_id)) return res.status(400).json({ error: 'user_id must be a number' });
  if (b.plan_date !== undefined && (!validDate(b.plan_date) || b.plan_date < today || b.plan_date > addDays(today, STAFF_AHEAD))) return res.status(400).json({ error: `Choose a date from today up to ${STAFF_AHEAD} days ahead.` });
  try {
    const cur = (await pool.query(`SELECT cp.*, cp.plan_date::text AS pd, CASE WHEN cp.entity_type = 'doctor' THEN (SELECT ${doctorLabel('d')} FROM doctors d WHERE d.id = cp.entity_id) ELSE (SELECT ${chemistLabel('c')} FROM chemists c WHERE c.id = cp.entity_id) END AS name,
        EXISTS (SELECT 1 FROM visits v WHERE v.user_id = cp.user_id AND v.entity_type = cp.entity_type AND v.entity_id = cp.entity_id AND v.category IN ('visit', 'samples', 'gift')
                  AND (v.meet_status IS NULL OR v.meet_status = 'met') AND (v.visited_at AT TIME ZONE ${TZ})::date = cp.plan_date) AS done
      FROM call_plan cp WHERE cp.id = $1`, [req.params.id])).rows[0];
    if (!cur || (cur.user_id !== req.user.id && !staff)) return res.status(404).json({ error: 'Not found' });
    if (cur.done) return res.status(409).json({ error: 'This call has already been made, so it cannot be changed.' });
    const newUser = b.user_id !== undefined ? Number(b.user_id) : cur.user_id, newDate = b.plan_date !== undefined ? b.plan_date : cur.pd;
    const handed = newUser !== cur.user_id;
    if (handed) { const u = await pool.query('SELECT full_name FROM users WHERE id = $1 AND active = TRUE', [newUser]); if (!u.rows[0]) return res.status(400).json({ error: 'That user is not active.' }); }
    try {
      await pool.query(`UPDATE call_plan SET user_id = $1, plan_date = $2::date, handed_from = CASE WHEN $3::boolean THEN $4::int ELSE handed_from END, assigned_by = CASE WHEN $3::boolean THEN $5::int ELSE assigned_by END WHERE id = $6`,
        [newUser, newDate, handed, cur.user_id, req.user.id, cur.id]);
    } catch (e) { if (e.code === '23505' || /duplicate key/.test(e.message || '')) return res.status(409).json({ error: 'That doctor / chemist is already in that plan for that day.' }); throw e; }
    if (handed) pushTo(newUser, 'A call was handed to you', `${cur.name} · ${dayLabel(newDate)} · from ${req.user.full_name || 'a colleague'}`);
    res.json({ ok: true, user_id: newUser, plan_date: newDate });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not change the plan' });
  }
});

// DELETE /api/plan/:id — take one off the plan (the MR it is planned for, or an Admin / Super User)
router.delete('/:id', async (req, res) => {
  if (!isId(req.params.id)) return res.status(400).json({ error: 'Invalid id' });
  try {
    const r = isStaff(req.user) ? await pool.query(`DELETE FROM call_plan WHERE id = $1 RETURNING id`, [req.params.id]) : await pool.query(`DELETE FROM call_plan WHERE id = $1 AND user_id = $2 RETURNING id`, [req.params.id, req.user.id]);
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
