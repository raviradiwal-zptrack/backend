const express = require('express');
const pool = require('../db/pool');
const { requireAuth, requireAdmin } = require('../middleware/auth');

const router = express.Router();
router.use(requireAuth);

const COLS = `id, name, range, sku_code, unit, pack_size, mrp::float AS mrp, description, active, sample_available, created_at`;

class BadInput extends Error {}

// Validates product fields. partial=true (edit) only checks what was sent.
function parseProduct(b, partial) {
  const out = {};
  const text = (key, max, required) => {
    if (b[key] === undefined) { if (required && !partial) throw new BadInput(`${key} is required`); return; }
    const v = b[key] === null ? '' : String(b[key]).trim();
    if (required && v.length < 2) throw new BadInput('Product name must be at least 2 characters');
    if (v.length > max) throw new BadInput(`${key} must be ${max} characters or fewer`);
    out[key] = v === '' ? null : v;
  };
  text('name', 150, true); text('range', 50); text('sku_code', 50); text('unit', 20); text('pack_size', 50); text('description', 1000);
  if (b.mrp !== undefined) {
    if (b.mrp === null || b.mrp === '') out.mrp = null;
    else {
      const n = Number(b.mrp);
      if (!Number.isFinite(n) || n < 0 || n > 10000000) throw new BadInput('MRP must be a number of 0 or more');
      out.mrp = n;
    }
  }
  for (const k of ['active', 'sample_available']) {
    if (b[k] !== undefined) { if (typeof b[k] !== 'boolean') throw new BadInput(`${k} must be true or false`); out[k] = b[k]; }
  }
  return out;
}

// GET /api/products?q=&range=&active=true   (the list the apps use)
router.get('/', async (req, res) => {
  const { q, range, active } = req.query;
  const clauses = [], params = [];
  if (q) { params.push(`%${q}%`); clauses.push(`name ILIKE $${params.length}`); }
  if (range) { params.push(range); clauses.push(`range = $${params.length}`); }
  if (active !== undefined) { params.push(active === 'true'); clauses.push(`active = $${params.length}`); }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  try {
    const { rows } = await pool.query(`SELECT ${COLS} FROM products ${where} ORDER BY range, name`, params);
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Fetch failed' });
  }
});

// GET /api/products/manage  (admin) — every product with how much it is used,
// so the admin can see what is safe to remove.
router.get('/manage', requireAdmin, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT p.id, p.name, p.range, p.sku_code, p.unit, p.pack_size, p.mrp::float AS mrp, p.description, p.active, p.sample_available, p.created_at,
         (SELECT COUNT(*) FROM chemist_stock s WHERE s.product_id = p.id)::int AS stock_rows,
         (SELECT COALESCE(SUM(vs.quantity), 0) FROM visit_samples vs WHERE vs.product_id = p.id)::int AS sample_units,
         (SELECT COUNT(*) FROM doctor_chemist_products dcp WHERE dcp.product_id = p.id)::int AS link_rows,
         (SELECT COUNT(*) FROM doctor_products dp WHERE dp.product_id = p.id)::int AS prescribed_rows
       FROM products p ORDER BY p.range NULLS LAST, p.name`
    );
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Fetch failed' });
  }
});

async function nameTaken(name, exceptId) {
  const { rows } = await pool.query('SELECT 1 FROM products WHERE lower(name) = lower($1) AND ($2::int IS NULL OR id <> $2) LIMIT 1', [name, exceptId || null]);
  return rows.length > 0;
}

// POST /api/products  { name, range?, sku_code?, unit?, pack_size?, mrp?, description?, active?, sample_available? }
router.post('/', requireAdmin, async (req, res) => {
  try {
    const d = parseProduct(req.body, false);
    if (await nameTaken(d.name)) return res.status(409).json({ error: 'A product with this name already exists.' });
    const { rows } = await pool.query(
      `INSERT INTO products (name, range, sku_code, unit, pack_size, mrp, description, active, sample_available)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING ${COLS}`,
      [d.name, d.range ?? null, d.sku_code ?? null, d.unit ?? 'strip', d.pack_size ?? null, d.mrp ?? null, d.description ?? null, d.active ?? true, d.sample_available ?? true]
    );
    res.status(201).json(rows[0]);
  } catch (err) {
    if (err instanceof BadInput) return res.status(400).json({ error: err.message });
    if (err.code === '23505') return res.status(409).json({ error: 'That SKU code is already used by another product.' });
    console.error(err);
    res.status(500).json({ error: 'Create failed' });
  }
});

// POST /api/products/bulk  { products: [ {name, range, sku_code, unit, pack_size, mrp, description}, ... ] }
// Adds many at once. Rows that already exist (same name or SKU) or are invalid
// are skipped and reported back; the rest are added.
router.post('/bulk', requireAdmin, async (req, res) => {
  const items = req.body.products;
  if (!Array.isArray(items) || !items.length) return res.status(400).json({ error: 'products must be a non-empty list' });
  if (items.length > 500) return res.status(400).json({ error: 'Add at most 500 products at a time' });
  const client = await pool.connect();
  try {
    const existing = await client.query('SELECT lower(name) AS n, lower(sku_code) AS s FROM products');
    const names = new Set(existing.rows.map(r => r.n)), skus = new Set(existing.rows.map(r => r.s).filter(Boolean));
    const toAdd = [], skipped = [];
    items.forEach((raw, i) => {
      try {
        const d = parseProduct(raw || {}, false);
        const nk = d.name.toLowerCase(), sk = d.sku_code ? d.sku_code.toLowerCase() : null;
        if (names.has(nk)) return skipped.push({ row: i + 1, name: d.name, reason: 'A product with this name already exists' });
        if (sk && skus.has(sk)) return skipped.push({ row: i + 1, name: d.name, reason: 'SKU code already used' });
        names.add(nk); if (sk) skus.add(sk);
        toAdd.push(d);
      } catch (e) {
        if (!(e instanceof BadInput)) throw e;
        skipped.push({ row: i + 1, name: raw && raw.name ? String(raw.name) : '', reason: e.message });
      }
    });
    await client.query('BEGIN');
    for (const d of toAdd) {
      await client.query(
        `INSERT INTO products (name, range, sku_code, unit, pack_size, mrp, description, active, sample_available)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [d.name, d.range ?? null, d.sku_code ?? null, d.unit ?? 'strip', d.pack_size ?? null, d.mrp ?? null, d.description ?? null, d.active ?? true, d.sample_available ?? true]
      );
    }
    await client.query('COMMIT');
    res.status(201).json({ created: toAdd.length, skipped });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error(err);
    res.status(500).json({ error: 'Bulk add failed' });
  } finally {
    client.release();
  }
});

// PUT /api/products/:id  (any of the fields above)
router.put('/:id', requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid id' });
  try {
    const d = parseProduct(req.body, true);
    const keys = Object.keys(d);
    if (!keys.length) return res.status(400).json({ error: 'No fields to update' });
    if (d.name && await nameTaken(d.name, id)) return res.status(409).json({ error: 'A product with this name already exists.' });
    const sets = keys.map((k, i) => `${k} = $${i + 1}`).join(', ');
    const { rows } = await pool.query(`UPDATE products SET ${sets} WHERE id = $${keys.length + 1} RETURNING ${COLS}`, [...keys.map(k => d[k]), id]);
    if (!rows[0]) return res.status(404).json({ error: 'Not found' });
    res.json(rows[0]);
  } catch (err) {
    if (err instanceof BadInput) return res.status(400).json({ error: err.message });
    if (err.code === '23505') return res.status(409).json({ error: 'That SKU code is already used by another product.' });
    console.error(err);
    res.status(500).json({ error: 'Update failed' });
  }
});

// DELETE /api/products/:id  (admin) — only a product nothing refers to can be
// removed. A product with stock, sample or link history must be deactivated
// instead (hidden from the apps, history kept).
router.delete('/:id', requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid id' });
  try {
    const u = await pool.query(
      `SELECT (SELECT COUNT(*) FROM products WHERE id = $1)::int AS exists_,
              (SELECT COUNT(*) FROM chemist_stock WHERE product_id = $1)::int AS stock_rows,
              (SELECT COUNT(*) FROM chemist_stock_log WHERE product_id = $1)::int AS stock_log_rows,
              (SELECT COUNT(*) FROM doctor_chemist_products WHERE product_id = $1)::int AS link_rows,
              (SELECT COUNT(*) FROM doctor_products WHERE product_id = $1)::int AS prescribed_rows,
              (SELECT COUNT(*) FROM visit_samples WHERE product_id = $1)::int AS sample_rows`, [id]);
    const x = u.rows[0];
    if (!x.exists_) return res.status(404).json({ error: 'Not found' });
    const used = [];
    if (x.stock_rows || x.stock_log_rows) used.push(`${x.stock_log_rows || x.stock_rows} stock record(s)`);
    if (x.sample_rows) used.push(`${x.sample_rows} sample entr${x.sample_rows === 1 ? 'y' : 'ies'}`);
    if (x.link_rows) used.push(`${x.link_rows} doctor-chemist link(s)`);
    if (x.prescribed_rows) used.push(`${x.prescribed_rows} doctor product list(s)`);
    if (used.length) {
      return res.status(409).json({ error: `This product is used in ${used.join(', ')}, so it cannot be removed. Deactivate it instead — it disappears from the apps but the history stays.`, usage: x });
    }
    await pool.query('DELETE FROM products WHERE id = $1', [id]);
    res.status(204).end();
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Delete failed' });
  }
});

module.exports = router;
