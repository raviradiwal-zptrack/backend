// What kind of day it was. An MR picks one when they Start Day; the admin can
// also mark days on the calendar (holidays, leave, leave without pay and the non-field types).
// "Office work" and "Travel" are no longer offered, but days that were already saved with them keep their names (LEGACY_LABELS).
const DAY_TYPES = {
  field_work: 'Field work',
  team_meeting: 'Team meeting',
  team_bonding: 'Team bonding activity',
  training: 'Training',
  other: 'Other'
};
const LEGACY_LABELS = { office_work: 'Office work', travel: 'Travel' };
// Everything the admin can put on the calendar: the non-field types plus holiday, leave and leave without pay (LWP)
const MARK_TYPES = { holiday: 'Holiday', leave: 'Leave', leave_unpaid: 'Leave without pay', ...Object.fromEntries(Object.entries(DAY_TYPES).filter(([k]) => k !== 'field_work')) };
// Marks that need named MRs (never "everyone")
const PERSONAL_MARKS = ['leave', 'leave_unpaid'];

const isDayType = (v) => typeof v === 'string' && Object.prototype.hasOwnProperty.call(DAY_TYPES, v);
const isMarkType = (v) => typeof v === 'string' && Object.prototype.hasOwnProperty.call(MARK_TYPES, v);

module.exports = { DAY_TYPES, MARK_TYPES, LEGACY_LABELS, PERSONAL_MARKS, isDayType, isMarkType };
