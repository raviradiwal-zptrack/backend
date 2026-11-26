const express = require('express');
const pool = require('../db/pool');
const { normalizeIndianMobile, requireIndianMobile } = require('../utils/phone');
const { normalizeDoctorName } = require('../utils/names');
const { doctorLabel, chemistLabel, doctorOwner } = require('../utils/labels');
const { readOwner, moveOpenReminders, changeOwnerHandler, bulkOwnerHandler } = require('../utils/ownership');
const { checkLocality } = require('../utils/localities');
const { visitStatsSql } = require('../utils/visitStats');
const { lastCallSql } = require('../utils/lastCall');
const { callScope } = require('../utils/callScope');
const { nameKey, nameKeySql, lowerTrim } = require('../utils/dupes');

// name: one "Dr." only (and "Dr." is added for a new doctor); mobile: required for a NEW doctor (a valid Indian number); an old record without one can still be edited
const { isRxStatus, RX_ERROR } = require('../utils/rx');
const COMMISSION_TYPES = ['ADVANCE_BILL', 'ADVANCE_LUMPSUM', 'MONTHLY', 'NONE'];
function prepareDoctor(req, res, creating) {
  const b = req.body;
  if (b.name !== undefined) {
    b.name = normalizeDoctorName(b.name, { addPrefix: creating });
    if (!b.name) { res.status(400).json({ error: "Enter the doctor's name." }); return false; }
  }
  // qualification and speciality are chosen from lists (or typed under "Other") — required for a NEW doctor
  const tidy = (v) => (v === undefined || v === null ? '' : String(v).replace(/\s+/g, ' ').trim().slice(0, 150));
  if (b.qualification !== undefined) b.qualification = tidy(b.qualification) || null;
  if (b.speciality !== undefined) b.speciality = tidy(b.speciality) || null;
  if (creating && !b.qualification) { res.status(400).json({ error: "Select the doctor's qualification." }); return false; }
  if (creating && !b.speciality) { res.status(400).json({ error: "Select the doctor's speciality." }); return false; }
  if (b.rx_status !== undefined) {                       // RX | NON_RX | POTENTIAL (blank = leave it to the default / unchanged)
    if (b.rx_status === null || b.rx_status === '') delete b.rx_status;
    else if (!isRxStatus(b.rx_status)) { res.status(400).json({ error: RX_ERROR }); return false; }
  }
  if (b.commission_type !== undefined) {                 // ADVANCE_BILL | ADVANCE_LUMPSUM | MONTHLY | NONE (blank = not set)
    if (b.commission_type === '' || b.commission_type === null) b.commission_type = null;
    else if (!COMMISSION_TYPES.includes(b.commission_type)) { res.status(400).json({ error: 'commission_type must be ADVANCE_BILL, ADVANCE_LUMPSUM, MONTHLY or NONE' }); return false; }
  }
  if (creating || b.mobile_number !== undefined) {
    const m = creating ? requireIndianMobile(b.mobile_number) : normalizeIndianMobile(b.mobile_number);
    if (m.error) { res.status(400).json({ error: m.error }); return false; }
    b.mobile_number = m.value;
  }
  return true;
}
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { deleteRecordCompletely } = require('../utils/records');
const { destroyByUrls } = require('../utils/cloudinary');

const router = express.Router();
router.use(requireAuth);

const EDITABLE_FIELDS = [
  'name', 'qualification', 'speciality', 'hospital_name',
  'address', 'lat', 'lng', 'city', 'locality', 'mobile_number',
  'rx_status', 'core_status', 'anniversary_date', 'birthday_date',
  'gifting_details', 'prescription_details',
  'monthly_sales_generation', 'doctor_commission_details', 'commission_type', 'special_notes',
  'rating', 'mr_days'
];

// ===== MR Day: which weekdays (Mon-Sat) a doctor takes MR calls, and when =====
// null means the default: all six days, any time. Otherwise an object keyed
// mon..sat, each { available, from, to } (from/to "HH:MM", or both empty for
// any time). Anything missing is filled in as "available, any time".
const MR_DAY_KEYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
function normalizeMrDays(value) {
  if (value === null) return { value: null };
  if (typeof value !== 'object' || Array.isArray(value)) return { error: 'mr_days must be an object keyed mon to sat, or null.' };
  for (const k of Object.keys(value)) {
    if (!MR_DAY_KEYS.includes(k)) return { error: `Unknown day "${k}". Use mon, tue, wed, thu, fri, sat.` };
  }
  const out = {};
  for (const k of MR_DAY_KEYS) {
    const day = value[k] === undefined ? { available: true } : value[k];
    if (!day || typeof day !== 'object' || typeof day.available !== 'boolean') return { error: `${k}: "available" must be true or false.` };
    if (!day.available) { out[k] = { available: false, from: null, to: null }; continue; }
    const from = day.from || null, to = day.to || null;
    if ((from && !to) || (!from && to)) return { error: `${k}: give both a start and an end time, or leave both empty for any time.` };
    if (from && (!TIME_RE.test(from) || !TIME_RE.test(to))) return { error: `${k}: times must look like 09:30.` };
    if (from && from >= to) return { error: `${k}: the start time must be before the end time.` };
    out[k] = { available: true, from, to };
  }
  return { value: out };
}
function checkMrDays(req, res) {
  if (req.body.mr_days === undefined) return true;
  const r = normalizeMrDays(req.body.mr_days);
  if (r.error) { res.status(400).json({ error: r.error }); return false; }
  req.body.mr_days = r.value === null ? null : JSON.stringify(r.value);
  return true;
}

// Products a doctor prescribes (any MR can add; only an admin edits/removes)
const PRESCRIBED_SELECT = `SELECT dp.id, dp.product_id, p.name, p."range" AS range, p.active, dp.quantity, dp.notes, dp.added_at, u.full_name AS added_by_name
  FROM doctor_products dp JOIN products p ON p.id = dp.product_id LEFT JOIN users u ON u.id = dp.added_by`;

// GET /api/doctors?q=&city=&locality=&rx_status=&core_status=&rating=&visited_today=&limit=&offset=
// visited_today=true scopes to doctors THIS MR has logged a visit for
// today — this is what powers the home page's default (uncovered-by-
// search) view, so it's intentionally per-MR, not team-wide.
// The Home list is sorted by the DATABASE over everything that matches the filters, then cut into pages (so page 2 continues page 1).
const DOC_SORTS = {
  name_asc: 'd.name ASC', name_desc: 'd.name DESC', rating_desc: 'd.rating DESC NULLS LAST, d.name',
  last_call: 'last_call_at DESC NULLS LAST, d.name', rx_first: "(CASE d.rx_status WHEN 'RX' THEN 0 WHEN 'POTENTIAL' THEN 1 ELSE 2 END), d.name",
  locality: 'd.locality ASC NULLS LAST, d.name', newest: 'd.id DESC'
};
// GET /api/doctors/localities — every locality in use (for the locality box, so it never depends on which page was loaded)
router.get('/localities', async (req, res) => {
  try { const { rows } = await pool.query(`SELECT DISTINCT locality FROM doctors WHERE locality IS NOT NULL AND locality <> '' ORDER BY locality`); res.json(rows.map(r => r.locality)); }
  catch (err) { console.error(err); res.status(500).json({ error: 'Fetch failed' }); }
});
router.get('/', async (req, res) => {
  const { q, city, locality, rx_status, core_status, rating, visited_today } = req.query;
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 500), offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
  const clauses = [];
  const params = [];

  if (q) {
    params.push(`%${q}%`);
    clauses.push(`(name ILIKE $${params.length} OR hospital_name ILIKE $${params.length} OR speciality ILIKE $${params.length})`);
  }
  if (city) { params.push(city); clauses.push(`city = $${params.length}`); }
  if (locality) { params.push(locality); clauses.push(`locality = $${params.length}`); }
  if (rx_status) {
    if (!isRxStatus(rx_status)) return res.status(400).json({ error: RX_ERROR });
    params.push(rx_status); clauses.push(`rx_status = $${params.length}`);
  }
  if (core_status) { params.push(core_status); clauses.push(`core_status = $${params.length}`); }
  // rating chips in the app: "4" means 4 stars or more
  if (/^[1-5]$/.test(String(rating || ''))) { params.push(Number(rating)); clauses.push(`rating >= $${params.length}`); }
  let callExtra = '';
  if (visited_today === 'true') {   // the Home screen's "called" list: an MR's own calls today; staff may widen it (see utils/callScope.js)
    const scope = callScope(req, 'doctor', 'doctors', params);
    clauses.push(scope.clause.replace(/^doctors\.id/, 'id'));
    callExtra = scope.extra.replace(/doctors\.id/g, 'd.id');
  }

  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  params.push(limit, offset);

  try {
    const { rows } = await pool.query(
      `SELECT d.*, ${doctorOwner('d')} AS added_by_name, ${lastCallSql('doctor', 'd')}${callExtra} FROM doctors d ${where} ORDER BY ${DOC_SORTS[req.query.sort] || DOC_SORTS.name_asc}, d.id LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Search failed' });
  }
});

// GET /api/doctors/:id  (includes attached chemists, each with the specific products linked through them)
// GET /api/doctors/similar?name=&hospital_name=&locality=&mobile_number=  — is this doctor already in the list? (asked before a NEW doctor is saved)
// A doctor is flagged if EITHER the name matches (capitals, spaces and dots ignored) AND the locality or clinic is the same (or a locality is blank on either side),
// OR the mobile number is the same. Each result says why: name_match / mobile_match.
router.get('/similar', async (req, res) => {
  const key = nameKey(req.query.name);
  const nameOk = key.replace(/^dr/, '').length >= 3;                       // too little typed to compare names
  const mob = normalizeIndianMobile(req.query.mobile_number).value || null; // a half-typed number is ignored
  if (!nameOk && !mob) return res.json([]);
  const loc = lowerTrim(req.query.locality), hosp = lowerTrim(req.query.hospital_name);
  try {
    const { rows } = await pool.query(
      `SELECT * FROM (
         SELECT d.id, d.name, d.hospital_name, d.speciality, d.locality, ${doctorOwner('d')} AS added_by_name, d.created_at,
                ($5::boolean AND ${nameKeySql('d.name')} = $1
                  AND ( $2::text = '' OR COALESCE(btrim(d.locality), '') = '' OR lower(btrim(d.locality)) = $2::text
                        OR ($3::text <> '' AND lower(btrim(d.hospital_name)) = $3::text) )) AS name_match,
                ($4::text IS NOT NULL AND right(regexp_replace(COALESCE(d.mobile_number, ''), '[^0-9]', '', 'g'), 10) = $4::text) AS mobile_match
           FROM doctors d WHERE d.flagged_invalid IS NOT TRUE) x
        WHERE name_match OR mobile_match
        ORDER BY mobile_match DESC, created_at DESC LIMIT 5`,
      [key, loc, hosp, mob, nameOk]
    );
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Fetch failed' });
  }
});

router.get('/:id', async (req, res) => {
  try {
    // These three queries don't depend on each other's results — running
    // them in parallel instead of one-after-another cuts this endpoint's
    // database round-trip time to roughly a third of what it was.
    const [doc, chemists, products, prescribed] = await Promise.all([
      pool.query(`SELECT d.*, ${doctorOwner('d')} AS added_by_name, ${visitStatsSql('doctor', 'd')} FROM doctors d WHERE d.id = $1`, [req.params.id]),
      pool.query(
        `SELECT c.id, c.chemist_name, c.store_name, ${chemistLabel('c')} AS display_name, l.notes AS link_notes
         FROM doctor_chemist_links l JOIN chemists c ON c.id = l.chemist_id
         WHERE l.doctor_id = $1 ORDER BY c.store_name`,
        [req.params.id]
      ),
      pool.query(
        `SELECT dcp.chemist_id, dcp.id AS link_id, p.id AS product_id, p.name AS product_name, p.range AS product_range
         FROM doctor_chemist_products dcp JOIN products p ON p.id = dcp.product_id
         WHERE dcp.doctor_id = $1`,
        [req.params.id]
      ),
      pool.query(`${PRESCRIBED_SELECT} WHERE dp.doctor_id = $1 ORDER BY p."range" NULLS LAST, p.name`, [req.params.id])
    ]);

    if (!doc.rows[0]) return res.status(404).json({ error: 'Not found' });

    const attached_chemists = chemists.rows.map(c => ({
      ...c,
      products: products.rows.filter(p => p.chemist_id === c.id).map(p => ({ link_id: p.link_id, product_id: p.product_id, name: p.product_name, range: p.product_range }))
    }));

    res.json({ ...doc.rows[0], attached_chemists, prescribed_products: prescribed.rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Fetch failed' });
  }
});

// POST /api/doctors
router.post('/', async (req, res) => {
  if (!checkMrDays(req, res)) return;
  if (!prepareDoctor(req, res, true)) return;
  if (!(await checkLocality(req, res, null))) return;        // the locality must come from the list
  const owner = await readOwner(req, res, 'create');       // an Admin / Super User may give the new doctor to another team member
  if (owner.stop) return;
  const fields = EDITABLE_FIELDS.filter(f => req.body[f] !== undefined);
  const values = fields.map(f => req.body[f]);
  if (owner.value) { fields.push('owner_id'); values.push(owner.value); }
  const placeholders = fields.map((_, i) => `$${i + 1}`);

  // Saving twice must not create two doctors (a second tap on a slow connection, or a retry after a lost reply):
  // the same person saving the same name / clinic / locality within 2 minutes gets the record they already made.
  // The lock makes two saves that arrive at the same moment take turns.
  const key = nameKey(req.body.name), loc = lowerTrim(req.body.locality), hosp = lowerTrim(req.body.hospital_name);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`doctor:${req.user.id}:${key}`]);
    const recent = await client.query(
      `SELECT d.*, ${doctorOwner('d')} AS added_by_name FROM doctors d
        WHERE d.created_by = $1 AND d.created_at > now() - interval '120 seconds'
          AND ${nameKeySql('d.name')} = $2 AND COALESCE(lower(btrim(d.locality)), '') = $3 AND COALESCE(lower(btrim(d.hospital_name)), '') = $4
        ORDER BY d.id LIMIT 1`,
      [req.user.id, key, loc, hosp]
    );
    if (recent.rows[0]) {
      await client.query('COMMIT');
      return res.status(200).json({ ...recent.rows[0], already_saved: true });
    }
    const { rows } = await client.query(
      `INSERT INTO doctors (${fields.join(',')}, created_by)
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

// PUT /api/doctors/:id
router.put('/:id', async (req, res) => {
  if (!checkMrDays(req, res)) return;
  if (!prepareDoctor(req, res, false)) return;
  if (req.body.locality !== undefined) {                      // changing it? it must come from the list (an unchanged old value is allowed)
    const cur = await pool.query('SELECT locality FROM doctors WHERE id = $1', [req.params.id]);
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
    let before = null;
    if (fields.includes('rx_status')) { try { before = (await pool.query('SELECT rx_status FROM doctors WHERE id = $1', [req.params.id])).rows[0] || null; } catch (e) { /* the save still goes ahead */ } }
    const { rows } = await pool.query(
      `UPDATE doctors SET ${setClause}, updated_at = now() WHERE id = $${cols.length + 1} RETURNING *`,
      [...values, req.params.id]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Not found' });
    // a doctor whose status CHANGES to RX is a conversion; it is credited to the doctor's owner at that moment (the MR's "new doctor conversion" target)
    if (before && rows[0].rx_status === 'RX' && before.rx_status !== 'RX') {
      try { await pool.query('INSERT INTO doctor_conversions (doctor_id, user_id, changed_by, from_status) VALUES ($1, $2, $3, $4)', [rows[0].id, rows[0].owner_id || rows[0].created_by || null, req.user.id, before.rx_status || null]); }
      catch (e) { console.error('conversion log failed:', e.message); }
    }
    if (owner.value !== undefined) await moveOpenReminders('doctor', req.params.id);   // a new owner gets the record's open reminders
    res.json(rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Update failed' });
  }
});

// ----- Products this doctor prescribes -----
// quantity = how many a month the doctor prescribes (optional, a whole number).
const cleanQty = (v) => (v === undefined || v === null || v === '' ? { value: null } : (/^\d+$/.test(String(v)) && Number(v) > 0 && Number(v) <= 1000000 ? { value: Number(v) } : { error: 'Quantity must be a whole number above 0.' }));
const cleanNote = (v) => (v === undefined || v === null || String(v).trim() === '' ? null : String(v).trim().slice(0, 500));

// POST /api/doctors/:id/products  { product_id, quantity?, notes? }                    (any MR)
//                          or     { items: [{ product_id, quantity?, notes? }, ...] }   (several at once — tick and enter quantities)
router.post('/:id/products', async (req, res) => {
  const batch = Array.isArray(req.body.items);
  const items = batch ? req.body.items : [{ product_id: req.body.product_id, quantity: req.body.quantity, notes: req.body.notes }];
  if (!items.length) return res.status(400).json({ error: 'Choose at least one product.' });
  if (items.length > 60) return res.status(400).json({ error: 'Too many products at once.' });
  const clean = [];
  for (const it of items) {
    const product_id = Number(it.product_id);
    if (!Number.isInteger(product_id)) return res.status(400).json({ error: 'Choose a product.' });
    const q = cleanQty(it.quantity);
    if (q.error) return res.status(400).json({ error: q.error });
    clean.push({ product_id, quantity: q.value, notes: cleanNote(it.notes) });
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const ok = await client.query('SELECT id FROM products WHERE id = ANY($1::int[]) AND active = TRUE', [clean.map(c => c.product_id)]);
    const valid = new Set(ok.rows.map(r => r.id));
    const added = [], skipped = [];
    for (const it of clean) {
      if (!valid.has(it.product_id)) { skipped.push({ product_id: it.product_id, reason: 'That product is not available.' }); continue; }
      const ins = await client.query(
        `INSERT INTO doctor_products (doctor_id, product_id, quantity, notes, added_by) VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (doctor_id, product_id) DO NOTHING RETURNING id`,
        [req.params.id, it.product_id, it.quantity, it.notes, req.user.id]
      );
      if (ins.rows[0]) added.push(ins.rows[0].id); else skipped.push({ product_id: it.product_id, reason: 'This product is already in the list.' });
    }
    const rows = added.length ? (await client.query(`${PRESCRIBED_SELECT} WHERE dp.id = ANY($1::int[]) ORDER BY p."range" NULLS LAST, p.name`, [added])).rows : [];
    await client.query('COMMIT');
    if (!batch) {
      if (rows[0]) return res.status(201).json(rows[0]);
      const why = skipped[0] && skipped[0].reason;
      return res.status(why === 'That product is not available.' ? 404 : 409).json({ error: why });
    }
    res.status(201).json({ added: rows, skipped });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (err.code === '23503') return res.status(404).json({ error: 'That doctor no longer exists.' });
    console.error(err);
    res.status(500).json({ error: 'Could not add the product' });
  } finally {
    client.release();
  }
});

// PUT /api/doctors/:id/products/:linkId  { notes?, quantity? }   (admin only)
router.put('/:id/products/:linkId', requireAdmin, async (req, res) => {
  const sets = [], vals = [];
  if (req.body.notes !== undefined) { sets.push(`notes = $${vals.length + 1}`); vals.push(cleanNote(req.body.notes)); }
  if (req.body.quantity !== undefined) {
    const q = cleanQty(req.body.quantity);
    if (q.error) return res.status(400).json({ error: q.error });
    sets.push(`quantity = $${vals.length + 1}`); vals.push(q.value);
  }
  if (!sets.length) return res.status(400).json({ error: 'Nothing to update' });
  try {
    const { rows } = await pool.query(`UPDATE doctor_products SET ${sets.join(', ')} WHERE id = $${vals.length + 1} AND doctor_id = $${vals.length + 2} RETURNING id`, [...vals, req.params.linkId, req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: 'Not found' });
    const full = await pool.query(`${PRESCRIBED_SELECT} WHERE dp.id = $1`, [rows[0].id]);
    res.json(full.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Update failed' });
  }
});

// DELETE /api/doctors/:id/products/:linkId   (admin only)
router.delete('/:id/products/:linkId', requireAdmin, async (req, res) => {
  try {
    const { rows } = await pool.query('DELETE FROM doctor_products WHERE id = $1 AND doctor_id = $2 RETURNING id', [req.params.linkId, req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: 'Not found' });
    res.status(204).end();
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Remove failed' });
  }
});

// DELETE /api/doctors/:id  (admin only — MRs can only flag, see below)
router.delete('/:id', requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid id' });
  try {
    const r = await deleteRecordCompletely('doctor', id);
    if (!r.found) return res.status(404).json({ error: 'Not found' });
    res.status(204).end();
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Delete failed' });
  }
});

// POST /api/doctors/:id/flag  { reason }
// Any MR can flag a doctor record as wrong/invalid — they cannot delete
// it themselves. An admin reviews flagged records in the ZMC
// and decides whether to delete (DELETE above) or clear the flag.
router.post('/:id/flag', async (req, res) => {
  const { reason } = req.body;
  try {
    const { rows } = await pool.query(
      `UPDATE doctors SET flagged_invalid = TRUE, flag_reason = $2, flagged_by = $3, flagged_at = now()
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

// POST /api/doctors/:id/unflag  (admin only) — clears a flag without deleting, for false positives
router.post('/:id/unflag', requireAdmin, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `UPDATE doctors SET flagged_invalid = FALSE, flag_reason = NULL, flagged_by = NULL, flagged_at = NULL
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

// POST /api/doctors/:id/owner  { owner_id } — any signed-in team member (see utils/ownership.js)
router.post('/:id/owner', changeOwnerHandler('doctor'));
router.post('/bulk-owner', bulkOwnerHandler);       // many doctors / chemists to one MR (the map's Assign bar)

// ===== Commission payments (the same implementation as /api/commission: utils/commissionStore.js) =====
const commissionStore = require('../utils/commissionStore');
const sendC = (res, r) => (r.status === 204 ? res.status(204).end() : res.status(r.status).json(r.body));

// GET /api/doctors/:id/commission-payments — every signed-in user can VIEW (read-only); every signed-in user can add one (with a screenshot); edit / delete only your own (Admin: any)
router.get('/:id/commission-payments', async (req, res) => {
  try { sendC(res, await commissionStore.listForDoctor(req.params.id)); } catch (err) { console.error(err); res.status(500).json({ error: 'Fetch failed' }); }
});
// POST /api/doctors/:id/commission-payments  { amount, payment_date, evidence_url?, evidence_type?, notes? }
router.post('/:id/commission-payments', async (req, res) => {
  try { sendC(res, await commissionStore.createPayment(req.params.id, req.body, req.user.id)); } catch (err) { console.error(err); res.status(500).json({ error: 'Create failed' }); }
});
// PUT /api/doctors/:id/commission-payments/:paymentId  (Admin only)
router.put('/:id/commission-payments/:paymentId', async (req, res) => {
  try { const no = await commissionStore.mayChange(req.params.paymentId, req.user); if (no) return sendC(res, no); sendC(res, await commissionStore.updatePayment(req.params.paymentId, req.body, req.params.id)); } catch (err) { console.error(err); res.status(500).json({ error: 'Update failed' }); }
});
// DELETE /api/doctors/:id/commission-payments/:paymentId  (Admin only — a financial record shouldn't be MR-deletable)
router.delete('/:id/commission-payments/:paymentId', async (req, res) => {
  try { const no = await commissionStore.mayChange(req.params.paymentId, req.user); if (no) return sendC(res, no); sendC(res, await commissionStore.deletePayment(req.params.paymentId, req.params.id)); } catch (err) { console.error(err); res.status(500).json({ error: 'Delete failed' }); }
});

module.exports = router;
