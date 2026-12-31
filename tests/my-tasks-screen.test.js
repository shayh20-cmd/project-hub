'use strict';
// The planning screen of המשימות שלי, with functions taken out of project_hub_01.html itself (no copy to keep in sync).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const html = fs.readFileSync(path.join(__dirname, '..', 'project_hub_01.html'), 'utf8').replace(/\r\n/g, '\n');
const grab = re => { const m = html.match(re); assert.ok(m, 'found in the page: ' + re); return m[0]; };
const { mtpRolledDays, MTP_ROLL } = new Function([
  'const planKeyOf=t=>t.id;', grab(/function execWorkdays\([\s\S]*?\n}/),
  grab(/const MTP_ROLL = .*/), grab(/const mtpRolledDays = [\s\S]*?\n};/), 'return {mtpRolledDays,MTP_ROLL};'
].join('\n'))();
const days = (p, today) => mtpRolledDays({ id: 'x' }, p ? { x: p } : {}, today);

test('a task left in today is counted in working days', () => {
  assert.strictEqual(days({ b: 'today', d: '2030-05-12' }, '2030-05-15'), 3); // Sunday to Wednesday
  assert.strictEqual(days({ b: 'today', d: '2030-05-16' }, '2030-05-19'), 1); // Thursday to Sunday: the weekend is not a delay
  assert.ok(days({ b: 'today', d: '2030-05-16' }, '2030-05-19') < MTP_ROLL);
  assert.strictEqual(days({ b: 'back', d: '2030-05-12' }, '2030-05-15'), 3); // a reminder that came back and stayed
});

test('nothing to ask about: planned for today, later, or not at all', () => {
  assert.strictEqual(days({ b: 'today', d: '2030-05-15' }, '2030-05-15'), 0);
  assert.strictEqual(days({ b: 'later', d: '2030-05-01' }, '2030-05-15'), 0);
  assert.strictEqual(days(null, '2030-05-15'), 0);
});
