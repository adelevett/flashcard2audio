/**
 * apkg.js — Browser-side APKG read/write and CSV parsing
 * Uses sql.js (SQLite in WASM) and JSZip
 */

import JSZip from 'jszip';

// ─── sql.js lazy singleton ───────────────────────────────────────────────────

let _SQL = null;
async function getSql() {
  if (_SQL) return _SQL;
  const { default: initSqlJs } = await import('sql.js');
  _SQL = await initSqlJs({
    // Fetch the WASM binary from Cloudflare-hosted CDN
    locateFile: (file) =>
      `https://cdnjs.cloudflare.com/ajax/libs/sql.js/1.10.3/${file}`,
  });
  return _SQL;
}

// ─── Text helpers ─────────────────────────────────────────────────────────────

const RE_SOUND  = /\[sound:[^\]]+\]/g;
const RE_HTML   = /<[^>]+>/g;
const RE_MUSTACHE = /\{\{[^}]+\}\}/g;

export function cleanForTTS(text) {
  if (!text) return '';
  return String(text)
    .replace(RE_HTML, '')
    .replace(RE_SOUND, '')
    .replace(RE_MUSTACHE, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&amp;/g, '&')
    .trim();
}

export function hasAudio(text) {
  RE_SOUND.lastIndex = 0;
  return RE_SOUND.test(String(text ?? ''));
}

export function stripHtmlForDisplay(text) {
  if (!text) return '';
  const t = String(text)
    .replace(RE_HTML, '')
    .replace(RE_SOUND, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&[a-z]+;/g, '')
    .trim();
  return t.length > 80 ? t.slice(0, 80) + '…' : t;
}

// ─── Parse APKG ──────────────────────────────────────────────────────────────

/**
 * @param {ArrayBuffer} arrayBuffer
 * @returns {{ notes, existingMedia, originalZip, isAPKG: true }}
 */
export async function parseAPKG(arrayBuffer) {
  const SQL = await getSql();
  const zip = await JSZip.loadAsync(arrayBuffer);

  const dbFile = zip.file('collection.anki2') ?? zip.file('collection.anki21');
  if (!dbFile) throw new Error('Invalid APKG: collection.anki2 not found.');

  const dbBuf = await dbFile.async('arraybuffer');
  const db = new SQL.Database(new Uint8Array(dbBuf));

  const res = db.exec(
    'SELECT id, guid, mid, mod, usn, tags, flds, sfld, csum, flags, data FROM notes ORDER BY id'
  );
  db.close();

  const notes = [];
  if (res.length > 0) {
    for (const row of res[0].values) {
      const [id, guid, mid, mod, usn, tags, flds, sfld, csum, flags, data] = row;
      const fields = flds.split('\x1f');
      notes.push({
        id, guid, mid, mod, usn,
        tags: (tags ?? '').trim(),
        flds,           // original, unmodified flds string
        question: fields[0] ?? '',
        answer:   fields[1] ?? '',
        sfld, csum, flags, data,
      });
    }
  }

  // Load existing media files (preserve them in output)
  let mediaMap = {};
  const mediaFile = zip.file('media');
  if (mediaFile) {
    try { mediaMap = JSON.parse(await mediaFile.async('text')); } catch { /**/ }
  }

  const existingMedia = {}; // filename → ArrayBuffer
  for (const [key, filename] of Object.entries(mediaMap)) {
    const f = zip.file(key);
    if (f) existingMedia[filename] = await f.async('arraybuffer');
  }

  return { notes, existingMedia, originalZip: zip, isAPKG: true };
}

// ─── Parse CSV ───────────────────────────────────────────────────────────────

/**
 * @param {string} text
 * @returns {{ notes, existingMedia: {}, isAPKG: false }}
 */
export function parseCSV(text) {
  const lines = text.trim().split('\n');
  const notes = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    const fields = parseCsvLine(line);
    if (fields.length >= 2) {
      notes.push({
        id: null,
        guid: randomGuid(),
        question: fields[0].trim(),
        answer:   fields[1].trim(),
        tags: '',
        isNew: true,
      });
    }
  }

  return { notes, existingMedia: {}, isAPKG: false };
}

function parseCsvLine(line) {
  const res = [];
  let cur = '', inQ = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') {
      if (inQ && line[i + 1] === '"') { cur += '"'; i++; }
      else inQ = !inQ;
    } else if (c === ',' && !inQ) {
      res.push(cur); cur = '';
    } else {
      cur += c;
    }
  }
  res.push(cur);
  return res;
}

function randomGuid() {
  return Math.random().toString(36).slice(2, 12);
}

// ─── Build APKG ──────────────────────────────────────────────────────────────

/**
 * @param {{
 *   notes: Array,          — note objects, each may have ._newFlds if modified
 *   newMediaFiles: Object, — filename → ArrayBuffer  (newly generated audio)
 *   existingMedia: Object, — filename → ArrayBuffer  (preserved from original)
 *   originalZip: JSZip,    — required when isAPKG=true
 *   isAPKG: boolean
 * }} opts
 * @returns {Promise<ArrayBuffer>}
 */
export async function buildAPKG({ notes, newMediaFiles, existingMedia, originalZip, isAPKG }) {
  const SQL = await getSql();

  let dbData;

  if (isAPKG) {
    const dbFile = originalZip.file('collection.anki2') ?? originalZip.file('collection.anki21');
    const dbBuf  = await dbFile.async('arraybuffer');
    const db     = new SQL.Database(new Uint8Array(dbBuf));
    const now    = Math.floor(Date.now() / 1000);

    for (const note of notes) {
      if (note._newFlds !== undefined) {
        db.run('UPDATE notes SET flds = ?, mod = ? WHERE id = ?', [note._newFlds, now, note.id]);
      }
    }

    dbData = db.export();
    db.close();
  } else {
    const db = buildFreshDB(SQL, notes);
    dbData = db.export();
    db.close();
  }

  // Merge all media (existing first, then new; new wins on name collision)
  const allMedia = { ...existingMedia, ...newMediaFiles };

  const zip = new JSZip();
  zip.file('collection.anki2', dbData);

  const mediaMap = {};
  let idx = 0;
  for (const [filename, buf] of Object.entries(allMedia)) {
    mediaMap[String(idx)] = filename;
    zip.file(String(idx), buf);
    idx++;
  }

  zip.file('media', JSON.stringify(mediaMap));

  return zip.generateAsync({
    type: 'arraybuffer',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
  });
}

// ─── Fresh Anki DB (CSV path) ─────────────────────────────────────────────────

function buildFreshDB(SQL, notes) {
  const db  = new SQL.Database();
  const now = Math.floor(Date.now() / 1000);
  const deckId  = Date.now();
  const modelId = deckId + 1;

  db.run(`
    CREATE TABLE col (
      id integer primary key, crt integer not null, mod integer not null,
      scm integer not null, ver integer not null, dty integer not null,
      usn integer not null, ls integer not null, conf text not null,
      models text not null, decks text not null, dconf text not null,
      tags text not null
    );
    CREATE TABLE notes (
      id integer primary key, guid text not null, mid integer not null,
      mod integer not null, usn integer not null, tags text not null,
      flds text not null, sfld integer not null, csum integer not null,
      flags integer not null, data text not null
    );
    CREATE TABLE cards (
      id integer primary key, nid integer not null, did integer not null,
      ord integer not null, mod integer not null, usn integer not null,
      type integer not null, queue integer not null, due integer not null,
      ivl integer not null, factor integer not null, reps integer not null,
      lapses integer not null, left integer not null, odue integer not null,
      odid integer not null, flags integer not null, data text not null
    );
    CREATE TABLE revlog (
      id integer primary key, cid integer not null, usn integer not null,
      ease integer not null, ivl integer not null, lastIvl integer not null,
      factor integer not null, time integer not null, type integer not null
    );
    CREATE TABLE graves (usn integer not null, oid integer not null, type integer not null);
    CREATE INDEX ix_notes_usn on notes (usn);
    CREATE INDEX ix_cards_usn on cards (usn);
    CREATE INDEX ix_cards_nid on cards (nid);
    CREATE INDEX ix_cards_sched on cards (did, queue, due);
    CREATE INDEX ix_revlog_usn on revlog (usn);
    CREATE INDEX ix_revlog_cid on revlog (cid);
  `);

  const models = {
    [modelId]: {
      id: String(modelId), name: 'Basic', type: 0, mod: now, usn: -1, sortf: 0, did: deckId,
      tmpls: [{
        name: 'Card 1', ord: 0,
        qfmt: '{{Front}}',
        afmt: '{{FrontSide}}<hr id=answer>{{Back}}',
        bqfmt: '', bafmt: '', did: null, bfont: '', bsize: 0,
      }],
      flds: [
        { name: 'Front', ord: 0, sticky: false, rtl: false, font: 'Arial', size: 20, media: [] },
        { name: 'Back',  ord: 1, sticky: false, rtl: false, font: 'Arial', size: 20, media: [] },
      ],
      css: '.card{font-family:arial;font-size:20px;text-align:center;color:black;background-color:white;}',
      latexPre: '', latexPost: '', latexsvg: false, req: [[0, 'any', [0]]],
    },
  };

  const decks = {
    '1': { id: 1, name: 'Default', conf: 1, usn: 0, collapsed: false, newToday: [0,0], revToday: [0,0], lrnToday: [0,0], timeToday: [0,0], dyn: 0, desc: '' },
    [String(deckId)]: { id: deckId, name: 'Anki TTS Deck', conf: 1, usn: 0, collapsed: false, newToday: [0,0], revToday: [0,0], lrnToday: [0,0], timeToday: [0,0], dyn: 0, desc: '' },
  };

  const dconf = { '1': { id: 1, name: 'Default', replayq: true, timer: 0, maxTaken: 60, usn: 0, mod: 0, autoplay: true, lapse: { leechFails: 8, delays: [10], minInt: 1, leechAction: 0, mult: 0 }, rev: { perDay: 200, ease4: 1.3, fuzz: 0.05, minSpace: 1, ivlFct: 1, maxIvl: 36500, bury: true, hardFactor: 1.2 }, new: { perDay: 20, delays: [1,10], separate: true, ints: [1,4,7], initialFactor: 2500, bury: true, order: 1 } } };

  const conf = { nextPos: 1, estTimes: true, activeDecks: [1], sortType: 'noteFld', timeLim: 0, sortBackwards: false, addToCur: true, curDeck: 1, newBury: true, newSpread: 0, dueCounts: true, curModel: String(modelId), collapseTime: 1200 };

  db.run('INSERT INTO col VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)', [
    1, now, now, now, 11, 0, -1, 0,
    JSON.stringify(conf), JSON.stringify(models), JSON.stringify(decks), JSON.stringify(dconf), '{}',
  ]);

  for (let i = 0; i < notes.length; i++) {
    const note = notes[i];
    const nid  = now * 100000 + i;
    const cid  = nid + 50000;
    const flds = `${note.question}\x1f${note.answer}`;
    const csum = fieldChecksum(note.question);

    db.run('INSERT INTO notes VALUES (?,?,?,?,?,?,?,?,?,?,?)', [
      nid, note.guid ?? randomGuid(), modelId, now, -1, note.tags ?? '', flds, 0, csum, 0, '',
    ]);
    db.run('INSERT INTO cards VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)', [
      cid, nid, deckId, 0, now, -1, 0, 0, i + 1, 0, 0, 0, 0, 0, 0, 0, 0, '',
    ]);
  }

  return db;
}

/** Anki uses the first 8 chars of the stripped sort field for the checksum. */
function fieldChecksum(str) {
  const s = str.replace(/<[^>]+>/g, '').slice(0, 8);
  let h = 0;
  for (let i = 0; i < s.length; i++) {
    h = (Math.imul(31, h) + s.charCodeAt(i)) | 0;
  }
  return h >>> 0;
}
