'use strict';
/* Project Hub as a Claude connector.

   Sign-in is OAuth 2.1 the way Claude expects it: Claude registers itself (dynamic client
   registration), sends the person to /oauth/authorize — which needs the same Microsoft
   session the page uses — and trades the code (PKCE) for a token. Every tool call then
   acts as that person, with that person's role and projects.

   /mcp speaks MCP over Streamable HTTP, answering each request with plain JSON (no
   streams, no sessions). The tools read and write the same JSON documents the page does,
   in one synchronous read-modify-write per change, so an open page merges the change on
   its next check like any colleague's save. */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const myPlan = require('./my-plan');
const TaskRules = require('../../task-rules');

const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const ACCESS_TTL = 12 * 3600 * 1000;
const REFRESH_TTL = 90 * 24 * 3600 * 1000;
const CODE_TTL = 5 * 60 * 1000;
const ATTACH_TTL = 30 * 60 * 1000;
const ATTACH_MAX_FILES = 20;
const PH01_ID = 'ph01';
const ROLE_RANK = { viewer: 0, editor: 1, admin: 2, superadmin: 3 };
const EV_STATUSES = {
  missing: 'חסר', progress: 'בעבודה', sent: 'נשלח', comments: 'יש הערות',
  update: 'עדכון', approved: 'מאושר'
};
// בהתייחסות was retired (the page turns stored ones into בעבודה); a document not yet re-saved may still hold it
const evLabel = k => EV_STATUSES[k === 'response' ? 'progress' : k] || k || '';
// the task status an update implies (the page's getMostRecentEventStatus)
const EV_TO_STATUS = { progress: 'I', sent: 'I', response: 'I', comments: 'R', approved: 'C', missing: 'N' };

const uid = () => Math.random().toString(36).slice(2, 9);
const todayISO = () => new Date().toISOString().slice(0, 10);
const plusDays = (iso, n) => { const d = new Date(iso + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
const rand = n => crypto.randomBytes(n).toString('base64url');
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/* Hebrew-tolerant matching: no niqqud or quote marks, one space, and a "bare" form
   without ו/י so כתיב מלא and חסר meet (תאום / תיאום). */
const norm = s => String(s || '').normalize('NFKC').replace(/[֑-ׇ]/g, '').replace(/["'״׳`]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
const bare = s => norm(s).replace(/[וי]/g, '');

class ToolError extends Error {}

module.exports = function createMcp(ctx) {
  const { DATA_DIR, STATIC_ROOT, SITE_MODE, APPS, PROJECTS_DIR, personalFileOf, readJson, readJsonOrNew = readJson, writeJsonAtomic, sendJson, readRequestBody, readRequestBuffer, saveAttachment } = ctx;
  const STORE_FILE = path.join(DATA_DIR, 'mcp_oauth.json');
  const REGISTRY = APPS['hub-projects'];

  /* ── the office as the page defines it: roster, default roles, built-in lists ── */
  let office = null;
  function officeData() {
    const file = path.join(STATIC_ROOT, 'project_hub_01.html');
    let st;
    try { st = fs.statSync(file); } catch (e) { throw new ToolError('Project Hub page not found on the server'); }
    if (office && office.mtime === st.mtimeMs) return office;
    const html = fs.readFileSync(file, 'utf8');
    const grab = re => {
      const m = html.match(re);
      if (!m) throw new ToolError('could not read ' + re.source.slice(6, 30) + ' from the page');
      return Function('"use strict";return (' + m[1] + ')')();
    };
    office = {
      mtime: st.mtimeMs,
      staff: grab(/const OFFICE_STAFF=(\[[\s\S]*?\]);/),
      roles: grab(/const DEFAULT_OFFICE_ROLES = (\{[\s\S]*?\});/),
      lists: {
        statuses: grab(/const STATUSES=(\[[\s\S]*?\]);/),
        priorities: grab(/const PRIORITIES=(\[[\s\S]*?\]);/),
        disciplines: grab(/const DISCIPLINES=(\[[\s\S]*?\]);/)
      }
    };
    return office;
  }

  /* ── who: a signed-in email (or, locally, the person at the machine) → staff, role ── */
  function identify(who, reg) {
    const off = officeData();
    // the page's roster plus the people a Super Admin added in Settings → Team (officeStaff)
    const roster = [...off.staff, ...(Array.isArray(reg.officeStaff) ? reg.officeStaff : []).filter(s => s && s.id && !off.staff.some(x => x.id === s.id))];
    const mail = (who.email || '').trim().toLowerCase();
    let staff = mail ? roster.find(s => (s.email || '').trim().toLowerCase() === mail) : null;
    if (!staff && !mail) staff = roster.find(s => s.name === who.name) || null;
    const id = staff ? staff.id : 'ext:' + mail;
    const prof = (reg.staffProfiles || {})[id];
    const profName = prof ? [prof.firstName, prof.lastName].map(x => (x || '').trim()).filter(Boolean).join(' ') : '';
    const name = profName || (staff ? staff.name : who.name || mail);
    const role = { ...off.roles, ...(reg.officeRoles || {}) }[id] || 'editor';
    return { id, name, email: mail || null, role };
  }

  /* ── which projects: the page's rule (shared or own, then team membership unless admin) ── */
  const fileOf = id => id === PH01_ID ? APPS['project-hub-01'] : path.join(PROJECTS_DIR, id + '.json');
  const readable = new Map(); // file → its size and time when it was last read whole
  function isReadable(file) {
    const st = fs.statSync(file), key = st.size + '-' + st.mtimeMs;
    if (readable.get(file) !== key) { readJson(file); readable.set(file, key); }
    return true;
  }
  function projectsFor(me, reg) {
    const ph = { id: PH01_ID, name: 'אולם ספורט לוד', code: 'PH01', color: '#2563EB', ...(reg.ph01 || {}) };
    const list = [ph, ...(reg.projects || []).filter(p => p.visibility === 'shared' || p.ownerId === me.id)];
    const admin = ROLE_RANK[me.role] >= ROLE_RANK.admin;
    return list.map(p => ({ id: p.id, name: p.name, code: p.code, file: fileOf(p.id) }))
      .filter(p => fs.existsSync(p.file))
      // one project whose file cannot be read must not stop the others from being listed
      .filter(p => { try { return admin ? isReadable(p.file) : (readJson(p.file).team || []).some(m => m.staffId === me.id); } catch (e) { return false; } });
  }
  // the page's memberAccess: my own team row with no access set counts as manager
  const managesProject = (doc, me) => (doc.team || []).some(m => m.staffId === me.id && (m.access || 'manager') === 'manager');
  function findProject(me, reg, ref) {
    const all = projectsFor(me, reg);
    if (!ref) throw new ToolError('Name the project (code, name or id). Available: ' + all.map(p => p.code + ' ' + p.name).join(' | '));
    const r = norm(ref);
    const exact = all.filter(p => p.id === ref || norm(p.code) === r || norm(p.name) === r);
    if (exact.length === 1) return exact[0];
    const loose = all.filter(p => bare(p.name).includes(bare(ref)) || bare(ref).includes(bare(p.code)) && bare(p.code).length >= 2);
    if (loose.length === 1) return loose[0];
    if (loose.length > 1) throw new ToolError(`"${ref}" matches more than one project: ` + loose.map(p => p.code + ' ' + p.name).join(' | ') + '. Ask which one.');
    throw new ToolError(`No project "${ref}" that you can open. Available: ` + all.map(p => p.code + ' ' + p.name).join(' | '));
  }

  /* ── a project's option lists: its own, else the office library's, in the project's order ── */
  function labelId(l) { let h = 7; for (const c of l) h = (h * 31 + c.charCodeAt(0)) >>> 0; return 'o' + h.toString(36); }
  function officeLists(reg) {
    const off = officeData();
    const fields = (reg.library && reg.library.fields) || [];
    const out = {};
    for (const [key, listKey] of [['__status', 'statuses'], ['__priority', 'priorities'], ['__discipline', 'disciplines']]) {
      const base = off.lists[listKey];
      const f = fields.find(x => x.builtinKey === key && (x.scope || 'office') === 'office');
      let next = f ? (f.options || []).map(o => typeof o === 'string' ? { id: labelId(o), label: o } : { id: o.id || (o.label ? labelId(o.label) : ''), label: o.label }).filter(o => o.label) : base;
      if (!next.length || listKey === 'statuses' && !base.every(b => next.some(n => n.id === b.id))) next = base;
      out[listKey] = next.map(o => ({ id: o.id, label: o.label }));
    }
    return out;
  }
  function projList(doc, key, reg) {
    if (doc[key]) return doc[key].map(o => ({ id: o.id, label: o.label }));
    const base = officeLists(reg)[key];
    const pref = doc.listPrefs && doc.listPrefs[key];
    if (!pref) return base;
    const hidden = new Set(pref.hidden || []);
    const ord = pref.order || [];
    return base.map((o, i) => ({ o: hidden.has(o.id) ? { ...o, hidden: true } : o, r: ord.indexOf(o.id) < 0 ? ord.length + i : ord.indexOf(o.id) }))
      .sort((a, b) => a.r - b.r).map(x => x.o);
  }
  function pickOption(list, ref, what) {
    if (ref == null || ref === '') return null;
    const r = norm(ref);
    const hit = list.find(o => norm(o.id) === r) || list.find(o => norm(o.label) === r) || list.find(o => bare(o.label) === bare(ref));
    if (!hit) throw new ToolError(`Unknown ${what} "${ref}". Options: ` + list.filter(o => !o.hidden).map(o => o.label).join(', '));
    return hit.id;
  }

  /* ── stages: the track › stage lists a task can live in ── */
  /* a פרויקט ניהול is Section › תת-Section › משימה: its lists are Sections, with no tracks over them and no default.
     A תת-Section is a group; the group marked direct holds the Section's own tasks and is never named. */
  const inSections = doc => ((doc && doc.projectMeta) || {}).layout === 'sections';
  function stagesOf(doc) {
    const sheets = doc.sheets || [];
    const out = [];
    if (inSections(doc)) return sheets.filter(s => s.type === 'list').map(s => ({ id: s.id, name: s.name, track: '', groups: (s.groups || []).filter(g => !g.direct).map(g => g.name), default: false }));
    const home = sheets.find(s => s.type === 'list' && s.track == null);
    for (const t of doc.tracks || []) {
      for (const id of t.stageOrder || []) {
        const s = sheets.find(x => x.id === id && x.type === 'list');
        if (s && !out.some(o => o.id === s.id)) out.push({ id: s.id, name: s.name, track: t.label, groups: (s.groups || []).map(g => g.name) });
      }
    }
    for (const s of sheets) if (s.type === 'list' && !out.some(o => o.id === s.id)) out.push({ id: s.id, name: s.name, track: s.track == null ? ((doc.tracks || []).find(t => t.id === 'ongoing') || {}).label || 'ניהול תכנון' : String(s.track), groups: (s.groups || []).map(g => g.name) });
    return out.map(o => ({ ...o, default: !!home && o.id === home.id }));
  }
  function findStage(doc, ref) {
    const all = stagesOf(doc);
    if (!ref) {
      const d = all.find(s => s.default) || all[0];
      if (!d) throw new ToolError('This project has no task lists');
      return d;
    }
    const byId = all.find(s => s.id === ref);
    if (byId) return byId;
    if (inSections(doc)) return findSection(all, ref);
    const parts = String(ref).split(/\s*[›>/|]\s*/).filter(Boolean);
    const stageRef = parts[parts.length - 1];
    const trackRef = parts.length > 1 ? parts[0] : null;
    let hits = all.filter(s => bare(s.name) === bare(stageRef) && (!trackRef || bare(s.track).includes(bare(trackRef))));
    if (!hits.length) hits = all.filter(s => bare(s.name).includes(bare(stageRef)) && (!trackRef || bare(s.track).includes(bare(trackRef))));
    if (hits.length === 1) return hits[0];
    const list = all.map(s => s.track + ' › ' + s.name).join(' | ');
    if (hits.length > 1) throw new ToolError(`Stage "${ref}" is ambiguous; give it as "track › stage". Stages: ` + list);
    throw new ToolError(`No stage "${ref}". Stages: ` + list);
  }

  // "REVIT" or "REVIT › משפחות"; the group comes back as groupRef. A Section's whole name wins, so one with a "/" in it is found too.
  function findSection(all, ref) {
    const exact = all.find(s => bare(s.name) === bare(ref));
    if (exact) return exact;
    const [name, ...rest] = String(ref).split(/\s*[›>|]\s*/).filter(Boolean);
    let hits = all.filter(s => bare(s.name) === bare(name));
    if (!hits.length) hits = all.filter(s => bare(s.name).includes(bare(name)));
    if (hits.length === 1) return rest.length ? { ...hits[0], groupRef: rest.join(' › ') } : hits[0];
    throw new ToolError(`${hits.length ? 'More than one' : 'No'} Section "${ref}". Sections: ` + all.map(s => s.name).join(' | '));
  }

  /* ── people on the project's team ── */
  function teamOf(doc) {
    const staff = officeData().staff;
    return (doc.team || []).filter(m => m.staffId).map(m => {
      const s = staff.find(x => x.id === m.staffId);
      return { id: m.staffId, name: (s && s.name) || m.name || m.staffId, role: m.role || (s && s.role) || '' };
    });
  }
  /* The project's consultants and planners: the register's (kept by the page in filing.json under the register project)
     and, for a project not linked to the register, its own (doc.localConsultants). */
  function contactsOf(doc) {
    const out = [], seen = new Set();
    const add = (name, role, firm) => { name = String(name || '').trim(); if (!name || seen.has(name)) return; seen.add(name); out.push({ name, role: role || '', firm: firm || '' }); };
    if (doc.registerProjectId) {
      try {
        const st = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'filing.json'), 'utf8'));
        const c = st && st.contacts && st.contacts[doc.registerProjectId];
        (c && Array.isArray(c.list) ? c.list : []).forEach(x => add(x.name, x.role, x.firm));
      } catch (e) { /* no filing store yet */ }
    }
    (doc.localConsultants || []).forEach(r => (r.contacts || []).forEach(ct => add(ct.name, r.discipline || r.firm, r.firm)));
    return out;
  }
  /* A participant's tag: who the line "as written" stands for — a team member or contact (person) or a discipline.
     null when the reference matches nothing (left open for the user in the page). */
  function participantTag(doc, reg, ref) {
    const r = bare(ref || '');
    if (!r) return null;
    const people = [...teamOf(doc).map(m => ({ name: m.name })), ...contactsOf(doc)];
    const person = people.find(x => bare(x.name) === r) || (people.filter(x => bare(x.name).includes(r)).length === 1 && people.find(x => bare(x.name).includes(r)));
    if (person) return { kind: 'person', id: person.name, label: person.name };
    let full = {};
    try { full = execLogic().fullNames || {}; } catch (e) { /* no page: codes and labels only */ }
    const discs = projList(doc, 'disciplines', reg).filter(d => !d.hidden).map(d => ({ id: d.id, label: full[d.id] || d.label, code: d.label }));
    const d = discs.find(x => [x.id, x.label, x.code].some(v => bare(v || '') === r));
    if (d) return { kind: 'discipline', id: d.id, label: d.label };
    // a tag the user made earlier for someone outside the lists
    const was = [...pastParticipantTags(doc).values()].find(v => bare(v.tag.label || '') === r);
    return was ? { kind: was.tag.kind, id: was.tag.id, label: was.tag.label } : null;
  }
  /* How participants were tagged in the project's earlier meetings, by the name as written: what the user tagged by hand
     (tag.by 'user') beats what was matched automatically, and a later meeting beats an earlier one. */
  function pastParticipantTags(doc) {
    const out = new Map();
    [...(doc.meetings || [])].sort((a, b) => String(a.date || '').localeCompare(String(b.date || ''))).forEach(m => (m.participants || []).forEach(x => {
      const k = bare(x.name || '');
      if (!k || !x.tag) return;
      const had = out.get(k);
      if (had && had.tag.by === 'user' && x.tag.by !== 'user') return;
      out.set(k, { as_written: x.role ? x.name + ' (' + x.role + ')' : x.name, tag: x.tag });
    }));
    return out;
  }
  function pickPeople(doc, refs) {
    const team = teamOf(doc);
    return (refs || []).map(ref => {
      const hit = team.find(m => m.id === ref) || team.find(m => norm(m.name) === norm(ref)) || team.filter(m => bare(m.name).includes(bare(ref))).length === 1 && team.find(m => bare(m.name).includes(bare(ref)));
      if (!hit) throw new ToolError(`"${ref}" is not on this project's team. Team: ` + team.map(m => m.name).join(', '));
      return hit.id;
    });
  }

  /* ── tasks ── */
  const evChrono = evs => (evs || []).map((e, i) => ({ e, i })).sort((a, b) => {
    const da = a.e.date || '', db = b.e.date || '';
    if (da !== db) return da < db ? -1 : 1;
    if (b.e.followOf && b.e.followOf === a.e.id) return -1;
    if (a.e.followOf && a.e.followOf === b.e.id) return 1;
    return a.i - b.i;
  }).map(x => x.e);
  const latestUpdate = evs => { const c = evChrono(evs), t = todayISO(); for (let k = c.length - 1; k >= 0; k--) if ((c[k].date || '') <= t) return c[k]; return c[0] || null; };
  const statusOf = t => {
    if (t.statusOverride) return t.statusId || 'N';
    const l = latestUpdate(t.events);
    return (l && EV_TO_STATUS[l.status]) || t.statusId || 'N';
  };
  const textOf = html => String(html || '').replace(/<img[^>]*>/gi, '[תמונה]').replace(/<br\s*\/?>|<\/p>|<\/div>|<\/li>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/\n{3,}/g, '\n\n').trim();
  function eachTask(doc, fn) {
    const stages = stagesOf(doc);
    for (const s of doc.sheets || []) {
      if (s.type !== 'list') continue;
      const st = stages.find(x => x.id === s.id);
      for (const t of s.tasks || []) fn(t, s, st);
    }
  }
  function findTask(doc, ref) {
    let found = null;
    const hits = [];
    eachTask(doc, (t, s, st) => {
      if (t.id === ref) found = { t, s, st };
      else if (ref && bare(t.title).includes(bare(ref))) hits.push({ t, s, st });
    });
    if (found) return found;
    if (hits.length === 1) return hits[0];
    if (hits.length > 1) throw new ToolError(`"${ref}" matches ${hits.length} tasks; use search_tasks and pass the task id. ` + hits.slice(0, 8).map(h => h.t.id + ' ' + h.t.title).join(' | '));
    throw new ToolError(`No task "${ref}" in this project. Use search_tasks to find its id.`);
  }

  /* ── writing: one synchronous read → change → write, then the page merges it ── */
  function writeProject(proj, me, mutate) {
    const raw = readJson(proj.file);
    if (!raw || !raw.sheets) throw new ToolError('The project could not be read');
    const doc = migratedExec(raw);
    const out = mutate(doc);
    const next = { ...doc, _ts: Date.now(), _by: me.name + ' · Claude' };
    if (ctx.beforeProjectWrite) { try { ctx.beforeProjectWrite(proj.file, readJson(proj.file), next, me.name + ' (Claude)'); } catch (e) {} }
    writeJsonAtomic(proj.file, next);
    return out;
  }
  /* The person's own list (/api/personal), found from the signed-in address the way the server finds it.
     The page reads the list fresh before each of its writes, so a write here is not lost. */
  function writePersonal(c, mutate) {
    const file = personalFileOf(c.who);
    const doc = { tasks: [], prefs: {}, ...readJson(file) };
    const out = mutate(doc);
    writeJsonAtomic(file, { ...doc, _ts: Date.now() });
    return out;
  }
  // the page's PERSONAL_PRIORITIES: דחוף, then the built-in priorities
  const personalPriorities = () => [{ id: 'urgent', label: 'דחוף' }, ...officeData().lists.priorities.map(o => ({ id: o.id, label: o.label }))];
  /* ── התכנון שלי: the person's planning screen (המשימות שלי › מסך תכנון) ── */
  const personalDoc = c => ({ tasks: [], prefs: {}, ...readJson(personalFileOf(c.who)) });
  const planOf = doc => (doc.prefs && doc.prefs.plan) || {};
  function setPlanKeys(doc, entries) {
    const plan = { ...planOf(doc) };
    for (const [key, entry] of entries) { if (entry) plan[key] = entry; else delete plan[key]; }
    doc.prefs = { ...(doc.prefs || {}), plan };
  }
  const isOpen = t => statusOf(t) !== 'C';
  const PERSONAL_REFS = ['me', 'personal', 'אישי', 'משימות אישיות'].map(bare);
  const isPersonalRef = ref => PERSONAL_REFS.includes(bare(ref));
  const idsOf = x => x.assigneeIds || (x.assigneeId ? [x.assigneeId] : []);
  function findPersonal(doc, ref) {
    const list = doc.tasks || [];
    const byId = list.find(t => t.id === ref);
    if (byId) return byId;
    const hits = bare(ref) ? list.filter(t => isOpen(t) && bare(t.title).includes(bare(ref))) : [];
    if (hits.length === 1) return hits[0];
    if (hits.length > 1) throw new ToolError(`"${ref}" matches ${hits.length} personal tasks; pass the id. ` + hits.slice(0, 8).map(t => t.id + ' ' + t.title).join(' | '));
    throw new ToolError(`No personal task "${ref}". Use list_personal_tasks to find its id.`);
  }
  // the execution log's open items join the planning screen, for whoever sees the execution track
  function execItemsOf(doc, c, today) {
    if (!canExec(c.me)) return null;
    const L = execLogic().L;
    if (!L.execLogSheet || !L.execTaskClosed) return null;
    const sheet = L.execLogSheet(doc);
    return sheet ? { L, sheet, open: (sheet.tasks || []).filter(t => !L.execTaskClosed(t, today)) } : null;
  }
  /* Every open task the screen draws from: the personal ones, and in each project of mine the tasks I am on
     (or on an open subtask of), all of them where I am the manager, and any I put in my plan. */
  function plannerRows(c, personal, only) {
    const today = todayISO(), plan = planOf(personal), rows = [];
    const add = (key, t, x) => {
      const p = plan[key], late = t.dueDate && t.dueDate < today;
      rows.push({
        ...x, due: t.dueDate || '', section: myPlan.sectionOf(p, today),
        level: myPlan.priorityLevel(t.priority, x.pris),
        pressure: myPlan.pressureOf({ due: t.dueDate, status: x.status, delay: x.delay }, today),
        out: {
          id: t.id, project: x.code, title: (t.exNo ? t.exNo + ' ' : '') + (t.title || ''), stage: x.stage,
          status: x.statusLabel, priority: (x.pris.find(o => o.id === t.priority) || {}).label || undefined,
          due: t.dueDate || undefined, days_late: late ? myPlan.daysBetween(t.dueDate, today) : undefined,
          planned: p ? myPlan.SECTIONS[myPlan.sectionOf(p, today)] : undefined,
          planned_for: p && p.b === 'tomorrow' && p.d > today ? p.d : undefined,
          reminder_on: p && p.b === 'back' && p.d > today ? p.d : undefined,
          rolled_from: myPlan.rolledOf(p, today) || undefined,
          update_waiting_days: x.delay != null ? x.delay : undefined,
          shared_with: x.others && x.others.length ? x.others : undefined,
          not_assigned_to_me: x.mine ? undefined : true,
          link: x.link
        }
      });
    };
    for (const p of only === 'me' ? [] : only ? [only] : projectsFor(c.me, c.reg)) {
      const doc = migratedExec(readJson(p.file));
      const m = (doc.team || []).find(x => x.staffId === c.me.id);
      const manager = managesProject(doc, c.me);
      const pris = projList(doc, 'priorities', c.reg), sts = projList(doc, 'statuses', c.reg);
      const team = teamOf(doc);
      const conf = (doc.builtinConfig || {}).__owner_status || {};
      const limit = conf.delayThreshold == null ? null : conf.delayThreshold;
      const others = t => idsOf(t).filter(id => id !== c.me.id).map(id => (team.find(x => x.id === id) || {}).name || id);
      eachTask(doc, (t, s, st) => {
        const status = statusOf(t), key = p.id + ':' + t.id;
        if (status === 'C') return;
        const mine = !!m && (idsOf(t).includes(c.me.id) || (t.subtasks || []).some(x => !x.done && idsOf(x).includes(c.me.id)));
        if (!mine && !manager && !plan[key]) return;
        add(key, t, { projId: p.id, code: p.code, pris, status, mine, others: others(t), stage: pathOf(st, s), delay: myPlan.updateDelay(t.events, limit, today), statusLabel: (sts.find(o => o.id === status) || {}).label, link: linkOf(c.base, p.id, s.id, t.id) });
      });
      const ex = execItemsOf(doc, c, today);
      for (const t of ex ? ex.open : []) {
        const mine = !!m && idsOf(t).includes(c.me.id), key = p.id + ':' + t.id;
        if (!mine && !manager && !plan[key]) continue;
        const wait = ex.L.execBall(t, today) === 'ARCH' ? ex.L.execWaitingT(t, today) : 0;
        add(key, t, { projId: p.id, code: p.code, pris, exec: true, mine, others: others(t), stage: ex.sheet.name, status: t.statusOverride ? t.statusId : '', delay: wait && wait >= (limit == null ? 5 : limit) ? wait : null, statusLabel: statusText(ex.L, t, today), link: execLinkOf(c.base, p.id, t.id) });
      }
    }
    if (!only || only === 'me') {
      const pris = personalPriorities(), sts = officeData().lists.statuses;
      for (const t of personal.tasks || []) {
        const status = statusOf(t);
        if (isOpen(t)) add('me:' + t.id, t, { projId: 'me', code: 'אישי', pris, status, delay: null, mine: true, statusLabel: (sts.find(o => o.id === status) || {}).label, link: c.base + '/project_hub_01?go=mytasks' });
      }
    }
    // as the screen lists a heading: execution items last, each part by deadline
    return rows.sort((a, b) => (a.exec ? 1 : 0) - (b.exec ? 1 : 0) || (a.due || '9').localeCompare(b.due || '9'));
  }
  /* היום של הצוות (המשימות שלי): what each colleague planned for today in the projects this person manages.
     A plan is private, so all the filtering is here: of a colleague's plan only the open tasks under היום, in
     those projects, leave the server; not the week, not other projects, not personal tasks, and nothing of a
     person who turned the sharing off (prefs.shareToday === false), who looks like one with no plan. */
  function teamToday(email, name) {
    const reg = readJson(REGISTRY), who = { email, name };
    const c = { me: identify(who, reg), who, reg };
    const today = todayISO(), roster = [...officeData().staff, ...(Array.isArray(reg.officeStaff) ? reg.officeStaff : [])];
    const people = new Map(), plans = new Map();
    const planToday = staffId => {
      if (plans.has(staffId)) return plans.get(staffId);
      let plan = null;
      const mail = String((roster.find(s => s && s.id === staffId) || {}).email || '').trim();
      if (mail) try {
        const doc = readJson(personalFileOf({ email: mail }));
        if (!doc.prefs || doc.prefs.shareToday !== false) plan = planOf(doc);
      } catch (e) { /* a file that can't be read shares nothing */ }
      plans.set(staffId, plan);
      return plan;
    };
    for (const p of projectsFor(c.me, reg)) {
      const doc = migratedExec(readJson(p.file));
      if (!managesProject(doc, c.me)) continue;
      const mates = (doc.team || []).filter(m => m.staffId && m.staffId !== c.me.id);
      for (const m of mates) if (!people.has(m.staffId)) people.set(m.staffId, { id: m.staffId, name: identify({ email: (roster.find(s => s && s.id === m.staffId) || {}).email, name: m.name }, reg).name || m.name || '', tasks: [] });
      const add = (t, sheetId, exec) => {
        for (const m of mates) {
          const plan = planToday(m.staffId), at = plan && plan[p.id + ':' + t.id];
          if (at && myPlan.sectionOf(at, today) === 'today') people.get(m.staffId).tasks.push({ id: t.id, projectId: p.id, sheetId, title: (t.exNo ? t.exNo + ' ' : '') + (t.title || ''), due: t.dueDate || '', ...(exec ? { exec: true } : {}) });
        }
      };
      eachTask(doc, (t, s) => { if (isOpen(t)) add(t, s.id, false); });
      const ex = execItemsOf(doc, c, today);
      for (const t of ex ? ex.open : []) add(t, ex.sheet.id, true);
    }
    const out = [...people.values()];
    out.forEach(x => x.tasks.sort((a, b) => (a.due || '9').localeCompare(b.due || '9')));
    return out.sort((a, b) => !a.tasks.length - !b.tasks.length || a.name.localeCompare(b.name, 'he'));
  }
  /* one open task to place in the plan: { key, id, title, code } */
  function planTarget(c, personal, x) {
    const ref = String(x.task || '').trim();
    if (!ref) throw new ToolError('Every item needs a task');
    const asPersonal = t => {
      if (!isOpen(t)) throw new ToolError(`"${t.title}" is already done`);
      return { key: 'me:' + t.id, id: t.id, title: t.title, project: 'אישי' };
    };
    if (x.project && isPersonalRef(x.project)) return asPersonal(findPersonal(personal, ref));
    const today = todayISO();
    const inProject = (p, byIdOnly) => {
      const doc = migratedExec(readJson(p.file));
      const as = t => ({ key: p.id + ':' + t.id, id: t.id, title: t.title, project: p.code });
      let hit = null;
      eachTask(doc, t => { if (t.id === ref) hit = t; });
      if (!hit) {
        const ex = execItemsOf(doc, c, today);
        const e = ex && (ex.sheet.tasks || []).find(t => t.id === ref || t.exNo && t.exNo === ref.toUpperCase() && !byIdOnly);
        if (e && ex.L.execTaskClosed(e, today)) throw new ToolError(`"${e.title}" is already closed`);
        if (e) return as(e);
      }
      if (!hit && byIdOnly) return null;
      if (!hit) hit = findTask(doc, ref).t;
      if (statusOf(hit) === 'C') throw new ToolError(`"${hit.title}" is already done`);
      return as(hit);
    };
    if (x.project) return inProject(findProject(c.me, c.reg, x.project));
    const own = (personal.tasks || []).find(t => t.id === ref);
    const hits = [...(own ? [asPersonal(own)] : []), ...projectsFor(c.me, c.reg).map(p => inProject(p, true)).filter(Boolean)];
    if (hits.length === 1) return hits[0];
    if (hits.length) throw new ToolError(`Task id "${ref}" is in more than one place (${hits.map(h => h.project).join(', ')}); say which project.`);
    throw new ToolError(`No open task with id "${ref}". Without a project, pass the id from get_my_plan; with one ("אישי" for a personal task), part of the title is enough.`);
  }
  const WHEN_ARG = { type: 'string', enum: Object.keys(myPlan.WHEN), description: 'today (היום), tomorrow (מחר; the screen shows it under השבוע until that day), week (השבוע), later (בהמשך), none (take it out of the plan)' };
  // a personal task as the tools show it
  function personalBrief(t, plan) {
    const pris = personalPriorities(), sts = officeData().lists.statuses, today = todayISO();
    return {
      id: t.id, title: t.title, status: (sts.find(x => x.id === statusOf(t)) || {}).label || statusOf(t),
      priority: (pris.find(p => p.id === t.priority) || {}).label || undefined,
      planned: myPlan.SECTIONS[myPlan.sectionOf(plan['me:' + t.id], today)],
      start: t.startDate || undefined, due: t.dueDate || undefined, comment: t.comment || undefined,
      description: textOf(t.description) || undefined,
      subtasks: (t.subtasks || []).length ? t.subtasks.map(x => ({ id: x.id, title: x.title, done: !!x.done })) : undefined
    };
  }
  const logEntry = (me, text) =>({ id: uid(), at: Date.now(), user: me.name + ' (Claude)', text });
  function canWrite(me) { if (ROLE_RANK[me.role] < ROLE_RANK.editor) throw new ToolError('Your role in Project Hub is viewer: you can read, not change.'); }

  /* ── tools ── */
  const linkOf = (base, projId, sheetId, taskId) => `${base}/project_hub_01?project=${encodeURIComponent(projId)}&sheet=${encodeURIComponent(sheetId)}&task=${encodeURIComponent(taskId)}`;
  /* ── building blocks shared by the task tools and the meeting tools ── */
  const checkDates = (...ds) => { for (const d of ds) if (d && !ISO_DATE.test(d)) throw new ToolError(`Dates are YYYY-MM-DD, not "${d}"`); };
  const pathOf = (st, s) => st && st.track ? st.track + ' › ' + st.name : (st || s).name;
  // a new task, the way the page's quick-add builds one; `extra` carries links such as sourceMeetingId
  function buildTask(doc, x, c, extra) {
    const discs = projList(doc, 'disciplines', c.reg), pris = projList(doc, 'priorities', c.reg);
    const title = String(x.title || '').trim();
    if (!title) throw new ToolError('Every task needs a title');
    const st = findStage(doc, x.stage);
    const sheet = doc.sheets.find(s => s.id === st.id);
    const groups = sheet.groups || [];
    const groupRef = x.group || st.groupRef;
    const group = groupRef ? groups.find(g => bare(g.name) === bare(groupRef)) || groups.find(g => bare(g.name).includes(bare(groupRef))) : groups.find(g => g.direct) || groups[0];
    if (groupRef && !group) throw new ToolError(`No group "${groupRef}" in ${st.name}. Groups: ` + groups.map(g => g.name).join(', '));
    checkDates(x.start_date, x.due_date);
    const start = x.start_date || todayISO();
    let due = x.due_date || plusDays(start, 14);
    if (due < start) due = start;
    const people = pickPeople(doc, x.assignees);
    const task = {
      id: uid(), groupId: group ? group.id : null, title, statusId: 'N',
      priority: pickOption(pris, x.priority, 'priority') || '',
      // none given: by the words of the title, like a task added in the page (the page's automations don't run here)
      discipline: pickOption(discs, x.discipline, 'discipline') || (inSections(doc) ? null : TaskRules.disciplineFor(title, discs).id || null),
      startDate: start, dueDate: due, comment: String(x.note || '').trim(),
      ...(x.description ? { description: esc(x.description).replace(/\n/g, '<br>') } : {}),
      ...(x.mail_url ? { mails: [{ url: String(x.mail_url), added: todayISO() }] } : {}),
      done: false, taskType: 'simple', fieldValues: {}, subtasks: [],
      ...(people.length ? { assigneeIds: people } : {}),
      ...(extra || {}),
      activityLog: [logEntry(c.me, (extra && extra.sourceMeetingId) ? 'נוצרה מישיבה דרך Claude' : 'נוצרה דרך Claude')]
    };
    return { sheetId: st.id, path: pathOf(st) + (inSections(doc) && group && !group.direct ? ' › ' + group.name : ''), task };
  }
  function addTasks(doc, plan) {
    doc.sheets = doc.sheets.map(s => {
      const add = plan.filter(x => x.sheetId === s.id).map(x => x.task);
      return add.length ? { ...s, tasks: [...(s.tasks || []), ...add] } : s;
    });
  }
  /* one task changed the way update_task describes; opts.eventExtra goes on a new update,
     opts.why is logged before the field changes (e.g. which meeting asked for it) */
  function changeTask(doc, t, args, c, opts = {}) {
    const discs = projList(doc, 'disciplines', c.reg), pris = projList(doc, 'priorities', c.reg), sts = projList(doc, 'statuses', c.reg);
    const n = { ...t };
    const log = opts.why ? [opts.why] : [];
    checkDates(args.start_date, args.due_date, args.add_update && args.add_update.date);
    if (args.title && args.title.trim() !== t.title) { n.title = args.title.trim(); log.push(`כותרת שונתה ל"${n.title}"`); }
    if (args.priority != null) { n.priority = pickOption(pris, args.priority, 'priority') || ''; log.push('עדיפות עודכנה'); }
    if (args.discipline != null) { n.discipline = pickOption(discs, args.discipline, 'discipline'); log.push('תחום עודכן'); }
    if (args.start_date) n.startDate = args.start_date;
    if (args.due_date) n.dueDate = args.due_date;
    if (args.start_date || args.due_date) { if (n.dueDate && n.startDate && n.dueDate < n.startDate) n.dueDate = n.startDate; log.push('תאריכים עודכנו'); }
    if (args.note != null) { n.comment = String(args.note); log.push('הערה עודכנה'); }
    if (args.assignees) { n.assigneeIds = pickPeople(doc, args.assignees); log.push('אחראים עודכנו'); }
    if (args.add_mail_url) n.mails = [...(t.mails || (t.mail ? [t.mail] : [])), { url: String(args.add_mail_url), added: todayISO() }];
    if (args.add_update && inSections(doc)) {
      // these tasks have no updates on screen: the text goes into the description, dated
      const u = args.add_update;
      const line = esc((u.date || todayISO()) + ' — ' + String(u.text).trim()).replace(/\n/g, '<br>');
      n.description = (t.description ? t.description + '<br>' : '') + line;
      if (u.mail_url) n.mails = [...(n.mails || t.mails || (t.mail ? [t.mail] : [])), { url: String(u.mail_url), added: todayISO() }];
      log.push('התיאור עודכן');
    } else if (args.add_update) {
      const u = args.add_update;
      const evs = Object.keys(EV_STATUSES);
      const ust = u.update_status ? (evs.find(k => k === u.update_status) || evs.find(k => norm(EV_STATUSES[k]) === norm(u.update_status))) : 'update';
      if (!ust) throw new ToolError(`Unknown update status "${u.update_status}". Options: ` + evs.map(k => k + ' (' + EV_STATUSES[k] + ')').join(', '));
      const lu = latestUpdate(t.events);
      const owner = u.owner ? pickOption(discs, u.owner, 'discipline') : ((lu && lu.assignee) || t.discipline || '');
      n.events = [...(t.events || []), { id: uid(), status: ust, assignee: owner || '', date: u.date || todayISO(), title: String(u.text).trim(), note: '', ...(u.mail_url ? { mail: { url: String(u.mail_url), added: todayISO() } } : {}), ...(opts.eventExtra || {}) }];
    }
    if (args.status) {
      const sid = pickOption(sts, args.status, 'status');
      n.statusId = sid; n.statusOverride = true; n.done = sid === 'C';
      log.push(`סטטוס שונה ל"${(sts.find(x => x.id === sid) || {}).label}"`);
    }
    if (args.add_subtasks && args.add_subtasks.length) {
      n.subtasks = [...(n.subtasks || []), ...args.add_subtasks.map(x => ({ id: uid(), title: String(x.title).trim(), done: false, statusId: 'N', priority: '', discipline: x.discipline ? pickOption(discs, x.discipline, 'discipline') : '', events: [] }))];
      log.push(args.add_subtasks.length === 1 ? 'נוספה תת-משימה' : `נוספו ${args.add_subtasks.length} תתי-משימות`);
    }
    if (args.complete_subtasks && args.complete_subtasks.length) {
      const subs = n.subtasks || [];
      const ids = args.complete_subtasks.map(ref => {
        const hit = subs.find(x => x.id === ref) || subs.find(x => bare(x.title) === bare(ref)) || subs.find(x => bare(x.title).includes(bare(ref)));
        if (!hit) throw new ToolError(`No subtask "${ref}". Subtasks: ` + subs.map(x => x.title).join(' | '));
        return hit.id;
      });
      n.subtasks = subs.map(x => ids.includes(x.id) ? { ...x, done: true, statusId: 'C' } : x);
      log.push('תתי-משימות עודכנו');
    }
    if (log.length) n.activityLog = [...(t.activityLog || []), ...log.map(x => logEntry(c.me, x))];
    return n;
  }
  const putTask = (doc, sheetId, n) => { doc.sheets = doc.sheets.map(sh => sh.id === sheetId ? { ...sh, tasks: sh.tasks.map(x => x.id === n.id ? n : x) } : sh); };

  /* ── the execution track (the execlog sheet's tasks, doc.finishes), with the page's own exec-logic so
     numbers, ball handoffs and statuses behave exactly as on the screen. In trial: only the
     page's EXEC_TRIAL_USERS see these tools. ── */
  let execLib = null;
  function execLogic() {
    const file = path.join(STATIC_ROOT, 'project_hub_01.html');
    let st;
    try { st = fs.statSync(file); } catch (e) { throw new ToolError('Project Hub page not found on the server'); }
    if (execLib && execLib.mtime === st.mtimeMs) return execLib;
    const html = fs.readFileSync(file, 'utf8');
    const m = html.match(/\/\* ═══ exec-logic ═══ \*\/([\s\S]*?)\/\* ═══ \/exec-logic ═══ \*\//);
    if (!m) throw new ToolError('could not read the execution logic from the page');
    /* a name the page does not define comes back undefined (an older page, a test stub) */
    const EXEC_NAMES = 'EXEC_TYPES,EXEC_PARTIES,execIsClosed,execPartyLabel,execAddWorkdays,finishStatus,finishNoteForChange,FINISH_ZONES,finishZone,finishCat,EXT_TYPES,EXT_CHANGE_DECISIONS,execLogSheet,execLogTasks,exChrono,exLatest,execTaskClosed,execNewTask,execBumpSeqT,execBall,execWaitingT,execRound,execSetChange,execDecideChangeT,execPartyDisc,execMigrateDoc,execItemView,finishFromSubmittalT,finishApplyChange,EXEC_LOG_SHEET_ID,EXEC_LOG_GROUPS'.split(',');
    const L = new Function('uid', m[1] + '\nreturn {' + EXEC_NAMES.map(k => k + ':typeof ' + k + "==='undefined'?undefined:" + k).join(',') + '};')(uid);
    const fn = html.match(/DISCIPLINE_FULL_NAMES=(\{[^}]*\})/);
    const tr = html.match(/const EXEC_TRIAL_USERS = (\[[^\]]*\]);/);
    const due = html.match(/const EX_DUE_WORKDAYS=(\{[^}]*\});/);
    execLib = { mtime: st.mtimeMs, L, fullNames: fn ? Function('"use strict";return (' + fn[1] + ')')() : {}, trial: tr ? Function('"use strict";return (' + tr[1] + ')')() : null, dueDays: due ? Function('"use strict";return (' + due[1] + ')')() : {} };
    return execLib;
  }
  // null trial list = the track is open to everyone
  const canExec = me => { const t = execLogic().trial; return !t || t.includes(me.id); };
  function execGate(me) { if (!canExec(me)) throw new ToolError('The execution track (מסלול ביצוע) is not open to you yet.'); return execLogic().L; }
  /* the log: tasks of the project's execlog sheet. "change" is a General task marked as a change request. */
  const EXEC_TYPE_IDS = ['issue', 'rfi', 'submittal', 'general', 'change'];
  function pickExecType(L, ref) {
    if (!ref) return null;
    const r = norm(ref);
    const hit = EXEC_TYPE_IDS.find(k => k === r || norm(L.EXEC_TYPES[k].prefix) === r || norm(L.EXEC_TYPES[k].label) === r);
    if (!hit) throw new ToolError(`Unknown item type "${ref}". Types: issue (ISS), rfi (RFI), submittal (SUB, הגשה), general (GEN, כללי), change (a change / waiver request, שינוי / ויתור)`);
    return hit;
  }
  function pickParty(L, b, what) {
    if (b == null) return null;
    const o = typeof b === 'string' ? { party: b } : b;
    const r = norm(o.party);
    const hit = L.EXEC_PARTIES.find(p => p.id === r || norm(p.label) === r || bare(p.label) === bare(o.party));
    if (!hit) throw new ToolError(`Unknown ${what || 'party'} "${o.party}". Parties: ` + L.EXEC_PARTIES.map(p => p.id + ' (' + p.label + ')').join(', '));
    return { party: hit.id, name: String(o.name || '').trim() };
  }
  /* an old item status (id or label) — for decisions on submittals and change requests */
  function pickExecStatus(L, type, ref) {
    const sts = L.EXEC_TYPES[type].statuses;
    const r = norm(ref);
    const hit = sts.find(s => s.id === r) || sts.find(s => norm(s.label.replace(/⁠/g, '')) === r) || sts.find(s => bare(s.label.replace(/⁠/g, '')).startsWith(bare(ref)));
    if (!hit) throw new ToolError(`Unknown status "${ref}" for ${L.EXEC_TYPES[type].label}. Statuses: ` + sts.map(s => s.id + ' (' + s.label.replace(/⁠/g, '') + ')').join(', '));
    return hit.id;
  }
  /* the update statuses of the planning list; the old Issue / RFI statuses are understood too */
  const EV_LABELS = { progress: 'בעבודה', sent: 'נשלח', comments: 'יש הערות', approved: 'מאושר', update: 'עדכון', missing: 'חסר' };
  const OLD_TO_EV = { open: 'progress', pending: 'progress', in_progress: 'progress', answered: 'sent', resolved: 'approved', closed: 'approved' };
  function pickEvStatus(L, ref) {
    const r = norm(ref);
    const ev = Object.keys(EV_LABELS).find(k => k === r || norm(EV_LABELS[k]) === r);
    if (ev) return ev;
    for (const t of ['issue', 'rfi']) { const s = L.EXEC_TYPES[t].statuses.find(x => x.id === r || norm(x.label) === r); if (s) return OLD_TO_EV[s.id]; }
    throw new ToolError(`Unknown status "${ref}". Statuses: progress (בעבודה), sent (נשלח), comments (יש הערות), approved (מאושר — closes it)`);
  }
  const execDiscs = (doc, reg) => { const full = execLogic().fullNames || {}; return (projList(doc, 'disciplines', reg) || []).map(d => ({ ...d, full: full[d.id] || '' })); };
  /* the converted document (a no-op once converted); reads never write it, the next write does */
  function migratedExec(doc) { try { return execLogic().L.execMigrateDoc(doc, execDiscs(doc, readJson(REGISTRY))); } catch (e) { return doc; } }
  function findExec(doc, ref, L) {
    const tasks = L.execLogTasks(doc);
    const r = String(ref || '').trim();
    const num = r.toUpperCase().replace(/\s+/g, '');
    let hit = tasks.find(t => t.id === r) || tasks.find(t => t.exNo === num);
    if (!hit) { const mm = num.match(/^([A-Z]+)-?(\d+)$/); if (mm) hit = tasks.find(t => String(t.exNo || '').startsWith(mm[1] + '-') && t.exSeq === +mm[2]); }
    if (hit) return hit;
    const loose = tasks.filter(t => r && bare(t.title).includes(bare(r)));
    if (loose.length === 1) return loose[0];
    if (loose.length > 1) throw new ToolError(`"${ref}" matches ${loose.length} items: ` + loose.slice(0, 10).map(t => t.exNo + ' ' + t.title).join(' | ') + '. Pass the number.');
    throw new ToolError(`No execution item "${ref}" in this project. Use list_exec_items.`);
  }
  const discLabel = (doc, c, id) => id ? ((projList(doc, 'disciplines', c.reg).find(o => o.id === id) || {}).label || id) : '';
  const priLabel = (doc, c, id) => id ? ((projList(doc, 'priorities', c.reg).find(o => o.id === id) || {}).label || id) : '';
  const ballLabel = (doc, c, id) => !id ? null : id === 'ARCH' ? 'אדריכל' : id === 'CONT' ? 'קבלן' : (execLogic().fullNames || {})[id] || discLabel(doc, c, id) || id;
  /* the item's status in words: a change request's decision, else the latest update (or its closing title) */
  function statusText(L, t, today) {
    const ch = t.exChange;
    if (ch) return ((L.EXT_CHANGE_DECISIONS.find(d => d.id === ch.decision) || {}).label || ch.decision);
    const last = L.exLatest(t.events, today);
    if (L.execTaskClosed(t, today)) return (last && last.title) || 'סגור';
    return last ? (EV_LABELS[last.status] || last.status) : 'פתוח';
  }
  const stLabel = (L, v) => ((L.EXEC_TYPES[v.type].statuses.find(s => s.id === v.status) || {}).label || v.status).replace(/⁠/g, '');
  function execBrief(doc, c, L, t, today) {
    const ch = t.exChange;
    return {
      id: t.id, number: t.exNo, type: t.exType, change_request: ch ? true : undefined, title: t.title, status: statusText(L, t, today), closed: L.execTaskClosed(t, today),
      ball: ballLabel(doc, c, L.execBall(t, today)), waiting_workdays: L.execWaitingT(t, today),
      due: t.dueDate || null, priority: priLabel(doc, c, t.priority) || undefined, discipline: discLabel(doc, c, t.discipline) || undefined, spec_section: t.exSpec || undefined,
      opened_by: t.exOpenedBy && t.exOpenedBy.party ? L.execPartyLabel(t.exOpenedBy) : undefined, created: t.createdAt || '',
      ...(t.exType === 'submittal' ? { round: L.execRound(t) || 1 } : {}),
      ...(ch ? { tender_spec: ch.tenderSpec, tender_ref: ch.tenderRef || undefined, proposed: ch.proposed, approved_text: ch.approvedText || undefined } : {})
    };
  }
  /* a task into the log sheet (made when missing) */
  function putExecTask(L, doc, t) {
    const sheet = L.execLogSheet(doc) || { id: L.EXEC_LOG_SHEET_ID, type: 'execlog', track: 'execution', name: 'יומן ביצוע', groups: L.EXEC_LOG_GROUPS.map(g => ({ ...g })), tasks: [] };
    const has = (sheet.tasks || []).some(x => x.id === t.id);
    const next = { ...sheet, tasks: has ? sheet.tasks.map(x => x.id === t.id ? t : x) : [...(sheet.tasks || []), t] };
    doc.sheets = (doc.sheets || []).some(x => x.id === sheet.id) ? doc.sheets.map(x => x.id === sheet.id ? next : x) : [...(doc.sheets || []), next];
  }
  const addEvent = (t, ev) => ({ ...t, events: [...(t.events || []), { id: uid(), title: '', note: '', countDays: true, date: todayISO(), ...ev }] });
  const execLinkOf = (base, projId, itemId) => `${base}/project_hub_01?project=${encodeURIComponent(projId)}&exec=${encodeURIComponent(itemId)}`;
  const FINISH_FIELDS = { element: 'element', location: 'location', material: 'material', finish: 'finish', color: 'color', color_hex: 'colorHex', supplier: 'supplier', approved_at: 'approvedAt', approved_by: 'approvedBy', spec_section: 'specSection', notes: 'notes' };
  function finishBrief(doc, c, L, r) {
    const items = L.execLogTasks(doc).map(t => L.execItemView(t));
    const sub = r.submittalId ? items.find(i => i.id === r.submittalId) : null;
    const chg = r.changeId ? items.find(i => i.id === r.changeId) : null;
    return {
      id: r.id, zone: L.finishZone(r) === 'exterior' ? 'חוץ' : 'פנים', category: L.finishCat(r), element: r.element || '', location: r.location || '', material: r.material || '', finish: r.finish || '',
      color: r.color || '', color_hex: r.colorHex || undefined, supplier: r.supplier || '', approved_at: r.approvedAt || null, approved_by: r.approvedBy || undefined,
      status: L.finishStatus(r, items) === 'approved' ? 'מאושר' : 'ממתין לאישור',
      submittal: sub ? sub.number + ' (' + stLabel(L, sub) + ')' : undefined, change: chg ? chg.number + ' (' + stLabel(L, chg) + ')' : undefined,
      spec_section: r.specSection || undefined, discipline: discLabel(doc, c, r.discipline) || undefined, notes: r.notes || undefined,
      files: (r.files || []).length || undefined, image: r.image ? true : undefined
    };
  }
  function findFinish(doc, ref) {
    const rows = doc.finishes || [];
    const hit = rows.find(r => r.id === ref);
    if (hit) return hit;
    const text = r => [r.category, r.element, r.location, r.material, r.finish, r.color, r.supplier].join(' ');
    const loose = rows.filter(r => ref && bare(text(r)).includes(bare(ref)));
    if (loose.length === 1) return loose[0];
    const list = rows.slice(0, 15).map(r => r.id + ' ' + [r.element, r.location, r.material].filter(Boolean).join(' · ')).join(' | ');
    if (loose.length > 1) throw new ToolError(`"${ref}" matches ${loose.length} finishes rows; pass the row id. ` + loose.slice(0, 10).map(r => r.id + ' ' + [r.element, r.location, r.material].filter(Boolean).join(' · ')).join(' | '));
    throw new ToolError(`No finishes row "${ref}". Rows: ` + (list || 'none') + '. Use list_finishes.');
  }
  function pickZone(L, ref) {
    const r = norm(ref);
    const hit = L.FINISH_ZONES.find(z => z.id === r || norm(z.label) === r || bare(z.label).includes(bare(ref)));
    if (!hit) throw new ToolError(`Unknown zone "${ref}". Zones: exterior (חוץ), interior (פנים)`);
    return hit.id;
  }
  // a category the zone knows ("אלומיניום" → "אלומיניום וזכוכית"), else the text as given
  function pickFinishCat(L, zone, ref) {
    const t = String(ref || '').trim();
    if (!t) return '';
    const cats = (L.FINISH_ZONES.find(z => z.id === zone) || {}).cats || [];
    return cats.find(c => bare(c) === bare(t)) || cats.find(c => bare(c).startsWith(bare(t))) || t;
  }
  const PARTY_SCHEMA = { type: 'object', properties: { party: { type: 'string', description: 'architect | contractor | supervisor | consultant (or אדריכל / קבלן / מפקח / יועץ)' }, name: { type: 'string', description: 'Person or company, e.g. the consultant\'s field' } }, required: ['party'], additionalProperties: false };

  /* ── meetings, as the page's ישיבות screen keeps them ── */
  const ITEM_ACTIONS = { none: null, task: 'משימה', update: 'עדכון', subtask: 'תת-משימה', link: 'קישור למשימה', principle: 'עקרון תכנון', milestone: 'אבן דרך' };
  function findMeeting(doc, ref) {
    const ms = doc.meetings || [];
    const hit = ms.find(m => m.id === ref) || ms.filter(m => m.date === ref).length === 1 && ms.find(m => m.date === ref);
    if (hit) return hit;
    const loose = ms.filter(m => ref && bare(m.title).includes(bare(ref)));
    if (loose.length === 1) return loose[0];
    const list = ms.slice(-12).map(m => m.id + ' ' + (m.date || '') + ' ' + (m.title || '(ללא כותרת)')).join(' | ');
    if (loose.length > 1) throw new ToolError(`"${ref}" matches ${loose.length} meetings; pass the meeting id. ` + list);
    throw new ToolError(`No meeting "${ref}" in this project. Meetings: ` + (list || 'none'));
  }
  function findTrack(doc, ref) {
    if (!ref) return null;
    const tr = (doc.tracks || []).find(t => t.id === ref) || (doc.tracks || []).find(t => bare(t.label).includes(bare(ref)));
    if (!tr) throw new ToolError(`No track "${ref}". Tracks: ` + (doc.tracks || []).map(t => t.label).join(', '));
    return tr.id;
  }
  /* Numbers drive how the page lays the minutes out: "2" is a heading (נושא), "2.1" an item under it,
     "2.1.1" a sub-item. An item sent without a number joins the last heading as its next item, so a
     plain list never turns every line into a heading of its own. */
  function numberer(meeting) {
    const segs = s => /^\d+(\.\d+)*$/.test(String(s || '')) ? String(s).split('.').map(Number) : null;
    let top = 0;
    const sub = {};
    const note = s => { const g = segs(s); if (!g) return; top = Math.max(top, g[0]); if (g.length > 1) sub[g[0]] = Math.max(sub[g[0]] || 0, g[1]); };
    (meeting.items || []).forEach(it => note(it.number));
    // rows laid out in the page carry a section rather than a number
    const secs = meeting.sections || [];
    if (secs.length >= top && secs.length) {
      top = secs.length;
      const last = secs[secs.length - 1];
      sub[top] = Math.max(sub[top] || 0, (meeting.items || []).filter(it => it.sectionId === last.id && !it.parentId).length);
    }
    return { note, next: () => { const t = top || 1; sub[t] = (sub[t] || 0) + 1; return t + '.' + sub[t]; } };
  }
  /* A meeting's rows as the page numbers them. Rows laid out in the page carry a section (the
     heading) and a parent rather than a number (the page's meetingRows); rows written here carry a
     number, where a bare "2" with nothing else on it is a heading. */
  function meetingLayout(m) {
    const items = m.items || [];
    const out = [];
    (m.sections || []).forEach((sec, si) => {
      const n = String(si + 1);
      out.push({ number: n, heading: sec.title || '' });
      items.filter(it => it.sectionId === sec.id && !it.parentId).forEach((it, ii) => {
        const num = n + '.' + (ii + 1);
        out.push({ number: num, item: it });
        items.filter(x => x.parentId === it.id).forEach((x, k) => out.push({ number: num + '.' + (k + 1), item: x }));
      });
    });
    items.filter(it => !it.sectionId).forEach(it => {
      const bareHeading = /^\d+$/.test(it.number || '') && !it.assignee && !it.dueDate && !it.startDate && !it.itemType && !it.linkedRecordId;
      out.push(bareHeading ? { number: it.number, heading: it.topic || '' } : { number: it.number, item: it });
    });
    return out;
  }
  // the task a minutes row made or points at (a task made in the page may only point back at the row)
  const mtgTaskId = (it, all) => it.createdTaskId || it.linkedTaskId || ((all.find(x => x.t.sourceMeetingItemId === it.id) || {}).t || {}).id || null;
  const forLabel = (discs, it) => it.assignee === 'לידיעה' ? 'לידיעה'
    : [((discs.find(d => d.id === it.assignee) || {}).label || it.assignee || ''), it.person || ''].filter(Boolean).join(' – ') || undefined;
  /* Writes a meeting's items into the meeting and carries out what each one asks for.
     Runs inside writeProject: any bad item throws before anything is written. */
  function applyItems(doc, meeting, items, c, base, proj) {
    const discs = projList(doc, 'disciplines', c.reg);
    const out = [];
    const tasksToAdd = [];
    const num = numberer(meeting);
    for (const x of items) {
      const topic = String(x.topic || '').trim();
      if (!topic) throw new ToolError('Every meeting item needs a topic');
      checkDates(x.start_date, x.due_date);
      checkDates(x.task_due_date);
      const action = x.action || 'none';
      const number = x.number ? String(x.number) : num.next();
      num.note(number);
      if (!(action in ITEM_ACTIONS)) throw new ToolError(`Unknown action "${action}". Actions: ` + Object.keys(ITEM_ACTIONS).join(', '));
      const forInfo = x.for && /^לידיעה$/.test(norm(x.for));
      const disc = x.for && !forInfo ? pickOption(discs, x.for, 'discipline') : null;
      const item = {
        id: uid(), number, topic,
        assignee: forInfo ? 'לידיעה' : disc, startDate: x.start_date || '', dueDate: x.due_date || '',
        itemType: null, createdTaskTrackId: null
      };
      const links = { sourceMeetingId: meeting.id, sourceMeetingItemId: item.id };
      const res = { number: item.number, topic, action };
      if (action === 'task') {
        // the task gets its own dates; the minutes row keeps what the minutes say
        const plan = buildTask(doc, { title: x.title || topic, stage: x.stage, discipline: disc || undefined, priority: x.priority, start_date: x.start_date, due_date: x.task_due_date || x.due_date, assignees: x.assignees, note: x.note }, c, links);
        tasksToAdd.push(plan);
        Object.assign(item, { itemType: 'task', createdTaskTrackId: plan.sheetId, createdTaskId: plan.task.id });
        Object.assign(res, { task: plan.task.title, stage: plan.path, due: plan.task.dueDate, link: linkOf(base, proj.id, plan.sheetId, plan.task.id) });
      } else if (action === 'update' || action === 'subtask') {
        if (!x.task) throw new ToolError(`Item "${topic}": an ${action} needs the existing task (id or title)`);
        const { t, s, st } = findTask(doc, x.task);
        const why = `${action === 'update' ? 'עודכנה' : 'נוספה תת-משימה'} מישיבה "${meeting.title || meeting.date}"`;
        const meetDay = meeting.date && meeting.date <= todayISO() ? meeting.date : todayISO();
        const n = action === 'update'
          ? changeTask(doc, t, { add_update: { text: topic, update_status: x.update_status, owner: disc || undefined, date: meetDay } }, c, { eventExtra: links, why })
          : changeTask(doc, t, { add_subtasks: [{ title: x.title || topic, discipline: disc || undefined }] }, c, { why });
        putTask(doc, s.id, n);
        Object.assign(item, { itemType: action, createdTaskTrackId: s.id, linkedTaskId: t.id, linkedTaskSheetId: s.id });
        Object.assign(res, { task: t.title, stage: pathOf(st, s), link: linkOf(base, proj.id, s.id, t.id) });
      } else if (action === 'link') {
        // the row points at an existing task; the task itself is not changed
        if (!x.task) throw new ToolError(`Item "${topic}": a link needs the existing task (id or title)`);
        const { t, s, st } = findTask(doc, x.task);
        Object.assign(item, { linkedTaskId: t.id, linkedTaskSheetId: s.id });
        Object.assign(res, { task: t.title, stage: pathOf(st, s), link: linkOf(base, proj.id, s.id, t.id) });
      } else if (action === 'principle') {
        const rec = { id: uid(), description: topic, discipline: disc || '', createdAt: meeting.date || todayISO(), ...links };
        doc.standalonePrinciples = [...(doc.standalonePrinciples || []), rec];
        Object.assign(item, { itemType: 'principle', linkedRecordId: rec.id, linkedRecordKind: 'principle' });
      } else if (action === 'milestone') {
        const rec = { id: uid(), title: x.title || topic, date: x.task_due_date || x.due_date || '', startDate: todayISO(), status: 'not_started', done: false, stageId: null, ...links };
        doc.licensingMilestones = [...(doc.licensingMilestones || []), rec];
        Object.assign(item, { itemType: 'milestone', linkedRecordId: rec.id, linkedRecordKind: 'milestone' });
      }
      meeting.items = [...(meeting.items || []), item];
      out.push(res);
    }
    addTasks(doc, tasksToAdd);
    return out;
  }
  const ITEM_SCHEMA = {
    type: 'object',
    properties: {
      topic: { type: 'string', description: 'The item word for word as written in the minutes; for a heading, the heading. A due that is not a date (מיידי, ל.ר) stays in the text, e.g. "… — מיידי"' },
      number: { type: 'string', description: '"3" is a heading (נושא), "3.1" an item under heading 3, "3.1.1" a sub-item of 3.1. Keep the document\'s structure; omit to add the item under the last heading' },
      for: { type: 'string', description: 'The project discipline closest to who handles it in the minutes (a name maps through the participant\'s role or profession), or "לידיעה" (for information); omit when nothing fits' },
      start_date: { type: 'string', description: 'YYYY-MM-DD' },
      due_date: { type: 'string', description: 'YYYY-MM-DD, the date written in the minutes; omit when the minutes give none or not a date' },
      task_due_date: { type: 'string', description: 'For task / milestone: YYYY-MM-DD the user gave for it, when it differs from the minutes\' date. The minutes row keeps due_date' },
      action: { type: 'string', enum: Object.keys(ITEM_ACTIONS), description: 'What the item becomes: none (minutes only), task (new task), update (update on an existing task), subtask (subtask of an existing task), link (point the item at an existing task without changing it), principle (planning principle), milestone' },
      title: { type: 'string', description: 'Task / subtask / milestone title when it should differ from the topic' },
      task: { type: 'string', description: 'For update / subtask / link: the existing task (id or unique part of its title)' },
      update_status: { type: 'string', description: 'For update: missing | progress | sent | comments | update | approved' },
      stage: { type: 'string', description: 'For task: "track › stage" only when the user names one; omit for the default (ניהול תכנון › משימות שוטפות)' },
      priority: { type: 'string', description: 'For task' },
      assignees: { type: 'array', items: { type: 'string' }, description: 'For task: team member names' },
      note: { type: 'string', description: 'For task: row comment' }
    },
    required: ['topic'], additionalProperties: false
  };

  const TOOLS = [
    {
      name: 'list_projects',
      title: 'Projects',
      description: 'The Project Hub projects the signed-in person can open: code, name and id, and which of them they manage (managed_by_me). Start here when the user names a project loosely.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true, openWorldHint: false },
      run(args, c) {
        const list = projectsFor(c.me, c.reg).map(p => ({ id: p.id, code: p.code, name: p.name, managed_by_me: managesProject(readJson(p.file), c.me) }));
        return { you: { name: c.me.name, role: c.me.role }, today: todayISO(), projects: list };
      }
    },
    {
      name: 'get_project',
      title: 'Project structure',
      description: 'One project\'s structure, needed before adding or changing tasks: its tracks and stages (task lists), the default stage for new tasks, the discipline / priority / status options, the team, and the update statuses.',
      inputSchema: { type: 'object', properties: { project: { type: 'string', description: 'Project code, name or id' } }, required: ['project'], additionalProperties: false },
      annotations: { readOnlyHint: true, openWorldHint: false },
      run(args, c) {
        const p = findProject(c.me, c.reg, args.project);
        const doc = readJson(p.file);
        const vis = l => l.filter(o => !o.hidden).map(o => ({ id: o.id, label: o.label }));
        const stages = stagesOf(doc);
        return {
          project: { id: p.id, code: p.code, name: p.name },
          today: todayISO(),
          stages: stages.map(s => ({ id: s.id, path: pathOf(s), groups: s.groups, default_for_new_tasks: s.default || undefined })),
          ...(inSections(doc) ? { layout: 'Section › sub-section (group) › task: the stages here are its Sections, with no tracks, disciplines or updates' } : {}),
          disciplines: inSections(doc) ? [] : vis(projList(doc, 'disciplines', c.reg)),
          priorities: vis(projList(doc, 'priorities', c.reg)),
          statuses: vis(projList(doc, 'statuses', c.reg)),
          update_statuses: Object.entries(EV_STATUSES).map(([id, label]) => ({ id, label })),
          team: teamOf(doc),
          contacts: contactsOf(doc),
          known_participants: [...pastParticipantTags(doc).values()].slice(-150).map(x => ({ as_written: x.as_written, tag: x.tag.label })),
          defaults: { stage: (stages.find(s => s.default) || (inSections(doc) && stages.length > 1 ? null : stages[0]) || {}).name, start_date: todayISO(), due_date: plusDays(todayISO(), 14) }
        };
      }
    },
    {
      name: 'search_tasks',
      title: 'Find tasks',
      description: 'Find tasks by words in the title, comment, updates or subtasks — in one project or in all of them. Open tasks only unless include_done. Returns ids for get_task / update_task.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Words to look for (Hebrew spelling variants match)' },
          project: { type: 'string', description: 'Limit to one project (code, name or id)' },
          stage: { type: 'string', description: 'Limit to a stage: "track › stage" or the stage name' },
          discipline: { type: 'string' },
          mine: { type: 'boolean', description: 'Only tasks assigned to the signed-in person' },
          include_done: { type: 'boolean' },
          limit: { type: 'integer', minimum: 1, maximum: 100, default: 30 }
        },
        additionalProperties: false
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
      run(args, c) {
        const projs = args.project ? [findProject(c.me, c.reg, args.project)] : projectsFor(c.me, c.reg);
        const words = bare(args.query || '').split(' ').filter(Boolean);
        const out = [];
        for (const p of projs) {
          const doc = readJson(p.file);
          const stageId = args.stage && args.project ? findStage(doc, args.stage).id : null;
          const discs = projList(doc, 'disciplines', c.reg);
          const sts = projList(doc, 'statuses', c.reg);
          const discId = args.discipline ? pickOption(discs, args.discipline, 'discipline') : null;
          eachTask(doc, (t, s, st) => {
            if (stageId && s.id !== stageId) return;
            const status = statusOf(t);
            if (!args.include_done && (status === 'C' || t.done)) return;
            const lu = latestUpdate(t.events);
            const owner = (lu && lu.assignee) || t.discipline || '';
            if (discId && t.discipline !== discId && owner !== discId) return;
            if (args.mine && !(t.assigneeIds || []).includes(c.me.id) && !(t.subtasks || []).some(x => !x.done && (x.assigneeIds || []).includes(c.me.id))) return;
            if (words.length) {
              const hay = bare([t.title, t.comment, textOf(t.description), ...(t.events || []).map(e => (e.title || '') + ' ' + (e.note || '')), ...(t.subtasks || []).map(x => x.title)].join(' '));
              if (!words.every(w => hay.includes(w))) return;
            }
            out.push({
              id: t.id, project: p.code, stage: pathOf(st, s), title: t.title,
              status: (sts.find(x => x.id === status) || {}).label || status,
              discipline: (discs.find(x => x.id === t.discipline) || {}).label || t.discipline || undefined,
              due: t.dueDate || undefined,
              latest_update: lu ? `${lu.date || ''} ${evLabel(lu.status)}${lu.title ? ' — ' + lu.title : ''}`.trim() : undefined,
              open_subtasks: (t.subtasks || []).filter(x => !x.done).length || undefined
            });
          });
        }
        const limit = Math.min(args.limit || 30, 100);
        return { count: out.length, tasks: out.slice(0, limit), truncated: out.length > limit || undefined };
      }
    },
    {
      name: 'get_task',
      title: 'Task details',
      description: 'Everything about one task: description, comment, dates, people, its update history (newest last) and subtasks.',
      inputSchema: { type: 'object', properties: { project: { type: 'string' }, task: { type: 'string', description: 'Task id (from search_tasks) or a unique part of its title' } }, required: ['project', 'task'], additionalProperties: false },
      annotations: { readOnlyHint: true, openWorldHint: false },
      run(args, c) {
        const p = findProject(c.me, c.reg, args.project);
        const doc = readJson(p.file);
        const { t, s, st } = findTask(doc, args.task);
        const discs = projList(doc, 'disciplines', c.reg), pris = projList(doc, 'priorities', c.reg), sts = projList(doc, 'statuses', c.reg);
        const lbl = (l, id) => id ? ((l.find(x => x.id === id) || {}).label || id) : undefined;
        const team = teamOf(doc);
        return {
          id: t.id, project: p.code, stage: pathOf(st, s), title: t.title,
          status: lbl(sts, statusOf(t)), priority: lbl(pris, t.priority), discipline: lbl(discs, t.discipline),
          start: t.startDate || undefined, due: t.dueDate || undefined,
          assignees: (t.assigneeIds || []).map(id => (team.find(m => m.id === id) || {}).name || id),
          comment: t.comment || undefined, description: textOf(t.description) || undefined,
          mails: (t.mails || (t.mail ? [t.mail] : [])).map(m => m.url || m) || undefined,
          updates: evChrono(t.events).slice(-15).map(e => ({ date: e.date, status: evLabel(e.status), owner: lbl(discs, e.assignee), title: e.title || undefined, note: e.note || undefined })),
          subtasks: (t.subtasks || []).map(x => ({ id: x.id, title: x.title, done: !!x.done, discipline: lbl(discs, x.discipline) })),
          from_meeting: t.sourceMeetingId ? (m => m ? `${m.date || ''} ${m.title || ''}`.trim() : undefined)((doc.meetings || []).find(m => m.id === t.sourceMeetingId)) : undefined,
          link: linkOf(c.base, p.id, s.id, t.id)
        };
      }
    },
    {
      name: 'create_tasks',
      title: 'Add tasks',
      description: 'Add one or more tasks to one project. Call get_project first, show the user the list you are about to add (title, stage, discipline, owner, due) and add only after they confirm. Defaults: the project\'s default stage, start today, due in 14 days, status "לא התחיל", and the discipline by the words of the title (ARCH when no word decides), so omit discipline unless the user names one.',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Project code, name or id' },
          tasks: {
            type: 'array', minItems: 1, maxItems: 50,
            items: {
              type: 'object',
              properties: {
                title: { type: 'string' },
                stage: { type: 'string', description: '"track › stage" or stage name or id; omit for the default stage. In a project divided into Sections: the Section, or "Section › sub-section" — required' },
                group: { type: 'string', description: 'Group (section) inside the stage; omit for the first' },
                discipline: { type: 'string' },
                priority: { type: 'string' },
                start_date: { type: 'string', description: 'YYYY-MM-DD' },
                due_date: { type: 'string', description: 'YYYY-MM-DD' },
                assignees: { type: 'array', items: { type: 'string' }, description: 'Team member names' },
                note: { type: 'string', description: 'Short comment shown in the task row' },
                description: { type: 'string', description: 'Longer text for the task\'s description' },
                mail_url: { type: 'string', description: 'Link to a related email' }
              },
              required: ['title'], additionalProperties: false
            }
          }
        },
        required: ['project', 'tasks'], additionalProperties: false
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      run(args, c) {
        canWrite(c.me);
        const p = findProject(c.me, c.reg, args.project);
        const made = writeProject(p, c.me, doc => {
          // Claude names the Section; the hub's own forms (runToolAs) fall to the first one
          if (inSections(doc) && !c.internal && stagesOf(doc).length > 1 && args.tasks.some(x => !x.stage)) throw new ToolError('This project is divided into Sections: give every task a stage. Sections: ' + stagesOf(doc).map(s => s.name).join(' | '));
          const plan = args.tasks.map(x => buildTask(doc, x, c));
          addTasks(doc, plan);
          return plan;
        });
        return {
          project: p.code + ' ' + p.name,
          created: made.map(x => ({ id: x.task.id, title: x.task.title, stage: x.path, due: x.task.dueDate, link: linkOf(c.base, p.id, x.sheetId, x.task.id) }))
        };
      }
    },
    {
      name: 'create_personal_tasks',
      title: 'Add personal tasks',
      description: 'Add one or more tasks to the signed-in person\'s own personal tasks (משימות אישיות, shown in המשימות שלי) — not to a project. Use when the user says "add to my personal tasks", "תוסיף לי משימה אישית", "תזכיר לי…" or names no project for something of their own. Show the list you are about to add (title, priority, due) and add only after they confirm. Defaults: start today, due in 14 days, priority בינונית, not placed in the plan (התכנון שלי) unless plan is given.',
      inputSchema: {
        type: 'object',
        properties: {
          tasks: {
            type: 'array', minItems: 1, maxItems: 50,
            items: {
              type: 'object',
              properties: {
                title: { type: 'string' },
                priority: { type: 'string', description: 'דחוף | גבוהה | בינונית | נמוכה (or the id)' },
                plan: WHEN_ARG,
                start_date: { type: 'string', description: 'YYYY-MM-DD' },
                due_date: { type: 'string', description: 'YYYY-MM-DD' },
                note: { type: 'string', description: 'Short comment shown in the task row' },
                description: { type: 'string', description: 'Longer text for the task\'s description' },
                mail_url: { type: 'string', description: 'Link to a related email' }
              },
              required: ['title'], additionalProperties: false
            }
          }
        },
        required: ['tasks'], additionalProperties: false
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      run(args, c) {
        const pris = personalPriorities();
        const made = args.tasks.map(x => {
          const title = String(x.title || '').trim();
          if (!title) throw new ToolError('Every task needs a title');
          checkDates(x.start_date, x.due_date);
          const start = x.start_date || todayISO();
          let due = x.due_date || plusDays(start, 14);
          if (due < start) due = start;
          // the shape of the page's newPersonalTask
          return {
            id: uid(), title, statusId: 'N', priority: pickOption(pris, x.priority, 'priority') || 'medium', discipline: null,
            startDate: start, dueDate: due, comment: String(x.note || '').trim(),
            ...(x.description ? { description: esc(x.description).replace(/\n/g, '<br>') } : {}),
            ...(x.mail_url ? { mails: [{ url: String(x.mail_url), added: todayISO() }] } : {}),
            done: false, taskType: 'simple', fieldValues: {}, subtasks: [], createdAt: todayISO(),
            activityLog: [logEntry(c.me, 'נוצרה דרך Claude')]
          };
        });
        const placed = args.tasks.map((x, i) => ['me:' + made[i].id, myPlan.entryFor(x.plan, todayISO())]).filter(([, e]) => e);
        writePersonal(c, doc => { doc.tasks = [...doc.tasks, ...made]; if (placed.length) setPlanKeys(doc, placed); });
        const plan = Object.fromEntries(placed);
        const link = c.base + '/project_hub_01?go=mytasks';
        return { list: 'משימות אישיות', created: made.map(t => ({ id: t.id, title: t.title, priority: (pris.find(p => p.id === t.priority) || {}).label, planned: myPlan.SECTIONS[myPlan.sectionOf(plan['me:' + t.id], todayISO())], due: t.dueDate, link })) };
      }
    },
    {
      name: 'list_personal_tasks',
      title: 'Personal tasks',
      description: 'The signed-in person\'s own personal tasks (משימות אישיות), open ones only unless include_done; due date first. Each shows where it stands in התכנון שלי (planned) and its subtasks.',
      inputSchema: { type: 'object', properties: { query: { type: 'string', description: 'Words in the title or comment' }, include_done: { type: 'boolean' } }, additionalProperties: false },
      annotations: { readOnlyHint: true, openWorldHint: false },
      run(args, c) {
        const doc = personalDoc(c);
        const words = bare(args.query || '').split(' ').filter(Boolean);
        const tasks = (doc.tasks || [])
          .filter(t => args.include_done || !(t.done || statusOf(t) === 'C'))
          .filter(t => !words.length || words.every(w => bare([t.title, t.comment].join(' ')).includes(w)))
          .sort((a, b) => (a.dueDate || '9999') < (b.dueDate || '9999') ? -1 : (a.dueDate || '9999') > (b.dueDate || '9999') ? 1 : 0)
          .map(t => personalBrief(t, planOf(doc)));
        return { count: tasks.length, tasks, link: c.base + '/project_hub_01?go=mytasks' };
      }
    },
    {
      name: 'update_personal_task',
      title: 'Update a personal task',
      description: 'Change one of the signed-in person\'s own personal tasks (משימות אישיות): title, status (בוצע closes it), priority, dates, comment, description, subtasks, or its place in התכנון שלי. Only what you pass changes. Confirm with the user before calling, unless they already said exactly what to change.',
      inputSchema: {
        type: 'object',
        properties: {
          task: { type: 'string', description: 'Task id (from get_my_plan or list_personal_tasks) or a unique part of its title' },
          title: { type: 'string' },
          status: { type: 'string', description: 'Status (id or label), e.g. בוצע' },
          priority: { type: 'string', description: 'דחוף | גבוהה | בינונית | נמוכה (or the id)' },
          start_date: { type: 'string', description: 'YYYY-MM-DD, or "" to clear it' },
          due_date: { type: 'string', description: 'YYYY-MM-DD, or "" to clear it' },
          note: { type: 'string', description: 'Replaces the row comment' },
          description: { type: 'string', description: 'Replaces the longer description' },
          add_subtasks: { type: 'array', items: { type: 'string' }, description: 'Titles of subtasks to add' },
          complete_subtasks: { type: 'array', items: { type: 'string' }, description: 'Subtask ids or titles to mark done' },
          add_mail_url: { type: 'string' },
          plan: WHEN_ARG
        },
        required: ['task'], additionalProperties: false
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      run(args, c) {
        const { task: ref, plan, description, add_subtasks: subs, ...rest } = args;
        if (rest.title != null && !rest.title.trim()) throw new ToolError('A task needs a title');
        if ((subs || []).some(x => !String(x).trim())) throw new ToolError('Every subtask needs a title');
        const lists = { statuses: officeData().lists.statuses, priorities: personalPriorities(), disciplines: officeData().lists.disciplines };
        const updated = writePersonal(c, doc => {
          const t = findPersonal(doc, ref);
          let n = changeTask(lists, t, { ...rest, ...(subs ? { add_subtasks: subs.map(title => ({ title })) } : {}) }, c);
          if (args.start_date === '') n.startDate = '';
          if (args.due_date === '') n.dueDate = '';
          if (description != null) n = { ...n, description: esc(description).replace(/\n/g, '<br>'), activityLog: [...(n.activityLog || []), logEntry(c.me, 'התיאור עודכן')] };
          doc.tasks = doc.tasks.map(x => x.id === t.id ? n : x);
          if (plan) setPlanKeys(doc, [['me:' + t.id, myPlan.entryFor(plan, todayISO())]]);
          return personalBrief(n, planOf(doc));
        });
        return { list: 'משימות אישיות', updated, link: c.base + '/project_hub_01?go=mytasks' };
      }
    },
    {
      name: 'delete_personal_task',
      title: 'Delete a personal task',
      description: 'Delete one of the signed-in person\'s own personal tasks. Only when they asked for a deletion: name the exact task (title, id) and get an explicit yes. A finished task is marked בוצע with update_personal_task, not deleted. A copy is kept on the server.',
      inputSchema: { type: 'object', properties: { task: { type: 'string', description: 'Task id — use the id, not a title, so the right task goes' } }, required: ['task'], additionalProperties: false },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      run(args, c) {
        const deleted = writePersonal(c, doc => {
          const t = doc.tasks.find(x => x.id === args.task);
          if (!t) throw new ToolError(`No personal task with id "${args.task}". Find it with list_personal_tasks and pass its id.`);
          const at = new Date().toISOString();
          const dir = path.join(DATA_DIR, 'deleted', 'personal', path.basename(personalFileOf(c.who), '.json'));
          fs.mkdirSync(dir, { recursive: true });
          writeJsonAtomic(path.join(dir, at.replace(/[:.]/g, '-') + '-' + t.id + '.json'), { deletedBy: c.me.name + ' (Claude)', at, plan: planOf(doc)['me:' + t.id] || null, task: t });
          doc.tasks = doc.tasks.filter(x => x.id !== t.id);
          setPlanKeys(doc, [['me:' + t.id, null]]);
          return { id: t.id, title: t.title };
        });
        return { list: 'משימות אישיות', deleted, kept_copy: true };
      }
    },
    {
      name: 'get_my_plan',
      title: 'My plan',
      description: 'The signed-in person\'s own planning screen (התכנון שלי, in המשימות שלי): the tasks they placed under היום / השבוע / בהמשך, from all their projects and their personal tasks (project "אישי") together. Use for "מה יש לי היום", "מה התכנון שלי השבוע", "מה על השולחן שלי". The heading is where they placed the task, not its deadline: due and days_late are separate, and rolled_from is an earlier day it was planned for and not finished. attention_counts says how many tasks press on the other side of the screen (דורש תשומת לב); pass include_attention to list them.',
      inputSchema: {
        type: 'object',
        properties: {
          section: { type: 'string', enum: Object.keys(myPlan.SECTIONS), description: 'Only one heading: today (היום), week (השבוע), later (בהמשך)' },
          project: { type: 'string', description: 'Only one project (code, name or id), or "אישי" for the personal tasks' },
          include_attention: { type: 'boolean', description: 'Also list דורש תשומת לב: late (באיחור), near (יעד קרוב), stuck (תקוע או עדכון מתעכב), urgent (דחוף). A task already in the plan carries planned' },
          include_rest: { type: 'boolean', description: 'Also list the open tasks that are neither planned nor pressing (שאר המשימות)' }
        },
        additionalProperties: false
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
      run(args, c) {
        const personal = personalDoc(c), prefs = personal.prefs || {};
        const only = !args.project ? null : isPersonalRef(args.project) ? 'me' : findProject(c.me, c.reg, args.project);
        const all = plannerRows(c, personal, only);
        // the screen's own choices: hidden projects, "כולל משימות הצוות", "כולל עדיפות גבוהה"
        const hide = only ? {} : prefs.mtHideProj || {};
        const rows = all.filter(r => !hide[r.projId === 'me' ? '__me' : r.projId]);
        const hidden = all.filter(r => hide[r.projId === 'me' ? '__me' : r.projId]);
        const pressable = rows.filter(r => r.mine || prefs.mtTeamToo !== false);
        const attention = {
          late: pressable.filter(r => r.pressure === 'late'),
          near: pressable.filter(r => r.pressure === 'near'),
          stuck: pressable.filter(r => r.pressure === 'stuck'),
          urgent: pressable.filter(r => r.level === 'urgent' || r.level === 'high' && !prefs.mtUrgentOnly)
        };
        const rest = pressable.filter(r => !r.section && !r.pressure && !Object.values(attention).some(l => l.includes(r)));
        const LIMIT = 60;
        const cut = {};
        const list = (name, l) => { if (l.length > LIMIT) cut[name] = l.length; return l.slice(0, LIMIT).map(r => r.out); };
        return {
          today: todayISO(),
          plan: Object.entries(myPlan.SECTIONS).filter(([id]) => !args.section || args.section === id)
            .map(([id, label]) => { const l = rows.filter(r => r.section === id); return { section: id, label, count: l.length, tasks: l.map(r => r.out) }; }),
          attention_counts: Object.fromEntries(Object.entries(attention).map(([k, l]) => [k, l.length])),
          ...(args.include_attention ? { attention: Object.fromEntries(Object.entries(attention).map(([k, l]) => [k, list(k, l)])) } : {}),
          rest_count: rest.length,
          ...(args.include_rest ? { rest: list('rest', rest) } : {}),
          ...(Object.keys(cut).length ? { cut_to_first: LIMIT, full_counts: cut } : {}),
          ...(hidden.length ? { hidden_on_screen: { projects: [...new Set(hidden.map(r => r.out.project))], planned_tasks: hidden.filter(r => r.section).length, note: 'The person hid these projects on the screen; pass project to read one.' } } : {}),
          link: c.base + '/project_hub_01?go=mytasks'
        };
      }
    },
    {
      name: 'list_my_plan',
      title: 'My plan: today and this week',
      description: 'The signed-in person\'s התכנון שלי from המשימות שלי as one flat list: what they placed under היום, then under השבוע, in the order the screen shows them. Always from all their projects, whatever is hidden or filtered on the screen. Each item: list, type (task, personal_task or exec_item), id, project_id (null for a personal task), title, status, priority, due and link. For בהמשך, for what needs attention or for one project, use get_my_plan.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true, openWorldHint: false },
      run(args, c) {
        const rows = plannerRows(c, personalDoc(c), null);
        const items = ['today', 'week'].flatMap(id => rows.filter(r => r.section === id).map(r => ({
          list: myPlan.SECTIONS[id],
          type: r.projId === 'me' ? 'personal_task' : r.exec ? 'exec_item' : 'task',
          id: r.out.id, project_id: r.projId === 'me' ? null : r.projId, title: r.out.title,
          status: r.out.status || null, priority: r.out.priority || null, due: r.out.due || null, link: r.out.link
        })));
        return { today: todayISO(), count: items.length, items };
      }
    },
    {
      name: 'set_my_plan',
      title: 'Change my plan',
      description: 'Place tasks in the signed-in person\'s own plan (התכנון שלי), move them between היום / מחר / השבוע / בהמשך, or take them out. Works for project tasks, execution items and personal tasks, several in one call. Private: it changes no date, status or owner, and nobody else sees it. When the user said which tasks go where, just do it; when the division is your suggestion, show it first and write after a yes.',
      inputSchema: {
        type: 'object',
        properties: {
          items: {
            type: 'array', minItems: 1, maxItems: 100,
            items: {
              type: 'object',
              properties: {
                task: { type: 'string', description: 'Task id (from get_my_plan, search_tasks…); with project, a unique part of the title also works' },
                project: { type: 'string', description: 'The task\'s project (code, name or id), or "אישי" for a personal task' },
                when: WHEN_ARG
              },
              required: ['task', 'when'], additionalProperties: false
            }
          }
        },
        required: ['items'], additionalProperties: false
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      run(args, c) {
        const today = todayISO();
        const changed = writePersonal(c, doc => {
          const out = args.items.map(x => {
            if (!Object.prototype.hasOwnProperty.call(myPlan.WHEN, x.when)) throw new ToolError(`Unknown when "${x.when}". Options: ` + Object.keys(myPlan.WHEN).join(', '));
            return { ...planTarget(c, doc, x), was: null, entry: myPlan.entryFor(x.when, today) };
          });
          for (const o of out) o.was = planOf(doc)[o.key];
          setPlanKeys(doc, out.map(o => [o.key, o.entry]));
          return out;
        });
        const label = p => p ? myPlan.SECTIONS[myPlan.sectionOf(p, today)] : myPlan.WHEN.none;
        return { changed: changed.map(o => ({ id: o.id, project: o.project, title: o.title, was: label(o.was), now: label(o.entry), planned_for: o.entry && o.entry.b === 'tomorrow' ? o.entry.d : undefined })), link: c.base + '/project_hub_01?go=mytasks' };
      }
    },
    {
      name: 'update_task',
      title: 'Update a task',
      description: 'Change one task: add an update to its update history (the usual way to record progress), set its status, change fields, add subtasks or tick them off. Confirm with the user before calling. An update\'s owner is a discipline (who holds the ball).',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string' },
          task: { type: 'string', description: 'Task id (from search_tasks) or a unique part of its title' },
          add_update: {
            type: 'object',
            properties: {
              text: { type: 'string', description: 'What happened' },
              update_status: { type: 'string', description: 'missing | progress | sent | comments | update | approved (or the Hebrew label)' },
              owner: { type: 'string', description: 'Discipline that now holds the ball; omit to keep the current one' },
              date: { type: 'string', description: 'YYYY-MM-DD, default today' },
              mail_url: { type: 'string' }
            },
            required: ['text'], additionalProperties: false
          },
          status: { type: 'string', description: 'Task status (id or label), e.g. בוצע' },
          title: { type: 'string' },
          priority: { type: 'string' },
          discipline: { type: 'string' },
          start_date: { type: 'string' },
          due_date: { type: 'string' },
          note: { type: 'string', description: 'Replaces the row comment' },
          assignees: { type: 'array', items: { type: 'string' } },
          add_subtasks: { type: 'array', items: { type: 'object', properties: { title: { type: 'string' }, discipline: { type: 'string' } }, required: ['title'], additionalProperties: false } },
          complete_subtasks: { type: 'array', items: { type: 'string' }, description: 'Subtask ids or titles to mark done' },
          add_mail_url: { type: 'string' }
        },
        required: ['project', 'task'], additionalProperties: false
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      run(args, c) {
        canWrite(c.me);
        const p = findProject(c.me, c.reg, args.project);
        const res = writeProject(p, c.me, doc => {
          const { t, s, st } = findTask(doc, args.task);
          const sts = projList(doc, 'statuses', c.reg);
          const n = changeTask(doc, t, args, c);
          putTask(doc, s.id, n);
          return { id: t.id, title: n.title, stage: pathOf(st, s), status: (sts.find(x => x.id === statusOf(n)) || {}).label, sheetId: s.id };
        });
        return { project: p.code + ' ' + p.name, updated: { ...res, sheetId: undefined, link: linkOf(c.base, p.id, res.sheetId, res.id) } };
      }
    },
    {
      name: 'delete_task',
      title: 'Delete a task',
      description: 'Delete one task (with its subtasks and updates) from a project. Only when the user asked for a deletion: first show them exactly which task (title, stage, id) and get an explicit yes for that task. A copy is kept on the server, so a mistaken delete can be restored by an administrator.',
      inputSchema: { type: 'object', properties: { project: { type: 'string' }, task: { type: 'string', description: 'Task id — use the id, not a title, so the right task goes' } }, required: ['project', 'task'], additionalProperties: false },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      run(args, c) {
        canWrite(c.me);
        const p = findProject(c.me, c.reg, args.project);
        const gone = writeProject(p, c.me, doc => {
          let hit = null;
          eachTask(doc, (t, s, st) => { if (t.id === args.task) hit = { t, s, st }; });
          if (!hit) throw new ToolError(`No task with id "${args.task}" in this project. Find it with search_tasks and pass its id.`);
          const at = new Date().toISOString();
          const dir = path.join(DATA_DIR, 'deleted', p.id);
          fs.mkdirSync(dir, { recursive: true });
          writeJsonAtomic(path.join(dir, at.replace(/[:.]/g, '-') + '-' + hit.t.id + '.json'), { project: { id: p.id, code: p.code, name: p.name }, sheetId: hit.s.id, stage: pathOf(hit.st, hit.s), deletedBy: c.me.name + ' (Claude)', at, task: hit.t });
          doc.sheets = doc.sheets.map(sh => sh.id === hit.s.id ? { ...sh, tasks: sh.tasks.filter(x => x.id !== hit.t.id) } : sh);
          return { id: hit.t.id, title: hit.t.title, stage: pathOf(hit.st, hit.s), subtasks: (hit.t.subtasks || []).length };
        });
        return { project: p.code + ' ' + p.name, deleted: gone, kept_copy: true };
      }
    },
    {
      name: 'list_meetings',
      title: 'Meetings',
      description: 'A project\'s meeting minutes (ישיבות), newest first: id, date, title, track and how many items became tasks, updates or principles.',
      inputSchema: { type: 'object', properties: { project: { type: 'string' }, query: { type: 'string', description: 'Words in the title or items' }, limit: { type: 'integer', minimum: 1, maximum: 50, default: 15 } }, required: ['project'], additionalProperties: false },
      annotations: { readOnlyHint: true, openWorldHint: false },
      run(args, c) {
        const p = findProject(c.me, c.reg, args.project);
        const doc = readJson(p.file);
        const words = bare(args.query || '').split(' ').filter(Boolean);
        const trackLabel = id => ((doc.tracks || []).find(t => t.id === id) || {}).label;
        const ms = (doc.meetings || []).filter(m => !words.length || words.every(w => bare([m.title, ...(m.items || []).map(i => i.topic)].join(' ')).includes(w)))
          .sort((a, b) => (b.date || '').localeCompare(a.date || ''));
        const limit = Math.min(args.limit || 15, 50);
        return {
          project: p.code + ' ' + p.name,
          count: ms.length,
          meetings: ms.slice(0, limit).map(m => ({ id: m.id, date: m.date, title: m.title || '(ללא כותרת)', track: trackLabel(m.trackId), items: (m.items || []).length, acted_on: (m.items || []).filter(i => i.itemType).length }))
        };
      }
    },
    {
      name: 'get_meeting',
      title: 'Meeting minutes',
      description: 'One meeting: participants and every item with what it became (task, update, subtask, principle, milestone) and links to the tasks.',
      inputSchema: { type: 'object', properties: { project: { type: 'string' }, meeting: { type: 'string', description: 'Meeting id, its date (YYYY-MM-DD) or part of its title' } }, required: ['project', 'meeting'], additionalProperties: false },
      annotations: { readOnlyHint: true, openWorldHint: false },
      run(args, c) {
        const p = findProject(c.me, c.reg, args.project);
        const doc = readJson(p.file);
        const m = findMeeting(doc, args.meeting);
        const discs = projList(doc, 'disciplines', c.reg);
        const taskById = {};
        eachTask(doc, (t, s) => { taskById[t.id] = { t, s }; });
        const linkedTask = it => {
          const id = it.createdTaskId || it.linkedTaskId || (Object.values(taskById).find(x => x.t.sourceMeetingItemId === it.id) || {}).t?.id;
          const hit = id && taskById[id];
          return hit ? { task: hit.t.title, link: linkOf(c.base, p.id, hit.s.id, hit.t.id) } : {};
        };
        return {
          id: m.id, date: m.date, title: m.title, track: ((doc.tracks || []).find(t => t.id === m.trackId) || {}).label,
          participants: (m.participants || []).map(x => { const w = x.role ? `${x.name} (${x.role})` : x.name; return x.tag ? { as_written: w, tag: x.tag.label } : w; }),
          recorded_by: m.recordedBy || undefined, distribution: m.distribution || undefined,
          items: meetingLayout(m).map(({ number, heading, item: it }) => heading ? { number, heading } : ({
            number, topic: it.topic,
            for: forLabel(discs, it),
            start: it.startDate || undefined, due: it.dueDate || undefined,
            became: it.itemType ? ITEM_ACTIONS[it.itemType] || it.itemType : undefined,
            ...(it.itemType && ['task', 'update', 'subtask'].includes(it.itemType) ? linkedTask(it) : {})
          }))
        };
      }
    },
    {
      name: 'meeting_brief',
      title: 'Brief before a meeting',
      description: 'What Claude needs to brief the user before a (weekly) project meeting: the last meeting\'s items and where each linked task stands now, what changed in the project\'s tasks over the past days (updates, status changes, new and finished tasks), open tasks that are late or stuck, and tasks and milestones due soon. Read only.',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string' },
          meeting: { type: 'string', description: 'The previous meeting to brief from (id, date or part of its title); default: the latest meeting up to today' },
          days: { type: 'integer', minimum: 1, maximum: 60, default: 7, description: 'How far back to look for changes' },
          since: { type: 'string', description: 'YYYY-MM-DD; instead of days' },
          days_ahead: { type: 'integer', minimum: 1, maximum: 60, default: 14, description: 'How far ahead to look for due dates' }
        },
        required: ['project'], additionalProperties: false
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
      run(args, c) {
        const p = findProject(c.me, c.reg, args.project);
        const doc = readJson(p.file);
        checkDates(args.since);
        const today = todayISO();
        const since = args.since || plusDays(today, -(args.days || 7));
        const until = plusDays(today, args.days_ahead || 14);
        const sinceMs = Date.parse(since + 'T00:00:00Z');
        const discs = projList(doc, 'disciplines', c.reg), sts = projList(doc, 'statuses', c.reg);
        const lbl = (list, id) => (list.find(o => o.id === id) || {}).label || id || undefined;
        const isDone = t => t.done || statusOf(t) === 'C';
        const daysBetween = (a, b) => Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86400000);
        const evText = e => `${e.date || ''} ${evLabel(e.status)}${e.title ? ' — ' + e.title : ''}${e.assignee ? ' (' + lbl(discs, e.assignee) + ')' : ''}`.trim();
        const all = [];
        // blank rows the page leaves behind (no title) are noise in a brief
        eachTask(doc, (t, s, st) => { if (String(t.title || '').trim()) all.push({ t, s, st }); });
        const card = ({ t, s, st }) => {
          const lu = latestUpdate(t.events);
          const late = !isDone(t) && t.dueDate && t.dueDate < today ? daysBetween(t.dueDate, today) : 0;
          return {
            title: t.title, stage: pathOf(st, s), discipline: lbl(discs, t.discipline), status: isDone(t) ? lbl(sts, 'C') : lbl(sts, statusOf(t)),
            due: t.dueDate || undefined, days_late: late || undefined,
            latest_update: lu ? evText(lu) : undefined,
            link: linkOf(c.base, p.id, s.id, t.id)
          };
        };
        const byId = Object.fromEntries(all.map(x => [x.t.id, x]));

        // the previous meeting and where each of its items stands now
        const pastMeetings = (doc.meetings || []).filter(m => (m.date || '') <= today).sort((a, b) => (b.date || '').localeCompare(a.date || ''));
        const last = args.meeting ? findMeeting(doc, args.meeting) : pastMeetings[0] || null;
        let lastOut = null;
        if (last) {
          const rows = meetingLayout(last).map(({ number, heading, item: it }) => {
            if (heading != null) return { number, heading };
            const tid = mtgTaskId(it, all);
            const hit = tid && byId[tid];
            return {
              number, topic: it.topic, for: forLabel(discs, it), due: it.dueDate || undefined,
              became: it.itemType ? ITEM_ACTIONS[it.itemType] || it.itemType : undefined,
              ...(hit ? { task: card(hit), task_done: isDone(hit.t) } : {})
            };
          });
          lastOut = { id: last.id, date: last.date, title: last.title || undefined, items: rows };
        }

        // what moved in the window: dated updates and the tasks' own activity log
        const changed = [];
        for (const x of all) {
          const ups = evChrono(x.t.events).filter(e => (e.date || '') >= since && (e.date || '') <= today);
          const acts = (x.t.activityLog || []).filter(l => typeof l.at === 'number' && l.at >= sinceMs);
          if (!ups.length && !acts.length) continue;
          const lastAt = Math.max(...ups.map(e => Date.parse(e.date + 'T12:00:00Z')), ...acts.map(l => l.at));
          changed.push({ lastAt, ...card(x), updates: ups.length ? ups.map(evText) : undefined,
            activity: acts.length ? acts.map(l => `${new Date(l.at).toISOString().slice(0, 10)} ${l.text}${l.user ? ' (' + l.user + ')' : ''}`) : undefined });
        }
        changed.sort((a, b) => b.lastAt - a.lastAt);

        const open = all.filter(x => !isDone(x.t));
        const lateOrStuck = open.filter(x => (x.t.dueDate && x.t.dueDate < today) || statusOf(x.t) === 'S').map(card)
          .sort((a, b) => (b.days_late || 0) - (a.days_late || 0));
        const dueSoon = open.filter(x => x.t.dueDate && x.t.dueDate >= today && x.t.dueDate <= until).map(card)
          .sort((a, b) => a.due.localeCompare(b.due));
        const milestones = (doc.licensingMilestones || []).filter(ms => !ms.done && ms.status !== 'done' && ms.date && ms.date <= until)
          .map(ms => ({ title: ms.title, date: ms.date, days_late: ms.date < today ? daysBetween(ms.date, today) : undefined }))
          .sort((a, b) => a.date.localeCompare(b.date));
        const cap = (list, n) => list.length > n ? { shown: list.slice(0, n), more: list.length - n } : list;
        return {
          project: p.code + ' ' + p.name, today, changes_since: since, due_until: until,
          last_meeting: lastOut || 'No meeting recorded yet',
          other_meetings_since: pastMeetings.filter(m => m !== last && (m.date || '') >= since).map(m => ({ id: m.id, date: m.date, title: m.title || undefined })),
          changed_tasks: cap(changed.map(({ lastAt, ...r }) => r), 60),
          late_or_stuck: cap(lateOrStuck, 60),
          due_soon: cap(dueSoon, 60),
          milestones_due: milestones
        };
      }
    },
    {
      name: 'create_meeting',
      title: 'Record a meeting',
      description: 'Record a meeting\'s minutes in the project (it appears under ישיבות) and, in the same step, turn its items into new tasks, updates or subtasks on existing tasks, planning principles or milestones — each linked back to the meeting. Items are the minutes word for word, numbered "1" (heading), "1.1" (item), "1.1.1" (sub-item). Before calling: get_project, then show the user a numbered table (item as written, responsible, due, what it becomes) and call only after they confirm. Only the items the user chose become a task, milestone or principle; every other item stays in the minutes with action "none".',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string' },
          title: { type: 'string', description: 'Meeting subject' },
          date: { type: 'string', description: 'YYYY-MM-DD, default today' },
          track: { type: 'string', description: 'Track the meeting belongs to (e.g. מסלול רישוי); omit for general' },
          participants: { type: 'array', maxItems: 60, description: 'Everyone listed as present, in the order of the minutes',
            items: { anyOf: [
              { type: 'string', description: '"name (role)" exactly as written' },
              { type: 'object', properties: {
                as_written: { type: 'string', description: '"name (role)" exactly as written in the minutes' },
                tag: { type: 'string', description: 'Who this is in the project: a team member or contact name (get_project team / contacts), or a discipline id or label when only the profession is known. Omit when unsure; the user tags it in the page.' }
              }, required: ['as_written'], additionalProperties: false }
            ] } },
          recorded_by: { type: 'string', description: 'Default: the signed-in person' },
          distribution: { type: 'string' },
          items: { type: 'array', minItems: 1, maxItems: 80, items: ITEM_SCHEMA }
        },
        required: ['project', 'title', 'items'], additionalProperties: false
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      run(args, c) {
        canWrite(c.me);
        const p = findProject(c.me, c.reg, args.project);
        checkDates(args.date);
        const res = writeProject(p, c.me, doc => {
          const date = args.date || todayISO();
          const title = String(args.title || '').trim();
          if ((doc.meetings || []).some(m => m.date === date && bare(m.title) === bare(title))) throw new ToolError(`A meeting "${title}" on ${date} already exists; use add_meeting_items to add to it.`);
          const team = teamOf(doc);
          const past = pastParticipantTags(doc);
          const participants = (args.participants || []).map(x => {
            const raw = typeof x === 'string' ? x : String((x && x.as_written) || '');
            const mm = /^(.*?)\s*\((.*)\)\s*$/.exec(raw);
            const name = (mm ? mm[1] : raw).trim(), role = mm ? mm[2].trim() : '';
            const member = team.find(m => bare(m.name) === bare(name));
            // a tag the user set by hand in an earlier meeting wins; then the one given here; then an earlier automatic one
            const before = past.get(bare(name));
            const given = participantTag(doc, c.reg, typeof x === 'string' ? (member ? member.name : '') : (x.tag || ''));
            const tag = before && before.tag.by === 'user' ? before.tag : given || (before ? before.tag : null);
            return { id: uid(), name, role: role || (member ? member.role : ''), isCustom: !(tag && tag.kind === 'person'), ...(tag ? { tag } : {}) };
          }).filter(x => x.name);
          const meeting = { id: uid(), trackId: findTrack(doc, args.track), title, date, participants, items: [], recordedBy: args.recorded_by || c.me.name, distribution: args.distribution || '', createdAt: new Date().toISOString(), createdVia: 'claude' };
          const items = applyItems(doc, meeting, args.items, c, c.base, p);
          doc.meetings = [...(doc.meetings || []), meeting];
          return { meeting, items };
        });
        const untagged = res.meeting.participants.filter(x => !x.tag).map(x => x.name);
        return { project: p.code + ' ' + p.name, meeting: { id: res.meeting.id, date: res.meeting.date, title: res.meeting.title, where: 'ניהול תכנון › ישיבות' }, participants_untagged: untagged.length ? untagged : undefined, items: res.items };
      }
    },
    {
      name: 'add_meeting_items',
      title: 'Add to a meeting',
      description: 'Add items to an existing meeting\'s minutes, with the same actions as create_meeting (task, update, subtask, principle, milestone, none). Confirm with the user first.',
      inputSchema: {
        type: 'object',
        properties: { project: { type: 'string' }, meeting: { type: 'string', description: 'Meeting id, date or part of its title' }, items: { type: 'array', minItems: 1, maxItems: 80, items: ITEM_SCHEMA } },
        required: ['project', 'meeting', 'items'], additionalProperties: false
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      run(args, c) {
        canWrite(c.me);
        const p = findProject(c.me, c.reg, args.project);
        const res = writeProject(p, c.me, doc => {
          const found = findMeeting(doc, args.meeting);
          const meeting = { ...found, items: [...(found.items || [])] };
          const items = applyItems(doc, meeting, args.items, c, c.base, p);
          doc.meetings = doc.meetings.map(m => m.id === meeting.id ? meeting : m);
          return { meeting, items };
        });
        return { project: p.code + ' ' + p.name, meeting: { id: res.meeting.id, date: res.meeting.date, title: res.meeting.title }, items: res.items };
      }
    },
    {
      name: 'list_exec_items',
      exec: true,
      title: 'Execution items',
      description: 'The execution track (מסלול ביצוע) log of one project: Issues (ISS), RFIs, submittals (SUB, הגשות) and General tasks (GEN, כללי); any of them may be marked as a contractor change / waiver request (ויתורים ושינויים) — number, status, who holds the ball and for how many working days. Open items only unless include_closed.',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string' },
          type: { type: 'string', description: 'issue | rfi | submittal | general | change (the marked change requests); omit for all' },
          query: { type: 'string', description: 'Words in the title or description' },
          include_closed: { type: 'boolean' }
        },
        required: ['project'], additionalProperties: false
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
      run(args, c) {
        const L = execGate(c.me);
        const p = findProject(c.me, c.reg, args.project);
        const doc = migratedExec(readJson(p.file));
        const type = pickExecType(L, args.type);
        const today = todayISO();
        const items = L.execLogTasks(doc).filter(t => (!type || (type === 'change' ? !!t.exChange : t.exType === type)) && (args.include_closed || !L.execTaskClosed(t, today))
          && (!args.query || bare(t.title + ' ' + textOf(t.description) + ' ' + (t.exChange ? (t.exChange.tenderSpec || '') + ' ' + (t.exChange.proposed || '') : '')).includes(bare(args.query))));
        items.sort((a, b) => (L.execWaitingT(b, today) - L.execWaitingT(a, today)) || ((a.exSeq || 0) - (b.exSeq || 0)));
        return { project: p.code + ' ' + p.name, today, count: items.length, items: items.map(i => execBrief(doc, c, L, i, today)) };
      }
    },
    {
      name: 'get_exec_item',
      exec: true,
      title: 'Execution item',
      description: 'One execution item in full: description, its updates in order (status, who got the ball, note; submittal round), the change request if it is one, and the finishes rows that link it.',
      inputSchema: { type: 'object', properties: { project: { type: 'string' }, item: { type: 'string', description: 'Number (RFI-004, SUB-2) or id' } }, required: ['project', 'item'], additionalProperties: false },
      annotations: { readOnlyHint: true, openWorldHint: false },
      run(args, c) {
        const L = execGate(c.me);
        const p = findProject(c.me, c.reg, args.project);
        const doc = migratedExec(readJson(p.file));
        const it = findExec(doc, args.item, L);
        const today = todayISO();
        return {
          project: p.code + ' ' + p.name,
          item: {
            ...execBrief(doc, c, L, it, today), description: textOf(it.description) || undefined,
            updates: L.exChrono(it.events).map(e => ({ date: e.date, status: EV_LABELS[e.status] || e.status, to: ballLabel(doc, c, e.assignee), title: e.title || undefined, note: e.note || undefined, round: e.round || undefined })),
            files: (it.attachments || []).length || undefined,
            finishes_rows: (doc.finishes || []).filter(r => r.submittalId === it.id || r.changeId === it.id).map(r => ({ id: r.id, element: r.element, material: r.material }))
          },
          link: execLinkOf(c.base, p.id, it.id)
        };
      }
    },
    {
      name: 'create_exec_item',
      exec: true,
      title: 'Open an execution item',
      description: 'Open a new Issue, RFI, submittal, General task or contractor change / waiver request in a project\'s execution log (a change request is a General task marked as one). It gets the next official number. opened_by is who raised it (a contractor RFI is opened_by contractor). Confirm with the user before calling.',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string' },
          type: { type: 'string', description: 'issue | rfi | submittal | general | change' },
          title: { type: 'string' },
          description: { type: 'string', description: 'The question / problem / what is submitted' },
          opened_by: PARTY_SCHEMA,
          ball_to: { ...PARTY_SCHEMA, description: 'Who must act now; default the architect when another party opened it, else the contractor' },
          due_date: { type: 'string', description: 'YYYY-MM-DD; default by type (RFI 7, submittal 10, change 7 working days)' },
          discipline: { type: 'string', description: 'Discipline (תחום) from get_project' },
          priority: { type: 'string', description: 'Priority (עדיפות) from get_project' },
          spec_section: { type: 'string', description: 'Spec / BOQ section' },
          tender_spec: { type: 'string', description: 'change: what the tender specified' },
          tender_ref: { type: 'string', description: 'change: tender clause' },
          proposed: { type: 'string', description: 'change: what the contractor proposes instead' }
        },
        required: ['project', 'type', 'title'], additionalProperties: false
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      run(args, c) {
        canWrite(c.me);
        const L = execGate(c.me);
        const p = findProject(c.me, c.reg, args.project);
        const type = pickExecType(L, args.type);
        checkDates(args.due_date);
        const res = writeProject(p, c.me, doc => {
          const openedBy = pickParty(L, args.opened_by || { party: type === 'issue' || type === 'general' ? 'architect' : 'contractor' }, 'opened_by');
          const ballP = args.ball_to ? pickParty(L, args.ball_to, 'ball_to') : { party: openedBy.party === 'architect' ? 'contractor' : 'architect', name: '' };
          const today = todayISO();
          const dd = execLogic().dueDays[type];
          const discipline = args.discipline ? pickOption(projList(doc, 'disciplines', c.reg), args.discipline, 'discipline') : '';
          const ballTo = L.execPartyDisc(ballP, { discipline }, execDiscs(doc, c.reg));
          let t = L.execNewTask(L.execLogTasks(doc), { type: type === 'change' ? 'general' : type, title: String(args.title).trim(), discipline, ownerId: c.me.id, ballTo,
            dueDate: args.due_date || (dd ? L.execAddWorkdays(today, dd) : ''), source: { kind: 'claude' } }, doc.execSeq, today);
          const description = String(args.description || '').trim();
          t = { ...t, description, priority: args.priority ? pickOption(projList(doc, 'priorities', c.reg), args.priority, 'priority') : '', createdById: c.me.id, exOpenedBy: openedBy,
            ...(args.spec_section ? { exSpec: String(args.spec_section) } : {}),
            events: t.events.map(e => ({ ...e, status: ballTo === 'ARCH' ? 'progress' : 'sent', note: description })) };
          if (type === 'change') t = L.execSetChange(t, { tenderSpec: String(args.tender_spec || ''), tenderRef: String(args.tender_ref || ''), proposed: String(args.proposed || '') });
          putExecTask(L, doc, t);
          doc.execSeq = L.execBumpSeqT(doc.execSeq, t);
          return execBrief(doc, c, L, t, today);
        });
        return { project: p.code + ' ' + p.name, created: res, link: execLinkOf(c.base, p.id, res.id) };
      }
    },
    {
      name: 'update_exec_item',
      exec: true,
      title: 'Update an execution item',
      description: 'Record what happened on an execution item, as an update in its log (each update says who holds the ball now): a reply (optionally passing the ball), an RFI answer, closing or reopening, a status (progress / sent / comments / approved), a new submittal round, a decision on a submittal or on a change request, and/or edits to its fields. Confirm with the user before calling.',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string' },
          item: { type: 'string', description: 'Number (RFI-004) or id' },
          action: { type: 'string', enum: ['reply', 'answer', 'close', 'reopen', 'status', 'new_revision', 'decide'], description: 'reply: a message in the thread; answer: the official RFI answer; close / reopen; status: set an Issue / RFI status; new_revision: the contractor resubmits (next Rev); decide: the architect\'s decision on the current submittal round or on a change request. Omit to edit fields only.' },
          text: { type: 'string', description: 'The message / answer / decision notes' },
          by: { ...PARTY_SCHEMA, description: 'Who wrote it; default the architect (you)' },
          ball_to: { ...PARTY_SCHEMA, description: 'reply / answer / reopen: who must act next' },
          status: { type: 'string', description: 'action status: progress (בעבודה) | sent (נשלח) | comments (יש הערות) | approved (מאושר — closes it)' },
          decision: { type: 'string', description: 'decide — submittal: approved | approved_notes | rejected; change: approved | approved_cond | rejected' },
          approved_text: { type: 'string', description: 'decide on a change: what was approved in practice (default: what was proposed)' },
          finish_row: { type: 'string', description: 'decide on an approved change: the finishes row it changes (id or words); it gets the change link and a "שונה לפי CHG-…" note' },
          fields: {
            type: 'object',
            properties: {
              title: { type: 'string' }, description: { type: 'string' }, due_date: { type: 'string' }, discipline: { type: 'string' }, priority: { type: 'string' }, spec_section: { type: 'string' },
              tender_spec: { type: 'string' }, tender_ref: { type: 'string' }, proposed: { type: 'string' }
            },
            additionalProperties: false
          }
        },
        required: ['project', 'item'], additionalProperties: false
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      run(args, c) {
        canWrite(c.me);
        const L = execGate(c.me);
        const p = findProject(c.me, c.reg, args.project);
        const f = args.fields || {};
        checkDates(f.due_date);
        const res = writeProject(p, c.me, doc => {
          const cur = findExec(doc, args.item, L);
          let it = { ...cur };
          const today = todayISO();
          const discs = execDiscs(doc, c.reg);
          const toDisc = b => L.execPartyDisc(b, it, discs);
          const by = args.by ? pickParty(L, args.by, 'by') : { party: 'architect', name: c.me.name };
          const ballTo = args.ball_to ? pickParty(L, args.ball_to, 'ball_to') : null;
          const text = String(args.text || '').trim();
          const note = by.party === 'architect' || !text ? text : L.execPartyLabel(by) + ': ' + text;
          const done = [];
          // fields first, so a decision on a change uses the edited proposal
          const set = (k, v, label) => { if (v != null && v !== it[k]) { it = { ...it, [k]: v }; done.push(label); } };
          if (f.title != null) set('title', String(f.title).trim(), 'כותרת');
          if (f.description != null) set('description', String(f.description), 'תיאור');
          if (f.due_date != null) set('dueDate', f.due_date, 'תאריך יעד');
          if (f.discipline != null) set('discipline', f.discipline ? pickOption(projList(doc, 'disciplines', c.reg), f.discipline, 'discipline') : '', 'תחום');
          if (f.priority != null) set('priority', f.priority ? pickOption(projList(doc, 'priorities', c.reg), f.priority, 'priority') : '', 'עדיפות');
          if (f.spec_section != null) set('exSpec', String(f.spec_section), 'סעיף מפרט');
          if (['tender_spec', 'tender_ref', 'proposed'].some(k => f[k] != null)) {
            if (!it.exChange) throw new ToolError('tender_spec / tender_ref / proposed belong to change requests only');
            const ch = { tender_spec: ['tenderSpec', 'במכרז'], tender_ref: ['tenderRef', 'סעיף מכרז'], proposed: ['proposed', 'מוצע'] };
            for (const [k, [key, label]] of Object.entries(ch)) if (f[k] != null && String(f[k]) !== (it.exChange[key] || '')) { it = L.execSetChange(it, { [key]: String(f[k]) }); done.push(label); }
          }
          const closed = L.execTaskClosed(it, today);
          const ball = L.execBall(it, today);
          const isDecided = it.exType === 'submittal' || !!it.exChange;
          let finRow = null;
          const a = args.action;
          if (a === 'reply' || a === 'answer') {
            if (a === 'answer' && it.exType !== 'rfi') throw new ToolError('answer is for RFIs; use reply');
            if (!text) throw new ToolError('A ' + a + ' needs text');
            const to = ballTo ? toDisc(ballTo) : a === 'answer' ? 'CONT' : (ball || 'ARCH');
            it = addEvent(it, { status: a === 'answer' || to !== 'ARCH' ? 'sent' : 'progress', assignee: to, note, ...(it.exType === 'submittal' ? { round: L.execRound(it) || 1 } : {}) });
            done.push(a);
          } else if (a === 'close') {
            if (isDecided) throw new ToolError(`${it.exNo} closes by a decision: use action decide`);
            if (closed) throw new ToolError(it.exNo + ' is already closed');
            it = addEvent(it, { status: 'approved', assignee: ball || 'ARCH', note });
            done.push(a);
          } else if (a === 'reopen') {
            if (!closed) throw new ToolError(it.exNo + ' is open');
            it = addEvent(it, { status: 'progress', assignee: ballTo ? toDisc(ballTo) : 'ARCH', note });
            if (it.exChange) it = L.execSetChange(it, { decision: 'requested', approvedText: '', decidedAt: '', decidedBy: '' });
            done.push(a);
          } else if (a === 'status') {
            if (isDecided) throw new ToolError(`${it.exNo} moves by rounds and decisions, not a manual status`);
            if (!args.status) throw new ToolError('Give the new status');
            const st = pickEvStatus(L, args.status);
            it = addEvent(it, { status: st, assignee: ballTo ? toDisc(ballTo) : (ball || 'ARCH'), note });
            done.push('סטטוס');
          } else if (a === 'new_revision') {
            if (it.exType !== 'submittal') throw new ToolError('new_revision is for submittals');
            if (closed) throw new ToolError(it.exNo + ' is approved; reopen it first');
            it = addEvent(it, { status: 'sent', assignee: 'ARCH', round: Math.max(1, L.execRound(it)) + 1, note: note || '' });
            done.push('סבב חדש');
          } else if (a === 'decide') {
            if (!args.decision) throw new ToolError('Give the decision');
            if (it.exChange) {
              const dec = pickExecStatus(L, 'change', args.decision);
              if (dec === 'requested' || dec === 'in_review') throw new ToolError('Decisions: approved, approved_cond, rejected');
              if (dec !== 'approved' && !text) throw new ToolError('A conditional approval or a rejection needs notes (text)');
              if (closed) throw new ToolError(it.exNo + ' is already decided; reopen it first');
              if (args.approved_text) it = L.execSetChange(it, { approvedText: String(args.approved_text).trim() });
              it = L.execDecideChangeT(it, { decision: dec, notes: text, approvedText: String(args.approved_text || '').trim(), name: c.me.name }, today);
              if (args.finish_row && dec !== 'rejected') finRow = findFinish(doc, args.finish_row);
            } else if (it.exType === 'submittal') {
              const dec = pickExecStatus(L, 'submittal', args.decision);
              if (dec === 'submitted') throw new ToolError('Decisions: approved, approved_notes, rejected');
              const last = L.exLatest(it.events, today);
              if (closed || (last && last.status === 'comments')) throw new ToolError(`${it.exNo} is already decided; a new decision needs a new round (new_revision)`);
              const round = L.execRound(it) || 1;
              it = dec === 'rejected' ? addEvent(it, { status: 'comments', assignee: 'CONT', title: 'נדחה – להגשה מחדש', note: text, round })
                : addEvent(it, { status: 'approved', assignee: ball || 'ARCH', title: dec === 'approved_notes' ? 'אושר עם הערות' : 'אושר', note: text, round });
            } else throw new ToolError('decide is for submittals and change requests; Issues / RFIs / General close with action close');
            done.push('החלטה');
          } else if (a) throw new ToolError('Unknown action ' + a);
          if (args.finish_row && !finRow) throw new ToolError('finish_row goes with deciding a change as approved / approved_cond');
          if (!done.length) throw new ToolError('Nothing to change: give an action and/or fields');
          putExecTask(L, doc, it);
          if (finRow) doc.finishes = L.finishApplyChange(doc.finishes.map(r => r.id === finRow.id ? { ...r, changeId: it.id } : r), it);
          return { item: execBrief(doc, c, L, it, today), changed: done, finish_row: finRow ? finRow.id : undefined };
        });
        return { project: p.code + ' ' + p.name, updated: res.item, changed: res.changed, finish_row: res.finish_row, link: execLinkOf(c.base, p.id, res.item.id) };
      }
    },
    {
      name: 'list_finishes',
      exec: true,
      title: 'Finishes schedule',
      description: 'A project\'s approved finishes schedule (לוח גמרים), split into exterior (גמרי חוץ) and interior (גמרי פנים) finishes, each by category: per row the element and location, material · finish · colour, supplier, approval date and status, and the linked submittal / change request. Row ids are for update_finish.',
      inputSchema: { type: 'object', properties: { project: { type: 'string' }, zone: { type: 'string', description: 'exterior (חוץ) | interior (פנים)' }, category: { type: 'string' }, query: { type: 'string', description: 'Words in any column' } }, required: ['project'], additionalProperties: false },
      annotations: { readOnlyHint: true, openWorldHint: false },
      run(args, c) {
        const L = execGate(c.me);
        const p = findProject(c.me, c.reg, args.project);
        const doc = migratedExec(readJson(p.file));
        const text = r => [r.category, r.element, r.location, r.material, r.finish, r.color, r.supplier, r.notes, r.specSection].join(' ');
        const zone = args.zone ? pickZone(L, args.zone) : null;
        const rows = (doc.finishes || []).filter(r => (!zone || L.finishZone(r) === zone) && (!args.category || bare(L.finishCat(r)).includes(bare(args.category))) && (!args.query || bare(text(r)).includes(bare(args.query))));
        return { project: p.code + ' ' + p.name, count: rows.length, rows: rows.map(r => finishBrief(doc, c, L, r)) };
      }
    },
    {
      name: 'update_finish',
      exec: true,
      title: 'Add or change a finishes row',
      description: 'Change a row in the finishes schedule (לוח גמרים) — material, finish, colour, supplier, approval date, notes, linked submittal or change — or add a new row (omit row). from_submittal fills a new row from an approved submittal\'s last decided round. Confirm with the user before calling. To add a photo or a signed document, use attach_file.',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string' },
          row: { type: 'string', description: 'Row id (from list_finishes) or words that identify one row; omit to add a row' },
          from_submittal: { type: 'string', description: 'New row only: the submittal number to fill it from' },
          zone: { type: 'string', description: 'exterior (גמרי חוץ) | interior (גמרי פנים); a new row defaults to interior' },
          category: { type: 'string', description: 'Exterior and interior: ריצוף, קירות, אלומיניום וזכוכית, תקרות, מסגרות. Interior only: נגרות, מחיצות קלות בשירותים, משטחים וכיורים, מעליות. Another name makes its own group.' },
          element: { type: 'string' }, location: { type: 'string' }, material: { type: 'string' }, finish: { type: 'string' },
          color: { type: 'string', description: 'Colour name / code, e.g. RAL 9016' },
          color_hex: { type: 'string', description: '#RRGGBB swatch' },
          supplier: { type: 'string' },
          approved_at: { type: 'string', description: 'YYYY-MM-DD, or "" to clear' },
          approved_by: { type: 'string' },
          spec_section: { type: 'string' },
          discipline: { type: 'string' },
          notes: { type: 'string', description: 'Replaces the notes' },
          submittal: { type: 'string', description: 'Link a submittal (number), or "" to unlink' },
          change: { type: 'string', description: 'Link a change request (number), or "" to unlink' }
        },
        required: ['project'], additionalProperties: false
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      run(args, c) {
        canWrite(c.me);
        const L = execGate(c.me);
        const p = findProject(c.me, c.reg, args.project);
        if (args.approved_at) checkDates(args.approved_at);
        if (args.color_hex && !/^#[0-9a-f]{6}$/i.test(args.color_hex)) throw new ToolError('color_hex is #RRGGBB');
        const res = writeProject(p, c.me, doc => {
          const isNew = !args.row;
          if (!isNew && args.from_submittal) throw new ToolError('from_submittal is for a new row (omit row)');
          let row;
          if (isNew) {
            if (args.from_submittal) {
              const s = findExec(doc, args.from_submittal, L);
              if (s.exType !== 'submittal') throw new ToolError(s.exNo + ' is not a submittal');
              const dup = (doc.finishes || []).find(r => r.submittalId === s.id);
              if (dup) throw new ToolError(`${s.exNo} already has a finishes row (${dup.id} ${dup.element}); change that row instead`);
              if (!L.execTaskClosed(s)) throw new ToolError(s.exNo + ' is not approved yet');
              row = L.finishFromSubmittalT(s);
            } else row = { id: uid(), zone: 'interior', category: '', element: '', location: '', material: '', finish: '', color: '', colorHex: '', supplier: '', approvedAt: '', approvedBy: '', files: [], image: null, submittalId: null, changeId: null, specSection: '', discipline: '', notes: '' };
          } else row = { ...findFinish(doc, args.row) };
          // a row from before the exterior / interior split is written in the new form
          row.zone = L.finishZone(row); row.category = L.finishCat(row);
          if (args.zone != null) row.zone = pickZone(L, args.zone);
          if (args.category != null) row.category = pickFinishCat(L, row.zone, args.category);
          for (const [k, key] of Object.entries(FINISH_FIELDS)) if (args[k] != null) row[key] = String(args[k]).trim();
          if (args.discipline != null) row.discipline = args.discipline ? pickOption(projList(doc, 'disciplines', c.reg), args.discipline, 'discipline') : '';
          const link = (ref, type) => {
            if (ref === '') return null;
            const it = findExec(doc, ref, L);
            const ok = type === 'change' ? !!it.exChange : it.exType === type;
            if (!ok) throw new ToolError(`${it.exNo} is not a ${type}`);
            return it.id;
          };
          if (args.submittal != null) row.submittalId = link(args.submittal, 'submittal');
          if (args.change != null) row.changeId = link(args.change, 'change');
          if (![row.element, row.material, row.category].some(x => String(x || '').trim())) throw new ToolError('A finishes row needs at least an element, a material or a category');
          doc.finishes = isNew ? [...(doc.finishes || []), row] : doc.finishes.map(r => r.id === row.id ? row : r);
          return { row: finishBrief(doc, c, L, row), added: isNew };
        });
        return { project: p.code + ' ' + p.name, ...res };
      }
    },    {
      name: 'attach_file',
      title: 'Attach a photo or file',
      description: 'A link where the person adds photos or files to one task or one finishes row (לוח גמרים) — from the phone\'s camera or gallery, or from any computer. You cannot pass the file itself: when the person wants a photo or file attached (even one they already sent you in the chat), call this and give them the link; they open it, pick the file, and it is saved straight into Project Hub. On a finishes row the first photo becomes the row\'s image when it has none (replace_image: replace it) and every other file goes to the row\'s documents. Images, PDF, Outlook .msg / .eml. The link is for this one task or row and works for 30 minutes. It changes nothing until a file is uploaded, so no confirmation is needed.',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string' },
          task: { type: 'string', description: 'Task id (from search_tasks) or a unique part of its title' },
          finish_row: { type: 'string', description: 'Finishes row id (from list_finishes) or words that identify one row' },
          replace_image: { type: 'boolean', description: 'Finishes row: the first photo replaces the row\'s current image' }
        },
        required: ['project'], additionalProperties: false
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      run(args, c) {
        canWrite(c.me);
        if (!args.task === !args.finish_row) throw new ToolError('Pass either task or finish_row (one of them)');
        const p = findProject(c.me, c.reg, args.project);
        const doc = readJson(p.file);
        let target;
        if (args.task) {
          const { t, s, st } = findTask(doc, args.task);
          target = { kind: 'task', id: t.id, label: t.title, where: pathOf(st, s), link: linkOf(c.base, p.id, s.id, t.id) };
        } else {
          execGate(c.me);
          const r = findFinish(doc, args.finish_row);
          target = { kind: 'finish', id: r.id, label: [r.category, r.element, r.location].filter(x => String(x || '').trim()).join(' · ') || r.material || r.id, where: 'לוח גמרים', link: `${c.base}/project_hub_01?project=${encodeURIComponent(p.id)}` };
        }
        const tok = rand(24);
        const exp = Date.now() + ATTACH_TTL;
        const st = loadStore();
        st.uploads[sha(tok)] = { who: c.who, projectId: p.id, project: p.code + ' ' + p.name, ...target, replaceImage: !!args.replace_image, exp, files: 0 };
        saveStore();
        return {
          project: p.code + ' ' + p.name,
          attach_to: (target.kind === 'task' ? 'task ' : 'finishes row ') + target.id + ' ' + target.label,
          upload_link: `${c.base}/attach?t=${tok}`,
          expires_at: new Date(exp).toISOString(),
          tell_the_user: 'Give the person this link to open and pick the photo or file; it is saved to the item as soon as it uploads.'
        };
      }
    }
  ];

  const INSTRUCTIONS = [
    'Project Hub is the task manager of KKARC, an architecture office. Talk with the user in Hebrew.',
    'A project has tracks (מסלולים) with stages (שלבים); each stage is a task list. New tasks go to the project\'s default stage ("ניהול תכנון › משימות שוטפות") unless the user names another.',
    'An internal management project (get_project returns layout) has no tracks, disciplines or updates: it is Section › sub-section (group) › task › subtask. Give each new task its Section and, when one fits, its sub-section; a task can also sit in the Section itself; ask when it is unclear. Progress there is the task\'s status and subtasks; add_update writes a dated line into the description.',
    'Before adding or changing anything, call get_project for the project, map what the user said onto its real stages, disciplines (תחום), priorities and team, and show a short table of exactly what you will write. Write only after the user confirms. Never invent a project, stage, discipline or person — ask.',
    'Meeting minutes (a PDF or text the user shares): work out the project (list_projects, get_project) and record the minutes word for word in Project Hub\'s meeting format with one create_meeting call (add_meeting_items for a meeting already there). Copy every item exactly as written; fix only what text extraction broke (reversed parentheses, dropped characters), never reword or summarise. Keep the document\'s structure in item numbers: each heading is an item numbered "1", "2"… whose topic is the heading, items under it "1.1", "1.2", sub-items "1.1.1". Header: subject as title, the date, recorded_by and distribution as written; participants as_written "name (role)" exactly as in the minutes, each with a tag for who it is in the project — the tag known_participants (get_project) gave the same person in earlier meetings (tags the user made; follow them, also for spelling variants), else the matching team member or contact from get_project (spelling variants and the role help), otherwise the discipline when only the profession is clear; leave the tag out when unsure, the user tags those in the page (the result lists them as participants_untagged; tell the user). Responsible (for): the project discipline closest to what is written — a profession maps directly, a name through that participant\'s role in the minutes; omit when nothing fits. Due: a date goes in due_date; anything else (מיידי, ל.ר) stays in the item text. The user decides which items become a task, a milestone (אבן דרך) or a planning principle (עקרון תכנון), usually in the same message as the file ("4 ו־7 משימות, 1 אבן דרך"); every other item is minutes only (action none). Do not propose conversions yourself; if the user did not say, ask once which items, listing the numbers. Tasks go to the default stage unless the user names another, with the due date the user gives (task_due_date), otherwise the default; the minutes keep their own date and responsible. Before writing, show the numbered table (number, item as written, responsible, due, what it becomes) and write after the user confirms. Updates or subtasks on existing tasks only when the user asks for them.',
    'Before a meeting ("תכין לי בריף לישיבה השבועית", "מה על השולחן לישיבה מחר"): call meeting_brief for the project (days = the time since the last meeting, 7 for a weekly one) and write the brief in Hebrew, in the chat, without writing anything to Project Hub. Order: two or three lines on where the project stands; the previous meeting\'s items that are still open, grouped by discipline / responsible, each with what happened since (the linked task\'s latest update) or "no progress recorded"; what moved this week; late or stuck tasks and decisions needed; what is due before the next meeting, milestones included; then a short proposed agenda. Quote item numbers from the minutes and give task links. Say plainly when there is no previous meeting or nothing changed; do not invent progress.',
    'Personal tasks (משימות אישיות) are the person\'s own private list, shown with their project tasks in המשימות שלי. When they ask for a task of their own ("תוסיף לי משימה אישית", "add to my personal tasks", "תזכיר לי…") or name no project for it, use create_personal_tasks — no project and no get_project needed — after showing what you will add; list_personal_tasks reads them, update_personal_task changes or closes one, delete_personal_task removes one. If it is unclear whether a task belongs to a project or to them, ask.',
    'The person\'s own plan (התכנון שלי, the planning screen of המשימות שלי) holds the tasks they mean to work on under היום / השבוע / בהמשך, project tasks and personal ones together. list_my_plan is the plain list of היום and השבוע from every project. For "מה יש לי היום / השבוע", "מה בתכנון שלי" call get_my_plan and answer under those same three headings, in that order, each task with its project (אישי for a personal one) and its deadline; mark what is late and what rolled over from an earlier day. For "תעביר להיום", "תדחה לשבוע", "תוציא מהתכנון" use set_my_plan — it moves the task in their plan only; a change of deadline is update_task (or update_personal_task). When asked to help plan the day or week, read with include_attention, propose a division, and write after a yes. A project task in the plan is finished with update_task (status בוצע); when shared_with names others, or not_assigned_to_me is set, say so and ask before closing it.',
    'Progress on an existing task is recorded as an update (update_task.add_update), not by editing the title. An update\'s owner is a discipline — who holds the ball after this step.',
    'Delete only when the user asked to delete: name the exact task (title, stage, id), get an explicit yes, then call delete_task with the id. Never delete to "clean up" on your own.',
    'Dates are YYYY-MM-DD. Defaults: start today, due in 14 days. After writing, give the user the task links.',
    'The execution track (מסלול ביצוע) is not tasks: Issues, RFIs, submittals (הגשות), contractor changes / waivers (ויתורים ושינויים) and the finishes schedule (לוח גמרים, חומרי גמר) have their own tools (list_exec_items, get_exec_item, create_exec_item, update_exec_item, list_finishes, update_finish) when the person has access. Read first, show what you will write, write after a yes.',
    'To add a photo or file to a task or a finishes row, call attach_file and give the person the link it returns: they pick the file there (camera, gallery or computer). You cannot send a file through the tools, even one shown to you in the chat.'
  ].join('\n');

  /* ── OAuth: storage ── */
  let store = null;
  function loadStore() {
    if (!store) {
      store = readJsonOrNew(STORE_FILE);
      store.clients = store.clients || {};
      store.codes = store.codes || {};
      store.tokens = store.tokens || {};
      store.uploads = store.uploads || {};
      if (!store.secret) { store.secret = rand(32); saveStore(); }
    }
    return store;
  }
  function saveStore() {
    const now = Date.now();
    for (const k of Object.keys(store.codes)) if (store.codes[k].exp < now) delete store.codes[k];
    for (const k of Object.keys(store.tokens)) if (store.tokens[k].exp < now) delete store.tokens[k];
    for (const k of Object.keys(store.uploads)) if (store.uploads[k].exp < now) delete store.uploads[k];
    writeJsonAtomic(STORE_FILE, store);
  }
  const baseOf = req => (SITE_MODE === 'cloud' ? 'https' : (req.headers['x-forwarded-proto'] || 'http')) + '://' + req.headers.host;
  /* Codes only ever go back to Claude (claude.ai / claude.com) or to a program on this computer. */
  function redirectAllowed(uri) {
    try {
      const u = new URL(uri);
      if (u.protocol === 'https:' && /^(?:[a-z0-9-]+\.)*(?:claude\.ai|claude\.com|anthropic\.com)$/i.test(u.hostname)) return true;
      if (u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)) return true;
      return false;
    } catch (e) { return false; }
  }
  const cors = res => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Mcp-Protocol-Version, Mcp-Session-Id');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Expose-Headers', 'WWW-Authenticate, Mcp-Session-Id');
  };
  const oauthError = (res, status, error, desc) => { res.setHeader('Cache-Control', 'no-store'); sendJson(res, status, { error, error_description: desc }); };

  function metadata(base) {
    return {
      issuer: base,
      authorization_endpoint: base + '/oauth/authorize',
      token_endpoint: base + '/oauth/token',
      registration_endpoint: base + '/oauth/register',
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: ['projects']
    };
  }

  async function register(req, res) {
    let body;
    try { body = JSON.parse(await readRequestBody(req) || '{}'); } catch (e) { return oauthError(res, 400, 'invalid_client_metadata', 'Body is not JSON'); }
    const uris = Array.isArray(body.redirect_uris) ? body.redirect_uris.map(String) : [];
    if (!uris.length || !uris.every(redirectAllowed)) return oauthError(res, 400, 'invalid_redirect_uri', 'Only Claude callbacks or this computer may receive codes');
    const st = loadStore();
    const id = 'c_' + rand(18);
    st.clients[id] = { redirect_uris: uris, name: String(body.client_name || 'Claude').slice(0, 80), created: Date.now() };
    saveStore();
    res.setHeader('Cache-Control', 'no-store');
    sendJson(res, 201, {
      client_id: id, client_id_issued_at: Math.floor(Date.now() / 1000), client_name: st.clients[id].name,
      redirect_uris: uris, grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none'
    });
  }

  function issueTokens(st, who, clientId) {
    const access = rand(32), refresh = rand(32), now = Date.now();
    const since = st.since || now;
    st.tokens[sha(access)] = { kind: 'access', who, client: clientId, exp: now + ACCESS_TTL, since };
    st.tokens[sha(refresh)] = { kind: 'refresh', who, client: clientId, exp: now + REFRESH_TTL, since };
    delete st.since;
    saveStore();
    return { access_token: access, token_type: 'Bearer', expires_in: Math.floor(ACCESS_TTL / 1000), refresh_token: refresh, scope: 'projects' };
  }

  async function token(req, res) {
    const raw = await readRequestBody(req);
    let f;
    if ((req.headers['content-type'] || '').includes('json')) { try { f = JSON.parse(raw || '{}'); } catch (e) { f = {}; } }
    else f = Object.fromEntries(new URLSearchParams(raw));
    const st = loadStore();
    if (f.grant_type === 'authorization_code') {
      const key = sha(f.code || '');
      const c = st.codes[key];
      delete st.codes[key];
      if (!c || c.exp < Date.now()) { saveStore(); return oauthError(res, 400, 'invalid_grant', 'The code is unknown or expired'); }
      if (c.client !== f.client_id || c.redirect_uri !== f.redirect_uri) { saveStore(); return oauthError(res, 400, 'invalid_grant', 'The code was issued to another client'); }
      const challenge = crypto.createHash('sha256').update(String(f.code_verifier || '')).digest('base64url');
      if (challenge !== c.challenge) { saveStore(); return oauthError(res, 400, 'invalid_grant', 'PKCE verification failed'); }
      res.setHeader('Cache-Control', 'no-store');
      return sendJson(res, 200, issueTokens(st, c.who, c.client));
    }
    if (f.grant_type === 'refresh_token') {
      const key = sha(f.refresh_token || '');
      const t = st.tokens[key];
      if (!t || t.kind !== 'refresh' || t.exp < Date.now() || (f.client_id && f.client_id !== t.client)) return oauthError(res, 400, 'invalid_grant', 'The refresh token is unknown or expired');
      delete st.tokens[key];
      st.since = t.since;
      res.setHeader('Cache-Control', 'no-store');
      return sendJson(res, 200, issueTokens(st, t.who, t.client));
    }
    return oauthError(res, 400, 'unsupported_grant_type', 'Use authorization_code or refresh_token');
  }

  /* The consent screen. It is reached with the Microsoft session (the server's gate sends
     anyone without one to sign in first), and its form carries a token bound to that
     person and these exact parameters, so another site cannot submit it for them. */
  const consentSig = (st, who, q) => crypto.createHmac('sha256', st.secret).update([who.email || who.name, q.client_id, q.redirect_uri, q.code_challenge, q.state || ''].join('\n')).digest('base64url');
  function authorize(req, res, url, user, body) {
    const q = body || Object.fromEntries(url.searchParams);
    const st = loadStore();
    const client = st.clients[q.client_id];
    if (!client) return htmlPage(res, 400, 'החיבור לא הוגדר כראוי', 'Claude לא נרשם מול Project Hub. נסו להוסיף את המחבר מחדש.');
    if (!q.redirect_uri || !client.redirect_uris.includes(q.redirect_uri)) return htmlPage(res, 400, 'כתובת חזרה לא מוכרת', 'הבקשה הגיעה עם כתובת חזרה שלא נרשמה.');
    const back = params => { const u = new URL(q.redirect_uri); for (const [k, v] of Object.entries(params)) if (v != null) u.searchParams.set(k, v); res.writeHead(302, { Location: u.toString(), 'Cache-Control': 'no-store' }); res.end(); };
    if (q.response_type !== 'code') return back({ error: 'unsupported_response_type', state: q.state });
    if (!q.code_challenge || (q.code_challenge_method || 'plain') !== 'S256') return back({ error: 'invalid_request', error_description: 'PKCE with S256 is required', state: q.state });
    const reg = readJson(REGISTRY);
    const me = identify(user, reg);
    if (req.method === 'POST') {
      const origin = req.headers.origin;
      if (origin && origin !== baseOf(req)) return htmlPage(res, 403, 'הבקשה נחסמה', 'האישור חייב להגיע מעמוד Project Hub עצמו.');
      if (q.csrf !== consentSig(st, user, q)) return htmlPage(res, 403, 'הבקשה נחסמה', 'פג תוקף העמוד. נסו שוב מ-Claude.');
      if (q.decision !== 'allow') return back({ error: 'access_denied', state: q.state });
      const code = rand(32);
      st.codes[sha(code)] = { client: q.client_id, redirect_uri: q.redirect_uri, challenge: q.code_challenge, who: { email: user.email, name: user.name }, exp: Date.now() + CODE_TTL };
      saveStore();
      return back({ code, state: q.state });
    }
    const hidden = ['response_type', 'client_id', 'redirect_uri', 'code_challenge', 'code_challenge_method', 'state', 'scope', 'resource']
      .filter(k => q[k] != null).map(k => `<input type="hidden" name="${k}" value="${esc(q[k])}">`).join('');
    const host = (() => { try { return new URL(q.redirect_uri).host; } catch (e) { return ''; } })();
    const roleHe = { viewer: 'צפייה בלבד', editor: 'עריכה', admin: 'מנהל', superadmin: 'Super Admin' }[me.role] || me.role;
    htmlPage(res, 200, 'חיבור Claude ל-Project Hub', `
      <p><b>${esc(client.name)}</b> מבקש לעבוד ב-Project Hub בשמך:</p>
      <div class="who">${esc(me.name)}${me.email ? ' · <span dir="ltr">' + esc(me.email) + '</span>' : ''} · הרשאה: ${esc(roleHe)}</div>
      <ul>
        <li>לקרוא את הפרויקטים והמשימות שפתוחים לך</li>
        ${ROLE_RANK[me.role] >= 1 ? '<li>להוסיף משימות, לעדכן אותן ולהוסיף תתי-משימות</li>' : ''}
        <li>כל שינוי יירשם על שמך, עם הסימון "Claude"</li>
      </ul>
      <form method="post" action="/oauth/authorize">${hidden}
        <input type="hidden" name="csrf" value="${esc(consentSig(st, user, q))}">
        <div class="btns"><button class="primary" name="decision" value="allow">אישור</button><button name="decision" value="deny">ביטול</button></div>
      </form>
      <p class="fine">החיבור יחזור אל <span dir="ltr">${esc(host)}</span>. אפשר לנתק אותו בכל עת בהגדרות של Claude.</p>`);
  }
  function htmlPage(res, status, title, body) {
    const html = `<!doctype html><html lang="he" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>:root{color-scheme:light dark}body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#eef3fb;font-family:"Segoe UI",Arial,sans-serif;color:#1e1f21}
.card{background:#fff;border-radius:16px;box-shadow:0 18px 44px -14px rgba(15,23,42,.3);padding:28px 30px;max-width:420px;width:calc(100% - 32px);box-sizing:border-box}
.head{display:flex;align-items:center;gap:10px;margin-bottom:14px}.head img{width:34px;height:34px}.head h1{font-size:18px;margin:0}
p{font-size:14px;line-height:1.6;margin:8px 0}.who{background:#f1f5fb;border:1px solid #dbe3f0;border-radius:10px;padding:9px 12px;font-size:13.5px;font-weight:600;margin:8px 0 12px}
ul{margin:0 0 16px;padding-inline-start:20px;font-size:13.5px;line-height:1.75;color:#3d4250}.btns{display:flex;gap:8px}
button{flex:1;font:inherit;font-size:14px;font-weight:700;padding:10px;border-radius:10px;border:1px solid #cfd6e3;background:#fff;color:#1e1f21;cursor:pointer}
button.primary{background:#2563EB;border-color:#2563EB;color:#fff}.fine{font-size:12px;color:#6b7280;margin-top:14px}
@media (prefers-color-scheme:dark){body{background:#0f141c;color:#e6e8eb}.card{background:#1a212c}.who{background:#222b38;border-color:#334}ul{color:#c2c8d2}button{background:#222b38;color:#e6e8eb;border-color:#3a4556}}</style></head>
<body><main class="card"><div class="head"><img src="/icon-192.png?v=cube" alt=""><h1>${esc(title)}</h1></div>${body}</main></body></html>`;
    res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'Content-Security-Policy': "frame-ancestors 'none'" });
    res.end(html);
  }

  /* ── a person's own connection, for Settings ← Claude ── */
  let lastUseSave = 0;
  const samePerson = (a, b) => a && b && (a.email ? String(a.email).toLowerCase() === String(b.email || '').toLowerCase() : !b.email && a.name === b.name);
  function handleConnection(req, res, url, user) {
    const st = loadStore();
    const now = Date.now();
    const mine = Object.entries(st.tokens).filter(([, t]) => t.exp > now && samePerson(t.who, user));
    if (url.pathname === '/api/claude-connection' && req.method === 'GET') {
      const used = mine.map(([, t]) => t.used || 0).reduce((a, b) => Math.max(a, b), 0);
      const since = mine.map(([, t]) => t.since || 0).filter(Boolean).reduce((a, b) => Math.min(a, b), Infinity);
      res.setHeader('Cache-Control', 'no-store');
      return sendJson(res, 200, { connected: mine.length > 0, since: since === Infinity ? null : since, lastUsed: used || null });
    }
    if (url.pathname === '/api/claude-connection/revoke' && req.method === 'POST') {
      for (const [k] of mine) delete st.tokens[k];
      // links for adding files were made through that connection
      for (const [k, u] of Object.entries(st.uploads)) if (samePerson(u.who, user)) delete st.uploads[k];
      saveStore();
      return sendJson(res, 200, { ok: true, revoked: mine.length });
    }
    return sendJson(res, 405, { error: 'Method not allowed' });
  }

  /* ── adding a file through a link from attach_file. Claude cannot carry the file, so the
     person opens the link (on the phone: camera or gallery) and the page posts it here.
     The link is the credential, like a bearer token: one task or finishes row, 30 minutes,
     a few files. Each upload acts as the person who asked, with their role at that moment. ── */
  function uploadOf(url) {
    const t = url.searchParams.get('t') || '';
    const u = t && loadStore().uploads[sha(t)];
    return u && u.exp > Date.now() ? u : null;
  }
  function attachInto(u, saved, name) {
    const reg = readJson(REGISTRY);
    let me, p;
    try { me = identify(u.who, reg); canWrite(me); p = findProject(me, reg, u.projectId); }
    catch (e) { if (e instanceof ToolError) throw new ToolError('אין לך הרשאה להוסיף קבצים לפרויקט הזה'); throw e; }
    return writeProject(p, me, doc => {
      if (u.kind === 'task') {
        let hit = null;
        eachTask(doc, (t, s) => { if (t.id === u.id) hit = { t, s }; });
        if (!hit) throw new ToolError('המשימה כבר לא קיימת בפרויקט');
        const n = { ...hit.t, attachments: [...(hit.t.attachments || []), { id: uid(), name, size: saved.bytes, type: saved.type, url: saved.url }],
          activityLog: [...(hit.t.activityLog || []), logEntry(me, `צורף קובץ "${name}"`)] };
        putTask(doc, hit.s.id, n);
        return 'file';
      }
      execGate(me);
      const row = (doc.finishes || []).find(r => r.id === u.id);
      if (!row) throw new ToolError('השורה כבר לא קיימת בלוח הגמרים');
      const n = { ...row };
      let as = 'file';
      if (/^image\//.test(saved.type) && (!row.image || (u.replaceImage && !u.replaced))) { n.image = { url: saved.url, name }; as = 'image'; u.replaced = true; }
      else n.files = [...(row.files || []), { id: uid(), url: saved.url, name }];
      doc.finishes = doc.finishes.map(r => r.id === n.id ? n : r);
      return as;
    });
  }
  async function handleAttachApi(req, res, url) {
    res.setHeader('Cache-Control', 'no-store');
    const u = uploadOf(url);
    if (!u) { sendJson(res, 410, { error: 'expired' }); return; }
    if (req.method === 'GET') { sendJson(res, 200, { project: u.project, kind: u.kind, label: u.label, where: u.where, link: u.link, exp: u.exp, files: u.files, max: ATTACH_MAX_FILES }); return; }
    if (req.method !== 'POST') { sendJson(res, 405, { error: 'Method not allowed' }); return; }
    if (u.files >= ATTACH_MAX_FILES) { sendJson(res, 429, { error: 'too_many' }); return; }
    const name = String(url.searchParams.get('name') || 'file').replace(/[\u0000-\u001f\\/]/g, '').slice(0, 120) || 'file';
    let buf;
    try { buf = await readRequestBuffer(req); } catch (e) { sendJson(res, 413, { error: 'too_large' }); return; }
    if (!buf.length) { sendJson(res, 400, { error: 'empty' }); return; }
    const saved = saveAttachment('project-hub-01', buf, req.headers['content-type'], name);
    if (!saved) { sendJson(res, 415, { error: 'type' }); return; }
    try {
      const as = attachInto(u, saved, name);
      u.files++;
      saveStore();
      sendJson(res, 200, { ok: true, as, url: saved.url });
    } catch (e) {
      if (!(e instanceof ToolError)) console.error('attach', e);
      sendJson(res, e instanceof ToolError ? 403 : 500, { error: e instanceof ToolError ? e.message : 'server_error' });
    }
  }
  function attachPage(res) {
    htmlPage(res, 200, 'צירוף קובץ', `
<p id="what" class="who" data-i18n-skip>…</p>
<p id="msg"></p>
<div class="btns" id="pick" hidden>
  <label class="primary btn"><span data-t="📷 צילום">📷 צילום</span><input type="file" accept="image/*" capture="environment" hidden></label>
  <label class="btn"><span data-t="🖼 תמונה או קובץ">🖼 תמונה או קובץ</span><input type="file" accept="image/*,application/pdf,.pdf,.msg,.eml" multiple hidden></label>
</div>
<ul id="done" data-i18n-skip></ul>
<p class="fine"><a id="back" hidden data-t="פתח ב-Project Hub">פתח ב-Project Hub</a></p>
<style>.btn{flex:1;display:block;text-align:center;font-size:14px;font-weight:700;padding:12px 10px;border-radius:10px;border:1px solid #cfd6e3;background:#fff;color:#1e1f21;cursor:pointer}
.btn.primary{background:#2563EB;border-color:#2563EB;color:#fff}#done{list-style:none;padding:0}#done li{font-size:13.5px;padding:4px 0}#msg.err{color:#b91c1c}
@media (prefers-color-scheme:dark){.btn{background:#222b38;color:#e6e8eb;border-color:#3a4556}.btn.primary{background:#2563EB;color:#fff}#msg.err{color:#f87171}}</style>
<script>
(function(){
var HE_EN={'צירוף קובץ':'Attach a file','📷 צילום':'📷 Take a photo','🖼 תמונה או קובץ':'🖼 Photo or file','פתח ב-Project Hub':'Open in Project Hub',
'משימה':'Task','לוח גמרים':'Finishes schedule','בחר תמונה או קובץ. הוא יישמר מיד.':'Pick a photo or file. It is saved straight away.',
'הקישור פג או כבר לא בתוקף. בקש מ-Claude קישור חדש.':'This link has expired. Ask Claude for a new one.','מעלה…':'Uploading…',
'נשמר':'Saved','נשמר כתמונת השורה':'Saved as the row’s image','הקובץ לא נשמר':'The file was not saved','סוג הקובץ לא נתמך (תמונה, PDF, msg, eml)':'Unsupported file type (image, PDF, msg, eml)',
'הקובץ גדול מדי':'The file is too large','אין לך הרשאה להוסיף קבצים לפרויקט הזה':'You may not add files to this project','הגעת למספר הקבצים המרבי לקישור הזה':'This link has reached its file limit','אפשר להוסיף עוד, או לסגור את הדף.':'You can add more, or close this page.'};
var en=false;try{en=localStorage.getItem('appLang')==='en'}catch(e){}
var T=function(h){return en&&HE_EN[h]||h};
if(en){document.documentElement.dir='ltr';document.documentElement.lang='en';document.title=T('צירוף קובץ');document.querySelector('h1').textContent=T('צירוף קובץ');
document.querySelectorAll('[data-t]').forEach(function(n){n.textContent=T(n.getAttribute('data-t'))});}
var t=new URLSearchParams(location.search).get('t')||'';var api='/api/attach?t='+encodeURIComponent(t);
var $=function(id){return document.getElementById(id)};var msg=function(s,err){$('msg').textContent=s;$('msg').className=err?'err':''};
fetch(api).then(function(r){if(!r.ok)throw 0;return r.json()}).then(function(i){
  var w=$('what');w.textContent='';[i.project,' · '+(i.kind==='task'?T('משימה'):T('לוח גמרים'))+': ',i.label].forEach(function(x,k){var e=document.createElement(k===1?'span':'bdi');e.textContent=x;w.appendChild(e)});
  $('back').href=i.link;$('back').hidden=false;$('pick').hidden=false;msg(T('בחר תמונה או קובץ. הוא יישמר מיד.'));
}).catch(function(){$('what').hidden=true;msg(T('הקישור פג או כבר לא בתוקף. בקש מ-Claude קישור חדש.'),true)});
/* phone photos: HEIC or very large pictures are redrawn as a JPEG of at most 2560px */
function shrink(f){return new Promise(function(ok){
  if(!/^image\\//.test(f.type)||f.type==='image/gif'||f.type==='image/svg+xml'||(f.size<3e6&&/^image\\/(jpeg|png|webp)$/.test(f.type)))return ok(f);
  var img=new Image(),u=URL.createObjectURL(f);img.onload=function(){var k=Math.min(1,2560/Math.max(img.width,img.height)),c=document.createElement('canvas');
  c.width=Math.round(img.width*k);c.height=Math.round(img.height*k);c.getContext('2d').drawImage(img,0,0,c.width,c.height);URL.revokeObjectURL(u);
  c.toBlob(function(b){ok(b?new File([b],f.name.replace(/\\.[^.]+$/,'')+'.jpg',{type:'image/jpeg'}):f)},'image/jpeg',.85)};img.onerror=function(){ok(f)};img.src=u;});}
var ERR={415:'סוג הקובץ לא נתמך (תמונה, PDF, msg, eml)',413:'הקובץ גדול מדי',429:'הגעת למספר הקבצים המרבי לקישור הזה',410:'הקישור פג או כבר לא בתוקף. בקש מ-Claude קישור חדש.'};
async function send(list){for(var i=0;i<list.length;i++){var f=await shrink(list[i]);msg(T('מעלה…')+' '+f.name);
  try{var r=await fetch(api+'&name='+encodeURIComponent(f.name),{method:'POST',headers:{'Content-Type':/^image\\//.test(f.type)?f.type:'application/octet-stream'},body:f});
    var j=await r.json().catch(function(){return{}});
    if(!r.ok){msg(T('הקובץ לא נשמר')+' — '+(ERR[r.status]?T(ERR[r.status]):(j.error?T(j.error):r.status)),true);return;}
    var li=document.createElement('li');li.textContent='✓ '+f.name+' — '+T(j.as==='image'?'נשמר כתמונת השורה':'נשמר');$('done').appendChild(li);
  }catch(e){msg(T('הקובץ לא נשמר'),true);return;}}
  msg(T('אפשר להוסיף עוד, או לסגור את הדף.'));}
document.querySelectorAll('input[type=file]').forEach(function(inp){inp.onchange=function(){var l=[].slice.call(inp.files||[]);inp.value='';if(l.length)send(l)}});
})();
</script>`);
  }

  /* ── /mcp ── */
  function bearerUser(req) {
    const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '');
    if (!m) return null;
    const st = loadStore();
    const t = st.tokens[sha(m[1].trim())];
    if (!t || t.kind !== 'access' || t.exp < Date.now()) return null;
    // "last used", for the person's own connection status; written at most every ten minutes
    t.used = Date.now();
    if (!lastUseSave || t.used - lastUseSave > 10 * 60 * 1000) { lastUseSave = t.used; saveStore(); }
    return t.who;
  }
  /* ── for the mail suggestions (mail.js): the same person, projects and tools as a Claude
     session, without OAuth — mail.js has already decided who is asking ── */
  function whoAmI(email, name) { return identify({ email, name }, readJson(REGISTRY)); }
  function mailContext(email, name) {
    const reg = readJson(REGISTRY);
    const me = identify({ email, name }, reg);
    return projectsFor(me, reg).map(p => {
      const doc = readJson(p.file);
      const tasks = [];
      for (const s of doc.sheets || []) {
        if (s.type !== 'list') continue;
        for (const t of s.tasks || []) if (statusOf(t) !== 'C') tasks.push({ id: t.id, title: String(t.title || '') });
      }
      return { id: p.id, code: p.code || '', name: p.name || '', mine: (doc.team || []).some(m => m.staffId === me.id), tasks: tasks.slice(-150) };
    });
  }
  /* The Outlook add-in's mail log: an email in a linked thread becomes an update on its task. It
     carries forward the status and owner of the update before it, so neither the task's derived
     status nor the ball moves (a bare "update" would send the page back to the raw statusId);
     `auto` marks it until the person makes it a real update or removes it. */
  function mailLog(email, name, projectId, taskId, entry) {
    const reg = readJson(REGISTRY);
    const me = identify({ email, name }, reg);
    canWrite(me);
    const p = findProject(me, reg, projectId);
    checkDates(entry.date);
    return writeProject(p, me, doc => {
      const { t, s } = findTask(doc, taskId);
      const date = entry.date || todayISO();
      const before = evChrono(t.events).filter(e => (e.date || '') <= date).pop();
      const ev = {
        id: uid(), status: (before && before.status) || 'update', assignee: (before && before.assignee) || t.discipline || '',
        date, title: String(entry.text || '').trim(), note: '', ...(entry.mail ? { mail: entry.mail } : {}), auto: true
      };
      putTask(doc, s.id, { ...t, events: [...(t.events || []), ev], activityLog: [...(t.activityLog || []), logEntry(me, 'נרשם אוטומטית מהמייל')] });
      return { eventId: ev.id };
    });
  }
  /* Remove an automatic mail entry (change null), or make it a real update: text, update status, owner. */
  function mailLogEdit(email, name, projectId, taskId, eventId, change) {
    const reg = readJson(REGISTRY);
    const me = identify({ email, name }, reg);
    canWrite(me);
    const p = findProject(me, reg, projectId);
    return writeProject(p, me, doc => {
      const { t, s } = findTask(doc, taskId);
      const ev = (t.events || []).find(e => e.id === eventId);
      if (!ev) throw new ToolError('That update is no longer on the task');
      if (!change) {
        if (!ev.auto) throw new ToolError('Only an automatic mail entry can be removed here');
        putTask(doc, s.id, { ...t, events: t.events.filter(e => e.id !== eventId), activityLog: [...(t.activityLog || []), logEntry(me, 'רישום אוטומטי מהמייל הוסר')] });
        return { removed: true };
      }
      const evs = Object.keys(EV_STATUSES);
      const ust = change.update_status ? (evs.find(k => k === change.update_status) || evs.find(k => norm(EV_STATUSES[k]) === norm(change.update_status))) : ev.status;
      if (!ust) throw new ToolError(`Unknown update status "${change.update_status}"`);
      const owner = change.owner != null ? pickOption(projList(doc, 'disciplines', reg), change.owner, 'discipline') : ev.assignee;
      const next = { ...ev, status: ust, assignee: owner || '', title: change.text != null ? String(change.text).trim() : ev.title };
      delete next.auto;
      putTask(doc, s.id, { ...t, events: t.events.map(e => e.id === eventId ? next : e), activityLog: [...(t.activityLog || []), logEntry(me, 'עדכון מהמייל אושר')] });
      return { eventId, status: ust };
    });
  }
  /* A line in a task's activity log, written from outside the page (the Outlook add-in's filing). */
  function taskLog(email, name, projectId, taskId, text) {
    const reg = readJson(REGISTRY);
    const me = identify({ email, name }, reg);
    canWrite(me);
    const p = findProject(me, reg, projectId);
    return writeProject(p, me, doc => {
      const { t, s } = findTask(doc, taskId);
      putTask(doc, s.id, { ...t, activityLog: [...(t.activityLog || []), logEntry(me, String(text).slice(0, 2000))] });
      return true;
    });
  }
  /* A project's document, read only, when this person can open the project (the filing reads its registerProjectId). */
  function projectDoc(email, name, projectId) {
    const reg = readJson(REGISTRY);
    const p = findProject(identify({ email, name }, reg), reg, projectId);
    return readJson(p.file) || {};
  }
  /* A file saved by the server (saveAttachment) added to one task, as the person — the add-in's way
     of attaching an email or its files. */
  function attachToTask(email, name, projectId, taskId, saved, fileName) {
    return attachInto({ who: { email, name }, projectId, kind: 'task', id: taskId }, saved, fileName);
  }
  /* The execution track as the Outlook add-in offers it: its item types and parties, or null when the track is
     not open to this person (or the page's execution logic cannot be read). */
  function execInfo(email, name) {
    const me = identify({ email, name }, readJson(REGISTRY));
    let lib;
    try { lib = execLogic(); } catch (e) { return null; }
    if (lib.trial && !lib.trial.includes(me.id)) return null;
    return {
      types: EXEC_TYPE_IDS.map(id => ({ id, label: lib.L.EXEC_TYPES[id].label, prefix: lib.L.EXEC_TYPES[id].prefix })),
      parties: lib.L.EXEC_PARTIES.map(x => ({ id: x.id, label: x.label })),
      due_workdays: lib.dueDays || {}
    };
  }
  /* A file the server saved (saveAttachment) added to an execution item the way the page opens one with files:
     on its opening message, and on a submittal also on its first round. */
  function attachToExec(email, name, projectId, itemId, saved, fileName) {
    const reg = readJson(REGISTRY);
    const me = identify({ email, name }, reg);
    canWrite(me);
    execGate(me);
    const p = findProject(me, reg, projectId);
    return writeProject(p, me, doc => {
      const L = execLogic().L;
      const it = L.execLogTasks(doc).find(x => x.id === itemId);
      if (!it) throw new ToolError('That execution item is no longer in the project');
      putExecTask(L, doc, { ...it, attachments: [...(it.attachments || []), { id: uid(), url: saved.url, name: fileName }] });
      return { id: itemId };
    });
  }
  function runToolAs(email, name, base, toolName, args) {
    const reg = readJson(REGISTRY);
    const tool = TOOLS.find(t => t.name === toolName);
    return tool.run(args, { me: identify({ email, name }, reg), who: { email, name }, reg, base, internal: true });
  }

  async function handleRpc(msg, c) {
    const reply = result => ({ jsonrpc: '2.0', id: msg.id, result });
    const fail = (code, message) => ({ jsonrpc: '2.0', id: msg.id, error: { code, message } });
    if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return fail(-32600, 'Invalid request');
    if (msg.id === undefined) return null; // a notification
    switch (msg.method) {
      case 'initialize': {
        const asked = msg.params && msg.params.protocolVersion;
        return reply({
          protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'project-hub', title: 'Project Hub', version: '1.6.0' },
          instructions: INSTRUCTIONS
        });
      }
      case 'ping': return reply({});
      case 'tools/list': return reply({ tools: TOOLS.filter(t => !t.exec || canExec(c.me)).map(({ run, exec, ...t }) => t) });
      case 'tools/call': {
        const name = msg.params && msg.params.name;
        const tool = TOOLS.find(t => t.name === name);
        if (!tool) return fail(-32602, 'Unknown tool: ' + name);
        try {
          const out = tool.run((msg.params && msg.params.arguments) || {}, c);
          return reply({ content: [{ type: 'text', text: JSON.stringify(out, null, 1) }], structuredContent: out, isError: false });
        } catch (e) {
          if (!(e instanceof ToolError)) console.error('mcp tool', name, e);
          return reply({ content: [{ type: 'text', text: e instanceof ToolError ? e.message : 'Internal error: ' + e.message }], isError: true });
        }
      }
      case 'resources/list': return reply({ resources: [] });
      case 'prompts/list': return reply({ prompts: [] });
      default: return fail(-32601, 'Method not found: ' + msg.method);
    }
  }
  async function mcp(req, res) {
    const base = baseOf(req);
    if (req.method === 'GET' || req.method === 'DELETE') { res.writeHead(405, { Allow: 'POST' }); res.end(); return; }
    if (req.method !== 'POST') { sendJson(res, 405, { error: 'Method not allowed' }); return; }
    const who = bearerUser(req);
    if (!who) {
      res.setHeader('WWW-Authenticate', `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource"`);
      sendJson(res, 401, { error: 'invalid_token', error_description: 'Sign in to Project Hub' });
      return;
    }
    let body;
    try { body = JSON.parse(await readRequestBody(req)); } catch (e) { sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); return; }
    const reg = readJson(REGISTRY);
    let c;
    try { c = { me: identify(who, reg), who, reg, base }; } catch (e) { sendJson(res, 500, { jsonrpc: '2.0', id: null, error: { code: -32603, message: e.message } }); return; }
    const batch = Array.isArray(body);
    const answers = [];
    for (const m of batch ? body : [body]) { const a = await handleRpc(m, c); if (a) answers.push(a); }
    if (!answers.length) { res.writeHead(202); res.end(); return; }
    sendJson(res, 200, batch ? answers : answers[0]);
  }

  /* Routes that run before the Microsoft-session gate: discovery, registration, token, /mcp. */
  function handlePublic(req, res, url) {
    const p = url.pathname;
    const isOurs = p === '/mcp' || p.startsWith('/.well-known/oauth-') || p === '/oauth/register' || p === '/oauth/token' || p === '/attach' || p === '/api/attach';
    if (!isOurs) return false;
    cors(res);
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return true; }
    const base = baseOf(req);
    if (p.startsWith('/.well-known/oauth-protected-resource')) { sendJson(res, 200, { resource: base + '/mcp', authorization_servers: [base], bearer_methods_supported: ['header'], scopes_supported: ['projects'], resource_name: 'Project Hub' }); return true; }
    if (p.startsWith('/.well-known/oauth-authorization-server')) { sendJson(res, 200, metadata(base)); return true; }
    const done = e => { console.error('mcp route', p, e); if (!res.headersSent) sendJson(res, 500, { error: 'server_error' }); };
    if (p === '/oauth/register') { if (req.method !== 'POST') { sendJson(res, 405, { error: 'Method not allowed' }); return true; } register(req, res).catch(done); return true; }
    if (p === '/oauth/token') { if (req.method !== 'POST') { sendJson(res, 405, { error: 'Method not allowed' }); return true; } token(req, res).catch(done); return true; }
    if (p === '/mcp') { mcp(req, res).catch(done); return true; }
    if (p === '/attach') { attachPage(res); return true; }
    if (p === '/api/attach') { handleAttachApi(req, res, url).catch(done); return true; }
    sendJson(res, 404, { error: 'Not found' });
    return true;
  }
  /* /oauth/authorize, after the gate: the person is signed in to Microsoft. */
  function handleAuthorize(req, res, url, user) {
    if (req.method === 'POST') {
      readRequestBody(req).then(raw => authorize(req, res, url, user, Object.fromEntries(new URLSearchParams(raw))))
        .catch(e => { console.error('authorize', e); if (!res.headersSent) sendJson(res, 500, { error: 'server_error' }); });
      return;
    }
    try { authorize(req, res, url, user); } catch (e) { console.error('authorize', e); if (!res.headersSent) sendJson(res, 500, { error: 'server_error' }); }
  }

  return { handlePublic, handleAuthorize, handleConnection, whoAmI, teamToday, mailContext, runToolAs, mailLog, mailLogEdit, taskLog, projectDoc, attachToTask, execInfo, attachToExec, ToolError, _test: { identify, projectsFor, projList, stagesOf, findStage, officeData, handleRpc } };
};
