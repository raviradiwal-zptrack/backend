const express = require('express');
const pool = require('../db/pool');
const { requireAuth } = require('../middleware/auth');

const router = express.Router();
router.use(requireAuth);

// GET /api/team — the active team, for any signed-in user (the MR app needs it to pick a manager for a Manager call, or a new owner for a doctor).
// Names and roles only: no phone, e-mail or username.
router.get('/', async (req, res) => {
  try {
    const { rows } = await pool.query(`SELECT id, full_name, role FROM users WHERE active = TRUE ORDER BY full_name`);
    res.json({
      me: req.user.id,
      managers: rows.filter(u => u.role === 'super' || u.role === 'admin'),   // who can be named on a Manager call
      mrs: rows.filter(u => u.role === 'mr'),
      everyone: rows                                                          // who can own a doctor / chemist
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Fetch failed' });
  }
});

module.exports = router;
