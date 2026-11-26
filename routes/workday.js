const express = require('express');
const pool = require('../db/pool');
const { requireAuth } = require('../middleware/auth');
const { DAY_TYPES, isDayType } = require('../utils/daytypes');
const { validDate } = require('../utils/dates');

// How the MR says they feel: 5 great, 4 good, 3 okay, 2 not so good, 1 unwell. Optional.
function readMood(b) {
  if (b.mood === undefined || b.mood === null || b.mood === '') return { mood: null };
  const m = Number(b.mood);
  return Number.isInteger(m) && m >= 1 && m <= 5 ? { mood: m } : { error: 'mood must be a number from 1 (unwell) to 5 (great).' };
}
const CHECK_ITEMS = { helmet: 'Helmet', icard: 'i-Card', brochure: 'Brochure', samples: 'Samples' };
// Field-work declaration: every item must be answered yes/no. Returns { value } (JSON to store, or null when not sent) or { error }.
function readChecklist(b) {
  const c = b.checklist;
  if (c === undefined || c === null) return { value: null };
  if (typeof c !== 'object' || Array.isArray(c)) return { error: 'checklist must be an object of yes/no answers.' };
  const out = {};
  for (const k of Object.keys(CHECK_ITEMS)) {
    if (typeof c[k] !== 'boolean') return { error: `Answer the checklist: ${CHECK_ITEMS[k]} - yes or no.` };
    out[k] = c[k];
  }
  return { value: out };
}
const readMoodNote = (b) => (b.mood_note ? String(b.mood_note).trim().slice(0, 300) || null : null);

const router = express.Router();
router.use(requireAuth);

// GET /api/workday/today — current status for the logged-in MR: not
// started / open (with clusters + start time+location) / closed.
router.get('/today', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT wd.*, COALESCE(json_agg(json_build_object('id', c.id, 'name', c.name)) FILTER (WHERE c.id IS NOT NULL), '[]') AS clusters
       FROM work_days wd
       LEFT JOIN work_day_clusters wdc ON wdc.work_day_id = wd.id
       LEFT JOIN clusters c ON c.id = wdc.cluster_id
       WHERE wd.user_id = $1 AND wd.work_date = (now() AT TIME ZONE 'Asia/Kolkata')::date
       GROUP BY wd.id`,
      [req.user.id]
    );
    if (!rows[0]) return res.json({ status: 'not_started' });
    res.json(rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Fetch failed' });
  }
});

// POST /api/workday/start  { day_type, day_note?, cluster_ids?: [1,2], lat, lng }
// day_type is what the MR says today is (Field work, Team meeting, ...). The
// app makes them choose it; an older app that doesn't send one is treated as
// Field work so nobody is locked out.
// Starts today's work day. cluster_ids is optional — clusters are no
// longer a required part of this flow, just an optional tag if you still
// use them for anything else. Fails clearly if one is already open or
// already closed for today — an MR can't start twice in one day.
router.post('/start', async (req, res) => {
  const cluster_ids = Array.isArray(req.body.cluster_ids) ? req.body.cluster_ids : [];
  const { lat, lng } = req.body;
  const day_type = req.body.day_type === undefined || req.body.day_type === null || req.body.day_type === '' ? 'field_work' : req.body.day_type;
  if (!isDayType(day_type)) return res.status(400).json({ error: `day_type must be one of: ${Object.keys(DAY_TYPES).join(', ')}.` });
  const day_note = req.body.day_note ? String(req.body.day_note).trim().slice(0, 200) || null : null;
  const moodRead = readMood(req.body);
  if (moodRead.error) return res.status(400).json({ error: moodRead.error });
  const mood_note = readMoodNote(req.body);
  const ck = readChecklist(req.body);
  if (ck.error) return res.status(400).json({ error: ck.error });
  // A field day needs the cluster the MR is working in (once the admin has set clusters up). It describes the MR's
  // DAY only: it never touches any doctor's or chemist's location.
  let dayClusters = [];
  if (day_type === 'field_work') {
    const ids = [...new Set(cluster_ids.map(Number))];
    if (ids.some(n => !Number.isInteger(n))) return res.status(400).json({ error: 'Choose your working cluster from the list.' });
    const avail = await pool.query('SELECT id FROM clusters WHERE active = TRUE');
    if (avail.rows.length) {
      if (!ids.length) return res.status(400).json({ error: 'Select the cluster you are working in today.' });
      const ok = new Set(avail.rows.map(r => r.id));
      if (ids.some(n => !ok.has(n))) return res.status(400).json({ error: 'One of the clusters you chose is not available any more. Please choose again.' });
    }
    dayClusters = ids;
  }
  if (lat === undefined || lat === null || lng === undefined || lng === null) {
    return res.status(400).json({ error: 'Location is required to start the day. Please enable location and try again.' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const existing = await client.query(
      `SELECT * FROM work_days WHERE user_id = $1 AND work_date = (now() AT TIME ZONE 'Asia/Kolkata')::date`,
      [req.user.id]
    );
    if (existing.rows[0]) {
      await client.query('ROLLBACK');
      const already = existing.rows[0];
      return res.status(409).json({
        error: already.status === 'closed'
          ? 'Today\'s day is already closed.'
          : 'Today\'s day is already started.'
      });
    }

    const wd = await client.query(
      `INSERT INTO work_days (user_id, work_date, status, start_lat, start_lng, started_at, day_type, day_note, mood, mood_note, checklist)
       VALUES ($1, (now() AT TIME ZONE 'Asia/Kolkata')::date, 'open', $2, $3, now(), $4, $5, $6, $7, $8) RETURNING *`,
      [req.user.id, lat, lng, day_type, day_note, moodRead.mood, mood_note, day_type === 'field_work' && ck.value ? JSON.stringify(ck.value) : null]
    );

    for (const clusterId of dayClusters) {
      await client.query(
        `INSERT INTO work_day_clusters (work_day_id, cluster_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [wd.rows[0].id, clusterId]
      );
    }

    await client.query('COMMIT');
    res.status(201).json(wd.rows[0]);
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    res.status(500).json({ error: 'Could not start the day' });
  } finally {
    client.release();
  }
});

// POST /api/workday/end  { lat, lng }
router.post('/end', async (req, res) => {
  const { lat, lng } = req.body;
  if (lat === undefined || lat === null || lng === undefined || lng === null) {
    return res.status(400).json({ error: 'Location is required to end the day. Please enable location and try again.' });
  }

  try {
    const existing = await pool.query(
      `SELECT * FROM work_days WHERE user_id = $1 AND work_date = (now() AT TIME ZONE 'Asia/Kolkata')::date`,
      [req.user.id]
    );
    if (!existing.rows[0]) return res.status(409).json({ error: "You haven't started today yet." });
    if (existing.rows[0].status === 'closed') return res.status(409).json({ error: 'Today is already closed.' });

    const { rows } = await pool.query(
      `UPDATE work_days SET status = 'closed', end_lat = $2, end_lng = $3, ended_at = now()
       WHERE id = $1 RETURNING *`,
      [existing.rows[0].id, lat, lng]
    );
    res.json(rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not end the day' });
  }
});

// GET /api/workday/recent — this MR's last 8 days (today + 7 back) so they can
// check, and correct, what they chose at Start Day.
router.get('/recent', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT wd.work_date::text AS work_date, wd.day_type, wd.day_note, wd.mood, wd.mood_note, wd.status, wd.started_at, wd.ended_at,
         (SELECT COUNT(DISTINCT v.entity_id) FROM visits v WHERE v.user_id = wd.user_id AND v.entity_type = 'doctor' AND v.category IN ('visit', 'samples', 'gift') AND (v.meet_status IS NULL OR v.meet_status = 'met')
            AND (v.visited_at AT TIME ZONE 'Asia/Kolkata')::date = wd.work_date)::int AS doctor_calls,
         (SELECT COUNT(DISTINCT v.entity_id) FROM visits v WHERE v.user_id = wd.user_id AND v.entity_type = 'chemist' AND v.category IN ('visit', 'samples', 'gift') AND (v.meet_status IS NULL OR v.meet_status = 'met')
            AND (v.visited_at AT TIME ZONE 'Asia/Kolkata')::date = wd.work_date)::int AS chemist_calls
       FROM work_days wd
       WHERE wd.user_id = $1 AND wd.work_date >= (now() AT TIME ZONE 'Asia/Kolkata')::date - 7
       ORDER BY wd.work_date DESC`,
      [req.user.id]
    );
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Fetch failed' });
  }
});

// PUT /api/workday/today  or  PUT /api/workday/2026-10-12  { day_type?, day_note?, mood?, mood_note? }
// An MR fixes the type of one of THEIR OWN days (or updates how they feel) if they got it wrong.
// Today and the 7 days before it can be changed; older days are left alone.
async function changeDayType(req, res, dateExpr, dateParam) {
  const b = req.body, sets = [], vals = [];
  if (b.day_type !== undefined) {
    if (!isDayType(b.day_type)) return res.status(400).json({ error: `day_type must be one of: ${Object.keys(DAY_TYPES).join(', ')}.` });
    sets.push(`day_type = $${vals.length + 1}`); vals.push(b.day_type);
    sets.push(`day_note = $${vals.length + 1}`); vals.push(b.day_note ? String(b.day_note).trim().slice(0, 200) || null : null);
  }
  if (b.mood !== undefined) {
    const m = readMood(b);
    if (m.error) return res.status(400).json({ error: m.error });
    sets.push(`mood = $${vals.length + 1}`); vals.push(m.mood);
    sets.push(`mood_note = $${vals.length + 1}`); vals.push(readMoodNote(b));
  }
  if (!sets.length) return res.status(400).json({ error: `Send a day_type or a mood.` });
  try {
    const found = await pool.query(
      `SELECT id, (work_date >= (now() AT TIME ZONE 'Asia/Kolkata')::date - 7) AS editable FROM work_days WHERE user_id = $1 AND work_date = ${dateExpr}`,
      dateParam ? [req.user.id, dateParam] : [req.user.id]
    );
    if (!found.rows[0]) return res.status(404).json({ error: 'You did not start that day.' });
    if (!found.rows[0].editable) return res.status(403).json({ error: 'Only the last 7 days can be changed. Ask your admin for older days.' });
    const { rows } = await pool.query(`UPDATE work_days SET ${sets.join(', ')} WHERE id = $${vals.length + 1} RETURNING *`, [...vals, found.rows[0].id]);
    res.json(rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not change the day' });
  }
}
router.put('/today', (req, res) => changeDayType(req, res, "(now() AT TIME ZONE 'Asia/Kolkata')::date", null));
router.put('/:date', (req, res) => {
  const d = req.params.date;
  if (!validDate(d)) return res.status(400).json({ error: 'The date must look like 2026-10-12.' });
  return changeDayType(req, res, '$2::date', d);
});

module.exports = router;
