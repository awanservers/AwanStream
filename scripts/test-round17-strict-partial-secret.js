// Round 17 regression tests (re-reviewer playlist/judul):
//   Mayor A: STRICT legacy tables missing columns crashed boot
//     (ADD COLUMN created_at DATETIME on a STRICT table).
//     STRICT is detected from the definition tail only (literal
//     'STRICT' / column named strict / comment do not fake it)
//     and added columns use STRICT-legal types with the same
//     semantics; one odd table never kills boot.
//   Mayor B: a PARTIAL unique index named idx_<table>_id_unique
//     (or expression/collation-mismatched) passed verification
//     while duplicate ids entered and FK inserts failed with
//     "foreign key mismatch" and no log. Only a full unique
//     index counts; another valid index is found, a full index
//     is created under an alternate name when possible, and
//     otherwise the risk is logged and objects are untouched.
//     Sessions partial-unique sid falls back to a working
//     manual upsert instead of a broken store.
//   Mayor C: migrateSecrets UPDATE ignored by RAISE(IGNORE)
//     left plaintext secrets at rest with no log. Results are
//     verified by re-reading; failures log table/column/count/
//     ids, never the secret value. Boot reconcile UPDATE/DELETE
//     paths verify the same way.
//   Minor: int64 sample ids in quarantine logs are precise
//     (BigInt), and the no-room-near-int64-min log explains the
//     risk in operator terms without binding-error jargon.
//
//   node scripts/test-round17-strict-partial-secret.js
// ISOLATION: better-sqlite3 redirected to a temp DB, pre-seeded
// BEFORE app boot; scenarios run as child processes of this file
// (R17_SCENARIO) because the db handle is a per-process singleton.

const os = require('os');
const fs = require('fs');
const path = require('path');
const net = require('net');
const Module = require('module');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'awanstream-r17-'));
const TMP_DB = path.join(TMP_DIR, 'test.db');
const SCENARIO = process.env.R17_SCENARIO || 'main';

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
  process.env.SESSION_SECRET = 'r17-test-secret-not-real';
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
const colType = (db, table, col) => {
  const row = db.prepare('PRAGMA table_xinfo(' + table + ')').all()
    .find((c) => String(c.name).toLowerCase() === col);
  return row ? String(row.type).toUpperCase() : null;
};

async function scenarioMain() {
  console.log('[child scenarios]');
  for (const scenario of [
    'strict-playlists', 'strict-streams', 'strict-others',
    'strict-fake-literal', 'strict-without-rowid', 'strict-sessions',
    'partial-unique-dup', 'partial-unique-fixed', 'full-unique-other',
    'wrong-form-unique', 'sessions-partial', 'sessions-partial-dup',
    'sessions-expression', 'migrate-secrets-ignore',
    'migrate-secrets-healthy', 'reconcile-ignore',
    'int64-log', 'int64-min-room', 'healthy',
  ]) {
    const res = spawnSync(process.execPath, [__filename], {
      env: { ...process.env, R17_SCENARIO: scenario },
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

async function scenarioStrictPlaylists() {
  const seed = seedDb();
  seed.exec("CREATE TABLE playlists(id INTEGER PRIMARY KEY, name TEXT) STRICT");
  seed.exec("INSERT INTO playlists VALUES (1, 'lama')");
  seed.close();
  const { db, logs } = await boot();
  check('STRICT playlists: boot did not crash, row intact',
    db.prepare('SELECT name FROM playlists WHERE id=1').get().name === 'lama');
  check('STRICT playlists: created_at added as TEXT',
    colType(db, 'playlists', 'created_at') === 'TEXT',
    colType(db, 'playlists', 'created_at'));
  check('STRICT playlists: other columns added with legal types',
    colType(db, 'playlists', 'loop_playlist') === 'INTEGER'
    && colType(db, 'playlists', 'type') === 'TEXT'
    && colType(db, 'playlists', 'user_id') === 'INTEGER');
  check('STRICT playlists: no column migration failure log',
    !logs.some((l) => /Migrasi kolom playlists/.test(l)), logs.join(' | '));
  const id = db.prepare("INSERT INTO playlists (name) VALUES ('baru')")
    .run().lastInsertRowid;
  db.prepare('UPDATE playlists SET created_at=CURRENT_TIMESTAMP WHERE id=?').run(id);
  check('STRICT playlists: insert + timestamp update work',
    typeof db.prepare('SELECT created_at FROM playlists WHERE id=?')
      .get(id).created_at === 'string');
  let strictEnforced = false;
  try {
    db.prepare("INSERT INTO playlists (name, loop_playlist) VALUES (?, 'abc')")
      .run('salah tipe');
  } catch (_) { strictEnforced = true; }
  check('STRICT playlists: table is still STRICT', strictEnforced);
}

async function scenarioStrictStreams() {
  const seed = seedDb();
  seed.exec('CREATE TABLE streams(id INTEGER PRIMARY KEY, name TEXT) STRICT');
  seed.exec("INSERT INTO streams VALUES (1, 'lama')");
  seed.close();
  const { db, logs } = await boot();
  check('STRICT streams: started_at/stopped_at/created_at are TEXT',
    colType(db, 'streams', 'started_at') === 'TEXT'
    && colType(db, 'streams', 'stopped_at') === 'TEXT'
    && colType(db, 'streams', 'created_at') === 'TEXT',
    colType(db, 'streams', 'started_at'));
  check('STRICT streams: no column migration failure log',
    !logs.some((l) => /Migrasi kolom streams/.test(l)), logs.join(' | '));
  const id = db.prepare(`INSERT INTO streams
    (name, video_id, platform, rtmp_url, stream_key)
    VALUES ('baru', NULL, 'youtube', 'rtmp://x', 'enc:v1:dummy')`)
    .run().lastInsertRowid;
  db.prepare('UPDATE streams SET started_at=CURRENT_TIMESTAMP WHERE id=?').run(id);
  check('STRICT streams: insert + started_at update work',
    typeof db.prepare('SELECT started_at FROM streams WHERE id=?')
      .get(id).started_at === 'string');
}

async function scenarioStrictOthers() {
  const seed = seedDb();
  seed.exec('CREATE TABLE schedules(id INTEGER PRIMARY KEY) STRICT');
  seed.exec("CREATE TABLE videos(id INTEGER PRIMARY KEY, title TEXT, filename TEXT) STRICT");
  seed.exec("INSERT INTO videos VALUES (1, 'v', 'v.mp4')");
  seed.exec("CREATE TABLE users(id INTEGER PRIMARY KEY, username TEXT, password_hash TEXT) STRICT");
  seed.exec("INSERT INTO users VALUES (1, 'admin', 'hash')");
  seed.exec('CREATE TABLE youtube_accounts(id INTEGER PRIMARY KEY) STRICT');
  seed.exec('CREATE TABLE folders(id INTEGER PRIMARY KEY, name TEXT) STRICT');
  seed.exec("INSERT INTO folders VALUES (1, 'folder lama')");
  seed.exec('CREATE TABLE settings(key TEXT PRIMARY KEY) STRICT');
  seed.exec("INSERT INTO settings VALUES ('ai_api_key')");
  seed.exec("CREATE TABLE audio_tracks(id INTEGER PRIMARY KEY, title TEXT, filename TEXT) STRICT");
  seed.exec('CREATE TABLE images(id INTEGER PRIMARY KEY, title TEXT, filename TEXT) STRICT');
  seed.exec('CREATE TABLE stream_history(id INTEGER PRIMARY KEY) STRICT');
  seed.exec('CREATE TABLE youtube_templates(id INTEGER PRIMARY KEY, title TEXT) STRICT');
  seed.exec('CREATE TABLE playlist_title_items(id INTEGER PRIMARY KEY, playlist_id INTEGER, title TEXT) STRICT');
  seed.close();
  const { db, logs } = await boot();
  const expectations = [
    ['schedules', 'start_at', 'TEXT'], ['schedules', 'duration_hours', 'REAL'],
    ['videos', 'created_at', 'TEXT'], ['videos', 'duration_seconds', 'REAL'],
    ['users', 'created_at', 'TEXT'], ['users', 'last_login_at', 'TEXT'],
    ['youtube_accounts', 'last_validated_at', 'TEXT'],
    ['folders', 'created_at', 'TEXT'], ['folders', 'type', 'TEXT'],
    ['settings', 'value', 'TEXT'],
    ['audio_tracks', 'created_at', 'TEXT'],
    ['images', 'created_at', 'TEXT'],
    ['stream_history', 'started_at', 'TEXT'],
    ['youtube_templates', 'created_at', 'TEXT'],
    ['playlist_title_items', 'created_at', 'TEXT'],
  ];
  for (const [table, col, type] of expectations) {
    check('STRICT ' + table + '.' + col + ' added as ' + type,
      colType(db, table, col) === type, colType(db, table, col));
  }
  check('STRICT others: no column migration failure log',
    !logs.some((l) => /Migrasi kolom .* gagal/.test(l)), logs.join(' | '));
  check('STRICT folders: legacy row inferred, not stranded',
    db.prepare('SELECT type FROM folders WHERE id=1').get().type === 'video');
  check('STRICT settings: legacy AI key row cleaned',
    db.prepare("SELECT COUNT(*) AS c FROM settings WHERE key='ai_api_key'")
      .get().c === 0);
  db.prepare("INSERT INTO settings (key, value) VALUES ('k', 'v')").run();
  db.prepare("INSERT INTO schedules (start_at) VALUES ('2026-01-01T00:00:00Z')").run();
  check('STRICT others: inserts into migrated tables work', true);
}

async function scenarioStrictFakeLiteral() {
  const seed = seedDb();
  // Literal 'STRICT', a column named strict, and a tail comment:
  // none of them make this a STRICT table.
  seed.exec(`CREATE TABLE playlists(id INTEGER PRIMARY KEY,
    name TEXT DEFAULT 'STRICT', strict TEXT) /* STRICT */`);
  seed.exec('INSERT INTO playlists (id) VALUES (1)');
  seed.close();
  const { db } = await boot();
  check('fake STRICT: created_at keeps declared DATETIME type',
    colType(db, 'playlists', 'created_at') === 'DATETIME',
    colType(db, 'playlists', 'created_at'));
  check('fake STRICT: row intact',
    db.prepare('SELECT name FROM playlists WHERE id=1').get().name === 'STRICT');
}

async function scenarioStrictWithoutRowid() {
  const seed = seedDb();
  seed.exec('CREATE TABLE playlists(id TEXT PRIMARY KEY, name TEXT) WITHOUT ROWID, STRICT');
  seed.exec("INSERT INTO playlists VALUES ('a', 'lama')");
  seed.close();
  const { db } = await boot();
  check('STRICT+WITHOUT ROWID: created_at added as TEXT',
    colType(db, 'playlists', 'created_at') === 'TEXT',
    colType(db, 'playlists', 'created_at'));
  check('STRICT+WITHOUT ROWID: row intact',
    db.prepare("SELECT name FROM playlists WHERE id='a'").get().name === 'lama');
}

async function scenarioStrictSessions() {
  const seed = seedDb();
  seed.exec('CREATE TABLE sessions(sid TEXT PRIMARY KEY) STRICT');
  seed.close();
  const { store } = makeStore();
  check('STRICT sessions: store not broken', !store.broken, store.broken);
  const set = await call((cb) => store.set('sid-1', { cookie: {}, user: 1 }, cb));
  check('STRICT sessions: set works', !set.err, set.err && set.err.message);
  const got = await call((cb) => store.get('sid-1', cb));
  check('STRICT sessions: get works', !got.err && got.val && got.val.user === 1,
    JSON.stringify(got));
  clearInterval(store.cleanupTimer);
}

async function scenarioPartialUniqueDup() {
  const seed = seedDb();
  seed.exec('CREATE TABLE playlists(id INTEGER, name TEXT)');
  seed.exec('CREATE UNIQUE INDEX idx_playlists_id_unique ON playlists(id) WHERE id > 0');
  seed.exec("INSERT INTO playlists VALUES (-5, 'a'), (-5, 'b')");
  seed.close();
  const { db, logs } = await boot();
  check('partial unique + duplicates: risk logged explicitly',
    logs.some((l) => /Unique index penuh id tabel playlists TIDAK terpasang/.test(l)
      && /foreign key mismatch/.test(l)), logs.join(' | '));
  check('partial unique + duplicates: data untouched',
    db.prepare('SELECT COUNT(*) AS c FROM playlists WHERE id=-5').get().c === 2);
  const idx = db.prepare("SELECT sql FROM sqlite_master WHERE name='idx_playlists_id_unique'")
    .get();
  check('partial unique + duplicates: original index not dropped/altered',
    !!idx && /WHERE id > 0/.test(idx.sql), idx && idx.sql);
  db.exec('CREATE TABLE child17(pid INTEGER REFERENCES playlists(id))');
  let mismatch = false;
  try { db.exec('INSERT INTO child17 VALUES (1)'); }
  catch (err) { mismatch = /foreign key mismatch/.test(err.message); }
  check('partial unique + duplicates: FK mismatch is real (log was honest)',
    mismatch);
}

async function scenarioPartialUniqueFixed() {
  const seed = seedDb();
  seed.exec('CREATE TABLE playlists(id INTEGER, name TEXT)');
  seed.exec('CREATE UNIQUE INDEX idx_playlists_id_unique ON playlists(id) WHERE id > 0');
  seed.exec("INSERT INTO playlists VALUES (1, 'a'), (-5, 'b')");
  seed.close();
  const { db, logs } = await boot();
  check('partial unique, no duplicates: no risk log',
    !logs.some((l) => /Unique index penuh id tabel playlists TIDAK/.test(l)),
    logs.join(' | '));
  let dupBlocked = false;
  try { db.exec("INSERT INTO playlists VALUES (-5, 'duplikat')"); }
  catch (_) { dupBlocked = true; }
  check('partial unique, no duplicates: full unique now blocks dup id',
    dupBlocked);
  db.exec('CREATE TABLE child17(pid INTEGER REFERENCES playlists(id))');
  db.exec('INSERT INTO child17 VALUES (-5)');
  let fkNormal = false;
  try { db.exec('INSERT INTO child17 VALUES (12345)'); }
  catch (err) { fkNormal = /FOREIGN KEY constraint failed/.test(err.message); }
  check('partial unique fixed: FK parent works (normal FK error, no mismatch)',
    fkNormal);
  const idx = db.prepare("SELECT sql FROM sqlite_master WHERE name='idx_playlists_id_unique'")
    .get();
  check('partial unique fixed: original partial index left in place',
    !!idx && /WHERE id > 0/.test(idx.sql), idx && idx.sql);
}

async function scenarioFullUniqueOther() {
  const seed = seedDb();
  seed.exec('CREATE TABLE playlists(id INTEGER, name TEXT)');
  seed.exec('CREATE UNIQUE INDEX my_own_unique ON playlists(id)');
  seed.exec("INSERT INTO playlists VALUES (1, 'a')");
  seed.close();
  const { db, logs } = await boot();
  check('full unique under other name: no risk log',
    !logs.some((l) => /Unique index penuh id tabel playlists TIDAK/.test(l)),
    logs.join(' | '));
  let dupBlocked = false;
  try { db.exec("INSERT INTO playlists VALUES (1, 'duplikat')"); }
  catch (_) { dupBlocked = true; }
  check('full unique under other name: duplicates blocked', dupBlocked);
}

async function scenarioWrongFormUnique() {
  const seed = seedDb();
  seed.exec('CREATE TABLE playlists(id INTEGER, name TEXT)');
  seed.exec('CREATE UNIQUE INDEX idx_playlists_id_unique ON playlists(id COLLATE NOCASE)');
  seed.exec("INSERT INTO playlists VALUES (1, 'a')");
  seed.exec('CREATE TABLE folders(id INTEGER, name TEXT, type TEXT, created_at DATETIME)');
  seed.exec('CREATE UNIQUE INDEX idx_folders_id_unique ON folders(abs(id))');
  seed.exec("INSERT INTO folders VALUES (1, 'f', 'video', NULL)");
  seed.close();
  const { db, logs } = await boot();
  check('collation/expression unique: no risk log after alternate index',
    !logs.some((l) => /Unique index penuh id tabel (playlists|folders) TIDAK/.test(l)),
    logs.join(' | '));
  db.exec('CREATE TABLE child17(pid INTEGER REFERENCES playlists(id))');
  db.exec('INSERT INTO child17 VALUES (1)');
  db.exec('CREATE TABLE child17f(fid INTEGER REFERENCES folders(id))');
  db.exec('INSERT INTO child17f VALUES (1)');
  check('collation/expression unique: FK parents work', true);
  let dupBlocked = false;
  try { db.exec("INSERT INTO folders VALUES (1, 'duplikat', 'video', NULL)"); }
  catch (_) { dupBlocked = true; }
  check('expression unique: duplicate folder id blocked', dupBlocked);
}

async function sessionsRoundtrip(store, label) {
  const set1 = await call((cb) => store.set('aaa', { cookie: {}, user: 1 }, cb));
  check(label + ': set new sid works', !set1.err, set1.err && set1.err.message);
  const set2 = await call((cb) => store.set('aaa', { cookie: {}, user: 2 }, cb));
  check(label + ': set existing sid works', !set2.err, set2.err && set2.err.message);
  const got = await call((cb) => store.get('aaa', cb));
  check(label + ': get returns updated session',
    !got.err && got.val && got.val.user === 2, JSON.stringify(got));
  const touch = await call((cb) => store.touch('aaa', { cookie: {} }, cb));
  check(label + ': touch works', !touch.err, touch.err && touch.err.message);
  const destroy = await call((cb) => store.destroy('aaa', cb));
  check(label + ': destroy works', !destroy.err,
    destroy.err && destroy.err.message);
  const gone = await call((cb) => store.get('aaa', cb));
  check(label + ': session gone after destroy', !gone.err && !gone.val);
}

async function scenarioSessionsPartial() {
  const seed = seedDb();
  seed.exec('CREATE TABLE sessions(sid TEXT, expired INTEGER, sess TEXT)');
  seed.exec("CREATE UNIQUE INDEX idx_sessions_sid_unique ON sessions(sid) WHERE sid > 'm'");
  seed.exec(`INSERT INTO sessions VALUES ('zzz', ${Date.now() + 60000}, '{"cookie":{},"user":9}')`);
  seed.close();
  const { store, logs } = makeStore();
  check('sessions partial unique: store not broken', !store.broken, store.broken);
  const got = await call((cb) => store.get('zzz', cb));
  check('sessions partial unique: existing session readable',
    !got.err && got.val && got.val.user === 9, JSON.stringify(got));
  await sessionsRoundtrip(store, 'sessions partial unique');
  const idx = store.db.prepare(
    "SELECT sql FROM sqlite_master WHERE name='idx_sessions_sid_unique'").get();
  check('sessions partial unique: original index untouched',
    !!idx && /WHERE sid > 'm'/.test(idx.sql), idx && idx.sql);
  check('sessions partial unique: no broken-store log',
    !logs.some((l) => /akan gagal/.test(l)), logs.join(' | '));
  clearInterval(store.cleanupTimer);
}

async function scenarioSessionsPartialDup() {
  const seed = seedDb();
  seed.exec('CREATE TABLE sessions(sid TEXT, expired INTEGER, sess TEXT)');
  seed.exec("CREATE UNIQUE INDEX idx_sessions_sid_unique ON sessions(sid) WHERE sid > 'm'");
  const exp = Date.now() + 60000;
  seed.exec(`INSERT INTO sessions VALUES ('aaa', ${exp}, '{"cookie":{},"user":1}')`);
  seed.exec(`INSERT INTO sessions VALUES ('aaa', ${exp}, '{"cookie":{},"user":1}')`);
  seed.close();
  const { store, logs } = makeStore();
  check('sessions partial+dup: store not broken (manual upsert)',
    !store.broken, store.broken);
  check('sessions partial+dup: manual path logged',
    logs.some((l) => /manual UPDATE\/INSERT/.test(l)), logs.join(' | '));
  await sessionsRoundtrip(store, 'sessions partial+dup');
  clearInterval(store.cleanupTimer);
}

async function scenarioSessionsExpression() {
  const seed = seedDb();
  seed.exec('CREATE TABLE sessions(sid TEXT, expired INTEGER, sess TEXT)');
  seed.exec('CREATE UNIQUE INDEX idx_sessions_sid_unique ON sessions(lower(sid))');
  seed.close();
  const { store } = makeStore();
  check('sessions expression unique: store not broken', !store.broken,
    store.broken);
  await sessionsRoundtrip(store, 'sessions expression unique');
  clearInterval(store.cleanupTimer);
}

async function scenarioMigrateSecretsIgnore() {
  const secret = 'PLAINTEXT-SECRET-DO-NOT-LOG-xyz';
  const seed = seedDb();
  seed.exec(`CREATE TABLE streams(id INTEGER PRIMARY KEY, name TEXT,
    video_id INTEGER, platform TEXT, rtmp_url TEXT, stream_key TEXT)`);
  seed.prepare('INSERT INTO streams VALUES (1, ?, NULL, ?, ?, ?)')
    .run('s', 'youtube', 'rtmp://x', secret);
  seed.exec(`CREATE TRIGGER block_stream_update BEFORE UPDATE ON streams
    BEGIN SELECT RAISE(IGNORE); END`);
  seed.exec(`CREATE TABLE youtube_accounts(id INTEGER PRIMARY KEY,
    channel_id TEXT, access_token TEXT, refresh_token TEXT)`);
  seed.prepare('INSERT INTO youtube_accounts VALUES (1, ?, ?, ?)')
    .run('UCx', 'plain-access-token-xyz', 'plain-refresh-token-xyz');
  seed.close();
  const { db, logs } = await boot();
  const joined = logs.join('\n');
  check('migrateSecrets RAISE(IGNORE): plaintext survival logged',
    logs.some((l) => /Migrasi enkripsi streams\.stream_key TIDAK tuntas/.test(l)
      && /plaintext/.test(l) && /id=1/.test(l)
      // Round 18: per-row identity + changes=0, trigger only
      // named as a possibility, never as proven fact.
      && /rowid=1/.test(l) && /changes=0/.test(l)
      && /kemungkinan trigger/.test(l)), joined);
  check('migrateSecrets RAISE(IGNORE): secret value never logged',
    !joined.includes(secret)
    && !joined.includes('plain-access-token-xyz')
    && !joined.includes('plain-refresh-token-xyz'));
  check('migrateSecrets RAISE(IGNORE): stream_key really still plaintext',
    db.prepare('SELECT stream_key FROM streams WHERE id=1').get()
      .stream_key === secret);
  const yt = db.prepare('SELECT access_token, refresh_token FROM youtube_accounts WHERE id=1').get();
  check('migrateSecrets: unblocked tokens encrypted',
    yt.access_token.startsWith('enc:v1:')
    && yt.refresh_token.startsWith('enc:v1:'));
  const { decryptSecret } = require(path.join(ROOT, 'src', 'secretBox'));
  check('migrateSecrets: encrypted token decrypts back',
    decryptSecret(yt.refresh_token) === 'plain-refresh-token-xyz');
}

async function scenarioMigrateSecretsHealthy() {
  const seed = seedDb();
  seed.exec(`CREATE TABLE streams(id INTEGER PRIMARY KEY, name TEXT,
    video_id INTEGER, platform TEXT, rtmp_url TEXT, stream_key TEXT)`);
  seed.prepare('INSERT INTO streams VALUES (1, ?, NULL, ?, ?, ?)')
    .run('s', 'youtube', 'rtmp://x', 'healthy-plain-key-xyz');
  seed.close();
  const { db, logs } = await boot();
  const stored = db.prepare('SELECT stream_key FROM streams WHERE id=1')
    .get().stream_key;
  check('migrateSecrets healthy: key encrypted at rest',
    stored.startsWith('enc:v1:'));
  check('migrateSecrets healthy: no failure log, no value logged',
    !logs.some((l) => /Migrasi enkripsi/.test(l))
    && !logs.join('\n').includes('healthy-plain-key-xyz'),
    logs.join(' | '));
}

async function scenarioReconcileIgnore() {
  const seed = seedDb();
  seed.exec(`CREATE TABLE streams(id INTEGER PRIMARY KEY, name TEXT,
    status TEXT, stream_key TEXT)`);
  seed.exec("INSERT INTO streams VALUES (1, 's', 'running', 'enc:v1:dummy')");
  seed.exec(`CREATE TRIGGER blk_streams BEFORE UPDATE ON streams
    BEGIN SELECT RAISE(IGNORE); END`);
  seed.exec(`CREATE TABLE audio_tracks(id INTEGER PRIMARY KEY, title TEXT,
    filename TEXT, status TEXT, prior_status TEXT)`);
  seed.exec("INSERT INTO audio_tracks VALUES (1, 'a', 'a.mp3', 'normalizing', 'uploaded')");
  seed.exec(`CREATE TRIGGER blk_audio BEFORE UPDATE ON audio_tracks
    BEGIN SELECT RAISE(IGNORE); END`);
  seed.exec(`CREATE TABLE youtube_accounts(id INTEGER PRIMARY KEY,
    channel_id TEXT, refresh_token TEXT, validation_state TEXT)`);
  seed.exec("INSERT INTO youtube_accounts VALUES (1, NULL, 'enc:v1:dummy', 'unknown')");
  seed.exec(`CREATE TRIGGER blk_yt BEFORE UPDATE ON youtube_accounts
    BEGIN SELECT RAISE(IGNORE); END`);
  seed.exec(`CREATE TABLE youtube_uploads(id INTEGER PRIMARY KEY,
    video_id INTEGER, status TEXT, resumable_session_enc TEXT)`);
  seed.exec("INSERT INTO youtube_uploads VALUES (1, 1, 'uploading', NULL)");
  seed.exec(`CREATE TRIGGER blk_yup BEFORE UPDATE ON youtube_uploads
    BEGIN SELECT RAISE(IGNORE); END`);
  seed.exec(`CREATE TABLE schedules(id INTEGER PRIMARY KEY, stream_id INTEGER,
    start_at TEXT, stop_at TEXT, status TEXT, schedule_type TEXT,
    daily_time_start TEXT)`);
  seed.exec(`INSERT INTO schedules VALUES
    (1, 1, '2020-01-01T00:00:00Z', NULL, 'started', 'once', NULL)`);
  seed.exec(`CREATE TRIGGER blk_sched BEFORE UPDATE ON schedules
    BEGIN SELECT RAISE(IGNORE); END`);
  seed.close();
  const { logs } = await boot();
  const joined = logs.join('\n');
  check('reconcile ignore: streams running reset failure logged',
    /Reset status running saat boot tidak tuntas/.test(joined), joined);
  check('reconcile ignore: audio restore failure logged',
    /Pemulihan status audio saat boot tidak tuntas/.test(joined), joined);
  check('reconcile ignore: youtube ghost marking failure logged',
    /Penandaan akun hantu invalid saat boot tidak tuntas/.test(joined), joined);
  check('reconcile ignore: youtube upload marking failure logged',
    /Penandaan error upload id=1 tidak tuntas/.test(joined), joined);
  check('reconcile ignore: scheduler reconcile failure logged',
    /Rekonsiliasi jadwal saat boot .* tidak tuntas/.test(joined), joined);
}

async function scenarioInt64Log() {
  const seed = seedDb();
  seed.exec('CREATE TABLE playlists(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT)');
  seed.exec(`CREATE TABLE playlist_items(id INTEGER PRIMARY KEY,
    playlist_id INTEGER, video_id INTEGER, position INTEGER)`);
  seed.exec('INSERT INTO playlist_items VALUES (1, 9223372036854775807, NULL, 0)');
  seed.close();
  const { db, logs } = await boot();
  const joined = logs.join('\n');
  check('int64 orphan: sample id logged precisely',
    joined.includes('9223372036854775807'), joined);
  check('int64 orphan: no float-rounded id in log',
    !joined.includes('9223372036854776000'), joined);
  const row = db.prepare('SELECT playlist_id FROM playlist_items WHERE id=1')
    .safeIntegers(true).get();
  check('int64 orphan: quarantined by negation, data preserved',
    String(row.playlist_id) === '-9223372036854775807',
    String(row.playlist_id));
}

async function scenarioInt64MinRoom() {
  const seed = seedDb();
  seed.exec('CREATE TABLE playlists(id INTEGER PRIMARY KEY, name TEXT)');
  seed.prepare('INSERT INTO playlists (id, name) VALUES (?, ?)')
    .run(-9223372036854775807n, 'dekat min');
  seed.exec(`CREATE TABLE playlist_items(id INTEGER PRIMARY KEY,
    playlist_id INTEGER, video_id INTEGER, position INTEGER)`);
  seed.prepare('INSERT INTO playlist_items VALUES (1, ?, NULL, 0)')
    .run(-9223372036854775806n);
  seed.exec('INSERT INTO playlist_items VALUES (2, 5, NULL, 0)');
  seed.close();
  const { db, logs } = await boot();
  const joined = logs.join('\n');
  check('int64-min room: operator wording explains the risk',
    /sangat dekat dengan batas bawah/.test(joined)
    && /berisiko terwarisi/.test(joined), joined);
  check('int64-min room: no BigInt binding jargon in log',
    !/bigint|binding/i.test(joined), joined);
  check('int64-min room: sample id precise',
    joined.includes('-9223372036854775806')
    && !joined.includes('9223372036854776000'), joined);
  const rows = db.prepare(
    'SELECT playlist_id FROM playlist_items ORDER BY id')
    .safeIntegers(true).all().map((r) => String(r.playlist_id));
  check('int64-min room: orphan data untouched',
    rows[0] === '-9223372036854775806' && rows[1] === '5',
    rows.join(','));
}

async function scenarioHealthy() {
  const { db, ensureSchema, logs } = await boot();
  check('healthy: no repair/migration failure logs',
    !logs.some((l) => /rusak|yatim|dikarantina|TIDAK tuntas|TIDAK terpasang|Migrasi kolom .* gagal|plaintext|duplikat/.test(l)),
    logs.join(' | '));
  const id = db.prepare("INSERT INTO playlists (name) VALUES ('sehat')")
    .run().lastInsertRowid;
  check('healthy: first playlist id=1', id === 1, String(id));
  const relogs = [];
  const orig = console.error;
  console.error = (...args) => { relogs.push(args.map(String).join(' ')); };
  try { ensureSchema(); } finally { console.error = orig; }
  check('healthy: re-boot ensureSchema has no repair logs',
    !relogs.some((l) => /rusak|yatim|GAGAL|dikarantina|TIDAK/.test(l)),
    relogs.join(' | '));
}

const SCENARIOS = {
  main: scenarioMain,
  'strict-playlists': scenarioStrictPlaylists,
  'strict-streams': scenarioStrictStreams,
  'strict-others': scenarioStrictOthers,
  'strict-fake-literal': scenarioStrictFakeLiteral,
  'strict-without-rowid': scenarioStrictWithoutRowid,
  'strict-sessions': scenarioStrictSessions,
  'partial-unique-dup': scenarioPartialUniqueDup,
  'partial-unique-fixed': scenarioPartialUniqueFixed,
  'full-unique-other': scenarioFullUniqueOther,
  'wrong-form-unique': scenarioWrongFormUnique,
  'sessions-partial': scenarioSessionsPartial,
  'sessions-partial-dup': scenarioSessionsPartialDup,
  'sessions-expression': scenarioSessionsExpression,
  'migrate-secrets-ignore': scenarioMigrateSecretsIgnore,
  'migrate-secrets-healthy': scenarioMigrateSecretsHealthy,
  'reconcile-ignore': scenarioReconcileIgnore,
  'int64-log': scenarioInt64Log,
  'int64-min-room': scenarioInt64MinRoom,
  healthy: scenarioHealthy,
};

(async () => {
  console.log('Round 17 STRICT/partial-unique/secret tests [' + SCENARIO + ']');
  const fn = SCENARIOS[SCENARIO];
  if (!fn) { console.error('unknown scenario ' + SCENARIO); process.exit(2); }
  await fn();
  console.log('Result: ' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error('FATAL', err && err.stack ? err.stack : err);
  process.exit(1);
});
