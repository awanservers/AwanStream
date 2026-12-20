// Round 13 regression tests (re-reviewer playlist/judul):
//   Mayor: migration column checks were case-sensitive while SQLite
//     identifiers are not — a legacy schema declaring Type/TYPE/
//     Shuffle made boot crash with "duplicate column name". Every
//     PRAGMA column list is now lowercased before includes(), and
//     ALTER / type-marking failures log the table.column (a
//     BEFORE UPDATE RAISE(ABORT) trigger on a type-less table
//     crashed boot with no migration log at all; since round 17
//     boot continues with the failure logged, never silently).
//   Minor: CREATE TABLE IF NOT EXISTS adds no columns to existing
//     tables — playlist_items without position (or playlists
//     without name/loop_playlist/created_at) inferred fine, then
//     GET /playlists 500ed. Missing content/base columns are now
//     added with safe defaults, EXCEPT playlist_id, which keeps
//     the round-12 log-and-retry behaviour.
//   Minor: orphan playlist_items/title_items (playlist_id=1) and
//     orphan folder_id rows were silently inherited by the first
//     new playlist/folder reusing that id. Boot now advances
//     sqlite_sequence past orphan ids (or quarantines references
//     to negative ids on non-AUTOINCREMENT schemas), logs it, and
//     never deletes the orphan data.
//
//   node scripts/test-round13-legacy-schema-orphans.js
// ISOLATION: better-sqlite3 redirected to a temp DB, pre-seeded
// BEFORE app boot; scenarios run as child processes of this file
// (R13_SCENARIO) because the db handle is a per-process singleton.

const os = require('os');
const fs = require('fs');
const path = require('path');
const net = require('net');
const Module = require('module');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'awanstream-r13-'));
const TMP_DB = path.join(TMP_DIR, 'test.db');
const SCENARIO = process.env.R13_SCENARIO || 'main';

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
function captureErrors(fn) {
  const lines = [];
  const orig = console.error;
  console.error = (...args) => { lines.push(args.map(String).join(' ')); };
  try { fn(); } finally { console.error = orig; }
  return lines;
}
const colsOf = (db, table) => db.prepare('PRAGMA table_info(' + table + ')')
  .all().map((c) => String(c.name).toLowerCase());
const typeOf = (db, table, id) => {
  const r = db.prepare('SELECT type FROM ' + table + ' WHERE id=?').get(id);
  return r && r.type;
};

async function boot(capture) {
  const port = await freePort();
  process.env.PORT = String(port);
  process.env.SESSION_SECRET = 'test-secret-round13';
  process.env.NODE_ENV = 'test';
  const logs = [];
  const orig = console.error;
  if (capture) console.error = (...args) => { logs.push(args.map(String).join(' ')); };
  try {
    require(path.join(ROOT, 'app.js'));
  } finally {
    if (capture) console.error = orig;
  }
  const { db, ensureSchema } = require(path.join(ROOT, 'src', 'db'));
  check('DB handle points at temp file',
    path.resolve(db.name) === path.resolve(TMP_DB), db.name);
  return { db, ensureSchema, base: 'http://127.0.0.1:' + port, logs };
}

async function loginGet(db, base) {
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
  check('valid login works', loginRes.status === 302, String(loginRes.status));
  const cookie = cookiesOf(loginRes) || loginCookie;
  return async (p) => {
    const r = await fetch(base + p, { headers: { cookie }, redirect: 'manual' });
    return { status: r.status, text: await r.text() };
  };
}

function seedAssets(seed) {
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
    INSERT INTO videos (title, filename) VALUES ('Vid R13', 'v13.mp4');
    INSERT INTO audio_tracks (title, filename) VALUES ('Aud R13', 'a13.mp3');
    INSERT INTO images (title, filename) VALUES ('Img R13', 'i13.jpg');
  `);
}
function seedContent(seed) {
  seed.exec(`
    CREATE TABLE playlist_items (id INTEGER PRIMARY KEY AUTOINCREMENT,
      playlist_id INTEGER NOT NULL, video_id INTEGER NOT NULL,
      position INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE playlist_audio_items (id INTEGER PRIMARY KEY AUTOINCREMENT,
      playlist_id INTEGER NOT NULL, audio_id INTEGER NOT NULL,
      position INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE playlist_title_items (id INTEGER PRIMARY KEY AUTOINCREMENT,
      playlist_id INTEGER NOT NULL, title TEXT NOT NULL,
      description TEXT DEFAULT '', tags TEXT DEFAULT '',
      position INTEGER NOT NULL DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE playlist_thumbnail_items (id INTEGER PRIMARY KEY AUTOINCREMENT,
      playlist_id INTEGER NOT NULL, image_id INTEGER, custom_title TEXT,
      position INTEGER NOT NULL DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
  `);
}

// Main: case-variant columns everywhere ------------------------------
async function scenarioMain() {
  const Database = require('better-sqlite3');
  const seed = new Database('ignored-redirected-to-temp');
  seed.exec(`
    CREATE TABLE playlists (id INTEGER PRIMARY KEY AUTOINCREMENT,
      Name TEXT NOT NULL, Loop_Playlist INTEGER NOT NULL DEFAULT 1,
      Shuffle INTEGER NOT NULL DEFAULT 0, Type TEXT,
      User_Id INTEGER DEFAULT NULL, Created_At DATETIME DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE folders (id INTEGER PRIMARY KEY AUTOINCREMENT,
      NAME TEXT NOT NULL, TYPE TEXT, Created_At DATETIME DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE videos (id INTEGER PRIMARY KEY AUTOINCREMENT,
      Title TEXT NOT NULL, Filename TEXT NOT NULL,
      Size_Bytes INTEGER NOT NULL DEFAULT 0, Duration_Seconds REAL,
      STATUS TEXT, Folder_ID INTEGER, Created_At DATETIME);
    CREATE TABLE audio_tracks (id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL, filename TEXT NOT NULL,
      size_bytes INTEGER NOT NULL DEFAULT 0, duration_seconds REAL,
      status TEXT NOT NULL DEFAULT 'uploaded', FOLDER_ID INTEGER,
      created_at DATETIME, AI_ANALYSIS TEXT);
    CREATE TABLE images (id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL, filename TEXT NOT NULL,
      size_bytes INTEGER NOT NULL DEFAULT 0, Width INTEGER DEFAULT 0,
      Height INTEGER DEFAULT 0, Mime_Type TEXT, Folder_Id INTEGER,
      STATUS TEXT, Last_Error TEXT, Created_At DATETIME);
    CREATE TABLE playlist_items (id INTEGER PRIMARY KEY AUTOINCREMENT,
      Playlist_Id INTEGER NOT NULL, Video_Id INTEGER NOT NULL,
      POSITION INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE playlist_audio_items (id INTEGER PRIMARY KEY AUTOINCREMENT,
      PLAYLIST_ID INTEGER NOT NULL, Audio_ID INTEGER NOT NULL,
      Position INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE playlist_title_items (id INTEGER PRIMARY KEY AUTOINCREMENT,
      Playlist_ID INTEGER NOT NULL, TITLE TEXT NOT NULL,
      Description TEXT DEFAULT '', TAGS TEXT DEFAULT '',
      position INTEGER NOT NULL DEFAULT 0, Created_At DATETIME);
    CREATE TABLE playlist_thumbnail_items (id INTEGER PRIMARY KEY AUTOINCREMENT,
      playlist_id INTEGER NOT NULL, IMAGE_ID INTEGER, Custom_Title TEXT,
      Position INTEGER NOT NULL DEFAULT 0, created_at DATETIME);
    CREATE TABLE schedules (id INTEGER PRIMARY KEY AUTOINCREMENT,
      stream_id INTEGER NOT NULL, start_at DATETIME NOT NULL, stop_at DATETIME,
      status TEXT NOT NULL DEFAULT 'pending', last_error TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP, PAUSED INTEGER);
    CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL,
      SESSION_VERSION INTEGER, Last_Login_At DATETIME);
    CREATE TABLE youtube_accounts (id INTEGER PRIMARY KEY AUTOINCREMENT,
      channel_id TEXT, refresh_token TEXT NOT NULL, THUMBNAIL_URL TEXT);
    CREATE TABLE streams (id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL, video_id INTEGER NOT NULL, platform TEXT NOT NULL,
      rtmp_url TEXT NOT NULL, stream_key TEXT NOT NULL, Playlist_ID INTEGER,
      PLAYLIST_SHUFFLE INTEGER, loop_video INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'idle', started_at DATETIME,
      stopped_at DATETIME, last_error TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
    INSERT INTO videos (Title, Filename, STATUS) VALUES ('Vid R13', 'v13.mp4', 'ready');
    INSERT INTO audio_tracks (title, filename) VALUES ('Aud R13', 'a13.mp3');
    INSERT INTO images (title, filename) VALUES ('Img R13', 'i13.jpg');
  `);
  const titlePl = Number(seed.prepare(
    "INSERT INTO playlists (Name, Shuffle, Type) VALUES ('PL Judul Case R13', 1, '')")
    .run().lastInsertRowid);
  seed.prepare("INSERT INTO playlist_title_items (Playlist_ID, TITLE) VALUES (?, 'Judul Case R13')")
    .run(titlePl);
  const bananaPl = Number(seed.prepare(
    "INSERT INTO playlists (Name, Type) VALUES ('PL Banana Case R13', 'banana')")
    .run().lastInsertRowid);
  const imageFolder = Number(seed.prepare(
    "INSERT INTO folders (NAME, TYPE) VALUES ('Folder Gambar Case R13', '')")
    .run().lastInsertRowid);
  seed.prepare('UPDATE images SET Folder_Id=? WHERE id=1').run(imageFolder);
  const audioFolder = Number(seed.prepare(
    "INSERT INTO folders (NAME, TYPE) VALUES ('Folder Audio Case R13', 'audio')")
    .run().lastInsertRowid);
  seed.close();

  const { db, ensureSchema, base } = await boot();
  console.log('\n[0] Case-variant columns: boot survives, no duplicate columns');
  for (const table of ['playlists', 'folders', 'videos', 'audio_tracks', 'images',
    'playlist_items', 'playlist_audio_items', 'playlist_title_items',
    'playlist_thumbnail_items', 'schedules', 'users', 'youtube_accounts', 'streams']) {
    const cols = colsOf(db, table);
    check(table + ' has no duplicate (case-insensitive) columns',
      new Set(cols).size === cols.length, cols.join(','));
  }
  check("playlists Type='' inferred to title", typeOf(db, 'playlists', titlePl) === 'title',
    String(typeOf(db, 'playlists', titlePl)));
  check('playlists Type=banana untouched', typeOf(db, 'playlists', bananaPl) === 'banana');
  check('Shuffle=1 preserved',
    db.prepare('SELECT shuffle FROM playlists WHERE id=?').get(titlePl).shuffle === 1);
  check("folders TYPE='' inferred to image", typeOf(db, 'folders', imageFolder) === 'image',
    String(typeOf(db, 'folders', imageFolder)));
  check('folders TYPE=audio untouched', typeOf(db, 'folders', audioFolder) === 'audio');
  check('AI_ANALYSIS legacy column dropped',
    !colsOf(db, 'audio_tracks').includes('ai_analysis'));
  const logs = captureErrors(() => { ensureSchema(); ensureSchema(); });
  check('re-boot clean, no migration/inference/orphan logs', logs.length === 0,
    logs.join(' | '));
  const get = await loginGet(db, base);
  let page = await get('/playlists?type=title');
  check('GET /playlists?type=title 200 with case-variant schema',
    page.status === 200 && page.text.includes('PL Judul Case R13'),
    'status=' + page.status);
  page = await get('/playlists');
  check('GET /playlists 200 with case-variant schema', page.status === 200,
    'status=' + page.status);

  console.log('\n[1] Child scenarios');
  for (const scenario of ['missing-columns', 'orphans', 'orphans-no-autoincrement',
    'trigger-playlists', 'trigger-folders']) {
    const child = spawnSync(process.execPath, [__filename], {
      env: { ...process.env, R13_SCENARIO: scenario },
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

// Missing base/content columns ---------------------------------------
async function scenarioMissingColumns() {
  const Database = require('better-sqlite3');
  const seed = new Database('ignored-redirected-to-temp');
  // Bare tables: no name/loop_playlist/created_at/type on playlists,
  // no name/created_at/type on folders, content tables with only
  // id + playlist_id (no position/video_id/audio_id/title/...).
  seed.exec(`
    CREATE TABLE playlists (id INTEGER PRIMARY KEY AUTOINCREMENT);
    CREATE TABLE folders (id INTEGER PRIMARY KEY AUTOINCREMENT);
    CREATE TABLE playlist_items (id INTEGER PRIMARY KEY AUTOINCREMENT,
      playlist_id INTEGER NOT NULL);
    CREATE TABLE playlist_audio_items (id INTEGER PRIMARY KEY AUTOINCREMENT,
      playlist_id INTEGER NOT NULL);
    CREATE TABLE playlist_title_items (id INTEGER PRIMARY KEY AUTOINCREMENT,
      playlist_id INTEGER NOT NULL);
    CREATE TABLE playlist_thumbnail_items (id INTEGER PRIMARY KEY AUTOINCREMENT,
      playlist_id INTEGER NOT NULL);
  `);
  seedAssets(seed);
  const titlePl = Number(seed.prepare('INSERT INTO playlists DEFAULT VALUES')
    .run().lastInsertRowid);
  seed.prepare('INSERT INTO playlist_title_items (playlist_id) VALUES (?)').run(titlePl);
  const videoPl = Number(seed.prepare('INSERT INTO playlists DEFAULT VALUES')
    .run().lastInsertRowid);
  seed.prepare('INSERT INTO playlist_items (playlist_id) VALUES (?)').run(videoPl);
  const thumbPl = Number(seed.prepare('INSERT INTO playlists DEFAULT VALUES')
    .run().lastInsertRowid);
  seed.prepare('INSERT INTO playlist_thumbnail_items (playlist_id) VALUES (?)').run(thumbPl);
  const imageFolder = Number(seed.prepare('INSERT INTO folders DEFAULT VALUES')
    .run().lastInsertRowid);
  seed.prepare('UPDATE images SET folder_id=? WHERE id=1').run(imageFolder);
  seed.close();

  const { db, ensureSchema, base } = await boot();
  const pcols = colsOf(db, 'playlists');
  check('playlists base columns added',
    ['name', 'loop_playlist', 'created_at', 'shuffle', 'type', 'user_id']
      .every((c) => pcols.includes(c)), pcols.join(','));
  const fcols = colsOf(db, 'folders');
  check('folders base columns added',
    ['name', 'created_at', 'type'].every((c) => fcols.includes(c)), fcols.join(','));
  check('playlist_items video_id+position added',
    ['video_id', 'position'].every((c) => colsOf(db, 'playlist_items').includes(c)));
  check('playlist_audio_items audio_id+position added',
    ['audio_id', 'position'].every((c) => colsOf(db, 'playlist_audio_items').includes(c)));
  check('playlist_title_items title/description/tags/position/created_at added',
    ['title', 'description', 'tags', 'position', 'created_at']
      .every((c) => colsOf(db, 'playlist_title_items').includes(c)));
  check('playlist_thumbnail_items image_id/custom_title/position/created_at added',
    ['image_id', 'custom_title', 'position', 'created_at']
      .every((c) => colsOf(db, 'playlist_thumbnail_items').includes(c)));
  const row = db.prepare('SELECT * FROM playlists WHERE id=?').get(titlePl);
  check('existing playlist row safe defaults (name=\'\', loop=1, created_at NULL)',
    row.name === '' && row.loop_playlist === 1 && row.created_at === null,
    JSON.stringify(row));
  check('title playlist inferred despite bare schema',
    typeOf(db, 'playlists', titlePl) === 'title', String(typeOf(db, 'playlists', titlePl)));
  check('video playlist inferred despite missing position',
    typeOf(db, 'playlists', videoPl) === 'video', String(typeOf(db, 'playlists', videoPl)));
  check('thumbnail playlist inferred despite bare schema',
    typeOf(db, 'playlists', thumbPl) === 'thumbnail',
    String(typeOf(db, 'playlists', thumbPl)));
  check('image folder inferred despite bare schema',
    typeOf(db, 'folders', imageFolder) === 'image',
    String(typeOf(db, 'folders', imageFolder)));
  check('content defaults applied (position=0, title=\'\')',
    db.prepare('SELECT position FROM playlist_items WHERE playlist_id=?')
      .get(videoPl).position === 0
    && db.prepare('SELECT title, position FROM playlist_title_items WHERE playlist_id=?')
      .get(titlePl).title === '');
  const logs = captureErrors(() => ensureSchema());
  check('re-boot clean after column guards', logs.length === 0, logs.join(' | '));

  const get = await loginGet(db, base);
  for (const p of ['/playlists', '/playlists?type=title',
    '/playlists?type=title&group_id=' + titlePl,
    '/playlists?type=thumbnail&group_id=' + thumbPl, '/images']) {
    const page = await get(p);
    check('GET ' + p + ' 200 (was 500 on missing columns)', page.status === 200,
      'status=' + page.status);
  }

  // playlist_id missing keeps round-12 log+retry, never auto-added.
  db.exec('DROP TABLE playlist_title_items');
  db.exec('CREATE TABLE playlist_title_items (id INTEGER PRIMARY KEY, wrong_column TEXT)');
  const latePl = Number(db.prepare(
    "INSERT INTO playlists (name, type) VALUES ('PL Telat R13','')").run().lastInsertRowid);
  const lateLogs = captureErrors(() => ensureSchema());
  check('playlist_id NOT auto-added to broken content table',
    !colsOf(db, 'playlist_title_items').includes('playlist_id'));
  check("broken side stays '' for retry + inference error logged",
    typeOf(db, 'playlists', latePl) === ''
    && lateLogs.filter((l) => /Inferensi tipe playlist/.test(l)).length === 1,
    String(typeOf(db, 'playlists', latePl)) + ' / ' + lateLogs.join(' | '));
}

// Orphans with AUTOINCREMENT targets ---------------------------------
async function scenarioOrphans() {
  const Database = require('better-sqlite3');
  const seed = new Database('ignored-redirected-to-temp');
  seedAssets(seed);
  seedContent(seed);
  // No playlists/folders tables at all: boot creates them empty,
  // while items/assets already reference ids 1, 7 and 1, 9.
  seed.exec(`
    INSERT INTO playlist_items (playlist_id, video_id, position) VALUES (1, 1, 1);
    INSERT INTO playlist_audio_items (playlist_id, audio_id, position) VALUES (1, 1, 1);
    INSERT INTO playlist_title_items (playlist_id, title, position)
      VALUES (1, 'Judul Yatim R13', 1), (7, 'Judul Yatim Tujuh R13', 1);
    INSERT INTO playlist_thumbnail_items (playlist_id, image_id, position) VALUES (1, 1, 1);
    UPDATE videos SET folder_id=1 WHERE id=1;
    UPDATE audio_tracks SET folder_id=1 WHERE id=1;
    UPDATE images SET folder_id=9 WHERE id=1;
  `);
  seed.close();

  const { db, ensureSchema, base, logs } = await boot(true);
  check('orphan playlist references logged at boot',
    logs.some((l) => /Referensi yatim/.test(l) && /playlists/.test(l)
      && /sqlite_sequence/.test(l)), logs.join(' | '));
  check('orphan folder references logged at boot',
    logs.some((l) => /Referensi yatim/.test(l) && /folders/.test(l)),
    logs.join(' | '));
  const newPl = Number(db.prepare(
    "INSERT INTO playlists (name, type) VALUES ('PL Baru R13', 'video')")
    .run().lastInsertRowid);
  check('first new playlist id skips orphan ids 1 and 7', newPl > 7, 'id=' + newPl);
  check('new playlist inherits no orphan items',
    db.prepare('SELECT COUNT(*) c FROM playlist_items WHERE playlist_id=?').get(newPl).c === 0
    && db.prepare('SELECT COUNT(*) c FROM playlist_title_items WHERE playlist_id=?')
      .get(newPl).c === 0);
  const newFolder = Number(db.prepare(
    "INSERT INTO folders (name, type) VALUES ('Folder Baru R13', 'video')")
    .run().lastInsertRowid);
  check('first new folder id skips orphan ids 1 and 9', newFolder > 9, 'id=' + newFolder);
  check('new folder inherits no orphan assets',
    db.prepare('SELECT COUNT(*) c FROM videos WHERE folder_id=?').get(newFolder).c === 0
    && db.prepare('SELECT COUNT(*) c FROM images WHERE folder_id=?').get(newFolder).c === 0);
  check('orphan data preserved, not deleted',
    db.prepare('SELECT COUNT(*) c FROM playlist_title_items WHERE playlist_id IN (1,7)')
      .get().c === 2
    && db.prepare('SELECT COUNT(*) c FROM playlist_items WHERE playlist_id=1').get().c === 1
    && db.prepare('SELECT folder_id FROM videos WHERE id=1').get().folder_id === 1
    && db.prepare('SELECT folder_id FROM images WHERE id=1').get().folder_id === 9);
  const rebootLogs = captureErrors(() => ensureSchema());
  check('re-boot does not re-log orphans (sequence already past them)',
    !rebootLogs.some((l) => /Referensi yatim/.test(l)), rebootLogs.join(' | '));
  const get = await loginGet(db, base);
  const page = await get('/playlists?type=title');
  check('orphan titles not shown as a real title playlist',
    page.status === 200 && !page.text.includes('Judul Yatim R13'),
    'status=' + page.status);
}

// Orphans with non-AUTOINCREMENT targets -----------------------------
async function scenarioOrphansNoAutoincrement() {
  const Database = require('better-sqlite3');
  const seed = new Database('ignored-redirected-to-temp');
  seed.exec(`
    CREATE TABLE playlists (id INTEGER PRIMARY KEY, name TEXT NOT NULL,
      loop_playlist INTEGER NOT NULL DEFAULT 1, shuffle INTEGER NOT NULL DEFAULT 0,
      type TEXT NOT NULL DEFAULT 'video', user_id INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE folders (id INTEGER PRIMARY KEY, name TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'video',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
  `);
  seedAssets(seed);
  seedContent(seed);
  seed.exec(`
    INSERT INTO playlist_items (playlist_id, video_id, position) VALUES (1, 1, 1);
    INSERT INTO playlist_title_items (playlist_id, title, position)
      VALUES (1, 'Judul Yatim Karantina R13', 1);
    UPDATE videos SET folder_id=1 WHERE id=1;
    UPDATE images SET folder_id=1 WHERE id=1;
  `);
  seed.close();

  const { db, ensureSchema, logs } = await boot(true);
  check('orphan quarantine logged at boot',
    logs.some((l) => /Referensi yatim/.test(l) && /playlists/.test(l))
    && logs.some((l) => /Referensi yatim/.test(l) && /folders/.test(l)),
    logs.join(' | '));
  check('orphan references quarantined to negative ids, rows preserved',
    db.prepare('SELECT playlist_id FROM playlist_items').get().playlist_id === -1
    && db.prepare('SELECT playlist_id, title FROM playlist_title_items').get().playlist_id === -1
    && db.prepare('SELECT folder_id FROM videos WHERE id=1').get().folder_id === -1
    && db.prepare('SELECT folder_id FROM images WHERE id=1').get().folder_id === -1);
  const newPl = Number(db.prepare(
    "INSERT INTO playlists (name, type) VALUES ('PL Baru R13', 'video')")
    .run().lastInsertRowid);
  check('new playlist may reuse id 1 but inherits nothing',
    newPl === 1
    && db.prepare('SELECT COUNT(*) c FROM playlist_items WHERE playlist_id=?')
      .get(newPl).c === 0
    && db.prepare('SELECT COUNT(*) c FROM playlist_title_items WHERE playlist_id=?')
      .get(newPl).c === 0, 'id=' + newPl);
  const newFolder = Number(db.prepare(
    "INSERT INTO folders (name, type) VALUES ('Folder Baru R13', 'video')")
    .run().lastInsertRowid);
  check('new folder may reuse id 1 but inherits nothing',
    newFolder === 1
    && db.prepare('SELECT COUNT(*) c FROM videos WHERE folder_id=?').get(newFolder).c === 0,
    'id=' + newFolder);
  const rebootLogs = captureErrors(() => ensureSchema());
  check('re-boot clean after quarantine',
    !rebootLogs.some((l) => /Referensi yatim/.test(l)), rebootLogs.join(' | '));
}

// Trigger abort on type-less table: crash, but logged ----------------
async function scenarioTrigger(table) {
  const Database = require('better-sqlite3');
  const seed = new Database('ignored-redirected-to-temp');
  seedAssets(seed);
  seedContent(seed);
  if (table === 'playlists') {
    seed.exec(`
      CREATE TABLE playlists (id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL, loop_playlist INTEGER NOT NULL DEFAULT 1,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
      CREATE TABLE folders (id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL, type TEXT NOT NULL DEFAULT 'video',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
      INSERT INTO playlists (name) VALUES ('PL Trigger R13');
      CREATE TRIGGER r13_boom BEFORE UPDATE ON playlists
        BEGIN SELECT RAISE(ABORT, 'r13 trigger boom'); END;
    `);
  } else {
    seed.exec(`
      CREATE TABLE playlists (id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL, loop_playlist INTEGER NOT NULL DEFAULT 1,
        shuffle INTEGER NOT NULL DEFAULT 0,
        type TEXT NOT NULL DEFAULT 'video', user_id INTEGER,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
      CREATE TABLE folders (id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
      INSERT INTO folders (name) VALUES ('Folder Trigger R13');
      CREATE TRIGGER r13_boom BEFORE UPDATE ON folders
        BEGIN SELECT RAISE(ABORT, 'r13 trigger boom'); END;
    `);
  }
  seed.close();

  let bootError = null;
  const logs = [];
  const orig = console.error;
  console.error = (...args) => { logs.push(args.map(String).join(' ')); };
  try {
    await boot();
  } catch (err) {
    bootError = err;
  } finally {
    console.error = orig;
  }
  // Round 17 policy change: one odd legacy table must not kill
  // boot. The migration failure is logged with its consequence
  // and the panel still starts; the type-less table's handlers
  // fail honestly until the schema is fixed manually.
  check('boot continues despite trigger abort (' + table + ')', !bootError,
    bootError && bootError.message);
  check('migration log names the table and failure (' + table + ')',
    logs.some((l) => l.includes('Migrasi kolom type tabel ' + table)
      && /r13 trigger boom/.test(l)), logs.join(' | '));
  const { db } = require(path.join(ROOT, 'src', 'db'));
  check('ALTER rolled back with the marking (' + table + ' still type-less)',
    !colsOf(db, table).includes('type'), colsOf(db, table).join(','));
}

async function main() {
  if (SCENARIO === 'missing-columns') return scenarioMissingColumns();
  if (SCENARIO === 'orphans') return scenarioOrphans();
  if (SCENARIO === 'orphans-no-autoincrement') return scenarioOrphansNoAutoincrement();
  if (SCENARIO === 'trigger-playlists') return scenarioTrigger('playlists');
  if (SCENARIO === 'trigger-folders') return scenarioTrigger('folders');
  return scenarioMain();
}

main().then(() => finish(), (e) => { console.error('TEST CRASH:', e); failed++; finish(); });

function finish() {
  console.log('\nRESULT: ' + passed + ' passed, ' + failed + ' failed');
  try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch (_) {}
  process.exit(failed ? 1 : 0);
}
