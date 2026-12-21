// Run: node --test tests/admin-logic.test.js
// Loads the admin-logic block straight from project_hub_01.html, so the test runs the app's own code.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const html = fs.readFileSync(path.join(__dirname, '..', 'project_hub_01.html'), 'utf8');
const m = html.match(/\/\* ═══ admin-logic ═══ \*\/([\s\S]*?)\/\* ═══ \/admin-logic ═══ \*\//);
if (!m) throw new Error('admin-logic block not found in project_hub_01.html');
let n = 0;
const uid = () => 'id' + ++n;
const clone = v => v === undefined ? undefined : JSON.parse(JSON.stringify(v));
const CURRENT_USER = { id: 'st07', name: 'שי' };
const todayISO = () => '2026-12-16';
const L = new Function('uid', 'clone', 'CURRENT_USER', 'todayISO',
  m[1] + '\nreturn {ADMIN_STATUSES,ADMIN_KIND_FIELD,isAdminProject,parseCategories,buildAdminProject,adminToSections,adminSectionsOf,adminNameTaken,adminListOf,adminApplyList,adminAddSection,adminAddGroup,adminSubTaken,adminRenameGroup,adminRenameSection,adminDeleteSection,adminMoveSection,adminMoveGroup,adminDeleteGroup};'
)(uid, clone, CURRENT_USER, todayISO);

const src = {
  staff: [{ id: 'st07', name: 'שי', role: 'אדריכל', email: 's@x', phone: '1' }],
  priorities: [{ id: 'high', label: 'גבוהה' }],
  projectInfoFields: [],
  tracks: [{ id: 'licensing', label: 'מסלול רישוי', trackValue: 'licensing', stageOrder: ['x'] }],
  sheets: [{ id: 'x', name: 'תיק מידע', type: 'list', track: 'licensing', groups: [], tasks: [] }]
};
const meta = { id: 'p1', name: 'AI R&D', code: 'AIRD', color: '#2563EB', visibility: 'shared' };

/* the earlier shape: categories as tracks, small projects as lists of משימות / באגים / רעיונות */
const T = (id, groupId, x) => ({ id, groupId, title: id, statusId: 'N', subtasks: [], fieldValues: {}, ...x });
const oldList = (id, name, track, tasks) => ({
  id, name, type: 'list', track,
  groups: [{ id: id + 't', name: 'משימות', adminKey: 'tasks' }, { id: id + 'b', name: 'באגים', adminKey: 'bugs' }, { id: id + 'i', name: 'רעיונות', adminKey: 'ideas' }],
  tasks
});
const oldDoc = home => ({
  projectName: 'AI R&D',
  projectMeta: { id: 'p1', kind: 'admin' },
  tracks: [
    { id: 'ongoing', label: 'ניהול תכנון', trackValue: null, stageOrder: [] },
    { id: 'c1', label: 'REVIT', trackValue: 'c1', stageOrder: ['fam', 'topo'] },
    { id: 'c2', label: 'DB', trackValue: 'c2', stageOrder: [] }
  ],
  sheets: [
    oldList('home', 'משימות שוטפות', null, home || []),
    { id: 'd1', name: 'דאשבורד', type: 'dashboard', track: 'c1', groups: [], tasks: [] },
    oldList('topo', 'TOPOGRAPHY', 'c1', [
      T('a', 'topot', { subtasks: [{ id: 's1' }, { id: 's2' }], events: [{ id: 'e1' }] }),
      T('bug', 'topob'), T('idea', 'topoi'), T('ideaDev', 'topoi', { statusId: 'I' }),
      T('ideaDone', 'topoi', { statusId: 'N', done: true }), T('lost', 'nowhere')
    ]),
    oldList('fam', 'Families', 'c1', [])
  ],
  fields: [{ id: 'f9', title: 'שלי', type: 'text' }]
});
const allTasks = d => d.sheets.flatMap(s => s.tasks || []);
const newDoc = () => L.adminToSections(oldDoc());

test('parseCategories splits on commas, trims, drops empties and repeats', () => {
  assert.deepStrictEqual(L.parseCategories(' רוויט, DB ,,רוויט,עזרי תכנון '), ['רוויט', 'DB', 'עזרי תכנון']);
  assert.deepStrictEqual(L.parseCategories(''), []);
});

test('statuses keep the shared ids and add IDEA', () => {
  assert.deepStrictEqual(L.ADMIN_STATUSES.map(s => s.id), ['IDEA', 'N', 'I', 'R', 'C', 'S']);
});

test('a new admin project has a Section per name and nothing of architecture', () => {
  const doc = L.buildAdminProject(src, meta, ['REVIT', 'DB']);
  assert.ok(L.isAdminProject(doc));
  assert.strictEqual(doc.projectMeta.layout, 'sections');
  assert.deepStrictEqual(doc.sheets.map(s => [s.name, s.type, s.track, s.groups.map(g => g.name)]),
    [['REVIT', 'list', null, ['כללי']], ['DB', 'list', null, ['כללי']]]);
  assert.deepStrictEqual(doc.tracks.map(t => t.id), ['ongoing']);
  assert.ok(doc.combinedView.hiddenCols[L.ADMIN_KIND_FIELD]);
  assert.strictEqual(L.adminToSections(doc), doc);
});

test('no names gives one Section, כללי', () => {
  assert.deepStrictEqual(L.buildAdminProject(src, meta, []).sheets.map(s => s.name), ['כללי']);
});

test('conversion: categories become Sections, small projects sub-sections, in the saved order', () => {
  const doc = newDoc();
  assert.deepStrictEqual(doc.sheets.map(s => [s.name, s.track, s.groups.map(g => g.name)]),
    [['REVIT', null, ['כללי', 'Families', 'TOPOGRAPHY']], ['DB', null, ['כללי']]]);
  assert.deepStrictEqual(doc.tracks.map(t => t.id), ['ongoing']);
  assert.deepStrictEqual(doc.fields.map(f => f.id), ['f9', L.ADMIN_KIND_FIELD]);
  assert.ok(doc.sheets.every(s => s.groups.filter(g => g.direct).length === 1 && s.groups[0].direct));
});

test('conversion loses no task and no subtask, and every task sits in a real group', () => {
  const before = oldDoc([T('h', 'homet')]);
  const doc = L.adminToSections(before);
  assert.deepStrictEqual(allTasks(doc).map(t => t.id).sort(), allTasks(before).map(t => t.id).sort());
  const a = allTasks(doc).find(t => t.id === 'a');
  assert.strictEqual(a.subtasks.length, 2);
  assert.strictEqual(a.events.length, 1);
  const groups = new Set(doc.sheets.flatMap(s => s.groups.map(g => g.id)));
  assert.ok(allTasks(doc).every(t => groups.has(t.groupId)));
});

test('conversion: a planned idea becomes רעיון, other statuses stay, a bug is marked', () => {
  const by = Object.fromEntries(allTasks(newDoc()).map(t => [t.id, t]));
  assert.strictEqual(by.idea.statusId, 'IDEA');
  assert.strictEqual(by.ideaDev.statusId, 'I');
  assert.strictEqual(by.ideaDone.statusId, 'N');
  assert.strictEqual(by.a.statusId, 'N');
  assert.strictEqual(by.bug.fieldValues[L.ADMIN_KIND_FIELD], 'באג');
  assert.ok(!(L.ADMIN_KIND_FIELD in by.a.fieldValues));
});

test('conversion: משימות שוטפות goes away empty and becomes כללי with tasks', () => {
  assert.ok(!newDoc().sheets.some(s => s.name === 'כללי'));
  const doc = L.adminToSections(oldDoc([T('h', 'homet')]));
  assert.deepStrictEqual(doc.sheets.find(s => s.name === 'כללי').tasks.map(t => t.id), ['h']);
});

test('conversion gives the same result every time, and a second run changes nothing', () => {
  const one = newDoc();
  assert.deepStrictEqual(one, newDoc());
  assert.strictEqual(L.adminToSections(one), one);
  const arch = { projectMeta: {}, sheets: [] };
  assert.strictEqual(L.adminToSections(arch), arch);
});

test('conversion keeps sheets of other kinds and tells repeated category names apart', () => {
  const d = oldDoc();
  d.sheets.push({ id: 'td', type: 'tender', track: 'c1', cells: {} });
  d.tracks[2].label = 'revit';
  const doc = L.adminToSections(d);
  assert.ok(doc.sheets.some(s => s.id === 'td'));
  assert.deepStrictEqual(L.adminSectionsOf(doc).map(s => s.name), ['REVIT', 'revit 2']);
});

test('the list edit goes back to its Section; a new group joins the one before it', () => {
  const doc = newDoc();
  const list = L.adminListOf(doc);
  const at = list.groups.findIndex(g => g.name === 'Families');
  const groups = [...list.groups];
  groups.splice(at + 1, 0, { id: 'gx', name: 'חדש' });
  const tasks = list.tasks.map(t => t.id === 'a' ? { ...t, groupId: 'gx' } : t);
  const out = L.adminApplyList(doc, { groups, tasks });
  assert.deepStrictEqual(out.sheets[0].groups.map(g => g.name), ['כללי', 'Families', 'חדש', 'TOPOGRAPHY']);
  assert.strictEqual(allTasks(out).length, 6);
});

test('a task moved to a group of another Section changes lists; a task with a lost group stays put', () => {
  const doc = newDoc();
  const db = doc.sheets[1];
  const out = L.adminApplyList(doc, { tasks: L.adminListOf(doc).tasks.map(t => t.id === 'a' ? { ...t, groupId: db.groups[0].id } : t) });
  assert.deepStrictEqual(out.sheets[1].tasks.map(t => t.id), ['a']);
  const lost = L.adminApplyList(doc, { tasks: L.adminListOf(doc).tasks.map(t => t.id === 'a' ? { ...t, groupId: 'zzz' } : t) });
  assert.ok(lost.sheets[0].tasks.some(t => t.id === 'a'));
});

test('an edit that changes nothing gives the same Sections back', () => {
  const doc = newDoc();
  assert.deepStrictEqual(L.adminApplyList(doc, L.adminListOf(doc)), doc);
});

test('collapsing is per person: it never reaches the document', () => {
  const doc = newDoc();
  const out = L.adminApplyList(doc, { groups: L.adminListOf(doc).groups.map(g => ({ ...g, collapsed: true })) });
  assert.ok(out.sheets.every(s => s.groups.every(g => !g.collapsed)));
});

test('a group moves between Sections with its tasks', () => {
  const doc = newDoc();
  const topo = doc.sheets[0].groups.find(g => g.name === 'TOPOGRAPHY').id;
  const out = L.adminMoveGroup(doc, topo, doc.sheets[1].id, null);
  assert.deepStrictEqual(out.sheets.map(s => [s.groups.map(g => g.name), s.tasks.length]), [[['כללי', 'Families'], 0], [['כללי', 'TOPOGRAPHY'], 6]]);
  const back = L.adminMoveGroup(out, topo, doc.sheets[0].id, doc.sheets[0].groups[1].id);
  assert.deepStrictEqual(back.sheets[0].groups.map(g => g.name), ['כללי', 'TOPOGRAPHY', 'Families']);
  assert.strictEqual(back.sheets[0].tasks.length, 6);
});

test('deleting a sub-section takes its tasks, or leaves them in the Section itself', () => {
  const doc = newDoc();
  const topo = doc.sheets[0].groups.find(g => g.name === 'TOPOGRAPHY').id;
  assert.strictEqual(allTasks(L.adminDeleteGroup(doc, topo, false)).length, 0);
  const keep = L.adminDeleteGroup(doc, topo, true);
  assert.ok(keep.sheets[0].tasks.length === 6 && keep.sheets[0].tasks.every(t => t.groupId === keep.sheets[0].groups[0].id));
  assert.ok(keep.sheets[0].groups[0].direct);
});

test('Sections: add, rename, reorder, delete, and a name is used once', () => {
  let doc = newDoc();
  const r = L.adminAddSection(doc, 'ADMIN');
  doc = L.adminMoveSection(r.doc, r.id, doc.sheets[0].id);
  assert.deepStrictEqual(doc.sheets.map(s => s.name), ['ADMIN', 'REVIT', 'DB']);
  assert.ok(L.adminNameTaken(doc, ' revit '));
  assert.ok(!L.adminNameTaken(doc, 'REVIT', doc.sheets[1].id));
  doc = L.adminRenameSection(doc, r.id, 'משרד');
  const g = L.adminAddGroup(doc, r.id, 'טפסים');
  doc = L.adminRenameGroup(g.doc, g.id, 'נהלים');
  assert.ok(L.adminSubTaken(doc, r.id, 'נהלים ') && !L.adminSubTaken(doc, r.id, 'נהלים', g.id) && !L.adminSubTaken(doc, r.id, 'כללי'));
  assert.deepStrictEqual(doc.sheets[0].groups.map(g => g.name), ['כללי', 'נהלים']);
  assert.deepStrictEqual(L.adminDeleteSection(doc, r.id).sheets.map(s => s.name), ['REVIT', 'DB']);
});

test('a Section that came without a direct group gets one, with the same id each time', () => {
  const sec = (id, groups) => ({ id, name: id, type: 'list', track: null, groups, tasks: [] });
  const doc = { projectMeta: { kind: 'admin', layout: 'sections' }, sheets: [sec('a', [{ id: 'x', name: 'Families' }, { id: 'y', name: 'כללי' }]), sec('b', [{ id: 'z', name: 'TOPO' }])] };
  const out = L.adminToSections(doc);
  assert.deepStrictEqual(out.sheets.map(s => s.groups.map(g => [g.id, !!g.direct])), [[['y', true], ['x', false]], [['b-g', true], ['z', false]]]);
  assert.deepStrictEqual(out, L.adminToSections(doc));
  assert.strictEqual(L.adminToSections(out), out);
});
