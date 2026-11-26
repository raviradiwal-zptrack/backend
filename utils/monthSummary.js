// MONTH / DATE-RANGE SUMMARY per MR, for month-end pay and the WhatsApp message to the MR.
// Pure function (no database), so the rules are easy to read and test.
//
// Rules (Zivanta payroll policy):
//  - Working days = days in the period minus Sundays and declared holidays.
//  - A day WORKED = the MR pressed Start Day, or made at least one call (visit / samples / gift) that day.
//    A day the admin marked Leave or Leave without pay is not a worked day (the mark wins).
//  - Daily allowance (DA) is paid for each day worked. daMode 'all' = every worked day (also meeting / training / team bonding / other);
//    'field' = only field-work days (and days with calls but no Start Day).
//  - LWP (leave without pay) is deducted at base salary / working days, so we return lwp and working_days.
//  - Days that are still in the future are not counted as missed.
const BUCKETS = ['field_work', 'team_meeting', 'team_bonding', 'training', 'other'];
const dow = (d) => new Date(d + 'T00:00:00Z').getUTCDay();
const eachDay = (from, to) => { const out = []; for (let t = new Date(from + 'T00:00:00Z').getTime(), e = new Date(to + 'T00:00:00Z').getTime(); t <= e; t += 86400000) out.push(new Date(t).toISOString().slice(0, 10)); return out; };

function buildSummary({ from, to, today, users, work, calls, marks, daMode }) {
  const mode = daMode === 'field' ? 'field' : 'all';
  const days = eachDay(from, to);
  const workBy = new Map(work.map(w => [`${w.user_id}|${w.work_date}`, w]));
  const callBy = new Map(calls.map(c => [`${c.user_id}|${c.work_date}`, c]));
  const marksFor = (uid, d) => marks.filter(m => m.mark_date === d && (m.user_id === null || m.user_id === uid)).map(m => m.day_type);

  const rows = users.map(u => {
    const r = {
      user_id: u.id, full_name: u.full_name, role: u.role, calendar_days: days.length, sundays: 0, holidays: 0, working_days: 0,
      worked_days: 0, worked_on_working_days: 0, worked_on_off_days: 0, field_days: 0, meeting_days: 0, bonding_days: 0, training_days: 0, other_days: 0, calls_only_days: 0,
      paid_leave: 0, lwp: 0, not_marked: 0, da_days: 0, doctor_calls: 0, chemist_calls: 0,
      da_not_paid_dates: [], lwp_dates: [], leave_dates: [], not_marked_dates: [], conflict_dates: []
    };
    for (const d of days) {
      const sunday = dow(d) === 0, mk = marksFor(u.id, d), holiday = mk.includes('holiday'), leave = mk.includes('leave'), lwp = mk.includes('leave_unpaid');
      const off = sunday || holiday, working = !off, past = d <= today;
      const w = workBy.get(`${u.id}|${d}`), c = callBy.get(`${u.id}|${d}`);
      const nCalls = c ? (c.doctor_calls || 0) + (c.chemist_calls || 0) : 0;
      const raw = !!w || nCalls > 0;
      const blocked = leave || lwp;
      const worked = raw && !blocked;
      if (raw && blocked) r.conflict_dates.push(d);
      if (sunday) r.sundays++; else if (holiday) r.holidays++;
      if (working) r.working_days++;
      if (c) { r.doctor_calls += c.doctor_calls || 0; r.chemist_calls += c.chemist_calls || 0; }
      let bucket = null;
      if (worked) {
        r.worked_days++; if (working) r.worked_on_working_days++; else r.worked_on_off_days++;
        bucket = w ? (BUCKETS.includes(w.day_type) ? w.day_type : 'other') : 'field_work';      // old "office work" / "travel" days count as Other
        if (!w) r.calls_only_days++;
        if (bucket === 'field_work') r.field_days++; else if (bucket === 'team_meeting') r.meeting_days++; else if (bucket === 'team_bonding') r.bonding_days++; else if (bucket === 'training') r.training_days++; else r.other_days++;
      }
      const daOk = worked && (mode === 'all' || bucket === 'field_work');
      if (daOk) r.da_days++;
      if (working) {
        if (leave) { r.paid_leave++; r.leave_dates.push(d); }          // marked leave counts even if the date is still ahead (it is planned)
        else if (lwp) { r.lwp++; r.lwp_dates.push(d); }
        else if (past && !worked) { r.not_marked++; r.not_marked_dates.push(d); }
        if (past && !daOk) r.da_not_paid_dates.push(d);
      }
    }
    return r;
  });
  const sum = (k) => rows.reduce((n, r) => n + r[k], 0);
  const totals = {}; ['worked_days', 'field_days', 'meeting_days', 'bonding_days', 'training_days', 'other_days', 'paid_leave', 'lwp', 'not_marked', 'da_days', 'doctor_calls', 'chemist_calls'].forEach(k => { totals[k] = sum(k); });
  return { from, to, da_mode: mode, calendar_days: days.length, rows, totals };
}
module.exports = { buildSummary, eachDay };
