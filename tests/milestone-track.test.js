'use strict';
// The track a milestone belongs to, read from the page itself.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const html = fs.readFileSync(path.join(__dirname, '..', 'project_hub_01.html'), 'utf8');
const from = html.indexOf('function msTrackValue(');
const to = html.indexOf('/* ── Goals panel ── */', from);
const { msTrackValue, msTrackOptions, msPickTrack } =
  new Function(html.slice(from, to) + '\nreturn { msTrackValue, msTrackOptions, msPickTrack };')();

const doc = {
  tracks: [{ label: 'ניהול תכנון', trackValue: null }, { label: 'מסלול תכנון', trackValue: 'design' },
    { label: 'מסלול רישוי', trackValue: 'licensing' }, { label: 'מסלול מכרז', trackValue: 'tender' }],
  sheets: [{ id: 'on', type: 'list', track: null }, { id: 'dash', type: 'dashboard', track: 'licensing' },
    { id: 'd1', type: 'list', track: 'design' }, { id: 'l1', type: 'list', track: 'licensing' },
    { id: 'l2', type: 'list', track: 'licensing' }, { id: 't1', type: 'tender', track: 'tender' }],
};

test('design management, no sheet and a deleted sheet all mean the design track', () => {
  for (const stageId of ['on', null, undefined, 'gone', 'd1']) assert.strictEqual(msTrackValue(doc, { stageId }), 'design');
  assert.strictEqual(msTrackValue(doc, { stageId: 'l2' }), 'licensing');
});

test('one design option, and a track without task lists can still be picked', () => {
  assert.deepStrictEqual(msTrackOptions(doc).map(o => [o.label, o.id]),
    [['מסלול תכנון', 'd1'], ['מסלול רישוי', 'l1'], ['מסלול מכרז', 't1']]);
});

test('picking the track a milestone is already in keeps its stage', () => {
  const opts = msTrackOptions(doc);
  assert.strictEqual(msPickTrack(opts, { stageId: 'l2' }, 'l1'), 'l2');
  assert.strictEqual(msPickTrack(opts, { stageId: 'l2' }, 'd1'), 'd1');
});

test('a project without a design track keeps its own list', () => {
  const adm = { tracks: [{ label: 'ניהול', trackValue: null }], sheets: [{ id: 'on', type: 'list', track: null }] };
  assert.strictEqual(msTrackValue(adm, { stageId: null }), null);
  assert.deepStrictEqual(msTrackOptions(adm).map(o => o.label), ['ניהול']);
});
