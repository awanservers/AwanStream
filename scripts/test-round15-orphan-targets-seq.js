// Round 15 regression tests (re-reviewer playlist/judul):
//   Mayor: orphan guard missed whole targets — streams.video_id,
//     schedules.stream_id, stream_history.stream_id,
//     playlists.user_id, youtube_uploads.video_id/account_id/
//     template_id orphans were inherited by the next new row.
//     Every internal *_id reference is guarded now.
//   Mayor: poisoned sqlite_sequence without orphans was never
//     repaired (seq=int64max on an empty table broke inserts
//     permanently; seq='abc' disabled the guard). Sequence
//     sanitation now runs unconditionally for every known
//     AUTOINCREMENT table (text/blob/real/NULL/negative/above
//     safe bound/duplicate rows/case-mismatched name).
//   Minor: bare id-only users/stream_history/youtube_accounts/
//     youtube_uploads/youtube_templates/settings booted clean then
//     handler queries threw. Base-column guards for all of them
//     (plus a bare sessions table in the session store).
//   Minor: mixed-type orphans (5 + 'abc') poisoned MAX() into
//     text/NaN and the sequence never advanced. Aggregates count
//     numeric refs only; text/blob orphans are logged, untouched.
//   Minor: a /*AUTOINCREMENT*/ or -- AUTOINCREMENT comment claimed
//     sequence protection that does not exist. Comments are
//     stripped before parsing the CREATE statement.
//   Minor: quarantine blocked by CHECK/trigger rolled everything
//     back behind a generic log. Quarantine is per-reference now,
//     other refs still move, and the blocked ref logs the failed
//     path + inheritance risk explicitly. Data is never deleted.
//   Minor: WITHOUT ROWID log claimed ids were filled from rowid
//     (they stayed NULL); a known view/virtual table crashed boot
//     on ALTER. Both are detected, logged honestly, boot continues.
//   Minor: generated videos.status / streams.audio_id UPDATEs were
//     skipped silently; both log clearly when rows are affected.
//
//   node scripts/test-round15-orphan-targets-seq.js
// ISOLATION: better-sqlite3 redirected to a temp DB, pre-seeded
// BEFORE app boot; scenarios run as child processes of this file
// (R15_SCENARIO) because the db handle is a per-process singleton.

const os = require('os');
const fs = require('fs');
const path = require('path');
const net = require('net');
const Module = require('module');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'awanstream-r15-'));
const TMP_DB = path.join(TMP_DIR, 'test.db');
const SCENARIO = process.env.R15_SCENARIO || 'main';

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
const colsOf = (db, table) => db.prepare('PRAGMA table_xinfo(' + table + ')')
  .all().map((c) => String(c.name).toLowerCase());
const seqOf = (db, name) => {
  const rows = db.prepare(
    'SELECT name, seq, typeof(seq) AS ty FROM sqlite_sequence WHERE name=? COLLATE NOCASE')
    .all(name);
  return rows;
};

async function boot() {
  const port = await freePort();
  process.env.PORT = String(port);
  process.env.SESSION_SECRET = 'test-secret-r15';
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

function seedDb() {
  const Database = require('better-sqlite3');
  return new Database('ignored-redirected-to-temp');
}

// Main: every orphan target guarded (Mayor 1) ----------------------
async function scenarioMain() {
  const seed = seedDb();
  seed.exec(`
    CREATE TABLE videos (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT, filename TEXT);
    CREATE TABLE streams (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT,
      video_id INTEGER, platform TEXT, rtmp_url TEXT, stream_key TEXT);
    CREATE TABLE schedules (id INTEGER PRIMARY KEY AUTOINCREMENT, stream_id INTEGER);
    CREATE TABLE stream_history (id INTEGER PRIMARY KEY AUTOINCREMENT, stream_id INTEGER);
    CREATE TABLE playlists (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT,
      type TEXT NOT NULL DEFAULT 'video', user_id INTEGER);
    CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT, password_hash TEXT);
    CREATE TABLE youtube_accounts (id INTEGER PRIMARY KEY AUTOINCREMENT, refresh_token TEXT);
    CREATE TABLE youtube_templates (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT);
    CREATE TABLE youtube_uploads (id INTEGER PRIMARY KEY AUTOINCREMENT,
      video_id INTEGER, account_id INTEGER, template_id INTEGER);
    INSERT INTO streams (name, video_id) VALUES ('s1', 7);
    INSERT INTO schedules (stream_id) VALUES (9);
    INSERT INTO stream_history (stream_id) VALUES (11);
    INSERT INTO playlists (name, user_id) VALUES ('p1', 3);
    INSERT INTO youtube_uploads (video_id, account_id, template_id) VALUES (13, 4, 6);
  `);
  seed.close();

  const { db, logs } = await boot();
  const expectSeq = [['videos', 13], ['streams', 11], ['users', 3],
    ['youtube_accounts', 4], ['youtube_templates', 6]];
  for (const [table, min] of expectSeq) {
    const rows = seqOf(db, table);
    check('orphan guard advanced ' + table + ' sequence >= ' + min,
      rows.length === 1 && rows[0].seq >= min, JSON.stringify(rows));
  }
  check('orphan logs name the new reference columns',
    logs.some((l) => /streams\.video_id/.test(l))
    && logs.some((l) => /schedules\.stream_id/.test(l))
    && logs.some((l) => /playlists\.user_id/.test(l))
    && logs.some((l) => /youtube_uploads\.account_id/.test(l)),
    logs.join(' | '));
  const newVideo = db.prepare(
    "INSERT INTO videos (title, filename) VALUES ('baru', 'baru.mp4')").run().lastInsertRowid;
  check('new video does not inherit stream/upload orphans', newVideo > 13,
    String(newVideo));
  const newStream = db.prepare(
    "INSERT INTO streams (name, video_id, platform, rtmp_url, stream_key) "
    + "VALUES ('baru', ?, 'youtube', 'rtmp://x', 'k')").run(newVideo).lastInsertRowid;
  check('new stream does not inherit schedule/history orphans', newStream > 11,
    String(newStream));
  const newUser = db.prepare(
    "INSERT INTO users (username, password_hash) VALUES ('baru', 'x')").run().lastInsertRowid;
  check('new user does not inherit playlist orphan', newUser > 3, String(newUser));
  check('orphan data intact',
    db.prepare('SELECT COUNT(*) AS c FROM youtube_uploads').get().c === 1
    && db.prepare('SELECT video_id FROM streams WHERE id=1').get().video_id === 7
    && db.prepare('SELECT user_id FROM playlists WHERE id=1').get().user_id === 3);

  console.log('\n[child scenarios]');
  for (const scenario of ['seq-poison', 'bare-tables', 'mixed-type',
    'comment-autoinc', 'quarantine-blocked', 'view-virtual',
    'view-incomplete', 'generated-update', 'sessions-bare', 'healthy']) {
    const child = spawnSync(process.execPath, [__filename], {
      env: { ...process.env, R15_SCENARIO: scenario },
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

// Poisoned sequence, with and without orphans (Mayor 2) ------------
async function scenarioSeqPoison() {
  const seed = seedDb();
  seed.exec(`
    CREATE TABLE playlists (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT,
      type TEXT NOT NULL DEFAULT 'video');
    CREATE TABLE folders (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT,
      type TEXT NOT NULL DEFAULT 'video');
    CREATE TABLE videos (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT,
      filename TEXT, folder_id INTEGER);
    CREATE TABLE schedules (id INTEGER PRIMARY KEY AUTOINCREMENT, stream_id INTEGER);
    CREATE TABLE images (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT, filename TEXT);
    CREATE TABLE playlist_thumbnail_items (id INTEGER PRIMARY KEY AUTOINCREMENT,
      playlist_id INTEGER, image_id INTEGER, position INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE playlist_items (id INTEGER PRIMARY KEY AUTOINCREMENT,
      playlist_id INTEGER, video_id INTEGER, position INTEGER NOT NULL DEFAULT 0);
    INSERT INTO videos (title, filename, folder_id) VALUES ('v', 'v.mp4', 5);
    INSERT INTO playlist_thumbnail_items (playlist_id, image_id) VALUES (NULL, 30);
    INSERT INTO playlist_items (playlist_id, video_id) VALUES (NULL, 10);
    INSERT INTO schedules (stream_id) VALUES (NULL);
    INSERT INTO sqlite_sequence (name, seq) VALUES ('playlists', 9223372036854775807);
    INSERT INTO sqlite_sequence (name, seq) VALUES ('folders', 'abc');
    INSERT INTO sqlite_sequence (name, seq) VALUES ('schedules', 'xyz');
    INSERT INTO sqlite_sequence (name, seq) VALUES ('images', 2);
    INSERT INTO sqlite_sequence (name, seq) VALUES ('images', 50);
    INSERT INTO sqlite_sequence (name, seq) VALUES ('VIDEOS', 40);
  `);
  seed.close();

  const { db, logs } = await boot();
  check('seq repair logged for poisoned tables',
    logs.some((l) => /sqlite_sequence playlists rusak/.test(l))
    && logs.some((l) => /sqlite_sequence folders rusak/.test(l))
    && logs.some((l) => /sqlite_sequence schedules rusak/.test(l)),
    logs.join(' | '));
  const newPlaylist = db.prepare(
    "INSERT INTO playlists (name) VALUES ('baru')").run().lastInsertRowid;
  check('empty playlists seq=int64max repaired, insert works',
    newPlaylist === 1, String(newPlaylist));
  const folderSeq = seqOf(db, 'folders');
  check("folders seq='abc' + orphan repaired past orphan 5",
    folderSeq.length === 1 && folderSeq[0].ty === 'integer' && folderSeq[0].seq >= 5,
    JSON.stringify(folderSeq));
  const newFolder = db.prepare(
    "INSERT INTO folders (name) VALUES ('baru')").run().lastInsertRowid;
  check('new folder does not inherit orphan folder_id=5', newFolder > 5,
    String(newFolder));
  const newSchedule = db.prepare(
    'INSERT INTO schedules (stream_id) VALUES (NULL)').run().lastInsertRowid;
  check("schedules seq='xyz' (no inbound refs) repaired, no id reuse",
    newSchedule > 1, String(newSchedule));
  const imageSeq = seqOf(db, 'images');
  check('duplicate seq rows collapsed to preserved max 50',
    imageSeq.length === 1 && imageSeq[0].seq === 50, JSON.stringify(imageSeq));
  const videoSeq = seqOf(db, 'videos');
  check('case-mismatched seq name repaired to exact table name, value kept',
    videoSeq.length === 1 && videoSeq[0].name === 'videos' && videoSeq[0].seq >= 40,
    JSON.stringify(videoSeq));
  const newVideo = db.prepare(
    "INSERT INTO videos (title, filename) VALUES ('baru', 'b.mp4')").run().lastInsertRowid;
  check('new video id past preserved sequence', newVideo > 40, String(newVideo));
}

// Bare id-only tables (Minor 1) ------------------------------------
async function scenarioBareTables() {
  const seed = seedDb();
  seed.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT);
    CREATE TABLE stream_history (id INTEGER PRIMARY KEY AUTOINCREMENT);
    CREATE TABLE youtube_accounts (id INTEGER PRIMARY KEY AUTOINCREMENT);
    CREATE TABLE youtube_uploads (id INTEGER PRIMARY KEY AUTOINCREMENT);
    CREATE TABLE youtube_templates (id INTEGER PRIMARY KEY AUTOINCREMENT);
    CREATE TABLE settings (id INTEGER PRIMARY KEY AUTOINCREMENT);
    INSERT INTO users DEFAULT VALUES;
    INSERT INTO stream_history DEFAULT VALUES;
    INSERT INTO youtube_accounts DEFAULT VALUES;
    INSERT INTO youtube_uploads DEFAULT VALUES;
    INSERT INTO youtube_templates DEFAULT VALUES;
    INSERT INTO settings DEFAULT VALUES;
  `);
  seed.close();

  const { db, base } = await boot();
  const expect = {
    users: ['username', 'password_hash', 'created_at'],
    stream_history: ['stream_id', 'stream_name', 'video_title', 'platform',
      'started_at', 'stopped_at', 'duration_seconds', 'status', 'last_error',
      'created_at'],
    youtube_accounts: ['channel_id', 'channel_title', 'access_token',
      'refresh_token', 'token_type', 'scope', 'expiry_date', 'created_at',
      'updated_at'],
    youtube_uploads: ['video_id', 'youtube_video_id', 'title', 'privacy',
      'category_id', 'status', 'bytes_sent', 'total_bytes', 'percent',
      'last_error', 'started_at', 'finished_at', 'created_at'],
    youtube_templates: ['title', 'description', 'tags', 'category_id',
      'privacy', 'is_ai_content', 'created_at'],
    settings: ['key', 'value'],
  };
  for (const [table, cols] of Object.entries(expect)) {
    const have = colsOf(db, table);
    check('bare ' + table + ' gained base columns',
      cols.every((c) => have.includes(c)), have.join(','));
  }
  // Handler-shaped queries must not throw anymore.
  db.prepare('SELECT id, username, password_hash, created_at FROM users').all();
  db.prepare('SELECT stream_name, status, stopped_at, started_at, '
    + 'duration_seconds FROM stream_history').all();
  db.prepare('SELECT * FROM youtube_accounts ORDER BY id').all();
  db.prepare('SELECT * FROM youtube_uploads ORDER BY id').all();
  db.prepare('SELECT * FROM youtube_templates ORDER BY id DESC').all();
  db.prepare('SELECT key, value FROM settings').all();
  db.prepare("INSERT INTO settings (key, value) VALUES ('k', 'v')").run();
  db.prepare("INSERT INTO youtube_templates (title) VALUES ('t')").run();
  check('handler queries + inserts on formerly bare tables work', true);
  check('legacy bare user has empty credentials (cannot log in)',
    db.prepare('SELECT username, password_hash FROM users WHERE id=1').get()
      .username === '');
  const login = await fetch(base + '/login', { redirect: 'manual' });
  await login.text();
  check('GET /login responds (200 or setup redirect) with bare tables repaired',
    login.status === 200 || login.status === 302, String(login.status));
}

// Mixed-type orphans (Minor 2) -------------------------------------
async function scenarioMixedType() {
  const seed = seedDb();
  seed.exec(`
    CREATE TABLE playlists (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT,
      type TEXT NOT NULL DEFAULT 'video');
    CREATE TABLE playlist_items (id INTEGER PRIMARY KEY AUTOINCREMENT,
      playlist_id, video_id INTEGER, position INTEGER NOT NULL DEFAULT 0);
    INSERT INTO playlist_items (playlist_id) VALUES (5);
    INSERT INTO playlist_items (playlist_id) VALUES ('abc');
    INSERT INTO playlist_items (playlist_id) VALUES (x'35');
    INSERT INTO playlist_items (playlist_id) VALUES ('7');
    INSERT INTO playlist_items (playlist_id) VALUES (9.5);
  `);
  seed.close();

  const { db, logs } = await boot();
  const seq = seqOf(db, 'playlists');
  check('numeric orphans 5/\'7\'/9.5 advance sequence to >= 9 despite \'abc\'',
    seq.length === 1 && seq[0].seq >= 9, JSON.stringify(seq));
  check('text/blob orphans logged as non-numeric, not deleted',
    logs.some((l) => /non-numerik/.test(l) && /abc/.test(l)),
    logs.join(' | '));
  const newPlaylist = db.prepare(
    "INSERT INTO playlists (name) VALUES ('baru')").run().lastInsertRowid;
  check('new playlist inherits nothing', newPlaylist > 9, String(newPlaylist));
  const vals = db.prepare(
    'SELECT playlist_id, typeof(playlist_id) AS ty FROM playlist_items ORDER BY id')
    .all();
  check('all 5 orphan rows intact with original types',
    vals.length === 5 && vals[0].playlist_id === 5
    && vals[1].playlist_id === 'abc' && vals[3].playlist_id === '7'
    && vals[4].playlist_id === 9.5,
    JSON.stringify(vals.map((v) => [String(v.playlist_id), v.ty])));
}

// Comment claiming AUTOINCREMENT (Minor 3) -------------------------
async function scenarioCommentAutoinc() {
  const seed = seedDb();
  seed.exec(`
    CREATE TABLE playlists (id INTEGER PRIMARY KEY /*AUTOINCREMENT*/,
      name TEXT, type TEXT NOT NULL DEFAULT 'video');
    CREATE TABLE folders (id INTEGER PRIMARY KEY -- AUTOINCREMENT
      , name TEXT, type TEXT NOT NULL DEFAULT 'video');
    CREATE TABLE playlist_items (id INTEGER PRIMARY KEY AUTOINCREMENT,
      playlist_id INTEGER, video_id INTEGER, position INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE videos (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT,
      filename TEXT, folder_id INTEGER);
    INSERT INTO playlist_items (playlist_id) VALUES (1);
    INSERT INTO videos (title, filename, folder_id) VALUES ('v', 'v.mp4', 1);
  `);
  seed.close();

  const { db, logs } = await boot();
  check('comment AUTOINCREMENT not trusted: playlist orphan quarantined',
    db.prepare('SELECT playlist_id FROM playlist_items').get().playlist_id === -1);
  check('line-comment AUTOINCREMENT not trusted: folder orphan quarantined',
    db.prepare('SELECT folder_id FROM videos').get().folder_id === -1);
  check('log says without AUTOINCREMENT',
    logs.some((l) => /tanpa AUTOINCREMENT/.test(l)), logs.join(' | '));
  const newPlaylist = db.prepare(
    "INSERT INTO playlists (name) VALUES ('baru')").run().lastInsertRowid;
  check('new playlist id=1 inherits nothing (item quarantined)',
    newPlaylist === 1
    && db.prepare('SELECT COUNT(*) AS c FROM playlist_items WHERE playlist_id=1')
      .get().c === 0);
}

// Quarantine blocked by CHECK / trigger (Minor 4) ------------------
async function scenarioQuarantineBlocked() {
  const seed = seedDb();
  seed.exec(`
    CREATE TABLE playlists (id INTEGER PRIMARY KEY, name TEXT,
      type TEXT NOT NULL DEFAULT 'video');
    CREATE TABLE playlist_items (id INTEGER PRIMARY KEY AUTOINCREMENT,
      playlist_id INTEGER CHECK (playlist_id > 0), video_id INTEGER,
      position INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE playlist_title_items (id INTEGER PRIMARY KEY AUTOINCREMENT,
      playlist_id INTEGER, title TEXT, position INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE folders (id INTEGER PRIMARY KEY, name TEXT,
      type TEXT NOT NULL DEFAULT 'video');
    CREATE TABLE videos (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT,
      filename TEXT, folder_id INTEGER);
    CREATE TABLE audio_tracks (id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT, filename TEXT, folder_id INTEGER);
    INSERT INTO playlist_items (playlist_id) VALUES (1);
    INSERT INTO playlist_title_items (playlist_id, title) VALUES (2, 'judul');
    INSERT INTO videos (title, filename, folder_id) VALUES ('v', 'v.mp4', 1);
    INSERT INTO audio_tracks (title, filename, folder_id) VALUES ('a', 'a.mp3', 2);
    CREATE TRIGGER block_video_update BEFORE UPDATE ON videos
      BEGIN SELECT RAISE(ABORT, 'blocked by trigger'); END;
  `);
  seed.close();

  const { db, logs } = await boot();
  check('CHECK-blocked orphan stays, explicitly logged with risk',
    db.prepare('SELECT playlist_id FROM playlist_items').get().playlist_id === 1
    && logs.some((l) => /Karantina referensi yatim playlist_items\.playlist_id GAGAL/.test(l)
      && /BISA mewarisi/.test(l)),
    logs.join(' | '));
  check('other playlist ref still quarantined despite CHECK block',
    db.prepare('SELECT playlist_id FROM playlist_title_items').get()
      .playlist_id === -2);
  check('trigger-blocked orphan stays, explicitly logged with risk',
    db.prepare('SELECT folder_id FROM videos').get().folder_id === 1
    && logs.some((l) => /Karantina referensi yatim videos\.folder_id GAGAL/.test(l)
      && /BISA mewarisi/.test(l)),
    logs.join(' | '));
  check('other folder ref still quarantined despite trigger block',
    db.prepare('SELECT folder_id FROM audio_tracks').get().folder_id === -2);
  check('summary log is honest about pending refs',
    logs.some((l) => /TIDAK bisa dikarantina/.test(l)), logs.join(' | '));
  check('no orphan data deleted',
    db.prepare('SELECT COUNT(*) AS c FROM playlist_items').get().c === 1
    && db.prepare('SELECT COUNT(*) AS c FROM videos').get().c === 1);
}

// View / virtual / WITHOUT ROWID known tables (Minor 5) ------------
async function scenarioViewVirtual() {
  const seed = seedDb();
  seed.exec(`
    CREATE VIEW playlists AS SELECT 1 AS id, 'view pl' AS name,
      1 AS loop_playlist, 0 AS shuffle, 'video' AS type,
      NULL AS user_id, NULL AS created_at;
    CREATE VIRTUAL TABLE folders USING fts5(name);
    CREATE TABLE images (k TEXT PRIMARY KEY, title TEXT, filename TEXT)
      WITHOUT ROWID;
    INSERT INTO images (k, title, filename) VALUES ('a', 'img', 'img.jpg');
  `);
  seed.close();

  const { db, base, logs } = await boot(); // must not crash
  check('view playlists logged honestly',
    logs.some((l) => /playlists adalah VIEW/.test(l)), logs.join(' | '));
  check('virtual folders logged honestly',
    logs.some((l) => /folders adalah VIRTUAL TABLE/.test(l)), logs.join(' | '));
  const imageRows = db.prepare('SELECT id, title FROM images').all();
  check('WITHOUT ROWID images: id added, stays NULL, log honest',
    imageRows.length === 1 && imageRows[0].id === null
    && logs.some((l) => /WITHOUT ROWID/.test(l) && /tetap NULL/.test(l))
    && !logs.some((l) => /ditambahkan dan diisi dari rowid/.test(l)),
    JSON.stringify(imageRows) + ' | ' + logs.join(' | '));
  check('orphan guard skip for view target logs inheritance risk',
    logs.some((l) => /Penjaga referensi yatim playlists dilewati/.test(l)),
    logs.join(' | '));
  const login = await fetch(base + '/login', { redirect: 'manual' });
  await login.text();
  check('app boots and serves /login with view/virtual tables',
    login.status === 200 || login.status === 302, String(login.status));
}

async function scenarioViewIncomplete() {
  const seed = seedDb();
  seed.exec('CREATE VIEW playlists AS SELECT 1 AS id;');
  seed.close();
  const { base, logs } = await boot(); // must not crash on ADD COLUMN
  check('incomplete view: missing columns logged, no ALTER crash',
    logs.some((l) => /playlists adalah VIEW/.test(l))
    && logs.some((l) => /tidak bisa ditambahkan/.test(l)),
    logs.join(' | '));
  const login = await fetch(base + '/login', { redirect: 'manual' });
  await login.text();
  check('app boots with incomplete view',
    login.status === 200 || login.status === 302, String(login.status));
}

// Generated UPDATE skips logged (Minor 6) --------------------------
async function scenarioGeneratedUpdate() {
  const seed = seedDb();
  seed.exec(`
    CREATE TABLE videos (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT,
      filename TEXT,
      status TEXT GENERATED ALWAYS AS ('transcoding') VIRTUAL);
    CREATE TABLE streams (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT,
      video_id INTEGER, platform TEXT, rtmp_url TEXT, stream_key TEXT,
      audio_id INTEGER GENERATED ALWAYS AS (999) VIRTUAL);
    CREATE TABLE audio_tracks (id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT, filename TEXT);
    INSERT INTO videos (title, filename) VALUES ('v', 'v.mp4');
    INSERT INTO streams (name, video_id) VALUES ('s', 1);
  `);
  seed.close();

  const { db, logs } = await boot();
  check('generated videos.status skip logged',
    logs.some((l) => /videos\.status adalah kolom GENERATED/.test(l)),
    logs.join(' | '));
  check('generated streams.audio_id skip logged',
    logs.some((l) => /streams\.audio_id adalah kolom GENERATED/.test(l)),
    logs.join(' | '));
  const seq = seqOf(db, 'audio_tracks');
  check('generated audio_id orphan still sequence-protected >= 999',
    seq.length === 1 && seq[0].seq >= 999, JSON.stringify(seq));
  const newAudio = db.prepare(
    "INSERT INTO audio_tracks (title, filename) VALUES ('a', 'a.mp3')")
    .run().lastInsertRowid;
  check('new audio track does not inherit generated orphan', newAudio > 999,
    String(newAudio));
}

// Bare sessions table (Minor 1, session store) ----------------------
async function scenarioSessionsBare() {
  const seed = seedDb();
  seed.exec(`
    CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT);
    INSERT INTO sessions DEFAULT VALUES;
  `);
  seed.close();
  const { createSessionStore } = require(path.join(ROOT, 'src', 'sessionStore'));
  class FakeStore {}
  const store = createSessionStore({ Store: FakeStore }, { dir: TMP_DIR });
  const cols = colsOf(store.db, 'sessions');
  check('bare sessions gained sid/expired/sess',
    ['sid', 'expired', 'sess'].every((c) => cols.includes(c)), cols.join(','));
  await new Promise((resolve, reject) => {
    store.set('sid-1', { cookie: {}, user: 'tester' },
      (err) => (err ? reject(err) : resolve()));
  });
  const got = await new Promise((resolve, reject) => {
    store.get('sid-1', (err, sess) => (err ? reject(err) : resolve(sess)));
  });
  check('session set/get works on repaired bare table',
    !!got && got.user === 'tester', JSON.stringify(got));
  clearInterval(store.cleanupTimer);
}

// Healthy fresh DB: nothing repaired, nothing logged ---------------
async function scenarioHealthy() {
  const { db, ensureSchema, logs } = await boot();
  check('fresh DB: no sequence/orphan repair logs',
    !logs.some((l) => /sqlite_sequence .* rusak|Referensi yatim|VIEW|VIRTUAL/.test(l)),
    logs.join(' | '));
  const id = db.prepare("INSERT INTO playlists (name) VALUES ('sehat')")
    .run().lastInsertRowid;
  check('fresh DB first playlist id=1', id === 1, String(id));
  const relogs = [];
  const orig = console.error;
  console.error = (...args) => { relogs.push(args.map(String).join(' ')); };
  try { ensureSchema(); } finally { console.error = orig; }
  check('re-boot healthy DB: no repair logs',
    !relogs.some((l) => /rusak|yatim|GAGAL/.test(l)), relogs.join(' | '));
}

const scenarios = {
  main: scenarioMain,
  'seq-poison': scenarioSeqPoison,
  'bare-tables': scenarioBareTables,
  'mixed-type': scenarioMixedType,
  'comment-autoinc': scenarioCommentAutoinc,
  'quarantine-blocked': scenarioQuarantineBlocked,
  'view-virtual': scenarioViewVirtual,
  'view-incomplete': scenarioViewIncomplete,
  'generated-update': scenarioGeneratedUpdate,
  'sessions-bare': scenarioSessionsBare,
  healthy: scenarioHealthy,
};

(async () => {
  try {
    await scenarios[SCENARIO]();
  } catch (err) {
    failed++;
    console.log('  FAIL  scenario threw: ' + (err && err.stack || err));
  }
  console.log('RESULT: ' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();
