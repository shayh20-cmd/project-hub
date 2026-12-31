'use strict';
/* MIRROR of lastSubTicked / finishedTask in project_hub_01.html, read from the page itself so it can't go stale */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const html = fs.readFileSync(path.join(__dirname, '..', 'project_hub_01.html'), 'utf8');
const line = re => { const m = html.match(re); assert.ok(m, String(re)); return m[0]; };
const { lastSubTicked, finishedTask } = new Function(
  'const taskStatusEff = t => t.statusOverride ? t.statusId || "N" : t.eventStatus || t.statusId;\n' +
  line(/const autoAllSubsDone=.*\n/) + line(/const lastSubTicked = .*\n/) + line(/const finishedTask = .*\n/) +
  'return { lastSubTicked, finishedTask };')();

const task = (done, more) => ({ id: 't', statusId: 'I', subtasks: done.map((d, i) => ({ id: 's' + i, done: d })), ...more });

test('ticking the last open subtask asks', () => assert.ok(lastSubTicked(task([true, false]), task([true, true]))));
test('ticking one of several does not', () => assert.ok(!lastSubTicked(task([false, false]), task([true, false]))));
test('a task that is already finished is not asked about', () =>
  assert.ok(!lastSubTicked(task([false]), task([true], { statusId: 'C', statusOverride: true }))));
test('deleting the last open subtask, or renaming a task, does not ask', () => {
  assert.ok(!lastSubTicked(task([true, false]), task([true])));
  assert.ok(!lastSubTicked(task([true, true]), task([true, true], { title: 'x' })));
  assert.ok(!lastSubTicked(task([]), task([])));
});
test('finishing holds over an open update', () => {
  const t = finishedTask(task([true], { eventStatus: 'I' }));
  assert.deepStrictEqual([t.statusId, t.statusOverride, t.done], ['C', true, true]);
});
test('ticked subtasks alone no longer count a task as done', () =>
  assert.ok(!/subtasks\.every\((s|x) ?=> ?\1\.done\)/.test(html)));

test('nothing on the page turns a date or a waiting update into stuck', () =>
  assert.ok(!/\?\s*['"]S['"]\s*:/.test(html)));
