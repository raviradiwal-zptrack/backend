// Comparing names for "is this the same doctor / chemist?": ignore capitals, spaces, dots and other punctuation.
//   "Dr. Rahul Dasu Ingle"  ==  "dr rahul dasu ingle"  ==  "DR.RAHUL DASU INGLE"
const nameKey = (s) => String(s == null ? '' : s).toLowerCase().replace(/[^a-z0-9]/g, '');
const nameKeySql = (expr) => `lower(regexp_replace(${expr}, '[^A-Za-z0-9]', '', 'g'))`;
const lowerTrim = (s) => String(s == null ? '' : s).trim().toLowerCase();
module.exports = { nameKey, nameKeySql, lowerTrim };
