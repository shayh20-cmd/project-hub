/* The discipline (תחום) of a new task, read from the words of its title. One list for every place that
   opens a task: the new-task window and a row named in a list (project_hub_01.html), quick capture
   (capture.html) and the tasks Claude adds (tools/local-server/mcp.js).
   In order, the first that fits:
     1. a discipline written in the title: up to three words before a colon, or after the last dash
     2. our own action at the start of the title (לשלוח, למדל…): ARCH
     3. an architecture word: ARCH
     4. words of exactly one discipline: that discipline
     5. no such word, or words of two disciplines: ARCH
   A phrase counts over a word inside it: שוחת ניקוז is HYDR though ניקוז alone is PLUM.
   ־ at the end of a word means any ending. Every word also matches with up to two of ה ו ב ל כ מ ש
   before it; an abbreviation matches with or without its gershayim, as a whole word only.
   A close word counts too: another form of it (קורה for קורות, נגיש for נגישות), and when nothing else in the
   title decides, a word one typing or spelling slip away. APART holds real words that only look close. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.TaskRules = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  const OUR_ACTIONS = ['לשלוח', 'שליחת', 'להעביר', 'להטמיע', 'למדל', 'להוסיף', 'לסגור יועץ'];
  const ARCH_WORDS = ['מדרגות', 'גרמושק־', 'גיליון', 'גליון', 'גיליונות', 'גליונות', 'תקרה', 'תקרות', 'פריסות', 'פריסת', 'בינוי', 'שטחים', 'משרבייה',
    'מידול', 'פרוגרמה', 'הדמיות', 'מצגת', 'חיפוי', 'מעקה', 'אשפה', 'ריהוט', 'ריצוף', 'מסגרות', 'מעקות', 'גמר', 'גמרים', 'רשימות'];
  const WORDS = {
    STRC: ['קונסטרוקצ־', 'קונסטרוקט־', 'קונסטרוקציה', 'קונסטרוקטור', "קונס'", "קונסט'", 'שלד', 'יסודות', 'ביסוס', 'כלונס־', 'ברזל זיון', 'זיון', 'קורות', 'בטון', 'פלדה', 'לוח"ד', 'דרוכה'],
    ELEC: ['חשמל', 'חשמלאי', 'לוח חשמל', 'חברת חשמל', 'חח"י', 'מתח', 'PV', 'פוטו וולטאי', 'פוטו וולטאית', 'UPS', 'הארק־', 'בזק', 'הוט', 'יס', 'תאורה', 'תאורת', 'שקעים', 'מתג', 'גנרטור'],
    PLUM: ['אינסטלצ־', 'אינסטלציה', 'אינסטלטור', "אינסט'", 'מים', 'צנרת', 'ספרינקלר־', 'מתזים', 'ביוב', 'סניטר־', 'ניקוז', 'שוחה', 'שוחת ביוב', 'ניקוז מזגנים', 'תעלת ניקוז'],
    HVAC: ['מיזוג', 'מזגן', 'מזגן מפוצל', 'איוורור', 'אוורור', 'מז"א', 'מ"א', 'תעלת מ"א', 'תעלות מ"א', 'VRF', "צ'ילר", 'מפוח', "פקג'", 'א"צ', 'אוויר צח', 'סלוט'],
    TRAF: ['תנועה', 'תנועתי־', 'כביש־', 'חניונים', 'חניון', 'חניה', 'חניות', 'תמרון', 'תמרונים', 'רדיוס', 'סיבוב', 'רמפה לרכב', 'תמרור', 'מסעה'],
    SAFE: ['בטיחות', 'חילוץ', 'רמת סיכון', 'כיבוי', 'עמדת כיבוי', 'כבאות', 'פאנל כבאים', 'חומרים מסוכנים', 'חומ"ס'],
    HYDR: ['הידרולוג־', 'הידרולוגי', 'נספח ניקוז', 'פתרון ניקוז', 'שוחת ניקוז', 'שוחת סינון', 'בור קידוח', 'חלחול', 'חילחול', 'נגר עילי', 'מי נגר'],
    SUS: ['בנייה ירוקה', 'בניה ירוקה', 'תרמי', 'טרמי', 'מעבדה ירוקה', 'התעדה', 'מיקרו אקלים'],
    LAND: ['נוף', 'גינון', 'השקיה', 'עץ', 'עצים', 'צמח', 'צמחי־', 'ערוגה', 'ספסל'],
    ACSS: ['נגישות'],
    LIFT: ['מעליות', 'מעלית', 'לוח פיקוד'],
    ACOU: ['אקוסטי־', 'אקוסטיקה'],
    ENVI: ['איכות הסביבה'],
    COM: ['טלפון'],
    PM: ['מכון בקרה', 'מפת מדידה', 'מדידה חדשה'],
    GR: ['יועץ קרקע', 'דוח קרקע'],
    AGRO: ['אגרונום', 'סקר עצים'],
    TNDR: ['מסמכי מכרז', 'מכרז קבלנים'],
    ALUM: [] // aluminium is often our own work: ARCH, unless the title names ALUM
  };
  /* words that are only themselves: no prefix comes off them and they are never close to another */
  const APART = [
    'לגמרי', 'גמרנו', 'גרמים', 'מתחת', 'מתחתיו', 'מתחתיה', 'יסודי', 'יסודית', 'יסודיים', 'כיס', 'קור', 'קורי', 'מקור', 'מקורי', 'מקורית', 'מקורה',
    'מקורים', 'מקורות', 'מיס', 'להוט', 'שטח', 'ביוני', 'בטיח', 'מעל', 'מעלה', 'מעלות', 'מעלים', 'חנות', 'חנויות', 'הנחיה', 'הנחיות', 'הנחיית',
    'טרם', 'תרם', 'תרמה', 'הדרכה', 'הדרכת', 'דרכה', 'קרות', 'רצוף', 'שליח', 'שליחים', 'שליחות', 'שטיח', 'שטיחים', 'שטוח', 'שטוחים', 'רשים',
    'מרשים', 'מרשימה', 'מורשה', 'מורשים', 'מורשי', 'בנוי', 'ביני', 'גמורים', 'מוצגת', 'פרסית', 'תקרית', 'תקריות', 'תקורה', 'תקורות', 'מדורגות', 'שורשים',
    'ייסוד', 'מיסוד', 'יסודיות', 'מייסדות', 'בכורות', 'השקעה', 'השקעות', 'השקעת', 'משקיע', 'משקיעים', 'מושקע', 'משקע', 'משקעים', 'שקוע', 'שקועים', 'מבזק',
    'הבזק', 'תיאורה', 'תוארה', 'תאוריה', 'מתארת', 'שמים', 'שמיים', 'שומים', 'משוחה', 'מימי', 'שמא', 'מואץ', 'האץ', 'מזוג', 'מסע', 'מסעות',
    'מסעי', 'חני', 'בחינות', 'חיוני', 'חיוניים', 'מכניות', 'מסיעה', 'שלחני', 'הבטחות', 'הבטחה', 'מבטיח', 'מבטיחים', 'חלוץ', 'כבא', 'תורמי', 'תרומי',
    'טרומי', 'טרומיים', 'השקה', 'השיקה', 'מנוף', 'מנופים', 'מנופי', 'עצימה', 'עצימות', 'מעצימים', 'כנופיה', 'ניגשות', 'מעלי', 'מעלת', 'מעילות', 'מעגליות',
    'שמאלית', 'שמאליות'];
  const PREFIX = 'הובלכמש';
  const bare = w => w.replace(/["']/g, '').toLowerCase();
  const ENDS = { 'ך': 'כ', 'ם': 'מ', 'ן': 'נ', 'ף': 'פ', 'ץ': 'צ' };
  /* one spelling for a word that has two: final letters, a doubled יי or וו */
  const plain = w => w.replace(/[ךםןףץ]/g, c => ENDS[c]).replace(/יי+/g, 'י').replace(/וו+/g, 'ו');
  /* a word without its ending (plural, construct, feminine), three letters at least */
  const stem = w => { const m = /^(.{3,}?)(יות|ים|ימ|ות|ית|יי|ה|ת|י)$/.exec(w); return m ? m[1] : w; };
  const SOUNDS = ['טת', 'כק', 'חכ', 'אע']; // letters that get typed for one another
  /* one slip between two words of five letters up: letters that sound alike, two swapped, a missing or extra
     one, or in a long word any one letter. The first letter stays. */
  function slip(a, b) {
    if (a.length > b.length) [a, b] = [b, a];
    if (b.length < 5 || a.length < 4 || b.length - a.length > 1 || !/^[א-ת]+$/.test(a + b)) return false;
    let i = 0;
    while (i < a.length && a[i] === b[i]) i++;
    if (a.length < b.length) return i > 0 && a.slice(i) === b.slice(i + 1) && (a.length >= 6 || b[i] === b[i - 1] || 'יו'.includes(b[i]));
    if (a.slice(i + 1) === b.slice(i + 1)) return i > 0 && a.length >= 7 || SOUNDS.some(p => p.includes(a[i]) && p.includes(b[i]));
    return i > 0 && a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2);
  }
  const clean = s => String(s || '').replace(/[\u0591-\u05BD\u05BF-\u05C7]/g, '').replace(/[״”“„]|''/g, '"').replace(/[׳’‘`]/g, "'");
  /* the words of a text; for each, the forms it may be read as (itself, and with one or two prefix letters off) */
  function tokens(text) {
    return (clean(text).match(/[א-תa-z0-9"']+/gi) || []).map(raw => {
      const w = bare(raw), forms = w ? [w] : [];
      const inside = /[א-תa-z0-9]["'][א-תa-z0-9]/i.test(raw); // an abbreviation: ממ"מים isn't מ + מ + מים
      for (let i = 1; i <= (inside ? 1 : 2) && w.length - i >= 2 && PREFIX.includes(w[i - 1]) && !apart.has(forms[i - 1]); i++) forms.push(w.slice(i));
      forms.plain = forms.map(plain);
      forms.stem = forms.plain.map((f, i) => apart.has(forms[i]) ? '' : stem(f));
      return forms;
    }).filter(f => f.length);
  }
  const entry = e => clean(e).split(' ').map(p => {
    const open = p.endsWith('־'), w = bare(open ? p.slice(0, -1) : p), abbr = /["']/.test(p) || !/^[א-ת]+$/.test(w);
    return { w, open, plain: plain(w), stem: abbr || open ? '' : stem(plain(w)) };
  });
  const apart = new Set(APART);
  /* `whole`: the word as written only, no prefix letters off */
  function fits(forms, p, loose, whole) {
    const some = (test, most) => forms.some((f, i) => i < (whole ? 1 : most) && test(forms.plain[i], forms.stem[i], f));
    if (some(f => p.open ? f.startsWith(p.plain) : f === p.plain, 9)) return true;
    if (p.stem.length >= 3 && some((f, st) => st === p.stem, 9)) return true;
    return !!loose && !p.open && !!p.stem && some((f, st, raw) => !apart.has(raw) && slip(f, p.plain), 2);
  }
  /* where a list's words stand in the title: [from, to] pairs */
  function spots(toks, parts, atStart, loose) {
    const out = [];
    for (let i = 0; i + parts.length <= toks.length && !(atStart && i); i++) {
      if (parts.every((p, k) => fits(toks[i + k], p, loose, atStart && !k))) out.push([i, i + parts.length]);
    }
    return out;
  }
  const has = (toks, parts, atStart, loose) => spots(toks, parts, atStart, loose).length > 0;
  const ACTIONS = OUR_ACTIONS.map(entry), ARCH = ARCH_WORDS.map(entry);
  const DISC = Object.keys(WORDS).map(code => [code, WORDS[code].map(entry)]);
  function codesIn(toks, loose) {
    const found = DISC.flatMap(([code, list]) => list.flatMap(p => spots(toks, p, false, loose).map(([a, b]) => ({ code, a, b }))));
    const inside = (x, y) => y.a <= x.a && y.b >= x.b && y.b - y.a > x.b - x.a;
    return [...new Set(found.filter(x => !found.some(y => inside(x, y))).map(x => x.code))];
  }

  /* the discipline a title names: { code, why }. why: 'named' | 'action' | 'arch' | 'word' | 'none' (nothing
     in the title decides, so ARCH) */
  function readTitle(title, extraCodes) {
    const text = clean(title);
    const known = new Set([...Object.keys(WORDS), 'ARCH', ...(extraCodes || []).map(c => String(c).toUpperCase())]);
    const colon = text.indexOf(':');
    const dash = Math.max(...['-', '–', '—'].map(d => text.lastIndexOf(' ' + d + ' ')));
    const parts = [];
    if (colon > 0) parts.push(text.slice(0, colon));
    if (dash > 0) parts.push(text.slice(dash + 3));
    for (const part of parts) {
      const toks = tokens(part);
      if (!toks.length || toks.length > 3) continue;
      const byCode = toks.map(f => f[0].toUpperCase()).filter(w => known.has(w));
      if (byCode.length === 1) return { code: byCode[0], why: 'named' };
      if (toks.some(f => f.includes('אדריכלות'))) return { code: 'ARCH', why: 'named' };
      const codes = codesIn(toks);
      if (codes.length === 1) return { code: codes[0], why: 'named' };
    }
    const toks = tokens(text);
    if (ACTIONS.some(p => has(toks, p, true))) return { code: 'ARCH', why: 'action' };
    if (ARCH.some(p => has(toks, p))) return { code: 'ARCH', why: 'arch' };
    let codes = codesIn(toks);
    if (!codes.length) {
      if (ARCH.some(p => has(toks, p, false, true))) return { code: 'ARCH', why: 'arch' };
      codes = codesIn(toks, true);
    }
    return codes.length === 1 ? { code: codes[0], why: 'word' } : { code: 'ARCH', why: 'none' };
  }
  /* a project's own discipline by its short name: some ids (SUS, ACOU, ALUM, COM) differ from it */
  function inList(code, disciplines) {
    const is = v => String(v || '').trim().toUpperCase() === code;
    const list = disciplines || [];
    return (list.find(d => is(d.label)) || list.find(d => is(d.id)) || {}).id || '';
  }
  /* { id, word }: the discipline to give a new task, and whether the title itself decided it.
     A project without that discipline gets ARCH, and without ARCH none. */
  function disciplineFor(title, disciplines) {
    const r = readTitle(title, (disciplines || []).map(d => d.label || d.id));
    const id = inList(r.code, disciplines);
    if (id) return { id, word: r.why !== 'none' };
    return { id: inList('ARCH', disciplines), word: false };
  }
  return { readTitle, disciplineFor, WORDS, ARCH_WORDS, OUR_ACTIONS };
});
