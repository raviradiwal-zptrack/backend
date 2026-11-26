// The visit facts shown on a doctor's / chemist's page (MR app and portal): when the last visit was, how many days ago, and how many visits
// in the last 30 / 60 / 90 days. A visit is a CALL: any entry about the doctor / chemist (comment, samples, gift; for a chemist also a stock count),
// and several entries on one day are ONE visit. Days are counted in Indian time.
const { callSource } = require('./lastCall');
const TZ = "'Asia/Kolkata'";
const visitStatsSql = (type, a) => {
  const src = `FROM (${callSource(type, a)}) v`;
  const within = (n) => `(SELECT COUNT(DISTINCT (v.at AT TIME ZONE ${TZ})::date)::int ${src} WHERE (v.at AT TIME ZONE ${TZ})::date > (now() AT TIME ZONE ${TZ})::date - ${n}) AS visits_${n}`;
  return `(SELECT MAX(v.at) ${src}) AS last_visit_at,
    (SELECT ((now() AT TIME ZONE ${TZ})::date - (MAX(v.at) AT TIME ZONE ${TZ})::date)::int ${src}) AS days_since_visit,
    ${within(30)}, ${within(60)}, ${within(90)}`;
};
module.exports = { visitStatsSql };
