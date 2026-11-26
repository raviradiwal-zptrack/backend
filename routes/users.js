const express = require('express');
const bcrypt = require('bcryptjs');
const pool = require('../db/pool');
const { requireAuth, requireAdmin, invalidateUserCache } = require('../middleware/auth');

const router = express.Router();
router.use(requireAuth, requireAdmin); // user management is admin-only

const ROLES = ['mr', 'super', 'admin'];
const USERNAME_RE = /^[A-Za-z0-9._-]{3,50}$/;
const PUBLIC_COLS = 'id, username, full_name, role, phone, email, birthday::text AS birthday, photo_url, active, selfie_mandatory, gallery_upload_allowed, created_at';

// GET /api/users
router.get('/', async (req, res) => {
  try {
    const { rows } = await pool.query(`SELECT ${PUBLIC_COLS} FROM users ORDER BY active DESC, full_name`);
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Fetch failed' });
  }
});

// POST /api/users  { username, password, full_name, role?, phone? }
router.post('/', async (req, res) => {
  const { username, password, full_name, phone } = req.body;
  const role = req.body.role || 'mr';
  if (!username || !USERNAME_RE.test(username)) {
    return res.status(400).json({ error: 'Username must be 3-50 characters: letters, numbers, dot, dash or underscore.' });
  }
  if (!full_name || !String(full_name).trim()) return res.status(400).json({ error: 'Full name is required.' });
  if (!ROLES.includes(role)) return res.status(400).json({ error: "Role must be 'mr', 'super' or 'admin'." });
  if (!password || String(password).length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters.' });

  try {
    const hash = await bcrypt.hash(password, 10);
    const { rows } = await pool.query(
      `INSERT INTO users (username, password_hash, full_name, role, phone)
       VALUES ($1,$2,$3,$4,$5) RETURNING ${PUBLIC_COLS}`,
      [username, hash, String(full_name).trim(), role, phone ? String(phone).trim() : null]
    );
    res.status(201).json(rows[0]);
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'That username is already taken.' });
    console.error(err);
    res.status(500).json({ error: 'Could not create user' });
  }
});

// PUT /api/users/:id  { full_name?, phone?, role?, active? }
// Users are deactivated, never deleted — their visits and history stay intact.
router.put('/:id', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid user id' });
  const { full_name, phone, role, active, selfie_mandatory, gallery_upload_allowed } = req.body;
  if (role !== undefined && !ROLES.includes(role)) return res.status(400).json({ error: "Role must be 'mr', 'super' or 'admin'." });
  if (active !== undefined && typeof active !== 'boolean') return res.status(400).json({ error: 'active must be true or false' });
  if (selfie_mandatory !== undefined && typeof selfie_mandatory !== 'boolean') return res.status(400).json({ error: 'selfie_mandatory must be true or false' });
  if (gallery_upload_allowed !== undefined && typeof gallery_upload_allowed !== 'boolean') return res.status(400).json({ error: 'gallery_upload_allowed must be true or false' });
  if (full_name !== undefined && !String(full_name).trim()) return res.status(400).json({ error: 'Full name cannot be empty.' });

  try {
    const cur = await pool.query('SELECT id, role, active FROM users WHERE id = $1', [id]);
    const target = cur.rows[0];
    if (!target) return res.status(404).json({ error: 'User not found' });

    const newRole = role !== undefined ? role : target.role;
    const newActive = active !== undefined ? active : target.active;

    if (id === req.user.id && (newRole !== 'admin' || newActive === false)) {
      return res.status(400).json({ error: "You can't demote or deactivate your own account." });
    }
    const losesAdmin = target.role === 'admin' && target.active && (newRole !== 'admin' || newActive === false);
    if (losesAdmin) {
      const others = await pool.query("SELECT COUNT(*)::int AS n FROM users WHERE role = 'admin' AND active = TRUE AND id <> $1", [id]);
      if (others.rows[0].n === 0) return res.status(400).json({ error: 'At least one active admin must remain.' });
    }

    const sets = [], vals = [];
    if (full_name !== undefined) { vals.push(String(full_name).trim()); sets.push(`full_name = $${vals.length}`); }
    if (phone !== undefined) { vals.push(phone ? String(phone).trim() : null); sets.push(`phone = $${vals.length}`); }
    if (role !== undefined) { vals.push(role); sets.push(`role = $${vals.length}`); }
    if (active !== undefined) { vals.push(active); sets.push(`active = $${vals.length}`); }
    if (selfie_mandatory !== undefined) { vals.push(selfie_mandatory); sets.push(`selfie_mandatory = $${vals.length}`); }               // one person at a time
    if (gallery_upload_allowed !== undefined) { vals.push(gallery_upload_allowed); sets.push(`gallery_upload_allowed = $${vals.length}`); }
    if (!sets.length) return res.status(400).json({ error: 'Nothing to update' });

    vals.push(id);
    const { rows } = await pool.query(`UPDATE users SET ${sets.join(', ')} WHERE id = $${vals.length} RETURNING ${PUBLIC_COLS}`, vals);
    invalidateUserCache(id);
    res.json(rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Update failed' });
  }
});

// POST /api/users/:id/reset-password  { password }
router.post('/:id/reset-password', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid user id' });
  const { password } = req.body;
  if (!password || String(password).length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters.' });
  try {
    const hash = await bcrypt.hash(password, 10);
    const { rows } = await pool.query('UPDATE users SET password_hash = $1 WHERE id = $2 RETURNING id', [hash, id]);
    if (!rows[0]) return res.status(404).json({ error: 'User not found' });
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Reset failed' });
  }
});

module.exports = router;
