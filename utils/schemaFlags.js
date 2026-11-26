// Does a column exist yet? Cached for a minute. Lets a new feature switch itself on only after the database upgrade has been run,
// so a missed upgrade never breaks an existing screen.
const pool = require('../db/pool');
const cache = new Map();
async function hasColumn(table, column) {
  const key = `${table}.${column}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < 60000) return hit.v;
  let v = false;
  try {
    const r = await pool.query('SELECT 1 FROM information_schema.columns WHERE table_name = $1 AND column_name = $2 LIMIT 1', [table, column]);
    v = r.rowCount > 0;
  } catch (e) { v = false; }
  cache.set(key, { v, at: Date.now() });
  return v;
}
module.exports = { hasColumn };
