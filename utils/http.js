// Speed and safety for the API, with NO extra packages (nothing new for the host to install):
//  compress      gzip for answers over 1 KB (lists and reports get about 5x smaller; the biggest win on a mobile signal)
//  securityHeaders  the standard protective headers
//  rateLimit     a simple per-address limiter (in memory; fine for one server) so one bad actor or a stuck app cannot hammer the system
//  requestLog    a request id on every answer, and a one-line log for slow (over 800 ms) or failed requests, so problems can be found
//  corsFromEnv   which web addresses may call the API: set CORS_ORIGINS="https://a.netlify.app,https://b.netlify.app" (unset = anyone, as before)
const zlib = require('zlib');
const crypto = require('crypto');

function compress(req, res, next) {
  if (!/\bgzip\b/.test(req.headers['accept-encoding'] || '')) return next();
  const plain = res.json.bind(res);
  res.json = (body) => {
    const text = JSON.stringify(body === undefined ? null : body);
    if (text.length < 1024) return plain(body);
    zlib.gzip(Buffer.from(text), (err, out) => {
      if (err) return plain(body);
      res.set({ 'Content-Encoding': 'gzip', 'Content-Type': 'application/json; charset=utf-8', Vary: 'Accept-Encoding' });
      res.send(out);
    });
    return res;
  };
  next();
}

function securityHeaders(req, res, next) {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Strict-Transport-Security': 'max-age=15552000; includeSubDomains',
    'Cross-Origin-Resource-Policy': 'cross-origin',
    'X-DNS-Prefetch-Control': 'off'
  });
  res.removeHeader('X-Powered-By');
  next();
}

function rateLimit({ windowMs, max, key, message }) {
  const hits = new Map();
  const timer = setInterval(() => { const now = Date.now(); for (const [k, v] of hits) if (v.resetAt <= now) hits.delete(k); }, Math.max(windowMs, 60000));
  if (timer.unref) timer.unref();
  return (req, res, next) => {
    const k = (key ? key(req) : req.ip) || 'unknown', now = Date.now();
    let h = hits.get(k);
    if (!h || h.resetAt <= now) { h = { count: 0, resetAt: now + windowMs }; hits.set(k, h); }
    h.count++;
    res.set('RateLimit-Remaining', String(Math.max(0, max - h.count)));
    if (h.count > max) {
      res.set('Retry-After', String(Math.ceil((h.resetAt - now) / 1000)));
      return res.status(429).json({ error: message || 'Too many requests. Please wait a moment and try again.' });
    }
    next();
  };
}

function requestLog(req, res, next) {
  const id = crypto.randomBytes(4).toString('hex'), t0 = Date.now();
  req.id = id; res.set('X-Request-Id', id);
  res.on('finish', () => {
    const ms = Date.now() - t0;
    if (ms > 800 || res.statusCode >= 500) {
      console.log(JSON.stringify({ id, method: req.method, path: (req.originalUrl || '').split('?')[0], status: res.statusCode, ms, user: req.user ? req.user.id : null }));
    }
  });
  next();
}

function corsOptionsFromEnv(env = process.env) {
  const allowed = String(env.CORS_ORIGINS || '').split(',').map(s => s.trim().replace(/\/$/, '')).filter(Boolean);
  return {
    origin: (origin, cb) => (!origin || !allowed.length || allowed.includes(origin.replace(/\/$/, '')) ? cb(null, true) : cb(null, false)),
    exposedHeaders: ['X-Request-Id', 'Retry-After']
  };
}

// the last safety net: an unexpected error becomes a clean answer with an id (the log has the details), never a stack trace
function errorHandler(err, req, res, next) {   // eslint-disable-line no-unused-vars
  console.error(JSON.stringify({ id: req.id, error: err && err.message, path: (req.originalUrl || '').split('?')[0] }));
  if (res.headersSent) return;
  const bad = err && (err.type === 'entity.too.large' || err.status === 413);
  res.status(bad ? 413 : 500).json({ error: bad ? 'That upload is too large.' : 'Something went wrong. Please try again.', request_id: req.id });
}

module.exports = { compress, securityHeaders, rateLimit, requestLog, corsOptionsFromEnv, errorHandler };
