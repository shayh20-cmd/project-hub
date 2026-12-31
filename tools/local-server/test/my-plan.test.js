'use strict';
// my-plan.js against the page's own functions, taken out of project_hub_01.html: Claude must read the plan as the screen does.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const P = require('../my-plan');

const html = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'project_hub_01.html'), 'utf8').replace(/\r\n/g, '\n');
const grab = re => { const m = html.match(re); assert.ok(m, 'found in the page: ' + re); return m[0]; };
const TODAY = '2030-05-14'; // a Tuesday
const page = today => new Function('todayISO', 'PRIORITIES', 'HOLD_INDEX', [
  grab(/const isoPlusDays = [\s\S]*?\n};/),
  grab(/const weekEndOf = .*/),
  grab(/^function evChrono\(.*$/m), grab(/^function evCurrent\(.*$/m), grab(/^function evCountStart\(.*$/m), grab(/^function evCountEnd\(.*$/m),
  'const daysBetween=(a,b)=>Math.round((Date.parse(b)-Date.parse(a))/864e5);const taskStatusEff=t=>t.statusId;const daysLessHolds=(id,a,b)=>daysBetween(a,b);',
  grab(/function updateDelayOf\([\s\S]*?\n}/), grab(/function isHighPriority\([\s\S]*?\n}/),
  grab(/function attnBucketOf\([\s\S]*?return'';}/),
  grab(/const planEntryFor=.*/),
  'const planKeyOf=t=>t.id;', grab(/const mtpPlanOf = [\s\S]*?\n};/), grab(/const mtpPriLevel = [\s\S]*?\n};/),
  'return {mtpPlanOf,planEntryFor,attnBucketOf,updateDelayOf,mtpPriLevel};'
].join('\n'))(() => today, []);

test('the sections and the entries a move writes match the page', () => {
  for (const today of [TODAY, '2030-05-18' /* Saturday */, '2030-05-19' /* Sunday */]) {
    const pg = page(today);
    for (const [when, label] of Object.entries(P.WHEN)) assert.deepStrictEqual(P.entryFor(when, today), pg.planEntryFor(label, today), today + ' ' + when);
    for (const b of ['today', 'tomorrow', 'week', 'later', 'back']) for (const d of ['2030-05-01', '2030-05-14', '2030-05-15', '2030-05-18', '2030-05-25']) {
      assert.strictEqual(P.sectionOf({ b, d }, today), pg.mtpPlanOf({ id: 'x' }, { x: { b, d } }, today), [today, b, d].join(' '));
    }
  }
  assert.strictEqual(P.sectionOf(undefined, TODAY), null);
});

test('what needs attention matches the page', () => {
  const pg = page(TODAY);
  const side = { 'באיחור': 'late', 'היום': 'near', 'מחר': 'near', 'השבוע': 'near', 'תקוע': 'stuck', 'עדכון מתעכב': 'stuck' };
  const histories = [
    [], [{ id: 'a', date: '2030-05-01', status: 'sent' }], [{ id: 'a', date: '2030-05-13', status: 'sent' }], [{ id: 'a', date: '2030-05-01', status: 'approved' }],
    [{ id: 'a', date: '2030-04-01', status: 'sent' }, { id: 'b', date: '2030-05-13', status: 'update', countDays: false }],
    [{ id: 'a', date: '2030-04-01', status: 'sent', endDate: '2030-04-03' }], [{ id: 'a', date: '2030-06-01', status: 'sent' }],
    [{ id: 'b', date: '2030-05-02', status: 'progress', followOf: 'a' }, { id: 'a', date: '2030-05-02', status: 'approved' }]
  ];
  for (const events of histories) for (const limit of [null, 5]) {
    const delay = P.updateDelay(events, limit, TODAY);
    assert.strictEqual(delay, pg.updateDelayOf({ events }, limit, TODAY), JSON.stringify(events) + limit);
    for (const status of ['N', 'S']) for (const due of ['', '2030-05-13', '2030-05-14', '2030-05-15', '2030-05-18', '2030-05-19']) {
      const bucket = pg.attnBucketOf({ statusId: status, dueDate: due, events }, limit, []);
      assert.strictEqual(P.pressureOf({ due, status, delay }, TODAY), side[bucket] || null, [status, due, delay].join(' '));
    }
  }
  const list = [{ id: 'o1', label: 'דחוף' }, { id: 'high', label: 'גבוהה' }, { id: 'medium', label: 'בינונית' }];
  for (const priority of ['', 'urgent', 'o1', 'high', 'medium', 'gone']) assert.strictEqual(P.priorityLevel(priority, list), pg.mtpPriLevel({ priority }, list), priority);
});
