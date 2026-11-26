const express = require('express');
const pool = require('../db/pool');
const { normalizeIndianMobile, requireIndianMobile } = require('../utils/phone');
const { chemistLabel, doctorOwner, chemistOwner } = require('../utils/labels');
const { readOwner, moveOpenReminders, changeOwnerHandler } = require('../utils/ownership');
const { checkLocality } = require('../utils/localities');
const { visitStatsSql } = require('../utils/visitStats');
const { lastCallSql } = require('../utils/lastCall');
const { callScope } = require('../utils/callScope');
const { nameKey, nameKeySql, lowerTrim } = require('../utils/dupes');

function prepareChemist(req, res, creating) {
  if (creating || req.body.mobile_number !== undefined) {
    const m = creating ? requireIndianMobile(req.body.mobile_number) : normalizeIndianMobile(req.body.mobile_number);
    if (m.error) { res.status(400).json({ error: m.error }); return false; }
    req.body.mobile_number = m.value;
  }
  return true;
}
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { deleteRecordCompletely } = require('../utils/records');

const { hasColumn } = require('../utils/schemaFlags');

const router = express.Router();
router.use(requireAuth);

const EDITABLE_FIELDS = [
  'chemist_name', 'store_name', 'address',
  'lat', 'lng', 'city', 'locality', 'mobile_number', 'rating', 'billing_category', 'return_requests',
  'scheme_commission_details', 'special_notes'
];

// GET /api/chemists?q=&city=&locality=&rating=&visited_today=&limit=&offset=
const CHEM_SORTS = {
  name_asc: 'c.store_name ASC', name_desc: 'c.store_name DESC', rating_desc: 'c.rating DESC NULLS LAST, c.store_name',
  last_call: 'last_call_at DESC NULLS LAST, c.store_name', rx_first: 'c.store_name',
  locality: 'c.locality ASC NULLS LAST, c.store_name', newest: 'c.id DESC'
};
router.get('/localities', async (req, res) => {
  try { const { rows } = await pool.query(`SELECT DISTINCT locality FROM chemists WHERE locality IS NOT NULL AND locality <> '' ORDER BY locality`); res.json(rows.map(r => r.locality)); }
  catch (err) { console.error(err); res.status(500).json({ error: 'Fetch failed' }); }
});
router.get('/', async (req, res) => {
  const { q, city, locality, rating, visited_today } = req.query;
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 500), offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
  const clauses = [];
  const params = [];

  if (q) {
    params.push(`%${q}%`);
    clauses.push(`(chemist_name ILIKE $${params.length} OR store_name ILIKE $${params.length})`);
  }
  if (city) { params.push(city); clauses.push(`city = $${params.length}`); }
  if (locality) { params.push(locality); clauses.push(`locality = $${params.length}`); }
  if (/^[1-5]$/.test(String(rating || ''))) { params.push(Number(rating)); clauses.push(`rating >= $${params.length}`); }
  let callExtra = '';
  if (visited_today === 'true') {   // the Home screen's "called" list: an MR's own calls today; staff may widen it (see utils/callScope.js)
    const scope = callScope(req, 'chemist', 'chemists', params);
    clauses.push(scope.clause.replace(/^chemists\.id/, 'id'));
    callExtra = scope.extra.replace(/chemists\.id/g, 'c.id');
  }

  // the 'Doctor Billing Chemist' placeholder is only offered when linking a chemist to a doctor (include_dummy=1)
  if (req.query.include_dummy !== '1' && await hasColumn('chemists', 'is_dummy')) clauses.push('c.is_dummy IS NOT TRUE');
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  params.push(limit, offset);

  try {
    const { rows } = await pool.query(
      `SELECT c.*, ${chemistLabel('c')} AS display_name, ${chemistOwner('c')} AS added_by_name, ${lastCallSql('chemist', 'c')}${callExtra} FROM chemists c ${where} ORDER BY ${CHEM_SORTS[req.query.sort] || CHEM_SORTS.name_asc}, c.id LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Search failed' });
  }
});

// GET /api/chemists/:id  (includes attached doctors with their specific products, plus stock summary)
// GET /api/chemists/similar?store_name=&locality=&mobile_number=  — is this chemist already in the list? (asked before a NEW chemist is saved)
// Flagged if the store name matches in the same (or a blank) locality, OR the mobile number is the same. Each result says why.
router.get('/similar', async (req, res) => {
  const key = nameKey(req.query.store_name);
  const nameOk = key.length >= 3;
  const mob = normalizeIndianMobile(req.query.mobile_number).value || null;
  if (!nameOk && !mob) return res.json([]);
  const loc = lowerTrim(req.query.locality);
  try {
    const { rows } = await pool.query(
      `SELECT * FROM (
         SELECT c.id, c.store_name, c.chemist_name, c.locality, ${chemistLabel('c')} AS display_name, ${chemistOwner('c')} AS added_by_name, c.created_at,
                ($4::boolean AND ${nameKeySql('c.store_name')} = $1
                  AND ( $2::text = '' OR COALESCE(btrim(c.locality), '') = '' OR lower(btrim(c.locality)) = $2::text )) AS name_match,
                ($3::text IS NOT NULL AND right(regexp_replace(COALESCE(c.mobile_number, ''), '[^0-9]', '', 'g'), 10) = $3::text) AS mobile_match
           FROM chemists c WHERE c.flagged_invalid IS NOT TRUE) x
        WHERE name_match OR mobile_match
        ORDER BY mobile_match DESC, created_at DESC LIMIT 5`,
      [key, loc, mob, nameOk]
    );
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Fetch failed' });
  }
});

router.get('/:id', async (req, res) => {
  try {
    // Four independent queries, previously run one-after-another (4 DB
    // round-trips). None of them depend on each other's results, so
    // running them in parallel cuts this endpoint's DB wait time to
    // roughly a quarter of what it was.
    const [chem, doctors, products, stock] = await Promise.all([
      pool.query(`SELECT c.*, ${chemistLabel('c')} AS display_name, ${chemistOwner('c')} AS added_by_name, ${visitStatsSql('chemist', 'c')} FROM chemists c WHERE c.id = $1`, [req.params.id]),
      pool.query(
        `SELECT d.id, d.name, d.hospital_name, d.speciality, d.rating, d.rx_status, ${doctorOwner('d')} AS added_by_name, l.notes AS link_notes
         FROM doctor_chemist_links l JOIN doctors d ON d.id = l.doctor_id
         WHERE l.chemist_id = $1 ORDER BY d.name`,
        [req.params.id]
      ),
      pool.query(
        `SELECT dcp.doctor_id, dcp.id AS link_id, p.id AS product_id, p.name AS product_name, p.range AS product_range
         FROM doctor_chemist_products dcp JOIN products p ON p.id = dcp.product_id
         WHERE dcp.chemist_id = $1`,
        [req.params.id]
      ),
      pool.query(
        `SELECT s.*, p.name AS product_name, p.range AS product_range, p.unit
         FROM chemist_stock s JOIN products p ON p.id = s.product_id
         WHERE s.chemist_id = $1 ORDER BY p.range, p.name`,
        [req.params.id]
      )
    ]);

    if (!chem.rows[0]) return res.status(404).json({ error: 'Not found' });

    const attached_doctors = doctors.rows.map(d => ({
      ...d,
      products: products.rows.filter(p => p.doctor_id === d.id).map(p => ({ link_id: p.link_id, product_id: p.product_id, name: p.product_name, range: p.product_range }))
    }));

    res.json({ ...chem.rows[0], attached_doctors, stock: stock.rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Fetch failed' });
  }
});

// POST /api/chemists
router.post('/', async (req, res) => {
  // store_name (the retail store, e.g. "Deshmukh Medical Store") is the
  // primary attribute now, not chemist_name (the individual pharmacist —
  // now optional). chemist_name stays NOT NULL in the database for
  // backward compatibility, so when it's left blank we fall back to
  // store_name rather than requiring a schema migration.
  if (!req.body.store_name) {
    return res.status(400).json({ error: 'store_name is required' });
  }
  if (!prepareChemist(req, res, true)) return;                      // a NEW chemist needs a valid mobile number
  const body = { ...req.body };
  if (!body.chemist_name) body.chemist_name = body.store_name;
  if (!(await checkLocality({ body }, res, null))) return;        // the locality must come from the list

  const owner = await readOwner(req, res, 'create');       // an Admin / Super User may give the new chemist to another team member
  if (owner.stop) return;
  const fields = EDITABLE_FIELDS.filter(f => body[f] !== undefined);
  const values = fields.map(f => body[f]);
  if (owner.value) { fields.push('owner_id'); values.push(owner.value); }
  const placeholders = fields.map((_, i) => `$${i + 1}`);

  // Saving twice must not create two chemists: the same person saving the same store / locality within 2 minutes gets the record
  // they already made. The lock makes two saves that arrive at the same moment take turns.
  const key = nameKey(body.store_name), loc = lowerTrim(body.locality);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`chemist:${req.user.id}:${key}`]);
    const recent = await client.query(
      `SELECT c.*, ${chemistLabel('c')} AS display_name FROM chemists c
        WHERE c.created_by = $1 AND c.created_at > now() - interval '120 seconds'
          AND ${nameKeySql('c.store_name')} = $2 AND COALESCE(lower(btrim(c.locality)), '') = $3
        ORDER BY c.id LIMIT 1`,
      [req.user.id, key, loc]
    );
    if (recent.rows[0]) {
      await client.query('COMMIT');
      return res.status(200).json({ ...recent.rows[0], already_saved: true });
    }
    const { rows } = await client.query(
      `INSERT INTO chemists (${fields.join(',')}, created_by)
       VALUES (${placeholders.join(',')}, $${fields.length + 1}) RETURNING *`,
      [...values, req.user.id]
    );
    await client.query('COMMIT');
    res.status(201).json(rows[0]);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error(err);
    res.status(500).json({ error: 'Create failed' });
  } finally {
    client.release();
  }
});

// PUT /api/chemists/:id
router.put('/:id', async (req, res) => {
  if (!prepareChemist(req, res)) return;
  if (req.body.locality !== undefined) {                      // changing it? it must come from the list (an unchanged old value is allowed)
    const cur = await pool.query('SELECT locality FROM chemists WHERE id = $1', [req.params.id]);
    if (!(await checkLocality(req, res, cur.rows[0] ? cur.rows[0].locality : null))) return;
  }
  const owner = await readOwner(req, res, 'edit');         // only the Admin can change the owner; it shows everywhere at once
  if (owner.stop) return;
  const fields = EDITABLE_FIELDS.filter(f => req.body[f] !== undefined);
  if (!fields.length && owner.value === undefined) return res.status(400).json({ error: 'No fields to update' });

  const cols = owner.value === undefined ? fields : [...fields, 'owner_id'];
  const setClause = cols.map((f, i) => `${f} = $${i + 1}`).join(', ');
  const values = [...fields.map(f => req.body[f]), ...(owner.value === undefined ? [] : [owner.value])];

  try {
    const { rows } = await pool.query(
      `UPDATE chemists SET ${setClause}, updated_at = now() WHERE id = $${cols.length + 1} RETURNING *`,
      [...values, req.params.id]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Not found' });
    if (owner.value !== undefined) await moveOpenReminders('chemist', req.params.id);   // a new owner gets the record's open reminders
    res.json(rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Update failed' });
  }
});

// DELETE /api/chemists/:id  (admin only — MRs can only flag, see below)
router.delete('/:id', requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid id' });
  try {
    const r = await deleteRecordCompletely('chemist', id);
    if (!r.found) return res.status(404).json({ error: 'Not found' });
    res.status(204).end();
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Delete failed' });
  }
});

// POST /api/chemists/:id/flag  { reason } — any MR can flag, cannot delete
router.post('/:id/flag', async (req, res) => {
  const { reason } = req.body;
  try {
    const { rows } = await pool.query(
      `UPDATE chemists SET flagged_invalid = TRUE, flag_reason = $2, flagged_by = $3, flagged_at = now()
       WHERE id = $1 RETURNING *`,
      [req.params.id, reason || null, req.user.id]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Not found' });
    res.json(rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Flag failed' });
  }
});

// POST /api/chemists/:id/unflag  (admin only)
router.post('/:id/unflag', requireAdmin, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `UPDATE chemists SET flagged_invalid = FALSE, flag_reason = NULL, flagged_by = NULL, flagged_at = NULL
       WHERE id = $1 RETURNING *`,
      [req.params.id]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Not found' });
    res.json(rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Unflag failed' });
  }
});

// POST /api/chemists/:id/owner  { owner_id } — any signed-in team member
router.post('/:id/owner', changeOwnerHandler('chemist'));

module.exports = router;
