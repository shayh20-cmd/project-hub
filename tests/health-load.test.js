// Workload column in Home → Project Health: the automatic estimate per project.
// Loads the page's own hpLoad / hpLoadLevel. Run: node --test tests/health-load.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const html = fs.readFileSync(path.join(__dirname, '..', 'project_hub_01.html'), 'utf8');
const fnSrc = name => { const i = html.indexOf('function ' + name + '('); if (i < 0) throw new Error(name + ' not found'); const j = html.indexOf('\n', i); return html.slice(i, j); };
const P = new Function([fnSrc('hpLoad'), fnSrc('hpLoadLevel')].join('\n') + '\nreturn {hpLoad, hpLoadLevel};')();

const TODAY = '2026-12-14';
const ME = { id: 'st07', name: 'שי הרשקוביץ' };
const isDone = t => t.done === true;
const msDone = m => m.status === 'done';
const load = (doc, m = null) => P.hpLoad(doc, TODAY, ME, m, isDone, msDone);
const list = tasks => ({ sheets: [{ type: 'list', tasks }] });

test('an empty project scores zero', () => {
  assert.deepStrictEqual(load({}).score, 0);
});

test('my open tasks count, overdue ones more, done ones not at all', () => {
  const r = load(list([
    { assigneeId: 'st07' },
    { assigneeIds: ['st07'], dueDate: '2026-12-01' },
    { assigneeId: 'st07', done: true },
    { assigneeId: 'st13' },
  ]));
  assert.strictEqual(r.parts.mine, 2);
  assert.strictEqual(r.parts.late, 1);
  assert.strictEqual(r.score, 5);
  assert.strictEqual(r.parts.team, 0);
});

test('unassigned open tasks count a little', () => {
  const r = load(list([{}, {}, {}, {}]));
  assert.strictEqual(r.parts.team, 4);
  assert.strictEqual(r.score, 2);
});

test('timeline updates and my own edits in the last 14 days count; older ones do not', () => {
  const at = d => new Date(d + 'T10:00:00Z').getTime();
  const r = load(list([{ done: true, events: [{ date: '2026-12-10' }, { date: '2026-11-01' }],
    activityLog: [{ at: at('2026-12-12'), user: ME.name }, { at: at('2026-12-12'), user: 'אחר' }] }]));
  assert.strictEqual(r.parts.recent, 2);
});

test('execution log items count like list tasks', () => {
  assert.strictEqual(load({ sheets: [{ type: 'execlog', tasks: [{ assigneeId: 'st07' }] }] }).parts.mine, 1);
});

test('meetings in the last 30 days count, more when I attended', () => {
  const r = load({ meetings: [
    { date: '2026-12-01', participants: [{ name: ME.name }] },
    { date: '2026-11-25', participants: [] },
    { date: '2026-10-01', participants: [{ name: ME.name }] },
  ] });
  assert.strictEqual(r.parts.meetings, 2);
  assert.strictEqual(r.parts.attended, 1);
  assert.strictEqual(r.score, 7);
});

test('a stage ending or a milestone due within 21 days counts', () => {
  const m = { activeDesign: { total: 30, remaining: 10 }, activeLic: { total: 30, remaining: 60 } };
  const r = load({ licensingMilestones: [{ date: '2026-12-20' }, { date: '2026-12-20', status: 'done' }, { date: '2027-03-01' }] }, m);
  assert.strictEqual(r.parts.deadlines, 2);
  assert.strictEqual(r.score, 6);
});

test('levels are relative to the busiest project, with floors', () => {
  assert.strictEqual(P.hpLoadLevel(3, 3), 'low');
  assert.strictEqual(P.hpLoadLevel(10, 10), 'med');
  assert.strictEqual(P.hpLoadLevel(30, 40), 'high');
  assert.strictEqual(P.hpLoadLevel(14, 40), 'med');
  assert.strictEqual(P.hpLoadLevel(8, 40), 'low');
});

const A = new Function(fnSrc('hpActivity') + '\nreturn hpActivity;')();

test('weekly activity buckets updates, edits and meetings back from today, oldest first', () => {
  const at = d => new Date(d + 'T10:00:00Z').getTime();
  const doc = {
    sheets: [{ type: 'list', tasks: [{ events: [{ date: '2026-12-14' }, { date: '2026-12-07' }, { date: '2026-09-01' }],
      activityLog: [{ at: at('2026-12-13') }] }] }],
    meetings: [{ date: '2026-12-01' }],
  };
  const w = A(doc, TODAY, 4);
  assert.strictEqual(w.length, 4);
  assert.deepStrictEqual(w[3], { ev: 1, ed: 1, mt: 0, total: 2 });   // 8–14 Dec
  assert.deepStrictEqual(w[2], { ev: 1, ed: 0, mt: 1, total: 2 });   // 1–7 Dec (7 and 13 days back)
  assert.strictEqual(w[1].total, 0);
  assert.strictEqual(w[0].total, 0);                                  // September is out of range
});

test('a project under execution adds a fixed amount, whatever its length', () => {
  const r = load({}, { exec: { active: true } });
  assert.strictEqual(r.parts.exec, 1);
  assert.strictEqual(r.score, 6);
  assert.strictEqual(load({}, { exec: { active: false, done: true } }).score, 0);
});
