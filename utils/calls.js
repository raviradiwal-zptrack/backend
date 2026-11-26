// The single definition of a CALL used everywhere (targets, plans, coverage, calendar, day summaries, reminders, the Wall):
// ANY entry about a doctor or chemist: a comment, samples or a gift. Several entries on one day are ONE call (queries count distinct days / records).
// (Chemist stock counts are also entries; they are added where the "last call" and the profile facts are worked out: see utils/lastCall.js.)
const CALL_CATEGORIES = ['visit', 'samples', 'gift'];
const CALL_IN = `('${CALL_CATEGORIES.join("', '")}')`;
module.exports = { CALL_CATEGORIES, CALL_IN };
