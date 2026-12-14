// An update's end date ("עד היום" unticked): where the current status's day count stops.
// Loads the page's own evChrono / evCurrent / evCountEnd. Run: node --test tests/event-end-date.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const html = fs.readFileSync(path.join(__dirname, '..', 'project_hub_01.html'), 'utf8');
const fnSrc = name => { const i = html.indexOf('function ' + name + '('); if (i < 0) throw new Error(name + ' not found'); const j = html.indexOf('\n', i); return html.slice(i, j); };
const TODAY = '2026-12-14';
const P = new Function('todayISO', [fnSrc('evChrono'), fnSrc('evCurrent'), fnSrc('evCountEnd')].join('\n') + '\nreturn {evCountEnd};')(() => TODAY);

const ev = (id, date, more = {}) => ({ id, date, status: 'progress', assignee: 'ARCH', countDays: true, ...more });

test('without an end date the count runs to today', () => {
  assert.strictEqual(P.evCountEnd([ev('a', '2026-11-01')]), TODAY);
});

test('a past end date on the current update stops the count there', () => {
  assert.strictEqual(P.evCountEnd([ev('a', '2026-11-01', { endDate: '2026-11-20' })]), '2026-11-20');
});

test('an end date not yet reached keeps counting to today', () => {
  assert.strictEqual(P.evCountEnd([ev('a', '2026-11-01', { endDate: '2026-12-30' })]), TODAY);
});

test('only the current update\'s end date counts', () => {
  const evs = [ev('a', '2026-11-01', { endDate: '2026-11-05' }), ev('b', '2026-11-10')];
  assert.strictEqual(P.evCountEnd(evs), TODAY);
});

test('an end date before the update\'s own date is ignored', () => {
  assert.strictEqual(P.evCountEnd([ev('a', '2026-11-10', { endDate: '2026-11-01' })]), TODAY);
});

test('an explicit today is honoured', () => {
  assert.strictEqual(P.evCountEnd([ev('a', '2026-11-01', { endDate: '2026-11-20' })], '2026-11-15'), '2026-11-15');
});
