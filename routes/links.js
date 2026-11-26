const express = require('express');
const pool = require('../db/pool');
const { requireAuth } = require('../middleware/auth');

const router = express.Router();
router.use(requireAuth);

// POST /api/links/doctor-chemist  { doctor_id, chemist_id, notes?, product_ids? }
// Links a doctor and a chemist in ONE request (product_ids, if given, are linked in the same request).
// Returns { ..., created } — created is false if they were already linked.
router.post('/doctor-chemist', async (req, res) => {
  const { doctor_id, chemist_id, notes } = req.body;
  if (!doctor_id || !chemist_id) return res.status(400).json({ error: 'doctor_id and chemist_id required' });
  const productIds = Array.isArray(req.body.product_ids) ? req.body.product_ids.map(Number).filter(Number.isInteger).slice(0, 60) : [];
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `INSERT INTO doctor_chemist_links (doctor_id, chemist_id, notes)
       VALUES ($1,$2,$3)
       ON CONFLICT (doctor_id, chemist_id) DO UPDATE SET notes = COALESCE($3, doctor_chemist_links.notes)
       RETURNING *, (xmax = 0) AS created`,
      [doctor_id, chemist_id, notes || null]
    );
    for (const product_id of productIds) {
      await client.query(
        `INSERT INTO doctor_chemist_products (doctor_id, chemist_id, product_id) VALUES ($1,$2,$3)
         ON CONFLICT (doctor_id, chemist_id, product_id) DO NOTHING`,
        [doctor_id, chemist_id, product_id]
      );
    }
    await client.query('COMMIT');
    res.status(201).json(rows[0]);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (err.code === '23503') return res.status(404).json({ error: 'That doctor or chemist no longer exists.' });
    console.error(err);
    res.status(500).json({ error: 'Link failed' });
  } finally {
    client.release();
  }
});

// DELETE /api/links/doctor-chemist/:doctor_id/:chemist_id
// Removes the relationship AND every product link between that pair.
router.delete('/doctor-chemist/:doctor_id/:chemist_id', async (req, res) => {
  const { doctor_id, chemist_id } = req.params;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM doctor_chemist_products WHERE doctor_id = $1 AND chemist_id = $2', [doctor_id, chemist_id]);
    const r = await client.query('DELETE FROM doctor_chemist_links WHERE doctor_id = $1 AND chemist_id = $2', [doctor_id, chemist_id]);
    await client.query('COMMIT');
    if (!r.rowCount) return res.status(404).json({ error: 'They are not linked.' });
    res.status(204).end();
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error(err);
    res.status(500).json({ error: 'Unlink failed' });
  } finally {
    client.release();
  }
});

// POST /api/links/doctor-chemist-product  { doctor_id, chemist_id, product_id, notes }
// Adds one product to a doctor-chemist pair. Auto-creates the parent
// doctor-chemist relationship if it doesn't already exist.
router.post('/doctor-chemist-product', async (req, res) => {
  const { doctor_id, chemist_id, product_id, notes } = req.body;
  if (!doctor_id || !chemist_id || !product_id) {
    return res.status(400).json({ error: 'doctor_id, chemist_id, product_id required' });
  }
  try {
    await pool.query(
      `INSERT INTO doctor_chemist_links (doctor_id, chemist_id) VALUES ($1,$2)
       ON CONFLICT (doctor_id, chemist_id) DO NOTHING`,
      [doctor_id, chemist_id]
    );
    const { rows } = await pool.query(
      `INSERT INTO doctor_chemist_products (doctor_id, chemist_id, product_id, notes)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (doctor_id, chemist_id, product_id) DO UPDATE SET notes = COALESCE($4, doctor_chemist_products.notes)
       RETURNING *`,
      [doctor_id, chemist_id, product_id, notes || null]
    );
    res.status(201).json(rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Link failed' });
  }
});

// DELETE /api/links/doctor-chemist-product/:id
router.delete('/doctor-chemist-product/:id', async (req, res) => {
  try {
    await pool.query('DELETE FROM doctor_chemist_products WHERE id = $1', [req.params.id]);
    res.status(204).end();
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Unlink failed' });
  }
});

module.exports = router;
