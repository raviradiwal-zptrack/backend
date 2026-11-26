// A call (comment, samples, gift) may only be logged when the record is complete enough to be useful:
//  - a doctor or chemist must have a mobile number, and
//  - an RX doctor must be linked to at least one chemist (the "Doctor Billing Chemist" placeholder counts, for doctors with no chemist).
// Returns null when the call may go ahead, else { code, error }. Admin is exempt (decided by the caller).
const pool = require('../db/pool');
async function callGate(type, id) {
  if (type === 'doctor') {
    const r = await pool.query(
      `SELECT d.mobile_number, d.rx_status, (SELECT COUNT(*) FROM doctor_chemist_links l WHERE l.doctor_id = d.id)::int AS links FROM doctors d WHERE d.id = $1`, [id]);
    const d = r.rows[0];
    if (!d) return null;
    if (!String(d.mobile_number || '').trim()) return { code: 'MOBILE_REQUIRED', error: "Add this doctor's mobile number first (Edit the doctor), then add your comment." };
    if (d.rx_status === 'RX' && !d.links) return { code: 'CHEMIST_LINK_REQUIRED', error: 'This is an RX doctor: link a chemist first (Linked Chemists → Link to a Chemist; use "Doctor Billing Chemist" if there is none), then add your comment.' };
    return null;
  }
  if (type === 'chemist') {
    const r = await pool.query('SELECT mobile_number FROM chemists WHERE id = $1', [id]);
    const c = r.rows[0];
    if (!c) return null;
    if (!String(c.mobile_number || '').trim()) return { code: 'MOBILE_REQUIRED', error: "Add this chemist's mobile number first (Edit the chemist), then add your comment." };
  }
  return null;
}
module.exports = { callGate };
