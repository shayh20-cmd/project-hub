/* The discipline (תחום) of a new task, read from the words of its title. One list for every place that
   opens a task: the new-task window and the list's one-line row (project_hub_01.html), quick capture
   (capture.html) and the tasks Claude adds (tools/local-server/mcp.js).
   In order, the first that fits:
     1. a discipline written in the title: up to three words before a colon, or after the last dash
     2. our own action at the start of the title (לשלוח, למדל…): ARCH
     3. an architecture word: ARCH
     4. words of exactly one discipline: that discipline
     5. no such word, or words of two disciplines: ARCH
   ־ at the end of a word means any ending. Every word also matches with up to two of ה ו ב ל כ מ ש
   before it; an abbreviation matches with or without its gershayim, as a whole word only. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.TaskRules = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  const OUR_ACTIONS = ['לשלוח', 'שליחת', 'להעביר', 'להטמיע', 'למדל', 'להוסיף', 'לסגור יועץ'];
  const ARCH_WORDS = ['מדרגות', 'גרמושק־', 'גיליון', 'גליון', 'גיליונות', 'גליונות', 'תקרה', 'תקרות', 'פריסות', 'פריסת', 'בינוי', 'שטחים', 'משרבייה',
    'מידול', 'פרוגרמה', 'הדמיות', 'מצגת', 'חיפוי', 'מעקה', 'אשפה', 'ריהוט', 'ריצוף', 'מסגרות', 'מעקות'];
  const WORDS = {
    STRC: ['קונסטרוקצ־', 'קונסטרוקט־', "קונס'", "קונסט'", 'שלד', 'יסודות', 'ביסוס', 'כלונס־', 'ברזל זיון'],
    ELEC: ['חשמל', 'חח"י', 'PV', 'פוטו וולטאי', 'UPS', 'הארק־', 'בזק', 'חשמלאי', 'מתח', 'פוטו וולטאית', 'לוח חשמל'],
    PLUM: ['אינסטלצ־', 'מים', 'צנרת', 'ספרינקלר־', 'ביוב', 'סניטר־', 'חילחול', 'חלחול', "אינסט'", 'מתזים'],
    HVAC: ['מיזוג', 'איוורור', 'מז"א', 'מ"א', 'אוורור', 'VRF', "צ'ילר", 'מפוח'],
    TRAF: ['תנועה', 'תנועתי־', 'כביש־', 'חניונים', 'חניון'],
    SAFE: ['בטיחות', 'חילוץ', 'רמת סיכון', 'כיבוי', 'כבאות'],
    HYDR: ['הידרולוג־', 'נספח ניקוז', 'פתרון ניקוז', 'נגר עילי', 'מי נגר'],
    SUS: ['בנייה ירוקה', 'בניה ירוקה', 'תרמי', 'מעבדה ירוקה'],
    ALUM: ['יועץ אלומיניום', 'תריס־', 'קיר מסך', 'קירות מסך'],
    LAND: ['נוף', 'גינון', 'השקיה'],
    ACSS: ['נגישות'],
    LIFT: ['מעליות'],
    ACOU: ['אקוסטי־'],
    ENVI: ['איכות הסביבה'],
    COM: ['טלפון'],
    PM: ['מכון בקרה', 'מפת מדידה', 'מדידה חדשה'],
    GR: ['יועץ קרקע', 'דוח קרקע'],
    AGRO: ['אגרונום'],
    TNDR: ['מסמכי מכרז', 'מכרז קבלנים']
  };
  const PREFIX = 'הובלכמש';
  const bare = w => w.replace(/["']/g, '').toLowerCase();
  const clean = s => String(s || '').replace(/[\u0591-\u05BD\u05BF-\u05C7]/g, '').replace(/[״”“„]|''/g, '"').replace(/[׳’‘`]/g, "'");
  /* the words of a text; for each, the forms it may be read as (itself, and with one or two prefix letters off) */
  function tokens(text) {
    return (clean(text).match(/[א-תa-z0-9"']+/gi) || []).map(raw => {
      const w = bare(raw), forms = w ? [w] : [];
      const inside = /[א-תa-z0-9]["'][א-תa-z0-9]/i.test(raw); // an abbreviation: ממ"מים isn't מ + מ + מים
      for (let i = 1; i <= (inside ? 1 : 2) && w.length - i >= 2 && PREFIX.includes(w[i - 1]); i++) forms.push(w.slice(i));
      return forms;
    }).filter(f => f.length);
  }
  const entry = e => clean(e).split(' ').map(p => { const open = p.endsWith('־'); return { w: bare(open ? p.slice(0, -1) : p), open }; });
  const fits = (forms, p) => forms.some(f => p.open ? f.startsWith(p.w) : f === p.w);
  function has(toks, parts, atStart) {
    for (let i = 0; i + parts.length <= toks.length && !(atStart && i); i++) {
      if (parts.every((p, k) => fits(atStart && !k ? toks[i + k].slice(0, 1) : toks[i + k], p))) return true;
    }
    return false;
  }
  const ACTIONS = OUR_ACTIONS.map(entry), ARCH = ARCH_WORDS.map(entry);
  const DISC = Object.keys(WORDS).map(code => [code, WORDS[code].map(entry)]);
  const codesIn = toks => DISC.filter(([, list]) => list.some(p => has(toks, p))).map(([code]) => code);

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
    const codes = codesIn(toks);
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
