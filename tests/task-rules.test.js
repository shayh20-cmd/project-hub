'use strict';
const test = require('node:test');
const assert = require('node:assert');
const R = require('../task-rules.js');
const code = t => R.readTitle(t).code;

test('a word of one discipline decides', () => {
  const want = {
    'תיאום קונסטרוקציה בקומת קרקע': 'STRC', 'סימון פתחים לקונסטרוקטור': 'STRC', 'בדיקת לוח החשמל': 'ELEC', 'מיקום הPV בגג': 'ELEC', 'תוכנית מערכת פוטו וולטאית': 'ELEC',
    'אישור תאגיד המים': 'PLUM', 'מיקום ספרינקלרים בלובי': 'PLUM', 'מעבר תעלות מיזוג': 'HVAC', 'חדר מ"א בקומה 2': 'HVAC', 'חדר מז״א': 'HVAC', 'יחידת צ׳ילר': 'HVAC',
    'סקר תנועה לרחוב': 'TRAF', 'החלטת יזם על החניון': 'TRAF', 'הערות בטיחות': 'SAFE', 'נספח ניקוז': 'HYDR', 'דוח בנייה ירוקה': 'SUS', 'פתיחת קירות מסך': 'ALUM',
    'תכנית נוף לכיכר': 'LAND', 'הערות נגישות לכניסה': 'ACSS', 'פיר מעליות': 'LIFT', 'חוות דעת אקוסטית': 'ACOU', 'תשובת מכון בקרה': 'PM', 'סקר אגרונום': 'AGRO', 'הכנת מסמכי מכרז': 'TNDR'
  };
  for (const [t, c] of Object.entries(want)) assert.strictEqual(code(t), c, t);
});
test('no word, or words of two disciplines: ARCH', () => {
  for (const t of ['', 'סקיצות ללובי', 'תיאום חשמל ומיזוג', 'תשתית תקשורת', 'פיתוח שטח', 'ניקוז הגג', 'פרט אלומיניום']) assert.deepStrictEqual(R.readTitle(t), { code: 'ARCH', why: 'none' }, t);
});
test('our action first, then an architecture word, beat a discipline word', () => {
  assert.deepStrictEqual(R.readTitle('לשלוח תוכניות לחשמל'), { code: 'ARCH', why: 'action' });
  assert.strictEqual(R.readTitle('לסגור יועץ נגישות').why, 'action');
  assert.strictEqual(R.readTitle('תיאום חשמל ולשלוח').code, 'ELEC');
  assert.strictEqual(R.readTitle('פריסת תקרה עם מיזוג').why, 'arch');
});
test('a discipline written before a colon or after the last dash wins over everything', () => {
  assert.deepStrictEqual(R.readTitle('בטיחות: לשלוח גיליונות'), { code: 'SAFE', why: 'named' });
  assert.deepStrictEqual(R.readTitle('כתב כמויות - חשמל'), { code: 'ELEC', why: 'named' });
  assert.deepStrictEqual(R.readTitle('לשלוח גיליונות – HVAC'), { code: 'HVAC', why: 'named' });
  assert.strictEqual(R.readTitle('כל מה שנשאר לסגור מול היועצים: בטיחות ומיזוג').code, 'ARCH');
});
test('a word inside another, and an abbreviation, are not taken for it', () => {
  assert.strictEqual(code('ממ"מים בקומה'), 'ARCH');
  assert.strictEqual(code('ימים אחרונים'), 'ARCH');
  assert.strictEqual(code('אמא של הפרויקט'), 'ARCH');
});
test('the discipline is found in the project by its name, whatever its id', () => {
  const list = [{ id: 'ARCH', label: 'ARCH' }, { id: 'd-77', label: 'SUS' }, { id: 'ELEC', label: 'ELEC' }];
  assert.deepStrictEqual(R.disciplineFor('בידוד תרמי', list), { id: 'd-77', word: true });
  assert.deepStrictEqual(R.disciplineFor('פיר מעליות', list), { id: 'ARCH', word: false });
  assert.deepStrictEqual(R.disciplineFor('סקיצה', list), { id: 'ARCH', word: false });
  assert.deepStrictEqual(R.disciplineFor('חשמל', []), { id: '', word: false });
});

/* MIRROR of wordDiscOnNaming in project_hub_01.html (keep in sync) */
const TaskRules = R, CHOSEN_DISC = new Set();
function wordDiscOnNaming(old,t,disciplines){if(!old||(old.title||'').trim())return t;
if((old.discipline||'')!==(t.discipline||''))CHOSEN_DISC.add(t.id);
if(!(t.title||'').trim()||CHOSEN_DISC.has(t.id))return t;const d=TaskRules.disciplineFor(t.title,disciplines);return d.word?{...t,discipline:d.id}:t;}
test('a row named in a list takes the discipline of its words, never over one that was picked', () => {
  const list = [{ id: 'ARCH', label: 'ARCH' }, { id: 'ELEC', label: 'ELEC' }, { id: 'PM', label: 'PM' }];
  const row = (id, discipline = '', title = '') => ({ id, title, discipline });
  assert.strictEqual(wordDiscOnNaming(row('a'), row('a', '', 'תיאום חשמל'), list).discipline, 'ELEC');
  assert.strictEqual(wordDiscOnNaming(row('b', 'PM'), row('b', 'PM', 'תיאום חשמל'), list).discipline, 'ELEC', 'a rule filled it in, not a person');
  assert.strictEqual(wordDiscOnNaming(row('c'), row('c', '', 'סקיצה'), list).discipline, '', 'no deciding word: left as it was');
  wordDiscOnNaming(row('d'), row('d', 'PM'), list);
  assert.strictEqual(wordDiscOnNaming(row('d', 'PM'), row('d', 'PM', 'תיאום חשמל'), list).discipline, 'PM', 'picked before the name');
  assert.strictEqual(wordDiscOnNaming(row('e', 'PM', 'סקיצה'), row('e', 'PM', 'תיאום חשמל'), list).discipline, 'PM', 'renaming changes nothing');
});
