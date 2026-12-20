// Round 12 regression tests (re-reviewer playlist/judul):
//   Mayor: a DB old enough to have NO type column at all got every
//     existing playlist/folder filled with the ALTER default
//     'video', and content inference (''/NULL only) never saw them —
//     legacy title/thumbnail/muxing playlists and image/audio
//     folders were stranded as empty-looking video rows. ensureSchema
//     now records per table whether the type column was just added
//     and marks exactly the pre-existing rows '' (atomically with
//     the ALTER) so they become inference candidates. The ALTER
//     default stays 'video' — inserts after the migration rely on
//     it (create-playlist-from-folder inserts without type) and
//     keep 'video' whatever they later contain.
//   Minor: inference was one all-or-nothing transaction with a
//     silent catch — one broken content schema failed BOTH folder
//     and playlist inference with no log, every boot. Folder and
//     playlist now infer in separate transactions; a failure logs
//     once per side, never crashes boot, leaves that side ''/NULL
//     for retry next boot, and does not roll back the other side.
//
//   node scripts/test-round12-no-type-column.js
// ISOLATION: better-sqlite3 redirected to a temp DB (round 8-11
// pattern), pre-seeded BEFORE app boot so the migration itself is
// under test. Mixed per-table and broken-first-boot scenarios run
// as child processes of this file (R12_SCENARIO) with their own
// temp DBs, because the db handle is a per-process singleton.

const os = require('os');
const fs = require('fs');
const path = require('path');
const net = require('net');
const Module = require('module');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'awanstream-r12-'));
const TMP_DB = path.join(TMP_DIR, 'test.db');
const SCENARIO = process.env.R12_SCENARIO || 'main';

const origLoad = Module._load;
Module._load = function patchedLoad(request) {
  const mod = origLoad.apply(this, arguments);
  if (request === 'better-sqlite3') {
    const Real = mod;
    function PatchedDatabase(_file, opts) { return new Real(TMP_DB, opts); }
    Object.assign(PatchedDatabase, Real);
    PatchedDatabase.prototype = Real.prototype;
    return PatchedDatabase;
  }
  return mod;
};

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  if (cond) { passed++; console.log('  PASS  ' + name); }
  else { failed++; console.log('  FAIL  ' + name + (detail ? '  -> ' + detail : '')); }
}
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)); });
    srv.on('error', reject);
  });
}
// Capture console.error lines emitted while fn runs (inference logs).
function captureErrors(fn) {
  const lines = [];
  const orig = console.error;
  console.error = (...args) => { lines.push(args.map(String).join(' ')); };
  try { fn(); } finally { console.error = orig; }
  return lines;
}

// Seed helpers -------------------------------------------------------
let seq = 0;
function seedContentTables(seed, { brokenTitleTable = false } = {}) {
  seed.exec(`
    CREATE TABLE videos (id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL, filename TEXT NOT NULL,
      size_bytes INTEGER NOT NULL DEFAULT 0, duration_seconds REAL,
      status TEXT NOT NULL DEFAULT 'uploaded', folder_id INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE audio_tracks (id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL, filename TEXT NOT NULL,
      size_bytes INTEGER NOT NULL DEFAULT 0, duration_seconds REAL,
      status TEXT NOT NULL DEFAULT 'uploaded', folder_id INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE images (id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL, filename TEXT NOT NULL,
      size_bytes INTEGER NOT NULL DEFAULT 0, width INTEGER DEFAULT 0,
      height INTEGER DEFAULT 0, mime_type TEXT, folder_id INTEGER,
      status TEXT NOT NULL DEFAULT 'uploaded',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE playlist_items (id INTEGER PRIMARY KEY AUTOINCREMENT,
      playlist_id INTEGER NOT NULL, video_id INTEGER NOT NULL,
      position INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE playlist_audio_items (id INTEGER PRIMARY KEY AUTOINCREMENT,
      playlist_id INTEGER NOT NULL, audio_id INTEGER NOT NULL,
      position INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE playlist_thumbnail_items (id INTEGER PRIMARY KEY AUTOINCREMENT,
      playlist_id INTEGER NOT NULL, image_id INTEGER, custom_title TEXT,
      position INTEGER NOT NULL DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
  `);
  if (brokenTitleTable) {
    // Hand-built/wrong content schema: no playlist_id column.
    seed.exec(`CREATE TABLE playlist_title_items (id INTEGER PRIMARY KEY AUTOINCREMENT,
      wrong_column TEXT)`);
  } else {
    seed.exec(`CREATE TABLE playlist_title_items (id INTEGER PRIMARY KEY AUTOINCREMENT,
      playlist_id INTEGER NOT NULL, title TEXT NOT NULL,
      description TEXT DEFAULT '', tags TEXT DEFAULT '',
      position INTEGER NOT NULL DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP)`);
  }
}
function seedHelpers(seed) {
  const addVideo = (folderId) => Number(seed.prepare(
    "INSERT INTO videos (title, filename, status, folder_id) VALUES (?, ?, 'ready', ?)")
    .run('Vid R12 ' + (++seq), 'v' + seq + '.mp4', folderId).lastInsertRowid);
  const addAudio = (folderId) => Number(seed.prepare(
    "INSERT INTO audio_tracks (title, filename, status, folder_id) VALUES (?, ?, 'uploaded', ?)")
    .run('Aud R12 ' + (++seq), 'a' + seq + '.mp3', folderId).lastInsertRowid);
  const addImage = (folderId) => Number(seed.prepare(
    "INSERT INTO images (title, filename, status, folder_id) VALUES (?, ?, 'uploaded', ?)")
    .run('Img R12 ' + (++seq), 'i' + seq + '.jpg', folderId).lastInsertRowid);
  const V = addVideo(null); const A = addAudio(null); const I = addImage(null);
  return {
    addVideo, addAudio, addImage,
    folderContent: (folderId, kinds) => {
      for (const k of kinds) ({ v: addVideo, a: addAudio, i: addImage })[k](folderId);
    },
    playlistContent: (pl, kinds) => {
      for (const k of kinds) {
        if (k === 'v') seed.prepare(
          'INSERT INTO playlist_items (playlist_id, video_id, position) VALUES (?,?,1)').run(pl, V);
        else if (k === 'a') seed.prepare(
          'INSERT INTO playlist_audio_items (playlist_id, audio_id, position) VALUES (?,?,1)').run(pl, A);
        else if (k === 't') seed.prepare(
          "INSERT INTO playlist_title_items (playlist_id, title, position) VALUES (?,'Judul R12',1)").run(pl);
        else if (k === 'h') seed.prepare(
          'INSERT INTO playlist_thumbnail_items (playlist_id, image_id, position) VALUES (?,?,1)').run(pl, I);
      }
    },
  };
}
function expectedFolderType(kinds) {
  if (kinds.length === 0) return 'video';
  if (kinds.length === 1) return { v: 'video', a: 'audio', i: 'image' }[kinds[0]];
  return 'unknown';
}
function expectedPlaylistType(kinds) {
  const s = kinds.slice().sort().join('');
  if (s === '' || s === 'v') return 'video';
  if (s === 'a' || s === 'av') return 'muxing';
  if (s === 't') return 'title';
  if (s === 'h') return 'thumbnail';
  return 'unknown';
}
function subsets(items) {
  const out = [[]];
  for (const item of items) {
    const cur = out.slice();
    for (const s of cur) out.push([...s, item]);
  }
  return out;
}
async function boot() {
  const port = await freePort();
  process.env.PORT = String(port);
  process.env.SESSION_SECRET = 'test-secret-round12';
  process.env.NODE_ENV = 'test';
  require(path.join(ROOT, 'app.js'));
  const { db, ensureSchema } = require(path.join(ROOT, 'src', 'db'));
  check('DB handle points at temp file',
    path.resolve(db.name) === path.resolve(TMP_DB), db.name);
  return { db, ensureSchema, base: 'http://127.0.0.1:' + port };
}
const typeOf = (db, table, id) => {
  const r = db.prepare('SELECT type FROM ' + table + ' WHERE id=?').get(id);
  return r && r.type;
};

// Main scenario: BOTH tables without a type column -------------------
async function scenarioMain() {
  const Database = require('better-sqlite3');
  const seed = new Database('ignored-redirected-to-temp');
  // Pre-type-column schema: no type anywhere on playlists/folders.
  seed.exec(`
    CREATE TABLE playlists (id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL, loop_playlist INTEGER NOT NULL DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE folders (id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
  `);
  seedContentTables(seed);
  const h = seedHelpers(seed);
  const folderCases = [];
  for (const kinds of subsets(['v', 'a', 'i'])) {
    const label = 'no-type-column folder ' + (kinds.join('+') || 'empty')
      + ' -> ' + expectedFolderType(kinds);
    const id = Number(seed.prepare('INSERT INTO folders (name) VALUES (?)')
      .run('F R12 ' + (kinds.join('+') || 'empty')).lastInsertRowid);
    h.folderContent(id, kinds);
    folderCases.push([label, id, expectedFolderType(kinds)]);
  }
  const plCases = [];
  let titlePlId = null; let imageFolderId = null; let videoPlId = null;
  for (const kinds of subsets(['v', 'a', 't', 'h'])) {
    const label = 'no-type-column playlist ' + (kinds.join('+') || 'empty')
      + ' -> ' + expectedPlaylistType(kinds);
    const id = Number(seed.prepare('INSERT INTO playlists (name) VALUES (?)')
      .run('PL R12 ' + (kinds.join('+') || 'empty')).lastInsertRowid);
    h.playlistContent(id, kinds);
    plCases.push([label, id, expectedPlaylistType(kinds)]);
    if (kinds.join('') === 't') titlePlId = id;
    if (kinds.join('') === 'v') videoPlId = id;
  }
  imageFolderId = folderCases.find((c) => c[2] === 'image')[1];
  seed.close();

  const { db, ensureSchema, base } = await boot();
  console.log('\n[0] No type column at all: existing rows inferred from contents');
  for (const [label, id, expected] of folderCases) {
    check(label, typeOf(db, 'folders', id) === expected, String(typeOf(db, 'folders', id)));
  }
  for (const [label, id, expected] of plCases) {
    check(label, typeOf(db, 'playlists', id) === expected, String(typeOf(db, 'playlists', id)));
  }
  // Quarantined contents untouched.
  const mixedFolder = folderCases.find((c) => c[2] === 'unknown')[1];
  check('quarantined no-type-column folder contents intact',
    db.prepare('SELECT COUNT(*) c FROM videos WHERE folder_id=?').get(mixedFolder).c
    + db.prepare('SELECT COUNT(*) c FROM audio_tracks WHERE folder_id=?').get(mixedFolder).c >= 2);

  console.log('\n[1] Second boot idempotent; ALTER default stays video for new rows');
  const snapshot = () => JSON.stringify(
    db.prepare('SELECT id, type FROM playlists ORDER BY id').all()
      .concat(db.prepare('SELECT id, type FROM folders ORDER BY id').all()));
  const before = snapshot();
  const bootLogs = captureErrors(() => { ensureSchema(); ensureSchema(); });
  check('repeated ensureSchema changes nothing', snapshot() === before);
  check('no inference error logged on clean re-boot', bootLogs.length === 0,
    bootLogs.join(' | '));
  for (const table of ['playlists', 'folders']) {
    const col = db.prepare('PRAGMA table_info(' + table + ')').all()
      .find((c) => c.name === 'type');
    check(table + '.type default is still \'video\'',
      !!col && String(col.dflt_value).includes('video'), col && String(col.dflt_value));
  }
  // New rows after migration: default video, kept even with foreign
  // contents + another boot (they were never legacy candidates).
  const newPl = Number(db.prepare("INSERT INTO playlists (name) VALUES ('PL Baru R12')")
    .run().lastInsertRowid);
  check('new playlist after migration defaults to video',
    typeOf(db, 'playlists', newPl) === 'video', String(typeOf(db, 'playlists', newPl)));
  db.prepare("INSERT INTO playlist_title_items (playlist_id, title) VALUES (?, 'Judul Baru R12')")
    .run(newPl);
  const newFolder = Number(db.prepare("INSERT INTO folders (name) VALUES ('Folder Baru R12')")
    .run().lastInsertRowid);
  check('new folder after migration defaults to video',
    typeOf(db, 'folders', newFolder) === 'video', String(typeOf(db, 'folders', newFolder)));
  db.prepare("INSERT INTO images (title, filename, status, folder_id) VALUES ('Img Baru','baru.jpg','uploaded',?)")
    .run(newFolder);
  // Exact insert shape of create-playlist-from-folder (no type).
  const fromFolderPl = Number(db.prepare(
    'INSERT INTO playlists (name, loop_playlist, shuffle) VALUES (?, 1, 0)')
    .run('PL Dari Folder R12').lastInsertRowid);
  ensureSchema();
  check('new playlist with title contents stays video after re-boot',
    typeOf(db, 'playlists', newPl) === 'video', String(typeOf(db, 'playlists', newPl)));
  check('new folder with image contents stays video after re-boot',
    typeOf(db, 'folders', newFolder) === 'video', String(typeOf(db, 'folders', newFolder)));
  check('create-playlist-from-folder insert shape still yields video',
    typeOf(db, 'playlists', fromFolderPl) === 'video',
    String(typeOf(db, 'playlists', fromFolderPl)));
  // Already-inferred rows are not re-inferred when contents change.
  db.prepare("INSERT INTO playlist_title_items (playlist_id, title) VALUES (?, 'Judul Susulan R12')")
    .run(videoPlId);
  db.prepare("INSERT INTO audio_tracks (title, filename, status, folder_id) VALUES ('Aud Susulan','susulan.mp3','uploaded',?)")
    .run(imageFolderId);
  ensureSchema();
  check('inferred video playlist not re-inferred after title added',
    typeOf(db, 'playlists', videoPlId) === 'video', String(typeOf(db, 'playlists', videoPlId)));
  check('inferred image folder not flipped after audio added',
    typeOf(db, 'folders', imageFolderId) === 'image', String(typeOf(db, 'folders', imageFolderId)));

  console.log('\n[2] Inferred rows visible in their own lists');
  const bcrypt = require('bcryptjs');
  db.prepare('INSERT INTO users (username, password_hash) VALUES (?, ?)')
    .run('tester', bcrypt.hashSync('secret123', 10));
  const form = (pairs) => new URLSearchParams(pairs).toString();
  const cookiesOf = (r) => r.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  const loginPage = await fetch(base + '/login', { redirect: 'manual' });
  const loginHtml = await loginPage.text();
  const loginCookie = cookiesOf(loginPage);
  const loginCsrf = (/name="_csrf" value="([^"]+)"/.exec(loginHtml) || [])[1] || '';
  const loginRes = await fetch(base + '/login', {
    method: 'POST', redirect: 'manual',
    headers: { cookie: loginCookie, 'content-type': 'application/x-www-form-urlencoded' },
    body: form([['username', 'tester'], ['password', 'secret123'], ['_csrf', loginCsrf]]),
  });
  await loginRes.text();
  const cookie = cookiesOf(loginRes) || loginCookie;
  check('valid login works', loginRes.status === 302, String(loginRes.status));
  const get = async (p) => {
    const r = await fetch(base + p, { headers: { cookie }, redirect: 'manual' });
    return { status: r.status, text: await r.text() };
  };
  let page = await get('/playlists?type=title');
  const titleName = db.prepare('SELECT name FROM playlists WHERE id=?').get(titlePlId).name;
  check('inferred title playlist in title list',
    page.status === 200 && page.text.includes(titleName), 'status=' + page.status);
  page = await get('/images');
  const imageFolderName = db.prepare('SELECT name FROM folders WHERE id=?').get(imageFolderId).name;
  check('inferred image folder in image folder bar',
    page.status === 200 && page.text.includes(imageFolderName), 'status=' + page.status);

  console.log('\n[3] Broken playlist content schema does not fail folder inference');
  db.exec('DROP TABLE playlist_title_items');
  db.exec('CREATE TABLE playlist_title_items (id INTEGER PRIMARY KEY, wrong_column TEXT)');
  const lateImageFolder = Number(db.prepare(
    "INSERT INTO folders (name, type) VALUES ('Folder Gambar Telat R12','')").run().lastInsertRowid);
  db.prepare("INSERT INTO images (title, filename, status, folder_id) VALUES ('Img Telat','telat.jpg','uploaded',?)")
    .run(lateImageFolder);
  const latePlEmpty = Number(db.prepare(
    "INSERT INTO playlists (name, type) VALUES ('PL Telat Kosong R12','')").run().lastInsertRowid);
  const latePlVideo = Number(db.prepare(
    "INSERT INTO playlists (name, type) VALUES ('PL Telat Video R12','')").run().lastInsertRowid);
  const anyVideo = db.prepare('SELECT id FROM videos LIMIT 1').get().id;
  db.prepare('INSERT INTO playlist_items (playlist_id, video_id, position) VALUES (?,?,1)')
    .run(latePlVideo, anyVideo);
  let logs = captureErrors(() => ensureSchema()); // must not throw
  check('folder inferred despite broken playlist_title_items',
    typeOf(db, 'folders', lateImageFolder) === 'image',
    String(typeOf(db, 'folders', lateImageFolder)));
  check('playlist side rolled back whole (empty + video stay \'\')',
    typeOf(db, 'playlists', latePlEmpty) === '' && typeOf(db, 'playlists', latePlVideo) === '',
    String(typeOf(db, 'playlists', latePlEmpty)) + '/' + String(typeOf(db, 'playlists', latePlVideo)));
  check('exactly one clear playlist inference error logged',
    logs.filter((l) => /Inferensi tipe playlist/.test(l)).length === 1
    && logs.filter((l) => /Inferensi tipe folder/.test(l)).length === 0,
    logs.join(' | '));
  // Fix the schema: next boot retries and heals the playlist side.
  db.exec('DROP TABLE playlist_title_items');
  db.exec(`CREATE TABLE playlist_title_items (id INTEGER PRIMARY KEY AUTOINCREMENT,
    playlist_id INTEGER NOT NULL, title TEXT NOT NULL, description TEXT DEFAULT '',
    tags TEXT DEFAULT '', position INTEGER NOT NULL DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP)`);
  logs = captureErrors(() => ensureSchema());
  check('playlist inference retried and healed after schema fix',
    typeOf(db, 'playlists', latePlEmpty) === 'video'
    && typeOf(db, 'playlists', latePlVideo) === 'video',
    String(typeOf(db, 'playlists', latePlEmpty)) + '/' + String(typeOf(db, 'playlists', latePlVideo)));
  check('no inference error logged after fix', logs.length === 0, logs.join(' | '));

  console.log('\n[4] Failing folder inference does not fail playlist inference');
  // Simulate a folder-side failure mid-transaction (abort on update).
  db.exec(`CREATE TRIGGER r12_folder_boom BEFORE UPDATE OF type ON folders
    BEGIN SELECT RAISE(ABORT, 'r12 folder inference boom'); END`);
  const lateAudioFolder = Number(db.prepare(
    "INSERT INTO folders (name, type) VALUES ('Folder Audio Telat R12','')").run().lastInsertRowid);
  db.prepare("INSERT INTO audio_tracks (title, filename, status, folder_id) VALUES ('Aud Telat','telat.mp3','uploaded',?)")
    .run(lateAudioFolder);
  const lateTitlePl = Number(db.prepare(
    "INSERT INTO playlists (name, type) VALUES ('PL Judul Telat R12','')").run().lastInsertRowid);
  db.prepare("INSERT INTO playlist_title_items (playlist_id, title) VALUES (?, 'Judul Telat R12')")
    .run(lateTitlePl);
  logs = captureErrors(() => ensureSchema()); // must not throw
  check('playlist inferred despite folder inference failure',
    typeOf(db, 'playlists', lateTitlePl) === 'title', String(typeOf(db, 'playlists', lateTitlePl)));
  check('folder side rolled back (stays \'\')',
    typeOf(db, 'folders', lateAudioFolder) === '', String(typeOf(db, 'folders', lateAudioFolder)));
  check('exactly one clear folder inference error logged',
    logs.filter((l) => /Inferensi tipe folder/.test(l)).length === 1
    && logs.filter((l) => /Inferensi tipe playlist/.test(l)).length === 0,
    logs.join(' | '));
  db.exec('DROP TRIGGER r12_folder_boom');
  logs = captureErrors(() => ensureSchema());
  check('folder inference retried and healed after failure removed',
    typeOf(db, 'folders', lateAudioFolder) === 'audio',
    String(typeOf(db, 'folders', lateAudioFolder)));
  check('no inference error logged after folder fix', logs.length === 0, logs.join(' | '));

  console.log('\n[5] Mixed per-table + broken-first-boot child scenarios');
  for (const scenario of ['folders-typed', 'playlists-typed', 'broken-first-boot']) {
    const child = spawnSync(process.execPath, [__filename], {
      env: { ...process.env, R12_SCENARIO: scenario },
      encoding: 'utf8', timeout: 120000,
    });
    const out = (child.stdout || '') + (child.stderr || '');
    for (const line of out.split('\n')) {
      if (line.trim()) console.log('  [' + scenario + '] ' + line);
    }
    check('child scenario ' + scenario + ' passes',
      child.status === 0 && /RESULT: \d+ passed, 0 failed/.test(out),
      'status=' + child.status);
  }
}

// Child: folders HAVE type (known/banana/''/NULL), playlists do NOT.
async function scenarioFoldersTyped() {
  const Database = require('better-sqlite3');
  const seed = new Database('ignored-redirected-to-temp');
  seed.exec(`
    CREATE TABLE playlists (id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL, loop_playlist INTEGER NOT NULL DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE folders (id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL, type TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
  `);
  seedContentTables(seed);
  const h = seedHelpers(seed);
  const folderCases = [];
  const folderCase = (label, type, kinds, expected) => {
    const id = Number(seed.prepare('INSERT INTO folders (name, type) VALUES (?, ?)')
      .run('F R12 ' + label, type).lastInsertRowid);
    h.folderContent(id, kinds);
    folderCases.push([label, id, expected]);
  };
  folderCase('typed folder banana + audio stays banana', 'banana', ['a'], 'banana');
  folderCase('typed folder video + image stays video', 'video', ['i'], 'video');
  folderCase('typed folder audio + video stays audio', 'audio', ['v'], 'audio');
  folderCase('typed folder image + audio stays image', 'image', ['a'], 'image');
  folderCase('typed folder unknown + audio stays unknown', 'unknown', ['a'], 'unknown');
  folderCase("typed folder '' + image -> image", '', ['i'], 'image');
  folderCase('typed folder NULL + audio -> audio', null, ['a'], 'audio');
  folderCase("typed folder '' mixed -> unknown", '', ['v', 'a'], 'unknown');
  const plCases = [];
  for (const kinds of [[], ['v'], ['a'], ['v', 'a'], ['t'], ['h'], ['v', 't'], ['t', 'h']]) {
    const id = Number(seed.prepare('INSERT INTO playlists (name) VALUES (?)')
      .run('PL R12 ' + (kinds.join('+') || 'empty')).lastInsertRowid);
    h.playlistContent(id, kinds);
    plCases.push(['no-type-column playlist ' + (kinds.join('+') || 'empty')
      + ' -> ' + expectedPlaylistType(kinds), id, expectedPlaylistType(kinds)]);
  }
  seed.close();
  const { db, ensureSchema } = await boot();
  for (const [label, id, expected] of folderCases) {
    check(label, typeOf(db, 'folders', id) === expected, String(typeOf(db, 'folders', id)));
  }
  for (const [label, id, expected] of plCases) {
    check(label, typeOf(db, 'playlists', id) === expected, String(typeOf(db, 'playlists', id)));
  }
  const snap = JSON.stringify(db.prepare('SELECT id,type FROM playlists ORDER BY id').all()
    .concat(db.prepare('SELECT id,type FROM folders ORDER BY id').all()));
  ensureSchema();
  check('folders-typed re-boot idempotent',
    JSON.stringify(db.prepare('SELECT id,type FROM playlists ORDER BY id').all()
      .concat(db.prepare('SELECT id,type FROM folders ORDER BY id').all())) === snap);
}

// Child: playlists HAVE type (known/banana/''/NULL), folders do NOT.
async function scenarioPlaylistsTyped() {
  const Database = require('better-sqlite3');
  const seed = new Database('ignored-redirected-to-temp');
  seed.exec(`
    CREATE TABLE playlists (id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL, loop_playlist INTEGER NOT NULL DEFAULT 1,
      shuffle INTEGER NOT NULL DEFAULT 0, type TEXT,
      user_id INTEGER DEFAULT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE folders (id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
  `);
  seedContentTables(seed);
  const h = seedHelpers(seed);
  const plCases = [];
  const plCase = (label, type, kinds, expected) => {
    const id = Number(seed.prepare('INSERT INTO playlists (name, type) VALUES (?, ?)')
      .run('PL R12 ' + label, type).lastInsertRowid);
    h.playlistContent(id, kinds);
    plCases.push([label, id, expected]);
  };
  plCase('typed playlist banana + all stays banana', 'banana', ['v', 'a', 't', 'h'], 'banana');
  plCase('typed playlist video + title stays video', 'video', ['t'], 'video');
  plCase('typed playlist title + video stays title', 'title', ['v', 't'], 'title');
  plCase('typed playlist unknown + title stays unknown', 'unknown', ['t'], 'unknown');
  plCase("typed playlist '' + title -> title", '', ['t'], 'title');
  plCase('typed playlist NULL + audio -> muxing', null, ['a'], 'muxing');
  const folderCases = [];
  for (const kinds of [[], ['v'], ['a'], ['i'], ['v', 'a'], ['a', 'i']]) {
    const id = Number(seed.prepare('INSERT INTO folders (name) VALUES (?)')
      .run('F R12 ' + (kinds.join('+') || 'empty')).lastInsertRowid);
    h.folderContent(id, kinds);
    folderCases.push(['no-type-column folder ' + (kinds.join('+') || 'empty')
      + ' -> ' + expectedFolderType(kinds), id, expectedFolderType(kinds)]);
  }
  seed.close();
  const { db, ensureSchema } = await boot();
  for (const [label, id, expected] of plCases) {
    check(label, typeOf(db, 'playlists', id) === expected, String(typeOf(db, 'playlists', id)));
  }
  for (const [label, id, expected] of folderCases) {
    check(label, typeOf(db, 'folders', id) === expected, String(typeOf(db, 'folders', id)));
  }
  const snap = JSON.stringify(db.prepare('SELECT id,type FROM playlists ORDER BY id').all()
    .concat(db.prepare('SELECT id,type FROM folders ORDER BY id').all()));
  ensureSchema();
  check('playlists-typed re-boot idempotent',
    JSON.stringify(db.prepare('SELECT id,type FROM playlists ORDER BY id').all()
      .concat(db.prepare('SELECT id,type FROM folders ORDER BY id').all())) === snap);
}

// Child: no type column AND broken playlist content schema at first
// boot — folder still inferred, playlist rows stay '' (not stranded
// 'video'), error logged once, healed on next boot after fix.
async function scenarioBrokenFirstBoot() {
  const Database = require('better-sqlite3');
  const seed = new Database('ignored-redirected-to-temp');
  seed.exec(`
    CREATE TABLE playlists (id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL, loop_playlist INTEGER NOT NULL DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE folders (id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
  `);
  seedContentTables(seed, { brokenTitleTable: true });
  const h = seedHelpers(seed);
  const imageFolder = Number(seed.prepare('INSERT INTO folders (name) VALUES (?)')
    .run('F Gambar R12').lastInsertRowid);
  h.folderContent(imageFolder, ['i']);
  const audioFolder = Number(seed.prepare('INSERT INTO folders (name) VALUES (?)')
    .run('F Audio R12').lastInsertRowid);
  h.folderContent(audioFolder, ['a']);
  const pl = Number(seed.prepare('INSERT INTO playlists (name) VALUES (?)')
    .run('PL Judul R12').lastInsertRowid);
  seed.close();

  let booted = null;
  const bootLogs = [];
  const origError = console.error;
  console.error = (...args) => { bootLogs.push(args.map(String).join(' ')); };
  try { booted = await boot(); } finally { console.error = origError; }
  const { db, ensureSchema } = booted;
  check('boot survives broken content schema (no crash)', !!db);
  check('folder inferred at first boot despite broken playlist schema',
    typeOf(db, 'folders', imageFolder) === 'image'
    && typeOf(db, 'folders', audioFolder) === 'audio',
    String(typeOf(db, 'folders', imageFolder)) + '/' + String(typeOf(db, 'folders', audioFolder)));
  check("no-type-column playlist stays '' for retry, not stranded video",
    typeOf(db, 'playlists', pl) === '', String(typeOf(db, 'playlists', pl)));
  check('exactly one playlist inference error logged at boot',
    bootLogs.filter((l) => /Inferensi tipe playlist/.test(l)).length === 1
    && bootLogs.filter((l) => /Inferensi tipe folder/.test(l)).length === 0,
    bootLogs.join(' | '));
  db.exec('DROP TABLE playlist_title_items');
  db.exec(`CREATE TABLE playlist_title_items (id INTEGER PRIMARY KEY AUTOINCREMENT,
    playlist_id INTEGER NOT NULL, title TEXT NOT NULL, description TEXT DEFAULT '',
    tags TEXT DEFAULT '', position INTEGER NOT NULL DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP)`);
  db.prepare("INSERT INTO playlist_title_items (playlist_id, title) VALUES (?, 'Judul R12')").run(pl);
  const logs = captureErrors(() => ensureSchema());
  check('playlist healed to title on next boot after schema fix',
    typeOf(db, 'playlists', pl) === 'title', String(typeOf(db, 'playlists', pl)));
  check('no inference error logged after fix', logs.length === 0, logs.join(' | '));
}

async function main() {
  if (SCENARIO === 'folders-typed') return scenarioFoldersTyped();
  if (SCENARIO === 'playlists-typed') return scenarioPlaylistsTyped();
  if (SCENARIO === 'broken-first-boot') return scenarioBrokenFirstBoot();
  return scenarioMain();
}

main().then(() => finish(), (e) => { console.error('TEST CRASH:', e); failed++; finish(); });

function finish() {
  console.log('\nRESULT: ' + passed + ' passed, ' + failed + ' failed');
  try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch (_) {}
  process.exit(failed ? 1 : 0);
}
