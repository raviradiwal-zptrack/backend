const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const pool = require('../db/pool');
const { destroyByUrls } = require('../utils/cloudinary');
const { requireAuth, requireAdmin } = require('../middleware/auth');

const router = express.Router();

// POST /api/auth/login  { username, password }
router.post('/login', async (req, res) => {
  const { username, password } = req.body;
  if (!username || !password) {
    return res.status(400).json({ error: 'username and password required' });
  }

  try {
    const { rows } = await pool.query(
      'SELECT * FROM users WHERE username = $1 AND active = TRUE',
      [username]
    );
    const user = rows[0];
    if (!user) return res.status(401).json({ error: 'Invalid credentials' });

    const ok = await bcrypt.compare(password, user.password_hash);
    if (!ok) return res.status(401).json({ error: 'Invalid credentials' });

    const token = jwt.sign(
      { id: user.id, username: user.username, role: user.role, full_name: user.full_name },
      process.env.JWT_SECRET,
      { expiresIn: process.env.JWT_EXPIRES_IN || '12h' }
    );

    res.json({ token, user: { id: user.id, username: user.username, role: user.role, full_name: user.full_name, selfie_mandatory: user.selfie_mandatory !== false, gallery_upload_allowed: !!user.gallery_upload_allowed } });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Login failed' });
  }
});

// POST /api/auth/users  (admin only) — create a new MR login
router.post('/users', requireAuth, requireAdmin, async (req, res) => {
  const { username, password, full_name, role = 'mr', phone } = req.body;
  if (!username || !password || !full_name) {
    return res.status(400).json({ error: 'username, password, full_name required' });
  }
  if (!['mr', 'super', 'admin'].includes(role)) {
    return res.status(400).json({ error: "role must be 'mr', 'super' or 'admin'" });
  }
  try {
    const hash = await bcrypt.hash(password, 10);
    const { rows } = await pool.query(
      `INSERT INTO users (username, password_hash, full_name, role, phone)
       VALUES ($1,$2,$3,$4,$5) RETURNING id, username, full_name, role`,
      [username, hash, full_name, role, phone || null]
    );
    res.status(201).json(rows[0]);
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'Username already exists' });
    console.error(err);
    res.status(500).json({ error: 'Could not create user' });
  }
});

// GET /api/auth/me
// Everyone's own profile: name and username are set by the admin; the rest the person keeps up to date.
const PROFILE_COLS = 'id, username, full_name, role, phone, email, birthday::text AS birthday, photo_url, selfie_mandatory, gallery_upload_allowed';
const { validDate, istToday } = require('../utils/dates');

router.get('/me', requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query(`SELECT ${PROFILE_COLS} FROM users WHERE id = $1`, [req.user.id]);
    res.json(rows[0] ? { ...req.user, ...rows[0] } : req.user);
  } catch (err) {
    console.error(err);
    res.json(req.user); // never block sign-in because the profile could not be read
  }
});

// PUT /api/auth/me/profile  { phone?, email?, birthday?, photo_url? }   ('' or null clears a field)
router.put('/me/profile', requireAuth, async (req, res) => {
  const b = req.body, sets = [], vals = [];
  const put = (col, v) => { vals.push(v); sets.push(`${col} = $${vals.length}`); };
  const blank = (v) => v === null || v === '' || (typeof v === 'string' && v.trim() === '');
  if (b.phone !== undefined) {
    if (blank(b.phone)) put('phone', null);
    else {
      const p = String(b.phone).replace(/[\s-]/g, '');
      if (!/^\+?\d{7,15}$/.test(p)) return res.status(400).json({ error: 'Enter a valid mobile number (7 to 15 digits).' });
      put('phone', p);
    }
  }
  if (b.email !== undefined) {
    if (blank(b.email)) put('email', null);
    else {
      const e = String(b.email).trim();
      if (e.length > 120 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) return res.status(400).json({ error: 'Enter a valid e-mail address.' });
      put('email', e);
    }
  }
  if (b.birthday !== undefined) {
    if (blank(b.birthday)) put('birthday', null);
    else {
      const d = String(b.birthday);
      if (!validDate(d)) return res.status(400).json({ error: 'Choose a valid birthday.' });
      if (d > istToday() || d < '1930-01-01') return res.status(400).json({ error: 'That birthday does not look right.' });
      put('birthday', d);
    }
  }
  let oldPhoto = null;
  if (b.photo_url !== undefined) {
    if (blank(b.photo_url)) put('photo_url', null);
    else {
      const u = String(b.photo_url).trim();
      if (!/^https:\/\//i.test(u) || u.length > 500) return res.status(400).json({ error: 'That photo link is not valid.' });
      put('photo_url', u);
    }
  }
  if (!sets.length) return res.status(400).json({ error: 'Nothing to update' });
  try {
    if (b.photo_url !== undefined) oldPhoto = (await pool.query('SELECT photo_url FROM users WHERE id = $1', [req.user.id])).rows[0]?.photo_url || null;
    const { rows } = await pool.query(`UPDATE users SET ${sets.join(', ')} WHERE id = $${vals.length + 1} RETURNING ${PROFILE_COLS}`, [...vals, req.user.id]);
    if (oldPhoto && oldPhoto !== rows[0].photo_url) destroyByUrls([oldPhoto]); // the replaced picture is not kept
    res.json({ ...req.user, ...rows[0] });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not save your profile' });
  }
});

module.exports = router;
