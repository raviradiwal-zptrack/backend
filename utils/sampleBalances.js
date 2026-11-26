// Samples held by each MR: issued - returned - given to doctors (samples logged on or after the first issue to that MR, per product).
const TZ = "'Asia/Kolkata'";
const BALANCES = `
  SELECT t.*, (t.issued - t.returned - t.given)::int AS balance FROM (
    SELECT iss.user_id, iss.product_id, iss.issued, iss.returned, iss.first_on::text AS first_on, iss.last_issue_on::text AS last_issue_on,
      COALESCE((SELECT SUM(vs.quantity) FROM visit_samples vs JOIN visits v ON v.id = vs.visit_id
                 WHERE v.user_id = iss.user_id AND vs.product_id = iss.product_id
                   AND (v.visited_at AT TIME ZONE ${TZ})::date >= iss.first_on), 0)::int AS given
    FROM (
      SELECT i.user_id, i.product_id,
             COALESCE(SUM(i.quantity) FILTER (WHERE i.kind = 'issue'), 0)::int AS issued,
             COALESCE(SUM(i.quantity) FILTER (WHERE i.kind = 'return'), 0)::int AS returned,
             MIN(i.issued_on) AS first_on, MAX(i.issued_on) FILTER (WHERE i.kind = 'issue') AS last_issue_on
      FROM mr_sample_issues i GROUP BY i.user_id, i.product_id
    ) iss
  ) t`;
module.exports = { BALANCES };
