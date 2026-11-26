const jwt = require('jsonwebtoken');
const pool = require('../db/pool');

// Roles: 'mr' (Medical Representative), 'super' (Super User), 'admin'.
// The login token carries the role, but a token lives for hours — so on
// every request we also check the user's CURRENT status/role in the
// database (cached for 30s so this costs almost nothing). That means
// deactivating a user, or changing their role, takes effect within
// seconds instead of when their token eventually expires.
const STATUS_TTL_MS = 30 * 1000;
const statusCache = new Map(); // userId -> { active, role, full_name, at }

async function getUserStatus(id) {
  const hit = statusCache.get(id);
  if (hit && Date.now() - hit.at < STATUS_TTL_MS) return hit;
  const { rows } = await pool.query('SELECT active, role, full_name FROM users WHERE id = $1', [id]);
  const entry = rows[0]
    ? { active: rows[0].active, role: rows[0].role, full_name: rows[0].full_name, at: Date.now() }
    : { active: false, role: null, full_name: null, at: Date.now() };
  statusCache.set(id, entry);
  return entry;
}

// Call after changing a user so the change is felt immediately on this server.
function invalidateUserCache(id) { statusCache.delete(Number(id)); }

async function requireAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Missing auth token' });

  let payload;
  try {
    payload = jwt.verify(token, process.env.JWT_SECRET);
  } catch (err) {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }

  try {
    const status = await getUserStatus(payload.id);
    if (!status.active) return res.status(401).json({ error: 'This account is disabled or no longer exists.' });
    req.user = { ...payload, role: status.role, full_name: status.full_name }; // DB wins over token
    next();
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Auth check failed' });
  }
}

function requireRole(...roles) {
  return (req, res, next) => {
    if (!roles.includes(req.user?.role)) return res.status(403).json({ error: 'You do not have permission to do this.' });
    next();
  };
}

const requireAdmin = requireRole('admin');            // admin only
const requireStaff = requireRole('admin', 'super');   // admin or super user

module.exports = { requireAuth, requireRole, requireAdmin, requireStaff, invalidateUserCache };
