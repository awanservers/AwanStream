// Round 16 regression tests (re-reviewer playlist/judul):
//   Mayor 1: sessions view/virtual/index-named and duplicate sid
//     crashed the session store constructor; an index named like
//     a known table (playlists) crashed ensureSchema before any
//     log. Namespace is detected before CREATE TABLE/prepare;
//     boot continues, objects are never dropped, the store fails
//     through callbacks with a clear error, duplicate sids use a
//     manual upsert and are logged, never deleted.
//   Mayor 2: negative/zero orphans and old-style quarantined
//     values could be allocated to new rows on non-AUTOINCREMENT
//     targets (max(id)+1 climbs through negatives). Unsafe
//     orphans are quarantined below the allocation floor.
//   Mayor 3: quarantine UPDATE ignored by RAISE(IGNORE) trigger
//     was counted as done. Results are verified by recount.
//   Minor 1: literal 'WITHOUT ROWID' faked WITHOUT ROWID
//     detection. Literals/quoted identifiers are blanked and
//     only the tail after the column list is parsed.
//   Minor 2: id backfill ignored by trigger was logged as done.
//     Backfill (and other schema-repair UPDATE/DELETEs) verify.
//
//   node scripts/test-round16-namespace-orphan-negative.js
// ISOLATION: better-sqlite3 redirected to a temp DB, pre-seeded
// BEFORE app boot; scenarios run as child processes of this file
// (R16_SCENARIO) because the db handle is a per-process singleton.

const os = require('os');
const fs = require('fs');
const path = require('path');
const net = require('net');
const Module = require('module');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'awanstream-r16-'));
const TMP_DB = path.join(TMP_DIR, 'test.db');
const SCENARIO = process.env.R16_SCENARIO || 'main';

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
async function boot() {
  const port = await freePort();
  process.env.PORT = String(port);
  process.env.SESSION_SECRET = 'r16-test-secret';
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
  return { db, ensureSchema, logs };
}
function seedDb() {
  const Database = require('better-sqlite3');
  return new Database('ignored-redirected-to-temp');
}
function makeStore() {
  const { createSessionStore } = require(path.join(ROOT, 'src', 'sessionStore'));
  class FakeStore {}
  const logs = [];
  const orig = console.error;
  console.error = (...args) => { logs.push(args.map(String).join(' ')); };
  let store;
  try {
    store = createSessionStore({ Store: FakeStore }, { dir: TMP_DIR });
  } finally {
    console.error = orig;
  }
  return { store, logs };
}
const call = (fn) => new Promise((resolve) => fn((err, val) => resolve({ err, val })));

async function scenarioMain() {
  console.log('[child scenarios]');
  for (const scenario of [
    'sessions-view', 'sessions-virtual', 'sessions-index', 'sessions-dup',
    'index-namespace', 'orphan-negative', 'orphan-zero',
    'quarantine-sequential', 'quarantine-ignore', 'literal-without-rowid',
    'backfill-ignore', 'auto-negative', 'audit-ignore', 'mixed-orphans',
    'healthy',
  ]) {
    const res = spawnSync(process.execPath, [__filename], {
      env: { ...process.env, R16_SCENARIO: scenario },
      encoding: 'utf8',
      timeout: 120000,
    });
    for (const line of (res.stdout || '').split('\n')) {
      if (line.trim()) console.log('  [' + scenario + '] ' + line);
    }
    if (res.stderr) console.log('  [' + scenario + ' stderr] ' + res.stderr.slice(0, 500));
    check('child scenario ' + scenario + ' passes', res.status === 0,
      'exit=' + res.status);
  }
}

async function brokenSessions(kind, seedSql, logRe) {
  const seed = seedDb();
  seed.exec(seedSql);
  seed.close();
  const { store, logs } = makeStore();
  check(kind + ': store constructed without crash', !!store);
  check(kind + ': log explains object is not a plain table',
    logs.some((l) => logRe.test(l) && /tidak dihapus/.test(l)),
    logs.join(' | '));
  const got = await call((cb) => store.get('sid-1', cb));
  check(kind + ': get fails with clear error, not crash',
    !!got.err && /Session store tidak tersedia/.test(got.err.message),
    got.err && got.err.message);
  const set = await call((cb) => store.set('sid-1', { cookie: {} }, cb));
  check(kind + ': set fails with clear error, not crash',
    !!set.err && /Session store tidak tersedia/.test(set.err.message),
    set.err && set.err.message);
  const obj = store.db.prepare(
    "SELECT type, sql FROM sqlite_master WHERE name='sessions' AND type != 'trigger'")
    .get();
  check(kind + ': original object left untouched',
    !!obj && (obj.type !== 'table' || /CREATE VIRTUAL TABLE/i.test(obj.sql || '')),
    JSON.stringify(obj));
  clearInterval(store.cleanupTimer);
}

async function scenarioSessionsDup() {
  const seed = seedDb();
  seed.exec(`
    CREATE TABLE sessions (sid TEXT, expired INTEGER, sess TEXT);
    INSERT INTO sessions VALUES ('a', 9999999999999, '{"cookie":{},"v":1}');
    INSERT INTO sessions VALUES ('a', 9999999999999, '{"cookie":{},"v":2}');
  `);
  seed.close();
  const { store, logs } = makeStore();
  check('dup sid: store constructed without crash', !!store);
  check('dup sid: duplicates logged, not deleted',
    logs.some((l) => /sid duplikat/.test(l) && /tidak dihapus/.test(l))
    && store.db.prepare('SELECT COUNT(*) AS c FROM sessions').get().c === 2,
    logs.join(' | '));
  const set = await call((cb) => store.set('a',
    { cookie: {}, v: 3 }, cb));
  check('dup sid: manual upsert succeeds', !set.err, set.err && set.err.message);
  const rows = store.db.prepare(
    "SELECT sess FROM sessions WHERE sid='a'").all();
  check('dup sid: set updated every copy',
    rows.length === 2 && rows.every((r) => JSON.parse(r.sess).v === 3),
    JSON.stringify(rows));
  const got = await call((cb) => store.get('a', cb));
  check('dup sid: get returns updated session',
    !got.err && got.val && got.val.v === 3, JSON.stringify(got.val));
  const setB = await call((cb) => store.set('b', { cookie: {}, v: 4 }, cb));
  const gotB = await call((cb) => store.get('b', cb));
  check('dup sid: new sid inserts and reads back',
    !setB.err && !gotB.err && gotB.val && gotB.val.v === 4);
  const del = await call((cb) => store.destroy('a', cb));
  check('dup sid: destroy removes every copy',
    !del.err
    && store.db.prepare("SELECT COUNT(*) AS c FROM sessions WHERE sid='a'")
      .get().c === 0);
  clearInterval(store.cleanupTimer);
}

async function scenarioIndexNamespace() {
  const seed = seedDb();
  seed.exec(`
    CREATE TABLE other (a INTEGER);
    CREATE INDEX playlists ON other (a);
    CREATE INDEX folders ON other (a);
    CREATE TRIGGER streams AFTER INSERT ON other BEGIN SELECT 1; END;
  `);
  seed.close();
  const { db, logs } = await boot();
  check('index playlists: boot continues, INDEX logged',
    logs.some((l) => /playlists adalah INDEX/.test(l)
      && /tidak dihapus/.test(l)), logs.join(' | '));
  check('index folders: boot continues, INDEX logged',
    logs.some((l) => /folders adalah INDEX/.test(l)), logs.join(' | '));
  const objs = db.prepare(
    "SELECT type, name FROM sqlite_master WHERE name IN ('playlists','folders')")
    .all();
  check('index objects left untouched',
    objs.length === 2 && objs.every((o) => o.type === 'index'),
    JSON.stringify(objs));
  const streams = db.prepare(
    "SELECT type FROM sqlite_master WHERE name='streams' AND type='table'")
    .get();
  check('trigger named streams does not block streams table', !!streams);
}

async function scenarioOrphanNegative() {
  const seed = seedDb();
  seed.exec(`
    CREATE TABLE playlists (id INTEGER PRIMARY KEY, name TEXT,
      type TEXT NOT NULL DEFAULT 'video');
    INSERT INTO playlists (id, name) VALUES (-5, 'neg');
    CREATE TABLE playlist_items (id INTEGER PRIMARY KEY AUTOINCREMENT,
      playlist_id INTEGER, video_id INTEGER, position INTEGER NOT NULL DEFAULT 0);
    INSERT INTO playlist_items (playlist_id, video_id) VALUES (-4, 1);
  `);
  seed.close();
  const { db, logs } = await boot();
  const item = db.prepare('SELECT playlist_id FROM playlist_items').get();
  check('orphan -4 quarantined below min real id -5',
    item.playlist_id < -5, String(item.playlist_id));
  check('orphan -4 quarantine logged',
    logs.some((l) => /dikarantina/.test(l) && /playlists/.test(l)),
    logs.join(' | '));
  const ids = [];
  for (let i = 0; i < 10; i++) {
    ids.push(Number(db.prepare(
      "INSERT INTO playlists (name) VALUES ('baru')").run().lastInsertRowid));
  }
  check('sequential inserts climb from -4 and never hit quarantine',
    ids[0] === -4 && !ids.includes(item.playlist_id), ids.join(','));
}

async function scenarioOrphanZero() {
  const seed = seedDb();
  seed.exec(`
    CREATE TABLE playlists (id INTEGER PRIMARY KEY, name TEXT,
      type TEXT NOT NULL DEFAULT 'video');
    INSERT INTO playlists (id, name) VALUES (-1, 'neg');
    CREATE TABLE playlist_items (id INTEGER PRIMARY KEY AUTOINCREMENT,
      playlist_id INTEGER, video_id INTEGER, position INTEGER NOT NULL DEFAULT 0);
    INSERT INTO playlist_items (playlist_id, video_id) VALUES (0, 1);
  `);
  seed.close();
  const { db } = await boot();
  const item = db.prepare('SELECT playlist_id FROM playlist_items').get();
  check('orphan 0 quarantined below min real id -1',
    item.playlist_id < -1, String(item.playlist_id));
  const id = Number(db.prepare(
    "INSERT INTO playlists (name) VALUES ('baru')").run().lastInsertRowid);
  check('new playlist gets id 0 without inheriting orphan',
    id === 0 && item.playlist_id !== 0, String(id));
}

async function scenarioQuarantineSequential() {
  const seed = seedDb();
  seed.exec(`
    CREATE TABLE playlists (id INTEGER PRIMARY KEY, name TEXT,
      type TEXT NOT NULL DEFAULT 'video');
    INSERT INTO playlists (id, name) VALUES (-10, 'neg');
    CREATE TABLE playlist_items (id INTEGER PRIMARY KEY AUTOINCREMENT,
      playlist_id INTEGER, video_id INTEGER, position INTEGER NOT NULL DEFAULT 0);
    INSERT INTO playlist_items (playlist_id, video_id) VALUES (5, 1);
  `);
  seed.close();
  const { db, ensureSchema, logs } = await boot();
  const item = db.prepare('SELECT playlist_id FROM playlist_items').get();
  check('orphan 5 quarantined below min real id -10 (not plain -5)',
    item.playlist_id < -10, String(item.playlist_id));
  check('quarantine log does not claim plain negation safety',
    logs.some((l) => /dikarantina ke id negatif di bawah id terkecil/.test(l)),
    logs.join(' | '));
  const ids = [];
  for (let i = 0; i < 12; i++) {
    ids.push(Number(db.prepare(
      "INSERT INTO playlists (name) VALUES ('baru')").run().lastInsertRowid));
  }
  check('12 sequential inserts never reach quarantined value',
    ids[0] === -9 && !ids.includes(item.playlist_id), ids.join(','));
  const before = item.playlist_id;
  const relogs = [];
  const orig = console.error;
  console.error = (...args) => { relogs.push(args.map(String).join(' ')); };
  try { ensureSchema(); } finally { console.error = orig; }
  check('re-boot: quarantined value stable, no re-quarantine log',
    db.prepare('SELECT playlist_id FROM playlist_items').get().playlist_id === before
    && !relogs.some((l) => /dikarantina/.test(l)),
    relogs.join(' | '));
}

async function scenarioQuarantineIgnore() {
  const seed = seedDb();
  seed.exec(`
    CREATE TABLE playlists (id INTEGER PRIMARY KEY, name TEXT,
      type TEXT NOT NULL DEFAULT 'video');
    CREATE TABLE playlist_items (id INTEGER PRIMARY KEY AUTOINCREMENT,
      playlist_id INTEGER, video_id INTEGER, position INTEGER NOT NULL DEFAULT 0);
    INSERT INTO playlist_items (playlist_id, video_id) VALUES (5, 1);
    CREATE TRIGGER block_q BEFORE UPDATE ON playlist_items
      BEGIN SELECT RAISE(IGNORE); END;
  `);
  seed.close();
  const { db, logs } = await boot();
  check('RAISE(IGNORE) quarantine: orphan still 5, data preserved',
    db.prepare('SELECT playlist_id FROM playlist_items').get().playlist_id === 5);
  check('RAISE(IGNORE) quarantine: incomplete + inheritance risk logged',
    logs.some((l) => /TIDAK tuntas/.test(l) && /BISA mewarisi/.test(l)),
    logs.join(' | '));
  check('RAISE(IGNORE) quarantine: summary counts 0 moved, pending risk',
    logs.some((l) => /0 referensi yatim dikarantina/.test(l)
      && /TIDAK bisa dikarantina/.test(l)
      && /berisiko terwarisi/.test(l)), logs.join(' | '));
}

async function scenarioLiteralWithoutRowid() {
  const seed = seedDb();
  seed.exec(`
    CREATE TABLE videos (title TEXT, note TEXT DEFAULT 'WITHOUT ROWID');
    INSERT INTO videos (title) VALUES ('v1');
    CREATE TABLE playlists (name TEXT DEFAULT '-- WITHOUT ROWID /*x*/',
      type TEXT NOT NULL DEFAULT 'video');
    INSERT INTO playlists (name) VALUES ('p1');
    CREATE TABLE folders (id TEXT PRIMARY KEY, name TEXT,
      type TEXT NOT NULL DEFAULT 'video') WITHOUT ROWID;
    INSERT INTO folders (id, name) VALUES ('f1', 'folder');
  `);
  seed.close();
  const { db, logs } = await boot();
  check('literal WITHOUT ROWID: no false WITHOUT ROWID log for videos',
    !logs.some((l) => /videos adalah WITHOUT ROWID/.test(l)
      || /Tabel videos adalah WITHOUT ROWID/.test(l)), logs.join(' | '));
  const video = db.prepare('SELECT id, title FROM videos').get();
  check('literal WITHOUT ROWID: id backfilled from rowid',
    video.id === 1, JSON.stringify(video));
  const playlist = db.prepare('SELECT id, name FROM playlists').get();
  check('literal with comment markers: id backfilled from rowid',
    playlist.id === 1, JSON.stringify(playlist));
  check('real WITHOUT ROWID folders still detected and logged',
    logs.some((l) => /folders adalah WITHOUT ROWID/.test(l)),
    logs.join(' | '));
}

async function scenarioBackfillIgnore() {
  const seed = seedDb();
  seed.exec(`
    CREATE TABLE videos (title TEXT);
    INSERT INTO videos (title) VALUES ('v1');
    CREATE TRIGGER block_b BEFORE UPDATE ON videos
      BEGIN SELECT RAISE(IGNORE); END;
  `);
  seed.close();
  const { db, logs } = await boot();
  const video = db.prepare('SELECT id FROM videos').get();
  check('backfill ignored: id stays NULL, row preserved',
    video.id === null, JSON.stringify(video));
  check('backfill ignored: honest filled 0 of 1 log',
    logs.some((l) => /backfill dari rowid hanya mengisi 0 dari 1/.test(l)
      && /tetap NULL/.test(l)), logs.join(' | '));
  check('backfill ignored: no false filled-from-rowid claim',
    !logs.some((l) => /videos tidak punya kolom id; kolom id ditambahkan dan diisi dari rowid/.test(l)),
    logs.join(' | '));
}

async function scenarioAutoNegative() {
  const seed = seedDb();
  seed.exec(`
    CREATE TABLE playlists (id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT, type TEXT NOT NULL DEFAULT 'video');
    INSERT INTO playlists (id, name) VALUES (-5, 'neg');
    DELETE FROM sqlite_sequence WHERE name = 'playlists';
    CREATE TABLE playlist_items (id INTEGER PRIMARY KEY AUTOINCREMENT,
      playlist_id INTEGER, video_id INTEGER, position INTEGER NOT NULL DEFAULT 0);
    INSERT INTO playlist_items (playlist_id, video_id) VALUES (-4, 1);
  `);
  seed.close();
  const { db, logs } = await boot();
  check('AUTO negative: missing sequence floored and logged',
    logs.some((l) => /sqlite_sequence playlists tidak ada/.test(l)),
    logs.join(' | '));
  const id = Number(db.prepare(
    "INSERT INTO playlists (name) VALUES ('baru')").run().lastInsertRowid);
  check('AUTO negative: new id positive, orphan -4 not inherited',
    id >= 1, String(id));
}

async function scenarioAuditIgnore() {
  const seed = seedDb();
  seed.exec(`
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
    INSERT INTO settings VALUES ('ai_api_key', 'secret-lama');
    CREATE TRIGGER block_del BEFORE DELETE ON settings
      BEGIN SELECT RAISE(IGNORE); END;
    CREATE TABLE videos (id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT, filename TEXT, status TEXT NOT NULL DEFAULT 'uploaded');
    INSERT INTO videos (title, filename, status)
      VALUES ('v', 'v.mp4', 'transcoding');
    CREATE TRIGGER block_upd BEFORE UPDATE ON videos
      BEGIN SELECT RAISE(IGNORE); END;
  `);
  seed.close();
  const { logs } = await boot();
  check('settings AI cleanup ignored: logged honestly',
    logs.some((l) => /pengaturan AI lama di settings tidak tuntas/.test(l)),
    logs.join(' | '));
  check('videos transcoding reset ignored: logged honestly',
    logs.some((l) => /Reset status transcoding videos tidak tuntas/.test(l)),
    logs.join(' | '));
}

async function scenarioMixedOrphans() {
  const seed = seedDb();
  seed.exec(`
    CREATE TABLE playlists (id INTEGER PRIMARY KEY, name TEXT,
      type TEXT NOT NULL DEFAULT 'video');
    INSERT INTO playlists (id, name) VALUES (-10, 'neg');
    CREATE TABLE playlist_items (id INTEGER PRIMARY KEY AUTOINCREMENT,
      playlist_id INTEGER, video_id INTEGER, position INTEGER NOT NULL DEFAULT 0);
    INSERT INTO playlist_items (playlist_id, video_id) VALUES (-9, 1);
    INSERT INTO playlist_items (playlist_id, video_id) VALUES (0, 2);
    INSERT INTO playlist_items (playlist_id, video_id) VALUES (5, 3);
  `);
  seed.close();
  const { db } = await boot();
  const vals = db.prepare(
    'SELECT playlist_id FROM playlist_items ORDER BY video_id')
    .all().map((r) => r.playlist_id);
  check('mixed orphans -9/0/5 all quarantined below -10, distinct',
    vals.every((v) => v < -10) && new Set(vals).size === 3,
    vals.join(','));
  const ids = [];
  for (let i = 0; i < 16; i++) {
    ids.push(Number(db.prepare(
      "INSERT INTO playlists (name) VALUES ('baru')").run().lastInsertRowid));
  }
  check('mixed orphans: sequential inserts never inherit',
    !ids.some((id) => vals.includes(id)), ids.join(','));
}

async function scenarioHealthy() {
  const { db, ensureSchema, logs } = await boot();
  check('fresh DB: no repair/namespace logs',
    !logs.some((l) => /rusak|yatim|INDEX|VIEW|VIRTUAL|dikarantina|TIDAK tuntas|duplikat/.test(l)),
    logs.join(' | '));
  const id = db.prepare("INSERT INTO playlists (name) VALUES ('sehat')")
    .run().lastInsertRowid;
  check('fresh DB first playlist id=1', id === 1, String(id));
  const relogs = [];
  const orig = console.error;
  console.error = (...args) => { relogs.push(args.map(String).join(' ')); };
  try { ensureSchema(); } finally { console.error = orig; }
  check('re-boot healthy DB: no repair logs',
    !relogs.some((l) => /rusak|yatim|GAGAL|dikarantina|TIDAK tuntas/.test(l)),
    relogs.join(' | '));
}

const scenarios = {
  main: scenarioMain,
  'sessions-view': () => brokenSessions('sessions view',
    'CREATE VIEW sessions AS SELECT 1 AS x;', /sessions adalah VIEW/),
  'sessions-virtual': () => brokenSessions('sessions virtual',
    'CREATE VIRTUAL TABLE sessions USING fts5(x);',
    /sessions adalah VIRTUAL TABLE/),
  'sessions-index': () => brokenSessions('sessions index',
    'CREATE TABLE other (a INTEGER); CREATE INDEX sessions ON other (a);',
    /sessions adalah INDEX/),
  'sessions-dup': scenarioSessionsDup,
  'index-namespace': scenarioIndexNamespace,
  'orphan-negative': scenarioOrphanNegative,
  'orphan-zero': scenarioOrphanZero,
  'quarantine-sequential': scenarioQuarantineSequential,
  'quarantine-ignore': scenarioQuarantineIgnore,
  'literal-without-rowid': scenarioLiteralWithoutRowid,
  'backfill-ignore': scenarioBackfillIgnore,
  'auto-negative': scenarioAutoNegative,
  'audit-ignore': scenarioAuditIgnore,
  'mixed-orphans': scenarioMixedOrphans,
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
