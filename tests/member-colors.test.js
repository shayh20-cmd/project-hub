/* A manager picks the colour of a project member's avatar; the choice is stored on the team entry of that project. */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const page = fs.readFileSync(path.join(__dirname, '..', 'project_hub_01.html'), 'utf8');
const cut = (a, b) => {
  const i = page.indexOf(a), j = page.indexOf(b, i);
  assert.ok(i > 0 && j > i, 'not found in the page: ' + a);
  return page.slice(i, j);
};
const { memberColor, MEMBER_COLORS } = new Function('OFFICE_STAFF', 'STAFF_COLORS', 'staffColor', cut('const AV_COLORS', '/* the avatar of a project member') + 'return { memberColor, MEMBER_COLORS };')(
  [{ id: 'st04' }], ['#2563EB', '#EF4444'], () => '#EF4444');
const teamWithColor = new Function(cut('const teamWithColor', 'const initials =') + 'return teamWithColor;')();

test('a chosen colour wins, without one the avatar matches the tasks', () => {
  const m = { id: 'm1', staffId: 'st04', name: 'א' };
  assert.strictEqual(memberColor({ ...m, color: '#115E59' }), '#115E59');
  assert.strictEqual(memberColor(m), '#EF4444');
  assert.match(memberColor({ id: 'm2', name: 'ב' }), /^#[0-9A-F]{6}$/);
  assert.strictEqual(new Set(MEMBER_COLORS).size, MEMBER_COLORS.length);
});

test('only the picked member changes, and ברירת מחדל takes the colour off', () => {
  const team = [{ id: 'a', access: 'manager' }, { id: 'b', access: 'editor' }];
  const set = teamWithColor(team, 'b', '#DC2626');
  assert.deepStrictEqual(set, [{ id: 'a', access: 'manager' }, { id: 'b', access: 'editor', color: '#DC2626' }]);
  assert.strictEqual(set[0], team[0]);
  assert.deepStrictEqual(teamWithColor(set, 'b', null), team);
});
