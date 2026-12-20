// Round 18 regression tests (re-reviewer playlist/judul):
//   Mayor 1: migrateSecrets UPDATE WHERE id=? overwrote every
//     row sharing a duplicate id with the last row's secret
//     (keyA/keyC destroyed), never matched NULL ids. Updates
//     now address one physical row (rowid/PK/provably-unique
//     id), skip+log ambiguous rows, and verify per row that
//     the decrypted value equals that row's own plaintext.
//     Boot/reconcile UPDATE/DELETE paths (type inference,
//     downloader orphan delete, uploader mark-error, scheduler
//     transitions) address one physical row the same way.
//   Mayor 2: int64-max/min secret ids read lossily as Number
//     matched nothing and the log printed the wrong id while
//     blaming RAISE(IGNORE). safeIntegers/BigInt everywhere on
//     these paths; failure logs distinguish SQL error,
//     changes=0/unchanged, vanished and changed values, and
//     name a trigger only as a possibility.
//   Minor 1: quoted collation (COLLATE "NOCASE" / [NOCASE] /
//     `NOCASE` / 'NOCASE') was parsed as BINARY, creating
//     redundant unique indexes and a false "not installed" log.
//   Minor 2: session touch on a legacy expired TEXT column
//     stored "1797748121204.0" and strict !== reported a false
//     RAISE(IGNORE) error on every touch.
//   Minor 3: session cleanup DELETE RAISE(ABORT) was swallowed
//     with no log at all.
//
//   node scripts/test-round18-secret-rowid-collation-session.js
// ISOLATION: better-sqlite3 redirected to a temp DB, pre-seeded
// BEFORE app boot; scenarios run as child processes of this file
// (R18_SCENARIO) because the db handle is a per-process singleton.

const os = require('os');
const fs = require('fs');
const path = require('path');
const net = require('net');
const Module = require('module');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'awanstream-r18-'));
const TMP_DB = path.join(TMP_DIR, 'test.db');
const SCENARIO = process.env.R18_SCENARIO || 'main';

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
  process.env.SESSION_SECRET = 'r18-test-secret-0123456789abcdef';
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
function captureLogs(fn) {
  const logs = [];
  const orig = console.error;
  console.error = (...args) => { logs.push(args.map(String).join(' ')); };
  try {
    return { result: fn(), logs };
  } finally {
    console.error = orig;
  }
}
function secretBox() {
  process.env.SESSION_SECRET = 'r18-test-secret-0123456789abcdef';
  return require(path.join(ROOT, 'src', 'secretBox'));
}
const noSecretInLogs = (logs, values) =>
  !values.some((v) => logs.join('\n').includes(v));

async function scenarioMain() {
  console.log('[child scenarios]');
  for (const scenario of [
    'secret-dup', 'secret-int64', 'secret-without-rowid',
    'secret-view-generated-shadow', 'secret-ignore-abort-tamper',
    'secret-boot-dup',
    'collation-double', 'collation-bracket', 'collation-backtick',
    'collation-single', 'collation-lower',
    'infer-dup-null-int64',
    'session-touch-text', 'session-cleanup-abort',
    'downloader-dup', 'uploader-boot-dup', 'scheduler-dup',
    'healthy',
  ]) {
    const res = spawnSync(process.execPath, [__filename], {
      env: { ...process.env, R18_SCENARIO: scenario },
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

function scenarioSecretDup() {
  const { migrateSecrets, decryptSecret, isEncrypted } = secretBox();
  const db = seedDb();
  db.exec('CREATE TABLE streams(id INTEGER, name TEXT, stream_key TEXT)');
  db.exec('CREATE TABLE youtube_accounts(id INTEGER, access_token TEXT, refresh_token TEXT)');
  db.exec("INSERT INTO streams VALUES (1,'a','keyA'),(1,'b','keyB'),"
    + "(-1,'c','keyC'),(-1,'d','keyD'),(NULL,'e','keyE'),(0,'f','keyF')");
  db.exec("INSERT INTO youtube_accounts VALUES (1,'accA','refA'),"
    + "(1,'accB','refB'),(-2,'accC','refC'),(-2,'accD','refD'),"
    + "(NULL,'accE','refE')");
  const { logs } = captureLogs(() => migrateSecrets(db));
  const streams = db.prepare('SELECT name, stream_key FROM streams ORDER BY rowid').all();
  check('dup streams: every row keeps its own secret',
    streams.map((r) => r.name + '=' + decryptSecret(r.stream_key)).join(',')
      === 'a=keyA,b=keyB,c=keyC,d=keyD,e=keyE,f=keyF',
    streams.map((r) => r.name + '=' + decryptSecret(r.stream_key)).join(','));
  check('dup streams: all encrypted at rest',
    streams.every((r) => isEncrypted(r.stream_key)));
  const yt = db.prepare('SELECT access_token, refresh_token FROM youtube_accounts ORDER BY rowid').all();
  check('dup youtube: every row keeps its own tokens',
    yt.map((r) => decryptSecret(r.access_token) + '/' + decryptSecret(r.refresh_token)).join(',')
      === 'accA/refA,accB/refB,accC/refC,accD/refD,accE/refE',
    yt.map((r) => decryptSecret(r.access_token)).join(','));
  check('dup secret: no failure log on success',
    !logs.some((l) => l.includes('[secretBox]')), logs.join(' | '));
  check('dup secret: no secret value in logs',
    noSecretInLogs(logs, ['keyA', 'keyB', 'accA', 'refA']));
  // Idempotent second run.
  const again = captureLogs(() => migrateSecrets(db));
  check('dup secret: second run is a quiet no-op',
    again.logs.length === 0, again.logs.join(' | '));
  db.close();
}

function scenarioSecretInt64() {
  const { migrateSecrets, decryptSecret, isEncrypted } = secretBox();
  const db = seedDb();
  db.exec('CREATE TABLE streams(id INTEGER, name TEXT, stream_key TEXT)');
  db.exec('CREATE TABLE youtube_accounts(id INTEGER, access_token TEXT, refresh_token TEXT)');
  db.exec("INSERT INTO streams VALUES (9223372036854775807,'max','keyMax'),"
    + "(-9223372036854775808,'min','keyMin')");
  db.exec("INSERT INTO youtube_accounts VALUES (9223372036854775807,'accMax','refMax'),"
    + "(-9223372036854775808,'accMin','refMin')");
  const { logs } = captureLogs(() => migrateSecrets(db));
  const streams = db.prepare('SELECT name, stream_key FROM streams ORDER BY rowid').all();
  check('int64 streams: max/min secrets encrypted and intact',
    streams.every((r) => isEncrypted(r.stream_key))
      && decryptSecret(streams[0].stream_key) === 'keyMax'
      && decryptSecret(streams[1].stream_key) === 'keyMin',
    JSON.stringify(streams));
  const yt = db.prepare('SELECT access_token FROM youtube_accounts ORDER BY rowid').all();
  check('int64 youtube: max/min tokens encrypted and intact',
    yt.every((r) => isEncrypted(r.access_token))
      && decryptSecret(yt[0].access_token) === 'accMax'
      && decryptSecret(yt[1].access_token) === 'accMin');
  check('int64 secret: no failure log, no lossy id in logs',
    logs.length === 0 && !logs.join(' ').includes('9223372036854776000'),
    logs.join(' | '));
  db.close();

  // Blocked int64 row: log must carry the precise id and must
  // not assert a trigger as proven fact.
  const db2 = seedDb();
  db2.exec('DROP TABLE streams');
  db2.exec('CREATE TABLE streams(id INTEGER, name TEXT, stream_key TEXT)');
  db2.exec("INSERT INTO streams VALUES (9223372036854775807,'max','keyBlocked')");
  db2.exec('CREATE TRIGGER block_upd BEFORE UPDATE ON streams '
    + 'BEGIN SELECT RAISE(IGNORE); END');
  const blocked = captureLogs(() => migrateSecrets(db2));
  const joined = blocked.logs.join('\n');
  check('int64 blocked: precise id in log',
    joined.includes('9223372036854775807')
      && !joined.includes('9223372036854776000'), joined);
  check('int64 blocked: changes=0 distinguished, trigger only possible',
    /changes=0/.test(joined) && /kemungkinan trigger/.test(joined)
      && /tidak terbukti/.test(joined), joined);
  check('int64 blocked: plaintext survival stated, value not logged',
    /plaintext/.test(joined) && !joined.includes('keyBlocked'), joined);
  check('int64 blocked: secret really still plaintext',
    db2.prepare('SELECT stream_key FROM streams').get().stream_key === 'keyBlocked');
  db2.close();
}

function scenarioSecretWithoutRowid() {
  const { migrateSecrets, decryptSecret, isEncrypted } = secretBox();
  const db = seedDb();
  db.exec('CREATE TABLE streams(id TEXT PRIMARY KEY, name TEXT, stream_key TEXT) WITHOUT ROWID');
  db.exec('CREATE TABLE youtube_accounts(id TEXT, channel TEXT, '
    + 'access_token TEXT, refresh_token TEXT, PRIMARY KEY(id, channel)) WITHOUT ROWID');
  db.exec("INSERT INTO streams VALUES ('s1','a','keyA'),('s2','b','keyB')");
  // Duplicate id, distinct PK: each row must keep its own tokens.
  db.exec("INSERT INTO youtube_accounts VALUES ('1','chA','accA','refA'),"
    + "('1','chB','accB','refB')");
  const { logs } = captureLogs(() => migrateSecrets(db));
  const streams = db.prepare('SELECT name, stream_key FROM streams ORDER BY id').all();
  check('WITHOUT ROWID streams: secrets encrypted and intact',
    streams.every((r) => isEncrypted(r.stream_key))
      && decryptSecret(streams[0].stream_key) === 'keyA'
      && decryptSecret(streams[1].stream_key) === 'keyB');
  const yt = db.prepare('SELECT channel, access_token, refresh_token '
    + 'FROM youtube_accounts ORDER BY channel').all();
  check('WITHOUT ROWID youtube dup id: rows keep own tokens',
    decryptSecret(yt[0].access_token) === 'accA'
      && decryptSecret(yt[0].refresh_token) === 'refA'
      && decryptSecret(yt[1].access_token) === 'accB'
      && decryptSecret(yt[1].refresh_token) === 'refB',
    yt.map((r) => decryptSecret(r.access_token)).join(','));
  check('WITHOUT ROWID secret: no failure log',
    logs.length === 0, logs.join(' | '));
  db.close();
}

function scenarioSecretViewGeneratedShadow() {
  const { migrateSecrets, decryptSecret, isEncrypted } = secretBox();
  const db = seedDb();
  // streams is a VIEW over a base table: skip + log, base untouched.
  db.exec('CREATE TABLE streams_base(id INTEGER, stream_key TEXT)');
  db.exec("INSERT INTO streams_base VALUES (1,'keyView')");
  db.exec('CREATE VIEW streams AS SELECT id, stream_key FROM streams_base');
  // youtube access_token GENERATED from refresh_token.
  db.exec('CREATE TABLE youtube_accounts(id INTEGER, refresh_token TEXT, '
    + 'access_token TEXT GENERATED ALWAYS AS (refresh_token) VIRTUAL)');
  db.exec("INSERT INTO youtube_accounts(id, refresh_token) VALUES (1,'refGen')");
  const { logs } = captureLogs(() => migrateSecrets(db));
  const joined = logs.join('\n');
  check('view streams: skipped with explicit log',
    /streams\.stream_key/.test(joined) && /VIEW/.test(joined), joined);
  check('view streams: base plaintext untouched (not guessed)',
    db.prepare('SELECT stream_key FROM streams_base').get().stream_key === 'keyView');
  // Round 20 minor 4 supersedes the round-18 expectation:
  // the generated value is judged AFTER refresh_token is
  // migrated in the same boot, so it reads ciphertext and no
  // false plaintext warning is logged.
  check('generated access_token: no false plaintext log (round 20)',
    !/youtube_accounts\.access_token/.test(joined), joined);
  const yt = db.prepare('SELECT refresh_token FROM youtube_accounts').get();
  check('generated case: refresh_token still encrypted',
    isEncrypted(yt.refresh_token) && decryptSecret(yt.refresh_token) === 'refGen');
  check('view/generated: no secret value in logs',
    noSecretInLogs(logs, ['keyView', 'refGen']));
  db.close();

  // All rowid aliases shadowed by real columns: duplicate ids
  // are ambiguous (skip + log, untouched), a unique id migrates.
  const db2 = seedDb();
  db2.exec('DROP VIEW streams');
  db2.exec('DROP TABLE youtube_accounts');
  db2.exec('CREATE TABLE streams(rowid TEXT, _rowid_ TEXT, oid TEXT, '
    + 'id INTEGER, name TEXT, stream_key TEXT)');
  db2.exec('CREATE TABLE youtube_accounts(id INTEGER, access_token TEXT, refresh_token TEXT)');
  db2.exec("INSERT INTO streams VALUES ('x','y','z',1,'a','keyA'),"
    + "('x','y','z',1,'b','keyB'),('x','y','z',2,'c','keyC')");
  const shadow = captureLogs(() => migrateSecrets(db2));
  const rows = db2.prepare('SELECT name, stream_key FROM streams ORDER BY name').all();
  check('shadowed rowid dup id: rows skipped untouched, not overwritten',
    rows[0].stream_key === 'keyA' && rows[1].stream_key === 'keyB',
    JSON.stringify(rows));
  check('shadowed rowid unique id: migrated',
    isEncrypted(rows[2].stream_key)
      && decryptSecret(rows[2].stream_key) === 'keyC');
  check('shadowed rowid: ambiguity logged with count',
    /2 dari 3 secret/.test(shadow.logs.join('\n'))
      && /tidak menunjuk tepat satu/.test(shadow.logs.join('\n')),
    shadow.logs.join(' | '));
  check('shadowed rowid: no secret value in logs',
    noSecretInLogs(shadow.logs, ['keyA', 'keyB', 'keyC']));
  db2.close();
}

function scenarioSecretIgnoreAbortTamper() {
  const { migrateSecrets } = secretBox();
  const db = seedDb();
  db.exec('CREATE TABLE streams(id INTEGER, stream_key TEXT)');
  db.exec('CREATE TABLE youtube_accounts(id INTEGER, access_token TEXT, refresh_token TEXT)');
  db.exec("INSERT INTO streams VALUES (1,'keyIgnore')");
  db.exec("INSERT INTO youtube_accounts VALUES (1,'accAbort','refOk')");
  db.exec('CREATE TRIGGER ig BEFORE UPDATE ON streams '
    + 'BEGIN SELECT RAISE(IGNORE); END');
  db.exec('CREATE TRIGGER ab BEFORE UPDATE OF access_token ON youtube_accounts '
    + "BEGIN SELECT RAISE(ABORT, 'no access update'); END");
  const { logs } = captureLogs(() => migrateSecrets(db));
  const joined = logs.join('\n');
  check('IGNORE: unchanged bucket logged with changes=0',
    /streams\.stream_key/.test(joined) && /changes=0/.test(joined)
      && /masih plaintext/.test(joined), joined);
  check('ABORT: SQL error bucket logged distinctly',
    /youtube_accounts\.access_token/.test(joined)
      && /error SQL/.test(joined) && /no access update/.test(joined), joined);
  check('IGNORE/ABORT: unblocked refresh_token encrypted',
    db.prepare('SELECT refresh_token FROM youtube_accounts').get()
      .refresh_token.startsWith('enc:v1:'));
  check('IGNORE/ABORT: no secret value in logs',
    noSecretInLogs(logs, ['keyIgnore', 'accAbort', 'refOk']));
  db.close();

  // Tamper: AFTER UPDATE trigger rewrites the ciphertext to a
  // different plaintext. Verification must catch the identity
  // mismatch, not just "still plaintext".
  const db2 = seedDb();
  db2.exec('DROP TABLE streams');
  db2.exec('CREATE TABLE streams(id INTEGER, stream_key TEXT)');
  db2.exec("INSERT INTO streams VALUES (1,'keyTamper')");
  db2.exec('CREATE TRIGGER tamper AFTER UPDATE OF stream_key ON streams '
    + "WHEN NEW.stream_key LIKE 'enc:%' BEGIN "
    + "UPDATE streams SET stream_key='tamperedPlain' WHERE rowid=NEW.rowid; END");
  const tamper = captureLogs(() => migrateSecrets(db2));
  const tJoined = tamper.logs.join('\n');
  check('tamper: changed-value mismatch logged',
    /streams\.stream_key/.test(tJoined)
      && /tidak sama dengan secret asal/.test(tJoined), tJoined);
  check('tamper: original secret not in logs',
    !tJoined.includes('keyTamper'), tJoined);
  db2.close();
}

async function scenarioSecretBootDup() {
  const seed = seedDb();
  seed.exec('CREATE TABLE streams(id INTEGER, name TEXT, stream_key TEXT)');
  seed.exec('CREATE TABLE youtube_accounts(id INTEGER, access_token TEXT, refresh_token TEXT)');
  seed.exec("INSERT INTO streams VALUES (1,'a','keyA'),(1,'b','keyB'),"
    + "(-1,'c','keyC'),(-1,'d','keyD')");
  seed.exec("INSERT INTO youtube_accounts VALUES (1,'accA','refA'),(1,'accB','refB')");
  seed.close();
  const { db, logs } = await boot();
  const { decryptSecret } = secretBox();
  const streams = db.prepare('SELECT name, stream_key FROM streams ORDER BY rowid').all();
  check('boot dup streams: each row keeps its own key',
    streams.map((r) => r.name + '=' + decryptSecret(r.stream_key)).join(',')
      === 'a=keyA,b=keyB,c=keyC,d=keyD',
    streams.map((r) => r.name + '=' + decryptSecret(r.stream_key)).join(','));
  const yt = db.prepare('SELECT access_token, refresh_token FROM youtube_accounts ORDER BY rowid').all();
  check('boot dup youtube: each row keeps its own tokens',
    yt.map((r) => decryptSecret(r.access_token) + '/' + decryptSecret(r.refresh_token)).join(',')
      === 'accA/refA,accB/refB');
  check('boot dup secret: no secretBox failure log, no value logged',
    !logs.some((l) => l.includes('[secretBox]'))
      && noSecretInLogs(logs, ['keyA', 'keyB', 'accA', 'refA']),
    logs.filter((l) => l.includes('secretBox')).join(' | '));
}

async function scenarioCollation(form) {
  const seed = seedDb();
  seed.exec('CREATE TABLE playlists(id TEXT COLLATE ' + form + ', name TEXT)');
  seed.exec('CREATE UNIQUE INDEX my_playlist_id_unique ON playlists(id)');
  seed.exec("INSERT INTO playlists VALUES ('A', 'lama')");
  seed.close();
  const { db, logs } = await boot();
  const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type='index' "
    + "AND tbl_name='playlists'").all().map((r) => r.name);
  check('collation ' + form + ': no redundant unique index created',
    !indexes.some((n) => n.startsWith('idx_playlists_id_unique')),
    indexes.join(','));
  check('collation ' + form + ': no false not-installed log',
    !logs.some((l) => /Unique index penuh id tabel playlists TIDAK/.test(l)),
    logs.join(' | '));
  let dupRejected = false;
  try {
    db.prepare("INSERT INTO playlists(id, name) VALUES ('a', 'duplikat')").run();
  } catch (_) { dupRejected = true; }
  check('collation ' + form + ': case-duplicate id really rejected',
    dupRejected);
  check('collation ' + form + ': original row intact',
    db.prepare('SELECT name FROM playlists').get().name === 'lama');
}

async function scenarioInferDupNullInt64() {
  const seed = seedDb();
  seed.exec("CREATE TABLE folders(id INTEGER, name TEXT, type TEXT)");
  seed.exec("INSERT INTO folders VALUES (1,'a',''),(1,'b',''),"
    + "(NULL,'c',''),(9223372036854775807,'d','')");
  seed.exec('CREATE TABLE audio_tracks(id INTEGER, folder_id INTEGER)');
  seed.exec('INSERT INTO audio_tracks VALUES (1, 1)');
  seed.exec('CREATE TABLE videos(id INTEGER, folder_id INTEGER)');
  seed.exec('INSERT INTO videos VALUES (1, 9223372036854775807)');
  seed.exec("CREATE TABLE playlists(id INTEGER, name TEXT, type TEXT)");
  seed.exec("INSERT INTO playlists VALUES (1,'p1',''),(1,'p2',''),"
    + "(NULL,'p3',''),(-9223372036854775808,'p4','')");
  seed.exec('CREATE TABLE playlist_title_items(id INTEGER, playlist_id INTEGER, title TEXT)');
  seed.exec('INSERT INTO playlist_title_items VALUES (1, 1, \'judul\'),'
    + '(2, -9223372036854775808, \'judul min\')');
  seed.close();
  const { db, logs } = await boot();
  const folders = db.prepare('SELECT name, type FROM folders ORDER BY rowid').all();
  check('infer folders dup/null/int64: types inferred per row',
    folders.map((r) => r.name + '=' + r.type).join(',')
      === 'a=audio,b=audio,c=video,d=video',
    folders.map((r) => r.name + '=' + r.type).join(','));
  const playlists = db.prepare('SELECT name, type FROM playlists ORDER BY rowid').all();
  check('infer playlists dup/null/int64min: types inferred per row',
    playlists.map((r) => r.name + '=' + r.type).join(',')
      === 'p1=title,p2=title,p3=video,p4=title',
    playlists.map((r) => r.name + '=' + r.type).join(','));
  check('infer: no false incomplete log',
    !logs.some((l) => /Inferensi tipe (folder|playlist) lama tidak tuntas/.test(l)),
    logs.join(' | '));
}

function makeStoreIn(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const { createSessionStore } = require(path.join(ROOT, 'src', 'sessionStore'));
  class FakeStore {}
  const logs = [];
  const orig = console.error;
  console.error = (...args) => { logs.push(args.map(String).join(' ')); };
  let store;
  try {
    store = createSessionStore({ Store: FakeStore }, { dir });
  } finally {
    console.error = orig;
  }
  return { store, logs };
}
function seedSessions(dir, ddl, rows, extra) {
  // better-sqlite3 is redirected to TMP_DB in this harness, so
  // the session store opens that file whatever dir is passed;
  // seed the sessions table there (dropping the previous
  // sub-scenario's table/triggers first).
  fs.mkdirSync(dir, { recursive: true });
  const db = seedDb();
  db.exec('DROP TABLE IF EXISTS sessions');
  db.exec(ddl);
  for (const sql of rows || []) db.exec(sql);
  if (extra) db.exec(extra);
  db.close();
}
const call = (fn) => new Promise((resolve) => fn((err, val) => resolve({ err, val })));

async function scenarioSessionTouchText() {
  const future = Date.now() + 60 * 60 * 1000;
  const sess = { cookie: { expires: new Date(future).toISOString() } };

  // expired TEXT: touch stores "....0", must not false-error.
  const dir1 = path.join(TMP_DIR, 'touch-text');
  seedSessions(dir1,
    'CREATE TABLE sessions(sid TEXT PRIMARY KEY, expired TEXT, sess TEXT)',
    ["INSERT INTO sessions VALUES ('s1', '" + (future - 100000) + "', '{\"a\":1}')"]);
  const one = makeStoreIn(dir1);
  const touch1 = await call((cb) => one.store.touch('s1', sess, cb));
  check('touch expired TEXT: no false RAISE(IGNORE) error',
    !touch1.err, touch1.err && touch1.err.message);
  const stored1 = one.store.db.prepare(
    'SELECT expired, typeof(expired) AS ty FROM sessions WHERE sid=?').get('s1');
  check('touch expired TEXT: stored value numerically the new expiry',
    Number(stored1.expired) === future, JSON.stringify(stored1));
  // Touch again to the same expiry (old value already equal).
  const touch1b = await call((cb) => one.store.touch('s1', sess, cb));
  check('touch expired TEXT same value: still success', !touch1b.err,
    touch1b.err && touch1b.err.message);
  one.store.close();

  // expired REAL and INTEGER representations.
  const dir2 = path.join(TMP_DIR, 'touch-real');
  seedSessions(dir2,
    'CREATE TABLE sessions(sid TEXT PRIMARY KEY, expired REAL, sess TEXT)',
    ["INSERT INTO sessions VALUES ('s2', " + (future - 100000) + ".5, '{}')"]);
  const two = makeStoreIn(dir2);
  const touch2 = await call((cb) => two.store.touch('s2', sess, cb));
  check('touch expired REAL: success', !touch2.err,
    touch2.err && touch2.err.message);
  two.store.close();

  // expired NULL (nullable legacy column): round 19 treats a
  // NULL/garbage expiry as expired — cleanup at store
  // creation removes it (logged) instead of letting it live
  // forever; touch afterwards is a harmless no-op success.
  const dir3 = path.join(TMP_DIR, 'touch-null');
  seedSessions(dir3,
    'CREATE TABLE sessions(sid TEXT PRIMARY KEY, expired TEXT, sess TEXT)',
    ["INSERT INTO sessions VALUES ('s3', NULL, '{}')"]);
  const three = makeStoreIn(dir3);
  const touch3 = await call((cb) => three.store.touch('s3', sess, cb));
  check('touch expired NULL: garbage session cleaned, touch ok',
    !touch3.err
      && !three.store.db.prepare(
        'SELECT expired FROM sessions WHERE sid=?').get('s3')
      && three.logs.some((l) => /expired tidak terbaca/.test(l)),
    (touch3.err && touch3.err.message) + ' ' + three.logs.join(' | '));
  three.store.close();

  // RAISE(IGNORE) really keeping the old value: still an error.
  const dir4 = path.join(TMP_DIR, 'touch-ignore');
  seedSessions(dir4,
    'CREATE TABLE sessions(sid TEXT PRIMARY KEY, expired TEXT, sess TEXT)',
    ["INSERT INTO sessions VALUES ('s4', '" + (future - 100000) + "', '{}')"],
    'CREATE TRIGGER ig BEFORE UPDATE ON sessions '
      + 'BEGIN SELECT RAISE(IGNORE); END');
  const four = makeStoreIn(dir4);
  const touch4 = await call((cb) => four.store.touch('s4', sess, cb));
  check('touch RAISE(IGNORE): real failure still reported',
    !!touch4.err && /tidak tersimpan/.test(touch4.err.message),
    touch4.err && touch4.err.message);
  four.store.close();
}

async function scenarioSessionCleanupAbort() {
  const past = Date.now() - 100000;
  // RAISE(ABORT) on DELETE: cleanup must log, not swallow.
  const dir1 = path.join(TMP_DIR, 'cleanup-abort');
  seedSessions(dir1,
    'CREATE TABLE sessions(sid TEXT PRIMARY KEY, expired INTEGER, sess TEXT)',
    ["INSERT INTO sessions VALUES ('old', " + past + ", '{}')"],
    'CREATE TRIGGER ab BEFORE DELETE ON sessions '
      + "BEGIN SELECT RAISE(ABORT, 'no delete'); END");
  const one = makeStoreIn(dir1);
  check('cleanup RAISE(ABORT): failure logged at boot cleanup',
    one.logs.some((l) => /Pembersihan sesi kedaluwarsa gagal/.test(l)
      && /no delete/.test(l)), one.logs.join(' | '));
  check('cleanup RAISE(ABORT): expired row really survives',
    one.store.db.prepare('SELECT COUNT(*) AS c FROM sessions').get().c === 1);
  // Store still works for set/get; periodic cleanup logs again
  // instead of crashing.
  const setRes = await call((cb) => one.store.set('new',
    { cookie: { maxAge: 60000 }, user: 'x' }, cb));
  check('cleanup RAISE(ABORT): set still works', !setRes.err,
    setRes.err && setRes.err.message);
  const again = captureLogs(() => one.store.cleanup());
  check('cleanup RAISE(ABORT): periodic cleanup logs, no crash',
    again.logs.some((l) => /Pembersihan sesi kedaluwarsa gagal/.test(l)),
    again.logs.join(' | '));
  one.store.close();

  // RAISE(IGNORE) cleanup keeps its log (round 17 behaviour).
  const dir2 = path.join(TMP_DIR, 'cleanup-ignore');
  seedSessions(dir2,
    'CREATE TABLE sessions(sid TEXT PRIMARY KEY, expired INTEGER, sess TEXT)',
    ["INSERT INTO sessions VALUES ('old', " + past + ", '{}')"],
    'CREATE TRIGGER ig BEFORE DELETE ON sessions '
      + 'BEGIN SELECT RAISE(IGNORE); END');
  const two = makeStoreIn(dir2);
  check('cleanup RAISE(IGNORE): incomplete cleanup logged',
    two.logs.some((l) => /Pembersihan sesi kedaluwarsa tidak tuntas/.test(l)),
    two.logs.join(' | '));
  two.store.close();

  // Healthy cleanup: expired row removed, no cleanup log.
  const dir3 = path.join(TMP_DIR, 'cleanup-healthy');
  seedSessions(dir3,
    'CREATE TABLE sessions(sid TEXT PRIMARY KEY, expired INTEGER, sess TEXT)',
    ["INSERT INTO sessions VALUES ('old', " + past + ", '{}')"]);
  const three = makeStoreIn(dir3);
  check('cleanup healthy: row removed, no cleanup log',
    three.store.db.prepare('SELECT COUNT(*) AS c FROM sessions').get().c === 0
      && !three.logs.some((l) => /Pembersihan sesi/.test(l)),
    three.logs.join(' | '));
  three.store.close();
}

function scenarioDownloaderDup() {
  const fakeDb = seedDb();
  fakeDb.exec('CREATE TABLE videos(id INTEGER, filename TEXT, thumbnail TEXT, status TEXT)');
  fakeDb.exec('CREATE TABLE audio_tracks(id INTEGER, filename TEXT)');
  fakeDb.exec('CREATE TABLE images(id INTEGER, filename TEXT)');
  fakeDb.exec("INSERT INTO videos VALUES (1,'partial.mp4',NULL,'downloading'),"
    + "(1,'good.mp4',NULL,'ready'),(NULL,'nullid.mp4',NULL,'error'),"
    + "(9223372036854775807,'big.mp4',NULL,'downloading')");
  const videoDir = path.join(TMP_DIR, 'videos');
  const audioDir = path.join(videoDir, 'audio');
  const imagesDir = path.join(videoDir, 'images');
  fs.mkdirSync(audioDir, { recursive: true });
  fs.mkdirSync(imagesDir, { recursive: true });
  for (const f of ['partial.mp4', 'good.mp4', 'nullid.mp4', 'big.mp4']) {
    fs.writeFileSync(path.join(videoDir, f), 'x');
  }
  const downloader = require(path.join(ROOT, 'src', 'downloader'));
  const { logs } = captureLogs(() => downloader.reconcileOnBoot({
    db: fakeDb, uploadDir: videoDir, audioDir, imagesDir,
  }));
  const rows = fakeDb.prepare('SELECT filename, status FROM videos ORDER BY rowid').all();
  check('downloader dup id: only orphan rows deleted, healthy dup survives',
    rows.length === 1 && rows[0].filename === 'good.mp4'
      && rows[0].status === 'ready',
    JSON.stringify(rows));
  check('downloader dup id: healthy file kept, orphan files removed',
    fs.existsSync(path.join(videoDir, 'good.mp4'))
      && !fs.existsSync(path.join(videoDir, 'partial.mp4'))
      && !fs.existsSync(path.join(videoDir, 'nullid.mp4'))
      && !fs.existsSync(path.join(videoDir, 'big.mp4')));
  check('downloader dup id: no false delete-failure log',
    !logs.some((l) => /tidak terhapus|tidak dihapus/.test(l)),
    logs.join(' | '));
  fakeDb.close();
}

async function scenarioUploaderBootDup() {
  const seed = seedDb();
  seed.exec('CREATE TABLE youtube_uploads(id INTEGER, status TEXT, '
    + 'resumable_session_enc TEXT, last_error TEXT)');
  seed.exec("INSERT INTO youtube_uploads VALUES (1,'pending',NULL,NULL),"
    + "(1,'done',NULL,NULL),(NULL,'uploading',NULL,NULL),"
    + "(9223372036854775807,'pending',NULL,NULL)");
  seed.close();
  const { db, logs } = await boot();
  const rows = db.prepare('SELECT status FROM youtube_uploads ORDER BY rowid').all();
  check('uploader dup/null/int64: only interrupted rows marked error',
    rows.map((r) => r.status).join(',') === 'error,done,error,error',
    rows.map((r) => r.status).join(','));
  check('uploader dup: no false mark-error log',
    !logs.some((l) => /Penandaan error upload|tidak ditandai error/.test(l)),
    logs.join(' | '));
}

function scenarioSchedulerDup() {
  const fakeDb = seedDb();
  fakeDb.exec('CREATE TABLE schedules(id INTEGER, stream_id INTEGER, '
    + 'status TEXT, paused INTEGER, schedule_type TEXT, '
    + 'daily_time_start TEXT, start_at TEXT, stop_at TEXT, last_error TEXT)');
  fakeDb.exec("INSERT INTO schedules VALUES (1,1,'started',0,'once',NULL,"
    + "'2026-12-20T00:00:00.000Z',NULL,NULL),"
    + "(1,2,'pending',0,'once',NULL,'2026-12-21T00:00:00.000Z',NULL,NULL),"
    + "(NULL,3,'started',0,'once',NULL,'2026-12-20T00:00:00.000Z',NULL,NULL)");
  const scheduler = require(path.join(ROOT, 'src', 'scheduler'));
  // Bare {id} with duplicate id: ambiguous, skip + log, no overwrite.
  const bare = captureLogs(() => scheduler.handleScheduleCompletion(
    { id: 1, status: 'started', paused: 0, schedule_type: 'once' },
    fakeDb, 'Asia/Jakarta', new Date()));
  check('scheduler bare dup id: skipped and logged',
    bare.result.skipped === true
      && bare.logs.some((l) => /tidak diubah/.test(l)),
    JSON.stringify(bare.result) + ' ' + bare.logs.join(' | '));
  let rows = fakeDb.prepare('SELECT status FROM schedules ORDER BY rowid').all();
  check('scheduler bare dup id: neither row overwritten',
    rows.map((r) => r.status).join(',') === 'started,pending,started',
    rows.map((r) => r.status).join(','));
  // Identity-carrying row: only that physical row transitions.
  const { resolveRowIdentity } = require(path.join(ROOT, 'src', 'rowIdentity'));
  const identity = resolveRowIdentity(fakeDb, 'schedules');
  const sch = fakeDb.prepare('SELECT ' + identity.selectSql()
    + ', * FROM schedules ORDER BY rowid LIMIT 1').get();
  const done = scheduler.handleScheduleCompletion(
    sch, fakeDb, 'Asia/Jakarta', new Date());
  rows = fakeDb.prepare('SELECT status FROM schedules ORDER BY rowid').all();
  check('scheduler identity row: only that row done, dup untouched',
    done.status === 'done'
      && rows.map((r) => r.status).join(',') === 'done,pending,started',
    rows.map((r) => r.status).join(','));
  // NULL id bare caller: exactly one NULL row, transitions it.
  const nullDone = scheduler.handleScheduleCompletion(
    { id: null, status: 'started', paused: 0, schedule_type: 'once' },
    fakeDb, 'Asia/Jakarta', new Date());
  rows = fakeDb.prepare('SELECT status FROM schedules ORDER BY rowid').all();
  check('scheduler NULL id unique: that row done',
    nullDone.status === 'done'
      && rows.map((r) => r.status).join(',') === 'done,pending,done',
    rows.map((r) => r.status).join(','));
  fakeDb.close();
}

async function scenarioHealthy() {
  // Regression (CI fresh checkout, no db/ yet): the session
  // store must chmod 0600 the file Database actually opened
  // (here TMP_DB, via the better-sqlite3 redirect), not the
  // requested db/sessions.db path that was never created —
  // chmodding the latter logged a false ENOENT failure and
  // left the real session file unrestricted. Pre-create the
  // opened file at 0644 so the mode check below cannot pass
  // by umask or by a leftover db/sessions.db on a dev machine.
  const seed = seedDb();
  seed.close();
  if (process.platform !== 'win32') fs.chmodSync(TMP_DB, 0o644);
  const { db, logs } = await boot();
  check('healthy boot: schema present',
    !!db.prepare("SELECT 1 FROM sqlite_master WHERE name='playlists'").get());
  check('healthy boot: no secret/session/unique/infer failure logs',
    !logs.some((l) => /\[secretBox\]|\[session\]|Unique index penuh|Inferensi tipe|tidak tuntas|TIDAK/.test(l)),
    logs.join(' | '));
  check('healthy boot: session chmod 0600 on file actually opened',
    process.platform === 'win32'
      || (fs.statSync(TMP_DB).mode & 0o777) === 0o600,
    'mode=' + (fs.statSync(TMP_DB).mode & 0o777).toString(8));
}

(async () => {
  try {
    if (SCENARIO === 'main') await scenarioMain();
    else if (SCENARIO === 'secret-dup') scenarioSecretDup();
    else if (SCENARIO === 'secret-int64') scenarioSecretInt64();
    else if (SCENARIO === 'secret-without-rowid') scenarioSecretWithoutRowid();
    else if (SCENARIO === 'secret-view-generated-shadow') scenarioSecretViewGeneratedShadow();
    else if (SCENARIO === 'secret-ignore-abort-tamper') scenarioSecretIgnoreAbortTamper();
    else if (SCENARIO === 'secret-boot-dup') await scenarioSecretBootDup();
    else if (SCENARIO === 'collation-double') await scenarioCollation('"NOCASE"');
    else if (SCENARIO === 'collation-bracket') await scenarioCollation('[NOCASE]');
    else if (SCENARIO === 'collation-backtick') await scenarioCollation('`NOCASE`');
    else if (SCENARIO === 'collation-single') await scenarioCollation("'NOCASE'");
    else if (SCENARIO === 'collation-lower') await scenarioCollation('"nocase"');
    else if (SCENARIO === 'infer-dup-null-int64') await scenarioInferDupNullInt64();
    else if (SCENARIO === 'session-touch-text') await scenarioSessionTouchText();
    else if (SCENARIO === 'session-cleanup-abort') await scenarioSessionCleanupAbort();
    else if (SCENARIO === 'downloader-dup') scenarioDownloaderDup();
    else if (SCENARIO === 'uploader-boot-dup') await scenarioUploaderBootDup();
    else if (SCENARIO === 'scheduler-dup') scenarioSchedulerDup();
    else if (SCENARIO === 'healthy') await scenarioHealthy();
    else throw new Error('unknown scenario ' + SCENARIO);
  } catch (err) {
    failed++;
    console.log('  FAIL  scenario threw -> ' + (err && err.stack ? err.stack : err));
  }
  console.log('[round18 ' + SCENARIO + '] ' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();
