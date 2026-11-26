const express = require('express');
const pool = require('../db/pool');
const { requireAuth } = require('../middleware/auth');

const router = express.Router();
router.use(requireAuth);

// GET /api/chemists/:id/stock  — current stock snapshot for every product at this chemist
router.get('/:id/stock', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT s.*, p.name AS product_name, p.range AS product_range, p.unit
       FROM chemist_stock s JOIN products p ON p.id = s.product_id
       WHERE s.chemist_id = $1
       ORDER BY p.range, p.name`,
      [req.params.id]
    );
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Fetch failed' });
  }
});

// GET /api/chemists/:id/stock/log?product_id=  — history for one product (or all if omitted)
router.get('/:id/stock/log', async (req, res) => {
  const { product_id } = req.query;
  const params = [req.params.id];
  let productClause = '';
  if (product_id) { params.push(product_id); productClause = `AND l.product_id = $${params.length}`; }

  try {
    const { rows } = await pool.query(
      `SELECT l.*, p.name AS product_name, u.full_name AS logged_by
       FROM chemist_stock_log l
       JOIN products p ON p.id = l.product_id
       LEFT JOIN users u ON u.id = l.user_id
       WHERE l.chemist_id = $1 ${productClause}
       ORDER BY l.logged_at DESC
       LIMIT 100`,
      params
    );
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Fetch failed' });
  }
});

// ===== Stock rules =====
//  - An MR can only record "Counted on shelf" (entry_type 'check'): it sets what is on the shelf.
//  - Newly delivered stock ('supply') is for the ADMIN only (recorded from the admin portal).
//  - "Sold since last visit" ('sold') has been removed: it is refused for everyone. Old entries stay in the history.
//  - Every count / delivery is ONE event (who, when, which products, optional note and optional photo or selfie as evidence)
//    that appears in the Stock tab AND in the Comments history of the chemist.
const ALLOWED = ['check', 'supply'];

// Records one product line inside an open transaction. event_id ties it to its event.
async function logStockEntry(client, chemist_id, e, userId, eventId) {
  const { product_id, entry_type, quantity, notes } = e;
  const availableUpdateExpr = entry_type === 'supply'
    ? 'chemist_stock.quantity_available + EXCLUDED.quantity_available'
    : 'EXCLUDED.quantity_available'; // 'check' sets it exactly

  await client.query(
    `INSERT INTO chemist_stock (chemist_id, product_id, quantity_available, quantity_supplied_total, last_checked_at, last_supplied_at)
     VALUES ($1,$2,$3,$4, ${entry_type === 'check' ? 'now()' : 'NULL'}, ${entry_type === 'supply' ? 'now()' : 'NULL'})
     ON CONFLICT (chemist_id, product_id) DO UPDATE SET
       quantity_available = ${availableUpdateExpr},
       quantity_supplied_total = ${entry_type === 'supply'
         ? 'chemist_stock.quantity_supplied_total + EXCLUDED.quantity_available'
         : 'chemist_stock.quantity_supplied_total'},
       last_checked_at = ${entry_type === 'check' ? 'now()' : 'chemist_stock.last_checked_at'},
       last_supplied_at = ${entry_type === 'supply' ? 'now()' : 'chemist_stock.last_supplied_at'},
       updated_at = now()`,
    [chemist_id, product_id, quantity, entry_type === 'supply' ? quantity : 0]
  );
  const logResult = await client.query(
    `INSERT INTO chemist_stock_log (chemist_id, product_id, entry_type, quantity, notes, user_id, event_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
    [chemist_id, product_id, entry_type, quantity, notes || null, userId, eventId || null]
  );
  return logResult.rows[0];
}

// The optional evidence photo (a selfie or any photo). Returns { url, type, source } or { error }.
function readEvidence(b) {
  if (b.evidence_url === undefined || b.evidence_url === null || b.evidence_url === '') return { url: null, type: null, source: null };
  const url = String(b.evidence_url).trim();
  if (!/^https:\/\//i.test(url) || url.length > 500) return { error: 'That photo link is not valid.' };
  const src = b.photo_source === 'gallery' ? 'gallery' : 'camera';
  return { url, type: 'image', source: src };
}

// Checks the entry type against who is asking. Returns an error message + status, or null.
function entryTypeProblem(entry_type, user) {
  if (entry_type === 'sold') return { status: 400, error: 'The "sold" option has been removed. Count the stock on the shelf instead.' };
  if (!ALLOWED.includes(entry_type)) return { status: 400, error: "Choose 'check' (counted on shelf)." };
  if (entry_type === 'supply' && !(user && user.role === 'admin')) return { status: 403, error: 'Only the admin can record newly delivered stock.' };
  return null;
}

// Saves one event with its product lines, all or nothing. Returns { event, entries }.
async function saveEvent(chemist_id, user, entry_type, items, notes, ev) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const evRow = await client.query(
      `INSERT INTO chemist_stock_events (chemist_id, kind, user_id, notes, evidence_url, evidence_type, photo_source)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [chemist_id, entry_type === 'supply' ? 'delivery' : 'count', user.id, notes || null, ev.url, ev.type, ev.source]
    );
    const event = evRow.rows[0], entries = [];
    for (const it of items) entries.push(await logStockEntry(client, chemist_id, { ...it, entry_type, notes }, user.id, event.id));
    await client.query('COMMIT');
    return { event, entries };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// POST /api/chemists/:id/stock  { product_id, entry_type, quantity, notes?, evidence_url? }   (one product)
router.post('/:id/stock', async (req, res) => {
  const { product_id, entry_type, quantity } = req.body;
  if (!product_id || !entry_type || quantity === undefined) return res.status(400).json({ error: 'product_id, entry_type, quantity required' });
  const bad = entryTypeProblem(entry_type, req.user);
  if (bad) return res.status(bad.status).json({ error: bad.error });
  const q = Number(quantity);
  if (!Number.isInteger(q) || q < 0 || q > 1000000) return res.status(400).json({ error: 'Enter a quantity (a whole number).' });
  const ev = readEvidence(req.body);
  if (ev.error) return res.status(400).json({ error: ev.error });
  try {
    const { event, entries } = await saveEvent(req.params.id, req.user, entry_type, [{ product_id: Number(product_id), quantity: q }], req.body.notes, ev);
    res.status(201).json({ ...entries[0], event });
  } catch (err) {
    if (err.code === '23503') return res.status(404).json({ error: 'That chemist or product no longer exists.' });
    console.error(err);
    res.status(500).json({ error: 'Stock update failed' });
  }
});

// POST /api/chemists/:id/stock/batch  { entry_type, items: [{ product_id, quantity }, ...], notes?, evidence_url?, photo_source? }
// Tick several products, a quantity each, save once. All or nothing. An MR can only send 'check'.
router.post('/:id/stock/batch', async (req, res) => {
  const { entry_type, items, notes } = req.body;
  const bad = entryTypeProblem(entry_type, req.user);
  if (bad) return res.status(bad.status).json({ error: bad.error });
  if (!Array.isArray(items) || !items.length) return res.status(400).json({ error: 'Choose at least one product.' });
  if (items.length > 60) return res.status(400).json({ error: 'Too many products at once.' });
  const clean = [];
  for (const it of items) {
    const product_id = Number(it.product_id), quantity = Number(it.quantity);
    if (!Number.isInteger(product_id)) return res.status(400).json({ error: 'Choose a product.' });
    if (it.quantity === '' || it.quantity === null || it.quantity === undefined || !Number.isInteger(quantity) || quantity < 0 || quantity > 1000000) return res.status(400).json({ error: 'Enter a quantity (a whole number) for every ticked product.' });
    clean.push({ product_id, quantity });
  }
  if (notes && String(notes).length > 500) return res.status(400).json({ error: 'The note is too long (500 characters).' });
  const ev = readEvidence(req.body);
  if (ev.error) return res.status(400).json({ error: ev.error });
  try {
    const { event, entries } = await saveEvent(req.params.id, req.user, entry_type, clean, notes && String(notes).trim(), ev);
    res.status(201).json({ logged: entries.length, entries, event });
  } catch (err) {
    if (err.code === '23503') return res.status(404).json({ error: 'That chemist or product no longer exists.' });
    console.error(err);
    res.status(500).json({ error: 'Stock update failed' });
  }
});

// GET /api/chemists/:id/stock/events  — every count and delivery, newest first, with its products, note and evidence
router.get('/:id/stock/events', async (req, res) => {
  if (!/^\d+$/.test(String(req.params.id))) return res.status(400).json({ error: 'Invalid id' });
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 500);
  try {
    const { rows } = await pool.query(
      `SELECT e.id, e.chemist_id, e.kind, e.notes, e.evidence_url, e.evidence_type, e.photo_source, e.created_at, e.user_id, u.full_name AS author_name,
         (SELECT COALESCE(json_agg(json_build_object('product_id', l.product_id, 'product_name', p.name, 'quantity', l.quantity) ORDER BY p.name), '[]'::json)
            FROM chemist_stock_log l JOIN products p ON p.id = l.product_id WHERE l.event_id = e.id) AS items
       FROM chemist_stock_events e LEFT JOIN users u ON u.id = e.user_id
       WHERE e.chemist_id = $1 ORDER BY e.created_at DESC, e.id DESC LIMIT ${limit}`,
      [req.params.id]
    );
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Fetch failed' });
  }
});

module.exports = router;
