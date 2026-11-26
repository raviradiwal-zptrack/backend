const express = require('express');
const pool = require('../db/pool');
const { requireAuth, requireAdmin, requireStaff } = require('../middleware/auth');
const { doctorLabel, chemistLabel, doctorOwner, chemistOwner } = require('../utils/labels');
const { validDate } = require('../utils/dates');

const router = express.Router();
router.use(requireAuth); // each route below says who may use it

// GET /api/admin/mrs — list every MR (and admin) login, for the filter dropdown
router.get('/mrs', requireStaff, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, username, full_name, role FROM users WHERE active = TRUE ORDER BY full_name`
    );
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Fetch failed' });
  }
});

// GET /api/admin/daily-activity?date=YYYY-MM-DD&user_id=&entity_type=&q=
// Returns one merged, chronological timeline of everything logged that day:
// visit/comment entries (with geotag flag) and stock supply/check entries.
// This is the "in-depth daily call analysis" view — filter by date and MR,
// optionally narrow further by entity type or a doctor/chemist name search.
router.get('/daily-activity', requireStaff, async (req, res) => {
  const { date, user_id, entity_type, q } = req.query;
  if (!date) return res.status(400).json({ error: 'date required (YYYY-MM-DD)' });

  const visitParams = [date];
  const visitClauses = [`(v.visited_at AT TIME ZONE 'Asia/Kolkata')::date = $1`];
  if (user_id) { visitParams.push(user_id); visitClauses.push(`v.user_id = $${visitParams.length}`); }
  if (entity_type) { visitParams.push(entity_type); visitClauses.push(`v.entity_type = $${visitParams.length}`); }

  const stockParams = [date];
  const stockClauses = [`(l.logged_at AT TIME ZONE 'Asia/Kolkata')::date = $1`];
  if (user_id) { stockParams.push(user_id); stockClauses.push(`l.user_id = $${stockParams.length}`); }

  try {
    const visitsQuery = pool.query(
      `SELECT
         v.id, 'visit' AS record_type, v.entity_type, v.entity_id,
         CASE WHEN v.entity_type = 'doctor' THEN ${doctorLabel('d')} ELSE ${chemistLabel('c')} END AS entity_name,
         CASE WHEN v.entity_type = 'doctor' THEN ${doctorOwner('d')} ELSE ${chemistOwner('c')} END AS entity_added_by,
         CASE WHEN v.entity_type = 'doctor' THEN d.locality ELSE c.locality END AS area,
         v.category, v.photo_source, v.photo_uploaded_at, v.distance_m, v.location_status,
         (SELECT COALESCE(json_agg(json_build_object('product', p.name, 'quantity', vs.quantity) ORDER BY p.name), '[]'::json)
            FROM visit_samples vs JOIN products p ON p.id = vs.product_id WHERE vs.visit_id = v.id) AS samples,
         v.comment_text, v.photo_url, v.lat, v.lng, v.is_first_visit,
         v.visited_at AS occurred_at, v.user_id, u.full_name AS author_name,
         (SELECT COUNT(*) FROM visit_replies r WHERE r.visit_id = v.id)::int AS reply_count,
         NULL::text AS product_name, NULL::text AS entry_type, NULL::int AS quantity
       FROM visits v
       JOIN users u ON u.id = v.user_id
       LEFT JOIN doctors d ON v.entity_type = 'doctor' AND d.id = v.entity_id
       LEFT JOIN chemists c ON v.entity_type = 'chemist' AND c.id = v.entity_id
       WHERE ${visitClauses.join(' AND ')}
         AND COALESCE(d.id, c.id) IS NOT NULL
       ${entity_type ? '' : ''}`,
      visitParams
    );

    const stockQuery = pool.query(
      `SELECT
         l.id, 'stock' AS record_type, 'chemist' AS entity_type, l.chemist_id AS entity_id,
         ${chemistLabel('c')} AS entity_name,
         c.locality AS area, NULL::text AS category, '[]'::json AS samples,
         COALESCE(ev.notes, l.notes) AS comment_text, ev.evidence_url AS photo_url, NULL::float AS lat, NULL::float AS lng, FALSE AS is_first_visit,
         l.logged_at AS occurred_at, l.user_id, u.full_name AS author_name,
         0 AS reply_count,
         p.name AS product_name, l.entry_type, l.quantity
       FROM chemist_stock_log l
       LEFT JOIN chemist_stock_events ev ON ev.id = l.event_id
       JOIN users u ON u.id = l.user_id
       JOIN chemists c ON c.id = l.chemist_id
       JOIN products p ON p.id = l.product_id
       WHERE ${stockClauses.join(' AND ')}`,
      stockParams
    );

    const [visitsResult, stockResult] = await Promise.all([visitsQuery, stockQuery]);
    let combined = [...visitsResult.rows, ...stockResult.rows];

    // entity_type filter should exclude stock rows if filtering to 'doctor' only
    if (entity_type) combined = combined.filter(r => r.record_type === 'stock' ? entity_type === 'chemist' : true);

    if (q) {
      const qLower = q.toLowerCase();
      combined = combined.filter(r => (r.entity_name || '').toLowerCase().includes(qLower));
    }

    combined.sort((a, b) => new Date(b.occurred_at) - new Date(a.occurred_at));

    // Quick summary counts for the day (respecting the user_id filter, not the q/entity_type narrowing)
    const summary = {
      // calls: one per MR per doctor / chemist (gift drop-offs and repeat comments are not extra calls)
      total_visits: new Set(visitsResult.rows.filter(r => r.category !== 'gift').map(r => `${r.user_id}:${r.entity_type}:${r.entity_id}`)).size,
      first_visits: visitsResult.rows.filter(r => r.is_first_visit).length,
      doctors_visited: new Set(visitsResult.rows.filter(r => r.entity_type === 'doctor').map(r => r.entity_id)).size,
      chemists_visited: new Set(visitsResult.rows.filter(r => r.entity_type === 'chemist').map(r => r.entity_id)).size,
      stock_entries: stockResult.rows.length
    };

    res.json({ summary, activity: combined });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Fetch failed' });
  }
});

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const IST = "'Asia/Kolkata'";

// GET /api/admin/daily-overview?date=YYYY-MM-DD&user_id=
// The Home page's at-a-glance picture of one day: totals, a row per MR (day
// started/ended with locations, calls, samples, gifts...), area coverage, MRs
// who have not started, and records added that day. Admin also gets the
// commission paid that day.
router.get('/daily-overview', requireStaff, async (req, res) => {
  const { date, user_id } = req.query;
  if (!validDate(date)) return res.status(400).json({ error: 'date required (YYYY-MM-DD)' });
  if (user_id && !/^\d+$/.test(String(user_id))) return res.status(400).json({ error: 'user_id must be a number' });
  const isAdmin = req.user.role === 'admin';
  const p = user_id ? [date, Number(user_id)] : [date];
  const u = (col) => (user_id ? ` AND ${col} = $2` : '');
  try {
    const [calls, samples, stock, days, users, areas, newDocs, newChems, commission, marks] = await Promise.all([
      pool.query(
        `SELECT v.user_id, COUNT(*)::int AS entries,
           -- several comments on the same doctor / chemist in a day are ONE call
           COUNT(DISTINCT (v.entity_type, v.entity_id)) FILTER (WHERE v.category <> 'gift' AND (v.meet_status IS NULL OR v.meet_status = 'met'))::int AS calls,
           COUNT(DISTINCT v.entity_id) FILTER (WHERE v.entity_type = 'doctor' AND v.category <> 'gift' AND (v.meet_status IS NULL OR v.meet_status = 'met'))::int AS doctor_calls, COUNT(DISTINCT v.entity_id) FILTER (WHERE v.entity_type = 'chemist' AND v.category <> 'gift' AND (v.meet_status IS NULL OR v.meet_status = 'met'))::int AS chemist_calls,
           COUNT(DISTINCT v.entity_id) FILTER (WHERE v.entity_type = 'doctor' AND v.category <> 'gift' AND (v.meet_status IS NULL OR v.meet_status = 'met'))::int AS doctors, COUNT(DISTINCT v.entity_id) FILTER (WHERE v.entity_type = 'chemist' AND v.category <> 'gift' AND (v.meet_status IS NULL OR v.meet_status = 'met'))::int AS chemists,
           COUNT(*) FILTER (WHERE v.is_first_visit AND v.category <> 'gift' AND (v.meet_status IS NULL OR v.meet_status = 'met'))::int AS first_visits, COUNT(DISTINCT (v.entity_type, v.entity_id)) FILTER (WHERE v.category = 'samples')::int AS sample_calls,
           COUNT(DISTINCT (v.entity_id)) FILTER (WHERE v.entity_type = 'doctor' AND v.meet_status = 'not_met')::int AS doctors_not_met, COUNT(DISTINCT (v.entity_id)) FILTER (WHERE v.entity_type = 'doctor' AND v.meet_status = 'assistant')::int AS doctors_assistant,
           COUNT(*) FILTER (WHERE v.category = 'gift')::int AS gifts, MIN(v.visited_at) FILTER (WHERE v.category <> 'gift') AS first_call_at, MAX(v.visited_at) FILTER (WHERE v.category <> 'gift') AS last_call_at
         FROM visits v WHERE (v.visited_at AT TIME ZONE ${IST})::date = $1${u('v.user_id')} GROUP BY v.user_id`, p),
      pool.query(`SELECT v.user_id, COALESCE(SUM(vs.quantity), 0)::int AS units FROM visit_samples vs JOIN visits v ON v.id = vs.visit_id WHERE (v.visited_at AT TIME ZONE ${IST})::date = $1${u('v.user_id')} GROUP BY v.user_id`, p),
      pool.query(`SELECT l.user_id, COUNT(*)::int AS entries FROM chemist_stock_log l WHERE (l.logged_at AT TIME ZONE ${IST})::date = $1${u('l.user_id')} GROUP BY l.user_id`, p),
      pool.query(`SELECT user_id, status, started_at, start_lat, start_lng, ended_at, end_lat, end_lng, day_type, day_note, mood, mood_note, checklist FROM work_days WHERE work_date = $1${u('user_id')}`, p),
      pool.query(`SELECT id, full_name, role FROM users WHERE active = TRUE${user_id ? ' AND id = $1' : ''} ORDER BY full_name`, user_id ? [Number(user_id)] : []),
      pool.query(
        `SELECT COALESCE(NULLIF(x.area, ''), '(no area)') AS area, COUNT(DISTINCT (x.user_id, x.entity_type, x.entity_id))::int AS calls FROM (
           SELECT v.user_id, v.entity_type, v.entity_id, CASE WHEN v.entity_type = 'doctor' THEN d.locality ELSE c.locality END AS area
           FROM visits v LEFT JOIN doctors d ON v.entity_type = 'doctor' AND d.id = v.entity_id LEFT JOIN chemists c ON v.entity_type = 'chemist' AND c.id = v.entity_id
           WHERE v.category <> 'gift' AND (v.meet_status IS NULL OR v.meet_status = 'met') AND (v.visited_at AT TIME ZONE ${IST})::date = $1${u('v.user_id')}) x GROUP BY 1 ORDER BY calls DESC LIMIT 10`, p),
      pool.query(`SELECT 'doctor' AS entity_type, d.id, ${doctorLabel('d')} AS name, d.locality AS area, u.full_name AS added_by, d.created_at FROM doctors d LEFT JOIN users u ON u.id = d.created_by WHERE (d.created_at AT TIME ZONE ${IST})::date = $1${u('d.created_by')} ORDER BY d.created_at DESC`, p),
      pool.query(`SELECT 'chemist' AS entity_type, c.id, ${chemistLabel('c')} AS name, c.locality AS area, u.full_name AS added_by, c.created_at FROM chemists c LEFT JOIN users u ON u.id = c.created_by WHERE (c.created_at AT TIME ZONE ${IST})::date = $1${u('c.created_by')} ORDER BY c.created_at DESC`, p),
      isAdmin ? pool.query('SELECT COALESCE(SUM(amount), 0)::float AS amount, COUNT(*)::int AS payments FROM doctor_commission_payments WHERE payment_date = $1', [date]) : Promise.resolve(null),
      // holidays / leave / non-field days the admin put on the calendar for this date
      pool.query(`SELECT user_id, day_type, title FROM calendar_days WHERE mark_date = $1${user_id ? ' AND (user_id IS NULL OR user_id = $2)' : ''} ORDER BY id`, p)
    ]);

    const by = (r) => Object.fromEntries(r.rows.map(x => [x.user_id, x]));
    const C = by(calls), S = by(samples), K = by(stock), W = by(days);
    const MARK_ORDER = ['holiday', 'leave', 'leave_unpaid', 'team_meeting', 'team_bonding', 'training', 'office_work', 'travel', 'other'];
    const markFor = (uid) => marks.rows.filter(m => m.user_id === null || m.user_id === uid).sort((x, y) => MARK_ORDER.indexOf(x.day_type) - MARK_ORDER.indexOf(y.day_type))[0] || null;
    const mrs = users.rows
      .map(usr => {
        const c = C[usr.id] || {}, w = W[usr.id];
        const started = w?.started_at || null, ended = w?.ended_at || null;
        const hasActivity = !!(c.entries || K[usr.id] || w);
        const mark = markFor(usr.id);
        return {
          user_id: usr.id, full_name: usr.full_name, role: usr.role,
          status: !hasActivity ? (mark ? 'off' : 'not_started') : (w?.status === 'closed' ? 'closed' : 'in_progress'),
          day_type: w?.day_type || null, day_note: w?.day_note || null, mood: w?.mood ?? null, mood_note: w?.mood_note || null, checklist: w?.checklist || null, mark: mark ? { day_type: mark.day_type, title: mark.title } : null,
          day_started_at: started, start_lat: w?.start_lat ?? null, start_lng: w?.start_lng ?? null,
          day_ended_at: ended, end_lat: w?.end_lat ?? null, end_lng: w?.end_lng ?? null,
          worked_minutes: started && ended ? Math.round((new Date(ended) - new Date(started)) / 60000) : null,
          calls: c.calls || 0, doctor_calls: c.doctor_calls || 0, chemist_calls: c.chemist_calls || 0, doctors: c.doctors || 0, chemists: c.chemists || 0,
          first_visits: c.first_visits || 0, doctors_not_met: c.doctors_not_met || 0, doctors_assistant: c.doctors_assistant || 0, sample_calls: c.sample_calls || 0, sample_units: S[usr.id]?.units || 0, gifts: c.gifts || 0,
          stock_entries: K[usr.id]?.entries || 0, first_call_at: c.first_call_at || null, last_call_at: c.last_call_at || null
        };
      })
      .filter(m => m.role === 'mr' || !['not_started', 'off'].includes(m.status));

    const sum = (k) => mrs.reduce((n, m) => n + m[k], 0);
    const newRecords = [...newDocs.rows, ...newChems.rows].sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
    const mrOnly = mrs.filter(m => m.role === 'mr');
    const summary = {
      total_calls: sum('calls'), doctor_calls: sum('doctor_calls'), chemist_calls: sum('chemist_calls'),
      unique_doctors: sum('doctors'), doctors_not_met: sum('doctors_not_met'), doctors_assistant: sum('doctors_assistant'), unique_chemists: sum('chemists'), first_visits: sum('first_visits'),
      sample_calls: sum('sample_calls'), sample_units: sum('sample_units'), gift_calls: sum('gifts'), stock_entries: sum('stock_entries'),
      new_doctors: newDocs.rows.length, new_chemists: newChems.rows.length,
      mrs_total: mrOnly.length, mrs_started: mrOnly.filter(m => !['not_started', 'off'].includes(m.status)).length, mrs_off: mrOnly.filter(m => m.status === 'off').length
    };
    if (isAdmin) { summary.commission_amount = commission.rows[0].amount; summary.commission_payments = commission.rows[0].payments; }
    res.json({ date, summary, mrs, not_started: mrOnly.filter(m => m.status === 'not_started').map(m => m.full_name),
      // anyone who said they are not feeling well today (1 = unwell, 2 = not so good)
      health_alerts: mrs.filter(m => m.mood !== null && m.mood <= 2).map(m => ({ full_name: m.full_name, mood: m.mood, mood_note: m.mood_note })),
      off_today: mrOnly.filter(m => m.status === 'off').map(m => ({ full_name: m.full_name, day_type: m.mark.day_type, title: m.mark.title })), areas: areas.rows, new_records: newRecords });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Fetch failed' });
  }
});

// GET /api/admin/flagged — doctors/chemists MRs have flagged as invalid,
// for the admin to review and decide: delete (DELETE /api/doctors/:id or
// /api/chemists/:id, admin-only) or dismiss the flag (the unflag routes).
router.get('/flagged', requireAdmin, async (req, res) => {
  try {
    const [doctors, chemists] = await Promise.all([
      pool.query(
        `SELECT d.id, ${doctorLabel('d')} AS entity_name, ${doctorOwner('d')} AS added_by_name, 'doctor' AS entity_type, d.flag_reason, d.flagged_at,
                u.full_name AS flagged_by_name
         FROM doctors d LEFT JOIN users u ON u.id = d.flagged_by
         WHERE d.flagged_invalid = TRUE ORDER BY d.flagged_at DESC`
      ),
      pool.query(
        `SELECT c.id, ${chemistLabel('c')} AS entity_name, 'chemist' AS entity_type, c.flag_reason, c.flagged_at,
                u.full_name AS flagged_by_name
         FROM chemists c LEFT JOIN users u ON u.id = c.flagged_by
         WHERE c.flagged_invalid = TRUE ORDER BY c.flagged_at DESC`
      )
    ]);
    const combined = [...doctors.rows, ...chemists.rows].sort((a, b) => new Date(b.flagged_at) - new Date(a.flagged_at));
    res.json(combined);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Fetch failed' });
  }
});

module.exports = router;
