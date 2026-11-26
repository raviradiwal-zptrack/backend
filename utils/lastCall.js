// A "CALL" on a doctor or chemist = ANY entry about them: a comment, samples, a gift (and, for a chemist, a stock count).
// Several entries about the same doctor are ONE call when they fall on the same day. These fragments give the list pages and the
// profile facts one shared definition, so "last call" means the same thing everywhere.
const callSource = (type, a) => (type === 'doctor'
  ? `SELECT v.visited_at AS at, v.user_id FROM visits v WHERE v.entity_type = 'doctor' AND v.entity_id = ${a}.id`
  : `SELECT v.visited_at AS at, v.user_id FROM visits v WHERE v.entity_type = 'chemist' AND v.entity_id = ${a}.id
     UNION ALL SELECT e.created_at, e.user_id FROM chemist_stock_events e WHERE e.chemist_id = ${a}.id AND e.kind = 'count'`);

// last_call_at (the latest entry of any kind) and last_call_by (the team member who made it)
const lastCallSql = (type, a) => `(SELECT x.at FROM (${callSource(type, a)}) x ORDER BY x.at DESC LIMIT 1) AS last_call_at,
    (SELECT u.full_name FROM (${callSource(type, a)}) x JOIN users u ON u.id = x.user_id ORDER BY x.at DESC LIMIT 1) AS last_call_by`;
module.exports = { callSource, lastCallSql };
