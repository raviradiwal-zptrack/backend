const express = require('express');
const pool = require('../db/pool');
const { requireAuth, requireAdmin, requireStaff } = require('../middleware/auth');
const { activeLocalities, norm } = require('../utils/localities');

// DATA HEALTH: is the single source of truth actually clean? Read-only checks for the Admin / Super User, plus one safe tool:
// fix a misspelt locality in one click for every doctor and chemist that has it.
const router = express.Router();
router.use(requireAuth, requireStaff);
const NORM_SQL = (col) => `lower(regexp_replace(COALESCE(${col}, ''), '[^a-zA-Z0-9]', '', 'g'))`;

// the number of single-letter edits between two words (for "did you mean ...")
function distance(a, b) {
  const m = a.length, n = b.length; if (!m) return n; if (!n) return m;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) { const cur = [i]; for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)); prev = cur; }
  return prev[n];
}
// the best listed locality for a wrongly written one, or null when nothing is close enough to suggest
function suggest(value, list) {
  const v = norm(value); if (!v) return null;
  const exact = list.find(n => norm(n) === v); if (exact) return { to: exact, how: 'same name, different spelling or capitals' };
  let best = null;
  for (const n of list) {
    const k = norm(n), d = distance(v, k), limit = Math.max(2, Math.floor(Math.max(v.length, k.length) * 0.2));
    const contains = v.length >= 4 && (k.includes(v) || v.includes(k));
    if (d <= limit || contains) { const score = contains ? Math.min(d, 1) : d; if (!best || score < best.score) best = { to: n, how: contains && d > limit ? 'contains the listed name' : 'looks like a misspelling', score }; }
  }
  return best ? { to: best.to, how: best.how } : null;
}

// ---- the checks. Each one is a table + a WHERE clause; the owner filter (the MR who added / owns the record) is added to every one ----
const { hasColumn } = require('../utils/schemaFlags');
const { ownerIdOf } = require('../utils/labels');
async function buildSpecs(ownerId) {
  const names = (await activeLocalities()).map(norm);
  const hasDummy = await hasColumn('chemists', 'is_dummy'), hasCt = await hasColumn('doctors', 'commission_type');
  const specs = [];
  const add = (key, label, severity, hint, table, alias, where, params = []) => {
    const ps = [...params];
    let w = where;
    if (table === 'chemists' && hasDummy) w += ` AND ${alias}.is_dummy IS NOT TRUE`;       // the "Doctor Billing Chemist" placeholder is not a real chemist
    if (ownerId) { ps.push(ownerId); w += ` AND ${ownerIdOf(alias)} = $${ps.length}`; }
    specs.push({ key, label, severity, hint, table, alias, where: w, params: ps });
  };
  for (const [table, alias, label] of [['doctors', 'd', 'doctors'], ['chemists', 'c', 'chemists']]) {
    const live = `${alias}.flagged_invalid IS NOT TRUE`, L0 = label[0].toUpperCase() + label.slice(1), kind = table === 'doctors' ? 'doctor' : 'chemist';
    add(`${table}_no_location`, `${L0} with no saved location`, 'high', 'The call-location check and the map cannot use them.', table, alias, `${live} AND (${alias}.lat IS NULL OR ${alias}.lng IS NULL)`);
    add(`${table}_no_locality`, `${L0} with no locality`, 'high', 'They cannot be grouped or filtered by area.', table, alias, `${live} AND trim(COALESCE(${alias}.locality, '')) = ''`);
    if (names.length) add(`${table}_locality_off_list`, `${L0} whose locality is not on the list`, 'high', 'Old or misspelt values. Fix them below.', table, alias, `${live} AND trim(COALESCE(${alias}.locality, '')) <> '' AND ${NORM_SQL(alias + '.locality')} <> ALL($1)`, [names]);
    add(`${table}_no_mobile`, `${L0} with no mobile number`, 'high', 'MRs cannot add a comment until the number is added.', table, alias, `${live} AND trim(COALESCE(${alias}.mobile_number, '')) = ''`);
    if (table === 'doctors') {
      add('doctors_rx_no_chemist', 'RX doctors with no linked chemist', 'high', 'MRs cannot add a comment on an RX doctor until a chemist is linked (use "Doctor Billing Chemist" if there is none).', table, alias,
        `${live} AND ${alias}.rx_status = 'RX' AND NOT EXISTS (SELECT 1 FROM doctor_chemist_links l WHERE l.doctor_id = ${alias}.id)`);
      if (hasCt) add('doctors_rx_no_commission', 'RX doctors with no commission type', 'low', 'Set it in Edit: advance on bill basis, advance lumpsum, monthly or no commission.', table, alias,
        `${live} AND ${alias}.rx_status = 'RX' AND ${alias}.commission_type IS NULL`);
    }
    add(`${table}_inactive_owner`, `${L0} owned by a deactivated user`, 'high', 'Nobody sees their call days or reminders. Reassign them (Edit → Owner).', table, alias, `${live} AND EXISTS (SELECT 1 FROM users u WHERE u.id = COALESCE(${alias}.owner_id, ${alias}.created_by) AND u.active = FALSE)`);
    add(`${table}_never_called`, `${L0} never called`, 'medium', 'Added, but no comment, samples or gift has ever been logged.', table, alias, `${live} AND NOT EXISTS (SELECT 1 FROM visits v WHERE v.entity_type = '${kind}' AND v.entity_id = ${alias}.id)`);
    add(`${table}_stale`, `${L0} not called for over 60 days`, 'medium', 'Called before, but not recently.', table, alias, `${live} AND EXISTS (SELECT 1 FROM visits v0 WHERE v0.entity_type = '${kind}' AND v0.entity_id = ${alias}.id) AND NOT EXISTS (SELECT 1 FROM visits v WHERE v.entity_type = '${kind}' AND v.entity_id = ${alias}.id AND v.visited_at > now() - interval '60 days')`);
    add(`${table}_flagged`, `${L0} flagged as invalid`, 'medium', 'Flagged by an MR; waiting for your decision.', table, alias, `${alias}.flagged_invalid IS TRUE`);
  }
  return specs;
}
const parseOwner = (v) => (/^\d+$/.test(String(v || '')) ? Number(v) : null);
const nameOf = (a) => (a === 'd' ? 'd.name' : 'c.store_name');
const ITEM_COLS = (a) => `${a}.id, ${nameOf(a)} AS name, ${a}.locality, ${a}.mobile_number, ${a}.created_at, (SELECT uo.full_name FROM users uo WHERE uo.id = ${ownerIdOf(a)}) AS owner_name, ${ownerIdOf(a)} AS owner_id`;

// ---- GET /api/data-health?owner_id= : the checks with their counts (and a few examples) ----
router.get('/', async (req, res) => {
  try {
    const ownerId = parseOwner(req.query.owner_id);
    const specs = await buildSpecs(ownerId);
    const out = await Promise.all(specs.map(async (s) => {
      const [c, smp] = await Promise.all([
        pool.query(`SELECT COUNT(*)::int AS n FROM ${s.table} ${s.alias} WHERE ${s.where}`, s.params),
        pool.query(`SELECT ${ITEM_COLS(s.alias)} FROM ${s.table} ${s.alias} WHERE ${s.where} ORDER BY ${s.alias}.id DESC LIMIT 5`, s.params)
      ]);
      return { key: s.key, label: s.label, severity: s.severity, hint: s.hint, entity_type: s.table === 'doctors' ? 'doctor' : 'chemist', count: c.rows[0].n, samples: smp.rows };
    }));
    if (!ownerId) {                       // duplicates are pairs, not one person's records, so this check is only shown for the whole team
      const dup = await pool.query(`SELECT (SELECT COUNT(*)::int FROM (SELECT 1 FROM doctors d WHERE d.flagged_invalid IS NOT TRUE GROUP BY ${NORM_SQL('d.name')}, ${NORM_SQL('d.locality')} HAVING COUNT(*) > 1) x) AS doctors,
                                           (SELECT COUNT(*)::int FROM (SELECT 1 FROM chemists c WHERE c.flagged_invalid IS NOT TRUE GROUP BY ${NORM_SQL('c.store_name')}, ${NORM_SQL('c.locality')} HAVING COUNT(*) > 1) x) AS chemists`);
      out.push({ key: 'duplicates', label: 'Possible duplicate groups (same name and locality)', severity: 'high', hint: 'Open each pair and keep one.', count: dup.rows[0].doctors + dup.rows[0].chemists, detail: dup.rows[0], samples: [] });
    }
    const order = { high: 0, medium: 1, low: 2 };
    out.sort((a, b) => (b.count > 0) - (a.count > 0) || order[a.severity] - order[b.severity]);
    res.json({ generated_at: new Date().toISOString(), locality_list_size: (await activeLocalities()).length, owner_id: ownerId, checks: out });
  } catch (err) { console.error(err); res.status(500).json({ error: 'Fetch failed' }); }
});

// ---- GET /api/data-health/items?key=&owner_id=&limit=&offset= : EVERY record behind one check (the "Show all" list) ----
router.get('/items', async (req, res) => {
  try {
    const ownerId = parseOwner(req.query.owner_id);
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 1000), offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
    const s = (await buildSpecs(ownerId)).find(x => x.key === String(req.query.key || ''));
    if (!s) return res.status(404).json({ error: 'Unknown check' });
    const [c, r] = await Promise.all([
      pool.query(`SELECT COUNT(*)::int AS n FROM ${s.table} ${s.alias} WHERE ${s.where}`, s.params),
      pool.query(`SELECT ${ITEM_COLS(s.alias)} FROM ${s.table} ${s.alias} WHERE ${s.where} ORDER BY ${s.alias}.id DESC LIMIT ${limit} OFFSET ${offset}`, s.params)
    ]);
    res.json({ key: s.key, label: s.label, entity_type: s.table === 'doctors' ? 'doctor' : 'chemist', count: c.rows[0].n, limit, offset, rows: r.rows });
  } catch (err) { console.error(err); res.status(500).json({ error: 'Fetch failed' }); }
});

// ---- GET /api/data-health/todo?owner_id= : everything to fix, one list per check (up to 300 each), for the WhatsApp "to-do" message ----
router.get('/todo', async (req, res) => {
  try {
    const ownerId = parseOwner(req.query.owner_id);
    const specs = (await buildSpecs(ownerId)).filter(s => !['doctors_stale', 'chemists_stale', 'doctors_never_called', 'chemists_never_called'].includes(s.key) || req.query.include_calls === '1');
    const out = [];
    for (const s of specs) {
      const r = await pool.query(`SELECT ${ITEM_COLS(s.alias)} FROM ${s.table} ${s.alias} WHERE ${s.where} ORDER BY owner_name NULLS LAST, ${nameOf(s.alias)} LIMIT 300`, s.params);
      if (r.rows.length) out.push({ key: s.key, label: s.label, hint: s.hint, entity_type: s.table === 'doctors' ? 'doctor' : 'chemist', rows: r.rows });
    }
    res.json({ generated_at: new Date().toISOString(), owner_id: ownerId, checks: out });
  } catch (err) { console.error(err); res.status(500).json({ error: 'Fetch failed' }); }
});

// ---- GET /api/data-health/localities : localities in use that are not on the list, with a suggested fix ----
router.get('/localities', async (req, res) => {
  try {
    const list = await activeLocalities();
    if (!list.length) return res.json({ list_size: 0, items: [] });
    const names = list.map(norm);
    const [d, c] = await Promise.all([
      pool.query(`SELECT locality, COUNT(*)::int AS n FROM doctors WHERE trim(COALESCE(locality, '')) <> '' AND ${NORM_SQL('locality')} <> ALL($1) GROUP BY locality`, [names]),
      pool.query(`SELECT locality, COUNT(*)::int AS n FROM chemists WHERE trim(COALESCE(locality, '')) <> '' AND ${NORM_SQL('locality')} <> ALL($1) GROUP BY locality`, [names])
    ]);
    const by = new Map();
    d.rows.forEach(r => by.set(r.locality, { locality: r.locality, doctors: r.n, chemists: 0 }));
    c.rows.forEach(r => { const x = by.get(r.locality) || { locality: r.locality, doctors: 0, chemists: 0 }; x.chemists = r.n; by.set(r.locality, x); });
    const items = [...by.values()].map(x => ({ ...x, suggestion: suggest(x.locality, list) })).sort((a, b) => (b.doctors + b.chemists) - (a.doctors + a.chemists));
    res.json({ list_size: list.length, list, items });
  } catch (err) { console.error(err); res.status(500).json({ error: 'Fetch failed' }); }
});

// ---- POST /api/data-health/localities/fix  { from, to }  (Admin) : every doctor and chemist with exactly that locality gets the listed one ----
router.post('/localities/fix', requireAdmin, async (req, res) => {
  const from = String((req.body && req.body.from) || ''), toRaw = String((req.body && req.body.to) || '').trim();   // `from` is matched EXACTLY as stored (a trailing space is part of the wrong value)
  if (!from.trim() || !toRaw) return res.status(400).json({ error: 'Say which locality to fix and which listed locality to use.' });
  try {
    const list = await activeLocalities();
    const to = list.find(n => norm(n) === norm(toRaw));
    if (!to) return res.status(400).json({ error: 'The new locality must be one of the list.' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const d = await client.query('UPDATE doctors SET locality = $1, updated_at = now() WHERE locality = $2 RETURNING id', [to, from]);
      const c = await client.query('UPDATE chemists SET locality = $1, updated_at = now() WHERE locality = $2 RETURNING id', [to, from]);
      await client.query('COMMIT');
      res.json({ from, to, doctors: d.rows.length, chemists: c.rows.length });
    } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; } finally { client.release(); }
  } catch (err) { console.error(err); res.status(500).json({ error: 'Fix failed' }); }
});

// ---- GET /api/data-health/duplicates : the groups, with who owns them and how many entries each has ----
router.get('/duplicates', async (req, res) => {
  try {
    const q = (table, alias, nameCol, type) => pool.query(
      `SELECT ${NORM_SQL(nameCol)} AS k, MIN(${nameCol}) AS name, MIN(${alias}.locality) AS locality,
              json_agg(json_build_object('id', ${alias}.id, 'name', ${nameCol}, 'locality', ${alias}.locality, 'created_at', ${alias}.created_at,
                'calls', (SELECT COUNT(*)::int FROM visits v WHERE v.entity_type = '${type}' AND v.entity_id = ${alias}.id)) ORDER BY ${alias}.created_at) AS records
         FROM ${table} ${alias} WHERE ${alias}.flagged_invalid IS NOT TRUE
        GROUP BY ${NORM_SQL(nameCol)}, ${NORM_SQL(alias + '.locality')} HAVING COUNT(*) > 1 ORDER BY COUNT(*) DESC, MIN(${nameCol}) LIMIT 50`);
    const [d, c] = await Promise.all([q('doctors', 'd', 'd.name', 'doctor'), q('chemists', 'c', 'c.store_name', 'chemist')]);
    res.json({ doctors: d.rows.map(r => ({ ...r, entity_type: 'doctor' })), chemists: c.rows.map(r => ({ ...r, entity_type: 'chemist' })) });
  } catch (err) { console.error(err); res.status(500).json({ error: 'Fetch failed' }); }
});

module.exports = router;
module.exports.suggest = suggest;
module.exports.distance = distance;
