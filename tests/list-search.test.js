/* חיפוש ברשימה: which tasks fit the words typed, checked on the page's own code. */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const page = fs.readFileSync(path.join(__dirname, '..', 'project_hub_01.html'), 'utf8');
const i = page.indexOf('const lqWords='), j = page.indexOf('const LqCtx=', i);
assert.ok(i > 0 && j > i, 'the search helpers were not found in the page');
const { lqWords, lqHit, lqBySub } = new Function(page.slice(i, j) + 'return { lqWords, lqHit, lqBySub };')();

const t = { title: 'נספח אשפה', subtasks: [{ title: 'תיאום עם היועץ' }] };

test('part of a word is enough, and every word has to be there in any order', () => {
  assert.ok(lqHit(t, lqWords('אשפ')));
  assert.ok(lqHit(t, lqWords('  אשפה   נספח ')));
  assert.ok(!lqHit(t, lqWords('נספח חניה')));
  assert.ok(lqHit({ title: 'HVAC plan' }, lqWords('hvac')));
});

test('a subtask brings its task, which opens only when its own name does not fit', () => {
  assert.ok(lqHit(t, lqWords('יועץ')));
  assert.strictEqual(lqBySub(t, lqWords('יועץ')), true);
  assert.strictEqual(lqBySub(t, lqWords('נספח')), false);
  assert.strictEqual(lqBySub(t, []), false);
});

test('a task without a name or subtasks does not break the search', () => {
  assert.strictEqual(lqHit({}, lqWords('א')), false);
});
