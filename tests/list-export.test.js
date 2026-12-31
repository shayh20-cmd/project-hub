'use strict';
// Run: node --test tests/list-export.test.js — tests the real list-export.js, no mirror.
const test = require('node:test');
const assert = require('node:assert');
const zlib = require('node:zlib');
const LX = require('../list-export.js');

/* the zip is stored (no compression), so its local entries read straight off */
function unzip(bytes) {
  const buf = Buffer.from(bytes);
  const out = {};
  let at = 0;
  while (buf.readUInt32LE(at) === 0x04034b50) {
    const crc = buf.readUInt32LE(at + 14), size = buf.readUInt32LE(at + 18);
    const nameLen = buf.readUInt16LE(at + 26), extra = buf.readUInt16LE(at + 28);
    const name = buf.toString('utf8', at + 30, at + 30 + nameLen);
    const data = buf.subarray(at + 30 + nameLen + extra, at + 30 + nameLen + extra + size);
    out[name] = { text: data.toString('utf8'), crc, data };
    at += 30 + nameLen + extra + size;
  }
  assert.strictEqual(buf.readUInt32LE(buf.length - 22), 0x06054b50, 'ends with the central directory record');
  return out;
}

const model = (over = {}) => ({
  title: 'אולם ספורט לוד', date: '27.10.2026', subtitle: 'רשימת משימות · 3 משימות', sheetName: 'משימות', rtl: true,
  fileName: 'x', pageLabel: 'עמוד {p} מתוך {n}',
  columns: [{ label: 'שם המשימה', kind: 'name' }, { label: 'סטטוס', kind: 'status' }, { label: 'הערות', kind: 'comment' }],
  rows: [
    { type: 'section', label: 'גבוהה', depth: 0, count: 2 },
    { type: 'task', cells: ['תיאום <חשמל> & "מים"', 'בעבודה', 'שורה\u0007 עם תו בקרה'] },
    { type: 'task', sub: true, cells: ['תת־משימה', 'בוצע', ''] },
  ],
  ...over,
});

test('crc32 matches zlib', () => {
  const b = Buffer.from('Project Hub — ייצוא');
  assert.strictEqual(LX.crc32(b), zlib.crc32(b));
});

test('colName counts like Excel', () => {
  assert.deepStrictEqual([0, 25, 26, 27, 51, 52, 701, 702].map(LX.colName), ['A', 'Z', 'AA', 'AB', 'AZ', 'BA', 'ZZ', 'AAA']);
});

test('the workbook holds the five parts, each with a correct checksum', () => {
  const parts = unzip(LX.buildXlsx(model(), 'portrait'));
  assert.deepStrictEqual(Object.keys(parts).sort(), ['[Content_Types].xml', '_rels/.rels', 'xl/_rels/workbook.xml.rels', 'xl/styles.xml', 'xl/workbook.xml', 'xl/worksheets/sheet1.xml']);
  for (const [name, p] of Object.entries(parts)) assert.strictEqual(LX.crc32(p.data), p.crc, name);
});

test('a Hebrew sheet: right to left, A4, header row repeating, frozen under the header', () => {
  const parts = unzip(LX.buildXlsx(model(), 'portrait'));
  const sheet = parts['xl/worksheets/sheet1.xml'].text;
  assert.match(sheet, /<sheetView rightToLeft="1"/);
  assert.match(sheet, /<pageSetup paperSize="9" orientation="portrait" fitToWidth="1" fitToHeight="0"\/>/);
  assert.match(sheet, /<pane ySplit="4" topLeftCell="A5"/);
  assert.match(parts['xl/workbook.xml'].text, /<definedName name="_xlnm.Print_Titles" localSheetId="0">'משימות'!\$4:\$4<\/definedName>/);
  assert.match(parts['xl/styles.xml'].text, /readingOrder="2"/);
});

test('cell text is escaped, control characters dropped; the section row spans the table', () => {
  const sheet = unzip(LX.buildXlsx(model(), 'landscape'))['xl/worksheets/sheet1.xml'].text;
  assert.match(sheet, /orientation="landscape"/);
  assert.ok(sheet.includes('תיאום &lt;חשמל&gt; &amp; &quot;מים&quot;'));
  assert.ok(sheet.includes('שורה עם תו בקרה'));
  assert.ok(sheet.includes('גבוהה (2)'));
  assert.match(sheet, /<mergeCell ref="A5:C5"\/>/);
  assert.match(sheet, /<c r="A7" s="8"/, 'a subtask name is indented');
  assert.match(sheet, /<c r="B6" s="5"/, 'the status is centred');
});

test('an English sheet is left to right with an explicit reading order', () => {
  const parts = unzip(LX.buildXlsx(model({ rtl: false, sheetName: 'Tasks' }), 'portrait'));
  assert.doesNotMatch(parts['xl/worksheets/sheet1.xml'].text, /rightToLeft/);
  assert.match(parts['xl/styles.xml'].text, /readingOrder="1"/);
  assert.doesNotMatch(parts['xl/styles.xml'].text, /readingOrder="2"/);
});

test('a sheet name loses the characters Excel refuses and stays within 31', () => {
  const wb = unzip(LX.buildXlsx(model({ sheetName: 'a/b:c*d?[e]' + 'x'.repeat(40) }), 'portrait'))['xl/workbook.xml'].text;
  const name = wb.match(/<sheet name="([^"]*)"/)[1];
  assert.ok(!/[\[\]:*?\/\\]/.test(name));
  assert.ok(name.length <= 31);
});

test('the print page: A4 in the chosen orientation, header repeating, page count in the language', () => {
  const html = LX.buildPrintHtml(model(), 'landscape');
  assert.match(html, /<html lang="he" dir="rtl">/);
  assert.match(html, /@page\{size:A4 landscape/);
  assert.match(html, /thead\{display:table-header-group\}/);
  assert.match(html, /content:"עמוד " counter\(page\) " מתוך " counter\(pages\)/);
  assert.ok(html.includes('<td colspan="3">גבוהה <span class="n">(2)</span></td>'));
  assert.ok(html.includes('תיאום &lt;חשמל&gt; &amp; &quot;מים&quot;'));
  assert.match(LX.buildPrintHtml(model({ rtl: false }), 'portrait'), /<html lang="en" dir="ltr">[\s\S]*size:A4 portrait/);
});

test('safeFileName keeps Hebrew and drops what Windows refuses', () => {
  assert.strictEqual(LX.safeFileName('אולם: ספורט/לוד - רשימת משימות - 27.10.2026'), 'אולם ספורט לוד - רשימת משימות - 27.10.2026');
  assert.strictEqual(LX.safeFileName(''), 'export');
});

test('coloured cells: Excel gets a fill and font per colour pair, the print page a pill; empty and bad colours stay plain', () => {
  const m = model();
  m.rows[1].fills = [null, { bg: '#ef4444', fg: '#FFFFFF' }, { bg: 'red', fg: '#000000' }];
  m.rows[2].fills = [{ bg: '#DBEAFE', fg: '#1E40AF' }, { bg: '#EF4444', fg: '#FFFFFF' }, { bg: '#EF4444', fg: '#FFFFFF' }];
  const parts = unzip(LX.buildXlsx(m, 'portrait'));
  const styles = parts['xl/styles.xml'].text, sheet = parts['xl/worksheets/sheet1.xml'].text;
  assert.match(styles, /<cellXfs count="11">/, 'two colour pairs on centred and indented bases');
  assert.ok(styles.includes('<fgColor rgb="FFEF4444"/>'));
  assert.ok(styles.includes('<color rgb="FF1E40AF"/>'));
  assert.match(sheet, /<c r="B6" s="9"/);
  assert.match(sheet, /<c r="B7" s="9"/, 'the same pair reuses its style');
  assert.match(sheet, /<c r="C6" s="4"/, 'a colour that is not hex is left out');
  assert.match(sheet, /<c r="A7" s="10"/, 'a coloured subtask name keeps its indent');
  assert.match(sheet, /<c r="C7" s="4"/, 'an empty cell is not filled');
  const html = LX.buildPrintHtml(m, 'portrait');
  assert.ok(html.includes('<span class="pl" style="background:#EF4444;color:#FFFFFF">בעבודה</span>'));
  assert.ok(!html.includes('background:#red'));
});

/* ── meeting minutes ── */
const meeting = (over = {}) => ({
  rtl: true, sheetName: 'סיכום ישיבה', title: 'אולם ספורט לוד', subject: 'ישיבת תיאום 4', date: '14/12/2026',
  pageLabel: 'עמוד {p} מתוך {n}',
  labels: { number: '#', topic: 'נושא', description: 'תיאור', responsible: 'אחראי', due: 'לטיפול', participants: 'משתתפים:', date: 'תאריך:' },
  participants: 'דנה (קונסטרוקטור), יוסי (חשמל)',
  sections: [
    { number: '1', title: 'כללי', items: [
      { number: '1.1', text: 'להעביר את חדר החשמל <למרתף>', responsible: 'חשמל', due: '21/12/2026' },
      { number: '1.1.1', text: 'תכנית מעודכנת', sub: true, responsible: 'אדריכל', due: '' }] },
    { number: '2', title: 'לוח זמנים', items: [] },
  ],
  footer: [{ label: 'רשם:', value: 'שי' }, { label: 'תפוצה:', value: '' }],
  ...over,
});

test('meeting minutes: A4 portrait, right to left, the table header repeats on every page', () => {
  const parts = unzip(LX.buildMeetingXlsx(meeting()));
  const sheet = parts['xl/worksheets/sheet1.xml'].text;
  assert.match(sheet, /<pageSetup paperSize="9" orientation="portrait" fitToWidth="1" fitToHeight="0"\/>/);
  assert.match(sheet, /rightToLeft="1"/);
  assert.match(sheet, /&amp;P מתוך &amp;N/);
  /* title, subject, spacer, participants, spacer → header on row 6 */
  assert.match(parts['xl/workbook.xml'].text, /'סיכום ישיבה'!\$6:\$6/);
  assert.match(sheet, /<row r="6"[^>]*><c r="A6" s="6" t="inlineStr"><is><t xml:space="preserve">#<\/t>/);
});

test('meeting minutes: a topic is merged down its items, every row has a height, text is escaped', () => {
  const sheet = unzip(LX.buildMeetingXlsx(meeting()))['xl/worksheets/sheet1.xml'].text;
  assert.match(sheet, /<mergeCell ref="A7:A8"\/><mergeCell ref="B7:B8"\/>/);
  assert.match(sheet, /1\.1  להעביר את חדר החשמל &lt;למרתף&gt;/);
  assert.match(sheet, /<c r="C8" s="11"/, 'a sub-item takes the indented style');
  assert.match(sheet, /<c r="B9" s="10" t="inlineStr"><is><t xml:space="preserve">לוח זמנים/, 'a topic without items still gets its row');
  for (const m of sheet.matchAll(/<row r="(\d+)"([^>]*)>/g)) assert.match(m[2], /ht="[\d.]+" customHeight="1"/, 'row ' + m[1]);
  assert.match(sheet, /רשם:/);
  assert.doesNotMatch(sheet, /תפוצה:/, 'an empty footer line is left out');
});

test('meeting minutes: English is left to right and the merged topic title fits its rows', () => {
  const long = 'A very long topic title that wraps over several lines in the narrow topic column';
  const sheet = unzip(LX.buildMeetingXlsx(meeting({ rtl: false, sections: [{ number: '1', title: long, items: [{ number: '1.1', text: 'x', responsible: '', due: '' }] }] })))['xl/worksheets/sheet1.xml'].text;
  assert.doesNotMatch(sheet, /rightToLeft/);
  const ht = Number(/<row r="7" ht="([\d.]+)"/.exec(sheet)[1]);
  assert.ok(ht >= 4 * 12.75, 'row 7 is tall enough for the wrapped title: ' + ht);
});

/* ── pictures in the minutes ── */
const pic = (over = {}) => ({ data: new Uint8Array([0xFF, 0xD8, 0xFF, 0xD9]), w: 800, h: 400, pct: null, ...over });

test('meeting minutes: a picture takes a row under its item, no wider than the column', () => {
  const m = meeting(); m.sections[0].items[0].pics = [pic(), pic({ pct: 50 })];
  const parts = unzip(LX.buildMeetingXlsx(m));
  const sheet = parts['xl/worksheets/sheet1.xml'].text, dr = parts['xl/drawings/drawing1.xml'].text;
  assert.match(sheet, /<drawing r:id="rId1"\/><\/worksheet>$/);
  assert.match(sheet, /<mergeCell ref="A7:A10"\/>/, 'the topic is merged over the picture rows too');
  assert.match(sheet, /<c r="C10" s="11"/, 'the sub-item follows the pictures');
  assert.deepStrictEqual([...dr.matchAll(/<xdr:row>(\d+)<\/xdr:row>/g)].map(x => x[1]), ['7', '8']);
  assert.deepStrictEqual([...dr.matchAll(/<xdr:ext cx="(\d+)"/g)].map(x => x[1] / 9525), [343, 172]);
  assert.ok(parts['xl/media/image2.jpeg']);
  assert.match(parts['[Content_Types].xml'].text, /Extension="jpeg"/);
});

test('meeting minutes: the appendix starts on a new page, each picture under its item\'s heading', () => {
  const parts = unzip(LX.buildMeetingXlsx(meeting({ appendix: { title: 'נספח תמונות', pics: [pic({ caption: "נספח א' · סעיף 1.1 — חדר החשמל", h: 4000 })] } })));
  const sheet = parts['xl/worksheets/sheet1.xml'].text;
  assert.match(sheet, /<rowBreaks count="1" manualBreakCount="1"><brk id="\d+"/);
  assert.ok(sheet.indexOf('נספח תמונות') < sheet.indexOf('סעיף 1.1 — חדר החשמל'));
  for (const x of sheet.matchAll(/ ht="([\d.]+)"/g)) assert.ok(Number(x[1]) <= 409, 'a row Excel accepts: ' + x[1]);
});

test('meeting minutes without pictures: no drawing in the file', () => {
  const parts = unzip(LX.buildMeetingXlsx(meeting({ appendix: { title: 'x', pics: [] } })));
  assert.ok(!parts['xl/drawings/drawing1.xml'] && !/<drawing|<rowBreaks/.test(parts['xl/worksheets/sheet1.xml'].text));
});

test('a picture added to the minutes goes through the size limit before it is uploaded', () => {
  const page = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'project_hub_01.html'), 'utf8');
  assert.match(page, /const MTG_PHOTO_PX=1600,MTG_PHOTO_BYTES=400\*1024;/);
  assert.match(page, /const light=await mtgPhotoLight\(f\);const url=await uploadAttachment\(light,light\.name\)/);
});
