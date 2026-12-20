// Round 14 regression tests (re-reviewer playlist/judul):
//   Mayor: GENERATED ALWAYS columns are invisible to PRAGMA
//     table_info — a generated Type column crashed boot with
//     "duplicate column name" (canonicalization + migration checks
//     never saw it). table_xinfo is now used everywhere, generated
//     columns rename like normal ones, and a generated type that
//     computes ''/NULL logs a clear inference-skip instead of a
//     generic UPDATE failure.
//   Minor: asset-side orphans (playlist_items.video_id,
//     playlist_audio_items.audio_id, playlist_thumbnail_items
//     .image_id) were inherited by the first new asset reusing the
//     id. Same sequence/quarantine guard as playlist/folder refs.
//   Minor: case-only table rename (Playlists -> playlists) is
//     rejected by SQLite and logged an error every boot; rename
//     now goes through a temporary name, unknown mixed-case tables
//     are left alone silently, and sqlite_master/sqlite_sequence
//     lookups are COLLATE NOCASE.
//   Minor: AUTOINCREMENT detection was a substring match — a
//     column named autoincrement_flag (or a default text) claimed
//     sequence protection that did not exist. Only the id column's
//     own PRIMARY KEY ... AUTOINCREMENT segment counts now.
//   Minor: orphan guard collapsed at scale — Math.max(...200k ids)
//     stack-overflowed and 40k placeholders blew the SQL variable
//     limit. SQL aggregates + NOT EXISTS quarantine, bounded logs.
//   Minor: NOT IN went blind when the target held a NULL id, and
//     a table with no id column booted clean then 500ed. NOT
//     EXISTS everywhere; missing id is added + backfilled from
//     rowid with a loud log, NULL ids are logged, never deleted.
//   Minor: asset base columns (videos/audio_tracks/images title/
//     filename/...) and streams/schedules base columns had no
//     guard — boot clean, queries 500. Safe defaults added.
//   Exotic: an orphan id at int64 max must not push
//     sqlite_sequence where every future insert fails; extreme
//     orphans are quarantined and an already-poisoned sequence is
//     pulled back when safe.
//
//   node scripts/test-round14-generated-orphan-scale.js
// ISOLATION: better-sqlite3 redirected to a temp DB, pre-seeded
// BEFORE app boot; scenarios run as child processes of this file
// (R14_SCENARIO) because the db handle is a per-process singleton.

const os = require('os');
const fs = require('fs');
const path = require('path');
const net = require('net');
const Module = require('module');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'awanstream-r14-'));
const TMP_DB = path.join(TMP_DIR, 'test.db');
const SCENARIO = process.env.R14_SCENARIO || 'main';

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
const colsOf = (db, table) => db.prepare('PRAGMA table_xinfo(' + table + ')')
  .all().map((c) => String(c.name).toLowerCase());

async function boot() {
  const port = await freePort();
  process.env.PORT = String(port);
  process.env.SESSION_SECRET = 'test-secret-r14';
  process.env.NODE_ENV = 'test';
  const logs = [];
  const orig = console.error;
  console.error = (...args) => { logs.push(args.map(String).join(' ')); };
  try {
    require(path.join(ROOT, 'app.js'));
  } finally {
    console.error = orig;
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

function seedDb() {
  const Database = require('better-sqlite3');
  return new Database('ignored-redirected-to-temp');
}

// Main: generated case-variant columns + case-only table names ----
async function scenarioMain() {
  const seed = seedDb();
  seed.exec(`
    CREATE TABLE Playlists (ID INTEGER PRIMARY KEY AUTOINCREMENT,
      Name TEXT NOT NULL,
      Type TEXT GENERATED ALWAYS AS ('') VIRTUAL,
      Shuffle INTEGER GENERATED ALWAYS AS (1) VIRTUAL,
      Loop_Playlist INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE FOLDERS (ID INTEGER PRIMARY KEY AUTOINCREMENT,
      Name TEXT NOT NULL, Type TEXT GENERATED ALWAYS AS ('audio') VIRTUAL);
    CREATE TABLE MyStuff (ID INTEGER PRIMARY KEY, MixedCase TEXT);
    INSERT INTO Playlists (Name) VALUES ('PL Generated R14');
    INSERT INTO FOLDERS (Name) VALUES ('Folder Generated R14');
    INSERT INTO MyStuff (MixedCase) VALUES ('asing');
  `);
  seed.close();

  const { db, ensureSchema, base, logs } = await boot();
  const names = db.prepare(
    "SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
  check('Playlists renamed to playlists (two-step)', names.includes('playlists')
    && !names.includes('Playlists'), names.join(','));
  check('FOLDERS renamed to folders', names.includes('folders')
    && !names.includes('FOLDERS'), names.join(','));
  check('unknown mixed-case table left alone', names.includes('MyStuff'));
  check('no rename error logged for unknown table',
    !logs.some((l) => /MyStuff/.test(l)), logs.join(' | '));
  check('no duplicate-column crash / migration failure logged',
    !logs.some((l) => /duplicate|Migrasi kolom .* gagal/.test(l)), logs.join(' | '));
  const pcols = colsOf(db, 'playlists');
  check('generated Type renamed to type, present once',
    pcols.filter((c) => c === 'type').length === 1, pcols.join(','));
  const row = db.prepare('SELECT * FROM playlists WHERE id=1').get();
  check('generated row readable with lowercase keys',
    row && row.name === 'PL Generated R14' && row.type === '' && row.shuffle === 1,
    JSON.stringify(row));
  check('generated type inference skip logged clearly',
    logs.some((l) => /GENERATED/.test(l) && /playlists/.test(l)), logs.join(' | '));
  check('folder generated type=audio untouched, no inference log for folders',
    db.prepare('SELECT type FROM folders WHERE id=1').get().type === 'audio'
    && !logs.some((l) => /GENERATED/.test(l) && /folders/.test(l)),
    logs.join(' | '));
  const relogs = captureErrors(() => ensureSchema());
  check('re-boot: no rename errors (case-only rename stuck)',
    !relogs.some((l) => /menormalkan/.test(l)), relogs.join(' | '));
  const get = await loginGet(db, base);
  const page = await get('/playlists');
  check('GET /playlists 200 with generated type column', page.status === 200,
    'status=' + page.status);

  console.log('\n[child scenarios]');
  for (const scenario of ['asset-orphans', 'asset-orphans-nonauto', 'big-auto',
    'big-nonauto', 'substring', 'null-missing-id', 'missing-asset-cols',
    'extreme', 'generated-ref']) {
    const child = spawnSync(process.execPath, [__filename], {
      env: { ...process.env, R14_SCENARIO: scenario },
      encoding: 'utf8', timeout: 180000,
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

// Asset-side orphans, AUTOINCREMENT assets -------------------------
async function scenarioAssetOrphans() {
  const seed = seedDb();
  seed.exec(`
    CREATE TABLE playlists (id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL, type TEXT NOT NULL DEFAULT 'video');
    CREATE TABLE playlist_items (id INTEGER PRIMARY KEY AUTOINCREMENT,
      playlist_id INTEGER NOT NULL, video_id INTEGER NOT NULL,
      position INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE playlist_audio_items (id INTEGER PRIMARY KEY AUTOINCREMENT,
      playlist_id INTEGER NOT NULL, audio_id INTEGER NOT NULL,
      position INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE playlist_thumbnail_items (id INTEGER PRIMARY KEY AUTOINCREMENT,
      playlist_id INTEGER NOT NULL, image_id INTEGER,
      position INTEGER NOT NULL DEFAULT 0);
    INSERT INTO playlists (name, type) VALUES ('PL Aset Yatim R14', 'video');
    INSERT INTO playlist_items (playlist_id, video_id) VALUES (1, 1), (1, 5);
    INSERT INTO playlist_audio_items (playlist_id, audio_id) VALUES (1, 1);
    INSERT INTO playlist_thumbnail_items (playlist_id, image_id) VALUES (1, 1);
  `);
  seed.close();
  const { db, logs } = await boot();
  check('asset orphan guard logged for videos/audio_tracks/images',
    ['videos', 'audio_tracks', 'images'].every((t) =>
      logs.some((l) => /yatim/.test(l) && l.includes('tabel ' + t))),
    logs.join(' | '));
  const vid = Number(db.prepare(
    "INSERT INTO videos (title, filename) VALUES ('Baru', 'baru.mp4')")
    .run().lastInsertRowid);
  check('new video id skips orphan ids 1 and 5', vid > 5, 'id=' + vid);
  const aud = Number(db.prepare(
    "INSERT INTO audio_tracks (title, filename) VALUES ('Baru', 'baru.mp3')")
    .run().lastInsertRowid);
  const img = Number(db.prepare(
    "INSERT INTO images (title, filename) VALUES ('Baru', 'baru.jpg')")
    .run().lastInsertRowid);
  check('new audio/image ids skip orphan id 1', aud > 1 && img > 1,
    aud + '/' + img);
  check('orphan items preserved, not inherited by new assets',
    db.prepare('SELECT COUNT(*) AS c FROM playlist_items').get().c === 2
    && db.prepare(`SELECT COUNT(*) AS c FROM playlist_items pi
      JOIN videos v ON v.id = pi.video_id`).get().c === 0);
}

// Asset-side orphans, non-AUTOINCREMENT asset ----------------------
async function scenarioAssetOrphansNonauto() {
  const seed = seedDb();
  seed.exec(`
    CREATE TABLE videos (id INTEGER PRIMARY KEY, title TEXT, filename TEXT);
    CREATE TABLE playlists (id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL, type TEXT NOT NULL DEFAULT 'video');
    CREATE TABLE playlist_items (id INTEGER PRIMARY KEY AUTOINCREMENT,
      playlist_id INTEGER NOT NULL, video_id INTEGER NOT NULL,
      position INTEGER NOT NULL DEFAULT 0);
    INSERT INTO playlists (name) VALUES ('PL Aset Yatim NA R14');
    INSERT INTO playlist_items (playlist_id, video_id) VALUES (1, 1);
  `);
  seed.close();
  const { db, logs } = await boot();
  check('non-AUTOINCREMENT asset orphan quarantined to -1, data kept',
    db.prepare('SELECT video_id FROM playlist_items').get().video_id === -1
    && logs.some((l) => /dikarantina/.test(l) && /videos/.test(l)),
    logs.join(' | '));
  const vid = Number(db.prepare(
    "INSERT INTO videos (title, filename) VALUES ('Baru', 'baru.mp4')")
    .run().lastInsertRowid);
  check('new video reuses id 1 without inheriting orphan item',
    vid === 1 && db.prepare(`SELECT COUNT(*) AS c FROM playlist_items pi
      JOIN videos v ON v.id = pi.video_id`).get().c === 0, 'id=' + vid);
}

// 200k orphans, AUTOINCREMENT target -------------------------------
async function scenarioBigAuto() {
  const seed = seedDb();
  seed.exec(`
    CREATE TABLE videos (id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT, filename TEXT);
    CREATE TABLE playlist_items (id INTEGER PRIMARY KEY AUTOINCREMENT,
      playlist_id INTEGER NOT NULL, video_id INTEGER NOT NULL,
      position INTEGER NOT NULL DEFAULT 0);
    INSERT INTO videos (title, filename) VALUES ('Vid R14', 'v.mp4');
    WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM c WHERE n < 200000)
    INSERT INTO playlist_items (playlist_id, video_id, position)
      SELECT n, 1, 0 FROM c;
  `);
  seed.close();
  const { db, logs } = await boot();
  const seq = db.prepare(
    "SELECT seq FROM sqlite_sequence WHERE name='playlists'").get();
  check('200k orphans: sequence advanced to 200000, no stack overflow',
    seq && seq.seq === 200000, JSON.stringify(seq));
  const orphanLog = logs.find((l) => /yatim/.test(l) && /playlists/.test(l)) || '';
  check('orphan log bounded (count + samples, not 200k ids)',
    orphanLog.length > 0 && orphanLog.length < 600, 'len=' + orphanLog.length);
  const pid = Number(db.prepare(
    "INSERT INTO playlists (name, type) VALUES ('Baru', 'video')")
    .run().lastInsertRowid);
  check('new playlist id past 200k orphans', pid > 200000, 'id=' + pid);
}

// 40k orphans, non-AUTOINCREMENT target ----------------------------
async function scenarioBigNonauto() {
  const seed = seedDb();
  seed.exec(`
    CREATE TABLE folders (id INTEGER PRIMARY KEY, name TEXT,
      type TEXT NOT NULL DEFAULT 'video');
    CREATE TABLE videos (id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT, filename TEXT, folder_id INTEGER);
    WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM c WHERE n < 40000)
    INSERT INTO videos (title, filename, folder_id)
      SELECT 'Vid ' || n, 'v.mp4', n FROM c;
  `);
  seed.close();
  const { db, logs } = await boot();
  check('40k non-AUTOINCREMENT orphans all quarantined (no var limit)',
    db.prepare('SELECT COUNT(*) AS c FROM videos WHERE folder_id < 0').get().c === 40000
    && logs.some((l) => /dikarantina/.test(l) && /folders/.test(l)),
    logs.join(' | '));
}

// AUTOINCREMENT substring false positive ----------------------------
async function scenarioSubstring() {
  const seed = seedDb();
  seed.exec(`
    CREATE TABLE playlists (id INTEGER PRIMARY KEY, name TEXT,
      autoincrement_flag INTEGER DEFAULT 0,
      type TEXT NOT NULL DEFAULT 'AUTOINCREMENT');
    CREATE TABLE playlist_items (id INTEGER PRIMARY KEY AUTOINCREMENT,
      playlist_id INTEGER NOT NULL, video_id INTEGER NOT NULL,
      position INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE videos (id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT, filename TEXT);
    INSERT INTO videos (title, filename) VALUES ('Vid R14', 'v.mp4');
    INSERT INTO playlist_items (playlist_id, video_id) VALUES (1, 1);
  `);
  seed.close();
  const { db, logs } = await boot();
  check('autoincrement_flag/default text NOT treated as AUTOINCREMENT',
    db.prepare('SELECT playlist_id FROM playlist_items').get().playlist_id === -1
    && logs.some((l) => /dikarantina/.test(l)),
    logs.join(' | '));
}

// NULL id target + missing id column --------------------------------
async function scenarioNullMissingId() {
  const seed = seedDb();
  seed.exec(`
    CREATE TABLE playlists (name TEXT, type TEXT);
    INSERT INTO playlists (name, type) VALUES ('PL Tanpa Id R14', 'video');
    CREATE TABLE folders (id INTEGER, name TEXT, type TEXT);
    INSERT INTO folders (id, name, type) VALUES (NULL, 'Folder Null Id R14', 'video');
    CREATE TABLE videos (id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT, filename TEXT, folder_id INTEGER);
    INSERT INTO videos (title, filename, folder_id) VALUES ('Vid R14', 'v.mp4', 5);
    CREATE TABLE playlist_items (id INTEGER PRIMARY KEY AUTOINCREMENT,
      playlist_id INTEGER NOT NULL, video_id INTEGER NOT NULL,
      position INTEGER NOT NULL DEFAULT 0);
    INSERT INTO playlist_items (playlist_id, video_id) VALUES (99, 1);
  `);
  seed.close();
  const { db, base, logs } = await boot();
  check('missing playlists.id added + backfilled from rowid, logged',
    colsOf(db, 'playlists').includes('id')
    && db.prepare('SELECT id FROM playlists').get().id === 1
    && logs.some((l) => /playlists tidak punya kolom id/.test(l)),
    logs.join(' | '));
  check('NULL folder id logged, row preserved',
    logs.some((l) => /folders punya 1 baris dengan id NULL/.test(l))
    && db.prepare('SELECT COUNT(*) AS c FROM folders').get().c === 1,
    logs.join(' | '));
  check('orphan folder_id=5 detected despite NULL target id (NOT EXISTS)',
    db.prepare('SELECT folder_id FROM videos').get().folder_id === -5,
    String(db.prepare('SELECT folder_id FROM videos').get().folder_id));
  check('orphan playlist_id=99 quarantined (no AUTOINCREMENT id)',
    db.prepare('SELECT playlist_id FROM playlist_items').get().playlist_id === -99);
  const get = await loginGet(db, base);
  const page = await get('/playlists');
  check('GET /playlists 200 (was 500 without id column)', page.status === 200,
    'status=' + page.status);
}

// Missing asset/stream/schedule base columns ------------------------
async function scenarioMissingAssetCols() {
  const seed = seedDb();
  seed.exec(`
    CREATE TABLE videos (id INTEGER PRIMARY KEY AUTOINCREMENT);
    CREATE TABLE audio_tracks (id INTEGER PRIMARY KEY AUTOINCREMENT);
    CREATE TABLE images (id INTEGER PRIMARY KEY AUTOINCREMENT);
    CREATE TABLE streams (id INTEGER PRIMARY KEY AUTOINCREMENT);
    CREATE TABLE schedules (id INTEGER PRIMARY KEY AUTOINCREMENT);
    INSERT INTO videos DEFAULT VALUES;
    INSERT INTO audio_tracks DEFAULT VALUES;
    INSERT INTO images DEFAULT VALUES;
    INSERT INTO streams DEFAULT VALUES;
    INSERT INTO schedules DEFAULT VALUES;
  `);
  seed.close();
  const { db, base } = await boot();
  const need = {
    videos: ['title', 'filename', 'size_bytes', 'created_at'],
    audio_tracks: ['title', 'filename', 'size_bytes', 'duration_seconds',
      'codec', 'status', 'created_at'],
    images: ['title', 'filename', 'size_bytes', 'width', 'height',
      'mime_type', 'created_at'],
    streams: ['name', 'video_id', 'platform', 'rtmp_url', 'stream_key',
      'status', 'created_at'],
    schedules: ['stream_id', 'start_at', 'status', 'created_at'],
  };
  for (const [table, cols] of Object.entries(need)) {
    const have = colsOf(db, table);
    check(table + ' base columns added', cols.every((c) => have.includes(c)),
      have.join(','));
  }
  check('asset rows get safe defaults',
    db.prepare('SELECT title, filename, size_bytes FROM videos').get().title === ''
    && db.prepare('SELECT status FROM streams').get().status === 'idle');
  const get = await loginGet(db, base);
  for (const p of ['/playlists', '/videos', '/audio', '/images']) {
    const page = await get(p);
    check('GET ' + p + ' 200 with bare asset tables', page.status === 200,
      'status=' + page.status);
  }
}

// Extreme orphan id / poisoned sequence -----------------------------
async function scenarioExtreme() {
  const seed = seedDb();
  seed.exec(`
    CREATE TABLE playlists (id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT, type TEXT NOT NULL DEFAULT 'video');
    CREATE TABLE videos (id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT, filename TEXT);
    CREATE TABLE playlist_items (id INTEGER PRIMARY KEY AUTOINCREMENT,
      playlist_id INTEGER NOT NULL, video_id INTEGER NOT NULL,
      position INTEGER NOT NULL DEFAULT 0);
    INSERT INTO videos (title, filename) VALUES ('Vid R14', 'v.mp4');
    INSERT INTO playlist_items (playlist_id, video_id)
      VALUES (9223372036854775807, 1), (3, 1);
    INSERT INTO sqlite_sequence (name, seq)
      VALUES ('playlists', 9223372036854775807);
  `);
  seed.close();
  const { db, logs } = await boot();
  const refs = db.prepare(
    'SELECT playlist_id FROM playlist_items ORDER BY id').all()
    .map((r) => r.playlist_id);
  check('int64-max orphan quarantined negative, small orphan kept',
    refs[0] < 0 && refs[1] === 3, refs.join(','));
  check('extreme orphan + sequence repair logged',
    logs.some((l) => /ekstrem/.test(l)), logs.join(' | '));
  const pid = Number(db.prepare(
    "INSERT INTO playlists (name, type) VALUES ('Baru', 'video')")
    .run().lastInsertRowid);
  check('insert works after repair, id past small orphan 3',
    pid > 3 && pid < 1000000, 'id=' + pid);
}

// Generated reference column cannot be quarantined ------------------
async function scenarioGeneratedRef() {
  const seed = seedDb();
  seed.exec(`
    CREATE TABLE playlists (id INTEGER PRIMARY KEY, name TEXT,
      type TEXT NOT NULL DEFAULT 'video');
    CREATE TABLE videos (id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT, filename TEXT);
    CREATE TABLE playlist_items (id INTEGER PRIMARY KEY AUTOINCREMENT,
      playlist_id INTEGER GENERATED ALWAYS AS (1) VIRTUAL,
      video_id INTEGER NOT NULL, position INTEGER NOT NULL DEFAULT 0);
    INSERT INTO videos (title, filename) VALUES ('Vid R14', 'v.mp4');
    INSERT INTO playlist_items (video_id) VALUES (1);
  `);
  seed.close();
  const { db, logs } = await boot();
  check('generated orphan ref logged as unquarantinable, boot survives',
    logs.some((l) => /GENERATED/.test(l) && /playlist_items/.test(l)),
    logs.join(' | '));
  check('generated orphan row preserved',
    db.prepare('SELECT playlist_id FROM playlist_items').get().playlist_id === 1);
}

(async () => {
  try {
    if (SCENARIO === 'main') await scenarioMain();
    else if (SCENARIO === 'asset-orphans') await scenarioAssetOrphans();
    else if (SCENARIO === 'asset-orphans-nonauto') await scenarioAssetOrphansNonauto();
    else if (SCENARIO === 'big-auto') await scenarioBigAuto();
    else if (SCENARIO === 'big-nonauto') await scenarioBigNonauto();
    else if (SCENARIO === 'substring') await scenarioSubstring();
    else if (SCENARIO === 'null-missing-id') await scenarioNullMissingId();
    else if (SCENARIO === 'missing-asset-cols') await scenarioMissingAssetCols();
    else if (SCENARIO === 'extreme') await scenarioExtreme();
    else if (SCENARIO === 'generated-ref') await scenarioGeneratedRef();
    else { console.log('unknown scenario ' + SCENARIO); failed++; }
  } catch (err) {
    failed++;
    console.log('  FAIL  scenario threw: ' + (err && err.stack ? err.stack : err));
  }
  console.log('\nRESULT: ' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();
