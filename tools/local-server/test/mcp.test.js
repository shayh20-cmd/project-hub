'use strict';
// The Claude connector (mcp.js): OAuth sign-in and the tools. Run: node --test tools/local-server/test/mcp.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const SERVER = path.join(__dirname, '..', 'server.js');
const CB = 'https://claude.ai/api/mcp/auth_callback';
const wait = ms => new Promise(r => setTimeout(r, ms));

// The server reads the roster, default roles and built-in lists out of the page itself.
const PAGE = `<!doctype html><script>
const STATUSES=[{id:'I',label:'עבודה'},{id:'N',label:'לא התחיל'},{id:'R',label:'התייחסות'},{id:'S',label:'תקוע'},{id:'C',label:'בוצע'}];const PRIORITIES=[{id:'high',label:'גבוהה'},{id:'medium',label:'בינונית'},{id:'low',label:'נמוכה'}];
const DISCIPLINES=[{id:'ARCH',label:'ARCH'},{id:'ELEC',label:'ELEC'}];
const OFFICE_STAFF=[{id:'st01',name:'דנה',email:'dana@kkarc.com'},{id:'st02',name:'יואב',email:'yoav@kkarc.com'},{id:'st03',name:'רות',email:'ruth@kkarc.com'}];
const DEFAULT_OFFICE_ROLES = {
  st01: 'superadmin'
};
/* ═══ exec-logic ═══ */var EXEC_TYPES,EXEC_PARTIES,execIsClosed,execNewItem,execBumpSeq,execRespond,execAddRevision,execDecide,execDecideChange,execSetStatus,execWaiting,execBallDays,execPartyLabel,execAddWorkdays,finishStatus,finishFromSubmittal,finishNoteForChange,finishUnlinkItem,FINISH_ZONES,finishZone,finishCat;/* ═══ /exec-logic ═══ */
</script>`;

function makeSite() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-mcp-site-'));
  fs.writeFileSync(path.join(root, 'project_hub_01.html'), PAGE);
  fs.writeFileSync(path.join(root, 'login.html'), '<!doctype html><title>login</title>');
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-mcp-data-'));
  fs.mkdirSync(path.join(data, 'projects'));
  fs.writeFileSync(path.join(data, 'hub_projects.json'), JSON.stringify({
    projects: [{ id: 'pabc123', name: 'מגרש 4021', code: 'LDPB', visibility: 'shared' }],
    officeRoles: { st02: 'viewer' },
    library: { fields: [{ builtinKey: '__priority', scope: 'office', options: [{ label: 'דחוף' }, { id: 'high', label: 'גבוהה' }, { id: 'medium', label: 'בינונית' }, { id: 'low', label: 'נמוכה' }] }] }
  }));
  fs.writeFileSync(path.join(data, 'project_hub_01.json'), JSON.stringify({ projectName: 'PH01', sheets: [], tracks: [], team: [] }));
  fs.writeFileSync(path.join(data, 'projects', 'pabc123.json'), JSON.stringify({
    projectName: 'מגרש 4021',
    finishes: [{ id: 'f1', zone: 'interior', category: 'ריצוף', element: 'ריצוף לובי', material: 'גרניט פורצלן', files: [], image: null }],
    team: [{ staffId: 'st01' }, { staffId: 'st02' }],
    localConsultants: [{ id: 'lc1', discipline: 'חשמל', firm: 'קרילוב הנדסה', contacts: [{ name: 'ויקי קרילובצקי' }] }],
    listPrefs: { priorities: { hidden: ['medium'], order: [] } },
    tracks: [{ id: 'ongoing', label: 'מסלול תכנון', stageOrder: ['home'] }, { id: 'licensing', label: 'מסלול רישוי', trackValue: 'licensing', stageOrder: ['tik'] }],
    sheets: [
      { id: 'home', name: 'משימות שוטפות', type: 'list', track: null, groups: [{ id: 'g1', name: 'כללי' }], tasks: [{ id: 't1', title: 'תיאום חשמל', statusId: 'N', events: [], subtasks: [] }] },
      { id: 'tik', name: 'תיק מידע', type: 'list', track: 'licensing', groups: [{ id: 'g2', name: 'מסמכים' }], tasks: [] }
    ]
  }));
  return { root, data };
}

function principal(email) {
  return Buffer.from(JSON.stringify({ claims: [{ typ: 'preferred_username', val: email }, { typ: 'name', val: email }] })).toString('base64');
}

async function signIn(base, email) {
  const reg = await (await fetch(base + '/oauth/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ client_name: 'Claude', redirect_uris: [CB] }) })).json();
  const verifier = crypto.randomBytes(32).toString('base64url');
  const q = new URLSearchParams({ response_type: 'code', client_id: reg.client_id, redirect_uri: CB, code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', state: 'st' });
  const session = { 'x-ms-client-principal': principal(email) };
  const page = await (await fetch(base + '/oauth/authorize?' + q, { headers: session })).text();
  const csrf = page.match(/name="csrf" value="([^"]+)"/)[1];
  const r = await fetch(base + '/oauth/authorize', { method: 'POST', redirect: 'manual', headers: { ...session, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ ...Object.fromEntries(q), csrf, decision: 'allow' }) });
  const code = new URL(r.headers.get('location')).searchParams.get('code');
  const tok = await (await fetch(base + '/oauth/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: CB, client_id: reg.client_id, code_verifier: verifier }) })).json();
  let id = 0;
  return async (name, args) => {
    const res = await (await fetch(base + '/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tok.access_token }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }) })).json();
    return { error: res.result.isError ? res.result.content[0].text : null, out: res.result.structuredContent };
  };
}

test('connector: sign-in, then tools act as that person with their role and projects', async (t) => {
  const port = 3995;
  const base = 'http://127.0.0.1:' + port;
  const { root, data } = makeSite();
  const proc = spawn('node', [SERVER, root, '--port', String(port)], { stdio: 'ignore', env: { ...process.env, SITE_MODE: 'cloud', WEBSITE_AUTH_ENABLED: 'true', DATA_DIR: data } });
  t.after(() => proc.kill());
  for (let i = 0; i < 50; i++) { try { await fetch(base + '/health'); break; } catch { await wait(100); } }

  // discovery is public; /mcp asks for a token and says where to get one
  const unauth = await fetch(base + '/mcp', { method: 'POST', body: '{}' });
  assert.strictEqual(unauth.status, 401);
  // in cloud mode the site is always addressed over https (App Service ends TLS in front of it)
  assert.match(unauth.headers.get('www-authenticate'), /resource_metadata="https:\/\/127\.0\.0\.1:3995\/\.well-known\/oauth-protected-resource"/);
  assert.strictEqual((await (await fetch(base + '/.well-known/oauth-authorization-server')).json()).token_endpoint, 'https://127.0.0.1:3995/oauth/token');

  // the consent page needs the Microsoft session
  const noSession = await fetch(base + '/oauth/authorize?client_id=x', { redirect: 'manual' });
  assert.strictEqual(noSession.status, 302);
  assert.match(noSession.headers.get('location'), /^\/login\?next=/);
  // codes go only to Claude
  assert.strictEqual((await fetch(base + '/oauth/register', { method: 'POST', body: JSON.stringify({ redirect_uris: ['https://evil.example/cb'] }) })).status, 400);

  const dana = await signIn(base, 'dana@kkarc.com');
  let r = await dana('get_project', { project: 'ldpb' });
  assert.ifError(r.error);
  assert.deepStrictEqual(r.out.priorities.map(p => p.label), ['דחוף', 'גבוהה', 'נמוכה'], 'office list, minus what the project hides');
  assert.strictEqual(r.out.stages.find(s => s.default_for_new_tasks).path, 'מסלול תכנון › משימות שוטפות');

  r = await dana('create_tasks', { project: 'מגרש 4021', tasks: [{ title: 'א', priority: 'דחוף', discipline: 'ELEC' }, { title: 'ב', stage: 'רישוי › תיק מידע', due_date: '2030-01-01' }] });
  assert.ifError(r.error);
  const doc = () => JSON.parse(fs.readFileSync(path.join(data, 'projects', 'pabc123.json'), 'utf8'));
  let d = doc();
  const a = d.sheets[0].tasks.find(x => x.title === 'א');
  assert.ok(a && a.groupId === 'g1' && a.discipline === 'ELEC' && /^o/.test(a.priority) && a.dueDate > a.startDate);
  assert.strictEqual(d.sheets[1].tasks[0].dueDate, '2030-01-01');
  assert.match(d._by, /Claude/);
  assert.ok(d.listPrefs, 'the rest of the document is kept');

  r = await dana('update_task', { project: 'LDPB', task: 'תאום חשמל', add_update: { text: 'נשלח ליועץ', update_status: 'sent', owner: 'ELEC' }, add_subtasks: [{ title: 'תוכנית לוחות' }] });
  assert.ifError(r.error);
  r = await dana('update_task', { project: 'LDPB', task: 't1', complete_subtasks: ['לוחות'], status: 'בוצע' });
  assert.strictEqual(r.out.updated.status, 'בוצע');
  d = doc();
  const t1 = d.sheets[0].tasks.find(x => x.id === 't1');
  assert.deepStrictEqual([t1.events.length, t1.events[0].status, t1.events[0].assignee, t1.subtasks[0].done, t1.done], [1, 'sent', 'ELEC', true, true]);

  r = await dana('create_tasks', { project: 'LDPB', tasks: [{ title: 'x', discipline: 'NOPE' }] });
  assert.match(r.error, /Options/);
  r = await dana('search_tasks', { query: 'תיאום' });
  assert.ok(r.out.tasks.length === 0, 'done tasks are left out by default');
  r = await dana('search_tasks', { query: 'תיאום', include_done: true });
  assert.strictEqual(r.out.tasks[0].id, 't1');

  // a viewer reads but cannot write; someone off the team does not see the project
  const yoav = await signIn(base, 'yoav@kkarc.com');
  assert.ifError((await yoav('get_project', { project: 'LDPB' })).error);
  assert.match((await yoav('create_tasks', { project: 'LDPB', tasks: [{ title: 'x' }] })).error, /viewer/);
  const ruth = await signIn(base, 'ruth@kkarc.com');
  assert.match((await ruth('get_project', { project: 'LDPB' })).error, /No project/);
});

test('connector: a meeting is recorded and its items become tasks, updates, subtasks and principles', async (t) => {
  const port = 3996;
  const base = 'http://127.0.0.1:' + port;
  const { root, data } = makeSite();
  const proc = spawn('node', [SERVER, root, '--port', String(port)], { stdio: 'ignore', env: { ...process.env, SITE_MODE: 'cloud', WEBSITE_AUTH_ENABLED: 'true', DATA_DIR: data } });
  t.after(() => proc.kill());
  for (let i = 0; i < 50; i++) { try { await fetch(base + '/health'); break; } catch { await wait(100); } }
  const doc = () => JSON.parse(fs.readFileSync(path.join(data, 'projects', 'pabc123.json'), 'utf8'));
  const dana = await signIn(base, 'dana@kkarc.com');

  // a bad item stops the whole meeting before anything is written
  let r = await dana('create_meeting', { project: 'LDPB', title: 'תיאום', items: [{ topic: 'א', action: 'task' }, { topic: 'ב', action: 'update', task: 'אין כזו' }] });
  assert.match(r.error, /No task/);
  assert.strictEqual((doc().meetings || []).length, 0);

  r = await dana('create_meeting', {
    project: 'LDPB', title: 'ישיבת תיאום יועצים', date: '2026-10-01', track: 'רישוי', participants: ['יואב', 'מהנדס העיר (עירייה)'],
    items: [
      { topic: 'להעביר תוכנית לוחות ליועץ', for: 'ELEC', action: 'task', due_date: '2026-10-20', task_due_date: '2027-10-25' },
      { topic: 'היועץ קיבל את ההערות', action: 'update', task: 't1', update_status: 'comments', for: 'ELEC' },
      { topic: 'לבדוק עומסים', action: 'subtask', task: 'תיאום חשמל' },
      { topic: 'חזיתות בחיפוי אבן בלבד', for: 'ARCH', action: 'principle' },
      { topic: 'הוצג לוח זמנים', for: 'לידיעה' }
    ]
  });
  assert.ifError(r.error);
  assert.deepStrictEqual(r.out.items.map(i => [i.number, i.action]), [['1.1', 'task'], ['1.2', 'update'], ['1.3', 'subtask'], ['1.4', 'principle'], ['1.5', 'none']]);
  let d = doc();
  const m = d.meetings[0];
  assert.strictEqual(m.trackId, 'licensing');
  assert.deepStrictEqual(m.participants.map(p => [p.name, p.role, p.isCustom]), [['יואב', '', false], ['מהנדס העיר', 'עירייה', true]]);
  assert.deepStrictEqual(m.items.map(i => i.itemType), ['task', 'update', 'subtask', 'principle', null]);
  assert.strictEqual(m.items[4].assignee, 'לידיעה');
  const made = d.sheets[0].tasks.find(x => x.title === 'להעביר תוכנית לוחות ליועץ');
  assert.deepStrictEqual([made.sourceMeetingId, made.sourceMeetingItemId, made.discipline, made.dueDate], [m.id, m.items[0].id, 'ELEC', '2027-10-25']);
  // the minutes row keeps the minutes' own date, not the task's
  assert.strictEqual(m.items[0].dueDate, '2026-10-20');
  const t1 = d.sheets[0].tasks.find(x => x.id === 't1');
  assert.deepStrictEqual([t1.events[0].status, t1.events[0].date, t1.events[0].sourceMeetingId, t1.subtasks[0].title], ['comments', '2026-10-01', m.id, 'לבדוק עומסים']);
  assert.ok(t1.activityLog.some(e => /מישיבה/.test(e.text)));
  assert.deepStrictEqual([d.standalonePrinciples[0].discipline, d.standalonePrinciples[0].sourceMeetingItemId], ['ARCH', m.items[3].id]);

  // the same meeting twice is refused; more items go through add_meeting_items and continue the numbering
  r = await dana('create_meeting', { project: 'LDPB', title: 'ישיבת תיאום יועצים', date: '2026-10-01', items: [{ topic: 'x' }] });
  assert.match(r.error, /already exists/);
  r = await dana('add_meeting_items', { project: 'LDPB', meeting: 'תיאום יועצים', items: [{ topic: 'הגשה לוועדה', action: 'milestone', due_date: '2026-12-01' }] });
  assert.ifError(r.error);
  assert.strictEqual(r.out.items[0].number, '1.6');
  const ms = doc().licensingMilestones[0];
  assert.deepStrictEqual([ms.date, ms.sourceMeetingId], ['2026-12-01', m.id]);

  // headings and sub-items keep the document's numbering
  r = await dana('create_meeting', { project: 'LDPB', title: 'סיכום מ-PDF', date: '2026-10-25', participants: [
    { as_written: 'דנה (אדריכלות)', tag: 'דנה' }, { as_written: 'ויקי ק. (חשמל)', tag: 'ויקי' }, { as_written: 'אלי (יועץ חשמל)', tag: 'ELEC' },
    { as_written: 'רענן סיטון (חכ"ל לוד)' }, 'יואב'], items: [
    { number: '1', topic: 'כללי' }, { number: '1.1', topic: 'הועברו תכניות', for: 'ARCH', due_date: '2026-11-15' }, { number: '1.1.1', topic: 'נספח אשפה' },
    { number: '2', topic: 'חשמל' }, { topic: 'פניות לבזק — מיידי', for: 'ELEC' }] });
  assert.ifError(r.error);
  assert.deepStrictEqual(r.out.items.map(i => i.number), ['1', '1.1', '1.1.1', '2', '2.1']);
  // participants keep the text as written; the tag says who they are, and what matched nothing is left open
  assert.deepStrictEqual(r.out.participants_untagged, ['רענן סיטון']);
  const pp = doc().meetings.find(x => x.title === 'סיכום מ-PDF').participants;
  assert.deepStrictEqual(pp.map(x => [x.name, x.role, x.tag && x.tag.kind, x.tag && x.tag.label]), [
    ['דנה', 'אדריכלות', 'person', 'דנה'], ['ויקי ק.', 'חשמל', 'person', 'ויקי קרילובצקי'], ['אלי', 'יועץ חשמל', 'discipline', 'ELEC'],
    ['רענן סיטון', 'חכ"ל לוד', undefined, undefined], ['יואב', '', 'person', 'יואב']]);
  assert.ok((await dana('get_project', { project: 'LDPB' })).out.contacts.some(x => x.name === 'ויקי קרילובצקי'));
  // a tag the user made by hand is remembered for the next meeting
  const hand = doc(); const pm = hand.meetings.find(x => x.title === 'סיכום מ-PDF');
  pm.participants.find(x => x.name === 'רענן סיטון').tag = { kind: 'person', id: 'רענן סיטון', label: 'רענן סיטון', by: 'user' };
  pm.participants.find(x => x.name === 'אלי').tag = { kind: 'discipline', id: 'PLUM', label: 'PLUM', by: 'user' };
  fs.writeFileSync(path.join(data, 'projects', 'pabc123.json'), JSON.stringify(hand));
  assert.ok((await dana('get_project', { project: 'LDPB' })).out.known_participants.some(x => x.as_written === 'רענן סיטון (חכ"ל לוד)' && x.tag === 'רענן סיטון'));
  r = await dana('create_meeting', { project: 'LDPB', title: 'המשך', date: '2026-10-20', participants: ['רענן סיטון (חכ"ל)', { as_written: 'אלי (יועץ)', tag: 'ELEC' }], items: [{ topic: 'סעיף' }] });
  assert.ifError(r.error);
  assert.strictEqual(r.out.participants_untagged, undefined);
  assert.deepStrictEqual(doc().meetings.find(x => x.title === 'המשך').participants.map(x => x.tag.label), ['רענן סיטון', 'PLUM']);

  r = await dana('get_meeting', { project: 'LDPB', meeting: '2026-10-01' });
  assert.strictEqual(r.out.items[0].task, 'להעביר תוכנית לוחות ליועץ');
  assert.match(r.out.items[0].link, /task=/);
  assert.strictEqual(r.out.items[1].became, 'עדכון');
  r = await dana('list_meetings', { project: 'LDPB' });
  const yo = r.out.meetings.find(x => x.title === 'ישיבת תיאום יועצים');
  assert.deepStrictEqual([r.out.count, yo.items, yo.acted_on], [3, 6, 5]);
  // the brief: the latest meeting by default, with its headings, and where each item's task stands
  r = await dana('meeting_brief', { project: 'LDPB' });
  assert.ifError(r.error);
  assert.strictEqual(r.out.last_meeting.title, 'סיכום מ-PDF');
  assert.deepStrictEqual(r.out.last_meeting.items.slice(0, 2).map(i => [i.number, i.heading || i.topic]), [['1', 'כללי'], ['1.1', 'הועברו תכניות']]);
  r = await dana('meeting_brief', { project: 'LDPB', meeting: '2026-10-01' });
  const first = r.out.last_meeting.items[0];
  assert.deepStrictEqual([first.number, first.task.title, first.task_done], ['1.1', 'להעביר תוכנית לוחות ליועץ', false]);
  assert.ok(r.out.changed_tasks.some(x => x.title === 'להעביר תוכנית לוחות ליועץ' && x.activity.some(a => /מישיבה/.test(a))));
  assert.strictEqual(r.out.milestones_due[0].title, 'הגשה לוועדה');
  assert.ok(r.out.milestones_due[0].days_late > 0);
  r = await dana('get_task', { project: 'LDPB', task: 'לוחות ליועץ' });
  assert.strictEqual(r.out.from_meeting, '2026-10-01 ישיבת תיאום יועצים');
});

test('connector: delete_task removes a task by id and keeps a copy on the server', async (t) => {
  const port = 3997;
  const base = 'http://127.0.0.1:' + port;
  const { root, data } = makeSite();
  const proc = spawn('node', [SERVER, root, '--port', String(port)], { stdio: 'ignore', env: { ...process.env, SITE_MODE: 'cloud', WEBSITE_AUTH_ENABLED: 'true', DATA_DIR: data } });
  t.after(() => proc.kill());
  for (let i = 0; i < 50; i++) { try { await fetch(base + '/health'); break; } catch { await wait(100); } }
  const doc = () => JSON.parse(fs.readFileSync(path.join(data, 'projects', 'pabc123.json'), 'utf8'));

  const yoav = await signIn(base, 'yoav@kkarc.com');
  assert.match((await yoav('delete_task', { project: 'LDPB', task: 't1' })).error, /viewer/);
  const dana = await signIn(base, 'dana@kkarc.com');
  assert.match((await dana('delete_task', { project: 'LDPB', task: 'תיאום חשמל' })).error, /No task with id/, 'a title is not enough');
  const r = await dana('delete_task', { project: 'LDPB', task: 't1' });
  assert.ifError(r.error);
  assert.strictEqual(r.out.deleted.title, 'תיאום חשמל');
  assert.ok(!doc().sheets[0].tasks.some(x => x.id === 't1'));
  const kept = fs.readdirSync(path.join(data, 'deleted', 'pabc123'));
  assert.strictEqual(kept.length, 1);
  const copy = JSON.parse(fs.readFileSync(path.join(data, 'deleted', 'pabc123', kept[0]), 'utf8'));
  assert.deepStrictEqual([copy.task.id, copy.sheetId, copy.deletedBy], ['t1', 'home', 'דנה (Claude)']);
});

test('connector: personal tasks go to the person\'s own /api/personal list', async (t) => {
  const port = 3972;
  const base = 'http://127.0.0.1:' + port;
  const { root, data } = makeSite();
  const proc = spawn('node', [SERVER, root, '--port', String(port)], { stdio: 'ignore', env: { ...process.env, SITE_MODE: 'cloud', WEBSITE_AUTH_ENABLED: 'true', DATA_DIR: data } });
  t.after(() => proc.kill());
  for (let i = 0; i < 50; i++) { try { await fetch(base + '/health'); break; } catch { await wait(100); } }
  const personal = async email => {
    const r = await fetch(base + '/api/personal', { headers: { 'x-ms-client-principal': principal(email) } });
    return { etag: r.headers.get('etag'), doc: await r.json() };
  };
  const session = { 'x-ms-client-principal': principal('dana@kkarc.com'), 'Content-Type': 'application/json' };
  // the page already keeps a task and preferences there
  await fetch(base + '/api/personal', { method: 'POST', headers: session, body: JSON.stringify({ tasks: [{ id: 'old', title: 'קיימת', statusId: 'N', dueDate: '2030-01-01' }], prefs: { colLayout: { mytasks: { a: 1 } } } }) });
  const before = await personal('dana@kkarc.com');

  const dana = await signIn(base, 'dana@kkarc.com');
  let r = await dana('create_personal_tasks', { tasks: [{ title: 'להתקשר לרואה החשבון', priority: 'דחוף', note: 'לפני יום חמישי' }, { title: 'לחדש דרכון', start_date: '2030-02-01' }] });
  assert.ifError(r.error);
  assert.deepStrictEqual(r.out.created.map(x => x.priority), ['דחוף', 'בינונית']);
  assert.match(r.out.created[0].link, /\/project_hub_01\?go=mytasks$/);

  const after = await personal('dana@kkarc.com');
  assert.notStrictEqual(after.etag, before.etag, 'an open page sees a new version');
  assert.deepStrictEqual(after.doc.prefs, { colLayout: { mytasks: { a: 1 } } });
  const [old, call, pass] = after.doc.tasks;
  assert.strictEqual(old.id, 'old');
  assert.strictEqual(call.title, 'להתקשר לרואה החשבון');
  assert.deepStrictEqual([call.priority, call.statusId, call.comment, call.done], ['urgent', 'N', 'לפני יום חמישי', false]);
  assert.strictEqual(call.dueDate, new Date(Date.parse(call.startDate) + 14 * 864e5).toISOString().slice(0, 10), 'due in 14 days');
  assert.deepStrictEqual([pass.priority, pass.startDate, pass.dueDate], ['medium', '2030-02-01', '2030-02-15']);
  assert.match(call.activityLog[0].user, /דנה \(Claude\)/);

  // nobody else's list changes; a viewer may still keep their own
  assert.deepStrictEqual((await personal('ruth@kkarc.com')).doc, {});
  const yoav = await signIn(base, 'yoav@kkarc.com');
  assert.ifError((await yoav('create_personal_tasks', { tasks: [{ title: 'שלי' }] })).error);
  assert.deepStrictEqual((await personal('yoav@kkarc.com')).doc.tasks.map(x => x.title), ['שלי']);
  assert.strictEqual((await personal('dana@kkarc.com')).doc.tasks.length, 3);

  assert.match((await dana('create_personal_tasks', { tasks: [{ title: 'x', due_date: '1.5.2030' }] })).error, /YYYY-MM-DD/);
  assert.match((await dana('create_personal_tasks', { tasks: [{ title: 'x', priority: 'מיידי' }] })).error, /Unknown priority/);

  r = await dana('list_personal_tasks', {});
  assert.ifError(r.error);
  assert.deepStrictEqual(r.out.tasks.map(x => x.title), ['להתקשר לרואה החשבון', 'קיימת', 'לחדש דרכון'], 'soonest due first');
  assert.strictEqual(r.out.tasks[0].status, 'לא התחיל');
  assert.deepStrictEqual((await dana('list_personal_tasks', { query: 'דרכון' })).out.tasks.map(x => x.title), ['לחדש דרכון']);
});

test('connector: my plan is read by היום / השבוע / בהמשך and changed, personal tasks included', async (t) => {
  const port = 3974;
  const base = 'http://127.0.0.1:' + port;
  const { root, data } = makeSite();
  const day = n => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
  const projFile = path.join(data, 'projects', 'pabc123.json');
  const proj = JSON.parse(fs.readFileSync(projFile, 'utf8'));
  proj.team[1].access = 'editor';
  proj.sheets[0].tasks = [
    { id: 't1', title: 'תיאום חשמל', statusId: 'N', dueDate: day(-3), assigneeIds: ['st01', 'st02'], events: [], subtasks: [] },
    { id: 't2', title: 'תכנית גגות', statusId: 'N', assigneeIds: ['st02'], events: [], subtasks: [] },
    { id: 't3', title: 'סגורה', statusId: 'C', done: true, assigneeIds: ['st01'], events: [], subtasks: [] }
  ];
  fs.writeFileSync(projFile, JSON.stringify(proj));
  const proc = spawn('node', [SERVER, root, '--port', String(port)], { stdio: 'ignore', env: { ...process.env, SITE_MODE: 'cloud', WEBSITE_AUTH_ENABLED: 'true', DATA_DIR: data } });
  t.after(() => proc.kill());
  for (let i = 0; i < 50; i++) { try { await fetch(base + '/health'); break; } catch { await wait(100); } }
  const headers = email => ({ 'x-ms-client-principal': principal(email), 'Content-Type': 'application/json' });
  const personal = async email => (await fetch(base + '/api/personal', { headers: headers(email) })).json();
  const save = (email, doc) => fetch(base + '/api/personal', { method: 'POST', headers: headers(email), body: JSON.stringify(doc) });
  await save('dana@kkarc.com', {
    tasks: [{ id: 'm1', title: 'לחדש דרכון', statusId: 'N', priority: 'urgent', subtasks: [{ id: 'sb', title: 'לצלם תמונה', done: false }] }, { id: 'm2', title: 'רואה חשבון', statusId: 'N' }],
    prefs: { colLayout: { a: 1 }, plan: { 'pabc123:t1': { b: 'today', d: day(-1) }, 'me:m1': { b: 'later', d: day(-9) }, 'pabc123:t3': { b: 'today', d: day(0) } } }
  });
  const ids = r => Object.fromEntries(r.out.plan.map(s => [s.label, s.tasks.map(x => x.id)]));
  const dana = await signIn(base, 'dana@kkarc.com');

  let r = await dana('get_my_plan', {});
  assert.ifError(r.error);
  assert.deepStrictEqual(ids(r), { 'היום': ['t1'], 'השבוע': [], 'בהמשך': ['m1'] }, 'a day that passed rolls into today; a finished task is out');
  const [t1] = r.out.plan[0].tasks;
  assert.deepStrictEqual([t1.project, t1.days_late, t1.rolled_from, t1.shared_with], ['LDPB', 3, day(-1), ['יואב']]);
  assert.strictEqual(r.out.plan[2].tasks[0].project, 'אישי');
  assert.deepStrictEqual(r.out.attention_counts, { late: 1, near: 0, stuck: 0, urgent: 1 });
  assert.strictEqual(r.out.attention, undefined);
  r = await dana('get_my_plan', { section: 'later', project: 'אישי', include_attention: true, include_rest: true });
  assert.deepStrictEqual(ids(r), { 'בהמשך': ['m1'] });
  assert.deepStrictEqual([r.out.attention.urgent[0].planned, r.out.rest.map(x => x.id)], ['בהמשך', ['m2']]);

  // moves: by id alone, by title in a project, a personal task by title, and out of the plan
  r = await dana('set_my_plan', { items: [{ task: 'm1', when: 'today' }, { task: 'גגות', project: 'LDPB', when: 'later' }, { task: 'חשבון', project: 'אישי', when: 'later' }, { task: 't1', when: 'none' }] });
  assert.ifError(r.error);
  assert.deepStrictEqual(r.out.changed.map(x => [x.id, x.was, x.now]), [['m1', 'בהמשך', 'היום'], ['t2', 'לא מתוכנן', 'בהמשך'], ['m2', 'לא מתוכנן', 'בהמשך'], ['t1', 'היום', 'לא מתוכנן']]);
  let mine = await personal('dana@kkarc.com');
  assert.deepStrictEqual(mine.prefs, { colLayout: { a: 1 }, plan: { 'me:m1': { b: 'today', d: day(0) }, 'pabc123:t2': { b: 'later', d: day(0) }, 'me:m2': { b: 'later', d: day(0) }, 'pabc123:t3': { b: 'today', d: day(0) } } });
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(projFile, 'utf8')), proj, 'the project itself is untouched');

  // one bad item: nothing is written
  assert.match((await dana('set_my_plan', { items: [{ task: 'm1', when: 'later' }, { task: 'nope', when: 'today' }] })).error, /No open task/);
  assert.match((await dana('set_my_plan', { items: [{ task: 't3', when: 'today' }] })).error, /already done/);
  assert.match((await dana('set_my_plan', { items: [{ task: 'm1', when: 'someday' }] })).error, /Unknown when/);
  assert.deepStrictEqual((await personal('dana@kkarc.com')).prefs, mine.prefs);

  // personal tasks: change, close, create in the plan, delete
  r = await dana('update_personal_task', { task: 'דרכון', title: 'לחדש דרכון לילדים', priority: 'גבוהה', due_date: '2031-01-05', note: 'לפני הטיסה', description: 'שורה\n<b>', add_subtasks: ['לקבוע תור'], complete_subtasks: ['לצלם'], plan: 'later' });
  assert.ifError(r.error);
  assert.deepStrictEqual([r.out.updated.title, r.out.updated.planned, r.out.updated.subtasks.map(x => x.done)], ['לחדש דרכון לילדים', 'בהמשך', [true, false]]);
  mine = await personal('dana@kkarc.com');
  const m1 = mine.tasks.find(x => x.id === 'm1');
  assert.deepStrictEqual([m1.priority, m1.dueDate, m1.comment, m1.description, mine.prefs.plan['me:m1'].b], ['high', '2031-01-05', 'לפני הטיסה', 'שורה<br>&lt;b&gt;', 'later']);
  assert.strictEqual((await dana('update_personal_task', { task: 'm1', due_date: '' })).out.updated.due, undefined);
  assert.ifError((await dana('update_personal_task', { task: 'm2', status: 'בוצע' })).error);
  assert.deepStrictEqual((await dana('list_personal_tasks', {})).out.tasks.map(x => [x.id, x.planned]), [['m1', 'בהמשך']]);
  r = await dana('create_personal_tasks', { tasks: [{ title: 'חדשה', plan: 'today' }] });
  assert.strictEqual(r.out.created[0].planned, 'היום');
  assert.deepStrictEqual(ids(await dana('get_my_plan', { section: 'today' }))['היום'], [r.out.created[0].id]);
  assert.match((await dana('delete_personal_task', { task: 'חדשה' })).error, /No personal task with id/);
  assert.ifError((await dana('delete_personal_task', { task: r.out.created[0].id })).error);
  mine = await personal('dana@kkarc.com');
  assert.ok(!mine.tasks.some(x => x.title === 'חדשה') && !mine.prefs.plan['me:' + r.out.created[0].id]);

  // a project hidden on the screen is left out, and said so
  await save('dana@kkarc.com', { ...mine, prefs: { ...mine.prefs, mtHideProj: { pabc123: true } } });
  r = await dana('get_my_plan', {});
  assert.deepStrictEqual([ids(r)['בהמשך'], r.out.hidden_on_screen.projects, r.out.hidden_on_screen.planned_tasks], [['m1'], ['LDPB'], 1]);
  assert.deepStrictEqual(ids(await dana('get_my_plan', { project: 'LDPB' }))['בהמשך'], ['t2']);

  // list_my_plan: today then the week, by deadline, the hidden project included and בהמשך left out
  const week = { b: 'week', d: day(5) }, today = { b: 'today', d: day(0) };
  await save('dana@kkarc.com', { tasks: [{ id: 'm1', title: 'דרכון', statusId: 'N', priority: 'high', dueDate: day(2) }, { id: 'm3', title: 'אחר כך', statusId: 'N' }, { id: 'm4', title: 'בלי תאריך', statusId: 'N' }],
    prefs: { mtHideProj: { pabc123: true }, plan: { 'me:m4': today, 'pabc123:t2': today, 'me:m1': today, 'pabc123:t1': week, 'me:m3': { b: 'later', d: day(0) } } } });
  const saved = await personal('dana@kkarc.com');
  r = await dana('list_my_plan', {});
  assert.ifError(r.error);
  assert.deepStrictEqual(r.out.items.map(x => [x.list, x.type, x.id, x.project_id]), [['היום', 'personal_task', 'm1', null], ['היום', 'task', 't2', 'pabc123'], ['היום', 'personal_task', 'm4', null], ['השבוע', 'task', 't1', 'pabc123']]);
  const { link, ...first } = r.out.items[0];
  assert.deepStrictEqual(first, { list: 'היום', type: 'personal_task', id: 'm1', project_id: null, title: 'דרכון', status: 'לא התחיל', priority: 'גבוהה', due: day(2) });
  assert.match(r.out.items[3].link, /project=pabc123&sheet=home&task=t1$/);
  assert.deepStrictEqual(await personal('dana@kkarc.com'), saved, 'reading changes nothing');
  assert.deepStrictEqual((await dana('list_projects', {})).out.projects.map(p => [p.id, p.managed_by_me]), [['ph01', false], ['pabc123', true]]);

  // someone else sees only their own: a viewer reads and arranges their plan too
  const yoav = await signIn(base, 'yoav@kkarc.com');
  r = await yoav('get_my_plan', { include_attention: true });
  assert.deepStrictEqual([ids(r), r.out.attention.late.map(x => x.id)], [{ 'היום': [], 'השבוע': [], 'בהמשך': [] }, ['t1']]);
  assert.match((await yoav('set_my_plan', { items: [{ task: 'm1', when: 'today' }] })).error, /No open task/);
  assert.ifError((await yoav('set_my_plan', { items: [{ task: 't2', when: 'today' }] })).error);
  assert.deepStrictEqual((await yoav('list_projects', {})).out.projects.map(p => [p.id, p.managed_by_me]), [['pabc123', false]]);
  assert.deepStrictEqual((await yoav('list_my_plan', {})).out.items.map(x => x.id), ['t2']);
  assert.deepStrictEqual(ids(await yoav('get_my_plan', {}))['היום'], ['t2']);
});

test('connector: a person sees their own connection and can disconnect it', async (t) => {
  const port = 3998;
  const base = 'http://127.0.0.1:' + port;
  const { root, data } = makeSite();
  const proc = spawn('node', [SERVER, root, '--port', String(port)], { stdio: 'ignore', env: { ...process.env, SITE_MODE: 'cloud', WEBSITE_AUTH_ENABLED: 'true', DATA_DIR: data } });
  t.after(() => proc.kill());
  for (let i = 0; i < 50; i++) { try { await fetch(base + '/health'); break; } catch { await wait(100); } }
  const as = email => ({ 'x-ms-client-principal': principal(email) });
  const status = async email => (await fetch(base + '/api/claude-connection', { headers: as(email) })).json();

  assert.deepStrictEqual(await status('dana@kkarc.com'), { connected: false, since: null, lastUsed: null });
  assert.strictEqual((await fetch(base + '/api/claude-connection')).status, 401, 'needs the Microsoft session');
  const dana = await signIn(base, 'dana@kkarc.com');
  assert.ifError((await dana('list_projects', {})).error);
  let st = await status('dana@kkarc.com');
  assert.ok(st.connected && st.since && st.lastUsed);
  assert.strictEqual((await status('yoav@kkarc.com')).connected, false, 'only your own connection');

  const r = await (await fetch(base + '/api/claude-connection/revoke', { method: 'POST', headers: as('dana@kkarc.com') })).json();
  assert.strictEqual(r.revoked, 2, 'access and refresh token');
  assert.strictEqual((await status('dana@kkarc.com')).connected, false);
  await assert.rejects(dana('list_projects', {}), 'the old token no longer works');
});

test('connector: attach_file gives a link where a photo or file is added to a task or a finishes row', async (t) => {
  const port = 3989;
  const base = 'http://127.0.0.1:' + port;
  const { root, data } = makeSite();
  const proc = spawn('node', [SERVER, root, '--port', String(port)], { stdio: 'ignore', env: { ...process.env, SITE_MODE: 'cloud', WEBSITE_AUTH_ENABLED: 'true', DATA_DIR: data } });
  t.after(() => proc.kill());
  for (let i = 0; i < 50; i++) { try { await fetch(base + '/health'); break; } catch { await wait(100); } }
  const doc = () => JSON.parse(fs.readFileSync(path.join(data, 'projects', 'pabc123.json'), 'utf8'));
  const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4c40000000049454e44ae426082', 'hex');
  const local = link => link.replace('https://127.0.0.1:' + port, base);

  const dana = await signIn(base, 'dana@kkarc.com');
  assert.match((await dana('attach_file', { project: 'LDPB' })).error, /either task or finish_row/);
  let r = await dana('attach_file', { project: 'LDPB', task: 'תאום חשמל' });
  assert.ifError(r.error);
  assert.match(r.out.upload_link, /^https:\/\/127\.0\.0\.1:3989\/attach\?t=/);
  const link = local(r.out.upload_link);
  const api = link.replace('/attach?', '/api/attach?');

  // the page and its info need only the link, not a Microsoft session (the phone may have none)
  const page = await fetch(link);
  assert.strictEqual(page.status, 200);
  assert.match(await page.text(), /capture="environment"/);
  const info = await (await fetch(api)).json();
  assert.deepStrictEqual([info.kind, info.label, info.project], ['task', 'תיאום חשמל', 'LDPB מגרש 4021']);
  assert.strictEqual((await fetch(base + '/api/attach?t=nope')).status, 410);

  let up = await fetch(api + '&name=' + encodeURIComponent('תמונה.png'), { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: PNG });
  assert.strictEqual(up.status, 200);
  const att = doc().sheets[0].tasks[0].attachments;
  assert.strictEqual(att.length, 1);
  assert.strictEqual(att[0].name, 'תמונה.png');
  assert.match(att[0].url, /^\/data\/attachments\/project-hub-01\/[a-z0-9-]+\.png$/);
  assert.match(doc().sheets[0].tasks[0].activityLog.slice(-1)[0].text, /צורף קובץ/);
  // the stored file is served to a signed-in person
  const got = await fetch(base + att[0].url, { headers: { 'x-ms-client-principal': principal('dana@kkarc.com') } });
  assert.deepStrictEqual(Buffer.from(await got.arrayBuffer()), PNG);
  assert.strictEqual((await fetch(api + '&name=x.exe', { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: 'MZ' })).status, 415);
  up = await fetch(api + '&name=spec.pdf', { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: '%PDF-1.4' });
  assert.strictEqual(up.status, 200);
  assert.strictEqual(doc().sheets[0].tasks[0].attachments[1].type, 'application/pdf');

  // finishes row: the first photo becomes the image, the rest go to its documents
  r = await dana('attach_file', { project: 'LDPB', finish_row: 'ריצוף לובי' });
  assert.ifError(r.error);
  const fapi = local(r.out.upload_link).replace('/attach?', '/api/attach?');
  assert.strictEqual((await (await fetch(fapi + '&name=a.png', { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: PNG })).json()).as, 'image');
  assert.strictEqual((await (await fetch(fapi + '&name=b.png', { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: PNG })).json()).as, 'file');
  const row = doc().finishes[0];
  assert.strictEqual(row.image.name, 'a.png');
  assert.deepStrictEqual(row.files.map(f => f.name), ['b.png']);

  // a viewer gets no link; disconnecting Claude ends the links made through it
  const yoav = await signIn(base, 'yoav@kkarc.com');
  assert.match((await yoav('attach_file', { project: 'LDPB', task: 't1' })).error, /viewer/);
  await fetch(base + '/api/claude-connection/revoke', { method: 'POST', headers: { 'x-ms-client-principal': principal('dana@kkarc.com') } });
  assert.strictEqual((await fetch(api)).status, 410);
});

test('connector: a management project is Section › sub-section, with no tracks and no default list', async (t) => {
  const port = 4001;
  const base = 'http://127.0.0.1:' + port;
  const { root, data } = makeSite();
  const file = path.join(data, 'projects', 'pabc123.json');
  fs.writeFileSync(file, JSON.stringify({
    projectName: 'AI', projectMeta: { kind: 'admin', layout: 'sections' }, team: [{ staffId: 'st01' }],
    tracks: [{ id: 'ongoing', label: 'ניהול תכנון', trackValue: null, stageOrder: [] }],
    sheets: [
      { id: 's1', name: 'REVIT', type: 'list', track: null, groups: [{ id: 'g1', name: 'כללי', direct: true }, { id: 'g2', name: 'משפחות' }], tasks: [{ id: 't1', groupId: 'g1', title: 'ייצוא', statusId: 'N', events: [], subtasks: [] }] },
      { id: 's2', name: 'DB / SQL', type: 'list', track: null, groups: [{ id: 'g3', name: 'כללי', direct: true }], tasks: [] }
    ]
  }));
  const proc = spawn('node', [SERVER, root, '--port', String(port)], { stdio: 'ignore', env: { ...process.env, SITE_MODE: 'cloud', WEBSITE_AUTH_ENABLED: 'true', DATA_DIR: data } });
  t.after(() => proc.kill());
  for (let i = 0; i < 50; i++) { try { await fetch(base + '/health'); break; } catch { await wait(100); } }
  const doc = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  const dana = await signIn(base, 'dana@kkarc.com');

  let r = await dana('get_project', { project: 'LDPB' });
  assert.ifError(r.error);
  assert.deepStrictEqual(r.out.stages.map(s => [s.path, s.groups]), [['REVIT', ['משפחות']], ['DB / SQL', []]]);
  assert.ok(r.out.layout && !r.out.disciplines.length && !r.out.stages.some(s => s.default_for_new_tasks) && !r.out.defaults.stage);

  assert.match((await dana('create_tasks', { project: 'LDPB', tasks: [{ title: 'x' }] })).error, /REVIT \| DB/);
  assert.match((await dana('create_tasks', { project: 'LDPB', tasks: [{ title: 'x', stage: 'NOPE' }] })).error, /Sections: REVIT/);
  r = await dana('create_tasks', { project: 'LDPB', tasks: [{ title: 'דלת', stage: 'REVIT › משפחות' }, { title: 'טבלה', stage: 'DB / SQL' }] });
  assert.ifError(r.error);
  assert.deepStrictEqual(r.out.created.map(x => x.stage), ['REVIT › משפחות', 'DB / SQL']);
  assert.strictEqual(doc().sheets[0].tasks.find(x => x.title === 'דלת').groupId, 'g2');

  // updates have no place on screen there, so the text is kept in the description
  r = await dana('update_task', { project: 'LDPB', task: 't1', add_update: { text: 'עובד', date: '2026-01-02' } });
  assert.ifError(r.error);
  const t1 = doc().sheets[0].tasks.find(x => x.id === 't1');
  assert.deepStrictEqual([t1.events.length, t1.description], [0, '2026-01-02 — עובד']);
});
