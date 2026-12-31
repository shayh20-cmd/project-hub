'use strict';
/* What a project save leaves behind, so nothing is lost for good:
   - the archive: every task (or subtask) a save removes is kept, with where it was, who
     saved and when, until it is restored (it shows up in a save again) or purged by hand.
   - backups: a copy of the document as it was before the save — at most one every
     BACKUP_EVERY_MS, and always before a save that removes MASS_DELETE tasks or more, or
     that leaves less than half of the file.
   - a log of those large removals.
   The other documents (the project list, roles, the office library, personal tasks, filing maps)
   get the same backups, under backups/_files, which no route serves.
   What is kept: the newest BACKUPS_KEPT copies, the first copy of each day for a month and of each
   week for a year. Copies are gzipped (about a tenth of the size), so all of it takes less room than
   the 60 plain copies did; plain copies from before this stay and are read as they are.
   Everything sits under DATA_DIR, outside the deployed folder. */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const BACKUP_EVERY_MS = 30 * 60 * 1000;
const BACKUPS_KEPT = 60;
const DAY_MS = 24 * 60 * 60 * 1000;
const DAILY_FOR = 31;
const WEEKLY_FOR = 366;
const MASS_DELETE = 5;
const SHRINK_FROM = 4096; // bytes: under this a document is too small for "less than half" to mean anything

/* a copy's time, from its name (2026-01-31T10-20-30-000Z[-reason].json) */
function timeOfBackup(name) {
  const m = /^(\d{4}-\d\d-\d\d)T(\d\d)-(\d\d)-(\d\d)-(\d{3})Z/.exec(name);
  return m ? Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z`) : NaN;
}
/* the copies to delete, out of names sorted oldest first */
function backupsToDrop(names, now) {
  const recent = new Set(names.slice(-BACKUPS_KEPT));
  const days = new Set(), weeks = new Set();
  return names.filter(name => {
    const at = timeOfBackup(name);
    if (isNaN(at)) return false; // not one of ours: leave it
    const day = Math.floor(at / DAY_MS), week = Math.floor((day + 4) / 7), age = (now - at) / DAY_MS; // weeks start on Sunday
    const firstOfDay = !days.has(day), firstOfWeek = !weeks.has(week);
    days.add(day);
    weeks.add(week);
    if (recent.has(name)) return false;
    if (age <= DAILY_FOR && (firstOfDay || /-before-/.test(name))) return false;
    return !(age <= WEEKLY_FOR && firstOfWeek);
  });
}

function createHistory({ DATA_DIR, readJson, writeJsonAtomic }) {
  const ARCHIVE_DIR = path.join(DATA_DIR, 'archive');
  const BACKUP_DIR = path.join(DATA_DIR, 'backups');
  const safeId = id => /^[a-z0-9]{4,24}$/.test(String(id || ''));
  const archiveFile = projId => path.join(ARCHIVE_DIR, projId + '.json');

  /* every task and subtask in a document, with where it sits */
  function tasksOf(doc) {
    const out = new Map();
    const tracks = (doc && doc.tracks) || [];
    ((doc && doc.sheets) || []).forEach(s => {
      if (!s || !Array.isArray(s.tasks)) return;
      const tr = tracks.find(t => s.track != null ? t.trackValue === s.track : t.id === 'ongoing');
      const group = id => ((s.groups || []).find(g => g.id === id) || {}).name || '';
      s.tasks.forEach(t => {
        if (!t || !t.id) return;
        const where = { sheetId: s.id, stage: s.name || '', track: tr ? tr.label : '', groupId: t.groupId || null, group: group(t.groupId) };
        out.set(t.id, { task: t, ...where, parentId: null, parentTitle: '' });
        (t.subtasks || []).forEach(x => {
          if (x && x.id) out.set(x.id, { task: x, ...where, parentId: t.id, parentTitle: t.title || '' });
        });
      });
    });
    return out;
  }

  const blank = t => !String(t.title || '').trim() && !(t.subtasks || []).length;

  function readArchive(projId) {
    const a = readJson(archiveFile(projId));
    return Array.isArray(a.items) ? a.items : [];
  }
  function writeArchive(projId, items) {
    writeJsonAtomic(archiveFile(projId), { items });
  }

  /* the copies in one folder, oldest first, by the name they are served under (.json, gzipped or not) */
  const plainName = f => f.replace(/\.gz$/, '');
  function namesIn(dir) {
    try { return fs.readdirSync(dir).filter(n => /\.json(\.gz)?$/.test(n)).sort(); } catch (e) { return []; }
  }
  function sizeOf(file) {
    try {
      const size = fs.statSync(file).size;
      if (!file.endsWith('.gz') || size < 4) return size;
      const fd = fs.openSync(file, 'r'); // a gzip file ends with the size of what it holds
      try { const tail = Buffer.alloc(4); fs.readSync(fd, tail, 0, 4, size - 4); return tail.readUInt32LE(0); } finally { fs.closeSync(fd); }
    } catch (e) { return 0; }
  }
  function listBackups(projId) {
    const dir = path.join(BACKUP_DIR, projId);
    return namesIn(dir).map(f => ({ name: plainName(f), size: sizeOf(path.join(dir, f)) }));
  }
  function readBackup(projId, name) {
    const file = path.join(BACKUP_DIR, projId, name);
    try { return fs.readFileSync(file); } catch (e) {}
    try { return zlib.gunzipSync(fs.readFileSync(file + '.gz')); } catch (e) { return null; }
  }
  function backupInto(dir, filePath, reason) {
    fs.mkdirSync(dir, { recursive: true });
    const now = new Date();
    const file = path.join(dir, now.toISOString().replace(/[:.]/g, '-') + (reason ? '-' + reason : '') + '.json.gz');
    fs.writeFileSync(file + '.tmp', zlib.gzipSync(fs.readFileSync(filePath), { level: 6 }));
    fs.renameSync(file + '.tmp', file);
    backupsToDrop(namesIn(dir), now.getTime()).forEach(n => { try { fs.unlinkSync(path.join(dir, n)); } catch (e) {} });
  }
  function lastBackupIn(dir) {
    return namesIn(dir).reduce((latest, n) => Math.max(latest, timeOfBackup(n) || 0), 0);
  }

  /* Before a document that is not a project is replaced: the same backups, without the archive. Not for
     files that hold sign-in keys, nor for scanned mail, which is meant to expire. */
  const NO_BACKUP = /^(archive|backups|projects|mail)\/|^project_hub_01\.json$|^mcp_oauth\.json$|tokens?\.json$/;
  const lastOf = new Map();
  function beforeFile(filePath) {
    const rel = path.relative(DATA_DIR, filePath).split(path.sep).join('/');
    if (rel.startsWith('..') || !rel.endsWith('.json') || NO_BACKUP.test(rel) || !fs.existsSync(filePath)) return;
    const dir = path.join(BACKUP_DIR, '_files', rel.slice(0, -5).replace(/\//g, '__'));
    if (!lastOf.has(dir)) lastOf.set(dir, lastBackupIn(dir));
    if (Date.now() - lastOf.get(dir) <= BACKUP_EVERY_MS) return;
    backupInto(dir, filePath, '');
    lastOf.set(dir, Date.now());
  }

  /* Called with the document on disk and the one about to replace it, before the write. */
  function beforeSave(projId, filePath, oldDoc, newDoc, who) {
    if (!safeId(projId) || !oldDoc || !Array.isArray(oldDoc.sheets) || !newDoc || !Array.isArray(newDoc.sheets)) return;
    const before = tasksOf(oldDoc);
    const after = tasksOf(newDoc);
    const now = new Date().toISOString();
    const gone = [...before.entries()].filter(([id, e]) => !after.has(id) && !blank(e.task) && !(e.parentId && !after.has(e.parentId) && before.has(e.parentId)));
    let items = readArchive(projId);
    const had = items.length;
    /* a task that is back (restored, or re-added by a merge) leaves the archive */
    items = items.filter(r => !after.has(r.id));
    gone.forEach(([id, e]) => {
      items = items.filter(r => r.id !== id);
      items.push({ id, task: e.task, parentId: e.parentId, parentTitle: e.parentTitle, sheetId: e.sheetId, stage: e.stage, track: e.track, groupId: e.groupId, group: e.group, deletedAt: now, deletedBy: who || '' });
    });
    if (gone.length || items.length !== had) writeArchive(projId, items);
    const mass = gone.length >= MASS_DELETE;
    const dir = path.join(BACKUP_DIR, projId);
    let shrinks = false;
    try { const size = fs.statSync(filePath).size; shrinks = size >= SHRINK_FROM && Buffer.byteLength(JSON.stringify(newDoc)) < size / 2; } catch (e) {}
    if (mass || shrinks || Date.now() - lastBackupIn(dir) > BACKUP_EVERY_MS) {
      try { backupInto(dir, filePath, mass ? 'before-mass-delete' : shrinks ? 'before-shrink' : ''); } catch (e) { console.error('backup:', projId, e.message); }
    }
    if (mass) {
      const line = JSON.stringify({ at: now, by: who || '', count: gone.length, tasks: gone.map(([id, e]) => [id, e.task.title || '', e.stage]) });
      try {
        fs.mkdirSync(path.join(BACKUP_DIR, projId), { recursive: true });
        fs.appendFileSync(path.join(BACKUP_DIR, projId, 'mass-deletions.log'), line + '\n');
      } catch (e) {}
    }
  }

  function purge(projId, ids) {
    if (!safeId(projId)) return 0;
    const items = readArchive(projId);
    const keep = items.filter(r => !ids.includes(r.id));
    writeArchive(projId, keep);
    return items.length - keep.length;
  }

  return { tasksOf, beforeSave, beforeFile, readArchive, purge, listBackups, readBackup, safeId, BACKUP_DIR };
}

module.exports = { createHistory, backupsToDrop, BACKUP_EVERY_MS, BACKUPS_KEPT, DAILY_FOR, WEEKLY_FOR, MASS_DELETE };
