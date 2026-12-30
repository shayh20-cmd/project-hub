/* עדכון מתעכב answered in one click — runs the page's own functions, cut out of project_hub_01.html by name. */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const page = fs.readFileSync(path.join(__dirname, '..', 'project_hub_01.html'), 'utf8');
const between = (a, b) => {
  const i = page.indexOf(a);
  const j = page.indexOf(b, i);
  assert.ok(i > 0 && j > i, 'not found in the page: ' + a);
  return page.slice(i, j);
};
const TODAY = '2026-12-30';
const make = user => new Function('CURRENT_USER', `
  let n=0;const uid=()=>'new'+(++n);const todayISO=()=>'${TODAY}';
  ${between('function evChrono(', 'function latestUpdateOf(')}
  ${between('function appendUpdate(', '/*#__PURE__*/').split('\n').slice(0, 2).join('\n')}
  ${between('const OUR_DISCIPLINES=', '/* The one window of the updates column')}
  ${between('const isoPlusDays = ', 'const weekEndOf')}
  ${between('const STUCK_ANSWER_USERS', '/* where I placed a task: today')}
  return {canAnswerStuck,stuckBallOf,stuckSnoozed,stuckAnswer,stuckAnswerUndo,evCurrent,evCountStart};
`)({ id: user });
const api = make('st07');
const task = extra => ({ id: 't', title: 'תיאום', statusId: 'I', __src: 'proj',
  events: [{ id: 'e1', status: 'sent', assignee: 'STRUCT', date: '2026-12-18', title: 'נשלחו תוכניות' }], ...extra });

test('only the trial user has the answers', () => {
  assert.ok(api.canAnswerStuck());
  assert.ok(!make('st01').canAnswerStuck());
});

test('still there: no new update, the count goes on, and it asks again after a week', () => {
  const a = api.stuckAnswer(task(), 'still', 'e1', TODAY);
  assert.strictEqual(a.events.length, 1);
  assert.strictEqual(a.events[0].date, '2026-12-18');
  assert.strictEqual(a.events[0].title, 'נשלחו תוכניות');
  assert.ok(api.stuckSnoozed(a, '2027-01-05'));
  assert.ok(!api.stuckSnoozed(a, '2027-01-06'));
});

test('back with us: a new update from today, in progress, and a stuck status is lifted', () => {
  const a = api.stuckAnswer(task({ statusId: 'S', statusOverride: true }), 'back', 'e1', TODAY, 'ARCH');
  const c = api.evCurrent(a.events);
  assert.deepStrictEqual([c.assignee, c.status, c.date, a.statusOverride], ['ARCH', 'progress', TODAY, false]);
  assert.ok(!api.stuckSnoozed(a, TODAY));
  assert.ok(api.stuckBallOf(a).ours);
});

test('passed on from us is a "sent" to the new owner', () => {
  const a = api.stuckAnswer(task({ events: [{ id: 'e1', status: 'progress', assignee: 'ARCH', date: '2026-12-18' }] }), 'moved', 'e1', TODAY, 'STRUCT');
  assert.deepStrictEqual([api.evCurrent(a.events).assignee, api.evCurrent(a.events).status], ['STRUCT', 'sent']);
});

test('finished: approved by whoever had it, task closed', () => {
  const a = api.stuckAnswer(task(), 'done', 'e1', TODAY);
  assert.deepStrictEqual([api.evCurrent(a.events).assignee, api.evCurrent(a.events).status, a.statusId, a.done], ['STRUCT', 'approved', 'C', true]);
  assert.strictEqual(api.stuckBallOf(a), null);
});

test('an update someone recorded meanwhile stops the answer', () => {
  const t = task();
  t.events.push({ id: 'e2', status: 'progress', assignee: 'ARCH', date: '2026-12-29' });
  assert.throws(() => api.stuckAnswer(t, 'done', 'e1', TODAY), /changed/);
});

test('undo brings back the task exactly, and keeps what others changed since', () => {
  for (const [kind, owner] of [['still'], ['back', 'ARCH'], ['moved', 'STRUCT'], ['done']]) {
    const before = task({ statusId: 'S', statusOverride: true });
    const after = api.stuckAnswer(before, kind, 'e1', TODAY, owner);
    assert.deepStrictEqual(api.stuckAnswerUndo(after, before, after), before, kind);
    const later = { ...after, title: 'שם חדש', events: [...after.events, { id: 'x', status: 'sent', assignee: 'A', date: TODAY }] };
    const back = api.stuckAnswerUndo(later, before, after);
    assert.strictEqual(back.title, 'שם חדש');
    assert.deepStrictEqual(back.events.map(e => e.id), ['e1', 'x']);
  }
});
