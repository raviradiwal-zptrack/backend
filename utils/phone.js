// An optional Indian mobile number. Accepts "98220 12345", "+91 98220-12345", "09822012345", "919822012345".
// Returns { value } (10 digits, or null for a blank) or { error }.
function normalizeIndianMobile(v) {
  if (v === undefined || v === null || String(v).trim() === '') return { value: null };
  let d = String(v).trim().replace(/[\s\-().]/g, '');
  if (/^\+91/.test(d)) d = d.slice(3);
  else if (/^0091/.test(d)) d = d.slice(4);
  else if (/^91\d{10}$/.test(d)) d = d.slice(2);
  else if (/^0\d{10}$/.test(d)) d = d.slice(1);
  if (!/^[6-9]\d{9}$/.test(d)) return { error: 'Enter a valid 10-digit Indian mobile number (starting with 6, 7, 8 or 9).' };
  return { value: d };
}
// A NEW doctor / chemist needs a mobile number (an existing record with a blank number can still be edited). Returns { value } or { error }.
function requireIndianMobile(v) {
  const m = normalizeIndianMobile(v);
  if (m.error) return m;
  return m.value ? m : { error: 'Mobile number is required.' };
}
module.exports = { normalizeIndianMobile, requireIndianMobile };
