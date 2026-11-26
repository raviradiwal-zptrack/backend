const express = require('express');
const pool = require('../db/pool');
const { requireAuth, requireAdmin, requireStaff } = require('../middleware/auth');
const { doctorLabel, chemistLabel } = require('../utils/labels');
const { validDate, istToday } = require('../utils/dates');

const router = express.Router();
router.use(requireAuth);

// ===== Samples held by each MR =====
// The Admin issues samples to an MR (with the date). Every time the MR logs samples for a doctor, that quantity comes off
// THEIR stock automatically. Balance = issued - returned - given to doctors.
// "Given" is read straight from the samples the MR logged (visit_samples), so deleting a wrong comment puts the samples back.
// Only samples logged on or after the first issue to that MR (for that product) count, so older history does not make
// the balance negative.
const TZ = "'Asia/Kolkata'";
const isId = (v) => /^\d+$/.test(String(v));

const { BALANCES } = require('../utils/sampleBalances');

// GET /api/sample-stock/mine — my own balances (every signed-in user)
router.get('/mine', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT b.product_id, p.name AS product_name, b.issued, b.returned, b.given, b.balance, b.last_issue_on
       FROM (${BALANCES}) b JOIN products p ON p.id = b.product_id WHERE b.user_id = $1 ORDER BY p.name`, [req.user.id]);
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Fetch failed' });
  }
});

// GET /api/sample-stock/summary?user_id=  — every MR's balance per product (Admin / Super User)
router.get('/summary', requireStaff, async (req, res) => {
  const { user_id } = req.query;
  if (user_id && !isId(user_id)) return res.status(400).json({ error: 'user_id must be a number' });
  const p = [], w = [];
  if (user_id) { p.push(Number(user_id)); w.push(`b.user_id = $${p.length}`); }
  try {
    const { rows } = await pool.query(
      `SELECT b.*, u.full_name AS mr_name, p.name AS product_name, p."range" AS product_range
       FROM (${BALANCES}) b JOIN users u ON u.id = b.user_id JOIN products p ON p.id = b.product_id
       ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY u.full_name, p.name`, p);
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Fetch failed' });
  }
});

const SORTS = {
  new: 't.at DESC, t.ref_id DESC', old: 't.at ASC, t.ref_id ASC', mr: 't.mr_name, t.at DESC',
  product: 't.product_name, t.at DESC', doctor: 't.entity_name NULLS LAST, t.at DESC', quantity: 't.quantity DESC, t.at DESC'
};

// GET /api/sample-stock/ledger?user_id=&product_id=&kind=issue|return|given&from=&to=&sort=&limit=&offset=   (Admin / Super User)
// Every movement: samples issued to an MR (date, quantity) and samples the MR gave to doctors (date, quantity, doctor).
router.get('/ledger', requireStaff, async (req, res) => {
  const q = req.query;
  for (const k of ['user_id', 'product_id']) if (q[k] && !isId(q[k])) return res.status(400).json({ error: `${k} must be a number` });
  if ((q.from && !validDate(q.from)) || (q.to && !validDate(q.to))) return res.status(400).json({ error: 'from and to must be dates like 2026-10-06.' });
  if (q.kind && !['issue', 'return', 'given'].includes(q.kind)) return res.status(400).json({ error: "kind must be 'issue', 'return' or 'given'." });
  const limit = Math.min(Math.max(parseInt(q.limit, 10) || 50, 1), 200), offset = Math.max(parseInt(q.offset, 10) || 0, 0);
  const p = [], add = (v) => { p.push(v); return `$${p.length}`; };
  const wi = [], wg = [];
  if (q.user_id) { const n = add(Number(q.user_id)); wi.push(`i.user_id = ${n}`); wg.push(`v.user_id = ${n}`); }
  if (q.product_id) { const n = add(Number(q.product_id)); wi.push(`i.product_id = ${n}`); wg.push(`vs.product_id = ${n}`); }
  if (q.from) { const n = add(q.from); wi.push(`i.issued_on >= ${n}::date`); wg.push(`(v.visited_at AT TIME ZONE ${TZ})::date >= ${n}::date`); }
  if (q.to) { const n = add(q.to); wi.push(`i.issued_on <= ${n}::date`); wg.push(`(v.visited_at AT TIME ZONE ${TZ})::date <= ${n}::date`); }
  if (q.kind === 'issue' || q.kind === 'return') wi.push(`i.kind = ${add(q.kind)}`);
  const issues = `SELECT i.kind AS kind, i.id AS ref_id, i.issued_on::text AS entry_date, i.created_at AS at, i.user_id, u.full_name AS mr_name, i.product_id, p.name AS product_name,
        i.quantity, NULL::text AS entity_type, NULL::int AS entity_id, NULL::text AS entity_name, i.note AS note, ib.full_name AS by_name, TRUE AS counted
      FROM mr_sample_issues i JOIN users u ON u.id = i.user_id JOIN products p ON p.id = i.product_id LEFT JOIN users ib ON ib.id = i.issued_by
      ${wi.length ? 'WHERE ' + wi.join(' AND ') : ''}`;
  const given = `SELECT 'given' AS kind, vs.id AS ref_id, (v.visited_at AT TIME ZONE ${TZ})::date::text AS entry_date, v.visited_at AS at, v.user_id, u.full_name AS mr_name, vs.product_id, p.name AS product_name,
        vs.quantity, v.entity_type, v.entity_id, CASE WHEN v.entity_type = 'doctor' THEN ${doctorLabel('d')} ELSE ${chemistLabel('c')} END AS entity_name, NULL::text AS note, NULL::text AS by_name,
        COALESCE((SELECT (v.visited_at AT TIME ZONE ${TZ})::date >= MIN(x.issued_on) FROM mr_sample_issues x WHERE x.user_id = v.user_id AND x.product_id = vs.product_id), FALSE) AS counted
      FROM visit_samples vs JOIN visits v ON v.id = vs.visit_id JOIN users u ON u.id = v.user_id JOIN products p ON p.id = vs.product_id
      LEFT JOIN doctors d ON v.entity_type = 'doctor' AND d.id = v.entity_id LEFT JOIN chemists c ON v.entity_type = 'chemist' AND c.id = v.entity_id
      ${wg.length ? 'WHERE ' + wg.join(' AND ') : ''}`;
  const union = q.kind === 'given' ? given : (q.kind === 'issue' || q.kind === 'return') ? issues : `${issues} UNION ALL ${given}`;
  try {
    const [rows, cnt] = await Promise.all([
      pool.query(`SELECT * FROM (${union}) t ORDER BY ${SORTS[q.sort] || SORTS.new}, t.ref_id DESC LIMIT ${limit} OFFSET ${offset}`, p),
      pool.query(`SELECT COUNT(*)::int AS n FROM (${union}) t`, p)
    ]);
    res.json({ total: cnt.rows[0].n, limit, offset, rows: rows.rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Fetch failed' });
  }
});

// POST /api/sample-stock/issue  { user_id, issued_on?, kind?: 'issue'|'return', items: [{ product_id, quantity }], note? }   (Admin only)
router.post('/issue', requireAdmin, async (req, res) => {
  const b = req.body;
  const kind = b.kind === undefined ? 'issue' : b.kind;
  if (!['issue', 'return'].includes(kind)) return res.status(400).json({ error: "kind must be 'issue' (given to the MR) or 'return' (handed back by the MR)." });
  if (!isId(b.user_id)) return res.status(400).json({ error: 'Choose the MR.' });
  const issued_on = b.issued_on === undefined || b.issued_on === null || b.issued_on === '' ? istToday() : b.issued_on;
  if (!validDate(issued_on)) return res.status(400).json({ error: 'Choose a valid date.' });
  if (issued_on > istToday()) return res.status(400).json({ error: 'The date cannot be in the future.' });
  if (!Array.isArray(b.items) || !b.items.length) return res.status(400).json({ error: 'Choose at least one product.' });
  if (b.items.length > 60) return res.status(400).json({ error: 'Too many products at once.' });
  const items = [];
  for (const it of b.items) {
    const product_id = Number(it.product_id), quantity = Number(it.quantity);
    if (!Number.isInteger(product_id)) return res.status(400).json({ error: 'Choose a product.' });
    if (it.quantity === '' || it.quantity === null || it.quantity === undefined || !Number.isInteger(quantity) || quantity < 1 || quantity > 1000000) return res.status(400).json({ error: 'Enter a quantity (a whole number above 0) for every ticked product.' });
    items.push({ product_id, quantity });
  }
  const note = b.note === undefined || b.note === null || String(b.note).trim() === '' ? null : String(b.note).trim().slice(0, 500);
  const client = await pool.connect();
  try {
    const u = await client.query('SELECT id, active FROM users WHERE id = $1', [Number(b.user_id)]);
    if (!u.rows[0]) return res.status(404).json({ error: 'That user no longer exists.' });
    if (!u.rows[0].active) return res.status(400).json({ error: 'That user is switched off.' });
    await client.query('BEGIN');
    const made = [];
    for (const it of items) {
      const r = await client.query(
        `INSERT INTO mr_sample_issues (user_id, product_id, kind, quantity, issued_on, note, issued_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
        [Number(b.user_id), it.product_id, kind, it.quantity, issued_on, note, req.user.id]);
      made.push(r.rows[0].id);
    }
    await client.query('COMMIT');
    res.status(201).json({ saved: made.length, ids: made });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (err.code === '23503') return res.status(404).json({ error: 'That MR or product no longer exists.' });
    console.error(err);
    res.status(500).json({ error: 'Could not save' });
  } finally {
    client.release();
  }
});

// DELETE /api/sample-stock/issues/:id  — remove a mistaken entry (Admin only)
router.delete('/issues/:id', requireAdmin, async (req, res) => {
  if (!isId(req.params.id)) return res.status(400).json({ error: 'Invalid id' });
  try {
    const r = await pool.query('DELETE FROM mr_sample_issues WHERE id = $1 RETURNING id', [req.params.id]);
    if (!r.rows[0]) return res.status(404).json({ error: 'Not found' });
    res.status(204).end();
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Delete failed' });
  }
});

module.exports = router;
