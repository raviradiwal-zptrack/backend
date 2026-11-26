const express = require('express');
const pool = require('../db/pool');
const { requireAuth, requireAdmin } = require('../middleware/auth');

const router = express.Router();
router.use(requireAuth);

const isId = (v) => /^\d+$/.test(String(v));
const cleanName = (v) => String(v === undefined || v === null ? '' : v).trim().replace(/\s+/g, ' ');

// GET /api/clusters — clusters this MR can pick from at Start Day, with their city.
// If no assignment rows exist for this user, every active cluster is shown.
// GET /api/clusters?all=1 — Admin: every cluster (also inactive) with how many doctors / chemists belong to it.
router.get('/', async (req, res) => {
  try {
    if (req.query.all && req.user.role === 'admin') {
      const { rows } = await pool.query(
        `SELECT c.id, c.name, c.city_id, ci.name AS city_name, c.active,
           (SELECT COUNT(*) FROM work_day_clusters w WHERE w.cluster_id = c.id)::int AS days_used
         FROM clusters c LEFT JOIN cities ci ON ci.id = c.city_id ORDER BY c.name`
      );
      return res.json(rows);
    }
    const assigned = await pool.query(
      `SELECT c.id, c.name, c.city_id, ci.name AS city_name FROM mr_cluster_assignments a JOIN clusters c ON c.id = a.cluster_id
       LEFT JOIN cities ci ON ci.id = c.city_id
       WHERE a.user_id = $1 AND c.active = TRUE ORDER BY ci.name NULLS LAST, c.name`,
      [req.user.id]
    );
    if (assigned.rows.length) return res.json(assigned.rows);

    const all = await pool.query(
      `SELECT c.id, c.name, c.city_id, ci.name AS city_name FROM clusters c LEFT JOIN cities ci ON ci.id = c.city_id
       WHERE c.active = TRUE ORDER BY ci.name NULLS LAST, c.name`
    );
    res.json(all.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Fetch failed' });
  }
});

// POST /api/clusters  { name, city_id? }   (Admin)
// GET /api/clusters/names — the locality list for the doctor / chemist forms (active clusters, A-Z)
router.get('/names', async (req, res) => {
  try { const { rows } = await pool.query('SELECT name FROM clusters WHERE active = TRUE ORDER BY name'); res.json(rows.map(r => r.name)); }
  catch (err) { console.error(err); res.status(500).json({ error: 'Fetch failed' }); }
});

router.post('/', requireAdmin, async (req, res) => {
  const name = cleanName(req.body.name);
  if (name.length < 2 || name.length > 100) return res.status(400).json({ error: 'The cluster name must be 2 to 100 characters.' });
  const city_id = req.body.city_id === undefined || req.body.city_id === null || req.body.city_id === '' ? null : Number(req.body.city_id);
  if (city_id !== null && !Number.isInteger(city_id)) return res.status(400).json({ error: 'Choose a city from the list.' });
  try {
    const { rows } = await pool.query('INSERT INTO clusters (name, city_id) VALUES ($1, $2) RETURNING id, name, city_id, active', [name, city_id]);
    res.status(201).json(rows[0]);
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'That cluster already exists in this city.' });
    if (err.code === '23503') return res.status(400).json({ error: 'That city does not exist.' });
    console.error(err);
    res.status(500).json({ error: 'Could not add the cluster' });
  }
});

// PUT /api/clusters/:id  { name?, city_id?, active? }   (Admin)
router.put('/:id', requireAdmin, async (req, res) => {
  if (!isId(req.params.id)) return res.status(400).json({ error: 'Invalid id' });
  const b = req.body, sets = [], vals = [];
  if (b.name !== undefined) {
    const name = cleanName(b.name);
    if (name.length < 2 || name.length > 100) return res.status(400).json({ error: 'The cluster name must be 2 to 100 characters.' });
    vals.push(name); sets.push(`name = $${vals.length}`);
  }
  if (b.city_id !== undefined) {
    const c = b.city_id === null || b.city_id === '' ? null : Number(b.city_id);
    if (c !== null && !Number.isInteger(c)) return res.status(400).json({ error: 'Choose a city from the list.' });
    vals.push(c); sets.push(`city_id = $${vals.length}`);
  }
  if (b.active !== undefined) {
    if (typeof b.active !== 'boolean') return res.status(400).json({ error: 'active must be true or false.' });
    vals.push(b.active); sets.push(`active = $${vals.length}`);
  }
  if (!sets.length) return res.status(400).json({ error: 'Nothing to update' });
  try {
    const { rows } = await pool.query(`UPDATE clusters SET ${sets.join(', ')} WHERE id = $${vals.length + 1} RETURNING id, name, city_id, active`, [...vals, req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: 'Not found' });
    res.json(rows[0]);
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'That cluster already exists in this city.' });
    if (err.code === '23503') return res.status(400).json({ error: 'That city does not exist.' });
    console.error(err);
    res.status(500).json({ error: 'Update failed' });
  }
});

// DELETE /api/clusters/:id   (Admin) — only a cluster nobody uses; otherwise deactivate it
router.delete('/:id', requireAdmin, async (req, res) => {
  if (!isId(req.params.id)) return res.status(400).json({ error: 'Invalid id' });
  try {
    const u = await pool.query(`SELECT c.id, (SELECT COUNT(*) FROM work_day_clusters w WHERE w.cluster_id = c.id)::int AS days FROM clusters c WHERE c.id = $1`, [req.params.id]);
    if (!u.rows[0]) return res.status(404).json({ error: 'Not found' });
    if (u.rows[0].days) {
      return res.status(409).json({ error: `This cluster is part of ${u.rows[0].days} past working day(s), so it cannot be deleted. Deactivate it instead — the history stays.` });
    }
    await pool.query('DELETE FROM clusters WHERE id = $1', [req.params.id]);
    res.status(204).end();
  } catch (err) {
    // an older database may still have doctors / chemists pointing at it (a column from before v2.9): the database refuses, we explain
    if (err.code === '23503') return res.status(409).json({ error: 'This cluster is still recorded on old doctor / chemist records, so it cannot be deleted. Deactivate it instead — the history stays.' });
    console.error(err);
    res.status(500).json({ error: 'Delete failed' });
  }
});

module.exports = router;
