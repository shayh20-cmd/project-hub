'use strict';
// היום של הצוות (/api/team-today): closed by default, and when open, only what may leave the server does.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const SERVER = path.join(__dirname, '..', 'server.js');
const wait = ms => new Promise(r => setTimeout(r, ms));
const PAGE = `<!doctype html><script>
const STATUSES=[{id:'N',label:'לא התחיל'},{id:'C',label:'בוצע'}];const PRIORITIES=[{id:'high',label:'גבוהה'}];const DISCIPLINES=[{id:'ARCH',label:'ARCH'}];
const OFFICE_STAFF=[{id:'st01',name:'נועה',email:'noa@example.com'},{id:'st02',name:'עומר',email:'Omer@example.com'},{id:'st03',name:'הילה',email:'hila@example.com'},{id:'st04',name:'יואב',email:'yoav@example.com'}];
const DEFAULT_OFFICE_ROLES = {
  st01: 'editor'
};
/* ═══ exec-logic ═══ */var EXEC_TYPES,EXEC_PARTIES,execIsClosed,execNewItem,execBumpSeq,execRespond,execAddRevision,execDecide,execDecideChange,execSetStatus,execWaiting,execBallDays,execPartyLabel,execAddWorkdays,finishStatus,finishFromSubmittal,finishNoteForChange,finishUnlinkItem,FINISH_ZONES,finishZone,finishCat;/* ═══ /exec-logic ═══ */
</script>`;
const day = n => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
const task = (id, x) => ({ id, title: 'משימה ' + id, statusId: 'N', events: [], subtasks: [], ...x });

function makeSite() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-team-site-')), data = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-team-data-'));
  fs.writeFileSync(path.join(root, 'project_hub_01.html'), PAGE);
  fs.writeFileSync(path.join(root, 'login.html'), '<!doctype html><title>login</title>');
  const json = (f, d) => { fs.mkdirSync(path.dirname(path.join(data, f)), { recursive: true }); fs.writeFileSync(path.join(data, f), JSON.stringify(d)); };
  json('hub_projects.json', { projects: [{ id: 'pmine1', name: 'שלי', code: 'MINE', visibility: 'shared' }, { id: 'pother1', name: 'של אחרים', code: 'OTHR', visibility: 'shared' }] });
  const project = (id, noa, tasks) => json('projects/' + id + '.json', {
    projectName: id, team: [{ staffId: 'st01', access: noa }, { staffId: 'st02', access: 'editor' }, { staffId: 'st03', access: 'editor' }, { staffId: 'st04', access: 'editor' }],
    tracks: [{ id: 'ongoing', label: 'תכנון', stageOrder: ['home'] }], sheets: [{ id: 'home', name: 'שוטף', type: 'list', track: null, groups: [], tasks }]
  });
  project('pmine1', 'manager', [task('t1'), task('t2'), task('t3'), task('t4', { statusId: 'C' }), task('t5'), task('t6')]);
  project('pother1', 'editor', [task('x1')]);
  const personal = (mail, prefs, tasks = []) => json('personal/' + crypto.createHash('sha256').update(mail).digest('hex').slice(0, 32) + '.json', { tasks, prefs });
  personal('omer@example.com', { plan: {
    'pmine1:t1': { b: 'today', d: day(-3) }, 'pmine1:t2': { b: 'week', d: day(6) }, 'pmine1:t3': { b: 'later', d: day(0) }, 'pmine1:t4': { b: 'today', d: day(0) },
    'pmine1:t5': { b: 'back', d: day(5) }, 'pmine1:t6': { b: 'back', d: day(-2) }, 'pother1:x1': { b: 'today', d: day(-1) }, 'me:p1': { b: 'today', d: day(-1) }
  } }, [task('p1', { title: 'עניין פרטי' })]);
  personal('hila@example.com', { shareToday: false, plan: { 'pmine1:t1': { b: 'today', d: day(-1) } } });
  return { root, data };
}
async function serve(t, port, env) {
  const { root, data } = makeSite();
  const proc = spawn('node', [SERVER, root, '--port', String(port)], { stdio: 'ignore', env: { ...process.env, SITE_MODE: 'cloud', WEBSITE_AUTH_ENABLED: 'true', DATA_DIR: data, TEAM_TODAY: '', ...env } });
  t.after(() => proc.kill());
  const base = 'http://127.0.0.1:' + port;
  for (let i = 0; i < 50; i++) { try { await fetch(base + '/health'); break; } catch { await wait(100); } }
  return mail => fetch(base + '/api/team-today', { headers: mail ? { 'x-ms-client-principal': Buffer.from(JSON.stringify({ claims: [{ typ: 'preferred_username', val: mail }, { typ: 'name', val: mail }] })).toString('base64') } : {} });
}

test('closed with TEAM_TODAY=off: nobody\'s plan is sent', async t => {
  const get = await serve(t, 3961, { TEAM_TODAY: 'off' });
  assert.deepStrictEqual(await (await get('noa@example.com')).json(), { open: false });
  assert.strictEqual((await get(null)).status, 401);
});

test('open: only today, only the projects I manage, and nothing of who turned it off', async t => {
  const get = await serve(t, 3962, {});
  const text = await (await get('noa@example.com')).text(), out = JSON.parse(text);
  assert.strictEqual(out.open, true, text);
  assert.deepStrictEqual(out.people.map(p => [p.id, p.tasks.map(x => x.id).sort()]), [['st02', ['t1', 't6']], ['st03', []], ['st04', []]]);
  // turned off looks the same as no plan at all
  assert.deepStrictEqual(Object.keys(out.people[1]), Object.keys(out.people[2]));
  for (const secret of ['משימה t2', 'משימה t3', 'משימה t5', 'משימה x1', 'עניין פרטי', 'example.com', 'shareToday']) assert.ok(!text.includes(secret), secret);
  // someone who manages nothing gets nobody
  assert.deepStrictEqual((await (await get('omer@example.com')).json()).people, []);
});
