const pool = require('../db/pool');
const { destroyByUrls } = require('./cloudinary');

const TABLES = { doctor: 'doctors', chemist: 'chemists' };

// Deletes a doctor/chemist AND everything that belongs to it: its visits
// (with their replies and sample lines), stock history, links, commission
// payments, and the photos stored for them. Nothing is left behind to show
// up in reports as a "deleted record".
async function deleteRecordCompletely(type, id) {
  const table = TABLES[type];
  if (!table) throw new Error('bad record type');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const rec = await client.query(`SELECT * FROM ${table} WHERE id = $1 FOR UPDATE`, [id]);
    if (!rec.rows[0]) { await client.query('ROLLBACK'); return { found: false }; }

    const urls = [];
    for (const [k, v] of Object.entries(rec.rows[0])) if (k.endsWith('_photo_url') && v) urls.push(v);

    const vis = await client.query('DELETE FROM visits WHERE entity_type = $1 AND entity_id = $2 RETURNING photo_url', [type, id]);
    vis.rows.forEach(r => { if (r.photo_url) urls.push(r.photo_url); });

    if (type === 'doctor') {
      const pays = await client.query('SELECT evidence_url FROM doctor_commission_payments WHERE doctor_id = $1', [id]);
      pays.rows.forEach(r => { if (r.evidence_url) urls.push(r.evidence_url); });
    }

    if (type === 'chemist') {
      const pays = await client.query('SELECT evidence_url FROM chemist_payments WHERE chemist_id = $1', [id]);
      pays.rows.forEach(r => { if (r.evidence_url) urls.push(r.evidence_url); });
      const evs = await client.query('SELECT evidence_url FROM chemist_stock_events WHERE chemist_id = $1', [id]);
      evs.rows.forEach(r => { if (r.evidence_url) urls.push(r.evidence_url); });
    }

    await client.query(`DELETE FROM ${table} WHERE id = $1`, [id]);
    await client.query('COMMIT');
    destroyByUrls(urls); // after commit, in the background
    return { found: true, visits_deleted: vis.rows.length };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

module.exports = { deleteRecordCompletely };
