/* מסך תכנון: the ⋯ menu of a touch screen, the licensing tag and the display choices, checked on the page's own code. */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const page = fs.readFileSync(path.join(__dirname, '..', 'project_hub_01.html'), 'utf8');
const dict = fs.readFileSync(path.join(__dirname, '..', 'i18n-dict.js'), 'utf8');
const cut = (a, b) => {
  const i = page.indexOf(a), j = page.indexOf(b, i);
  assert.ok(i > 0 && j > i, 'not found in the page: ' + a);
  return page.slice(i, j);
};

test('every script written inside the page parses', () => {
  for (const m of page.matchAll(/<script>([\s\S]*?)<\/script>/g)) new vm.Script(m[1]);
});

test('the licensing mark of a row is never saved on the task', () => {
  const mtClean = new Function(cut('const MT_KEYS', '/* One change to a task') + 'return mtClean;')();
  assert.deepStrictEqual(mtClean({ id: 't', __src: 'proj', __origGroupId: 'g', __lic: true, title: 'א' }), { id: 't', groupId: 'g', title: 'א' });
});

test('the row and the question row both show the licensing tag', () => {
  assert.ok(cut('function MtpRow({', 'function MtPlanner({').includes('t.__lic && !showStage && h(MtpLicTag)'));
});

test('no display checkbox is left on the planner itself', () => {
  assert.ok(!cut('function MtPlanner({', '/* the projects shown in').includes('"checkbox"'));
});

test('the new texts have English', () => {
  for (const s of ['מה להציג בכל צד', 'גלוי למנהלי הפרויקטים', 'לא מוצג לאף אחד', '{n} משימות צוות לא מוצגות', 'רישוי', 'פעולות'])
    assert.ok(dict.includes(`"${s}": "`), s);
});

test('every kind of row on a side takes its columns from the one list', () => {
  const planner = cut('function MtpRow({', '/* the projects shown in');
  assert.ok(!/gridTemplateColumns: (?!mtpCols\(|cols\b)/.test(planner));
  const cols = touch => new Function('MTP_TOUCH', cut('const mtpCols', 'function MtpRow({') + 'return mtpCols;')(touch);
  assert.strictEqual(cols(false)(false, false).split(' ').length, 5);
  assert.strictEqual(cols(false)(false, true).split(' ').length, 6);
});

test('a task is on the planner once: what is planned leaves the attention side, and דחוף is only a tag', () => {
  const planner = cut('function MtPlanner({', '/* the projects shown in');
  assert.ok(planner.includes('const open = tasks.filter(t => !mtpPlanOf(t, plan, today));'));
  assert.ok(!planner.includes('a-urgent'));
  assert.ok(!page.includes('כולל עדיפות גבוהה'));
});

test('one row for a task in every section; an open update is answered from its time label', () => {
  assert.ok(!page.includes('MtpAskRow'));
  const row = cut('function MtpRow({', 'function MtPlanner({');
  assert.ok(row.includes('h(MtpMenuList, { items: answers, close })'));
  assert.ok(row.includes("ask.onAnswer(t, 'done', ball.cur.id, null) : onDone(t)"));
  assert.ok(cut('function MtTeamDay({', '/* grip, project').includes('mtpCols(true, true)'));
});
