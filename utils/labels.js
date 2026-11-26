// The name every list, search and report shows for a doctor:
//   "Dr. Anil Deshpande - Sahyadri Hospital"   (just the name if no clinic is set)
// `a` is the table alias used in the query.
const doctorLabel = (a = 'd') =>
  `(CASE WHEN COALESCE(${a}.hospital_name, '') <> '' THEN ${a}.name || ' - ' || ${a}.hospital_name ELSE ${a}.name END)`;

// "Deshmukh Medical Store - Dr. Anil Deshpande": the store first, then the doctor it is linked to
// (the first one linked, if there are several). Either one alone is shown without a stray " - ".
const chemistLabel = (a = 'c') =>
  `(COALESCE(NULLIF(CONCAT_WS(' - ', NULLIF(btrim(${a}.store_name), ''),
     (SELECT NULLIF(btrim(dd.name), '') FROM doctor_chemist_links dl JOIN doctors dd ON dd.id = dl.doctor_id
       WHERE dl.chemist_id = ${a}.id AND dd.flagged_invalid IS NOT TRUE ORDER BY dl.created_at, dl.id LIMIT 1)), ''), ${a}.chemist_name))`;

// The OWNER of a doctor / chemist: the person an Admin chose in the portal, otherwise the MR who ADDED it.
// (created_by is filled in when the record is created and never changes; owner_id is the Admin's choice.)
// Every list, report, task and reminder asks for the owner through THESE helpers, so a change of owner shows everywhere at once.
const ownerIdOf = (a) => `COALESCE(${a}.owner_id, ${a}.created_by)`;
const doctorOwner = (a = 'd') => `(SELECT uo.full_name FROM users uo WHERE uo.id = ${ownerIdOf(a)})`;
const chemistOwner = (a = 'c') => `(SELECT uo.full_name FROM users uo WHERE uo.id = ${ownerIdOf(a)})`;

module.exports = { doctorLabel, chemistLabel, doctorOwner, chemistOwner, ownerIdOf };
