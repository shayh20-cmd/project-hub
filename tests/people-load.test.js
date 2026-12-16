// Portfolio → Team and workload: how loaded a project makes one employee, from their own work only.
// Loads the page's own hpPersonLoad. Run: node --test tests/people-load.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const html = fs.readFileSync(path.join(__dirname, '..', 'project_hub_01.html'), 'utf8');
const i = html.indexOf('function hpPersonLoad(');
const hpPersonLoad = new Function(html.slice(i, html.indexOf('\n', i)) + '\nreturn hpPersonLoad;')();

const TODAY = '2026-12-14';
const WHO = { ids: ['st13', 'entry1'], names: ['Dana'] };
const load = (doc, m = null) => hpPersonLoad(doc, TODAY, WHO, m, t => t.done === true, x => x.status === 'done');
const list = tasks => ({ sheets: [{ type: 'list', tasks }] });

test('counts only the person\'s own open tasks, overdue ones double', () => {
  const r = load(list([
    { assigneeId: 'st13' },
    { assigneeIds: ['x', 'entry1'], dueDate: '2026-12-01' },
    { assigneeId: 'st13', done: true },
    { assigneeId: 'st07' },
    {},
  ]));
  assert.strictEqual(r.parts.open, 2);
  assert.strictEqual(r.parts.late, 1);
  assert.strictEqual(r.score, 6);
});

test('edits count for their author, up to 10', () => {
  const log = (user, n) => Array.from({ length: n }, () => ({ user, at: Date.parse('2026-12-10T10:00:00Z') }));
  assert.strictEqual(load(list([{ activityLog: [...log('Dana', 3), ...log('Noa', 9)] }])).score, 3);
  assert.strictEqual(load(list([{ activityLog: log('Dana', 40) }])).score, 10);
});

test('a meeting counts only for those who attended', () => {
  const at = name => load({ meetings: [{ date: '2026-12-01', participants: [{ name }] }] }).score;
  assert.strictEqual(at('Dana'), 3);
  assert.strictEqual(at('Noa'), 0);
});

test('deadlines and a running site weigh only on someone active in the project', () => {
  const m = { exec: { active: true }, activeDesign: { total: 50, remaining: 10 } };
  assert.strictEqual(load({}, m).score, 0);
  assert.strictEqual(load(list([{ assigneeId: 'st13' }]), m).score, 2 + 3 + 3);
});

test('the page decides what late means: a stuck task counts with no due date', () => {
  const r = hpPersonLoad(list([{ assigneeId: 'st13', statusId: 'S' }]), TODAY, WHO, null, () => false, () => false, t => t.statusId === 'S');
  assert.strictEqual(r.parts.late, 1);
  assert.strictEqual(r.score, 4);
});
