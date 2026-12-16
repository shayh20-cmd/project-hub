'use strict';
// Which projects the portfolio shows, read from the page itself.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const html = fs.readFileSync(path.join(__dirname, '..', 'project_hub_01.html'), 'utf8');
const line = name => html.match(new RegExp('^const ' + name + ' = .*$', 'm'))[0];
const isDesignProject = new Function(line('isAdminProject') + '\n' + line('isDesignProject') + '\nreturn isDesignProject;')();
const list = track => ({ type: 'list', track });

test('a project with design or licensing stages is a design project', () => {
  assert.strictEqual(isDesignProject({ sheets: [list(null), list('design')] }), true);
  assert.strictEqual(isDesignProject({ sheets: [list('licensing')] }), true);
});

test('management projects are not, marked or with only an ongoing list', () => {
  assert.strictEqual(isDesignProject({ projectMeta: { kind: 'admin' }, sheets: [list('design')] }), false);
  assert.strictEqual(isDesignProject({ sheets: [list(null), { type: 'dashboard', track: 'licensing' }] }), false);
  assert.strictEqual(isDesignProject({}), false);
});
