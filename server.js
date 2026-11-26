require('dotenv').config();
const express = require('express');
const cors = require('cors');

const authRoutes = require('./routes/auth');
const doctorRoutes = require('./routes/doctors');
const chemistRoutes = require('./routes/chemists');
const visitRoutes = require('./routes/visits');
const nearbyRoutes = require('./routes/nearby');
const uploadRoutes = require('./routes/upload');
const productRoutes = require('./routes/products');
const linkRoutes = require('./routes/links');
const stockRoutes = require('./routes/stock');
const chemistPaymentRoutes = require('./routes/chemistPayments');
const adminRoutes = require('./routes/admin');
const geocodeRoutes = require('./routes/geocode');
const workdayRoutes = require('./routes/workday');
const clusterRoutes = require('./routes/clusters');
const sampleStockRoutes = require('./routes/sampleStock');
const settingsRoutes = require('./routes/settings');
const auditRoutes = require('./routes/audit');
const planRoutes = require('./routes/plan');
const targetRoutes = require('./routes/targets');
const reminderRoutes = require('./routes/reminders');
const wallRoutes = require('./routes/wall');
const { auditMiddleware } = require('./utils/audit');
const { compress, securityHeaders, rateLimit, requestLog, corsOptionsFromEnv, errorHandler } = require('./utils/http');
const dataHealthRoutes = require('./routes/dataHealth');
const userRoutes = require('./routes/users');
const reportRoutes = require('./routes/reports');
const commissionRoutes = require('./routes/commission');
const calendarRoutes = require('./routes/calendar');

const app = express();
app.set('trust proxy', 1);                          // the host's proxy: so every client's real address is seen (rate limits, logs)
app.use(requestLog);
app.use(securityHeaders);
app.use(cors(corsOptionsFromEnv()));
app.use(compress);
app.use(express.json({ limit: '5mb' }));
// brakes: a stuck app or a guesser cannot flood the system (the limits are far above normal use: 20 MRs ~ 300 calls a day)
app.use('/api/auth/login', rateLimit({ windowMs: 15 * 60000, max: 40, message: 'Too many sign-in attempts. Please wait a few minutes.' }));
app.use('/api/upload', rateLimit({ windowMs: 10 * 60000, max: 300 }));
app.use('/api', rateLimit({ windowMs: 60000, max: 900 }));

app.use('/api', auditMiddleware);   // the audit log: who changed or deleted what (see utils/audit.js)

// Health check. It also says whether the database has everything this version needs, so a missed upgrade shows up as a clear message
// (the ZMC shows a red banner) instead of a screen that just says "Fetch failed".
const NEEDS = {
  tables: ['app_settings', 'audit_log', 'call_plan', 'mr_targets', 'mr_sample_issues', 'chemist_stock_events', 'daily_messages', 'visit_reminders', 'wall_tasks', 'push_subscriptions', 'push_log'],
  columns: [['visits', 'distance_m'], ['visits', 'location_status'], ['visits', 'client_request_id'], ['users', 'selfie_mandatory'], ['doctors', 'owner_id'], ['chemists', 'owner_id'], ['doctors', 'commission_type'], ['chemists', 'is_dummy'], ['visits', 'is_manager_call']]
};
let schemaCache = null, schemaAt = 0;
async function schemaStatus() {
  if (schemaCache && Date.now() - schemaAt < 60000) return schemaCache;
  const pool = require('./db/pool');
  const [t, c] = await Promise.all([
    pool.query(`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name = ANY($1)`, [NEEDS.tables]),
    pool.query(`SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ANY($1)`, [[...new Set(NEEDS.columns.map(x => x[0]))]])
  ]);
  const haveT = new Set(t.rows.map(r => r.table_name)), haveC = new Set(c.rows.map(r => `${r.table_name}.${r.column_name}`));
  const missing = [...NEEDS.tables.filter(x => !haveT.has(x)), ...NEEDS.columns.filter(([a, b]) => !haveC.has(`${a}.${b}`)).map(([a, b]) => `${a}.${b}`)];
  schemaCache = { ok: missing.length === 0, missing, upgrade: missing.length ? 'Run the latest UPGRADE script from backend/db in the Neon SQL Editor' : null };
  schemaAt = Date.now();
  return schemaCache;
}
app.get('/api/health', async (req, res) => {
  try { res.json({ status: 'ok', version: require('./package.json').version, env: process.env.APP_ENV || 'production', schema: await schemaStatus() }); }
  catch (e) { res.json({ status: 'ok', version: require('./package.json').version, schema: { ok: null, missing: [], upgrade: null } }); }   // the server is up even if the check itself could not run
});

app.use('/api/auth', authRoutes);
app.use('/api/doctors', doctorRoutes);
app.use('/api/chemists', chemistRoutes);
app.use('/api/chemists', stockRoutes); // adds GET/POST /api/chemists/:id/stock*
app.use('/api/chemists', chemistPaymentRoutes); // adds /api/chemists/:id/payments*
app.use('/api/visits', visitRoutes);
app.use('/api/nearby', nearbyRoutes);
app.use('/api/upload', uploadRoutes);
app.use('/api/products', productRoutes);
app.use('/api/links', linkRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/geocode', geocodeRoutes);
app.use('/api/workday', workdayRoutes);
app.use('/api/clusters', clusterRoutes);
app.use('/api/sample-stock', sampleStockRoutes);
app.use('/api/settings', settingsRoutes);
app.use('/api/audit', auditRoutes);
app.use('/api/plan', planRoutes);
app.use('/api/targets', targetRoutes);
app.use('/api/reminders', reminderRoutes);
app.use('/api/data-health', dataHealthRoutes);
app.use('/api/wall', wallRoutes);
app.use('/api/users', userRoutes);
app.use('/api/reports', reportRoutes);
app.use('/api/commission', commissionRoutes);
app.use('/api/team', require('./routes/team'));
app.use('/api/calendar', calendarRoutes);
app.use('/api/push', require('./routes/push'));

const PORT = process.env.PORT || 4000;
app.use(errorHandler);
process.on('unhandledRejection', (e) => console.error(JSON.stringify({ unhandledRejection: e && e.message })));

// Small additions this version needs. Each is safe to repeat: the 'met' answer column, the log of doctors converted to RX, and the new target type.
const STARTUP_SQL = [
  'ALTER TABLE call_plan ADD COLUMN IF NOT EXISTS assigned_by INTEGER REFERENCES users(id)',
  'ALTER TABLE call_plan ADD COLUMN IF NOT EXISTS handed_from INTEGER REFERENCES users(id)',
  'ALTER TABLE work_days ADD COLUMN IF NOT EXISTS checklist JSONB',
  'ALTER TABLE visits ADD COLUMN IF NOT EXISTS meet_status VARCHAR(10)',
  `CREATE TABLE IF NOT EXISTS doctor_conversions (
     id SERIAL PRIMARY KEY, doctor_id INTEGER NOT NULL REFERENCES doctors(id) ON DELETE CASCADE, user_id INTEGER REFERENCES users(id),
     changed_by INTEGER REFERENCES users(id), from_status VARCHAR(12), converted_at TIMESTAMPTZ NOT NULL DEFAULT now())`,
  'CREATE INDEX IF NOT EXISTS idx_doctor_conversions_user ON doctor_conversions (user_id, converted_at)',
  `DO $$ BEGIN
     IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'mr_targets')
        AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'mr_targets_metric_check' AND pg_get_constraintdef(oid) LIKE '%rx_conversions%') THEN
       ALTER TABLE mr_targets DROP CONSTRAINT IF EXISTS mr_targets_metric_check;
       ALTER TABLE mr_targets ADD CONSTRAINT mr_targets_metric_check CHECK (metric IN ('calls','doctor_calls','chemist_calls','unique_doctors','new_doctors','rx_conversions'));
     END IF; END $$`
];
STARTUP_SQL.reduce((p, sql) => p.then(() => require('./db/pool').query(sql)).catch((e) => console.error('startup check failed:', e.message)), Promise.resolve())
  .finally(() => app.listen(PORT, () => console.log(`Zivanta tracker API listening on port ${PORT}`)));
