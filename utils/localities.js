const pool = require('../db/pool');

// The LOCALITY list is the list of active working clusters (the Admin edits it in the portal's Working clusters tab).
// A doctor / chemist's locality must be one of them, spelt exactly like the list: nobody can type their own spelling.
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

async function activeLocalities() {
  try { return (await pool.query('SELECT name FROM clusters WHERE active = TRUE ORDER BY name')).rows.map(r => r.name); }
  catch (e) { return []; }
}

// Returns true when the locality in req.body is fine (it is then rewritten to the list's exact spelling); otherwise answers 400 and returns false.
//   - nothing typed: fine (as before)        - the list is empty (not set up yet): fine, no restriction
//   - an existing record that keeps its OLD locality unchanged is fine (so editing other details never gets blocked)
async function checkLocality(req, res, currentLocality) {
  const loc = req.body.locality;
  if (loc === undefined || loc === null || String(loc).trim() === '') return true;
  const list = await activeLocalities();
  if (!list.length) return true;
  const hit = list.find(n => norm(n) === norm(loc));
  if (hit) { req.body.locality = hit; return true; }
  if (currentLocality && norm(currentLocality) === norm(loc)) return true;
  res.status(400).json({ error: 'Choose the locality from the list. It cannot be typed freely, so the spelling is always correct.' });
  return false;
}
module.exports = { activeLocalities, checkLocality, norm };
