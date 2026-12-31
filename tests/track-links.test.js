/* קשור לרישוי / סטטוס אישור — runs the page's own functions (cut out of
   project_hub_01.html by name), not a copy of them. */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const page = fs.readFileSync(path.join(__dirname, '..', 'project_hub_01.html'), 'utf8');
const between = (a, b) => {
  const i = page.indexOf(a);
  const j = page.indexOf(b, i);
  assert.ok(i > 0 && j > i, 'not found in the page: ' + a);
  return page.slice(i, j);
};
const DAY = 86400000;
const ago = n => new Date(Date.now() - n * DAY).toISOString().slice(0, 10);

const api = new Function(`
  const COL_ORDER_DEFAULT=['__name','__status','__priority','__discipline','__owner_status','__assignee','__dates','__comment'];
  const React={createContext:()=>null};
  const tx=(s,v)=>s.replace(/\\{(\\w+)\\}/g,(m,k)=>v&&k in v?v[k]:m);
  const IS_LTR=()=>false,nameForLang=s=>s,projList=(d,k)=>k==='disciplines'?[{id:'REF',label:'ref'},{id:'SAFE',label:'SAFE'},{id:'REF',label:'REF'}]:STATUSES,todayISO=()=>new Date().toISOString().slice(0,10),fmtDateNumeric=s=>s;
  const HOLD_INDEX={byTask:new Map()};
  const asTyped=s=>s,nameIn=s=>s;
  const DISCIPLINE_FULL_NAMES={SAFE:'בטיחות'};
  const STATUSES=[{id:'N',label:'לא התחיל'},{id:'I',label:'בעבודה'},{id:'S',label:'תקוע'},{id:'R',label:'התייחסות'},{id:'C',label:'בוצע'}];
  const getMostRecentEventStatus=t=>(t.events||[]).length?'I':t.statusId;
  const EV_STATUSES={missing:{label:'חסר'},progress:{label:'בעבודה'},comments:{label:'יש הערות'},approved:{label:'מאושר'}};
  const getTaskProcessEvents=t=>t.events||[];
  const evChrono=ev=>ev.map((e,i)=>({e,i})).sort((a,b)=>a.e.date.localeCompare(b.e.date)||a.i-b.i).map(x=>x.e);
  const latestUpdateOf=ev=>evChrono(ev).slice(-1)[0];
  const evCountStart=latestUpdateOf,evCountEnd=()=>new Date().toISOString().slice(0,10);
  const daysLessHolds=(id,a,b)=>Math.round((new Date(b)-new Date(a))/${DAY});
  const taskStatusEff=t=>t.statusOverride||!(t.events||[]).length?t.statusId:({approved:'C',comments:'R'})[latestUpdateOf(t.events).status]||'I';
  ${between("const LINK_TRACK='licensing';", 'const openTaskElsewhere')}
  ${between('function linkedState(task)', '/* ניהול תכנון → 🔗 רישוי')}
  let n=0;const uid=()=>'u'+(++n);
  const designStageOf=d=>d.sheets.find(s=>s.type==='list'&&s.track==null);
  ${between('const HANDOVER_KEYS=', '/* רישוי → סטטוס אישור */')}
  ${between('function deepEq(a,b)', 'function mergeDocs(')}
  return{coveredByLinks,handOverUpdates,HOLD_INDEX,submissionOf,syncLinkedStatuses,buildTrackLinkCtx,approvalSummary,colOrderWithLinks,mergeValue};`)();

const DISC = [{id:'SAFE',label:'SAFE'},{id:'REF',label:'REF'}];
const task = (id, extra) => ({ id, title: 'משימה ' + id, statusId: 'N', ...extra });
const docOf = tasks => ({ licensingLinks: true, sheets: [
  { id: 'on', type: 'list', track: null, name: 'שוטפות', tasks },
  { id: 'l1', type: 'list', track: 'licensing', name: 'תיק מידע', tasks: [task('r1'), task('r2')] }
] });
const link = id => ({ id, track: 'licensing' });
const summaryOf = (tasks, req) => {
  const c = api.buildTrackLinkCtx(docOf(tasks), 'target');
  return api.approvalSummary(req || task('r1'), c.linkedTo('r1'), DISC);
};

test('the summary names the linked task that has waited longest', () => {
  const s = summaryOf([
    task('a', { trackLinks: [link('r1')], events: [{ status: 'progress', date: ago(2), title: 'קצר' }] }),
    task('b', { trackLinks: [link('r1'), link('r2')], events: [{ status: 'comments', assignee: 'SAFE', date: ago(12), title: 'לתקן' }] })
  ]);
  assert.strictEqual(s.kind, 'wait');
  assert.strictEqual(s.open, 2);
  assert.strictEqual(s.text, '12 ימים אצל בטיחות: לתקן');
});

test('a status set by hand shows even when no update was written', () => {
  const at = extra => summaryOf([task('a', { trackLinks: [link('r1')], ...extra })]).text;
  assert.strictEqual(at({}), 'משימה a: עוד לא התחילה');
  assert.strictEqual(at({ statusId: 'I', statusOverride: true }), 'בעבודה: משימה a');
  assert.strictEqual(at({ statusId: 'S', statusOverride: true, events: [{ status: 'progress', date: ago(3), title: 'לתקן' }] }), 'תקוע · 3 ימים: לתקן');
});

test('when every linked task is done, the newest update still says what happened', () => {
  const done = (id, events) => task(id, { statusId: 'C', statusOverride: true, trackLinks: [link('r1')], events });
  const sent = done('a', [{ id: 'e1', status: 'progress', date: ago(9), title: 'הכנה' }, { id: 'e2', status: 'progress', assignee: 'ARCH', date: ago(2), title: 'נשלח לרפרנט' }]);
  const s = summaryOf([sent, done('b', [{ id: 'e3', status: 'progress', date: ago(6), title: 'תוקן' }])]);
  assert.deepStrictEqual([s.kind, s.text], ['ask', 'נשלח לרפרנט · כל המשימות הסתיימו']);
  assert.strictEqual(summaryOf([done('b', [{ id: 'e3', status: 'progress', date: ago(6), title: 'תוקן' }]), sent]).text, s.text);
  // a newest update without words says nothing, and an older one doesn't speak for it
  assert.strictEqual(summaryOf([sent, done('b', [{ id: 'e3', status: 'progress', date: ago(1) }])]).text, 'כל המשימות הסתיימו');
  assert.strictEqual(summaryOf([done('a', [])]).text, 'כל המשימות הסתיימו');
});

test('no link, all done and approved each say so', () => {
  assert.strictEqual(summaryOf([task('a')]).kind, 'none');
  assert.strictEqual(summaryOf([task('a', { statusId: 'C', trackLinks: [link('r1')] })]).kind, 'ask');
  assert.strictEqual(summaryOf([task('a', { trackLinks: [link('r1')] })], task('r1', { statusId: 'C' })).kind, 'approved');
});

const sent = (n, who = 'REF') => ({ status: 'sent', assignee: who, date: ago(n) });
const reqAfter = (tasks, req) => {
  const d = docOf(tasks);
  if (req) d.sheets[1].tasks[0] = req;
  return api.syncLinkedStatuses(d).sheets[1].tasks[0];
};

test('a submission keeps the matter open even when the task was ticked done', () => {
  const s = summaryOf([task('a', { trackLinks: [link('r1')], statusId: 'C', statusOverride: true, events: [sent(12)] })]);
  assert.strictEqual(s.text, '12 ימים אצל גורם מאשר: משימה a');
});

test('a reminder does not restart the wait; comments end it; a resubmission starts a new one', () => {
  const of = events => api.submissionOf(task('a', { events }), new Set(['REF']));
  assert.strictEqual(of([sent(12), sent(3)]).days, 12);
  assert.strictEqual(of([sent(12), { status: 'comments', assignee: '', date: ago(5) }]).state, 'comments');
  assert.strictEqual(of([sent(12), { status: 'comments', assignee: '', date: ago(5) }, sent(2)]).days, 2);
  assert.strictEqual(of([sent(12), sent(3, 'SAFE')]).state, 'comments', 'passed on to a consultant');
  assert.strictEqual(of([{ status: 'sent', assignee: 'SAFE', date: ago(2) }]), null);
});

test('the licensing status follows the tasks: stuck, comments, work, approval', () => {
  const l = { trackLinks: [link('r1')] };
  const at = (...ts) => reqAfter(ts.map((x, i) => task('t' + i, { ...l, ...x }))).statusId;
  assert.strictEqual(at({}), 'N');
  assert.strictEqual(at({ statusId: 'I' }, {}), 'I');
  assert.strictEqual(at({ statusId: 'S' }, { statusId: 'I' }), 'S');
  assert.strictEqual(at({ statusId: 'C' }), 'I', 'done work is not an approval');
  assert.strictEqual(at({ statusId: 'C' }, { events: [sent(9), { status: 'approved', assignee: 'REF', date: ago(1) }] }), 'C');
});

test('a status set by hand on the licensing task is respected', () => {
  const t = [task('a', { trackLinks: [link('r1')], statusId: 'I' })];
  const closed = task('r1', { statusId: 'C', statusOverride: true });
  assert.strictEqual(reqAfter(t, closed), closed);
  const by = task('r1', { statusId: 'S', statusOverride: true, linkStatus: 'I' });
  assert.strictEqual(reqAfter(t, by), by);
});

test('nothing changes in a document without links', () => {
  const d = docOf([task('a')]);
  assert.strictEqual(api.syncLinkedStatuses(d), d);
});

test('a frozen licensing task says so instead of counting a delay', () => {
  api.HOLD_INDEX.byTask.set('r1', [{ kind: 'stop', from: '2026-12-12', title: 'היזם מחכה לתקציב' }]);
  const s = summaryOf([task('a', { trackLinks: [link('r1')], statusId: 'I' })]);
  api.HOLD_INDEX.byTask.clear();
  assert.strictEqual(s.text, 'מוקפא מ־2026-12-12: היזם מחכה לתקציב');
});

test('a link to a deleted licensing task is ignored', () => {
  const t = task('a', { trackLinks: [link('gone'), link('r2')] });
  const c = api.buildTrackLinkCtx(docOf([t]), 'source');
  assert.deepStrictEqual(c.reqsOf(t).map(r => r.id), ['r2']);
});

test('the columns appear only on their own screens', () => {
  assert.ok(!api.colOrderWithLinks(null).some(c => c === '__links' || c === '__approval'));
  assert.ok(!api.colOrderWithLinks({ mode: 'source' }).includes('__links'), 'the link is a tag beside the name');
  assert.ok(api.colOrderWithLinks({ mode: 'target' }).includes('__approval'));
  assert.ok(!api.colOrderWithLinks({ mode: 'target' }).includes('__owner_status'));
  assert.strictEqual(api.buildTrackLinkCtx({ sheets: [] }, 'source'), null);
});

test('two people linking the same task at once keep both links', () => {
  const m = api.mergeValue(task('a'), task('a', { trackLinks: [link('r1')] }), task('a', { trackLinks: [link('r2')] }));
  assert.deepStrictEqual(m.trackLinks.map(l => l.id).sort(), ['r1', 'r2']);
});

test('a project without the switch is left as it was', () => {
  const d = { ...docOf([task('a', { trackLinks: [link('r1')], statusId: 'I' })]), licensingLinks: undefined };
  assert.strictEqual(api.buildTrackLinkCtx(d, 'source'), null);
  assert.strictEqual(api.syncLinkedStatuses(d), d);
});

test('handing over: a linked planning task with a copy of the updates, once, and the licensing task untouched', () => {
  const d = docOf([task('a')]);
  const ev = [{ id: 'e1', status: 'sent', assignee: 'REF', date: ago(9), title: 'הוגש' }, { id: 'e2', status: 'progress', assignee: 'SAFE', date: ago(9), followOf: 'e1' }];
  d.sheets[1].tasks[0] = task('r1', { events: ev, dueDate: '2027-01-05', assigneeIds: ['st07'] });
  const before = JSON.stringify(d);
  const n = api.handOverUpdates(d, 'r1');
  assert.strictEqual(JSON.stringify(d), before);
  assert.deepStrictEqual(n.sheets[1], d.sheets[1]);
  const t = n.sheets[0].tasks[1];
  assert.deepStrictEqual([t.title, t.dueDate, t.assigneeIds, t.trackLinks], ['משימה r1', '2027-01-05', ['st07'], [link('r1')]]);
  assert.deepStrictEqual(t.events.map(e => [e.status, e.assignee, e.date]), ev.map(e => [e.status, e.assignee, e.date]));
  assert.ok(t.events[0].id !== 'e1' && t.events[1].followOf === t.events[0].id);
  assert.strictEqual(api.handOverUpdates(n, 'r1'), n, 'a second click makes no second task');
  assert.strictEqual(api.handOverUpdates(d, 'r2'), d, 'nothing to hand over');
});

test('a licensing task is left out of the gathered lists only while a linked task is open', () => {
  const covered = d => [...api.coveredByLinks(d)];
  const a = extra => task('a', { trackLinks: [link('r1')], ...extra });
  assert.deepStrictEqual(covered(docOf([a()])), ['r1'], 'r2 has no linked task, so it stays');
  assert.deepStrictEqual(covered(docOf([a({ statusId: 'C' })])), [], 'the linked work is done, the approval is not');
  assert.deepStrictEqual(covered(docOf([a({ statusId: 'C' }), task('b', { trackLinks: [link('r1')] })])), ['r1']);
  assert.deepStrictEqual(covered({ ...docOf([a()]), licensingLinks: undefined }), [], 'the link is off in the project');
});
