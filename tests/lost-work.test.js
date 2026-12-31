// Saves that used to lose somebody's work. The functions are read out of project_hub_01.html itself, not
// mirrored, so a change there is what gets tested. Run: node --test tests/lost-work.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const PAGE = fs.readFileSync(path.join(__dirname, '..', 'project_hub_01.html'), 'utf8');
function cut(from, to) {
  const a = PAGE.indexOf(from), b = PAGE.indexOf(to, a);
  assert.ok(a >= 0 && b > a, 'not found in the page: ' + from.slice(0, 60));
  return PAGE.slice(a, b);
}
const MERGE = cut('function deepEq(a,b)', '/* Which project this tab shows');
const CHANGE = cut('const DOC_QUEUE = new Map();', 'const changeProject = ');
const ONTO = cut('function mtOnto(op, cur)', 'const mtKey = ');
const FLUSH = cut('const flush=useCallback(()=>{', '\nReact.useEffect(()=>{UNSAVED.project=');

/* a document on a server that keeps versions, as server.js does */
function fakeServer(doc) {
  const s = { doc, v: 1, down: false, status: 0, posts: 0, before: null };
  s.fetch = async (url, o = {}) => {
    if (s.before) await s.before(o);
    if (s.down) throw new TypeError('Failed to fetch');
    const res = (status, body) => ({ ok: status === 200, status, headers: { get: () => String(s.v) }, json: async () => JSON.parse(JSON.stringify(body)) });
    if (s.status) return res(s.status, {});
    if (o.method !== 'POST') return res(200, s.doc);
    s.posts++;
    const im = o.headers['If-Match'];
    if (im && im !== String(s.v)) return res(412, {});
    s.doc = JSON.parse(o.body);
    s.v++;
    return res(200, {});
  };
  s.mate = f => { s.doc = f(JSON.parse(JSON.stringify(s.doc))); s.v++; };
  return s;
}
const wait = ms => new Promise(r => setTimeout(r, ms));
const doc = (...tasks) => ({ sheets: [{ id: 's1', tasks }] });
const taskOf = (d, id) => d.sheets[0].tasks.find(t => t.id === id);
const setTask = (d, id, patch) => ({ ...d, sheets: d.sheets.map(s => ({ ...s, tasks: s.tasks.map(t => t.id === id ? { ...t, ...patch } : t) })) });

const changer = srv => new Function('fetch', 'window', CHANGE + '\nreturn { changeDoc, UNSAVED, anyUnsaved };')(srv.fetch, { addEventListener() {} });

test('changeDoc: many changes at once from two tabs all land', async () => {
  const srv = fakeServer({ n: [] });
  srv.before = () => wait(Math.random() * 4);
  const a = changer(srv), b = changer(srv);
  const jobs = [];
  for (let i = 0; i < 10; i++) for (const [t, who] of [[a, 'a'], [b, 'b']]) jobs.push(t.changeDoc('/x', d => ({ ...d, n: [...d.n, who + i] })));
  await Promise.all(jobs);
  assert.strictEqual(new Set(srv.doc.n).size, 20);
  assert.strictEqual(a.anyUnsaved(), false);
});

test('changeDoc: a document that cannot be read is never written', async () => {
  const srv = fakeServer({ projects: [1, 2] });
  srv.status = 500;
  await assert.rejects(changer(srv).changeDoc('/x', () => ({ projects: [] })), /load/);
  assert.strictEqual(srv.posts, 0);
});

test('changeDoc: a failed change does not hold up the next one', async () => {
  const srv = fakeServer({ n: 0 });
  const t = changer(srv);
  const bad = t.changeDoc('/x', () => { throw new Error('no'); }).catch(e => e.message);
  await t.changeDoc('/x', d => ({ n: d.n + 1 }));
  assert.strictEqual(await bad, 'no');
  assert.strictEqual(srv.doc.n, 1);
});

const mtOnto = new Function(MERGE + ONTO + '\nreturn mtOnto;')();
test('המשימות שלי: a tick from an old screen moves only what was ticked', () => {
  const base = { id: 't', comment: 'ישן', done: false, statusId: 'I', events: [{ id: 'e1' }] };
  const cur = { ...base, comment: 'של עמית', events: [{ id: 'e1' }, { id: 'e2' }] };
  const out = mtOnto({ base, task: { ...base, done: true, statusId: 'C' } }, cur);
  assert.deepStrictEqual(out, { ...cur, done: true, statusId: 'C' });
});
test('המשימות שלי: undo takes back only my change, and gives way where a colleague wrote after it', () => {
  const before = { id: 't', comment: '', dueDate: '2026-01-01', events: [{ id: 'e1' }] };
  const after = { ...before, dueDate: '2026-02-01', events: [{ id: 'e1' }, { id: 'mine' }] };
  const undo = { base: after, task: before, undo: true };
  assert.deepStrictEqual(mtOnto(undo, { ...after, comment: 'של עמית', events: [...after.events, { id: 'e3' }] }),
    { ...before, comment: 'של עמית', events: [{ id: 'e1' }, { id: 'e3' }] });
  assert.strictEqual(mtOnto(undo, { ...after, dueDate: '2026-03-03' }).dueDate, '2026-03-03');
});

/* App's save queue, with refs and state setters stood in for */
function app(srv, start) {
  const st = { error: false, past: ['step'], timers: [] };
  const make = new Function('fetch', 'st', 'start', `
    ${MERGE}
    let serverVersion = '1'; const CURRENT_USER_LABEL = 'אני';
    const execMigrateFetched = d => d, useCallback = f => f;
    const setTimeout = (f, ms) => { st.timers.push([f, ms]); return st.timers.length; }, clearTimeout = () => {};
    const readOpenDoc = async () => { const r = await fetch('/p'); if (!r.ok) { const e = new Error(); e.status = r.status; throw e; } return { doc: await r.json(), version: r.headers.get('etag') }; };
    const writeOpenDoc = async (d, v) => { const r = await fetch('/p', { method: 'POST', headers: { 'If-Match': v }, body: JSON.stringify(d) }); if (!r.ok) { const e = new Error(); e.status = r.status; throw e; } return r.headers.get('etag'); };
    const live = { current: start }, baseDoc = { current: start }, dirty = { current: false }, saving = { current: false }, flushing = { current: null }, retry = { current: { timer: null, n: 0 } };
    const put = d => { live.current = d; }, setSaveBusy = () => {}, setSaveError = e => { st.error = e; }, setPastStack = p => { st.past = p; }, setFutureStack = () => {};
    ${FLUSH}
    return { live, dirty, flush, edit: d => { put(d); dirty.current = true; return flush(); } };`);
  return Object.assign(st, make(srv.fetch, st, start));
}
test('save queue: two quick edits keep a colleague\'s change', async () => {
  const start = doc({ id: 'a', x: 0, y: 0 }, { id: 'b', x: 0 });
  const srv = fakeServer(start), t = app(srv, start);
  srv.before = () => wait(5);
  srv.mate(d => setTask(d, 'b', { x: 'עמית' }));
  t.edit(setTask(t.live.current, 'a', { x: 1 }));
  await wait(7);
  await t.edit(setTask(t.live.current, 'a', { y: 2 }));
  assert.deepStrictEqual(srv.doc.sheets[0].tasks, [{ id: 'a', x: 1, y: 2 }, { id: 'b', x: 'עמית' }]);
  assert.deepStrictEqual(t.live.current.sheets, srv.doc.sheets);
});
test('save queue: a merge empties the undo history; an ordinary save does not', async () => {
  const start = doc({ id: 'a', x: 0 }, { id: 'b', x: 0 });
  const srv = fakeServer(start), t = app(srv, start);
  await t.edit(setTask(t.live.current, 'a', { x: 1 }));
  assert.deepStrictEqual(t.past, ['step']);
  srv.mate(d => setTask(d, 'b', { x: 'עמית' }));
  await t.edit(setTask(t.live.current, 'a', { x: 2 }));
  assert.deepStrictEqual(t.past, []);
});
test('save queue: a failed save stays pending, is tried again, and loses nothing when it fails between merge and write', async () => {
  const start = doc({ id: 'a', x: 0 }, { id: 'b', x: 0 });
  const srv = fakeServer(start), t = app(srv, start);
  srv.mate(d => setTask(d, 'b', { x: 'עמית' }));
  let posts = 0;
  srv.before = async o => { srv.down = o.method === 'POST' && ++posts === 2; };
  await t.edit(setTask(t.live.current, 'a', { x: 1 }));
  assert.strictEqual(t.error, 'failed');
  assert.strictEqual(t.dirty.current, true);
  assert.strictEqual(t.timers.at(-1)[1], 2000);
  await t.timers.at(-1)[0]();
  assert.deepStrictEqual(srv.doc.sheets[0].tasks, [{ id: 'a', x: 1 }, { id: 'b', x: 'עמית' }]);
  assert.strictEqual(t.error, false);
});
test('save queue: asked to save with nothing waiting, it still takes the next edit', async () => {
  const start = doc({ id: 'a', x: 0 });
  const srv = fakeServer(start), t = app(srv, start);
  await t.flush();
  await t.edit(setTask(t.live.current, 'a', { x: 1 }));
  assert.strictEqual(taskOf(srv.doc, 'a').x, 1);
});
test('save queue: an expired sign-in is told apart', async () => {
  const start = doc({ id: 'a', x: 0 });
  const srv = fakeServer(start), t = app(srv, start);
  srv.status = 401;
  await t.edit(setTask(t.live.current, 'a', { x: 1 }));
  assert.strictEqual(t.error, 'signin');
});

test('the page writes shared documents only through changeDoc', () => {
  const direct = [...PAGE.matchAll(/postJson\(([^,]{1,60}),/g)].map(m => m[1]).filter(a => a !== 'url');
  assert.deepStrictEqual(direct, ['`/api/hub-project/${id}`']); // a new project's first save
});
