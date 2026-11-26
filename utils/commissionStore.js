const pool = require('./../db/pool');
const { destroyByUrls } = require('./cloudinary');
const { validDate } = require('./dates');

// The ONE implementation of commission payments. Both URL families (/api/commission and /api/doctors/:id/commission-payments)
// call these functions, so the rules (who, what is valid, how a photo is replaced) can never drift apart again.
// Each function returns { status, body } for the route to send.
const err = (status, error) => ({ status, body: { error } });

function checkPayment(b, partial) {
  if (!partial || b.amount !== undefined) {
    if (b.amount === undefined || b.amount === null || b.amount === '' || isNaN(Number(b.amount)) || Number(b.amount) < 0) return 'A valid amount is required';
  }
  if (!partial || b.payment_date !== undefined) { if (!b.payment_date || !validDate(b.payment_date)) return 'A valid payment date is required'; }
  if (b.evidence_type && !['image', 'pdf'].includes(b.evidence_type)) return "evidence_type must be 'image' or 'pdf'";
  return null;
}

async function listForDoctor(doctorId) {
  const { rows } = await pool.query(
    `SELECT cp.*, cp.payment_date::text AS payment_date, u.full_name AS logged_by_name
       FROM doctor_commission_payments cp LEFT JOIN users u ON u.id = cp.logged_by
      WHERE cp.doctor_id = $1 ORDER BY cp.payment_date DESC, cp.created_at DESC`, [doctorId]);
  return { status: 200, body: rows };
}

async function createPayment(doctorId, b, userId) {
  if (!doctorId || !/^\d+$/.test(String(doctorId))) return err(400, 'Choose a doctor');
  const bad = checkPayment(b, false);
  if (bad) return err(400, bad);
  const exists = await pool.query('SELECT 1 FROM doctors WHERE id = $1', [Number(doctorId)]);
  if (!exists.rows[0]) return err(404, 'That doctor no longer exists');
  const { rows } = await pool.query(
    `INSERT INTO doctor_commission_payments (doctor_id, amount, payment_date, evidence_url, evidence_type, notes, logged_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
    [Number(doctorId), Number(b.amount), b.payment_date, b.evidence_url || null, b.evidence_url ? (b.evidence_type || 'image') : null, b.notes || null, userId]);
  return { status: 201, body: rows[0] };
}

// doctorId is optional: the per-doctor URL passes it so a payment of another doctor cannot be touched through it
async function updatePayment(id, b, doctorId) {
  const bad = checkPayment(b, true);
  if (bad) return err(400, bad);
  const fields = ['amount', 'payment_date', 'notes', 'evidence_url', 'evidence_type'].filter(f => b[f] !== undefined);
  if (!fields.length) return err(400, 'Nothing to update');
  const scoped = doctorId !== undefined && doctorId !== null;
  const old = await pool.query(`SELECT evidence_url FROM doctor_commission_payments WHERE id = $1${scoped ? ' AND doctor_id = $2' : ''}`, scoped ? [id, doctorId] : [id]);
  if (!old.rows[0]) return err(404, 'Not found');
  const data = { ...b };
  if (data.evidence_url === '' || data.evidence_url === null) { data.evidence_url = null; data.evidence_type = null; }
  const keys = fields.includes('evidence_url') ? [...new Set([...fields, 'evidence_type'])] : fields;
  const sets = keys.map((f, i) => `${f} = $${i + 1}`).join(', ');
  const vals = keys.map(f => (data[f] === '' || data[f] === undefined ? null : data[f]));
  const { rows } = await pool.query(
    `UPDATE doctor_commission_payments SET ${sets} WHERE id = $${keys.length + 1}${scoped ? ` AND doctor_id = $${keys.length + 2}` : ''} RETURNING *`,
    scoped ? [...vals, id, doctorId] : [...vals, id]);
  if (!rows[0]) return err(404, 'Not found');
  if (b.evidence_url !== undefined && old.rows[0].evidence_url && old.rows[0].evidence_url !== rows[0].evidence_url) destroyByUrls([old.rows[0].evidence_url]);
  return { status: 200, body: rows[0] };
}

async function deletePayment(id, doctorId) {
  const scoped = doctorId !== undefined && doctorId !== null;
  const r = await pool.query(`DELETE FROM doctor_commission_payments WHERE id = $1${scoped ? ' AND doctor_id = $2' : ''} RETURNING evidence_url`, scoped ? [id, doctorId] : [id]);
  if (!r.rows[0]) return err(404, 'Not found');
  if (r.rows[0].evidence_url) destroyByUrls([r.rows[0].evidence_url]);
  return { status: 204, body: null };
}

// Who may change a payment: the Admin always; any other team member only the payments THEY logged (so an MR can correct a typo, but not touch someone else's entry).
// Returns null when allowed, or a { status, body } answer to send.
async function mayChange(id, user) {
  if (user && user.role === 'admin') return null;
  const r = await pool.query('SELECT logged_by FROM doctor_commission_payments WHERE id = $1', [id]);
  if (!r.rows[0]) return err(404, 'Not found');
  if (r.rows[0].logged_by !== user.id) return err(403, 'You can only change commission entries you logged yourself.');
  return null;
}

module.exports = { checkPayment, listForDoctor, createPayment, updatePayment, deletePayment, mayChange };
