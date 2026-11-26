const express = require('express');
const pool = require('../db/pool');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { doctorLabel, chemistLabel, ownerIdOf, doctorOwner } = require('../utils/labels');
const { validDate, istToday } = require('../utils/dates');
const { daysUntil } = require('./reminders');

// The MR's WALL: today (or the next 7 days) in one place — the Admin's message, doctors scheduled for a call, visit reminders,
// birthdays and anniversaries. Everything is read from the data that already exists (call days, owners, birthdays).
const router = express.Router();
router.use(requireAuth);
const TZ = "'Asia/Kolkata'";
const DAY_KEYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];       // JS getUTCDay() order
const CALL_DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const addDays = (ymd, n) => new Date(Date.UTC(+ymd.slice(0, 4), +ymd.slice(5, 7) - 1, +ymd.slice(8, 10) + n)).toISOString().slice(0, 10);
const weekdayKey = (ymd) => DAY_KEYS[new Date(Date.UTC(+ymd.slice(0, 4), +ymd.slice(5, 7) - 1, +ymd.slice(8, 10))).getUTCDay()];
const isId = (v) => /^\d+$/.test(String(v));

// A doctor on the DEFAULT schedule (no call days set, or all six days open) is a "daily" doctor: they stay on the Doctor / Chemist Calls page.
const isDailyDoctor = (md) => !md || typeof md !== 'object' || CALL_DAYS.every(k => !md[k] || md[k].available !== false);
// Call days apply to RX and Potential doctors only (the query below filters on that). Doctors with chosen call days are scheduled on those weekdays (Mon-Sat only; Sunday has no call days)
const scheduledOn = (md, ymd) => { if (isDailyDoctor(md)) return null; const k = weekdayKey(ymd); const day = CALL_DAYS.includes(k) ? md[k] : null; return day && day.available !== false ? day : null; };

// The dates a view covers:  today = just today · two = today and tomorrow · week = today to the coming Sunday · month = today to the end of the month
const RANGES = ['today', 'two', 'week', 'month'];
const dowOf = (ymd) => new Date(Date.UTC(+ymd.slice(0, 4), +ymd.slice(5, 7) - 1, +ymd.slice(8, 10))).getUTCDay();
const endOfWeek = (today) => addDays(today, dowOf(today) === 0 ? 0 : 7 - dowOf(today));
const endOfMonth = (today) => new Date(Date.UTC(+today.slice(0, 4), +today.slice(5, 7), 0)).toISOString().slice(0, 10);
function datesFor(range, today) {
  const end = range === 'two' ? addDays(today, 1) : range === 'week' ? endOfWeek(today) : range === 'month' ? endOfMonth(today) : today;
  const n = Math.round((new Date(end) - new Date(today)) / 86400000) + 1;
  return Array.from({ length: n }, (_, i) => addDays(today, i));
}
// Birthdays and anniversaries: the short views (Today, Today & Tomorrow) also show the rest of THIS week, compactly; This Week / This Month show exactly their dates
function occasionLastDay(range, today) {
  if (range === 'week') return endOfWeek(today);
  if (range === 'month') return endOfMonth(today);
  return endOfWeek(today) > addDays(today, range === 'two' ? 1 : 0) ? endOfWeek(today) : addDays(today, range === 'two' ? 1 : 0);
}

// GET /api/wall?range=today|two|week|month&scope=mine|team&mr_id=
//   scope=mine : only what belongs to ME (my doctors' call days, birthdays and anniversaries; my reminders)   — the default for an MR
//   scope=team : everything, every item labelled with the MR it belongs to; mr_id narrows it to one team member — the default for Admin / Super User
router.get('/', async (req, res) => {
  const range = RANGES.includes(req.query.range) ? req.query.range : 'today';
  const staff = ['admin', 'super'].includes(req.user.role);
  const scope = req.query.scope === 'mine' ? 'mine' : req.query.scope === 'team' ? 'team' : (staff ? 'team' : 'mine');
  if (req.query.mr_id && !isId(req.query.mr_id)) return res.status(400).json({ error: 'mr_id must be a number' });
  const me = req.user.id, mrId = scope === 'team' && req.query.mr_id ? Number(req.query.mr_id) : null;
  const who = scope === 'mine' ? me : mrId;                       // null = everyone
  const today = istToday();
  // A custom period (from / to, up to 92 days, for planning the coming weeks) replaces the fixed ranges
  let dates;
  if (req.query.from || req.query.to) {
    const f = req.query.from || today, t = req.query.to || addDays(f, 6);
    if (!validDate(f) || !validDate(t)) return res.status(400).json({ error: 'from and to must be dates like 2026-12-01.' });
    if (f > t) return res.status(400).json({ error: 'The start date must be on or before the end date.' });
    const n = Math.round((new Date(t) - new Date(f)) / 86400000) + 1;
    if (n > 92) return res.status(400).json({ error: 'Choose a period of 92 days or less.' });
    dates = Array.from({ length: n }, (_, i) => addDays(f, i));
  } else dates = datesFor(range, today);
  const first = dates[0] < today ? dates[0] : today, last = dates[dates.length - 1], occLast = occasionLastDay(range, today);
  const owns = (a) => (who ? `AND ${ownerIdOf(a)} = $1 ` : '');   // "owned by that person" (when one person is asked for)
  try {
    const [msg, docs, done, rem, bdocs, team, people, tasks] = await Promise.all([
      pool.query(`SELECT m.message_date::text AS date, m.message, u.full_name AS author FROM daily_messages m LEFT JOIN users u ON u.id = m.created_by
                   WHERE m.message_date <= $1::date ORDER BY m.message_date DESC LIMIT 1`, [today]),
      pool.query(`SELECT d.id, ${doctorLabel('d')} AS name, d.locality, d.city, d.speciality, d.rx_status, d.mr_days, ${ownerIdOf('d')} AS owner_id, ${doctorOwner('d')} AS owner_name FROM doctors d
                   WHERE d.flagged_invalid IS NOT TRUE ${owns('d')}AND d.rx_status IN ('RX', 'POTENTIAL') AND d.mr_days IS NOT NULL ORDER BY d.name`, who ? [who] : []),
      pool.query(`SELECT DISTINCT v.entity_id, v.user_id, (v.visited_at AT TIME ZONE ${TZ})::date::text AS day FROM visits v
                   WHERE v.entity_type = 'doctor' AND v.category IN ('visit', 'samples', 'gift') AND (v.meet_status IS NULL OR v.meet_status = 'met')
                     AND (v.visited_at AT TIME ZONE ${TZ})::date BETWEEN $1::date AND $2::date${who ? ' AND v.user_id = $3' : ''}`, who ? [first, last, who] : [first, last]),
      pool.query(`SELECT r.id, r.user_id AS mr_id, ru.full_name AS mr_name, r.entity_type, r.entity_id, r.remind_date::text AS date, to_char(r.remind_time, 'HH24:MI') AS time, r.purpose,
                         CASE WHEN r.entity_type = 'doctor' THEN ${doctorLabel('d')} ELSE ${chemistLabel('c')} END AS name,
                         COALESCE(d.locality, c.locality) AS locality
                    FROM visit_reminders r JOIN users ru ON ru.id = r.user_id
                    LEFT JOIN doctors d ON r.entity_type = 'doctor' AND d.id = r.entity_id LEFT JOIN chemists c ON r.entity_type = 'chemist' AND c.id = r.entity_id
                   WHERE ${who ? 'r.user_id = $1 AND ' : ''}r.status = 'open' AND r.remind_date <= $${who ? 2 : 1}::date AND (d.id IS NOT NULL OR c.id IS NOT NULL)
                   ORDER BY r.remind_date, r.remind_time`, who ? [who, last] : [last]),
      pool.query(`SELECT d.id, d.name, d.locality, d.mobile_number, d.birthday_date::text AS birthday_date, d.anniversary_date::text AS anniversary_date, ${ownerIdOf('d')} AS owner_id, ${doctorOwner('d')} AS owner_name FROM doctors d
                   WHERE d.flagged_invalid IS NOT TRUE ${owns('d')}AND (d.birthday_date IS NOT NULL OR d.anniversary_date IS NOT NULL)`, who ? [who] : []),
      pool.query(`SELECT id, full_name, birthday::text AS birthday FROM users WHERE active = TRUE AND birthday IS NOT NULL`),
      scope === 'team' ? pool.query(`SELECT id, full_name, role FROM users WHERE active = TRUE ORDER BY full_name`) : Promise.resolve({ rows: [] }),
      // pasted tasks: every open one, plus the ones finished in the last 2 days (so a tick can be undone). They are a to-do list, not tied to a date range.
      pool.query(`SELECT t.id, t.user_id AS mr_id, tu.full_name AS mr_name, t.title, t.status, t.completed_at, t.created_at
                    FROM wall_tasks t JOIN users tu ON tu.id = t.user_id
                   WHERE ${who ? 't.user_id = $1 AND ' : ''}(t.status = 'open' OR t.completed_at >= now() - interval '2 days')
                   ORDER BY (t.status = 'done'), t.created_at, t.id`, who ? [who] : []).catch(e => (e.code === '42P01' ? { rows: [] } : Promise.reject(e)))
    ]);
    // doctors scheduled for each date (the owner's call days), never the daily ones; "done" = the owner logged a call on that doctor that day
    const doneSet = new Set(done.rows.map(r => `${r.entity_id}|${r.user_id}|${r.day}`));
    const calls = dates.map(date => ({ date, doctors: docs.rows.map(d => { const w = scheduledOn(d.mr_days, date); return w ? { id: d.id, name: d.name, locality: d.locality, city: d.city, speciality: d.speciality, rx_status: d.rx_status, from: w.from || null, to: w.to || null, owner_id: d.owner_id, owner_name: d.owner_name, done: doneSet.has(`${d.id}|${d.owner_id}|${date}`) } : null; }).filter(Boolean) }));
    // reminders: anything still open from before today is "overdue" and stays visible until it is done
    const overdue = rem.rows.filter(r => r.date < today), items = rem.rows.filter(r => r.date >= today && dates.includes(r.date));
    // birthdays and anniversaries
    const occasions = [];
    const span = Math.round((new Date(occLast) - new Date(today)) / 86400000);
    const within = (md) => { const n = daysUntil(md, today); return n <= span ? n : null; };
    bdocs.rows.forEach(r => [['birthday', 'birthday_date'], ['anniversary', 'anniversary_date']].forEach(([kind, key]) => {
      if (!r[key]) return; const n = within(r[key]);
      if (n !== null) occasions.push({ kind, who: 'doctor', id: r.id, name: r.name, locality: r.locality, mobile_number: r.mobile_number, owner_id: r.owner_id, owner_name: r.owner_name, days_until: n, date: addDays(today, n) });
    }));
    let self_birthday_today = false;
    team.rows.forEach(u => {
      const n = within(u.birthday); if (n === null) return;
      if (u.id === me) { if (n === 0) self_birthday_today = true; return; }
      if (scope === 'team' && (!mrId || u.id === mrId)) occasions.push({ kind: 'birthday', who: 'team', id: u.id, name: u.full_name, days_until: n, date: addDays(today, n) });   // teammates' birthdays belong to the TEAM view
    });
    occasions.sort((a, b) => a.days_until - b.days_until || a.who.localeCompare(b.who) || String(a.name).localeCompare(String(b.name)));
    let planned = [];
    try { const pr = await pool.query(`SELECT cp.id, cp.user_id AS mr_id, u.full_name AS mr_name, cp.entity_type, cp.entity_id, cp.plan_date::text AS date,
                    CASE WHEN cp.entity_type = 'doctor' THEN ${doctorLabel('d')} ELSE ${chemistLabel('c')} END AS name, COALESCE(d.locality, c.locality) AS locality, hf.full_name AS handed_from_name, ab.full_name AS assigned_by_name,
                    EXISTS (SELECT 1 FROM visits v WHERE v.user_id = cp.user_id AND v.entity_type = cp.entity_type AND v.entity_id = cp.entity_id AND v.category IN ('visit', 'samples', 'gift') AND (v.meet_status IS NULL OR v.meet_status = 'met') AND (v.visited_at AT TIME ZONE ${TZ})::date = cp.plan_date) AS done
               FROM call_plan cp JOIN users u ON u.id = cp.user_id LEFT JOIN users hf ON hf.id = cp.handed_from LEFT JOIN users ab ON ab.id = cp.assigned_by
               LEFT JOIN doctors d ON cp.entity_type = 'doctor' AND d.id = cp.entity_id LEFT JOIN chemists c ON cp.entity_type = 'chemist' AND c.id = cp.entity_id
              WHERE cp.plan_date = ANY($1::date[]) ${who ? 'AND cp.user_id = $2' : ''} AND (d.id IS NOT NULL OR c.id IS NOT NULL) ORDER BY cp.plan_date, done, u.full_name, name`, who ? [dates, who] : [dates]); planned = pr.rows; }
    catch (e) { if (e.code !== '42703' && e.code !== '42P01') throw e; }
    res.json({ range, today, dates, scope, mr_id: mrId, message: msg.rows[0] || null, calls, planned, reminders: { overdue, items }, tasks: tasks.rows, occasions, self_birthday_today, team: people.rows });
  } catch (err) {
    if (err.code === '42P01' || err.code === '42703') return res.status(503).json({ error: 'The database needs the v2.16 upgrade first (see the update guide).' });
    console.error(err);
    res.status(500).json({ error: 'Fetch failed' });
  }
});

// ---- The Admin's message for the Wall ----
// GET /api/wall/messages  (Admin): the latest few, for the portal
router.get('/messages', requireAdmin, async (req, res) => {
  try {
    const { rows } = await pool.query(`SELECT m.id, m.message_date::text AS date, m.message, u.full_name AS author FROM daily_messages m LEFT JOIN users u ON u.id = m.created_by ORDER BY m.message_date DESC LIMIT 7`);
    res.json(rows);
  } catch (err) { if (err.code === '42P01') return res.status(503).json({ error: 'The database needs the v2.16 upgrade first (see the update guide).' }); console.error(err); res.status(500).json({ error: 'Fetch failed' }); }
});
// PUT /api/wall/message  { message, date? }  (Admin). One per day; sending it again updates it; an empty message takes that day's message down.
router.put('/message', requireAdmin, async (req, res) => {
  const date = req.body.date || istToday(), text = String(req.body.message === undefined || req.body.message === null ? '' : req.body.message).trim();
  if (!validDate(date)) return res.status(400).json({ error: 'date must look like 2026-10-06.' });
  if (date < istToday() || date > addDays(istToday(), 30)) return res.status(400).json({ error: 'Publish for today, or a day up to 30 days ahead.' });
  if (text.length > 300) return res.status(400).json({ error: 'Keep it short: 300 characters at most.' });
  try {
    if (!text) { await pool.query('DELETE FROM daily_messages WHERE message_date = $1::date', [date]); return res.json({ date, message: null }); }
    const { rows } = await pool.query(
      `INSERT INTO daily_messages (message_date, message, created_by) VALUES ($1::date, $2, $3)
       ON CONFLICT (message_date) DO UPDATE SET message = EXCLUDED.message, created_by = EXCLUDED.created_by, updated_at = now() RETURNING message_date::text AS date, message`,
      [date, text, req.user.id]);
    res.json(rows[0]);
  } catch (err) { if (err.code === '42P01') return res.status(503).json({ error: 'The database needs the v2.16 upgrade first (see the update guide).' }); console.error(err); res.status(500).json({ error: 'Save failed' }); }
});

// ---- Visit reminders (mine) ----
const REM_SELECT = `SELECT r.id, r.entity_type, r.entity_id, r.remind_date::text AS date, to_char(r.remind_time, 'HH24:MI') AS time, r.purpose, r.status, r.completed_at FROM visit_reminders r`;
function checkReminder(b, partial, existingDate) {
  if (!partial || b.remind_date !== undefined) {
    if (!b.remind_date || !validDate(b.remind_date)) return 'Pick a date.';
    if (b.remind_date !== existingDate && b.remind_date < istToday()) return 'Pick today or a later date.';
  }
  if (!partial || b.remind_time !== undefined) { if (!TIME_RE.test(String(b.remind_time || ''))) return 'Pick a time.'; }
  if (!partial || b.purpose !== undefined) { const p = String(b.purpose || '').trim(); if (!p) return 'Say what the reminder is for.'; if (p.length > 200) return 'Keep the task to 200 characters.'; }
  if (b.status !== undefined && !['open', 'done'].includes(b.status)) return "status must be 'open' or 'done'.";
  return null;
}
// GET /api/wall/reminders?entity_type=&entity_id=  — my reminders for one doctor / chemist (open first, then the last few done)
router.get('/reminders', async (req, res) => {
  const { entity_type, entity_id } = req.query;
  if (!['doctor', 'chemist'].includes(entity_type) || !isId(entity_id)) return res.status(400).json({ error: 'entity_type (doctor or chemist) and entity_id are required.' });
  try {
    const { rows } = await pool.query(`${REM_SELECT} WHERE r.user_id = $1 AND r.entity_type = $2 AND r.entity_id = $3
      ORDER BY (r.status = 'done'), CASE WHEN r.status = 'open' THEN r.remind_date END ASC, CASE WHEN r.status = 'done' THEN r.completed_at END DESC LIMIT 20`, [req.user.id, entity_type, Number(entity_id)]);
    res.json(rows);
  } catch (err) { if (err.code === '42P01') return res.json([]); console.error(err); res.status(500).json({ error: 'Fetch failed' }); }
});
// POST /api/wall/reminders  { entity_type, entity_id, remind_date, remind_time, purpose }
router.post('/reminders', async (req, res) => {
  const b = req.body || {};
  if (!['doctor', 'chemist'].includes(b.entity_type) || !isId(b.entity_id)) return res.status(400).json({ error: 'Choose a doctor or chemist.' });
  const bad = checkReminder(b, false);
  if (bad) return res.status(400).json({ error: bad });
  try {
    const ok = await pool.query(`SELECT 1 FROM ${b.entity_type === 'doctor' ? 'doctors' : 'chemists'} WHERE id = $1`, [Number(b.entity_id)]);
    if (!ok.rows[0]) return res.status(404).json({ error: 'That record no longer exists.' });
    const { rows } = await pool.query(
      `INSERT INTO visit_reminders (user_id, entity_type, entity_id, remind_date, remind_time, purpose) VALUES ($1, $2, $3, $4::date, $5::time, $6)
       RETURNING id, entity_type, entity_id, remind_date::text AS date, to_char(remind_time, 'HH24:MI') AS time, purpose, status`,
      [req.user.id, b.entity_type, Number(b.entity_id), b.remind_date, b.remind_time, String(b.purpose).trim()]);
    res.status(201).json(rows[0]);
  } catch (err) { if (err.code === '42P01') return res.status(503).json({ error: 'The database needs the v2.16 upgrade first (see the update guide).' }); console.error(err); res.status(500).json({ error: 'Save failed' }); }
});
// PUT /api/wall/reminders/:id  { remind_date?, remind_time?, purpose?, status? }  — edit, reschedule, mark done / not done (mine only)
router.put('/reminders/:id', async (req, res) => {
  if (!isId(req.params.id)) return res.status(400).json({ error: 'Invalid id' });
  const b = req.body || {};
  try {
    const admin = req.user.role === 'admin';                  // the Admin can work on anybody's reminder and give it to another MR
    const old = await pool.query(`SELECT remind_date::text AS date FROM visit_reminders WHERE id = $1${admin ? '' : ' AND user_id = $2'}`, admin ? [req.params.id] : [req.params.id, req.user.id]);
    if (!old.rows[0]) return res.status(404).json({ error: 'Not found' });
    const bad = checkReminder(b, true, old.rows[0].date);
    if (bad) return res.status(400).json({ error: bad });
    if (b.user_id !== undefined) {
      if (!admin) return res.status(403).json({ error: 'Only the Admin can give a reminder to someone else.' });
      if (!isId(b.user_id)) return res.status(400).json({ error: 'Choose an active team member.' });
      const u = await pool.query('SELECT 1 FROM users WHERE id = $1 AND active = TRUE', [Number(b.user_id)]);
      if (!u.rows[0]) return res.status(400).json({ error: 'Choose an active team member.' });
    }
    const sets = [], p = [];
    const add = (col, val, cast = '') => { p.push(val); sets.push(`${col} = $${p.length}${cast}`); };
    if (b.remind_date !== undefined) add('remind_date', b.remind_date, '::date');
    if (b.remind_time !== undefined) add('remind_time', b.remind_time, '::time');
    if (b.purpose !== undefined) add('purpose', String(b.purpose).trim());
    if (b.user_id !== undefined) add('user_id', Number(b.user_id));
    if (b.status !== undefined) { add('status', b.status); sets.push(b.status === 'done' ? 'completed_at = now()' : 'completed_at = NULL'); }
    if (!sets.length) return res.status(400).json({ error: 'Nothing to change.' });
    p.push(req.params.id);
    if (!admin) p.push(req.user.id);
    const { rows } = await pool.query(`UPDATE visit_reminders SET ${sets.join(', ')}, updated_at = now() WHERE id = $${admin ? p.length : p.length - 1}${admin ? '' : ` AND user_id = $${p.length}`}
       RETURNING id, user_id, entity_type, entity_id, remind_date::text AS date, to_char(remind_time, 'HH24:MI') AS time, purpose, status`, p);
    if (!rows[0]) return res.status(404).json({ error: 'Not found' });
    res.json(rows[0]);
  } catch (err) { console.error(err); res.status(500).json({ error: 'Update failed' }); }
});

// ---- Pasted tasks: the Admin pastes some lines, picks an MR, and every line becomes one to-do on that MR's Wall ----
const MAX_TASKS = 50, MAX_TITLE = 200;
// one task per non-blank line; a leading bullet or number ("- ", "• ", "1. ", "2) ") is tidied away; the same line twice is kept once
function splitTasks(text) {
  const seen = new Set(), out = [];
  String(text === undefined || text === null ? '' : text).split(/\r?\n/).forEach(line => {
    const t = line.replace(/^\s*(?:[-*•–—]+|\d{1,3}[.)])\s+/, '').replace(/\s+/g, ' ').trim();
    if (!t || seen.has(t.toLowerCase())) return;
    seen.add(t.toLowerCase()); out.push(t);
  });
  return out;
}
// POST /api/wall/tasks/bulk  { user_id, text }  (Admin)
router.post('/tasks/bulk', requireAdmin, async (req, res) => {
  const b = req.body || {};
  if (!isId(b.user_id)) return res.status(400).json({ error: 'Choose the MR to give these tasks to.' });
  const lines = splitTasks(b.text);
  if (!lines.length) return res.status(400).json({ error: 'Paste at least one task (one task per line).' });
  if (lines.length > MAX_TASKS) return res.status(400).json({ error: `At most ${MAX_TASKS} tasks at a time — you pasted ${lines.length}.` });
  const long = lines.findIndex(l => l.length > MAX_TITLE);
  if (long >= 0) return res.status(400).json({ error: `Task ${long + 1} is longer than ${MAX_TITLE} characters. Please shorten it or split it into two lines.` });
  try {
    const u = await pool.query('SELECT full_name FROM users WHERE id = $1 AND active = TRUE', [Number(b.user_id)]);
    if (!u.rows[0]) return res.status(400).json({ error: 'Choose an active team member.' });
    const values = [], marks = lines.map((t, i) => { values.push(Number(b.user_id), t, req.user.id); return `($${i * 3 + 1}, $${i * 3 + 2}, $${i * 3 + 3})`; });
    const { rows } = await pool.query(`INSERT INTO wall_tasks (user_id, title, created_by) VALUES ${marks.join(', ')} RETURNING id, title`, values);
    try { const push = require('../utils/push'); if (push.available()) push.sendToUser(Number(b.user_id), { title: rows.length > 1 ? `${rows.length} new tasks from the admin` : 'New task from the admin', body: rows.slice(0, 3).map(t => t.title).join('; '), url: '/#list', tag: 'zv-task' }).catch(() => {}); } catch (e) { /* the tasks are saved either way */ }
    res.status(201).json({ created: rows.length, mr_name: u.rows[0].full_name, tasks: rows });
  } catch (err) { if (err.code === '42P01') return res.status(503).json({ error: 'The database needs the v2.19 upgrade first (see the update guide).' }); console.error(err); res.status(500).json({ error: 'Save failed' }); }
});
// GET /api/wall/tasks/recent  (Admin): every OPEN task (oldest first, so nothing is forgotten), then the latest finished ones
router.get('/tasks/recent', requireAdmin, async (req, res) => {
  try {
    const { rows } = await pool.query(`SELECT t.id, t.title, t.status, t.completed_at, t.created_at, t.user_id, u.full_name AS mr_name FROM wall_tasks t JOIN users u ON u.id = t.user_id ORDER BY (t.status = 'done'), CASE WHEN t.status = 'open' THEN t.created_at END ASC, t.created_at DESC, t.id DESC LIMIT 80`);
    res.json(rows);
  } catch (err) { if (err.code === '42P01') return res.json([]); console.error(err); res.status(500).json({ error: 'Fetch failed' }); }
});
// PUT /api/wall/tasks/:id  { status? , title?, user_id? } — an MR ticks / un-ticks his own task; the Admin can also reword it or give it to someone else
router.put('/tasks/:id', async (req, res) => {
  if (!isId(req.params.id)) return res.status(400).json({ error: 'Invalid id' });
  const b = req.body || {}, admin = req.user.role === 'admin';
  if (b.status !== undefined && !['open', 'done'].includes(b.status)) return res.status(400).json({ error: "status must be 'open' or 'done'." });
  if ((b.title !== undefined || b.user_id !== undefined) && !admin) return res.status(403).json({ error: 'Only the Admin can change or reassign a task.' });
  const sets = [], p = [];
  const add = (col, val) => { p.push(val); sets.push(`${col} = $${p.length}`); };
  try {
    if (b.title !== undefined) { const t = String(b.title).replace(/\s+/g, ' ').trim(); if (!t || t.length > MAX_TITLE) return res.status(400).json({ error: `The task must be 1 to ${MAX_TITLE} characters.` }); add('title', t); }
    if (b.user_id !== undefined) {
      if (!isId(b.user_id)) return res.status(400).json({ error: 'Choose an active team member.' });
      const u = await pool.query('SELECT 1 FROM users WHERE id = $1 AND active = TRUE', [Number(b.user_id)]);
      if (!u.rows[0]) return res.status(400).json({ error: 'Choose an active team member.' });
      add('user_id', Number(b.user_id));
    }
    if (b.status !== undefined) { add('status', b.status); sets.push(b.status === 'done' ? 'completed_at = now()' : 'completed_at = NULL'); }
    if (!sets.length) return res.status(400).json({ error: 'Nothing to change.' });
    p.push(req.params.id);
    let where = `id = $${p.length}`;
    if (!admin) { p.push(req.user.id); where += ` AND user_id = $${p.length}`; }
    const { rows } = await pool.query(`UPDATE wall_tasks SET ${sets.join(', ')}, updated_at = now() WHERE ${where} RETURNING id, user_id, title, status, completed_at`, p);
    if (!rows[0]) return res.status(404).json({ error: 'Not found' });
    res.json(rows[0]);
  } catch (err) { console.error(err); res.status(500).json({ error: 'Update failed' }); }
});
// DELETE /api/wall/tasks/:id  (Admin)
router.delete('/tasks/:id', requireAdmin, async (req, res) => {
  if (!isId(req.params.id)) return res.status(400).json({ error: 'Invalid id' });
  try { const r = await pool.query('DELETE FROM wall_tasks WHERE id = $1', [req.params.id]); if (!r.rowCount) return res.status(404).json({ error: 'Not found' }); res.json({ ok: true }); }
  catch (err) { console.error(err); res.status(500).json({ error: 'Delete failed' }); }
});

module.exports = router;
module.exports.splitTasks = splitTasks;
module.exports.isDailyDoctor = isDailyDoctor;
module.exports.scheduledOn = scheduledOn;
module.exports.occasionLastDay = occasionLastDay;
