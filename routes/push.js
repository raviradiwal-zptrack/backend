const express = require('express');
const pool = require('../db/pool');
const { requireAuth } = require('../middleware/auth');
const push = require('../utils/push');
const { istToday } = require('../utils/dates');
const { getSettings } = require('../utils/settings');
const { doctorLabel, ownerIdOf } = require('../utils/labels');
const { scheduledOn } = require('./wall');

const router = express.Router();
const TZ = "'Asia/Kolkata'";
const istNow = () => { const p = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(new Date()); const g = (t) => p.find(x => x.type === t).value; return Number(g('hour')) % 24 * 60 + Number(g('minute')); };
const toMin = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
const WINDOW_MIN = 180;   // a reminder is still sent up to 3 hours after its time (the free server may have been asleep), never after that

// ---- the timer: an outside clock (cron-job.org) opens this address every 15 minutes. It is also what wakes the free server. ----
// GET|POST /api/push/run?key=<CRON_SECRET>
async function run(req, res) {
  const secret = process.env.CRON_SECRET;
  const given = req.query.key || req.get('x-cron-key');
  if (!secret || given !== secret) return res.status(401).json({ error: 'Not allowed' });
  if (!push.available()) return res.status(503).json({ error: push.missingMessage() });
  try {
    const s = (await getSettings(true)).reminders, today = istToday(), now = istNow();
    const out = { today, enabled: s.enabled, morning: 0, evening: 0, skipped: 0 };
    if (!s.enabled) return res.json(out);
    if (new Date(today + 'T00:00:00Z').getUTCDay() === 0) return res.json({ ...out, note: 'Sunday: no reminders' });
    const kinds = [['morning', toMin(s.morning)], ['evening', toMin(s.evening)]].filter(([, t]) => now >= t && now < t + WINDOW_MIN);
    if (!kinds.length) return res.json({ ...out, note: 'No reminder is due right now' });

    // people who have a phone signed up, who have not had this reminder today, and are not on a holiday or leave today
    const people = await pool.query(
      `SELECT DISTINCT u.id, u.full_name FROM users u JOIN push_subscriptions ps ON ps.user_id = u.id
        WHERE u.active = TRUE AND NOT EXISTS (SELECT 1 FROM calendar_days cd WHERE cd.mark_date = $1::date AND (cd.user_id IS NULL OR cd.user_id = u.id) AND cd.day_type IN ('holiday', 'leave', 'leave_unpaid'))`, [today]);
    for (const [kind] of kinds) {
      for (const u of people.rows) {
        const claimed = await pool.query(`INSERT INTO push_log (user_id, kind, day) VALUES ($1, $2, $3::date) ON CONFLICT DO NOTHING RETURNING 1`, [u.id, kind, today]);
        if (!claimed.rows[0]) continue;   // already sent today
        const msg = await compose(u.id, kind, today);
        if (!msg) { out.skipped++; continue; }
        await push.sendToUser(u.id, msg);
        out[kind]++;
      }
    }
    res.json(out);
  } catch (e) { console.error(e); res.status(500).json({ error: 'Run failed' }); }
}
router.get('/run', run);
router.post('/run', run);

// What to say. Only two things are ever reminded: tasks the Admin gave (still open) and RX / Potential doctors whose call day is today.
// Doctors with no chosen call days are never reminded. Returns null when there is nothing to say.
async function compose(userId, kind, today) {
  const [tasks, docs] = await Promise.all([
    pool.query(`SELECT title, (now() AT TIME ZONE 'Asia/Kolkata')::date - (created_at AT TIME ZONE 'Asia/Kolkata')::date AS age FROM wall_tasks WHERE user_id = $1 AND status = 'open' ORDER BY created_at, id`, [userId]),
    pool.query(`SELECT d.id, ${doctorLabel('d')} AS name, d.mr_days,
                       EXISTS (SELECT 1 FROM visits v WHERE v.entity_type = 'doctor' AND v.entity_id = d.id AND v.category IN ('visit', 'samples', 'gift') AND (v.meet_status IS NULL OR v.meet_status = 'met') AND (v.visited_at AT TIME ZONE ${TZ})::date = $2::date) AS called
                  FROM doctors d WHERE d.flagged_invalid IS NOT TRUE AND d.rx_status IN ('RX', 'POTENTIAL') AND d.mr_days IS NOT NULL AND ${ownerIdOf('d')} = $1`, [userId, today])
  ]);
  const due = docs.rows.filter(d => scheduledOn(d.mr_days, today));
  const list = kind === 'evening' ? due.filter(d => !d.called) : due;
  const names = (a) => a.slice(0, 3).map(x => x.name).join(', ') + (a.length > 3 ? ` +${a.length - 3} more` : '');
  const bits = [];
  if (tasks.rows.length) bits.push(`${tasks.rows.length} open task${tasks.rows.length > 1 ? 's' : ''} from the admin${Number(tasks.rows[0].age) >= 2 ? ` (oldest ${tasks.rows[0].age} days)` : ''}: ${names(tasks.rows.map(t => ({ name: t.title })))}`);
  if (list.length) bits.push(kind === 'evening' ? `${list.length} RX/Potential doctor${list.length > 1 ? 's' : ''} due today not called yet: ${names(list)}` : `${list.length} RX/Potential doctor${list.length > 1 ? 's' : ''} due today: ${names(list)}`);
  if (!bits.length) return null;
  return { title: kind === 'evening' ? 'Still to do today' : 'Today’s plan', body: bits.join('. '), url: '/#list', tag: `zv-${kind}` };
}

// ---- everything below needs a signed-in person ----
router.use(requireAuth);
// GET /api/push/key  → { available, key }
router.get('/key', async (req, res) => {
  if (!push.available()) return res.json({ available: false, message: push.missingMessage() });
  try { res.json({ available: true, key: await push.publicKey() }); }
  catch (e) { if (e.code === '42P01') return res.json({ available: false, message: 'The database needs the v2.25 upgrade first.' }); console.error(e); res.status(500).json({ error: 'Could not start reminders' }); }
});
// POST /api/push/subscribe  { endpoint, keys: { p256dh, auth } }
router.post('/subscribe', async (req, res) => {
  const b = req.body || {}, k = b.keys || {};
  if (typeof b.endpoint !== 'string' || !/^https:\/\//.test(b.endpoint) || b.endpoint.length > 600 || typeof k.p256dh !== 'string' || typeof k.auth !== 'string') return res.status(400).json({ error: 'That is not a valid phone registration.' });
  try {
    await pool.query(`INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth) VALUES ($1, $2, $3, $4)
                      ON CONFLICT (endpoint) DO UPDATE SET user_id = EXCLUDED.user_id, p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth`, [req.user.id, b.endpoint, k.p256dh, k.auth]);
    res.json({ ok: true });
  } catch (e) { if (e.code === '42P01') return res.status(503).json({ error: 'The database needs the v2.25 upgrade first.' }); console.error(e); res.status(500).json({ error: 'Save failed' }); }
});
// POST /api/push/unsubscribe  { endpoint }
router.post('/unsubscribe', async (req, res) => {
  try { await pool.query('DELETE FROM push_subscriptions WHERE user_id = $1 AND endpoint = $2', [req.user.id, String((req.body || {}).endpoint || '')]); res.json({ ok: true }); }
  catch (e) { console.error(e); res.status(500).json({ error: 'Failed' }); }
});
// POST /api/push/test  → a test reminder to my own phones
router.post('/test', async (req, res) => {
  try {
    const r = await push.sendToUser(req.user.id, { title: 'Zivanta reminders are on', body: 'You will get your tasks and call-day reminders here.', url: '/#list', tag: 'zv-test' });
    if (r.error) return res.status(503).json({ error: r.error });
    if (!r.sent) return res.status(404).json({ error: 'This phone is not registered yet. Turn reminders on first.' });
    res.json(r);
  } catch (e) { console.error(e); res.status(500).json({ error: 'Test failed' }); }
});

module.exports = router;
module.exports.compose = compose;
