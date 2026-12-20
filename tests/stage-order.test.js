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
