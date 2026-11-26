const express = require('express');
const pool = require('../db/pool');
const { requireAuth, requireStaff, requireAdmin } = require('../middleware/auth');
const { MARK_TYPES, PERSONAL_MARKS, isMarkType } = require('../utils/daytypes');
const { buildSummary } = require('../utils/monthSummary');

const router = express.Router();
router.use(requireAuth);

const TZ = "'Asia/Kolkata'";
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const istToday = () => new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
const { validDate } = require('../utils/dates');
const isId = (v) => /^\d+$/.test(String(v));

// GET /api/calendar?month=2026-10&user_id=   (Admin / Super User)
// Everything one month's calendar needs: which days each MR worked (their
// Start Day type, hours, doctor and chemist calls) and the holidays / leave /
// non-field days the admin has marked. "Calls" are visits and samples visits
// (gift drop-offs are not calls).
router.get('/', requireStaff, async (req, res) => {
  const month = req.query.month || istToday().slice(0, 7);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return res.status(400).json({ error: 'month must look like 2026-10.' });
  if (req.query.user_id && !isId(req.query.user_id)) return res.status(400).json({ error: 'user_id must be a number' });
  const [y, m] = month.split('-').map(Number);
  const from = `${month}-01`, to = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
  const uid = req.query.user_id ? Number(req.query.user_id) : null;
  const p = uid ? [from, to, uid] : [from, to];
  const u = (col) => (uid ? ` AND ${col} = $3` : '');
  try {
    const [work, loose, marks, users] = await Promise.all([
      pool.query(
        `SELECT wd.user_id, wd.work_date::text AS work_date, wd.day_type, wd.day_note, wd.mood, wd.mood_note, wd.status, wd.started_at, wd.ended_at, TRUE AS has_start,
           (SELECT COUNT(DISTINCT v.entity_id) FROM visits v WHERE v.user_id = wd.user_id AND v.entity_type = 'doctor' AND v.category IN ('visit', 'samples', 'gift') AND (v.meet_status IS NULL OR v.meet_status = 'met')
              AND (v.visited_at AT TIME ZONE ${TZ})::date = wd.work_date)::int AS doctor_calls,
           (SELECT COUNT(DISTINCT v.entity_id) FROM visits v WHERE v.user_id = wd.user_id AND v.entity_type = 'chemist' AND v.category IN ('visit', 'samples', 'gift') AND (v.meet_status IS NULL OR v.meet_status = 'met')
              AND (v.visited_at AT TIME ZONE ${TZ})::date = wd.work_date)::int AS chemist_calls
         FROM work_days wd WHERE wd.work_date BETWEEN $1 AND $2${u('wd.user_id')} ORDER BY wd.work_date, wd.user_id`, p),
      // calls made on a day the MR never pressed Start Day
      pool.query(
        `SELECT v.user_id, (v.visited_at AT TIME ZONE ${TZ})::date::text AS work_date,
           COUNT(*) FILTER (WHERE v.entity_type = 'doctor')::int AS doctor_calls, COUNT(*) FILTER (WHERE v.entity_type = 'chemist')::int AS chemist_calls
         FROM visits v
         WHERE v.category IN ('visit', 'samples', 'gift') AND (v.meet_status IS NULL OR v.meet_status = 'met') AND (v.visited_at AT TIME ZONE ${TZ})::date BETWEEN $1 AND $2${u('v.user_id')}
           AND NOT EXISTS (SELECT 1 FROM work_days w WHERE w.user_id = v.user_id AND w.work_date = (v.visited_at AT TIME ZONE ${TZ})::date)
         GROUP BY 1, 2`, p),
      pool.query(
        `SELECT m.id, m.mark_date::text AS mark_date, m.user_id, u.full_name AS user_name, m.day_type, m.title
         FROM calendar_days m LEFT JOIN users u ON u.id = m.user_id
         WHERE m.mark_date BETWEEN $1 AND $2${uid ? ' AND (m.user_id IS NULL OR m.user_id = $3)' : ''} ORDER BY m.mark_date, m.id`, p),
      pool.query('SELECT id, full_name, role FROM users WHERE active = TRUE ORDER BY full_name')
    ]);
    const merged = [
      ...work.rows,
      ...loose.rows.map(r => ({ ...r, day_type: null, day_note: null, mood: null, mood_note: null, status: null, started_at: null, ended_at: null, has_start: false }))
    ];
    res.json({ month, from, to, today: istToday(), users: users.rows, work: merged, marks: marks.rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Fetch failed' });
  }
});

// GET /api/calendar/summary?from=2026-11-01&to=2026-11-30[&user_id=][&da=all|field]   (Admin / Super User)
// Per-MR totals for a month or any date range: working days, days worked, leave, leave without pay, daily-allowance days, calls.
// The rules are in utils/monthSummary.js. Without user_id it covers every active MR.
router.get('/summary', requireStaff, async (req, res) => {
  const { from, to } = req.query;
  if (!validDate(from) || !validDate(to)) return res.status(400).json({ error: 'Choose the first and last date.' });
  if (from > to) return res.status(400).json({ error: 'The first date must be on or before the last date.' });
  if ((new Date(to + 'T00:00:00Z') - new Date(from + 'T00:00:00Z')) / 86400000 > 400) return res.status(400).json({ error: 'Choose a period of up to 13 months.' });
  if (req.query.user_id && !isId(req.query.user_id)) return res.status(400).json({ error: 'user_id must be a number' });
  const uid = req.query.user_id ? Number(req.query.user_id) : null;
  try {
    res.json(await loadSummary({ from, to, uid, da: req.query.da }));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Fetch failed' });
  }
});

// One query set for both the portal's Month summary and the MR's own "My month" (the same rules, so the two always agree).
async function loadSummary({ from, to, uid, da }) {
  const users = uid
    ? await pool.query('SELECT id, full_name, role FROM users WHERE id = $1', [uid])
    : await pool.query(`SELECT id, full_name, role FROM users WHERE active = TRUE AND role = 'mr' ORDER BY full_name`);
  const ids = users.rows.map(u => u.id);
  if (!ids.length) return buildSummary({ from, to, today: istToday(), users: [], work: [], calls: [], marks: [], daMode: da });
  const [work, calls, marks] = await Promise.all([
    pool.query('SELECT user_id, work_date::text AS work_date, day_type FROM work_days WHERE work_date BETWEEN $1 AND $2 AND user_id = ANY($3::int[])', [from, to, ids]),
    pool.query(
      `SELECT v.user_id, (v.visited_at AT TIME ZONE ${TZ})::date::text AS work_date,
         COUNT(DISTINCT v.entity_id) FILTER (WHERE v.entity_type = 'doctor')::int AS doctor_calls, COUNT(DISTINCT v.entity_id) FILTER (WHERE v.entity_type = 'chemist')::int AS chemist_calls
       FROM visits v WHERE v.category IN ('visit', 'samples', 'gift') AND (v.meet_status IS NULL OR v.meet_status = 'met') AND (v.visited_at AT TIME ZONE ${TZ})::date BETWEEN $1 AND $2 AND v.user_id = ANY($3::int[]) GROUP BY 1, 2`, [from, to, ids]),
    pool.query(`SELECT mark_date::text AS mark_date, user_id, day_type FROM calendar_days WHERE mark_date BETWEEN $1 AND $2 AND (user_id IS NULL OR user_id = ANY($3::int[]))`, [from, to, ids])
  ]);
  return buildSummary({ from, to, today: istToday(), users: users.rows, work: work.rows, calls: calls.rows, marks: marks.rows, daMode: da });
}

// GET /api/calendar/my-month?month=2026-11   (every signed-in user; it is always YOUR OWN month)
// Days worked, daily-allowance days, leave and calls, so an MR does not have to ask the manager.
router.get('/my-month', async (req, res) => {
  const month = req.query.month || istToday().slice(0, 7);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return res.status(400).json({ error: 'month must look like 2026-11' });
  const y = +month.slice(0, 4), m = +month.slice(5, 7);
  const from = `${month}-01`, to = `${month}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`;
  try {
    const sum = await loadSummary({ from, to, uid: req.user.id });
    const r = sum.rows[0];
    if (!r) return res.json({ month, from, to, today: istToday(), found: false });
    res.json({ month, from, to, today: istToday(), found: true,
      working_days: r.working_days, worked_days: r.worked_days, da_days: r.da_days, field_days: r.field_days,
      paid_leave: r.paid_leave, lwp: r.lwp, holidays: r.holidays, sundays: r.sundays, not_marked: r.not_marked,
      doctor_calls: r.doctor_calls, chemist_calls: r.chemist_calls,
      leave_dates: r.leave_dates, lwp_dates: r.lwp_dates, not_marked_dates: r.not_marked_dates });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Fetch failed' });
  }
});

// POST /api/calendar/days   (Admin)
// { from, to?, day_type, title?, user_ids? }   or   { dates: ['2026-11-01', ...], day_type, title?, user_ids?, replace? }
// user_ids omitted = every MR. replace:true first removes what the chosen days already have for that
// same scope (every MR, or the chosen MRs) — that is how the calendar's "drag to select, then set the day" works.
const listDates = (b) => {
  if (Array.isArray(b.dates)) {
    if (!b.dates.length) return { error: 'Choose at least one day.' };
    if (b.dates.length > 62) return { error: 'You can change up to 62 days at a time.' };
    if (b.dates.some(d => !validDate(d))) return { error: 'One of the dates is not valid.' };
    return { dates: [...new Set(b.dates)].sort() };
  }
  const { from } = b, to = b.to || b.from;
  if (!validDate(from) || !validDate(to)) return { error: 'Choose the date (or the first and last date).' };
  if (from > to) return { error: 'The first date must be on or before the last date.' };
  if ((new Date(to + 'T00:00:00Z') - new Date(from + 'T00:00:00Z')) / 86400000 > 61) return { error: 'You can add up to 62 days at a time.' };
  const dates = [];
  for (let d = from; d <= to; d = new Date(new Date(d + 'T00:00:00Z').getTime() + 86400000).toISOString().slice(0, 10)) dates.push(d);
  return { dates };
};
const listUsers = (b) => {
  if (b.user_ids === undefined || b.user_ids === null) return { userIds: [null] }; // every MR
  if (!Array.isArray(b.user_ids) || !b.user_ids.length || b.user_ids.some(x => !Number.isInteger(x))) return { error: 'Choose at least one MR, or leave it for everyone.' };
  return { userIds: b.user_ids };
};

router.post('/days', requireAdmin, async (req, res) => {
  const { day_type } = req.body;
  const dl = listDates(req.body);
  if (dl.error) return res.status(400).json({ error: dl.error });
  if (!isMarkType(day_type)) return res.status(400).json({ error: `day_type must be one of: ${Object.keys(MARK_TYPES).join(', ')}.` });
  const title = req.body.title ? String(req.body.title).trim().slice(0, 120) || null : null;
  const ul = listUsers(req.body);
  if (ul.error) return res.status(400).json({ error: ul.error });
  const { dates } = dl, { userIds } = ul;
  if (PERSONAL_MARKS.includes(day_type) && userIds[0] === null) return res.status(400).json({ error: 'Leave is for named MRs. Choose who is on leave.' });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    let removed = 0, created = 0;
    if (req.body.replace === true) {
      const del = userIds[0] === null
        ? await client.query('DELETE FROM calendar_days WHERE mark_date = ANY($1::date[]) AND user_id IS NULL', [dates])
        : await client.query('DELETE FROM calendar_days WHERE mark_date = ANY($1::date[]) AND user_id = ANY($2::int[])', [dates, userIds]);
      removed = del.rowCount || 0;
    }
    for (const d of dates) {
      for (const uid of userIds) {
        const r = await client.query(
          'INSERT INTO calendar_days (mark_date, user_id, day_type, title, created_by) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING',
          [d, uid, day_type, title, req.user.id]
        );
        created += r.rowCount || 0;
      }
    }
    await client.query('COMMIT');
    res.status(201).json({ created, skipped: dates.length * userIds.length - created, removed });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (err.code === '23503') return res.status(400).json({ error: 'One of the chosen MRs no longer exists.' });
    console.error(err);
    res.status(500).json({ error: 'Could not save' });
  } finally {
    client.release();
  }
});

// POST /api/calendar/days/clear   (Admin)   { dates: [...], user_ids? }
// Removes the marks on the chosen days. With user_ids, only those MRs' marks; without, every mark on those days.
router.post('/days/clear', requireAdmin, async (req, res) => {
  const dl = listDates({ dates: req.body.dates });
  if (dl.error) return res.status(400).json({ error: dl.error });
  try {
    let r;
    if (req.body.user_ids === undefined || req.body.user_ids === null) r = await pool.query('DELETE FROM calendar_days WHERE mark_date = ANY($1::date[])', [dl.dates]);
    else {
      const ul = listUsers(req.body);
      if (ul.error) return res.status(400).json({ error: ul.error });
      r = await pool.query('DELETE FROM calendar_days WHERE mark_date = ANY($1::date[]) AND user_id = ANY($2::int[])', [dl.dates, ul.userIds]);
    }
    res.json({ removed: r.rowCount || 0 });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not remove' });
  }
});

// DELETE /api/calendar/days/:id   (Admin)
router.delete('/days/:id', requireAdmin, async (req, res) => {
  if (!isId(req.params.id)) return res.status(400).json({ error: 'Invalid id' });
  try {
    const { rowCount } = await pool.query('DELETE FROM calendar_days WHERE id = $1', [req.params.id]);
    if (!rowCount) return res.status(404).json({ error: 'Not found' });
    res.status(204).end();
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Delete failed' });
  }
});

module.exports = router;
