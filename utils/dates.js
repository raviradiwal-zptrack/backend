// A real calendar date written 2026-10-16. Rejects things like 2026-13-40 (which would otherwise make
// JavaScript throw) and 2026-02-30 (which would silently roll over to March).
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
function validDate(s) {
  if (typeof s !== 'string' || !DATE_RE.test(s)) return false;
  const d = new Date(s + 'T00:00:00Z');
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}
const istToday = () => new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
module.exports = { validDate, istToday, DATE_RE };
