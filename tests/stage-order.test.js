'use strict';
// Design stages follow one another, and so do licensing stages: the page's own hpInOrder.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const html = fs.readFileSync(path.join(__dirname, '..', 'project_hub_01.html'), 'utf8').replace(/\r\n/g, '\n');
const i = html.indexOf('function hpInOrder(');
const hpInOrder = new Function(html.slice(i, html.indexOf('\n}\n', i) + 3) + 'return hpInOrder;')();
const ph = (status, total = 30, overdue = false) => ({ status, total, overdue });
const run = (phases, marks = []) => hpInOrder(phases, marks).map(p => p.status);

test('a passed planned start does not start a stage while the one before is open', () => {
  assert.deepStrictEqual(run([ph('done'), ph('active', 30, true), ph('active')], ['done', 'in_progress', undefined]), ['done', 'active', 'pending']);
  assert.deepStrictEqual(run([ph('active'), ph('active'), ph('active')]), ['active', 'pending', 'pending']);
});

test('a stage held back is not late', () => {
  assert.strictEqual(hpInOrder([ph('active', 30, true), ph('active', 30, true)], [])[1].overdue, false);
});

test('once the one before is done the stage runs', () => {
  assert.deepStrictEqual(run([ph('done'), ph('done'), ph('active')], ['done', 'done']), ['done', 'done', 'active']);
});

test('a mark made by hand stays, and an empty earlier stage holds nothing back', () => {
  assert.deepStrictEqual(run([ph('active'), ph('active')], ['in_progress', 'in_progress']), ['active', 'active']);
  assert.deepStrictEqual(run([ph('pending', undefined), ph('active')].map((p, k) => k ? p : { ...p, total: undefined })), ['pending', 'active']);
});

/* the stage מסלול רישוי opens on: the page's own licStageToOpen */
const k = html.indexOf('function licStageToOpen(');
const licStageToOpen = new Function(html.slice(k, html.indexOf('\n}\n', k) + 3) + 'return licStageToOpen;')();
const lic = (...st) => st.map((status, n) => ({ id: 's' + n, status }));

test('licensing opens on the active stage Home shows', () => {
  const list = lic('done', 'active', 'pending');
  assert.strictEqual(licStageToOpen(list[1], list), 's1');
});
test('with no active stage licensing opens on the next one not done', () => {
  assert.strictEqual(licStageToOpen(undefined, lic('done', 'pending', 'pending')), 's1');
  assert.strictEqual(licStageToOpen(undefined, lic('pending', 'pending')), 's0');
});
test('when every stage is done licensing opens on the last', () => {
  assert.strictEqual(licStageToOpen(undefined, lic('done', 'done')), 's1');
  assert.strictEqual(licStageToOpen(undefined, []), null);
});
