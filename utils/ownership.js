const pool = require('../db/pool');

// Reads the owner a request wants to set (body.owner_id) and removes it from the body so it can never slip in as an ordinary field.
//   mode 'edit'   : only an Admin may change an owner; anyone else's owner_id is quietly ignored
//   mode 'create' : an Admin or Super User may give a new record to another team member; an MR's is quietly ignored (they own what they add)
// Returns { stop: true } after answering 400, or { value } where value is undefined (nothing to change), null (back to the MR who added it) or a user id.
async function readOwner(req, res, mode) {
  const body = req.body || {};
  if (body.owner_id === undefined) return { value: undefined };
  const raw = body.owner_id;
  delete body.owner_id;
  const allowed = mode === 'edit' ? req.user.role === 'admin' : ['admin', 'super'].includes(req.user.role);
  if (!allowed) return { value: undefined };
  if (raw === null || raw === '') return { value: null };
  if (!/^\d+$/.test(String(raw))) { res.status(400).json({ error: 'Choose an active team member as the owner.' }); return { stop: true }; }
  const u = await pool.query('SELECT 1 FROM users WHERE id = $1 AND active = TRUE', [Number(raw)]);
  if (!u.rows[0]) { res.status(400).json({ error: 'Choose an active team member as the owner.' }); return { stop: true }; }
  return { value: Number(raw) };
}
// When the Admin gives a doctor / chemist to another MR, that record's still-open reminders go with it, so the new owner sees them as their own
// action items (the old owner no longer handles that record). Finished reminders stay as history. Never fails the edit itself.
async function moveOpenReminders(type, id) {
  const tbl = type === 'doctor' ? 'doctors' : 'chemists';
  try {
    const r = await pool.query(
      `UPDATE visit_reminders SET user_id = (SELECT COALESCE(owner_id, created_by) FROM ${tbl} WHERE id = $1), updated_at = now()
        WHERE entity_type = '${type}' AND entity_id = $1 AND status = 'open' AND (SELECT COALESCE(owner_id, created_by) FROM ${tbl} WHERE id = $1) IS NOT NULL
          AND user_id <> (SELECT COALESCE(owner_id, created_by) FROM ${tbl} WHERE id = $1)`, [Number(id)]);
    return r.rowCount || 0;
  } catch (e) { if (e.code !== '42P01') console.error('reminders not moved:', e.message); return 0; }
}

// "Change owner": POST /api/doctors/:id/owner and /api/chemists/:id/owner  { owner_id }.
// In this company any team member can hand a doctor / chemist to another active team member, from the MR app or the portal; the audit log records who did it.
// The record's open reminders go with it. Answers { id, owner_id, owner_name, previous_owner_id }.
function changeOwnerHandler(type) {
  const tbl = type === 'doctor' ? 'doctors' : 'chemists';
  return async (req, res) => {
    const id = req.params.id, raw = (req.body || {}).owner_id;
    if (!/^\d+$/.test(String(id))) return res.status(400).json({ error: 'Invalid id' });
    if (!/^\d+$/.test(String(raw ?? ''))) return res.status(400).json({ error: 'Choose the new owner from the list.' });
    try {
      const u = await pool.query('SELECT id, full_name FROM users WHERE id = $1 AND active = TRUE', [Number(raw)]);
      if (!u.rows[0]) return res.status(400).json({ error: 'Choose an active team member as the owner.' });
      const cur = await pool.query(`SELECT COALESCE(owner_id, created_by) AS owner FROM ${tbl} WHERE id = $1`, [Number(id)]);
      if (!cur.rows[0]) return res.status(404).json({ error: 'That record no longer exists.' });
      await pool.query(`UPDATE ${tbl} SET owner_id = $1 WHERE id = $2`, [Number(raw), Number(id)]);
      const moved = await moveOpenReminders(type, id);
      res.json({ id: Number(id), owner_id: u.rows[0].id, owner_name: u.rows[0].full_name, previous_owner_id: cur.rows[0].owner || null, reminders_moved: moved });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Could not change the owner' });
    }
  };
}
// "Assign many": POST /api/doctors/bulk-owner  { items: [{ entity_type, entity_id }], owner_id }  (Admin / Super User). Used by the map's Assign bar.
async function bulkOwnerHandler(req, res) {
  if (!['admin', 'super'].includes(req.user.role)) return res.status(403).json({ error: 'Only an Admin or Super User can assign many at once.' });
  const b = req.body || {}, items = Array.isArray(b.items) ? b.items : [];
  if (!/^\d+$/.test(String(b.owner_id ?? ''))) return res.status(400).json({ error: 'Choose the MR from the list.' });
  if (!items.length) return res.status(400).json({ error: 'Nothing to assign.' });
  if (items.length > 500) return res.status(400).json({ error: 'Too many at once (500 at most). Draw a smaller area.' });
  const ids = { doctor: [], chemist: [] };
  for (const it of items) { if (!['doctor', 'chemist'].includes(it.entity_type) || !/^\d+$/.test(String(it.entity_id))) return res.status(400).json({ error: 'Each item needs entity_type and entity_id.' }); ids[it.entity_type].push(Number(it.entity_id)); }
  try {
    const u = await pool.query('SELECT id, full_name FROM users WHERE id = $1 AND active = TRUE', [Number(b.owner_id)]);
    if (!u.rows[0]) return res.status(400).json({ error: 'Choose an active team member as the owner.' });
    let changed = 0;
    for (const type of ['doctor', 'chemist']) {
      if (!ids[type].length) continue;
      const tbl = type === 'doctor' ? 'doctors' : 'chemists';
      const r = await pool.query(`UPDATE ${tbl} SET owner_id = $1 WHERE id = ANY($2::int[]) AND COALESCE(owner_id, created_by) IS DISTINCT FROM $1 RETURNING id`, [Number(b.owner_id), ids[type]]);
      for (const row of r.rows) await moveOpenReminders(type, row.id);
      changed += r.rows.length;
    }
    res.json({ changed, unchanged: items.length - changed, owner_id: u.rows[0].id, owner_name: u.rows[0].full_name });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not assign them' });
  }
}
module.exports = { readOwner, moveOpenReminders, changeOwnerHandler, bulkOwnerHandler };
