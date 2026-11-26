const express = require('express');
const pool = require('../db/pool');
const { requireAuth, requireStaff } = require('../middleware/auth');
const { isRxStatus, RX_ERROR } = require('../utils/rx');
const { doctorLabel, chemistLabel, doctorOwner, chemistOwner } = require('../utils/labels');
const { nameKeySql } = require('../utils/dupes');
const { isDayType } = require('../utils/daytypes');
const { ownerIdOf } = require('../utils/labels');
const { hasColumn } = require('../utils/schemaFlags');

const router = express.Router();

// "Sort by" for the Calls report (a fixed list — nothing typed by the user reaches the SQL)
const CALL_SORTS = {
  new: 'f.visited_at DESC', old: 'f.visited_at ASC', mr: 'f.mr_name, f.visited_at DESC', mr_desc: 'f.mr_name DESC, f.visited_at DESC',
  name: 'f.entity_name, f.visited_at DESC', name_desc: 'f.entity_name DESC, f.visited_at DESC',
  area: 'f.area NULLS LAST, f.visited_at DESC', area_desc: 'f.area DESC NULLS LAST, f.visited_at DESC',
  category: 'f.category, f.visited_at DESC', category_desc: 'f.category DESC, f.visited_at DESC'
};
router.use(requireAuth);

// All dates/"days" are India time, so a 7am visit is always "today" for the MR.
const TZ = "'Asia/Kolkata'";
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const istToday = () => new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
const addDays = (ymd, n) => { const d = new Date(ymd + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const validDate = (s) => DATE_RE.test(s) && addDays(s, 0) === s;
const isId = (v) => /^\d+$/.test(String(v));

// Turns the request into one reusable SQL "filtered" set + its parameters.
// A Medical Representative can only ever see their OWN visits (user_id is
// forced); admins and super users can see everyone's and filter by MR.
function buildFilter(req) {
  const q = req.query;
  const isStaff = ['admin', 'super'].includes(req.user.role);
  const today = istToday();
  const from = q.from || addDays(today, -6);
  const to = q.to || today;

  if (!validDate(from) || !validDate(to)) return { error: 'from and to must be dates like 2026-10-06.' };
  if (from > to) return { error: 'The start date must be on or before the end date.' };
  if (addDays(from, 366) < to) return { error: 'Please choose a range of one year or less.' };
  if (q.entity_type && !['doctor', 'chemist'].includes(q.entity_type)) return { error: "entity_type must be 'doctor' or 'chemist'." };
  if (q.category && !['visit', 'samples', 'gift'].includes(q.category)) return { error: "category must be 'visit', 'samples' or 'gift'." };
  for (const key of ['user_id', 'sample_product_id', 'stock_product_id', 'cluster_id']) {
    if (q[key] && !isId(q[key])) return { error: `${key} must be a number.` };
  }

  const params = [from, to];
  const inner = [`(v.visited_at AT TIME ZONE ${TZ})::date BETWEEN $1 AND $2`];
  const add = (val) => { params.push(val); return `$${params.length}`; };

  const userId = isStaff ? q.user_id : req.user.id;
  if (userId) inner.push(`v.user_id = ${add(Number(userId))}`);
  if (q.entity_type) inner.push(`v.entity_type = ${add(q.entity_type)}`);
  if (q.category) inner.push(`v.category = ${add(q.category)}`);
  if (q.meet) {
    if (!['met', 'not_met', 'assistant'].includes(q.meet)) return { error: "meet must be 'met', 'not_met' or 'assistant'." };
    inner.push(q.meet === 'met' ? `(v.meet_status IS NULL OR v.meet_status = 'met')` : `v.meet_status = ${add(q.meet)}`);   // calls made before v2.26 have no answer and count as met
  }

  const outer = [];
  if (q.area) outer.push(`lower(b.area) = ${add(String(q.area).trim().toLowerCase())}`);
  if (q.city) outer.push(`lower(b.city) = ${add(String(q.city).trim().toLowerCase())}`);
  if (q.location === 'far') outer.push(`b.location_status = 'far'`);   // calls made far from the saved location of the doctor / chemist
  // the MR's WORKING cluster that day (chosen at Start Day) — not anything about the doctor or chemist
  if (q.cluster_id) outer.push(`EXISTS (SELECT 1 FROM work_days wdx JOIN work_day_clusters wcx ON wcx.work_day_id = wdx.id WHERE wdx.user_id = b.user_id AND wdx.work_date = (b.visited_at AT TIME ZONE ${TZ})::date AND wcx.cluster_id = ${add(Number(q.cluster_id))})`);
  if (q.sample_product_id) {
    outer.push(`EXISTS (SELECT 1 FROM visit_samples vs WHERE vs.visit_id = b.id AND vs.product_id = ${add(Number(q.sample_product_id))})`);
  }
  if (q.stock_product_id) {
    outer.push(`EXISTS (SELECT 1 FROM chemist_stock_log l WHERE b.entity_type = 'chemist' AND l.chemist_id = b.entity_id
      AND l.user_id = b.user_id AND l.product_id = ${add(Number(q.stock_product_id))}
      AND (l.logged_at AT TIME ZONE ${TZ})::date = (b.visited_at AT TIME ZONE ${TZ})::date)`);
  }

  const cte = `WITH base AS (
      SELECT v.id, v.entity_type, v.entity_id, v.user_id, v.comment_text, v.photo_url, v.category, v.lat, v.lng,
             v.is_first_visit, v.doctor_rx_status_at_time, v.visited_at, v.photo_source, v.photo_uploaded_at, v.distance_m, v.location_status, v.meet_status, u.full_name AS mr_name,
             CASE WHEN v.entity_type = 'doctor' THEN ${doctorLabel('d')} ELSE ${chemistLabel('c')} END AS entity_name,
             CASE WHEN v.entity_type = 'doctor' THEN ${doctorOwner('d')} ELSE ${chemistOwner('c')} END AS entity_added_by,
             CASE WHEN v.entity_type = 'doctor' THEN d.locality ELSE c.locality END AS area,
             CASE WHEN v.entity_type = 'doctor' THEN d.city ELSE c.city END AS city,
             (SELECT string_agg(DISTINCT cl.name, ', ') FROM work_days wdw JOIN work_day_clusters wcw ON wcw.work_day_id = wdw.id JOIN clusters cl ON cl.id = wcw.cluster_id
               WHERE wdw.user_id = v.user_id AND wdw.work_date = (v.visited_at AT TIME ZONE ${TZ})::date) AS working_cluster
      FROM visits v
      JOIN users u ON u.id = v.user_id
      LEFT JOIN doctors d ON v.entity_type = 'doctor' AND d.id = v.entity_id
      LEFT JOIN chemists c ON v.entity_type = 'chemist' AND c.id = v.entity_id
      WHERE ${inner.join(' AND ')}
        AND COALESCE(d.id, c.id) IS NOT NULL  -- never list a record that has been deleted
    ), filtered AS (
      SELECT b.* FROM base b ${outer.length ? 'WHERE ' + outer.join(' AND ') : ''}
    )`;
  return { cte, params, from, to };
}

// GET /api/reports/call-stats?from=&to=&user_id=&entity_type=&category=&area=&city=&location=...   (Admin / Super User)
// The numbers behind the charts on the Calls report. It takes the SAME filters as /visits, so the charts always match the list.
// "One call" = one MR calling one doctor / chemist on one day (gifts are not calls). Times are Indian time.
router.get('/call-stats', requireStaff, async (req, res) => {
  const f = buildFilter(req);
  if (f.error) return res.status(400).json({ error: f.error });
  try {
    const q = await pool.query(
      `${f.cte},
       calls AS (SELECT user_id, mr_name, (visited_at AT TIME ZONE ${TZ})::date AS d, entity_type, entity_id, MIN(visited_at) AS first_at, MAX(visited_at) AS last_at
                   FROM filtered WHERE category <> 'gift' AND (meet_status IS NULL OR meet_status = 'met') GROUP BY 1, 2, 3, 4, 5),
       days AS (SELECT user_id, mr_name, d, COUNT(*)::int AS calls, MIN(first_at) AS first_at, MAX(last_at) AS last_at FROM calls GROUP BY 1, 2, 3)
       SELECT 'day' AS kind, d::text AS k, NULL::int AS user_id, NULL::text AS mr_name, SUM(calls)::int AS calls, COUNT(*)::int AS days_worked,
              NULL::float AS avg_first_min, NULL::float AS avg_last_min, NULL::float AS avg_span_min
         FROM days GROUP BY d
       UNION ALL
       SELECT 'mr', NULL, user_id, MIN(mr_name), SUM(calls)::int, COUNT(*)::int,
              AVG(EXTRACT(EPOCH FROM (first_at AT TIME ZONE ${TZ})::time) / 60)::float,
              AVG(EXTRACT(EPOCH FROM (last_at AT TIME ZONE ${TZ})::time) / 60)::float,
              AVG(EXTRACT(EPOCH FROM (last_at - first_at)) / 60) FILTER (WHERE calls > 1)::float
         FROM days GROUP BY user_id`, f.params);
    const num = (x) => (x == null ? null : Math.round(x));
    res.json({
      from: f.from, to: f.to,
      per_day: q.rows.filter(r => r.kind === 'day').sort((a, b) => (a.k < b.k ? -1 : 1)).map(r => ({ date: r.k, calls: r.calls, mrs: r.days_worked })),
      per_mr: q.rows.filter(r => r.kind === 'mr').sort((a, b) => b.calls - a.calls).map(r => ({
        user_id: r.user_id, mr_name: r.mr_name, calls: r.calls, days_worked: r.days_worked,
        avg_first_call_min: num(r.avg_first_min), avg_last_call_min: num(r.avg_last_min), avg_span_min: num(r.avg_span_min) }))
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Fetch failed' });
  }
});

// GET /api/reports/visits?from=&to=&entity_type=&category=&user_id=&area=
//     &sample_product_id=&stock_product_id=&limit=&offset=
router.get('/visits', async (req, res) => {
  const f = buildFilter(req);
  if (f.error) return res.status(400).json({ error: f.error });

  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 500);
  const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);

  try {
    const rowsParams = [...f.params, limit, offset];
    const L = f.params.length + 1, O = f.params.length + 2;
    const [rows, summary, samples] = await Promise.all([
      pool.query(
        `${f.cte}
         SELECT f.*,
           (SELECT COALESCE(json_agg(json_build_object('product', p.name, 'quantity', vs.quantity) ORDER BY p.name), '[]'::json)
              FROM visit_samples vs JOIN products p ON p.id = vs.product_id WHERE vs.visit_id = f.id) AS samples,
           (SELECT COALESCE(json_agg(json_build_object('product', p.name, 'type', l.entry_type, 'quantity', l.quantity) ORDER BY l.logged_at), '[]'::json)
              FROM chemist_stock_log l JOIN products p ON p.id = l.product_id
              WHERE f.entity_type = 'chemist' AND l.chemist_id = f.entity_id AND l.user_id = f.user_id
                AND (l.logged_at AT TIME ZONE ${TZ})::date = (f.visited_at AT TIME ZONE ${TZ})::date) AS stock_updates
         FROM filtered f ORDER BY ${CALL_SORTS[req.query.sort] || CALL_SORTS.new}, f.id DESC LIMIT $${L} OFFSET $${O}`,
        rowsParams
      ),
      pool.query(
        `${f.cte}
         -- a call = one MR, one doctor / chemist, one day. Several comments on the same one count once;
         -- gift drop-offs are not calls.
         -- only a MET call counts as a call; 'did not meet' and 'met the assistant' are kept and shown separately
         SELECT COUNT(DISTINCT (user_id, entity_type, entity_id, (visited_at AT TIME ZONE ${TZ})::date)) FILTER (WHERE category <> 'gift' AND (meet_status IS NULL OR meet_status = 'met'))::int AS total,
           COUNT(DISTINCT (user_id, entity_id, (visited_at AT TIME ZONE ${TZ})::date)) FILTER (WHERE entity_type = 'doctor' AND category <> 'gift' AND (meet_status IS NULL OR meet_status = 'met'))::int AS doctor_visits,
           COUNT(DISTINCT (user_id, entity_id, (visited_at AT TIME ZONE ${TZ})::date)) FILTER (WHERE entity_type = 'chemist' AND category <> 'gift' AND (meet_status IS NULL OR meet_status = 'met'))::int AS chemist_visits,
           COUNT(DISTINCT entity_id) FILTER (WHERE entity_type = 'doctor' AND category <> 'gift' AND (meet_status IS NULL OR meet_status = 'met'))::int AS unique_doctors,
           COUNT(DISTINCT entity_id) FILTER (WHERE entity_type = 'chemist' AND category <> 'gift' AND (meet_status IS NULL OR meet_status = 'met'))::int AS unique_chemists,
           COUNT(DISTINCT (user_id, entity_id, (visited_at AT TIME ZONE ${TZ})::date)) FILTER (WHERE entity_type = 'doctor' AND category = 'visit' AND meet_status = 'not_met')::int AS doctor_not_met_calls,
           COUNT(DISTINCT (user_id, entity_id, (visited_at AT TIME ZONE ${TZ})::date)) FILTER (WHERE entity_type = 'doctor' AND category = 'visit' AND meet_status = 'assistant')::int AS doctor_assistant_calls,
           COUNT(DISTINCT entity_id) FILTER (WHERE entity_type = 'doctor' AND category = 'visit' AND meet_status = 'not_met')::int AS unique_doctors_not_met,
           COUNT(DISTINCT entity_id) FILTER (WHERE entity_type = 'doctor' AND category = 'visit' AND meet_status = 'assistant')::int AS unique_doctors_assistant,
           COUNT(DISTINCT (user_id, entity_id, (visited_at AT TIME ZONE ${TZ})::date)) FILTER (WHERE entity_type = 'chemist' AND category = 'visit' AND meet_status = 'not_met')::int AS chemist_not_met_calls,
           COUNT(DISTINCT (user_id, entity_id, (visited_at AT TIME ZONE ${TZ})::date)) FILTER (WHERE entity_type = 'chemist' AND category = 'visit' AND meet_status = 'assistant')::int AS chemist_assistant_calls,
           COUNT(*) FILTER (WHERE is_first_visit AND category <> 'gift' AND (meet_status IS NULL OR meet_status = 'met'))::int AS first_visits,
           COUNT(DISTINCT (user_id, entity_type, entity_id, (visited_at AT TIME ZONE ${TZ})::date)) FILTER (WHERE category = 'samples')::int AS sample_visits,
           COUNT(*) FILTER (WHERE category = 'gift')::int AS gift_visits,
           COUNT(*)::int AS comments
         FROM filtered`,
        f.params
      ),
      pool.query(
        `${f.cte}
         SELECT p.name AS product, SUM(vs.quantity)::int AS quantity
         FROM filtered fl JOIN visit_samples vs ON vs.visit_id = fl.id JOIN products p ON p.id = vs.product_id
         GROUP BY p.name ORDER BY quantity DESC, p.name`,
        f.params
      )
    ]);

    const s = summary.rows[0];
    res.json({
      from: f.from, to: f.to,
      total: s.total, limit, offset,
      summary: { ...s, samples_by_product: samples.rows },
      rows: rows.rows
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Report failed' });
  }
});

// GET /api/reports/records?q=&type=&city=&area=&limit=   (Admin / Super User)
// Finds doctors and chemists by name and/or place so one can be opened to see
// its whole history.
router.get('/records', requireStaff, async (req, res) => {
  const q = String(req.query.q || '').trim();
  const type = req.query.type || '';
  if (type && !['doctor', 'chemist'].includes(type)) return res.status(400).json({ error: "type must be 'doctor' or 'chemist'." });
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 30, 1), 50);
  const where = (alias, nameCols, params) => {
    const w = [];
    if (q) { params.push(`%${q}%`); w.push('(' + nameCols.map(c => `${alias}.${c} ILIKE $${params.length}`).join(' OR ') + ')'); }
    for (const [key, col] of [['city', 'city'], ['area', 'locality']]) {
      if (req.query[key]) { params.push(String(req.query[key]).trim().toLowerCase()); w.push(`lower(${alias}.${col}) = $${params.length}`); }
    }
    return w.length ? 'WHERE ' + w.join(' AND ') : '';
  };
  try {
    const jobs = [];
    if (type !== 'chemist') {
      const p = [];
      const w = where('d', ['name', 'hospital_name', 'speciality'], p); p.push(limit);
      jobs.push(pool.query(
        `SELECT 'doctor' AS entity_type, d.id, ${doctorLabel('d')} AS name, d.speciality AS detail, d.hospital_name AS detail2, d.city, d.locality, d.rating, d.rx_status, ${doctorOwner('d')} AS added_by_name,
           (SELECT COUNT(*) FROM visits v WHERE v.entity_type = 'doctor' AND v.entity_id = d.id)::int AS visit_count,
           (SELECT MAX(v.visited_at) FROM visits v WHERE v.entity_type = 'doctor' AND v.entity_id = d.id) AS last_visit_at
         FROM doctors d ${w} ORDER BY d.name LIMIT $${p.length}`, p));
    }
    if (type !== 'doctor') {
      const p = [];
      const w = where('c', ['store_name', 'chemist_name'], p); p.push(limit);
      jobs.push(pool.query(
        `SELECT 'chemist' AS entity_type, c.id, ${chemistLabel('c')} AS name, c.chemist_name AS detail, NULL::text AS detail2, c.city, c.locality, c.rating, NULL::text AS rx_status,
           (SELECT COUNT(*) FROM visits v WHERE v.entity_type = 'chemist' AND v.entity_id = c.id)::int AS visit_count,
           (SELECT MAX(v.visited_at) FROM visits v WHERE v.entity_type = 'chemist' AND v.entity_id = c.id) AS last_visit_at
         FROM chemists c ${w} ORDER BY c.store_name LIMIT $${p.length}`, p));
    }
    const results = await Promise.all(jobs);
    const rows = results.flatMap(r => r.rows).sort((a, b) => String(a.name).localeCompare(String(b.name))).slice(0, limit);
    res.json({ rows, truncated: results.some(r => r.rows.length >= limit) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Search failed' });
  }
});

// GET /api/reports/history?entity_type=&entity_id=&limit=&offset=   (Admin / Super User)
// One doctor/chemist with EVERY comment ever logged for it (newest first),
// including samples, same-day stock updates and the admin<->MR reply threads.
router.get('/history', requireStaff, async (req, res) => {
  const type = req.query.entity_type, id = req.query.entity_id;
  if (!['doctor', 'chemist'].includes(type) || !isId(id)) return res.status(400).json({ error: 'entity_type (doctor|chemist) and a numeric entity_id are required.' });
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 500);
  const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
  try {
    const table = type === 'doctor' ? 'doctors' : 'chemists';
    const { visitStatsSql } = require('../utils/visitStats');
    const rec = await pool.query(type === 'doctor' ? `SELECT d.*, ${doctorOwner('d')} AS added_by_name, ${visitStatsSql('doctor', 'd')} FROM doctors d WHERE d.id = $1` : `SELECT c.*, ${chemistLabel('c')} AS display_name, ${chemistOwner('c')} AS added_by_name, ${visitStatsSql('chemist', 'c')} FROM chemists c WHERE c.id = $1`, [Number(id)]);
    if (!rec.rows[0]) return res.status(404).json({ error: 'That record no longer exists.' });
    const r = rec.rows[0];
    const record = type === 'doctor'
      ? { entity_type: 'doctor', id: r.id, name: (r.hospital_name ? `${r.name} - ${r.hospital_name}` : r.name), added_by_name: r.added_by_name || null, owner_id: r.owner_id ?? null, created_at: r.created_at, last_visit_at: r.last_visit_at, days_since_visit: r.days_since_visit, visits_30: r.visits_30, visits_60: r.visits_60, visits_90: r.visits_90, mobile_number: r.mobile_number, lat: r.lat, lng: r.lng, mr_days: r.mr_days, qualification: r.qualification, speciality: r.speciality, hospital_name: r.hospital_name, city: r.city, locality: r.locality, address: r.address, rating: r.rating, rx_status: r.rx_status, core_status: r.core_status, created_at: r.created_at }
      : { entity_type: 'chemist', id: r.id, name: r.display_name || r.store_name, store_name: r.store_name, added_by_name: r.added_by_name || null, owner_id: r.owner_id ?? null, created_at: r.created_at, last_visit_at: r.last_visit_at, days_since_visit: r.days_since_visit, visits_30: r.visits_30, visits_60: r.visits_60, visits_90: r.visits_90, mobile_number: r.mobile_number, lat: r.lat, lng: r.lng, chemist_name: r.chemist_name, city: r.city, locality: r.locality, address: r.address, rating: r.rating, billing_category: r.billing_category, created_at: r.created_at };

    const prescribed = type === 'doctor'
      ? (await pool.query(`SELECT dp.id, dp.product_id, p.name, p."range" AS range, dp.quantity, dp.notes, dp.added_at, u.full_name AS added_by_name
           FROM doctor_products dp JOIN products p ON p.id = dp.product_id LEFT JOIN users u ON u.id = dp.added_by
           WHERE dp.doctor_id = $1 ORDER BY p."range" NULLS LAST, p.name`, [Number(id)])).rows
      : [];

    const mgrOn = await hasColumn('visits', 'is_manager_call'), meetOn = await hasColumn('visits', 'meet_status');
    const [rows, count] = await Promise.all([
      pool.query(
        `SELECT v.id, v.user_id, u.full_name AS mr_name, v.comment_text, v.photo_url, v.category, v.lat, v.lng, v.is_first_visit, v.doctor_rx_status_at_time, v.visited_at,${meetOn ? ' v.meet_status,' : ''}${mgrOn ? ' v.is_manager_call, (SELECT m.full_name FROM users m WHERE m.id = v.manager_id) AS manager_name,' : ''}
           (SELECT COALESCE(json_agg(json_build_object('product', p.name, 'quantity', vs.quantity) ORDER BY p.name), '[]'::json)
              FROM visit_samples vs JOIN products p ON p.id = vs.product_id WHERE vs.visit_id = v.id) AS samples,
           (SELECT COALESCE(json_agg(json_build_object('product', p.name, 'type', l.entry_type, 'quantity', l.quantity) ORDER BY l.logged_at), '[]'::json)
              FROM chemist_stock_log l JOIN products p ON p.id = l.product_id
              WHERE v.entity_type = 'chemist' AND l.chemist_id = v.entity_id AND l.user_id = v.user_id
                AND (l.logged_at AT TIME ZONE ${TZ})::date = (v.visited_at AT TIME ZONE ${TZ})::date) AS stock_updates
         FROM visits v JOIN users u ON u.id = v.user_id
         WHERE v.entity_type = $1 AND v.entity_id = $2
         ORDER BY v.visited_at DESC LIMIT $3 OFFSET $4`, [type, Number(id), limit, offset]),
      pool.query('SELECT COUNT(*)::int AS n FROM visits WHERE entity_type = $1 AND entity_id = $2', [type, Number(id)])
    ]);

    const ids = rows.rows.map(v => v.id);
    const replies = ids.length
      ? (await pool.query(
          `SELECT r.visit_id, r.message, r.created_at, u.full_name AS author_name, u.role AS author_role
           FROM visit_replies r JOIN users u ON u.id = r.user_id WHERE r.visit_id = ANY($1) ORDER BY r.created_at`, [ids])).rows
      : [];
    const byVisit = {};
    replies.forEach(x => { (byVisit[x.visit_id] = byVisit[x.visit_id] || []).push(x); });
    res.json({ record, prescribed_products: prescribed, total: count.rows[0].n, limit, offset, rows: rows.rows.map(v => ({ ...v, replies: byVisit[v.id] || [] })) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Fetch failed' });
  }
});

// GET /api/reports/filters — the choices that populate the filter dropdowns
router.get('/filters', async (req, res) => {
  const isStaff = ['admin', 'super'].includes(req.user.role);
  try {
    const [cities, areas, mrs, products, clusters] = await Promise.all([
      pool.query(`SELECT DISTINCT x AS name FROM (SELECT city AS x FROM doctors UNION SELECT city FROM chemists UNION SELECT name FROM cities WHERE active = TRUE) t WHERE x IS NOT NULL AND x <> '' ORDER BY 1`),
      pool.query(`SELECT DISTINCT x AS name FROM (SELECT locality AS x FROM doctors UNION SELECT locality FROM chemists) t WHERE x IS NOT NULL AND x <> '' ORDER BY 1`),
      isStaff
        ? pool.query('SELECT id, full_name, role, active FROM users ORDER BY full_name')
        : pool.query('SELECT id, full_name, role, active FROM users WHERE id = $1', [req.user.id]),
      pool.query('SELECT id, name FROM products ORDER BY name'),
      pool.query('SELECT c.id, c.name, c.active FROM clusters c ORDER BY c.name')
    ]);
    res.json({ cities: cities.rows.map(r => r.name), clusters: clusters.rows, areas: areas.rows.map(r => r.name), mrs: mrs.rows, products: products.rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Fetch failed' });
  }
});

// GET /api/reports/checklist?from=&to=&user_id=   - the Start-Day field-work checklist (helmet / i-Card / brochure / samples), day by day and per MR
router.get('/checklist', requireStaff, async (req, res) => {
  const from = req.query.from || addDays(istToday(), -29), to = req.query.to || istToday();
  if (!validDate(from) || !validDate(to)) return res.status(400).json({ error: 'from and to must be dates like 2026-10-06.' });
  if (from > to) return res.status(400).json({ error: 'The start date must be on or before the end date.' });
  if (addDays(from, 366) < to) return res.status(400).json({ error: 'Choose a range of one year or less.' });
  if (req.query.user_id && !isId(req.query.user_id)) return res.status(400).json({ error: 'user_id must be a number' });
  const p = [from, to], where = [`wd.work_date BETWEEN $1 AND $2`, `wd.day_type = 'field_work'`];
  if (req.query.user_id) { p.push(Number(req.query.user_id)); where.push(`wd.user_id = $${p.length}`); }
  try {
    const { rows } = await pool.query(
      `SELECT wd.work_date::text AS work_date, wd.user_id, u.full_name AS mr_name, wd.started_at, wd.checklist
       FROM work_days wd JOIN users u ON u.id = wd.user_id WHERE ${where.join(' AND ')} ORDER BY wd.work_date DESC, u.full_name`, p);
    const KEYS = ['helmet', 'icard', 'brochure', 'samples'];
    const by = new Map();
    for (const r of rows) {
      if (!by.has(r.user_id)) by.set(r.user_id, { user_id: r.user_id, mr_name: r.mr_name, field_days: 0, answered: 0, all_yes: 0, with_no: 0, not_reported: 0, no_helmet: 0, no_icard: 0, no_brochure: 0, no_samples: 0, last_no_date: null });
      const m = by.get(r.user_id); m.field_days++;
      const c = r.checklist;
      if (!c) { m.not_reported++; continue; }
      m.answered++;
      const misses = KEYS.filter(k => c[k] === false);
      if (misses.length) { m.with_no++; if (!m.last_no_date || r.work_date > m.last_no_date) m.last_no_date = r.work_date; } else m.all_yes++;
      misses.forEach(k => { m['no_' + k]++; });
    }
    const people = [...by.values()].sort((a, b) => b.with_no - a.with_no || a.mr_name.localeCompare(b.mr_name));
    const t = (k) => people.reduce((n, m) => n + m[k], 0);
    res.json({ from, to, rows, people, summary: { field_days: t('field_days'), answered: t('answered'), all_yes: t('all_yes'), with_no: t('with_no'), not_reported: t('not_reported') } });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not load the checklist report' });
  }
});

// ===== MR day times: when each MR started and ended each day =====
// GET /api/reports/day-times?from=&to=&user_id=&day_type=&limit=   (Admin / Super User)
router.get('/day-times', requireStaff, async (req, res) => {
  const from = req.query.from || addDays(istToday(), -6), to = req.query.to || istToday();
  if (!validDate(from) || !validDate(to)) return res.status(400).json({ error: 'from and to must be dates like 2026-10-06.' });
  if (from > to) return res.status(400).json({ error: 'The start date must be on or before the end date.' });
  if (addDays(from, 366) < to) return res.status(400).json({ error: 'Choose a range of one year or less.' });
  if (req.query.user_id && !isId(req.query.user_id)) return res.status(400).json({ error: 'user_id must be a number' });
  if (req.query.day_type && !isDayType(req.query.day_type)) return res.status(400).json({ error: 'Unknown day type.' });
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 500, 1), 1000);

  const p = [from, to], where = ['wd.work_date BETWEEN $1 AND $2'];
  if (req.query.user_id) { p.push(Number(req.query.user_id)); where.push(`wd.user_id = $${p.length}`); }
  if (req.query.day_type) { p.push(req.query.day_type); where.push(`wd.day_type = $${p.length}`); }
  const w = where.join(' AND ');
  try {
    const [rows, sum] = await Promise.all([
      pool.query(
        `SELECT wd.work_date::text AS work_date, wd.user_id, u.full_name AS mr_name, wd.day_type, wd.day_note, wd.mood, wd.mood_note, wd.checklist, wd.status,
           wd.started_at, wd.start_lat, wd.start_lng, wd.ended_at, wd.end_lat, wd.end_lng,
           CASE WHEN wd.ended_at IS NOT NULL THEN ROUND(EXTRACT(EPOCH FROM (wd.ended_at - wd.started_at)) / 60)::int END AS worked_minutes,
           (SELECT string_agg(c.name, ', ' ORDER BY c.name) FROM work_day_clusters wdc JOIN clusters c ON c.id = wdc.cluster_id WHERE wdc.work_day_id = wd.id) AS areas,
           (SELECT COUNT(DISTINCT v.entity_id) FROM visits v WHERE v.user_id = wd.user_id AND v.entity_type = 'doctor' AND v.category IN ('visit', 'samples', 'gift') AND (v.meet_status IS NULL OR v.meet_status = 'met')
              AND (v.visited_at AT TIME ZONE ${TZ})::date = wd.work_date)::int AS doctor_calls,
           (SELECT COUNT(DISTINCT v.entity_id) FROM visits v WHERE v.user_id = wd.user_id AND v.entity_type = 'chemist' AND v.category IN ('visit', 'samples', 'gift') AND (v.meet_status IS NULL OR v.meet_status = 'met')
              AND (v.visited_at AT TIME ZONE ${TZ})::date = wd.work_date)::int AS chemist_calls
         FROM work_days wd JOIN users u ON u.id = wd.user_id
         WHERE ${w} ORDER BY wd.work_date DESC, u.full_name LIMIT ${limit}`, p),
      pool.query(
        `SELECT COUNT(*)::int AS days, COUNT(*) FILTER (WHERE wd.day_type = 'field_work')::int AS field_days,
           COUNT(*) FILTER (WHERE wd.status = 'open' AND wd.work_date < (now() AT TIME ZONE ${TZ})::date)::int AS not_ended,
           COALESCE(AVG(EXTRACT(EPOCH FROM (wd.ended_at - wd.started_at)) / 3600) FILTER (WHERE wd.ended_at IS NOT NULL), 0)::float AS avg_hours
         FROM work_days wd WHERE ${w}`, p)
    ]);
    res.json({ from, to, summary: sum.rows[0], rows: rows.rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Fetch failed' });
  }
});

// ===== Coverage: which doctors / chemists are visited too much or too little =====
// GET /api/reports/coverage   (Admin / Super User)
//   type=doctor|chemist (default both)  city= area=  rx_status=RX|NON_RX|POTENTIAL  core_status=CORE|NON_CORE
//   min_rating=1..5  q=name  user_id=(count only this MR's calls)
//   period_days=30 (how far back "visits in the period" counts, 1..365)
//   not_visited=7|14|21|30|never   sort=stale|least|most|recent|name   limit= offset=
// A "visit" here is a real call (visit or samples visit; gift drop-offs don't count).
// mine = true: the MR app's own version (GET /api/reports/my-coverage): only the doctors / chemists this MR owns or has called, visits counted from anyone
const coverageHandler = (mine) => async (req, res) => {
  const q = mine ? { ...req.query, user_id: undefined, owner_id: undefined } : req.query;
  const me = req.user.id;
  const type = ['doctor', 'chemist'].includes(q.type) ? q.type : 'both';
  const period = Math.min(Math.max(parseInt(q.period_days, 10) || 30, 1), 365);
  const limit = Math.min(Math.max(parseInt(q.limit, 10) || 100, 1), 2000);
  const offset = Math.max(parseInt(q.offset, 10) || 0, 0);
  if (q.user_id && !isId(q.user_id)) return res.status(400).json({ error: 'user_id must be a number' });
  if (q.owner_id && !isId(q.owner_id)) return res.status(400).json({ error: 'owner_id must be a number' });
  if (q.rx_status && !isRxStatus(q.rx_status)) return res.status(400).json({ error: RX_ERROR });
  if (q.core_status && !['CORE', 'NON_CORE'].includes(q.core_status)) return res.status(400).json({ error: 'core_status must be CORE or NON_CORE' });
  if (q.meet && !['met', 'not_met', 'assistant'].includes(String(q.meet))) return res.status(400).json({ error: 'meet is not valid' });
  const FOCUS = ['never', 'rx_due', 'pot_due', 'no_mobile', 'rx_no_chemist', 'mgr_due'];
  if (q.focus && !FOCUS.includes(String(q.focus))) return res.status(400).json({ error: 'focus is not valid' });
  if (q.not_visited && !['7', '14', '21', '30', 'never'].includes(String(q.not_visited))) return res.status(400).json({ error: 'not_visited must be 7, 14, 21, 30 or never' });
  const SORTS = {
    priority: 'priority DESC, last_visit_at ASC NULLS FIRST, name',   // most important and longest-waiting first
    manager: 'mgr_due DESC, last_mgr_at ASC NULLS FIRST, priority DESC, name',   // major doctors the manager has not seen for the longest
    neglected: 'last_visit_at ASC NULLS LAST, name',          // called before, but waiting the longest (never-called ones go last; they have their own box)
    stale: 'last_visit_at ASC NULLS FIRST, name',           // longest without a visit first (never visited on top)
    days_low: 'last_visit_at DESC NULLS LAST, name',        // fewest days since the last visit first
    least: 'period_visits ASC, last_visit_at ASC NULLS FIRST, name',
    most: 'period_visits DESC, total_visits DESC, name',
    recent: 'last_visit_at DESC NULLS LAST, name',
    name: 'name'
  };
  const sort = SORTS[q.sort] ? q.sort : 'priority';

  const p = [];
  const add = (v) => { p.push(v); return `$${p.length}`; };
  const periodP = add(period);
  const userP = q.user_id ? add(Number(q.user_id)) : null;
  const ownerP = q.owner_id ? add(Number(q.owner_id)) : null;
  const meP = mine && q.scope !== 'all' ? add(me) : null;          // scope=all: the MR sees the whole team's doctors too (any MR may call any doctor)
  const mgrOn = await hasColumn('visits', 'is_manager_call');
  const mgrDays = Math.min(Math.max(parseInt(q.mgr_days, 10) || 60, 14), 365);   // a major doctor should see the manager at least this often
  const hasDummy = await hasColumn('chemists', 'is_dummy'), hasCt = await hasColumn('doctors', 'commission_type');

  const select = (kind) => {
    const doc = kind === 'doctor', a = doc ? 'd' : 'c';
    const where = [`${a}.flagged_invalid IS NOT TRUE`];
    if (!doc && hasDummy) where.push(`${a}.is_dummy IS NOT TRUE`);
    if (ownerP) where.push(`${ownerIdOf(a)} = ${ownerP}`);
    if (meP) where.push(`(${ownerIdOf(a)} = ${meP} OR EXISTS (SELECT 1 FROM visits vm WHERE vm.entity_type = '${kind}' AND vm.entity_id = ${a}.id AND vm.user_id = ${meP}))`);
    if (q.city) where.push(`lower(${a}.city) = lower(${add(q.city)})`);
    if (q.area) where.push(`lower(${a}.locality) = lower(${add(q.area)})`);
    if (/^[1-5]$/.test(String(q.min_rating || ''))) where.push(`${a}.rating >= ${add(Number(q.min_rating))}`);
    if (q.q) { const t = add(`%${String(q.q).trim()}%`); where.push(doc ? `(${a}.name ILIKE ${t} OR ${a}.hospital_name ILIKE ${t})` : `(${a}.store_name ILIKE ${t} OR ${a}.chemist_name ILIKE ${t})`); }
    if (doc && q.core_status) where.push(`${a}.core_status = ${add(q.core_status)}`);
    // "Outcome in the period": records that had at least one call with this answer (met / did not meet / met the assistant) in the chosen number of days
    if (q.meet) where.push(`EXISTS (SELECT 1 FROM visits vo WHERE vo.entity_type = '${kind}' AND vo.entity_id = ${a}.id AND vo.category IN ('visit', 'samples', 'gift')
        AND ${q.meet === 'met' ? `(vo.meet_status IS NULL OR vo.meet_status = 'met')` : `vo.meet_status = ${add(q.meet)}`}
        AND (vo.visited_at AT TIME ZONE ${TZ})::date > (now() AT TIME ZONE ${TZ})::date - ${periodP}::int${userP ? ` AND vo.user_id = ${userP}` : ''})`);
    const byMr = userP ? ` AND v.user_id = ${userP}` : '';
    return `SELECT '${kind}' AS entity_type, ${a}.id, ${doc ? doctorLabel('d') : chemistLabel('c')} AS name,
        ${doc ? 'd.speciality' : 'c.chemist_name'} AS detail, ${a}.city, ${a}.locality, ${doc ? doctorOwner('d') : chemistOwner('c')} AS added_by_name,
        ${ownerIdOf(a)} AS owner_id, (trim(COALESCE(${a}.mobile_number, '')) <> '') AS has_mobile,
        ${doc ? '(SELECT COUNT(*) FROM doctor_chemist_links lk WHERE lk.doctor_id = d.id)::int' : 'NULL::int'} AS chem_links,
        ${doc && hasCt ? 'd.commission_type' : 'NULL::text'} AS commission_type, ${a}.mobile_number,
        ${doc ? 'd.rx_status' : 'NULL::text'} AS rx_status, ${doc ? 'd.core_status' : 'NULL::text'} AS core_status, ${a}.rating,
        COALESCE(s.total_visits, 0) AS total_visits, COALESCE(s.period_visits, 0) AS period_visits, s.last_visit_at,
        s.last_mgr_at, COALESCE(s.mgr_period, 0) AS mgr_period, COALESCE(s.mgr_total, 0) AS mgr_total,
        (SELECT COUNT(DISTINCT (vn.user_id, (vn.visited_at AT TIME ZONE ${TZ})::date))::int FROM visits vn WHERE vn.entity_type = '${kind}' AND vn.entity_id = ${a}.id AND vn.category = 'visit' AND vn.meet_status = 'not_met'${userP ? ` AND vn.user_id = ${userP}` : ''}) AS not_met_total, (SELECT COUNT(DISTINCT (vn.user_id, (vn.visited_at AT TIME ZONE ${TZ})::date))::int FROM visits vn WHERE vn.entity_type = '${kind}' AND vn.entity_id = ${a}.id AND vn.category = 'visit' AND vn.meet_status = 'not_met'${userP ? ` AND vn.user_id = ${userP}` : ''} AND (vn.visited_at AT TIME ZONE ${TZ})::date > (now() AT TIME ZONE ${TZ})::date - ${periodP}::int) AS not_met_period,
        (SELECT COUNT(DISTINCT (vn.user_id, (vn.visited_at AT TIME ZONE ${TZ})::date))::int FROM visits vn WHERE vn.entity_type = '${kind}' AND vn.entity_id = ${a}.id AND vn.category = 'visit' AND vn.meet_status = 'assistant'${userP ? ` AND vn.user_id = ${userP}` : ''}) AS assistant_total, (SELECT COUNT(DISTINCT (vn.user_id, (vn.visited_at AT TIME ZONE ${TZ})::date))::int FROM visits vn WHERE vn.entity_type = '${kind}' AND vn.entity_id = ${a}.id AND vn.category = 'visit' AND vn.meet_status = 'assistant'${userP ? ` AND vn.user_id = ${userP}` : ''} AND (vn.visited_at AT TIME ZONE ${TZ})::date > (now() AT TIME ZONE ${TZ})::date - ${periodP}::int) AS assistant_period,
        ${mgrOn ? `(SELECT COALESCE(json_agg(x ORDER BY x.at DESC), '[]'::json) FROM (SELECT vm.visited_at AS at, m.full_name AS manager, u2.full_name AS mr FROM visits vm LEFT JOIN users m ON m.id = vm.manager_id JOIN users u2 ON u2.id = vm.user_id WHERE vm.entity_type = '${kind}' AND vm.entity_id = ${a}.id AND vm.is_manager_call ORDER BY vm.visited_at DESC LIMIT 4) x)` : "'[]'::json"} AS mgr_recent,
        ${mgrOn ? `(SELECT m.full_name FROM visits vm JOIN users m ON m.id = vm.manager_id WHERE vm.entity_type = '${kind}' AND vm.entity_id = ${a}.id AND vm.is_manager_call ORDER BY vm.visited_at DESC LIMIT 1)` : 'NULL::text'} AS last_mgr_name,
        ${doc ? `COALESCE(d.rx_status IN ('RX', 'POTENTIAL'), FALSE)` : 'FALSE'} AS is_major,
        CASE WHEN s.last_mgr_at IS NULL THEN NULL ELSE ((now() AT TIME ZONE ${TZ})::date - (s.last_mgr_at AT TIME ZONE ${TZ})::date) END AS mgr_days_since,
        (SELECT u2.full_name FROM visits v2 JOIN users u2 ON u2.id = v2.user_id
           WHERE v2.entity_type = '${kind}' AND v2.entity_id = ${a}.id AND v2.category IN ('visit', 'samples', 'gift') AND (v2.meet_status IS NULL OR v2.meet_status = 'met')${userP ? ` AND v2.user_id = ${userP}` : ''}
           ORDER BY v2.visited_at DESC LIMIT 1) AS last_mr,
        CASE WHEN s.last_visit_at IS NULL THEN NULL
             ELSE ((now() AT TIME ZONE ${TZ})::date - (s.last_visit_at AT TIME ZONE ${TZ})::date) END AS days_since
      FROM ${doc ? 'doctors d' : 'chemists c'}
      LEFT JOIN LATERAL (
        -- one visit = one MR on one day, however many comments they wrote that day
        SELECT COUNT(DISTINCT (v.user_id, (v.visited_at AT TIME ZONE ${TZ})::date))::int AS total_visits,
               COUNT(DISTINCT (v.user_id, (v.visited_at AT TIME ZONE ${TZ})::date)) FILTER (WHERE (v.visited_at AT TIME ZONE ${TZ})::date > (now() AT TIME ZONE ${TZ})::date - ${periodP}::int)::int AS period_visits,
               MAX(v.visited_at) AS last_visit_at,
               ${mgrOn ? `MAX(v.visited_at) FILTER (WHERE v.is_manager_call) AS last_mgr_at,
               COUNT(DISTINCT (v.user_id, (v.visited_at AT TIME ZONE ${TZ})::date)) FILTER (WHERE v.is_manager_call AND (v.visited_at AT TIME ZONE ${TZ})::date > (now() AT TIME ZONE ${TZ})::date - ${periodP}::int)::int AS mgr_period,
               COUNT(DISTINCT (v.user_id, (v.visited_at AT TIME ZONE ${TZ})::date)) FILTER (WHERE v.is_manager_call)::int AS mgr_total` : 'NULL::timestamptz AS last_mgr_at, 0 AS mgr_period, 0 AS mgr_total'}
        FROM visits v WHERE v.entity_type = '${kind}' AND v.entity_id = ${a}.id AND v.category IN ('visit', 'samples', 'gift') AND (v.meet_status IS NULL OR v.meet_status = 'met')${byMr}
      ) s ON TRUE
      WHERE ${where.join(' AND ')}`;
  };

  // rx / core only exist on doctors, so asking for them leaves chemists out
  const doctorsOnly = !!q.core_status;
  const parts = [];
  if (type !== 'chemist') parts.push(select('doctor'));
  if (type !== 'doctor' && !doctorsOnly) parts.push(select('chemist'));
  if (!parts.length) return res.json({ period_days: period, total: 0, limit, offset, summary: { total: 0, matching: 0, never: 0, not_visited: { 7: 0, 14: 0, 21: 0, 30: 0 }, avg_period_visits: 0, max_period_visits: 0 }, frequent_threshold: 4, rows: [] });
  const base = parts.join('\n UNION ALL \n');

  // WHO NEEDS ATTENTION, and why. RX doctors should be seen at least every 21 days, Potential doctors every 14 (follow-ups are how they convert),
  // Non-RX doctors and chemists every 30 days; anyone never called needs attention at once.
  // priority = importance (RX 3, Potential 2, others 1) x days waiting (never called counts as 60 days) + 15 for a 4-5 star rating.
  const scored = `SELECT t.*,
      CASE WHEN t.last_visit_at IS NULL THEN 'Never called'
           WHEN t.rx_status = 'RX' AND t.days_since >= 21 THEN 'RX doctor: ' || t.days_since || ' days without a call'
           WHEN t.rx_status = 'POTENTIAL' AND t.days_since >= 14 THEN 'Potential: follow-up due (' || t.days_since || ' days)'
           WHEN t.rx_status = 'NON_RX' AND t.days_since >= 30 THEN 'Non-RX: ' || t.days_since || ' days without a call'
           WHEN t.entity_type = 'chemist' AND t.days_since >= 30 THEN 'Chemist: ' || t.days_since || ' days without a call'
           END AS attention,
      (t.is_major AND (t.last_mgr_at IS NULL OR t.mgr_days_since >= ${mgrDays})) AS mgr_due,
      (CASE t.rx_status WHEN 'RX' THEN 3 WHEN 'POTENTIAL' THEN 2 ELSE 1 END * COALESCE(t.days_since, 60) + CASE WHEN t.rating >= 4 THEN 15 ELSE 0 END)::int AS priority
    FROM (${base}) t`;

  const nv = String(q.not_visited || '');
  const nvClause = nv === 'never' ? 'last_visit_at IS NULL' : nv ? `(last_visit_at IS NULL OR days_since >= ${Number(nv)})` : 'TRUE';
  // "Visited by" an MR = records that MR has called at least once (their own calls are what the counts and the dates then show)
  const byClause = userP ? 'total_visits > 0' : 'TRUE';
  const attClause = String(q.attention || '') === '1' ? 'attention IS NOT NULL' : 'TRUE';
  // the clickable number boxes in the apps: each one lists exactly the records it counts (values are whitelisted above, so they are safe to inline)
  const FOCUS_SQL = {
    never: 'last_visit_at IS NULL',
    rx_due: `rx_status = 'RX' AND attention IS NOT NULL`,
    pot_due: `rx_status = 'POTENTIAL' AND attention IS NOT NULL`,
    no_mobile: `entity_type = 'doctor' AND NOT has_mobile`,
    rx_no_chemist: `entity_type = 'doctor' AND rx_status = 'RX' AND chem_links = 0`,
    mgr_due: 'mgr_due'
  };
  const focusClause = FOCUS_SQL[String(q.focus || '')] || 'TRUE';
  // The RX chip narrows the LIST only. The numbers on top always count every record in scope (not just this page, not just this chip).
  const rxClause = q.rx_status ? `(entity_type = 'doctor' AND rx_status = '${q.rx_status}')` : 'TRUE';
  const rowWhere = `${nvClause} AND ${byClause} AND ${attClause} AND ${rxClause} AND ${focusClause}`;
  try {
    const [rows, sum, owners, byRx] = await Promise.all([
      pool.query(`SELECT * FROM (${scored}) w WHERE ${rowWhere} ORDER BY ${SORTS[sort]}, w.entity_type, w.id LIMIT ${limit} OFFSET ${offset}`, p),
      pool.query(
        `SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE ${rowWhere})::int AS matching,
           COUNT(*) FILTER (WHERE last_visit_at IS NULL)::int AS never,
           COUNT(*) FILTER (WHERE last_visit_at IS NULL OR days_since >= 7)::int AS nv7, COUNT(*) FILTER (WHERE last_visit_at IS NULL OR days_since >= 14)::int AS nv14,
           COUNT(*) FILTER (WHERE last_visit_at IS NULL OR days_since >= 21)::int AS nv21, COUNT(*) FILTER (WHERE last_visit_at IS NULL OR days_since >= 30)::int AS nv30,
           COUNT(*) FILTER (WHERE attention IS NOT NULL)::int AS attention,
           COUNT(*) FILTER (WHERE entity_type = 'doctor' AND NOT has_mobile)::int AS no_mobile,
           COUNT(*) FILTER (WHERE mgr_due)::int AS mgr_due, COUNT(*) FILTER (WHERE is_major)::int AS majors, COALESCE(SUM(mgr_period), 0)::int AS mgr_calls,
           COUNT(*) FILTER (WHERE entity_type = 'doctor' AND rx_status = 'RX' AND chem_links = 0)::int AS rx_no_chemist,
           COALESCE(AVG(period_visits), 0)::float AS avg_period, COALESCE(MAX(period_visits), 0)::int AS max_period
         FROM (${scored}) w WHERE ${byClause}`, p),
      pool.query(
        `SELECT owner_id, MIN(added_by_name) AS owner_name, COUNT(*)::int AS total, COUNT(*) FILTER (WHERE last_visit_at IS NULL)::int AS never,
           COUNT(*) FILTER (WHERE attention IS NOT NULL)::int AS attention,
           COUNT(*) FILTER (WHERE rx_status = 'RX' AND attention IS NOT NULL)::int AS rx_attention,
           COUNT(*) FILTER (WHERE entity_type = 'doctor' AND (NOT has_mobile OR (rx_status = 'RX' AND chem_links = 0)))::int AS data_gaps
         FROM (${scored}) w WHERE ${byClause} GROUP BY owner_id ORDER BY COUNT(*) FILTER (WHERE attention IS NOT NULL) DESC, MIN(added_by_name) LIMIT 60`, p),
      pool.query(
        `SELECT rx_status, COUNT(*)::int AS total, COUNT(*) FILTER (WHERE last_visit_at IS NULL)::int AS never, COUNT(*) FILTER (WHERE attention IS NOT NULL)::int AS attention,
           COUNT(*) FILTER (WHERE period_visits > 0)::int AS visited_in_period
         FROM (${scored}) w WHERE entity_type = 'doctor' AND ${byClause} GROUP BY rx_status`, p)
    ]);
    const s = sum.rows[0];
    return res.json({
      period_days: period, total: s.matching, limit, offset,
      summary: { total: s.total, matching: s.matching, never: s.never, not_visited: { 7: s.nv7, 14: s.nv14, 21: s.nv21, 30: s.nv30 }, attention: s.attention,
        no_mobile: s.no_mobile, rx_no_chemist: s.rx_no_chemist, mgr_due: s.mgr_due, majors: s.majors, mgr_calls: s.mgr_calls, mgr_days: mgrDays, avg_period_visits: Math.round(s.avg_period * 10) / 10, max_period_visits: s.max_period },
      by_rx: byRx.rows, owners: owners.rows,
      // "visited too often": at least 4 calls AND more than double the average
      frequent_threshold: Math.max(4, Math.ceil(s.avg_period * 2)),
      rows: rows.rows
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Fetch failed' });
  }
};
router.get('/coverage', requireStaff, coverageHandler(false));
router.get('/my-coverage', coverageHandler(true));      // MR app: "which of my doctors need attention"

// ===== Directory: every doctor / chemist, with filters, so the admin can find and edit them =====
// GET /api/reports/directory?type=doctor|chemist&q=&city=&area=&rx_status=&core_status=
//     &min_rating=&flagged=1&limit=&offset=   (Admin / Super User)
// "Sort by" for the Doctors & chemists directory (a fixed list)
function dirOrder(doc, a, key) {
  const name = doc ? 'd.name' : 'c.store_name';
  const sorts = {
    name: name, name_desc: `${name} DESC`, city: `${a}.city NULLS LAST, ${name}`, locality: `${a}.locality NULLS LAST, ${name}`,
    rating: `${a}.rating DESC NULLS LAST, ${name}`, added_by: `${doc ? doctorOwner('d') : chemistOwner('c')} NULLS LAST, ${name}`,
    rx: doc ? `d.rx_status DESC, ${name}` : name, newest: `${a}.id DESC`, oldest: `${a}.id ASC`,
    visits: `(SELECT COUNT(*) FROM visits vv WHERE vv.entity_type = '${doc ? 'doctor' : 'chemist'}' AND vv.entity_id = ${a}.id) DESC, ${name}`,
    last: `(SELECT MAX(vv.visited_at) FROM visits vv WHERE vv.entity_type = '${doc ? 'doctor' : 'chemist'}' AND vv.entity_id = ${a}.id) DESC NULLS LAST, ${name}`
  };
  return `${sorts[key] || sorts.name}, ${a}.id`;
}

router.get('/directory', requireStaff, async (req, res) => {
  const q = req.query;
  const type = q.type === 'chemist' ? 'chemist' : 'doctor', doc = type === 'doctor', a = doc ? 'd' : 'c';
  const limit = Math.min(Math.max(parseInt(q.limit, 10) || 50, 1), 200), offset = Math.max(parseInt(q.offset, 10) || 0, 0);
  if (q.rx_status && !isRxStatus(q.rx_status)) return res.status(400).json({ error: RX_ERROR });
  if (q.core_status && !['CORE', 'NON_CORE'].includes(q.core_status)) return res.status(400).json({ error: 'core_status must be CORE or NON_CORE' });
  const p = [], w = [], add = (v) => { p.push(v); return `$${p.length}`; };
  const text = String(q.q || '').trim();
  if (text) { const t = add(`%${text}%`); w.push(doc ? `(d.name ILIKE ${t} OR d.hospital_name ILIKE ${t} OR d.speciality ILIKE ${t})` : `(c.store_name ILIKE ${t} OR c.chemist_name ILIKE ${t})`); }
  if (q.city) w.push(`lower(${a}.city) = ${add(String(q.city).trim().toLowerCase())}`);
  if (q.area) w.push(`lower(${a}.locality) = ${add(String(q.area).trim().toLowerCase())}`);
  if (doc && q.rx_status) w.push(`d.rx_status = ${add(q.rx_status)}`);
  if (doc && q.core_status) w.push(`d.core_status = ${add(q.core_status)}`);
  if (/^[1-5]$/.test(String(q.min_rating || ''))) w.push(`${a}.rating >= ${add(Number(q.min_rating))}`);
  if (/^\d+$/.test(String(q.owner_id || ''))) w.push(`${ownerIdOf(a)} = ${add(Number(q.owner_id))}`);
  if (q.flagged === '1') w.push(`${a}.flagged_invalid = TRUE`);
  // "Possible duplicates": another record has the same name (capitals, spaces and dots ignored) — shown side by side so one can be flagged or removed
  if (q.duplicates === '1') {
    const col = doc ? 'name' : 'store_name', tbl = doc ? 'doctors' : 'chemists';
    w.push(`EXISTS (SELECT 1 FROM ${tbl} x WHERE x.id <> ${a}.id AND ${nameKeySql('x.' + col)} = ${nameKeySql(a + '.' + col)})`);
  }
  if (!doc && await hasColumn('chemists', 'is_dummy')) w.push('c.is_dummy IS NOT TRUE');   // not the "Doctor Billing Chemist" placeholder
  const where = w.length ? 'WHERE ' + w.join(' AND ') : '';
  const from = doc ? 'doctors d' : 'chemists c';
  try {
    const [rows, cnt] = await Promise.all([
      pool.query(
        `SELECT '${type}' AS entity_type, ${a}.id, ${doc ? doctorLabel('d') : chemistLabel('c')} AS name, ${doc ? 'd.speciality' : 'c.chemist_name'} AS detail,
           ${a}.city, ${a}.locality, ${doc ? doctorOwner('d') : chemistOwner('c')} AS added_by_name,
           (SELECT COUNT(*) FROM visits vc WHERE vc.entity_type = '${doc ? 'doctor' : 'chemist'}' AND vc.entity_id = ${a}.id)::int AS visit_count,
           (SELECT MAX(vc.visited_at) FROM visits vc WHERE vc.entity_type = '${doc ? 'doctor' : 'chemist'}' AND vc.entity_id = ${a}.id) AS last_visit_at,
           ${doc ? 'd.rx_status, d.core_status' : 'NULL::text AS rx_status, NULL::text AS core_status'},
           ${a}.rating, ${a}.flagged_invalid
         FROM ${from} ${where}
         ORDER BY ${dirOrder(doc, a, q.sort)} LIMIT ${limit} OFFSET ${offset}`, p),
      pool.query(`SELECT COUNT(*)::int AS n FROM ${from} ${where}`, p)
    ]);
    res.json({ type, total: cnt.rows[0].n, limit, offset, rows: rows.rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Fetch failed' });
  }
});

// GET /api/reports/visit-stages?from=&to=&mr_id=
// How many DOCTORS had their 1st, 2nd and 3rd call in the period. A doctor's calls are counted by day (any number of comments on one day is one call;
// samples count as a call; gifts and stock counts do not). With an MR chosen: only the 1st / 2nd / 3rd calls that MR made.
router.get('/visit-stages', async (req, res) => {
  if (!['admin', 'super'].includes(req.user.role)) return res.status(403).json({ error: 'Not allowed' });
  const { validDate } = require('../utils/dates');
  const { from, to, mr_id } = req.query;
  if (!validDate(from) || !validDate(to) || from > to) return res.status(400).json({ error: 'from and to must be dates like 2026-10-06, from before to.' });
  if (mr_id && !/^\d+$/.test(String(mr_id))) return res.status(400).json({ error: 'mr_id must be a number' });
  const p = [from, to]; if (mr_id) p.push(Number(mr_id));
  try {
    const { rows } = await pool.query(
      `WITH days AS (
         SELECT v.entity_id, (v.visited_at AT TIME ZONE 'Asia/Kolkata')::date AS d${mr_id ? ', BOOL_OR(v.user_id = $3) AS by_mr' : ''}
           FROM visits v WHERE v.entity_type = 'doctor' AND v.category IN ('visit', 'samples', 'gift') AND (v.meet_status IS NULL OR v.meet_status = 'met') GROUP BY v.entity_id, (v.visited_at AT TIME ZONE 'Asia/Kolkata')::date),
       ranked AS (SELECT entity_id, d${mr_id ? ', by_mr' : ''}, ROW_NUMBER() OVER (PARTITION BY entity_id ORDER BY d) AS n FROM days)
       SELECT n::int AS n, COUNT(*)::int AS doctors FROM ranked WHERE d BETWEEN $1::date AND $2::date AND n <= 3${mr_id ? ' AND by_mr' : ''} GROUP BY n`, p);
    const by = Object.fromEntries(rows.map(x => [x.n, x.doctors]));
    res.json({ from, to, first: by[1] || 0, second: by[2] || 0, third: by[3] || 0 });
  } catch (err) { console.error(err); res.status(500).json({ error: 'Fetch failed' }); }
});

module.exports = router;
