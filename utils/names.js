// "Dr." is never doubled: "Dr. Dr Anil", "dr.anil", "DR  Anil" all become "Dr. Anil".
// addPrefix: put "Dr." in front when the name has none (used when a doctor is created).
// Returns '' when nothing but the prefix was typed.
function normalizeDoctorName(raw, { addPrefix = false } = {}) {
  const s = String(raw === undefined || raw === null ? '' : raw).replace(/\s+/g, ' ').trim();
  const m = s.match(/^(?:dr\b\.?\s*)+/i);
  const rest = (m ? s.slice(m[0].length) : s).trim();
  if (!rest) return '';
  return m || addPrefix ? `Dr. ${rest}` : rest;
}
module.exports = { normalizeDoctorName };
