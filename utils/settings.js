const pool = require('../db/pool');

// What the Admin can change (Users tab -> Settings). The defaults apply until something is saved.
const DEFAULTS = {
  call_location: { enabled: true, max_m: 500 },                                 // flag a call made further than this from the saved location
  visit_frequency: { doctor_core: 14, doctor_non_core: 30, chemist: 14 },       // a doctor / chemist is "due" after this many days without a call
  alerts: { start_by: '10:30', end_by: '20:00', low_sample: 20 },               // alert when an MR has not started / ended the day by then, or holds this few samples
  reminders: { enabled: true, morning: '09:00', evening: '17:00' },             // phone reminders: tasks the Admin gave + RX / Potential doctors due today
  quick_responses: { enabled: true, show_first: 4, items: ['Prescriptions on-going', 'Less patient flow', 'Ok. Let’s see', 'Need manager call', 'No requirement. Activity full', 'Stock is full', 'Standard company products only', 'Discuss activity with manager', 'Keep follow-up'] }   // one-tap phrases on the call screen: on/off, how many show at first, the phrases (each can be switched off)
};
// phrases are stored as {text, on}; an older save (plain texts) is upgraded here
function normalizeQR(q) {
  q = q || {};
  const items = (Array.isArray(q.items) ? q.items : []).map(x => (typeof x === 'string' ? { text: x, on: true } : { text: String((x && x.text) || ''), on: !(x && x.on === false) }));
  const n = Number(q.show_first);
  return { enabled: q.enabled !== false, show_first: Number.isInteger(n) && n >= 1 && n <= 24 ? n : 4, items };
}
let cache = null, at = 0;

async function getSettings(force) {
  if (!force && cache && Date.now() - at < 30000) return cache;
  let rows = [];
  try { rows = (await pool.query('SELECT key, value FROM app_settings')).rows; }
  catch (e) { if (e.code !== '42P01') throw e; }                                // not upgraded yet: the defaults apply
  const out = JSON.parse(JSON.stringify(DEFAULTS));
  rows.forEach(r => { if (out[r.key] && r.value && typeof r.value === 'object') Object.assign(out[r.key], r.value); });
  out.quick_responses = normalizeQR(out.quick_responses);
  cache = out; at = Date.now();
  return out;
}

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const int = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;

// Returns { error } or { values } (only the keys that were sent, cleaned)
function validateSettings(b) {
  const values = {};
  if (b.call_location !== undefined) {
    const c = b.call_location || {};
    if (typeof c.enabled !== 'boolean') return { error: 'Call-location check: choose On or Off.' };
    if (!int(Number(c.max_m), 50, 5000)) return { error: 'Call-location distance must be between 50 and 5000 metres.' };
    values.call_location = { enabled: c.enabled, max_m: Number(c.max_m) };
  }
  if (b.visit_frequency !== undefined) {
    const f = b.visit_frequency || {}, v = {};
    for (const k of ['doctor_core', 'doctor_non_core', 'chemist']) {
      if (!int(Number(f[k]), 1, 365)) return { error: 'Visit frequency must be a whole number of days between 1 and 365.' };
      v[k] = Number(f[k]);
    }
    values.visit_frequency = v;
  }
  if (b.alerts !== undefined) {
    const a = b.alerts || {};
    if (!TIME_RE.test(String(a.start_by || '')) || !TIME_RE.test(String(a.end_by || ''))) return { error: 'Alert times must look like 10:30.' };
    if (!int(Number(a.low_sample), 0, 100000)) return { error: 'The low sample level must be a whole number.' };
    values.alerts = { start_by: a.start_by, end_by: a.end_by, low_sample: Number(a.low_sample) };
  }
  if (b.reminders !== undefined) {
    const r = b.reminders || {};
    if (typeof r.enabled !== 'boolean') return { error: 'Reminders: choose On or Off.' };
    if (!TIME_RE.test(String(r.morning || '')) || !TIME_RE.test(String(r.evening || ''))) return { error: 'Reminder times must look like 09:00.' };
    if (r.morning >= r.evening) return { error: 'The morning reminder must be earlier than the evening reminder.' };
    values.reminders = { enabled: r.enabled, morning: r.morning, evening: r.evening };
  }
  if (b.quick_responses !== undefined) {
    const q = b.quick_responses || {}, raw = Array.isArray(q.items) ? q.items : [];
    const items = [], seen = new Set();
    for (const x of raw) {
      const t = String(typeof x === 'string' ? x : (x && x.text) || '').replace(/\s+/g, ' ').trim();
      if (t && !seen.has(t.toLowerCase())) { seen.add(t.toLowerCase()); items.push({ text: t, on: typeof x === 'string' ? true : x.on !== false }); }
    }
    if (items.length > 40) return { error: 'At most 40 quick responses.' };
    if (items.some(t => t.text.length > 60)) return { error: 'Each quick response must be 60 characters or fewer.' };
    const n = Number(q.show_first === undefined ? 4 : q.show_first);
    if (!Number.isInteger(n) || n < 1 || n > 24) return { error: 'Show at first: a number from 1 to 24.' };
    values.quick_responses = { enabled: q.enabled !== false, show_first: n, items };
  }
  if (!Object.keys(values).length) return { error: 'Nothing to save.' };
  return { values };
}

async function saveSettings(values, userId) {
  for (const [key, value] of Object.entries(values)) {
    await pool.query(
      `INSERT INTO app_settings (key, value, updated_by, updated_at) VALUES ($1, $2::jsonb, $3, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [key, JSON.stringify(value), userId]);
  }
  cache = null;
}

module.exports = { DEFAULTS, getSettings, validateSettings, saveSettings };
