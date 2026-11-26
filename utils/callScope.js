const { validDate, istToday } = require('./dates');

// Which doctors / chemists the MR app's Home screen lists: the ones that were CALLED in a period.
//  - An MR always gets THEIR OWN calls of TODAY (nothing the app sends can widen that).
//  - The Admin and Super Users get everyone's calls, or one MR's (mr_id), for a date range (visit_from .. visit_to; default today).
// Returns { clause, extra }: `clause` goes in the WHERE; `extra` adds "called_by" (the MR names) and "call_count"
// (one call per MR per day, whatever the number of comments) to each row for staff.
// It pushes its own values onto `params`, so nothing is pasted into the SQL.
function callScope(req, entityType, alias, params) {
  const q = req.query || {};
  const staff = !!req.user && ['admin', 'super'].includes(req.user.role);
  const day = `(v.visited_at AT TIME ZONE 'Asia/Kolkata')::date`;
  let who = '', from, to;
  if (!staff) {
    params.push(req.user.id); who = `AND v.user_id = $${params.length}`;
    from = to = istToday();
  } else {
    if (/^\d+$/.test(String(q.mr_id || ''))) { params.push(Number(q.mr_id)); who = `AND v.user_id = $${params.length}`; }
    from = validDate(q.visit_from) ? q.visit_from : istToday();
    to = validDate(q.visit_to) ? q.visit_to : from;
    if (to < from) [from, to] = [to, from];
  }
  params.push(from); const pf = params.length;
  params.push(to); const pt = params.length;
  const scope = `v.entity_type = '${entityType}' ${who} AND ${day} BETWEEN $${pf}::date AND $${pt}::date`;
  return {
    clause: `${alias}.id IN (SELECT v.entity_id FROM visits v WHERE ${scope})`,
    extra: staff
      ? `, (SELECT string_agg(DISTINCT u.full_name, ', ') FROM visits v JOIN users u ON u.id = v.user_id WHERE v.entity_id = ${alias}.id AND ${scope}) AS called_by,
         (SELECT COUNT(DISTINCT (v.user_id, ${day})) FROM visits v WHERE v.entity_id = ${alias}.id AND ${scope})::int AS call_count`
      : ''
  };
}

module.exports = { callScope };
