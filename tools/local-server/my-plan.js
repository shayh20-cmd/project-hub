'use strict';
/* התכנון שלי, as the planning screen of המשימות שלי reads it — for the Claude connector (mcp.js).
   The plan is personal: /api/personal → prefs.plan, { "<project id>:<task id>" | "me:<task id>": { b, d } }.
   Same rules as mtpPlanOf, planEntryFor, attnBucketOf, updateDelayOf and weekEndOf in project_hub_01.html;
   test/my-plan.test.js runs both on the same tasks, so a change there without one here fails. */
const plusDays = (iso, n) => { const d = new Date(iso + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const daysBetween = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 864e5);
const weekEndOf = today => plusDays(today, 6 - new Date(today + 'T00:00:00Z').getUTCDay()); // Saturday

const SECTIONS = { today: 'היום', week: 'השבוע', later: 'בהמשך' };
const WHEN = { today: 'היום', tomorrow: 'מחר', week: 'השבוע', later: 'בהמשך', none: 'לא מתוכנן' };

/* where a task was placed: today (or an earlier day still open), this week, later — or nowhere */
function sectionOf(p, today) {
  if (!p) return null;
  if (p.b === 'back') return p.d <= today ? 'today' : 'later'; // להזכיר לי ב…: in היום again from its date
  if (p.b === 'later') return 'later';
  if (p.b === 'today' || p.d <= today) return 'today';
  return 'week';
}
/* the day it was planned for, when that day has passed and the task is still open (נדחה) */
const rolledOf = (p, today) => p && p.b !== 'later' && p.b !== 'back' && p.d < today ? p.d : null;
function entryFor(when, today) {
  switch (when) {
    case 'today': return { b: 'today', d: today };
    case 'tomorrow': return { b: 'tomorrow', d: plusDays(today, 1) };
    case 'week': return { b: 'week', d: weekEndOf(today) };
    case 'later': return { b: 'later', d: today };
    default: return null;
  }
}

/* updates in order: by date, a follow-up after the update that made it, else as entered */
const chrono = evs => (evs || []).map((e, i) => ({ e, i })).sort((a, b) => {
  const da = a.e.date || '', db = b.e.date || '';
  if (da !== db) return da < db ? -1 : 1;
  if (b.e.followOf && b.e.followOf === a.e.id) return -1;
  if (a.e.followOf && a.e.followOf === b.e.id) return 1;
  return a.i - b.i;
}).map(x => x.e);
/* days in the current update once they pass the project's limit, else null */
function updateDelay(events, threshold, today) {
  if (threshold == null || !(events || []).length) return null;
  const all = chrono(events), past = all.filter(e => (e.date || '') <= today);
  const cur = past[past.length - 1] || all[0];
  if (cur.status === 'approved') return null;
  const start = past.slice().reverse().find(e => e.countDays !== false) || all[all.length - 1];
  if (!start.date) return null;
  const end = cur.endDate && cur.endDate < today && cur.endDate >= (cur.date || '') ? cur.endDate : today;
  const days = daysBetween(start.date, end);
  return days > threshold ? days : null;
}
/* the דורש תשומת לב heading: late (באיחור), stuck (עדכון מתעכב), near (יעד קרוב) or none */
function pressureOf({ due, status, delay }, today) {
  if (due && due < today) return 'late';
  if (status === 'S' || delay != null) return 'stuck';
  return due && due <= weekEndOf(today) ? 'near' : null;
}
/* urgent / high by the priority's place in its own list */
function priorityLevel(id, list) {
  if (!id) return null;
  const at = list.findIndex(p => p.id === id), high = list.findIndex(p => p.id === 'high');
  if (id === 'urgent' || at >= 0 && (list[at].label || '').trim() === 'דחוף') return 'urgent';
  return at >= 0 && high >= 0 && at <= high ? 'high' : null;
}

module.exports = { SECTIONS, WHEN, sectionOf, rolledOf, entryFor, updateDelay, pressureOf, priorityLevel, daysBetween };
