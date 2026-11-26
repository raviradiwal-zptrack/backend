const express = require('express');
const pool = require('../db/pool');
const { requireAuth, requireAdmin, requireStaff } = require('../middleware/auth');
const { istToday } = require('../utils/dates');

const router = express.Router();
router.use(requireAuth);
const TZ = "'Asia/Kolkata'";
const METRICS = ['calls', 'doctor_calls', 'chemist_calls', 'unique_doctors', 'new_doctors', 'rx_conversions'];
const LABELS = { calls: 'Calls', doctor_calls: 'Doctor calls', chemist_calls: 'Chemist calls', unique_doctors: 'Different doctors met', new_doctors: 'New doctors added', rx_conversions: 'Doctors converted to RX' };
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

// "One call" = one MR calling one doctor / chemist on one day, whatever the number of comments. Gifts and stock counts are not calls.
async function actuals(month) {
  const first = `${month}-01`;
  const [calls, newDocs, conv] = await Promise.all([
    pool.query(
      `WITH c AS (SELECT DISTINCT v.user_id, v.entity_type, v.entity_id, (v.visited_at AT TIME ZONE ${TZ})::date AS d FROM visits v
                   WHERE v.category IN ('visit', 'samples', 'gift') AND (v.meet_status IS NULL OR v.meet_status = 'met')
                     AND (v.visited_at AT TIME ZONE ${TZ})::date >= $1::date AND (v.visited_at AT TIME ZONE ${TZ})::date < ($1::date + interval '1 month'))
       SELECT user_id, COUNT(*)::int AS calls, COUNT(*) FILTER (WHERE entity_type = 'doctor')::int AS doctor_calls,
              COUNT(*) FILTER (WHERE entity_type = 'chemist')::int AS chemist_calls,
              COUNT(DISTINCT entity_id) FILTER (WHERE entity_type = 'doctor')::int AS unique_doctors
         FROM c GROUP BY user_id`, [first]),
    pool.query(
      `SELECT created_by AS user_id, COUNT(*)::int AS new_doctors FROM doctors
        WHERE created_by IS NOT NULL AND (created_at AT TIME ZONE ${TZ})::date >= $1::date AND (created_at AT TIME ZONE ${TZ})::date < ($1::date + interval '1 month') GROUP BY created_by`, [first]),
    // doctors converted to RX: this month, and ever (a doctor counts once, however many times the status changed)
    pool.query(
      `SELECT user_id, COUNT(DISTINCT doctor_id) FILTER (WHERE (converted_at AT TIME ZONE ${TZ})::date >= $1::date AND (converted_at AT TIME ZONE ${TZ})::date < ($1::date + interval '1 month'))::int AS month_n,
              COUNT(DISTINCT doctor_id)::int AS total_n FROM doctor_conversions WHERE user_id IS NOT NULL GROUP BY user_id`, [first]).catch(e => (e.code === '42P01' ? { rows: [] } : Promise.reject(e)))
  ]);
  const out = {};
  calls.rows.forEach(r => { out[r.user_id] = { calls: r.calls, doctor_calls: r.doctor_calls, chemist_calls: r.chemist_calls, unique_doctors: r.unique_doctors, new_doctors: 0 }; });
  newDocs.rows.forEach(r => { out[r.user_id] = { calls: 0, doctor_calls: 0, chemist_calls: 0, unique_doctors: 0, ...(out[r.user_id] || {}), new_doctors: r.new_doctors }; });
  conv.rows.forEach(r => { out[r.user_id] = { calls: 0, doctor_calls: 0, chemist_calls: 0, unique_doctors: 0, new_doctors: 0, ...(out[r.user_id] || {}), rx_conversions: r.month_n, rx_conv_total: r.total_n }; });
  return out;
}

// How much of the month's working time has passed (Sundays do not count), 0..100
function pacePct(month, today) {
  const y = +month.slice(0, 4), m = +month.slice(5, 7), days = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const todayMonth = today.slice(0, 7);
  if (todayMonth < month) return 0;
  if (todayMonth > month) return 100;
  let total = 0, elapsed = 0;
  for (let d = 1; d <= days; d++) { if (new Date(Date.UTC(y, m - 1, d)).getUTCDay() === 0) continue; total++; if (d <= +today.slice(8, 10)) elapsed++; }
  return total ? Math.round(elapsed / total * 100) : 0;
}

function scoreRows(users, targetRows, actual, month) {
  const tmap = {};
  targetRows.forEach(t => { (tmap[t.user_id] = tmap[t.user_id] || {})[t.metric] = t.target; });
  const pace = pacePct(month, istToday());
  const rows = users.map(u => {
    const targets = tmap[u.id] || {}, act = { calls: 0, doctor_calls: 0, chemist_calls: 0, unique_doctors: 0, new_doctors: 0, rx_conversions: 0, rx_conv_total: 0, ...(actual[u.id] || {}) };
    const pct = {}; let sum = 0, n = 0;
    for (const k of METRICS) if (targets[k] > 0) { pct[k] = Math.round(act[k] / targets[k] * 100); sum += Math.min(pct[k], 150); n++; }
    return { user_id: u.id, full_name: u.full_name, targets, actual: act, pct, overall_pct: n ? Math.round(sum / n) : null, pace_pct: pace, on_track: n ? Math.round(sum / n) >= pace : null };
  });
  const ranked = rows.filter(r => r.overall_pct !== null).sort((a, b) => b.overall_pct - a.overall_pct);
  ranked.forEach((r, i) => { r.rank = i + 1; });
  return { month, metrics: METRICS.map(k => ({ key: k, label: LABELS[k] })), pace_pct: pace, ranked_count: ranked.length, rows };
}
const bad = (res, m) => res.status(400).json({ error: m });

async function board(month, onlyUser) {
  const [users, targets, act] = await Promise.all([
    pool.query(`SELECT id, full_name FROM users WHERE active = TRUE AND role = 'mr' ${onlyUser ? 'AND id = $1' : ''} ORDER BY full_name`, onlyUser ? [onlyUser] : []),
    pool.query(`SELECT user_id, metric, target FROM mr_targets WHERE month = $1::date`, [`${month}-01`]),
    actuals(month)
  ]);
  let rows = users.rows;
  if (onlyUser && !rows.length) rows = [{ id: onlyUser, full_name: '' }];
  return scoreRows(rows, targets.rows, act, month);
}

// GET /api/targets/scorecard?month=2026-10   — every MR: targets, actuals, % and rank (Admin / Super User)
router.get('/scorecard', requireStaff, async (req, res) => {
  const month = req.query.month || istToday().slice(0, 7);
  if (!MONTH_RE.test(month)) return bad(res, 'month must look like 2026-10');
  try { res.json(await board(month)); }
  catch (err) { if (err.code === '42P01') return res.status(503).json({ error: 'The database needs the v2.15 upgrade first (see the update guide).' }); console.error(err); res.status(500).json({ error: 'Fetch failed' }); }
});

// GET /api/targets/mine?month=  — only MY targets and progress (every signed-in user)
router.get('/mine', async (req, res) => {
  const month = req.query.month || istToday().slice(0, 7);
  if (!MONTH_RE.test(month)) return bad(res, 'month must look like 2026-10');
  try {
    const b = await board(month, req.user.id);
    res.json({ month, metrics: b.metrics, pace_pct: b.pace_pct, ...b.rows[0], rank: undefined });
  } catch (err) { if (err.code === '42P01') return res.json({ month, targets: {}, actual: {}, pct: {}, overall_pct: null, pace_pct: 0, metrics: [] }); console.error(err); res.status(500).json({ error: 'Fetch failed' }); }
});

// PUT /api/targets  { month: '2026-10', targets: [{ user_id, metric, target }] }   target '' / null removes it  (Admin)
router.put('/', requireAdmin, async (req, res) => {
  const { month, targets } = req.body || {};
  if (!MONTH_RE.test(String(month || ''))) return bad(res, 'month must look like 2026-10');
  if (!Array.isArray(targets) || !targets.length) return bad(res, 'Nothing to save.');
  if (targets.length > 500) return bad(res, 'Too many at once.');
  for (const t of targets) {
    if (!/^\d+$/.test(String(t.user_id)) || !METRICS.includes(t.metric)) return bad(res, 'Each target needs a user and one of: ' + METRICS.join(', ') + '.');
    if (!(t.target === '' || t.target === null || (Number.isInteger(Number(t.target)) && Number(t.target) >= 0 && Number(t.target) <= 100000))) return bad(res, 'A target must be a whole number (or empty to remove it).');
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const t of targets) {
      if (t.target === '' || t.target === null) await client.query('DELETE FROM mr_targets WHERE user_id = $1 AND month = $2::date AND metric = $3', [Number(t.user_id), `${month}-01`, t.metric]);
      else await client.query(`INSERT INTO mr_targets (user_id, month, metric, target) VALUES ($1, $2::date, $3, $4) ON CONFLICT (user_id, month, metric) DO UPDATE SET target = EXCLUDED.target`, [Number(t.user_id), `${month}-01`, t.metric, Number(t.target)]);
    }
    await client.query('COMMIT');
    res.json({ saved: targets.length, month });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (err.code === '23503') return bad(res, 'One of those users no longer exists.');
    if (err.code === '42P01') return res.status(503).json({ error: 'The database needs the v2.15 upgrade first (see the update guide).' });
    console.error(err);
    res.status(500).json({ error: 'Save failed' });
  } finally { client.release(); }
});

// POST /api/targets/copy  { from: '2026-09', to: '2026-10' } — copy last month's targets (never overwrites what is already set)  (Admin)
router.post('/copy', requireAdmin, async (req, res) => {
  const { from, to } = req.body || {};
  if (!MONTH_RE.test(String(from || '')) || !MONTH_RE.test(String(to || '')) || from === to) return bad(res, 'from and to must be two different months like 2026-10.');
  try {
    const r = await pool.query(`INSERT INTO mr_targets (user_id, month, metric, target) SELECT user_id, $2::date, metric, target FROM mr_targets WHERE month = $1::date ON CONFLICT (user_id, month, metric) DO NOTHING RETURNING id`, [`${from}-01`, `${to}-01`]);
    res.json({ copied: r.rows.length, from, to });
  } catch (err) { console.error(err); res.status(500).json({ error: 'Copy failed' }); }
});

module.exports = router;
module.exports.pacePct = pacePct;
module.exports.scoreRows = scoreRows;
