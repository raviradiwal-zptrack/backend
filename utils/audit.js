const pool = require('../db/pool');

// The AUDIT LOG: who changed or deleted what, and when. It watches the state-changing requests below and records one line each
// AFTER the request has succeeded. It can never slow down or break a request: a failure to write the log is only printed.
// Everyday MR work (comments, samples, stock counts, payments received) is not logged here, because it already has its own history.
const SENSITIVE = /pass|token|secret|hash/i;
const clip = (v) => (typeof v === 'string' ? v.slice(0, 200) : v);

const LABELS = {
  doctor: 'SELECT name AS label FROM doctors WHERE id = $1',
  chemist: 'SELECT store_name AS label FROM chemists WHERE id = $1',
  user: 'SELECT full_name AS label FROM users WHERE id = $1',
  cluster: 'SELECT name AS label FROM clusters WHERE id = $1',
  product: 'SELECT name AS label FROM products WHERE id = $1',
  visit: `SELECT (CASE WHEN v.entity_type = 'doctor' THEN (SELECT name FROM doctors WHERE id = v.entity_id) ELSE (SELECT store_name FROM chemists WHERE id = v.entity_id) END)
                 || ' (' || v.category || ' by ' || u.full_name || ', ' || to_char(v.visited_at AT TIME ZONE 'Asia/Kolkata', 'DD Mon YYYY HH24:MI') || ')' AS label
            FROM visits v JOIN users u ON u.id = v.user_id WHERE v.id = $1`,
  commission: `SELECT d.name || ' - Rs ' || cp.amount || ' on ' || cp.payment_date AS label FROM doctor_commission_payments cp JOIN doctors d ON d.id = cp.doctor_id WHERE cp.id = $1`,
  chem_payment: `SELECT c.store_name || ' - Rs ' || p.amount || ' on ' || p.payment_date AS label FROM chemist_payments p JOIN chemists c ON c.id = p.chemist_id WHERE p.id = $1`,
  sample_issue: `SELECT u.full_name || ' - ' || pr.name || ' x ' || i.quantity || ' (' || i.kind || ')' AS label FROM mr_sample_issues i JOIN users u ON u.id = i.user_id JOIN products pr ON pr.id = i.product_id WHERE i.id = $1`
};

const R = (m, re, action, type, text, extra = {}) => ({ m, re, action, type, text, label: extra.label === undefined ? type : extra.label, idGroup: extra.idGroup || 1, when: extra.when });
const RULES = [
  R('PUT', /^\/api\/doctors\/(\d+)$/, 'doctor.edit', 'doctor', 'Edited doctor'),
  R('DELETE', /^\/api\/doctors\/(\d+)$/, 'doctor.delete', 'doctor', 'Deleted doctor'),
  R('POST', /^\/api\/doctors\/(\d+)\/owner$/, 'doctor.owner', 'doctor', 'Changed the owner of doctor'),
  R('POST', /^\/api\/chemists\/(\d+)\/owner$/, 'chemist.owner', 'chemist', 'Changed the owner of chemist'),
  R('POST', /^\/api\/doctors\/(\d+)\/flag$/, 'doctor.flag', 'doctor', 'Flagged doctor'),
  R('POST', /^\/api\/doctors\/(\d+)\/unflag$/, 'doctor.unflag', 'doctor', 'Removed the flag on doctor'),
  R('PUT', /^\/api\/doctors\/(\d+)\/products\/\d+$/, 'doctor.products', 'doctor', 'Changed a prescribed product of doctor'),
  R('DELETE', /^\/api\/doctors\/(\d+)\/products\/\d+$/, 'doctor.products', 'doctor', 'Removed a prescribed product of doctor'),
  R('PUT', /^\/api\/chemists\/(\d+)$/, 'chemist.edit', 'chemist', 'Edited chemist'),
  R('DELETE', /^\/api\/chemists\/(\d+)$/, 'chemist.delete', 'chemist', 'Deleted chemist'),
  R('POST', /^\/api\/chemists\/(\d+)\/flag$/, 'chemist.flag', 'chemist', 'Flagged chemist'),
  R('POST', /^\/api\/chemists\/(\d+)\/unflag$/, 'chemist.unflag', 'chemist', 'Removed the flag on chemist'),
  R('DELETE', /^\/api\/visits\/(\d+)$/, 'comment.delete', 'visit', 'Deleted a comment:'),
  // commission payments (two URL families, one record)
  R('POST', /^\/api\/commission$/, 'commission.add', 'commission', 'Logged a commission payment', { label: null }),
  R('PUT', /^\/api\/commission\/(\d+)$/, 'commission.edit', 'commission', 'Edited commission payment'),
  R('DELETE', /^\/api\/commission\/(\d+)$/, 'commission.delete', 'commission', 'Deleted commission payment'),
  R('POST', /^\/api\/doctors\/(\d+)\/commission-payments$/, 'commission.add', 'doctor', 'Logged a commission payment for doctor'),
  R('PUT', /^\/api\/doctors\/\d+\/commission-payments\/(\d+)$/, 'commission.edit', 'commission', 'Edited commission payment'),
  R('DELETE', /^\/api\/doctors\/\d+\/commission-payments\/(\d+)$/, 'commission.delete', 'commission', 'Deleted commission payment'),
  R('PUT', /^\/api\/chemists\/\d+\/payments\/(\d+)$/, 'chemist_payment.edit', 'chem_payment', 'Edited payment received'),
  R('DELETE', /^\/api\/chemists\/\d+\/payments\/(\d+)$/, 'chemist_payment.delete', 'chem_payment', 'Deleted payment received'),
  // people, samples, stock, setup
  R('POST', /^\/api\/users$/, 'user.create', 'user', 'Created a user', { label: null }),
  R('PUT', /^\/api\/users\/(\d+)$/, 'user.edit', 'user', 'Changed user'),
  R('POST', /^\/api\/users\/(\d+)\/reset-password$/, 'user.password', 'user', 'Reset the password of'),
  R('POST', /^\/api\/sample-stock\/issue$/, 'sample_stock.issue', 'sample_issue', 'Recorded samples for an MR', { label: null }),
  R('DELETE', /^\/api\/sample-stock\/issues\/(\d+)$/, 'sample_stock.delete', 'sample_issue', 'Deleted a sample entry'),
  R('POST', /^\/api\/chemists\/(\d+)\/stock\/batch$/, 'stock.delivery', 'chemist', 'Recorded delivered stock for chemist', { when: (req) => req.body && req.body.entry_type === 'supply' }),
  R('POST', /^\/api\/chemists\/(\d+)\/stock$/, 'stock.delivery', 'chemist', 'Recorded delivered stock for chemist', { when: (req) => req.body && req.body.entry_type === 'supply' }),
  R('POST', /^\/api\/clusters$/, 'cluster.create', 'cluster', 'Added a working cluster', { label: null }),
  R('PUT', /^\/api\/clusters\/(\d+)$/, 'cluster.edit', 'cluster', 'Changed working cluster'),
  R('DELETE', /^\/api\/clusters\/(\d+)$/, 'cluster.delete', 'cluster', 'Deleted working cluster'),
  R('POST', /^\/api\/products$/, 'product.create', 'product', 'Added a product', { label: null }),
  R('POST', /^\/api\/products\/bulk$/, 'product.create', 'product', 'Added products in bulk', { label: null }),
  R('PUT', /^\/api\/products\/(\d+)$/, 'product.edit', 'product', 'Changed product'),
  R('DELETE', /^\/api\/products\/(\d+)$/, 'product.delete', 'product', 'Deleted product'),
  R('POST', /^\/api\/calendar\/days$/, 'calendar.mark', null, 'Marked calendar days', { label: null }),
  R('POST', /^\/api\/calendar\/days\/clear$/, 'calendar.clear', null, 'Cleared calendar days', { label: null }),
  R('DELETE', /^\/api\/calendar\/days\/(\d+)$/, 'calendar.delete', null, 'Removed a calendar day', { label: null }),
  R('PUT', /^\/api\/settings$/, 'settings.change', null, 'Changed the settings', { label: null }),
  R('POST', /^\/api\/data-health\/localities\/fix$/, 'data.locality_fix', null, 'Corrected a locality on doctors and chemists', { label: null }),
  R('PUT', /^\/api\/wall\/message$/, 'wall.message', null, 'Published the message for the Wall', { label: null }),
  R('PUT', /^\/api\/wall\/reminders\/(\d+)$/, 'reminder.assign', null, 'Gave a reminder to another team member', { label: null, when: (req) => !!req.body && req.body.user_id !== undefined }),
  R('POST', /^\/api\/wall\/tasks\/bulk$/, 'wall.tasks_assign', null, 'Gave pasted tasks to an MR', { label: null }),
  R('DELETE', /^\/api\/wall\/tasks\/(\d+)$/, 'wall.task_delete', null, 'Deleted a Wall task', { label: null }),
  R('PUT', /^\/api\/wall\/tasks\/(\d+)$/, 'wall.task_reassign', null, 'Changed or reassigned a Wall task', { label: null, when: (req) => !!req.body && (req.body.user_id !== undefined || req.body.title !== undefined) }),
  R('PUT', /^\/api\/targets$/, 'targets.set', null, 'Set monthly targets', { label: null }),
  R('POST', /^\/api\/targets\/copy$/, 'targets.copy', null, 'Copied monthly targets', { label: null })
];

function snapshot(body) {
  const out = {};
  for (const [k, v] of Object.entries(body && typeof body === 'object' ? body : {})) {
    if (SENSITIVE.test(k)) { out[k] = '(hidden)'; continue; }
    out[k] = Array.isArray(v) ? `${v.length} item${v.length === 1 ? '' : 's'}` : (v && typeof v === 'object') ? '(details)' : clip(v);
  }
  return out;
}

async function labelFor(kind, id) {
  const sql = LABELS[kind];
  if (!sql || !id) return null;
  const r = await pool.query(sql, [id]);
  return r.rows[0] ? r.rows[0].label : null;
}

async function record(req, rule, id, label, snap) {
  try {
    const u = req.user || {};
    const changed = Object.keys(snap).filter(k => !SENSITIVE.test(k));
    let summary = label ? `${rule.text} ${label}` : rule.text;
    if (/\.edit$|settings|targets|\.products$/.test(rule.action) && changed.length) summary += ` (${changed.join(', ')})`;
    await pool.query(
      `INSERT INTO audit_log (user_id, user_name, role, action, entity_type, entity_id, summary, details) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb)`,
      [u.id || null, u.full_name || u.username || null, u.role || null, rule.action, rule.type, id || null, summary.slice(0, 500),
       JSON.stringify({ method: req.method, path: (req.originalUrl || '').split('?')[0], label: label || null, sent: snap })]);
  } catch (err) {
    console.error('audit log not written:', err.message);
  }
}

function auditMiddleware(req, res, next) {
  const path = (req.originalUrl || req.url || '').split('?')[0];
  const rule = RULES.find(r => r.m === req.method && r.re.test(path) && (!r.when || r.when(req)));
  if (!rule) return next();
  const m = path.match(rule.re), id = m && m[rule.idGroup] ? Number(m[rule.idGroup]) : null;
  const snap = snapshot(req.body);
  const go = (label) => {
    res.on('finish', () => {
      if (res.statusCode >= 400 || !req.user) return;                            // only what really happened, and only by a signed-in user
      let lbl = label;
      if (!lbl && req.method === 'POST' && rule.action === 'commission.add') lbl = null;
      record(req, rule, id, lbl, snap);
    });
    next();
  };
  // the name must be read BEFORE a delete removes it (only when the request carries a sign-in, so strangers cost nothing)
  if (rule.label && id && req.headers && req.headers.authorization) labelFor(rule.label, id).then(go, () => go(null));
  else go(null);
}

module.exports = { auditMiddleware, RULES, snapshot };
