// Run: node --test tests/split-admin-project.test.js
const test = require('node:test');
const assert = require('node:assert');
const { splitAdminProject } = require('../tools/split-admin-project.js');

const list = (id, name, track, titles, group = 't') => ({
  id, name, type: 'list', track,
  groups: [{ id: id + 't', name: 'משימות', adminKey: 'tasks' }, { id: id + 'i', name: 'רעיונות', adminKey: 'ideas' }],
  tasks: titles.map(t => ({ id: t, title: t, groupId: id + group, statusId: 'N', subtasks: [{ id: t + 's', title: 'x' }], description: 'd ' + t, fieldValues: {} }))
});
const source = () => ({
  projectName: 'AI R&D', projectMeta: { id: 'p1', kind: 'admin', code: 'AIRD' },
  tracks: [{ id: 'ongoing', trackValue: null, stageOrder: [] }, ...['REVIT', 'DB', 'SKETCH UP'].map(n => ({ id: n, label: n, trackValue: n, stageOrder: [] }))],
  sheets: [
    list('home', 'משימות שוטפות', null, []),
    list('topo', 'TOPOGRAPHY', 'REVIT', ['a', 'b']), list('dim', 'AUTO DIM', 'REVIT', []),
    list('db', 'DB', 'DB', ['c']), list('hours', 'HOURS REPORT', 'DB', ['d'], 'i'),
    list('gen', 'GENERAL', 'SKETCH UP', ['e'])
  ],
  fields: [], meetings: [{ id: 'm' }]
});
const plan = [
  { id: 'r', name: 'רוויט', code: 'R', from: ['REVIT'], sectionPerTool: true },
  { id: 'o', name: 'אחר', code: 'O', from: ['DB', 'sketch up'] }
];
const shape = d => d.sheets.map(s => [s.name, s.groups.map(g => [g.direct ? '' : g.name, s.tasks.filter(t => t.groupId === g.id).map(t => t.id).join()])]);

test('tools become Sections or sub-sections, and General is the Section itself', () => {
  const r = splitAdminProject(source(), { plan });
  assert.deepStrictEqual(r.problems, []);
  assert.deepStrictEqual(shape(r.projects[0]), [['TOPOGRAPHY', [['', 'a,b']]], ['AUTO DIM', [['', '']]]]);
  assert.deepStrictEqual(shape(r.projects[1]), [['DB', [['', 'c'], ['HOURS REPORT', 'd']]], ['SKETCH UP', [['', 'e']]]]);
  assert.deepStrictEqual(r.counts, { before: 5, after: 5, subtasksBefore: 5, subtasksAfter: 5 });
  assert.deepStrictEqual(r.leftBehind, ['meetings 1']);
  assert.deepStrictEqual(r.projects.map(d => [d.projectMeta.id, d.projectMeta.kind, d.projectMeta.layout]), [['r', 'admin', 'sections'], ['o', 'admin', 'sections']]);
});

test('the source is untouched and a second run gives the same result', () => {
  const s = source();
  const one = splitAdminProject(s, { plan, today: '2026-12-20' });
  assert.deepStrictEqual(s, source());
  assert.deepStrictEqual(one, splitAdminProject(s, { plan, today: '2026-12-20' }));
});

test('a category with tasks that the plan forgot is reported', () => {
  const r = splitAdminProject(source(), { plan: plan.slice(0, 1) });
  assert.match(r.problems.join('\n'), /DB, SKETCH UP[\s\S]*5 before, 2 after/);
  assert.throws(() => splitAdminProject(source(), { plan: [{ ...plan[0], from: ['NOPE'] }] }), /NOPE/);
});
