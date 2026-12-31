/* Project Hub — the task list's ייצוא (export) dialog and its two outputs (2026-10-27).
   The list on screen, as filtered, sorted and grouped there, goes out as an Excel workbook or
   as an A4 page the browser prints to PDF. Both are built here from one model the page hands
   over, already in the output language (ListView's exportModel in project_hub_01.html):

     { title, date, subtitle, sheetName, rtl,
       columns: [{ label, kind }],            kind sets the width: name, comment, updates, ...
       rows: [{ type: 'section', label, depth } | { type: 'task', cells: [text], sub, fills: [{ bg, fg } | null] }] }
     fills is optional: the cell's colours as '#RRGGBB', as on screen.

   The .xlsx is written by hand (a stored zip of a few XML parts) so it carries what the
   community builds of the usual libraries leave out: bold header, wrapped text, section
   fills, a right-to-left sheet, A4 page setup and a header row that repeats on every page.
   Loaded after React; the page reaches it as window.ListExport. Node's tests require it. */
(function () {
  'use strict';

  /* ── widths: Excel characters per column kind; the PDF uses them as proportions ── */
  const WIDTH = {
    name: 46, comment: 34, updates: 24, dates: 21, assignee: 20, status: 12, priority: 11,
    discipline: 11, text: 24, date: 12, number: 10, select: 16, people: 20, progress: 9,
    timeline: 21,
  };
  const CENTER = new Set(['status', 'priority', 'discipline', 'date', 'number', 'progress']);
  const widthOf = c => WIDTH[c.kind] || 18;

  /* ── zip (stored, no compression) ── */
  const CRC = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c >>> 0;
    }
    return t;
  })();
  const crc32 = bytes => {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < bytes.length; i++) c = CRC[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  };
  function zip(files) {
    const enc = new TextEncoder();
    const parts = [], central = [];
    let offset = 0;
    const d = new Date();
    const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
    const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
    for (const f of files) {
      const name = enc.encode(f.name);
      const data = typeof f.data === 'string' ? enc.encode(f.data) : f.data;
      const crc = crc32(data);
      const loc = new DataView(new ArrayBuffer(30));
      loc.setUint32(0, 0x04034b50, true); loc.setUint16(4, 20, true); loc.setUint16(6, 0x0800, true);
      loc.setUint16(8, 0, true); loc.setUint16(10, time, true); loc.setUint16(12, date, true);
      loc.setUint32(14, crc, true); loc.setUint32(18, data.length, true); loc.setUint32(22, data.length, true);
      loc.setUint16(26, name.length, true); loc.setUint16(28, 0, true);
      parts.push(new Uint8Array(loc.buffer), name, data);
      const cen = new DataView(new ArrayBuffer(46));
      cen.setUint32(0, 0x02014b50, true); cen.setUint16(4, 20, true); cen.setUint16(6, 20, true);
      cen.setUint16(8, 0x0800, true); cen.setUint16(10, 0, true); cen.setUint16(12, time, true);
      cen.setUint16(14, date, true); cen.setUint32(16, crc, true); cen.setUint32(20, data.length, true);
      cen.setUint32(24, data.length, true); cen.setUint16(28, name.length, true);
      cen.setUint32(42, offset, true);
      central.push(new Uint8Array(cen.buffer), name);
      offset += 30 + name.length + data.length;
    }
    const cdSize = central.reduce((s, p) => s + p.length, 0);
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true);
    end.setUint16(10, files.length, true); end.setUint32(12, cdSize, true); end.setUint32(16, offset, true);
    const all = [...parts, ...central, new Uint8Array(end.buffer)];
    const out = new Uint8Array(all.reduce((s, p) => s + p.length, 0));
    let at = 0;
    for (const p of all) { out.set(p, at); at += p.length; }
    return out;
  }

  /* ── xlsx ── */
  const xmlEsc = s => String(s == null ? '' : s)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const colName = i => { let s = ''; i++; while (i > 0) { const m = (i - 1) % 26; s = String.fromCharCode(65 + m) + s; i = Math.floor((i - 1) / 26); } return s; };
  /* { bg, fg } as 'RRGGBB' each, or null when either isn't a plain hex colour */
  const hexPair = f => {
    const hx = v => { const m = /^#?([0-9a-f]{6})$/i.exec(String(v || '').trim()); return m ? m[1].toUpperCase() : null; };
    const bg = f && hx(f.bg), fg = f && hx(f.fg);
    return bg && fg ? { bg, fg } : null;
  };
  const sheetNameOf = s => (String(s || 'Sheet').replace(/[\[\]:*?\/\\']/g, ' ').trim() || 'Sheet').slice(0, 31);

  /* cellXfs: 0 plain · 1 title · 2 subtitle · 3 header · 4 body · 5 body centred ·
     6 section · 7 inner section · 8 subtask name. Text keeps to the reading side even when
     a cell holds only Latin letters, which Excel would otherwise push to the other side. */
  /* a coloured cell is one of the body styles (4, 5, 8) with its own fill and font colour; extras lists them from index 9 */
  function stylesXml(rtl, extras = []) {
    /* an explicit reading order: left on 'context', Excel mirrors the alignment of a cell that starts in the other script */
    const ro = rtl ? ' readingOrder="2"' : ' readingOrder="1"';
    const side = rtl ? 'right' : 'left';
    const font = (sz, extra = '') => `<font>${extra}<sz val="${sz}"/><name val="Arial"/><family val="2"/></font>`;
    return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
      + `<fonts count="${6 + extras.length}">` + font(10) + font(16, '<b/>') + font(10, '<color rgb="FF5B616D"/>') + font(10, '<b/>')
      + font(11, '<b/>') + font(10, '<color rgb="FF3F4651"/>') + extras.map(x => font(10, `<color rgb="FF${x.fg}"/>`)).join('') + '</fonts>'
      + `<fills count="${5 + extras.length}">` + '<fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>'
      + '<fill><patternFill patternType="solid"><fgColor rgb="FFE7ECF3"/><bgColor indexed="64"/></patternFill></fill>'
      + '<fill><patternFill patternType="solid"><fgColor rgb="FFD9E4F2"/><bgColor indexed="64"/></patternFill></fill>'
      + '<fill><patternFill patternType="solid"><fgColor rgb="FFF0F3F8"/><bgColor indexed="64"/></patternFill></fill>'
      + extras.map(x => `<fill><patternFill patternType="solid"><fgColor rgb="FF${x.bg}"/><bgColor indexed="64"/></patternFill></fill>`).join('') + '</fills>'
      + '<borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border>'
      + '<border>' + ['left', 'right', 'top', 'bottom'].map(s => `<${s} style="thin"><color rgb="FFC5CDD8"/></${s}>`).join('') + '<diagonal/></border></borders>'
      + '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
      + `<cellXfs count="${9 + extras.length}">`
      + '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'
      + `<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1"><alignment vertical="center"${ro}/></xf>`
      + `<xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1"><alignment vertical="center"${ro}/></xf>`
      + `<xf numFmtId="0" fontId="3" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="${side}" vertical="center" wrapText="1"${ro}/></xf>`
      + `<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment horizontal="${side}" vertical="top" wrapText="1"${ro}/></xf>`
      + `<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="top" wrapText="1"${ro}/></xf>`
      + `<xf numFmtId="0" fontId="4" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="center"${ro}/></xf>`
      + `<xf numFmtId="0" fontId="3" fillId="4" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="${side}" vertical="center" indent="1"${ro}/></xf>`
      + `<xf numFmtId="0" fontId="5" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="${side}" vertical="top" wrapText="1" indent="2"${ro}/></xf>`
      + extras.map((x, k) => `<xf numFmtId="0" fontId="${6 + k}" fillId="${5 + k}" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="${x.base === 5 ? 'center' : side}" vertical="top" wrapText="1"${x.base === 8 ? ' indent="2"' : ''}${ro}/></xf>`).join('')
      + '</cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>'
      + '</styleSheet>';
  }

  function sheetXml(model, orientation, extras = []) {
    const cols = model.columns;
    const last = colName(Math.max(0, cols.length - 1));
    const HEAD = 4;
    const rows = [], merges = [];
    const cell = (r, c, v, s) => `<c r="${colName(c)}${r}" s="${s}" t="inlineStr"><is><t xml:space="preserve">${xmlEsc(v)}</t></is></c>`;
    rows.push(`<row r="1" ht="26" customHeight="1">${cell(1, 0, model.title + (model.date ? '  ·  ' + model.date : ''), 1)}</row>`);
    merges.push(`A1:${last}1`);
    if (model.subtitle) { rows.push(`<row r="2" ht="18" customHeight="1">${cell(2, 0, model.subtitle, 2)}</row>`); merges.push(`A2:${last}2`); }
    rows.push(`<row r="${HEAD}">${cols.map((c, i) => cell(HEAD, i, c.label, 3)).join('')}</row>`);
    let r = HEAD;
    for (const row of model.rows) {
      r++;
      if (row.type === 'section') {
        const s = row.depth > 0 ? 7 : 6;
        const label = row.label + (row.count != null ? ` (${row.count})` : '');
        rows.push(`<row r="${r}" ht="${row.depth > 0 ? 18 : 20}" customHeight="1">${cell(r, 0, label, s)}${cols.slice(1).map((_, i) => `<c r="${colName(i + 1)}${r}" s="${s}"/>`).join('')}</row>`);
        if (cols.length > 1) merges.push(`A${r}:${last}${r}`);
      } else {
        rows.push(`<row r="${r}">${cols.map((c, i) => {
          const base = c.kind === 'name' && row.sub ? 8 : CENTER.has(c.kind) ? 5 : 4;
          const fill = hexPair(row.fills && row.fills[i]);
          if (!fill || !String(row.cells[i] || '').trim()) return cell(r, i, row.cells[i], base);
          let k = extras.findIndex(x => x.base === base && x.bg === fill.bg && x.fg === fill.fg);
          if (k < 0) k = extras.push({ base, ...fill }) - 1;
          return cell(r, i, row.cells[i], 9 + k);
        }).join('')}</row>`);
      }
    }
    return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
      + '<sheetPr><pageSetUpPr fitToPage="1"/></sheetPr>'
      + `<dimension ref="A1:${last}${r}"/>`
      + `<sheetViews><sheetView${model.rtl ? ' rightToLeft="1"' : ''} workbookViewId="0"><pane ySplit="${HEAD}" topLeftCell="A${HEAD + 1}" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="A${HEAD + 1}" sqref="A${HEAD + 1}"/></sheetView></sheetViews>`
      + '<sheetFormatPr defaultRowHeight="15"/>'
      + '<cols>' + cols.map((c, i) => `<col min="${i + 1}" max="${i + 1}" width="${widthOf(c)}" customWidth="1"/>`).join('') + '</cols>'
      + '<sheetData>' + rows.join('') + '</sheetData>'
      + `<mergeCells count="${merges.length}">${merges.map(m => `<mergeCell ref="${m}"/>`).join('')}</mergeCells>`
      + '<printOptions horizontalCentered="1"/>'
      + '<pageMargins left="0.4" right="0.4" top="0.55" bottom="0.6" header="0.25" footer="0.3"/>'
      + `<pageSetup paperSize="9" orientation="${orientation === 'portrait' ? 'portrait' : 'landscape'}" fitToWidth="1" fitToHeight="0"/>`
      + '<headerFooter><oddFooter>&amp;C&amp;P / &amp;N</oddFooter></headerFooter>'
      + '</worksheet>';
  }

  /* one sheet, its styles and the row(s) that repeat at the top of every printed page */
  /* pictures on the sheet: { data: JPEG bytes, row, col (from 0), x, y, w, h (pixels) } */
  function drawingParts(pics) {
    if (!pics.length) return [];
    const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships', px = n => Math.round(n * 9525);
    const rels = list => '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' + list + '</Relationships>';
    return [
      { name: 'xl/worksheets/_rels/sheet1.xml.rels', data: rels(`<Relationship Id="rId1" Type="${REL}/drawing" Target="../drawings/drawing1.xml"/>`) },
      { name: 'xl/drawings/_rels/drawing1.xml.rels', data: rels(pics.map((p, i) => `<Relationship Id="rId${i + 1}" Type="${REL}/image" Target="../media/image${i + 1}.jpeg"/>`).join('')) },
      { name: 'xl/drawings/drawing1.xml', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        + `<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="${REL}">`
        + pics.map((p, i) => `<xdr:oneCellAnchor><xdr:from><xdr:col>${p.col}</xdr:col><xdr:colOff>${px(p.x)}</xdr:colOff><xdr:row>${p.row}</xdr:row><xdr:rowOff>${px(p.y)}</xdr:rowOff></xdr:from><xdr:ext cx="${px(p.w)}" cy="${px(p.h)}"/>`
          + `<xdr:pic><xdr:nvPicPr><xdr:cNvPr id="${i + 2}" name="Image ${i + 1}"/><xdr:cNvPicPr><a:picLocks noChangeAspect="1"/></xdr:cNvPicPr></xdr:nvPicPr><xdr:blipFill><a:blip r:embed="rId${i + 1}"/><a:stretch><a:fillRect/></a:stretch></xdr:blipFill>`
          + `<xdr:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${px(p.w)}" cy="${px(p.h)}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></xdr:spPr></xdr:pic><xdr:clientData/></xdr:oneCellAnchor>`).join('')
        + '</xdr:wsDr>' },
      ...pics.map((p, i) => ({ name: `xl/media/image${i + 1}.jpeg`, data: p.data })),
    ];
  }

  function packWorkbook(sheetName, styles, sheet, printTitles, pics = []) {
    const name = sheetNameOf(sheetName);
    return zip([
      { name: '[Content_Types].xml', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>' + (pics.length ? '<Default Extension="jpeg" ContentType="image/jpeg"/><Override PartName="/xl/drawings/drawing1.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>' : '') + '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>' },
      { name: '_rels/.rels', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>' },
      { name: 'xl/workbook.xml', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
        + '<bookViews><workbookView/></bookViews>'
        + `<sheets><sheet name="${xmlEsc(name)}" sheetId="1" r:id="rId1"/></sheets>`
        + (printTitles ? `<definedNames><definedName name="_xlnm.Print_Titles" localSheetId="0">'${xmlEsc(name.replace(/'/g, "''"))}'!${printTitles}</definedName></definedNames>` : '')
        + '</workbook>' },
      { name: 'xl/_rels/workbook.xml.rels', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>' },
      { name: 'xl/styles.xml', data: styles },
      { name: 'xl/worksheets/sheet1.xml', data: sheet },
      ...drawingParts(pics),
    ]);
  }

  function buildXlsx(model, orientation) {
    const extras = [];
    const sheet = sheetXml(model, orientation, extras);
    return packWorkbook(model.sheetName, stylesXml(model.rtl, extras), sheet, '$4:$4');
  }

  /* ── meeting minutes (2026-12-14): the minutes as an A4 portrait sheet ──
     The page hands over the minutes already in the output language:
       { rtl, sheetName, title, subject, date, pageLabel,
         labels: { number, topic, description, responsible, due, participants, date },
         participants: 'name (role), …',
         sections: [{ number, title, items: [{ number, text, sub, responsible, due, pics }] }],
         appendix: { title, pics } or null,
         footer: [{ label, value }] }
     Columns: # · topic · description · responsible · due. A topic's number and title are merged
     down its item rows, as in the meeting table; each sub-item is a row of its own. Excel does
     not size merged or wrapped rows by itself, so every row gets a height estimated from its text.
     A picture { data: JPEG bytes, w, h, pct: share of the column, caption } takes a row of its own under
     its item, or stands in the appendix, on a new page, under its caption. */
  const MTG_COLS = [6, 17, 50, 16, 12];
  const MTG_LINE = 12.75;
  /* lines a text takes in a column of w characters (Arial 10; Hebrew runs a little narrower than the unit) */
  const linesIn = (text, w) => String(text == null ? '' : text).split('\n')
    .reduce((n, para) => n + Math.max(1, Math.ceil(para.length / Math.max(1, w * 1.05 - 1))), 0);
  const heightOf = lines => Math.max(16, Math.round((lines * MTG_LINE + 4) * 4) / 4);

  /* cellXfs: 0 plain · 1 project title · 2 subject · 3 label · 4 text · 5 date at the far end ·
     6 header · 7 body · 8 body centred · 9 topic number · 10 topic title · 11 sub-item */
  function meetingStylesXml(rtl) {
    const ro = rtl ? ' readingOrder="2"' : ' readingOrder="1"';
    const side = rtl ? 'right' : 'left', far = rtl ? 'left' : 'right';
    const font = (sz, extra = '') => `<font>${extra}<sz val="${sz}"/><name val="Arial"/><family val="2"/></font>`;
    const xf = (fontId, fillId, borderId, align) => `<xf numFmtId="0" fontId="${fontId}" fillId="${fillId}" borderId="${borderId}" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment ${align}${ro}/></xf>`;
    return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
      + '<fonts count="5">' + font(10) + font(16, '<b/>') + font(12, '<b/>') + font(10, '<b/>') + font(10, '<color rgb="FF3F4651"/>') + '</fonts>'
      + '<fills count="4"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>'
      + '<fill><patternFill patternType="solid"><fgColor rgb="FFE7ECF3"/><bgColor indexed="64"/></patternFill></fill>'
      + '<fill><patternFill patternType="solid"><fgColor rgb="FFF4F6FA"/><bgColor indexed="64"/></patternFill></fill></fills>'
      + '<borders count="3"><border><left/><right/><top/><bottom/><diagonal/></border>'
      + '<border>' + ['left', 'right', 'top', 'bottom'].map(s => `<${s} style="thin"><color rgb="FFB8C2CF"/></${s}>`).join('') + '<diagonal/></border>'
      + '<border><left/><right/><top/><bottom style="medium"><color rgb="FF3F4651"/></bottom><diagonal/></border></borders>'
      + '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
      + '<cellXfs count="12">'
      + '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'
      + xf(1, 0, 0, `horizontal="${side}" vertical="center"`)
      + xf(2, 0, 2, `horizontal="${side}" vertical="center" wrapText="1"`)
      + xf(3, 0, 0, `horizontal="${side}" vertical="top" wrapText="1"`)
      + xf(0, 0, 0, `horizontal="${side}" vertical="top" wrapText="1"`)
      + xf(3, 0, 2, `horizontal="${far}" vertical="center"`)
      + xf(3, 2, 1, 'horizontal="center" vertical="center" wrapText="1"')
      + xf(0, 0, 1, `horizontal="${side}" vertical="top" wrapText="1"`)
      + xf(0, 0, 1, 'horizontal="center" vertical="top" wrapText="1"')
      + xf(3, 3, 1, 'horizontal="center" vertical="top"')
      + xf(3, 3, 1, `horizontal="${side}" vertical="top" wrapText="1"`)
      + xf(4, 0, 1, `horizontal="${side}" vertical="top" wrapText="1" indent="2"`)
      + '</cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>'
      + '</styleSheet>';
  }

  /* a picture's size in pixels: as wide as asked, never past the column or the 409pt a row can have */
  function picBox(p, room, high) {
    const w = Math.min(room, p.pct ? room * p.pct / 100 : p.w || room), h = w * (p.h || 1) / (p.w || 1);
    const k = Math.min(1, high / h);
    return { w: Math.max(1, Math.round(w * k)), h: Math.max(1, Math.round(h * k)) };
  }

  function meetingSheetXml(m) {
    const pics = [];
    let breakAt = 0;
    const colPx = MTG_COLS.map(w => w * 7 + 5);
    const place = (p, col, row, room, high) => {
      const b = picBox(p, room, high);
      pics.push({ data: p.data, col, row: row - 1, x: 6, y: 4, ...b });
      return Math.ceil((b.h + 8) * 0.75 * 4) / 4;
    };
    const L = m.labels || {};
    const rows = [], merges = [];
    const cell = (r, c, v, s) => v == null || v === ''
      ? `<c r="${colName(c)}${r}" s="${s}"/>`
      : `<c r="${colName(c)}${r}" s="${s}" t="inlineStr"><is><t xml:space="preserve">${xmlEsc(v)}</t></is></c>`;
    const row = (r, ht, cells) => rows.push(`<row r="${r}"${ht ? ` ht="${ht}" customHeight="1"` : ''}>${cells.join('')}</row>`);
    const wide = (a, b) => MTG_COLS.slice(a, b + 1).reduce((x, y) => x + y, 0);
    let r = 1;
    row(r, 26, [cell(r, 0, m.title, 1)]); merges.push(`A${r}:E${r}`); r++;
    const subject = m.subject || '';
    row(r, heightOf(linesIn(subject, wide(0, 2)) * 1.25), [cell(r, 0, subject, 2), cell(r, 1, '', 2), cell(r, 2, '', 2), cell(r, 3, m.date ? (L.date ? L.date + ' ' : '') + m.date : '', 5), cell(r, 4, '', 5)]);
    merges.push(`A${r}:C${r}`, `D${r}:E${r}`); r++;
    row(r, 6, []); r++;
    if (m.participants) {
      row(r, heightOf(linesIn(m.participants, wide(2, 4))), [cell(r, 0, L.participants, 3), cell(r, 2, m.participants, 4)]);
      merges.push(`A${r}:B${r}`, `C${r}:E${r}`); r++;
    }
    row(r, 8, []); r++;
    const HEAD = r;
    row(r, 20, [L.number, L.topic, L.description, L.responsible, L.due].map((v, i) => cell(r, i, v, 6))); r++;
    for (const sec of m.sections || []) {
      const items = (sec.items && sec.items.length) ? sec.items : [{ text: '', sub: false, responsible: '', due: '' }];
      const first = r;
      const heights = items.map(it => heightOf(Math.max(
        linesIn((it.number ? it.number + '  ' : '') + (it.text || ''), MTG_COLS[2] - (it.sub ? 3 : 0)),
        linesIn(it.responsible, MTG_COLS[3]), linesIn(it.due, MTG_COLS[4]))));
      /* the merged topic title must fit in the rows it spans */
      const need = heightOf(linesIn(sec.title, MTG_COLS[1]));
      const have = heights.reduce((a, b) => a + b, 0);
      if (need > have) heights[heights.length - 1] = Math.min(409, heights[heights.length - 1] + need - have);
      items.forEach((it, k) => {
        const text = (it.number ? it.number + '  ' : '') + (it.text || '');
        row(r, heights[k], [
          cell(r, 0, k === 0 ? sec.number : '', 9), cell(r, 1, k === 0 ? sec.title : '', 10),
          cell(r, 2, it.number || it.text ? text : '', it.sub ? 11 : 7), cell(r, 3, it.responsible, 7), cell(r, 4, it.due, 8)]);
        r++;
        for (const p of it.pics || []) {
          row(r, place(p, 2, r, colPx[2] - 12, 500), [cell(r, 0, '', 9), cell(r, 1, '', 10), cell(r, 2, '', 7), cell(r, 3, '', 7), cell(r, 4, '', 8)]);
          r++;
        }
      });
      if (r - first > 1) merges.push(`A${first}:A${r - 1}`, `B${first}:B${r - 1}`);
    }
    const foot = (m.footer || []).filter(f => String(f.value || '').trim());
    if (foot.length) { row(r, 10, []); r++; }
    for (const f of foot) {
      row(r, heightOf(linesIn(f.value, wide(2, 4))), [cell(r, 0, f.label, 3), cell(r, 2, f.value, 4)]);
      merges.push(`A${r}:B${r}`, `C${r}:E${r}`); r++;
    }
    if (m.appendix && m.appendix.pics.length) {
      breakAt = r - 1;
      row(r, 26, [cell(r, 0, m.appendix.title, 1)]); merges.push(`A${r}:E${r}`); r++;
      for (const p of m.appendix.pics) {
        row(r, heightOf(linesIn(p.caption, wide(0, 4))), [cell(r, 0, p.caption, 3)]); merges.push(`A${r}:E${r}`); r++;
        row(r, place(p, 0, r, colPx.reduce((a, b) => a + b, 0) - 12, 440), []); r++;
      }
    }
    const last = r - 1;
    const page = String(m.pageLabel || '{p} / {n}').replace(/&/g, '&&').replace('{p}', '&P').replace('{n}', '&N');
    return {
      head: HEAD, pics,
      xml: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
        + '<sheetPr><pageSetUpPr fitToPage="1"/></sheetPr>'
        + `<dimension ref="A1:E${last}"/>`
        + `<sheetViews><sheetView${m.rtl ? ' rightToLeft="1"' : ''} showGridLines="0" view="pageLayout" workbookViewId="0"><selection activeCell="A${HEAD + 1}" sqref="A${HEAD + 1}"/></sheetView></sheetViews>`
        + '<sheetFormatPr defaultRowHeight="15"/>'
        + '<cols>' + MTG_COLS.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('') + '</cols>'
        + '<sheetData>' + rows.join('') + '</sheetData>'
        + `<mergeCells count="${merges.length}">${merges.map(x => `<mergeCell ref="${x}"/>`).join('')}</mergeCells>`
        + '<printOptions horizontalCentered="1"/>'
        + '<pageMargins left="0.5" right="0.5" top="0.6" bottom="0.6" header="0.3" footer="0.3"/>'
        + '<pageSetup paperSize="9" orientation="portrait" fitToWidth="1" fitToHeight="0"/>'
        + `<headerFooter><oddFooter>&amp;C&amp;8${xmlEsc(page)}</oddFooter></headerFooter>`
        + (breakAt ? `<rowBreaks count="1" manualBreakCount="1"><brk id="${breakAt}" max="16383" man="1"/></rowBreaks>` : '')
        + (pics.length ? '<drawing r:id="rId1"/>' : '')
        + '</worksheet>',
    };
  }

  function buildMeetingXlsx(model) {
    const { xml, head, pics } = meetingSheetXml(model);
    return packWorkbook(model.sheetName || model.title, meetingStylesXml(model.rtl), xml, `$${head}:$${head}`, pics);
  }

  /* ── the A4 print page (PDF) ── */
  const htmlEsc = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

  /* "עמוד {p} מתוך {n}" as CSS content, so the counter reads in the language's own order */
  const pageContent = tpl => String(tpl || '{p} / {n}').split(/({[pn]})/).filter(Boolean)
    .map(x => x === '{p}' ? 'counter(page)' : x === '{n}' ? 'counter(pages)' : JSON.stringify(x)).join(' ');

  function buildPrintHtml(model, orientation) {
    const portrait = orientation === 'portrait';
    const rtl = !!model.rtl, side = rtl ? 'right' : 'left';
    const cols = model.columns;
    const total = cols.reduce((s, c) => s + widthOf(c), 0) || 1;
    const fs = portrait ? (cols.length > 6 ? 7.5 : 8.5) : (cols.length > 8 ? 8 : 9);
    const body = model.rows.map(row => {
      if (row.type === 'section') {
        return `<tr class="sec d${Math.min(row.depth || 0, 2)}"><td colspan="${cols.length}">${htmlEsc(row.label)}${row.count != null ? ` <span class="n">(${row.count})</span>` : ''}</td></tr>`;
      }
      return `<tr${row.sub ? ' class="sub"' : ''}>${cols.map((c, i) => {
        const fill = hexPair(row.fills && row.fills[i]);
        const text = htmlEsc(row.cells[i]);
        return `<td class="k-${c.kind}${CENTER.has(c.kind) ? ' c' : ''}">${fill && text.trim() ? `<span class="pl" style="background:#${fill.bg};color:#${fill.fg}">${text}</span>` : text}</td>`;
      }).join('')}</tr>`;
    }).join('');
    return `<!doctype html><html lang="${rtl ? 'he' : 'en'}" dir="${rtl ? 'rtl' : 'ltr'}"><head><meta charset="utf-8"><title>${htmlEsc(model.fileName || model.title)}</title><style>
@page{size:A4 ${portrait ? 'portrait' : 'landscape'};margin:12mm 10mm 14mm;@bottom-center{content:${pageContent(model.pageLabel)};font:8pt Arial,sans-serif;color:#6b7280}}
*{box-sizing:border-box;-webkit-print-color-adjust:exact;print-color-adjust:exact}
html,body{margin:0;background:#fff;color:#111827}
body{font-family:Arial,"Segoe UI","Noto Sans Hebrew",sans-serif;font-size:${fs}pt;line-height:1.35}
@media screen{body{max-width:${portrait ? 190 : 277}mm;margin:10mm auto;padding:0 4mm}}
.hd{display:flex;align-items:baseline;justify-content:space-between;gap:6mm;border-bottom:1.4pt solid #1f2937;padding-bottom:2mm;margin-bottom:1.6mm}
h1{font-size:16pt;margin:0;font-weight:700}
.dt{font-size:11pt;font-weight:600;color:#374151;white-space:nowrap;unicode-bidi:isolate}
.st{color:#5b616d;font-size:8.5pt;margin-bottom:4mm}
table{width:100%;border-collapse:collapse;table-layout:fixed}
thead{display:table-header-group}
th{background:#e7ecf3;font-weight:700;font-size:${fs - 0.5}pt;text-align:${side};border:0.6pt solid #b9c2ce;padding:1.6mm 1.8mm;vertical-align:bottom}
td{border:0.6pt solid #cfd6df;padding:1.3mm 1.8mm;vertical-align:top;text-align:${side};overflow-wrap:anywhere;word-break:break-word;white-space:pre-wrap}
th.c,td.c{text-align:center}
tr{break-inside:avoid;page-break-inside:avoid}
tr.sec td{background:#d9e4f2;font-weight:700;font-size:${fs + 0.5}pt;padding:1.6mm 2mm;break-after:avoid;page-break-after:avoid}
tr.sec.d1 td,tr.sec.d2 td{background:#f0f3f8;font-size:${fs}pt;padding-${rtl ? 'right' : 'left'}:5mm}
tr.sec.d2 td{padding-${rtl ? 'right' : 'left'}:8mm;font-weight:600}
tr.sec .n{font-weight:400;color:#5b616d}
tr.sub td{color:#3f4651}
tr.sub td.k-name{padding-${rtl ? 'right' : 'left'}:6mm}
tr.sub td.k-name::before{content:"↳";float:${side};margin-${rtl ? 'left' : 'right'}:1.5mm;color:#9ca3af}
.pl{display:inline-block;border-radius:2.4mm;padding:0.3mm 2mm;font-weight:600;max-width:100%}
.empty{padding:6mm 0;color:#6b7280}
</style></head><body>
<div class="hd"><h1>${htmlEsc(model.title)}</h1><span class="dt">${htmlEsc(model.date || '')}</span></div>
${model.subtitle ? `<div class="st">${htmlEsc(model.subtitle)}</div>` : ''}
<table><colgroup>${cols.map(c => `<col style="width:${(widthOf(c) / total * 100).toFixed(2)}%">`).join('')}</colgroup>
<thead><tr>${cols.map(c => `<th class="k-${c.kind}${CENTER.has(c.kind) ? ' c' : ''}">${htmlEsc(c.label)}</th>`).join('')}</tr></thead>
<tbody>${body}</tbody></table>
${model.rows.length ? '' : `<div class="empty">${htmlEsc(model.emptyText || '')}</div>`}
</body></html>`;
  }

  const safeFileName = s => String(s || '').replace(/[\\/:*?"<>|\u0000-\u001F]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120) || 'export';

  const api = { buildXlsx, buildMeetingXlsx, buildPrintHtml, safeFileName, crc32, zip, colName };
  if (typeof module !== 'undefined' && module.exports) { module.exports = api; return; }
  if (typeof window === 'undefined' || !window.React) return;

  /* ── the dialog ── */
  const h = React.createElement;
  const { useState, useMemo, useEffect } = React;
  const PREFS_KEY = 'ph-list-export';
  const loadPrefs = (key, defaults) => { let p = {}; try { p = JSON.parse(localStorage.getItem(key || PREFS_KEY) || '{}') || {}; } catch (e) {} return { ...(defaults || {}), ...p }; };
  const savePrefs = (p, key) => { try { localStorage.setItem(key || PREFS_KEY, JSON.stringify(p)); } catch (e) {} };
  const T = (s, vars) => (window.I18N && window.I18N.t ? window.I18N.t(s, vars) : String(s).replace(/\{(\w+)\}/g, (m, k) => (vars && k in vars ? vars[k] : m)));

  const css = document.createElement('style');
  css.textContent = [
    '.lx-ov{position:fixed;inset:0;z-index:1200;background:var(--overlay,rgba(15,23,42,.45));display:flex;align-items:center;justify-content:center;padding:16px}',
    '.lx-dlg{background:var(--surface);color:var(--text);border-radius:12px;box-shadow:0 20px 50px rgba(0,0,0,.25);width:min(520px,100%);max-height:calc(100vh - 32px);display:flex;flex-direction:column;font-size:13px}',
    '.lx-hd{display:flex;align-items:center;justify-content:space-between;padding:14px 18px 10px;border-bottom:1px solid var(--border)}',
    '.lx-hd h3{margin:0;font-size:15px;font-weight:700}',
    '.lx-x{background:none;border:none;font-size:16px;cursor:pointer;color:var(--text-3);padding:2px 6px;border-radius:6px}',
    '.lx-x:hover{background:var(--bg);color:var(--text)}',
    '.lx-bd{padding:12px 18px;overflow:auto;display:flex;flex-direction:column;gap:14px}',
    '.lx-lbl{font-size:11px;font-weight:700;color:var(--text-3);margin-bottom:6px;letter-spacing:.02em}',
    '.lx-seg{display:flex;gap:8px}',
    '.lx-opt{flex:1;display:flex;align-items:center;gap:10px;padding:9px 12px;border:1.5px solid var(--border);border-radius:9px;background:var(--surface);cursor:pointer;font:inherit;color:var(--text);text-align:start}',
    '.lx-opt:hover{border-color:var(--border-strong)}',
    '.lx-opt.on{border-color:var(--accent);background:rgba(37,99,235,.06)}',
    '.lx-opt b{display:block;font-size:13px}',
    '.lx-opt small{display:block;font-size:11px;color:var(--text-3);margin-top:1px}',
    '.lx-ic{width:30px;height:30px;border-radius:7px;display:flex;align-items:center;justify-content:center;font-size:11px;font-weight:800;color:#fff;flex:none}',
    '.lx-pg{flex:none;border:1.5px solid var(--text-3);border-radius:2px;background:var(--bg)}',
    '.lx-opt.on .lx-pg{border-color:var(--accent)}',
    '.lx-cols{border:1px solid var(--border);border-radius:9px;overflow:hidden}',
    '.lx-cols-tb{display:flex;align-items:center;justify-content:space-between;padding:6px 10px;background:var(--bg);border-bottom:1px solid var(--border);font-size:11px;color:var(--text-3)}',
    '.lx-link{background:none;border:none;color:var(--accent);cursor:pointer;font:inherit;font-size:11px;padding:0 4px}',
    '.lx-col{display:flex;align-items:center;gap:8px;padding:5px 8px;border-bottom:1px solid var(--border);background:var(--surface)}',
    '.lx-col:last-child{border-bottom:none}',
    '.lx-col.off .lx-cl{color:var(--text-3)}',
    '.lx-col.drag{opacity:.4}',
    '.lx-col.over{box-shadow:inset 0 2px 0 var(--accent)}',
    '.lx-grip{cursor:grab;color:var(--text-3);font-size:13px;user-select:none;padding:0 2px}',
    '.lx-cl{flex:1;display:flex;align-items:center;gap:8px;cursor:pointer;min-width:0}',
    '.lx-cl span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.lx-mv{background:none;border:1px solid transparent;border-radius:5px;color:var(--text-3);cursor:pointer;font-size:12px;width:24px;height:22px;padding:0}',
    '.lx-mv:hover:not(:disabled){border-color:var(--border);color:var(--text)}',
    '.lx-mv:disabled{opacity:.3;cursor:default}',
    '.lx-chk{display:flex;align-items:center;gap:8px;cursor:pointer;font-size:12.5px;padding:2px 0}',
    '.lx-hint{font-size:11.5px;color:#B45309;background:rgba(245,158,11,.1);border-radius:7px;padding:6px 10px}',
    '.lx-ft{display:flex;align-items:center;gap:8px;padding:12px 18px;border-top:1px solid var(--border)}',
    '.lx-count{flex:1;font-size:12px;color:var(--text-3)}',
    '.lx-btn{font:inherit;font-size:13px;padding:7px 16px;border-radius:8px;border:1px solid var(--border);background:var(--surface);color:var(--text);cursor:pointer}',
    '.lx-btn.pri{background:var(--accent);border-color:var(--accent);color:#fff;font-weight:600}',
    '.lx-btn.pri:disabled{opacity:.5;cursor:default}',
  ].join('\n');
  document.head.appendChild(css);

  /* the saved order first (columns that still exist), then any column it doesn't know, on */
  function initialCols(columns, saved) {
    const byId = Object.fromEntries(columns.map(c => [c.id, c]));
    const out = [];
    (saved || []).forEach(s => { if (byId[s.id] && !out.some(o => o.id === s.id)) out.push({ id: s.id, on: s.on !== false }); });
    columns.forEach((c, i) => {
      if (out.some(o => o.id === c.id)) return;
      const prev = columns.slice(0, i).reverse().find(p => out.some(o => o.id === p.id));
      const at = prev ? out.findIndex(o => o.id === prev.id) + 1 : 0;
      out.splice(at, 0, { id: c.id, on: true });
    });
    return out;
  }

  function download(bytes, name, type) {
    const url = URL.createObjectURL(new Blob([bytes], { type }));
    const a = document.createElement('a');
    a.href = url; a.download = name; a.style.display = 'none';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }

  /* prints from a hidden frame; the browser's print dialog offers "Save as PDF" */
  function printHtml(html, title) {
    const fr = document.createElement('iframe');
    fr.setAttribute('aria-hidden', 'true');
    fr.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden';
    document.body.appendChild(fr);
    const docTitle = document.title;
    let done = false;
    const cleanup = () => { if (done) return; done = true; document.title = docTitle; setTimeout(() => fr.remove(), 1000); };
    fr.onload = () => {
      const w = fr.contentWindow;
      w.addEventListener('afterprint', cleanup);
      document.title = title; /* some browsers name the PDF after the top page */
      setTimeout(() => { try { w.focus(); w.print(); } finally { setTimeout(cleanup, 60000); } }, 250);
    };
    fr.srcdoc = html;
  }

  /* prefsKey / defaults: another screen (the plan set's dashboard) keeps its own choices */
  function Dialog({ columns, build, onClose, prefsKey, defaults }) {
    const prefs0 = useMemo(() => loadPrefs(prefsKey, defaults), []);
    const [fmt, setFmt] = useState(prefs0.fmt === 'pdf' ? 'pdf' : 'xlsx');
    const [orient, setOrient] = useState(prefs0.orient === 'portrait' ? 'portrait' : 'landscape');
    const [subs, setSubs] = useState(!!prefs0.subtasks);
    const [done, setDone] = useState(prefs0.done !== false);
    const [colors, setColors] = useState(prefs0.colors !== false);
    const [cols, setCols] = useState(() => initialCols(columns, prefs0.cols));
    const [dragI, setDragI] = useState(null);
    const [overI, setOverI] = useState(null);
    useEffect(() => {
      const k = e => { if (e.key === 'Escape') onClose(); };
      document.addEventListener('keydown', k);
      return () => document.removeEventListener('keydown', k);
    }, []);
    const byId = Object.fromEntries(columns.map(c => [c.id, c]));
    const onIds = cols.filter(c => c.on).map(c => c.id);
    const preview = useMemo(() => build(onIds, { subtasks: subs, done }), [onIds.join(','), subs, done]);
    const move = (from, to) => {
      if (to < 0 || to >= cols.length || from === to) return;
      const a = [...cols]; const [x] = a.splice(from, 1); a.splice(to, 0, x); setCols(a);
    };
    const toggle = id => setCols(cols.map(c => c.id === id ? { ...c, on: !c.on } : c));
    const setAll = on => setCols(cols.map(c => ({ ...c, on })));
    const go = () => {
      savePrefs({ fmt, orient, subtasks: subs, done, colors, cols }, prefsKey);
      const model = build(onIds, { subtasks: subs, done, colors }).model;
      if (fmt === 'xlsx') download(buildXlsx(model, orient), model.fileName + '.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      else printHtml(buildPrintHtml(model, orient), model.fileName);
      onClose();
    };
    const opt = (on, onClick, icon, title, sub) => h('button', { type: 'button', className: 'lx-opt' + (on ? ' on' : ''), onClick }, icon, h('span', null, h('b', null, title), sub && h('small', null, sub)));
    const page = (w, hh) => h('span', { className: 'lx-pg', style: { width: w, height: hh } });
    return ReactDOM.createPortal(h('div', { className: 'lx-ov', onMouseDown: e => { if (e.target === e.currentTarget) onClose(); } },
      h('div', { className: 'lx-dlg', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'ייצוא רשימה' },
        h('div', { className: 'lx-hd' }, h('h3', null, 'ייצוא רשימה'), h('button', { type: 'button', className: 'lx-x', onClick: onClose, title: 'סגור', 'aria-label': 'סגור' }, '✕')),
        h('div', { className: 'lx-bd' },
          h('div', null, h('div', { className: 'lx-lbl' }, 'פורמט'),
            h('div', { className: 'lx-seg' },
              opt(fmt === 'xlsx', () => setFmt('xlsx'), h('span', { className: 'lx-ic', style: { background: '#107C41' } }, 'XLS'), 'Excel', 'קובץ xlsx לעריכה'),
              opt(fmt === 'pdf', () => setFmt('pdf'), h('span', { className: 'lx-ic', style: { background: '#D93025' } }, 'PDF'), 'PDF', 'הדפסה ← שמירה כ־PDF'))),
          h('div', null, h('div', { className: 'lx-lbl' }, 'דף A4'),
            h('div', { className: 'lx-seg' },
              opt(orient === 'portrait', () => setOrient('portrait'), page(17, 23), 'לאורך', null),
              opt(orient === 'landscape', () => setOrient('landscape'), page(23, 17), 'לרוחב', null)),
            orient === 'portrait' && onIds.length > 6 && h('div', { className: 'lx-hint', style: { marginTop: 8 } }, 'הרבה עמודות לדף לאורך — לרוחב הטקסט יהיה גדול וקריא יותר')),
          h('div', null, h('div', { className: 'lx-lbl' }, 'עמודות וסדר'),
            h('div', { className: 'lx-cols' },
              h('div', { className: 'lx-cols-tb' }, h('span', null, 'גרור או השתמש בחצים כדי לסדר'),
                h('span', null, h('button', { type: 'button', className: 'lx-link', onClick: () => setAll(true) }, 'הכל'), '·', h('button', { type: 'button', className: 'lx-link', onClick: () => setAll(false) }, 'נקה הכל'))),
              cols.map((c, i) => {
                const col = byId[c.id];
                return h('div', {
                  key: c.id, className: 'lx-col' + (c.on ? '' : ' off') + (dragI === i ? ' drag' : '') + (overI === i && dragI !== null && dragI !== i ? ' over' : ''),
                  draggable: true,
                  onDragStart: e => { setDragI(i); e.dataTransfer.effectAllowed = 'move'; try { e.dataTransfer.setData('text/plain', c.id); } catch (er) {} },
                  onDragOver: e => { e.preventDefault(); if (overI !== i) setOverI(i); },
                  onDrop: e => { e.preventDefault(); if (dragI !== null) move(dragI, i); setDragI(null); setOverI(null); },
                  onDragEnd: () => { setDragI(null); setOverI(null); },
                },
                  h('span', { className: 'lx-grip', 'aria-hidden': 'true' }, '⠿'),
                  h('label', { className: 'lx-cl' }, h('input', { type: 'checkbox', checked: c.on, onChange: () => toggle(c.id) }),
                    h('span', col.custom ? { 'data-i18n-skip': '' } : null, col.label)),
                  h('button', { type: 'button', className: 'lx-mv', disabled: i === 0, onClick: () => move(i, i - 1), title: 'הזז למעלה', 'aria-label': 'הזז למעלה' }, '↑'),
                  h('button', { type: 'button', className: 'lx-mv', disabled: i === cols.length - 1, onClick: () => move(i, i + 1), title: 'הזז למטה', 'aria-label': 'הזז למטה' }, '↓'));
              }))),
          h('div', null, h('div', { className: 'lx-lbl' }, 'שורות'),
            h('label', { className: 'lx-chk' }, h('input', { type: 'checkbox', checked: done, onChange: () => setDone(!done) }), 'כולל משימות שהושלמו'),
            h('label', { className: 'lx-chk' }, h('input', { type: 'checkbox', checked: subs, onChange: () => setSubs(!subs) }), 'כולל תתי־משימות'),
            h('label', { className: 'lx-chk' }, h('input', { type: 'checkbox', checked: colors, onChange: () => setColors(!colors) }), 'בצבעים, כמו במסך'))),
        h('div', { className: 'lx-ft' },
          h('span', { className: 'lx-count' }, T('{n} משימות ייוצאו, כפי שהרשימה מסוננת וממוינת', { n: preview.count })),
          h('button', { type: 'button', className: 'lx-btn', onClick: onClose }, 'ביטול'),
          h('button', { type: 'button', className: 'lx-btn pri', disabled: !onIds.length, onClick: go }, fmt === 'xlsx' ? 'הורד Excel' : 'הדפס ל־PDF')))), document.body);
  }

  window.ListExport = { ...api, Dialog, download, printHtml };
})();
