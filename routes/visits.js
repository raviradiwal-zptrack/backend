const express = require('express');
const pool = require('../db/pool');
const { requireAuth } = require('../middleware/auth');
const { distanceMetres, hasCoords } = require('../utils/geo');
const { getSettings } = require('../utils/settings');
const { destroyByUrls } = require('../utils/cloudinary');

const { callGate } = require('../utils/callGate');
const { hasColumn } = require('../utils/schemaFlags');

const router = express.Router();
router.use(requireAuth);

// GET /api/visits?entity_type=doctor&entity_id=12
router.get('/', async (req, res) => {
  const { entity_type, entity_id } = req.query;
  if (!entity_type || !entity_id) {
    return res.status(400).json({ error: 'entity_type and entity_id required' });
  }
  try {
    const mgr = await hasColumn('visits', 'is_manager_call');     // switches on after the v2.23 database script
    const { rows } = await pool.query(
      `SELECT v.*, u.full_name AS author_name, u.username AS author_username,${mgr ? ' (SELECT m.full_name FROM users m WHERE m.id = v.manager_id) AS manager_name,' : ''}
              (SELECT COUNT(*) FROM visit_replies r WHERE r.visit_id = v.id)::int AS reply_count,
              (SELECT COALESCE(json_agg(json_build_object('product', p.name, 'quantity', vs.quantity) ORDER BY p.name), '[]'::json)
                 FROM visit_samples vs JOIN products p ON p.id = vs.product_id WHERE vs.visit_id = v.id) AS samples
       FROM visits v JOIN users u ON u.id = v.user_id
       WHERE v.entity_type = $1 AND v.entity_id = $2
       ORDER BY v.visited_at DESC`,
      [entity_type, entity_id]
    );
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Fetch failed' });
  }
});

// GET /api/visits/recent-comments?entity_type=doctor|chemist&entity_id=N[&limit=2]
// Light feed for the map pop-up: the latest written comments only (newest first),
// no photos / samples / replies. Entries with an empty comment are skipped.
router.get('/recent-comments', async (req, res) => {
  const { entity_type, entity_id } = req.query;
  if (!['doctor', 'chemist'].includes(entity_type) || !/^\d+$/.test(String(entity_id || ''))) {
    return res.status(400).json({ error: 'entity_type (doctor|chemist) and numeric entity_id required' });
  }
  const limit = Math.min(5, Math.max(1, parseInt(req.query.limit, 10) || 2));
  try {
    const { rows } = await pool.query(
      `SELECT v.id, v.comment_text, v.visited_at
         FROM visits v
        WHERE v.entity_type = $1 AND v.entity_id = $2
          AND NULLIF(BTRIM(COALESCE(v.comment_text, '')), '') IS NOT NULL
        ORDER BY v.visited_at DESC, v.id DESC
        LIMIT $3`,
      [entity_type, Number(entity_id), limit]
    );
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Fetch failed' });
  }
});

// POST /api/visits  { entity_type, entity_id, comment_text, photo_url, visited_at?, lat?, lng?, category? }
// category 'visit' (default) and 'samples' require lat/lng + photo_url
// (a live verification selfie) — same mandate as before, enforced here
// so a client can't bypass it. category 'gift' only requires photo_url
// (any photo, can be picked from the gallery) — no location, no selfie.
// is_first_visit is auto-detected: true only when no prior visit exists
// yet for this doctor/chemist. For doctor entities, the doctor's current
// rx_status is snapshotted at insert time, so the feed can later show how
// many visits happened while they were still a target, before converting.
router.post('/', async (req, res) => {
  const { entity_type, entity_id, comment_text, photo_url, lat, lng, category } = req.body;
  const cat = category || 'visit';

  // The time of the call. Normally "now"; a call saved on the phone while offline and uploaded later carries its own time —
  // accepted only if it is real: not in the future and not older than 7 days (so nobody can back-date a call).
  let visited_at = null;
  if (req.body.visited_at) {
    const t = new Date(req.body.visited_at).getTime();
    if (!Number.isFinite(t) || t > Date.now() + 5 * 60000 || t < Date.now() - 7 * 86400000) return res.status(400).json({ error: 'That call time is not valid: it must be within the last 7 days.' });
    visited_at = new Date(t).toISOString();
  }
  // Set by the phone, so a call saved offline and uploaded later (or retried) is never saved twice
  const crid = typeof req.body.client_request_id === 'string' && /^[A-Za-z0-9_-]{8,60}$/.test(req.body.client_request_id) ? req.body.client_request_id : null;

  if (!entity_type || !entity_id) {
    return res.status(400).json({ error: 'entity_type and entity_id required' });
  }
  if (!['visit', 'samples', 'gift'].includes(cat)) {
    return res.status(400).json({ error: "category must be 'visit', 'samples', or 'gift'" });
  }
  if (!['doctor', 'chemist'].includes(entity_type) || !/^\d+$/.test(String(entity_id))) return res.status(400).json({ error: 'entity_type must be doctor or chemist, and entity_id a number' });
  if (req.user.role !== 'admin') {                 // mobile number captured + RX doctors linked to a chemist, before any call is saved
    try {
      const gate = await callGate(entity_type, Number(entity_id));
      if (gate) return res.status(422).json({ error: gate.error, code: gate.code });
    } catch (e) { console.error(e); return res.status(500).json({ error: 'Could not check the record' }); }
  }
  // MANAGER CALL: a normal call made together with a manager. It still counts as a visit; it also feeds the manager-coverage numbers.
  let isMgr = false, mgrId = null;
  if (req.body.is_manager_call === true || req.body.is_manager_call === 'true') {
    if (cat !== 'visit') return res.status(400).json({ error: 'Only a visit can be marked as a manager call.' });
    if (!(await hasColumn('visits', 'is_manager_call'))) return res.status(409).json({ error: 'Manager calls need the latest database upgrade (UPGRADE-v2.22-to-v2.23.0.sql).' });
    if (entity_type !== 'doctor') return res.status(400).json({ error: 'A manager call can only be logged for an RX or Potential doctor.' });
    const rxChk = await pool.query(`SELECT rx_status FROM doctors WHERE id = $1`, [Number(entity_id)]);
    if (!rxChk.rows[0] || !['RX', 'POTENTIAL'].includes(rxChk.rows[0].rx_status)) return res.status(400).json({ error: 'A manager call can only be logged for an RX or Potential doctor.' });
    isMgr = true;
    if (req.body.manager_id !== undefined && req.body.manager_id !== null && req.body.manager_id !== '') {
      if (!/^\d+$/.test(String(req.body.manager_id))) return res.status(400).json({ error: 'Choose the manager from the list.' });
      const m = await pool.query(`SELECT 1 FROM users WHERE id = $1 AND active = TRUE AND role IN ('super','admin')`, [Number(req.body.manager_id)]);
      if (!m.rows[0]) return res.status(400).json({ error: 'Choose the manager from the list.' });
      mgrId = Number(req.body.manager_id);
    } else {
      const any = await pool.query(`SELECT 1 FROM users WHERE active = TRUE AND role IN ('super','admin') LIMIT 1`);
      if (any.rows[0]) return res.status(400).json({ error: 'Choose which manager made this call with you.' });
    }
  }
  // "Did you meet the doctor?": met | not_met | assistant (optional for older apps; the column exists after the v2.26 database script)
  let meet = null;
  if (req.body.meet_status !== undefined && req.body.meet_status !== null && req.body.meet_status !== '') {
    if (!['met', 'not_met', 'assistant'].includes(req.body.meet_status)) return res.status(400).json({ error: "meet_status must be 'met', 'not_met' or 'assistant'." });
    if (cat === 'visit' && (await hasColumn('visits', 'meet_status'))) meet = req.body.meet_status;
  }
  const sourceIn = req.body.photo_source;
  if (sourceIn !== undefined && sourceIn !== null && !['camera', 'gallery'].includes(sourceIn)) {
    return res.status(400).json({ error: "photo_source must be 'camera' or 'gallery'." });
  }

  // The selfie rules belong to THIS person and are read from the database on every request
  // (never from the token or from what the app says), so hiding a button cannot bypass them.
  let setting = { selfie_mandatory: true, gallery_upload_allowed: false };
  try {
    const s = await pool.query('SELECT selfie_mandatory, gallery_upload_allowed FROM users WHERE id = $1', [req.user.id]);
    if (s.rows[0]) setting = s.rows[0];
  } catch (e) {
    if (e.code !== '42703') throw e; // the columns are not there yet (database not upgraded): the strict default applies
  }
  if (cat === 'gift') {
    if (!photo_url) return res.status(400).json({ error: 'A photo is required to log a gift.' }); // a gift photo is not a selfie
  } else {
    if (!photo_url && setting.selfie_mandatory !== false) {
      return res.status(400).json({ error: 'A verification selfie is required to add a comment.' });
    }
    // Comments (category 'visit') are the strict case: a live selfie, unless the admin allowed the gallery for this person.
    // Samples (and gifts, above) may use the camera or the gallery for everyone; the Admin may use either everywhere.
    if (photo_url && sourceIn === 'gallery' && cat === 'visit' && !setting.gallery_upload_allowed && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Choosing a photo from the gallery is not enabled for your account. Please take the selfie with the camera.' });
    }
  }
  const photo_source = photo_url ? (sourceIn || (cat === 'gift' ? null : 'camera')) : null;
  if (cat !== 'gift' && (lat === undefined || lat === null || lng === undefined || lng === null)) {
    return res.status(400).json({ error: 'Location is required to add a comment. Please enable location and try again.' });
  }

  // A 'samples' visit must say WHICH products and HOW MANY (structured, so
  // reports can filter and total by product) — not just free text.
  let sampleItems = [];
  if (cat === 'samples') {
    const raw = Array.isArray(req.body.samples) ? req.body.samples : [];
    sampleItems = raw.map(s => ({ product_id: Number(s.product_id), quantity: Number(s.quantity) }));
    if (!sampleItems.length || sampleItems.some(s => !Number.isInteger(s.product_id) || !Number.isInteger(s.quantity) || s.quantity <= 0)) {
      return res.status(400).json({ error: 'Select at least one product and enter a quantity for each.' });
    }
  }

  try {
    // A retry after a lost answer must not create a second record: the same uploaded photo, or (with no photo)
    // the same comment on the same doctor / chemist in the last 30 seconds, returns the record that already exists.
    if (crid) {
      const again = await pool.query('SELECT * FROM visits WHERE user_id = $1 AND client_request_id = $2 LIMIT 1', [req.user.id, crid]);
      if (again.rows[0]) return res.status(200).json(again.rows[0]);
    }
    const dup = photo_url
      ? await pool.query('SELECT * FROM visits WHERE user_id = $1 AND photo_url = $2 LIMIT 1', [req.user.id, photo_url])
      : await pool.query(
        `SELECT * FROM visits WHERE user_id = $1 AND entity_type = $2 AND entity_id = $3 AND category = $4 AND photo_url IS NULL
           AND COALESCE(comment_text, '') = $5 AND created_at > now() - interval '30 seconds' LIMIT 1`,
        [req.user.id, entity_type, entity_id, cat, comment_text || '']);
    if (dup.rows[0]) return res.status(200).json(dup.rows[0]);

    const existing = await pool.query(
      'SELECT 1 FROM visits WHERE entity_type = $1 AND entity_id = $2 LIMIT 1',
      [entity_type, entity_id]
    );
    const is_first_visit = existing.rows.length === 0;

    // where the doctor / chemist is saved (for the call-location check) and, for a doctor, the Rx status at this moment
    let doctor_rx_status_at_time = null, savedLat = null, savedLng = null;
    if (entity_type === 'doctor') {
      const doc = await pool.query('SELECT rx_status, lat, lng FROM doctors WHERE id = $1', [entity_id]);
      doctor_rx_status_at_time = doc.rows[0]?.rx_status || null;
      savedLat = doc.rows[0]?.lat ?? null; savedLng = doc.rows[0]?.lng ?? null;
    } else {
      const ch = await pool.query('SELECT lat, lng FROM chemists WHERE id = $1', [entity_id]);
      savedLat = ch.rows[0]?.lat ?? null; savedLng = ch.rows[0]?.lng ?? null;
    }

    // CALL-LOCATION CHECK: how far was the MR from the saved location? (never blocks the call — it is recorded and flagged)
    let distance_m = null, location_status = null;
    if (cat !== 'gift') {
      const cfg = (await getSettings()).call_location;
      if (cfg.enabled) {
        if (hasCoords(lat, lng) && hasCoords(savedLat, savedLng)) {
          distance_m = distanceMetres(lat, lng, savedLat, savedLng);
          location_status = distance_m > cfg.max_m ? 'far' : 'ok';
        } else location_status = 'unknown';
      }
    }

    const mgrCols = (isMgr ? ', is_manager_call, manager_id' : '') + (meet ? ', meet_status' : ''), mgrVals = (isMgr ? ', TRUE, $16' : '') + (meet ? `, $${isMgr ? 17 : 16}` : '');
    const insertSql = `INSERT INTO visits (entity_type, entity_id, user_id, comment_text, photo_url, visited_at, lat, lng, is_first_visit, category, doctor_rx_status_at_time, photo_source, photo_uploaded_at, distance_m, location_status, client_request_id${mgrCols})
       VALUES ($1,$2,$3,$4,$5, COALESCE($6, now()), $7, $8, $9, $10, $11, $12, CASE WHEN $5::text IS NULL THEN NULL ELSE now() END, $13, $14, $15${mgrVals}) RETURNING *`;
    const insertParams = [entity_type, entity_id, req.user.id, comment_text || null, photo_url || null,
       visited_at || null, lat ?? null, lng ?? null, is_first_visit, cat, doctor_rx_status_at_time, photo_source, distance_m, location_status, crid];
    if (isMgr) insertParams.push(mgrId);
    if (meet) insertParams.push(meet);

    if (cat === 'samples') {
      // visit + its sample lines are saved together or not at all
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const { rows } = await client.query(insertSql, insertParams);
        for (const s of sampleItems) {
          await client.query('INSERT INTO visit_samples (visit_id, product_id, quantity) VALUES ($1,$2,$3)', [rows[0].id, s.product_id, s.quantity]);
        }
        await client.query('COMMIT');
        return res.status(201).json({ ...rows[0], samples: sampleItems });
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      } finally {
        client.release();
      }
    }

    const { rows } = await pool.query(insertSql, insertParams);
    res.status(201).json(rows[0]);
  } catch (err) {
    // two copies of the same offline call arriving at the same moment: the database lets only one in; the other gets that one back
    if (err.code === '23505' && crid) {
      try { const again = await pool.query('SELECT * FROM visits WHERE user_id = $1 AND client_request_id = $2 LIMIT 1', [req.user.id, crid]); if (again.rows[0]) return res.status(200).json(again.rows[0]); } catch (e) { /* fall through */ }
    }
    console.error(err);
    res.status(500).json({ error: 'Create failed' });
  }
});

// DELETE /api/visits/:id  (only the author or an admin can delete their comment)
router.delete('/:id', async (req, res) => {
  try {
    const existing = await pool.query('SELECT user_id FROM visits WHERE id = $1', [req.params.id]);
    if (!existing.rows[0]) return res.status(404).json({ error: 'Not found' });
    if (existing.rows[0].user_id !== req.user.id && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Not your comment' });
    }
    const gone = await pool.query('DELETE FROM visits WHERE id = $1 RETURNING photo_url', [req.params.id]);
    if (gone.rows[0]?.photo_url) destroyByUrls([gone.rows[0].photo_url]);
    res.status(204).end();
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Delete failed' });
  }
});

// ===== Reply thread on a visit (admin <-> MR chat) =====

// GET /api/visits/:id/replies
router.get('/:id/replies', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT r.*, u.full_name AS author_name, u.role AS author_role
       FROM visit_replies r JOIN users u ON u.id = r.user_id
       WHERE r.visit_id = $1
       ORDER BY r.created_at ASC`,
      [req.params.id]
    );
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Fetch failed' });
  }
});

// POST /api/visits/:id/replies  { message }
// Either the admin or the MR can post here — it's a two-way thread attached
// to one specific visit, meant to replace discussing it offline.
router.post('/:id/replies', async (req, res) => {
  const { message } = req.body;
  if (!message || !message.trim()) return res.status(400).json({ error: 'message required' });
  try {
    const { rows } = await pool.query(
      `INSERT INTO visit_replies (visit_id, user_id, message) VALUES ($1,$2,$3) RETURNING *`,
      [req.params.id, req.user.id, message.trim()]
    );
    const withAuthor = await pool.query(
      `SELECT r.*, u.full_name AS author_name, u.role AS author_role FROM visit_replies r JOIN users u ON u.id = r.user_id WHERE r.id = $1`,
      [rows[0].id]
    );
    res.status(201).json(withAuthor.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Reply failed' });
  }
});

module.exports = router;
