const express = require('express');
const pool = require('../db/pool');
const { requireAuth, requireStaff } = require('../middleware/auth');
const { istToday } = require('../utils/dates');
const { getSettings } = require('../utils/settings');
const { BALANCES } = require('../utils/sampleBalances');
const { doctorLabel, chemistLabel, ownerIdOf } = require('../utils/labels');

const router = express.Router();
router.use(requireAuth);
const TZ = "'Asia/Kolkata'";

// days from today to the next birthday / anniversary (the year is ignored; 29 Feb is kept on 28 Feb in other years)
function daysUntil(ymd, today) {
  const m = +String(ymd).slice(5, 7), d = +String(ymd).slice(8, 10), ty = +today.slice(0, 4), tm = +today.slice(5, 7), td = +today.slice(8, 10);
  const mk = (y) => Date.UTC(y, m - 1, Math.min(d, new Date(Date.UTC(y, m, 0)).getUTCDate()));
  const base = Date.UTC(ty, tm - 1, td);
  let t = mk(ty); if (t < base) t = mk(ty + 1);
  return Math.round((t - base) / 86400000);
}

// GET /api/reminders — what needs the signed-in person's attention today (birthdays / anniversaries in the next 7 days, calls due, today's plan)
router.get('/', async (req, res) => {
  const today = istToday();
  const staff = ['admin', 'super'].includes(req.user.role);
  try {
    const f = (await getSettings()).visit_frequency;
    // an MR is reminded about the doctors they added or called in the last 6 months; staff about everyone
    const scope = staff ? '' : `AND (${ownerIdOf('d')} = $1 OR d.id IN (SELECT v.entity_id FROM visits v WHERE v.entity_type = 'doctor' AND v.user_id = $1 AND v.visited_at > now() - interval '180 days'))`;
    const [docs, due, plan] = await Promise.all([
      pool.query(`SELECT d.id, d.name, d.locality, d.mobile_number, d.birthday_date::text AS birthday_date, d.anniversary_date::text AS anniversary_date FROM doctors d
                   WHERE d.flagged_invalid IS NOT TRUE AND (d.birthday_date IS NOT NULL OR d.anniversary_date IS NOT NULL) ${scope}`, staff ? [] : [req.user.id]),
      pool.query(
        `SELECT
           (SELECT COUNT(*)::int FROM doctors d LEFT JOIN LATERAL (SELECT MAX(v.visited_at) AS last_at FROM visits v WHERE v.entity_type = 'doctor' AND v.entity_id = d.id AND v.category IN ('visit', 'samples', 'gift') AND (v.meet_status IS NULL OR v.meet_status = 'met')) lv ON TRUE
             WHERE d.flagged_invalid IS NOT TRUE AND (lv.last_at IS NULL OR lv.last_at < now() - make_interval(days => CASE WHEN d.core_status = 'CORE' THEN $1::int ELSE $2::int END))) AS doctors,
           (SELECT COUNT(*)::int FROM chemists c LEFT JOIN LATERAL (SELECT MAX(v.visited_at) AS last_at FROM visits v WHERE v.entity_type = 'chemist' AND v.entity_id = c.id AND v.category IN ('visit', 'samples', 'gift') AND (v.meet_status IS NULL OR v.meet_status = 'met')) lv ON TRUE
             WHERE c.flagged_invalid IS NOT TRUE AND (lv.last_at IS NULL OR lv.last_at < now() - make_interval(days => $3::int))) AS chemists`, [f.doctor_core, f.doctor_non_core, f.chemist]),
      pool.query(`SELECT COUNT(*)::int AS planned,
                         COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM visits v WHERE v.user_id = cp.user_id AND v.entity_type = cp.entity_type AND v.entity_id = cp.entity_id AND v.category IN ('visit', 'samples', 'gift') AND (v.meet_status IS NULL OR v.meet_status = 'met') AND (v.visited_at AT TIME ZONE ${TZ})::date = cp.plan_date))::int AS done
                    FROM call_plan cp WHERE cp.user_id = $1 AND cp.plan_date = $2::date`, [req.user.id, today])
    ]);
    const events = [];
    docs.rows.forEach(r => {
      for (const [kind, key] of [['birthday', 'birthday_date'], ['anniversary', 'anniversary_date']]) {
        if (!r[key]) continue;
        const days = daysUntil(r[key], today);
        if (days <= 7) events.push({ kind, doctor_id: r.id, name: r.name, locality: r.locality, mobile_number: r.mobile_number, days_until: days, date: r[key].slice(5) });
      }
    });
    events.sort((a, b) => a.days_until - b.days_until || String(a.name).localeCompare(String(b.name)));
    res.json({ today, events, due: due.rows[0] || { doctors: 0, chemists: 0 }, plan: plan.rows[0] || { planned: 0, done: 0 } });
  } catch (err) {
    if (err.code === '42P01') return res.json({ today, events: [], due: { doctors: 0, chemists: 0 }, plan: { planned: 0, done: 0 } });  // not upgraded yet
    console.error(err);
    res.status(500).json({ error: 'Fetch failed' });
  }
});

// GET /api/reminders/alerts — what the Admin should look at today (Admin / Super User)
router.get('/alerts', requireStaff, async (req, res) => {
  const today = istToday();
  try {
    const a = (await getSettings()).alerts;
    const clock = (await pool.query(`SELECT to_char(now() AT TIME ZONE ${TZ}, 'HH24:MI') AS hm, EXTRACT(DOW FROM now() AT TIME ZONE ${TZ})::int AS dow`)).rows[0] || { hm: '00:00', dow: 1 };
    const sunday = clock.dow === 0;
    const [notStarted, notEnded, far, low] = await Promise.all([
      !sunday && clock.hm >= a.start_by
        ? pool.query(`SELECT u.id, u.full_name FROM users u WHERE u.role = 'mr' AND u.active = TRUE
                        AND NOT EXISTS (SELECT 1 FROM work_days w WHERE w.user_id = u.id AND w.work_date = $1::date)
                        AND NOT EXISTS (SELECT 1 FROM calendar_days c WHERE c.mark_date = $1::date AND (c.user_id IS NULL OR c.user_id = u.id) AND c.day_type IN ('holiday', 'leave'))
                      ORDER BY u.full_name`, [today])
        : { rows: [] },
      clock.hm >= a.end_by
        ? pool.query(`SELECT u.id, u.full_name FROM work_days w JOIN users u ON u.id = w.user_id WHERE w.work_date = $1::date AND w.status = 'open' ORDER BY u.full_name`, [today])
        : { rows: [] },
      pool.query(
        `SELECT v.id, v.distance_m, v.visited_at, v.entity_type, v.entity_id, u.full_name AS mr_name,
                CASE WHEN v.entity_type = 'doctor' THEN ${doctorLabel('d')} ELSE ${chemistLabel('c')} END AS entity_name,
                COUNT(*) OVER ()::int AS total
           FROM visits v JOIN users u ON u.id = v.user_id
           LEFT JOIN doctors d ON v.entity_type = 'doctor' AND d.id = v.entity_id LEFT JOIN chemists c ON v.entity_type = 'chemist' AND c.id = v.entity_id
          WHERE v.location_status = 'far' AND (v.visited_at AT TIME ZONE ${TZ})::date = $1::date ORDER BY v.distance_m DESC LIMIT 10`, [today]),
      pool.query(`SELECT b.user_id, u.full_name AS mr_name, p.name AS product_name, b.balance FROM (${BALANCES}) b JOIN users u ON u.id = b.user_id AND u.active = TRUE JOIN products p ON p.id = b.product_id
                   WHERE b.balance <= $1 ORDER BY b.balance, u.full_name LIMIT 30`, [a.low_sample])
    ]);
    res.json({ today, now: clock.hm, rules: a, not_started: notStarted.rows, not_ended: notEnded.rows,
      far_calls: { count: far.rows[0] ? far.rows[0].total : 0, items: far.rows.map(({ total, ...r }) => r) }, low_sample: low.rows });
  } catch (err) {
    if (err.code === '42P01' || err.code === '42703') return res.status(503).json({ error: 'The database needs the v2.15 upgrade first (see the update guide).' });
    console.error(err);
    res.status(500).json({ error: 'Fetch failed' });
  }
});

module.exports = router;
module.exports.daysUntil = daysUntil;
