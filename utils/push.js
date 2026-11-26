// Phone reminders (Web Push). The server makes its own signing keys the first time they are needed and keeps them in app_settings,
// so there is nothing to set up by hand. If the "web-push" package is not installed yet, every call says so clearly and nothing else breaks.
const crypto = require('crypto');
const pool = require('../db/pool');

let webpush = null, loadError = null;
try { webpush = require('web-push'); } catch (e) { loadError = e; }

let keys = null;
async function getKeys() {
  if (keys) return keys;
  const got = await pool.query(`SELECT value FROM app_settings WHERE key = 'vapid'`);
  if (got.rows[0] && got.rows[0].value && got.rows[0].value.publicKey) { keys = got.rows[0].value; return keys; }
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const pub = publicKey.export({ format: 'jwk' }), prv = privateKey.export({ format: 'jwk' });
  const raw = Buffer.concat([Buffer.from([4]), Buffer.from(pub.x, 'base64url'), Buffer.from(pub.y, 'base64url')]).toString('base64url');
  const made = { publicKey: raw, privateKey: prv.d };
  // two servers asking at once: the first one wins, both then read the same keys
  await pool.query(`INSERT INTO app_settings (key, value, updated_at) VALUES ('vapid', $1::jsonb, now()) ON CONFLICT (key) DO NOTHING`, [JSON.stringify(made)]);
  const again = await pool.query(`SELECT value FROM app_settings WHERE key = 'vapid'`);
  keys = again.rows[0].value;
  return keys;
}
const available = () => !!webpush;
const missingMessage = () => 'The reminder service is not installed on the server yet (the web-push package).';

async function publicKey() { return (await getKeys()).publicKey; }

// payload: { title, body, url?, tag? }. Returns { sent, failed }.
async function sendToUser(userId, payload) {
  if (!webpush) return { sent: 0, failed: 0, error: missingMessage() };
  const k = await getKeys();
  const { rows } = await pool.query('SELECT id, endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = $1', [userId]);
  let sent = 0, failed = 0;
  const subject = process.env.VAPID_SUBJECT || 'mailto:admin@zivanta.invalid';
  for (const s of rows) {
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, JSON.stringify(payload),
        { vapidDetails: { subject, publicKey: k.publicKey, privateKey: k.privateKey }, TTL: 6 * 3600 });
      sent++;
      pool.query('UPDATE push_subscriptions SET last_ok_at = now() WHERE id = $1', [s.id]).catch(() => {});
    } catch (e) {
      failed++;
      if (e && (e.statusCode === 404 || e.statusCode === 410)) pool.query('DELETE FROM push_subscriptions WHERE id = $1', [s.id]).catch(() => {});   // the phone removed it
      else console.error(JSON.stringify({ push_failed: e && e.message, status: e && e.statusCode }));
    }
  }
  return { sent, failed };
}
module.exports = { available, missingMessage, publicKey, sendToUser, loadError: () => loadError };
