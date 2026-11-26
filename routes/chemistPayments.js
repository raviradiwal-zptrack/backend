const express = require('express');
const pool = require('../db/pool');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { destroyByUrls } = require('../utils/cloudinary');

const router = express.Router();
router.use(requireAuth);

// Payments received from a chemist. Any MR can record one; only an admin edits or deletes.
const MODES = ['cash', 'upi', 'cheque', 'bank_transfer', 'other'];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const istToday = () => new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
const { validDate } = require('../utils/dates');
const isId = (v) => /^\d+$/.test(String(v));

const COLS = `p.id, p.chemist_id, p.amount::float AS amount, p.payment_date::text AS payment_date, p.mode, p.reference, p.notes,
  p.evidence_url, p.evidence_type, p.created_at, p.logged_by, u.full_name AS logged_by_name`;
const FROM = 'FROM chemist_payments p LEFT JOIN users u ON u.id = p.logged_by';

function check(b, partial) {
  if (!partial || b.amount !== undefined) {
    const n = Number(b.amount);
    if (b.amount === undefined || b.amount === null || b.amount === '' || !Number.isFinite(n) || n <= 0) return 'Enter the amount received.';
    if (n > 1e9) return 'That amount is too large.';
  }
  if (!partial || b.payment_date !== undefined) {
    if (!b.payment_date || !validDate(b.payment_date)) return 'Choose the payment date.';
    if (b.payment_date > istToday()) return 'The payment date cannot be in the future.';
  }
  if (b.mode !== undefined && !MODES.includes(b.mode)) return `mode must be one of: ${MODES.join(', ')}.`;
  if (b.evidence_type && !['image', 'pdf'].includes(b.evidence_type)) return "evidence_type must be 'image' or 'pdf'";
  return null;
}
const text = (v, max) => (v === undefined || v === null || String(v).trim() === '' ? null : String(v).trim().slice(0, max));

// GET /api/chemists/:id/payments   (everyone signed in)
router.get('/:id/payments', async (req, res) => {
  if (!isId(req.params.id)) return res.status(400).json({ error: 'Invalid id' });
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 200, 1), 500);
  try {
    const { rows } = await pool.query(`SELECT ${COLS} ${FROM} WHERE p.chemist_id = $1 ORDER BY p.payment_date DESC, p.id DESC LIMIT ${limit}`, [req.params.id]);
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Fetch failed' });
  }
});

// POST /api/chemists/:id/payments  { amount, payment_date, mode?, reference?, notes?, evidence_url?, evidence_type? }
router.post('/:id/payments', async (req, res) => {
  if (!isId(req.params.id)) return res.status(400).json({ error: 'Invalid id' });
  const b = req.body;
  const bad = check(b, false);
  if (bad) return res.status(400).json({ error: bad });
  try {
    const ins = await pool.query(
      `INSERT INTO chemist_payments (chemist_id, amount, payment_date, mode, reference, notes, evidence_url, evidence_type, logged_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
      [req.params.id, Number(b.amount), b.payment_date, b.mode || 'cash', text(b.reference, 100), text(b.notes, 500),
       b.evidence_url || null, b.evidence_url ? (b.evidence_type || 'image') : null, req.user.id]
    );
    const { rows } = await pool.query(`SELECT ${COLS} ${FROM} WHERE p.id = $1`, [ins.rows[0].id]);
    res.status(201).json(rows[0]);
  } catch (err) {
    if (err.code === '23503') return res.status(404).json({ error: 'That chemist no longer exists.' });
    console.error(err);
    res.status(500).json({ error: 'Could not record the payment' });
  }
});

// PUT /api/chemists/:id/payments/:paymentId   (admin only)  amount?, payment_date?, mode?, reference?, notes?, evidence_url? (null removes)
router.put('/:id/payments/:paymentId', requireAdmin, async (req, res) => {
  const b = req.body;
  const bad = check(b, true);
  if (bad) return res.status(400).json({ error: bad });
  const fields = ['amount', 'payment_date', 'mode', 'reference', 'notes', 'evidence_url', 'evidence_type'].filter(f => b[f] !== undefined);
  if (!fields.length) return res.status(400).json({ error: 'Nothing to update' });
  try {
    const old = await pool.query('SELECT evidence_url FROM chemist_payments WHERE id = $1 AND chemist_id = $2', [req.params.paymentId, req.params.id]);
    if (!old.rows[0]) return res.status(404).json({ error: 'Not found' });
    const data = { ...b };
    if (data.evidence_url === '' || data.evidence_url === null) { data.evidence_url = null; data.evidence_type = null; }
    const keys = fields.includes('evidence_url') ? [...new Set([...fields, 'evidence_type'])] : fields;
    const sets = keys.map((f, i) => `${f} = $${i + 1}`).join(', ');
    const vals = keys.map(f => (data[f] === '' || data[f] === undefined ? null : (f === 'amount' ? Number(data[f]) : data[f])));
    const upd = await pool.query(`UPDATE chemist_payments SET ${sets} WHERE id = $${keys.length + 1} AND chemist_id = $${keys.length + 2} RETURNING id, evidence_url`, [...vals, req.params.paymentId, req.params.id]);
    if (b.evidence_url !== undefined && old.rows[0].evidence_url && old.rows[0].evidence_url !== upd.rows[0].evidence_url) destroyByUrls([old.rows[0].evidence_url]);
    const { rows } = await pool.query(`SELECT ${COLS} ${FROM} WHERE p.id = $1`, [upd.rows[0].id]);
    res.json(rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Update failed' });
  }
});

// DELETE /api/chemists/:id/payments/:paymentId   (admin only)
router.delete('/:id/payments/:paymentId', requireAdmin, async (req, res) => {
  try {
    const r = await pool.query('DELETE FROM chemist_payments WHERE id = $1 AND chemist_id = $2 RETURNING evidence_url', [req.params.paymentId, req.params.id]);
    if (!r.rows[0]) return res.status(404).json({ error: 'Not found' });
    if (r.rows[0].evidence_url) destroyByUrls([r.rows[0].evidence_url]);
    res.status(204).end();
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Delete failed' });
  }
});

module.exports = router;
