const express = require('express');
const pool = require('../db/pool');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { validDate } = require('../utils/dates');

const router = express.Router();
router.use(requireAuth, requireAdmin);   // the audit log is for the Admin only

const SORTS = { new: 'a.at DESC, a.id DESC', old: 'a.at ASC, a.id ASC', user: 'a.user_name, a.at DESC', action: 'a.action, a.at DESC' };

// GET /api/audit?user_id=&action=&entity_type=&from=&to=&q=&sort=&limit=&offset=
router.get('/', async (req, res) => {
  const q = req.query;
  if (q.user_id && !/^\d+$/.test(String(q.user_id))) return res.status(400).json({ error: 'user_id must be a number' });
  if ((q.from && !validDate(q.from)) || (q.to && !validDate(q.to))) return res.status(400).json({ error: 'from and to must be dates like 2026-10-06.' });
  const limit = Math.min(Math.max(parseInt(q.limit, 10) || 50, 1), 200), offset = Math.max(parseInt(q.offset, 10) || 0, 0);
  const p = [], add = (v) => { p.push(v); return `$${p.length}`; }, w = [];
  if (q.user_id) w.push(`a.user_id = ${add(Number(q.user_id))}`);
  if (q.action) w.push(`(a.action = ${add(String(q.action))} OR a.action LIKE ${add(String(q.action).replace(/[%_\\]/g, m => '\\' + m) + '.%')})`);
  if (q.entity_type) w.push(`a.entity_type = ${add(String(q.entity_type))}`);
  if (q.from) w.push(`(a.at AT TIME ZONE 'Asia/Kolkata')::date >= ${add(q.from)}::date`);
  if (q.to) w.push(`(a.at AT TIME ZONE 'Asia/Kolkata')::date <= ${add(q.to)}::date`);
  if (q.q) w.push(`a.summary ILIKE ${add('%' + String(q.q).trim().replace(/[%_\\]/g, m => '\\' + m) + '%')}`);
  const where = w.length ? 'WHERE ' + w.join(' AND ') : '';
  try {
    const [rows, cnt, users, actions] = await Promise.all([
      pool.query(`SELECT a.id, a.at, a.user_id, a.user_name, a.role, a.action, a.entity_type, a.entity_id, a.summary, a.details FROM audit_log a ${where} ORDER BY ${SORTS[q.sort] || SORTS.new}, a.id DESC LIMIT ${limit} OFFSET ${offset}`, p),
      pool.query(`SELECT COUNT(*)::int AS n FROM audit_log a ${where}`, p),
      pool.query(`SELECT DISTINCT user_id, user_name FROM audit_log WHERE user_id IS NOT NULL ORDER BY user_name`),
      pool.query(`SELECT DISTINCT action FROM audit_log ORDER BY action`)
    ]);
    res.json({ total: cnt.rows[0].n, limit, offset, rows: rows.rows, users: users.rows, actions: actions.rows.map(r => r.action) });
  } catch (err) {
    if (err.code === '42P01') return res.status(503).json({ error: 'The database needs the v2.15 upgrade first (see the update guide).' });
    console.error(err);
    res.status(500).json({ error: 'Fetch failed' });
  }
});

module.exports = router;
