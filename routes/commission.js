const express = require('express');
const pool = require('../db/pool');
const { doctorLabel, doctorOwner } = require('../utils/labels');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const store = require('../utils/commissionStore');

const router = express.Router();
router.use(requireAuth); // commission paid is VISIBLE to every signed-in user (read-only); any team member can add (with a screenshot) and edit / delete their own entries; the Admin can change any (see below)

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const validDate = (s) => DATE_RE.test(s) && !isNaN(new Date(s + 'T00:00:00Z')) && new Date(s + 'T00:00:00Z').toISOString().slice(0, 10) === s;
const COLS = `cp.id, cp.doctor_id, ${doctorLabel('d')} AS doctor_name, ${doctorOwner('d')} AS added_by_name, d.city, d.locality, cp.amount::float AS amount,
              cp.payment_date::text AS payment_date, cp.notes, cp.evidence_url, cp.evidence_type, cp.created_at, u.full_name AS logged_by_name`;

function filters(q) {
  const where = [], params = [];
  const add = (v) => { params.push(v); return `$${params.length}`; };
  if (q.from) where.push(`cp.payment_date >= ${add(q.from)}`);
  if (q.to) where.push(`cp.payment_date <= ${add(q.to)}`);
  if (q.doctor_id) where.push(`cp.doctor_id = ${add(Number(q.doctor_id))}`);
  if (q.q) where.push(`d.name ILIKE ${add('%' + String(q.q).trim() + '%')}`);
  return { clause: where.length ? 'WHERE ' + where.join(' AND ') : '', params };
}
const FROM = `FROM doctor_commission_payments cp JOIN doctors d ON d.id = cp.doctor_id LEFT JOIN users u ON u.id = cp.logged_by`;

const SORTS = {
  new: 'cp.payment_date DESC', old: 'cp.payment_date ASC', doctor: `${doctorLabel('d')}, cp.payment_date DESC`, doctor_desc: `${doctorLabel('d')} DESC, cp.payment_date DESC`,
  area: 'd.locality NULLS LAST, cp.payment_date DESC', area_desc: 'd.locality DESC NULLS LAST, cp.payment_date DESC',
  amount: 'cp.amount ASC, cp.payment_date DESC', amount_desc: 'cp.amount DESC, cp.payment_date DESC',
  by: 'u.full_name NULLS LAST, cp.payment_date DESC', by_desc: 'u.full_name DESC NULLS LAST, cp.payment_date DESC'
};
// GET /api/commission?from=&to=&doctor_id=&q=&sort=&limit=&offset=
router.get('/', async (req, res) => {
  const q = req.query;
  if ((q.from && !validDate(q.from)) || (q.to && !validDate(q.to))) return res.status(400).json({ error: 'from and to must be dates like 2026-10-06.' });
  if (q.from && q.to && q.from > q.to) return res.status(400).json({ error: 'The start date must be on or before the end date.' });
  if (q.doctor_id && !/^\d+$/.test(String(q.doctor_id))) return res.status(400).json({ error: 'doctor_id must be a number.' });
  const limit = Math.min(Math.max(parseInt(q.limit, 10) || 100, 1), 500);
  const offset = Math.max(parseInt(q.offset, 10) || 0, 0);
  const f = filters(q);
  try {
    const [rows, summary, byDoctor] = await Promise.all([
      pool.query(`SELECT ${COLS} ${FROM} ${f.clause} ORDER BY ${SORTS[q.sort] || SORTS.new}, cp.id DESC LIMIT $${f.params.length + 1} OFFSET $${f.params.length + 2}`, [...f.params, limit, offset]),
      pool.query(`SELECT COALESCE(SUM(cp.amount), 0)::float AS total_amount, COUNT(*)::int AS payments, COUNT(DISTINCT cp.doctor_id)::int AS doctors ${FROM} ${f.clause}`, f.params),
      pool.query(`SELECT ${doctorLabel('d')} AS doctor_name, SUM(cp.amount)::float AS amount, COUNT(*)::int AS payments ${FROM} ${f.clause} GROUP BY d.id, d.name, d.hospital_name ORDER BY amount DESC LIMIT 10`, f.params)
    ]);
    res.json({ total: summary.rows[0].payments, limit, offset, summary: { ...summary.rows[0], top_doctors: byDoctor.rows }, rows: rows.rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Fetch failed' });
  }
});

const send = (res, r) => (r.status === 204 ? res.status(204).end() : res.status(r.status).json(r.body));
const fail = (res, what, e) => { console.error(e); res.status(500).json({ error: what }); };

// POST /api/commission  { doctor_id, amount, payment_date, notes?, evidence_url?, evidence_type? }  (evidence is optional)  — Admin only
router.post('/', async (req, res) => {
  try { send(res, await store.createPayment(req.body.doctor_id, req.body, req.user.id)); } catch (e) { fail(res, 'Create failed', e); }
});

// PUT /api/commission/:id  { amount?, payment_date?, notes?, evidence_url? (null/'' removes), evidence_type? }  — Admin only
router.put('/:id', async (req, res) => {
  try { const no = await store.mayChange(req.params.id, req.user); if (no) return send(res, no); send(res, await store.updatePayment(req.params.id, req.body)); } catch (e) { fail(res, 'Update failed', e); }
});

// DELETE /api/commission/:id  — Admin only
router.delete('/:id', async (req, res) => {
  try { const no = await store.mayChange(req.params.id, req.user); if (no) return send(res, no); send(res, await store.deletePayment(req.params.id)); } catch (e) { fail(res, 'Delete failed', e); }
});

module.exports = router;
