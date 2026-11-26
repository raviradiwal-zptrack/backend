const express = require('express');
const { requireAuth, requireAdmin, requireStaff } = require('../middleware/auth');
const { getSettings, validateSettings, saveSettings } = require('../utils/settings');

const router = express.Router();
router.use(requireAuth);

// GET /api/settings/quick-responses  (everyone signed in): the one-tap phrases on the MR's call screen
router.get('/quick-responses', async (req, res) => {
  try { const q = (await getSettings()).quick_responses; res.json({ enabled: q.enabled, show_first: q.show_first, items: q.items.filter(x => x.on).map(x => x.text) }); }
  catch (err) { console.error(err); res.status(500).json({ error: 'Fetch failed' }); }
});

// GET /api/settings  (Admin and Super User)
router.get('/', requireStaff, async (req, res) => {
  try { res.json(await getSettings(true)); }
  catch (err) { console.error(err); res.status(500).json({ error: 'Fetch failed' }); }
});

// PUT /api/settings  { call_location?: {enabled, max_m}, visit_frequency?: {doctor_core, doctor_non_core, chemist}, alerts?: {start_by, end_by, low_sample} }  (Admin only)
router.put('/', requireAdmin, async (req, res) => {
  const v = validateSettings(req.body || {});
  if (v.error) return res.status(400).json({ error: v.error });
  try {
    await saveSettings(v.values, req.user.id);
    res.json(await getSettings(true));
  } catch (err) {
    if (err.code === '42P01') return res.status(503).json({ error: 'The database needs the v2.15 upgrade first (see the update guide).' });
    console.error(err);
    res.status(500).json({ error: 'Save failed' });
  }
});

module.exports = router;
