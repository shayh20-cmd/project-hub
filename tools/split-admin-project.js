// One-off: splits a פרויקט ניהול into several, one per broad area. Works on files only; the source is never written.
//   node tools/split-admin-project.js <project.json> <out-dir>
// PLAN says which category goes where. With sectionPerTool every small project of the category becomes a
// Section; otherwise the category is the Section and its small projects are sub-sections, where one called
// General (or like the category) is the Section itself. Task, subtask and group ids stay, so a person's own
// plan and the attachments still point at the same tasks.
const fs = require('fs');
const path = require('path');

const PLAN = [
  { id: 'pmrevit1226', name: 'רוויט', code: 'RVT', color: '#2563EB', from: ['REVIT'], sectionPerTool: true },
  { id: 'pmaitool1226', name: 'כלי AI', code: 'AIT', color: '#7C3AED', from: ['SKETCH UP', 'Site Note'] },
  { id: 'pmoffsys1226', name: 'מערכות המשרד', code: 'SYS', color: '#059669', from: ['PROJECT HUB', 'DB', 'ADMIN'] }
];
/* what a project holds besides its lists; the split leaves it in the source and says so */
const LEFT_BEHIND = ['meetings', 'goals', 'milestones', 'licensingGoals', 'licensingMilestones', 'standalonePrinciples', 'automations', 'inbox', 'projectNotepads'];

const low = s => String(s || '').trim().toLowerCase();

function adminLogic() {
  const html = fs.readFileSync(path.join(__dirname, '..', 'project_hub_01.html'), 'utf8');
  const m = html.match(/\/\* ═══ admin-logic ═══ \*\/([\s\S]*?)\/\* ═══ \/admin-logic ═══ \*\//);
  return new Function('uid', 'clone', 'CURRENT_USER', 'todayISO', m[1] + '\nreturn { adminToSections, adminSectionsOf };')(
    () => { throw new Error('the split takes every id from the source'); }, structuredClone, {}, () => '');
}

function splitAdminProject(source, { plan = PLAN, today = new Date().toISOString().slice(0, 10) } = {}) {
  const { adminToSections, adminSectionsOf } = adminLogic();
  const doc = adminToSections(structuredClone(source));
  const sections = adminSectionsOf(doc);
  const taken = new Set();
  const projects = plan.map(p => {
    const sheets = p.from.flatMap(name => {
      const sec = sections.find(s => low(s.name) === low(name));
      if (!sec) throw new Error('No category named ' + name);
      if (taken.has(sec.id)) throw new Error(name + ' is in the plan twice');
      taken.add(sec.id);
      const direct = sec.groups[0];
      const known = new Set(sec.groups.map(g => g.id));
      const homeOf = t => known.has(t.groupId) ? t.groupId : direct.id;
      const of = id => sec.tasks.filter(t => homeOf(t) === id);
      if (!p.sectionPerTool) {
        const own = sec.groups.filter(g => g.direct || ['general', 'כללי', low(name)].includes(low(g.name))).map(g => g.id);
        return [{
          ...sec,
          groups: sec.groups.filter(g => g.direct || !own.includes(g.id)),
          tasks: sec.tasks.map(t => own.includes(homeOf(t)) ? { ...t, groupId: direct.id } : t)
        }];
      }
      const loose = of(direct.id);
      return [
        ...(loose.length ? [{ ...sec, groups: [direct], tasks: loose.map(t => ({ ...t, groupId: direct.id })) }] : []),
        ...sec.groups.filter(g => !g.direct).map(g => ({ ...sec, id: 'as-' + g.id, name: g.name, groups: [{ ...g, name: 'כללי', direct: true }], tasks: of(g.id) }))
      ];
    });
    const names = sheets.map(s => low(s.name));
    if (new Set(names).size !== names.length) throw new Error('Two Sections share a name in ' + p.name);
    return {
      ...doc,
      ...Object.fromEntries(LEFT_BEHIND.map(k => [k, []])),
      automationLog: [],
      projectName: p.name,
      projectMeta: { ...doc.projectMeta, id: p.id, code: p.code, color: p.color, createdAt: today },
      sheets
    };
  });
  const tasksOf = d => (d.sheets || []).flatMap(s => s.tasks || []);
  const before = tasksOf(source), after = projects.flatMap(tasksOf);
  const problems = [];
  const left = sections.filter(s => !taken.has(s.id) && s.tasks.length).map(s => s.name);
  if (left.length) problems.push('Not in the plan, with tasks: ' + left.join(', '));
  const now = new Map(after.map(t => [t.id, t]));
  if (after.length !== before.length || now.size !== after.length) problems.push(`Tasks: ${before.length} before, ${after.length} after`);
  /* the conversion itself may change the group, the status of an idea and the kind of a bug, and nothing else */
  const body = ({ groupId, statusId, fieldValues, ...rest }) => JSON.stringify(rest);
  before.forEach(t => {
    const n = now.get(t.id);
    if (!n) problems.push('Missing: ' + t.title);
    else if (body(n) !== body(t)) problems.push('Changed: ' + t.title);
  });
  return {
    projects,
    problems,
    leftBehind: LEFT_BEHIND.filter(k => (source[k] || []).length).map(k => k + ' ' + source[k].length),
    counts: { before: before.length, after: after.length, subtasksBefore: before.flatMap(t => t.subtasks || []).length, subtasksAfter: after.flatMap(t => t.subtasks || []).length }
  };
}

module.exports = { splitAdminProject, PLAN };

if (require.main === module) {
  const [file, out] = process.argv.slice(2);
  if (!file || !out) { console.error('node tools/split-admin-project.js <project.json> <out-dir>'); process.exit(1); }
  const r = splitAdminProject(JSON.parse(fs.readFileSync(file, 'utf8')));
  r.projects.forEach(d => {
    console.log(`${d.projectName}: ${d.sheets.reduce((n, s) => n + s.tasks.length, 0)}`);
    d.sheets.forEach(s => console.log('  ' + s.name + ': ' + s.tasks.length + s.groups.filter(g => !g.direct).map(g => ` › ${g.name}: ${s.tasks.filter(t => t.groupId === g.id).length}`).join('')));
  });
  console.log(r.counts, r.leftBehind.length ? 'left in the source: ' + r.leftBehind.join(', ') : '');
  if (r.problems.length) { console.error(r.problems.join('\n')); process.exit(1); }
  fs.mkdirSync(out, { recursive: true });
  r.projects.forEach(d => fs.writeFileSync(path.join(out, d.projectMeta.id + '.json'), JSON.stringify(d), { flag: 'wx' }));
}
