// Round 19 regression tests (re-reviewer playlist/judul):
//   Mayor 1: user columns __rid/__pk0/__idmatch (and the new
//     dynamic alias names) shadowed the physical row identity
//     in scheduler/uploader SELECT <identity>, * — transitions
//     hit the wrong row or none, silently. Identity aliases
//     are now chosen dynamically against actual columns.
//   Mayor 2: session `expired` as TEXT/BLOB/garbage never
//     expired (TEXT/BLOB compare above INTEGER in SQL).
//     Expiry is judged in JS; garbage is refused + deleted
//     + logged, valid future epochs in any form stay valid.
//   Mayor 3: uploader resume Number(id) resumed row ...992
//     for id ...993. Ids are exact BigInt end to end;
//     scheduler skips+logs unsafe id/stream_id instead of
//     fetching/starting the wrong row.
//   Mayor 4: boot reprobe NULL/text/real/duplicate ids
//     probed row 0 / NaN / both duplicates silently. Only a
//     safe integer id matching exactly one row is scheduled.
//   Minor 1: quoted id column without space ("id"TEXT) and
//     table UNIQUE(id COLLATE NOCASE) autoindex were not
//     recognised, creating redundant indexes + false logs.
//   Minor 2: GENERATED secret column logged "plaintext
//     at-rest" every boot even when its value was ciphertext
//     derived from an encrypted source. Judged by value now.
//
//   node scripts/test-round19-identity-session-int64.js
// ISOLATION: better-sqlite3 redirected to a temp DB, seeded
// BEFORE app boot; scenarios run as child processes of this
// file (R19_SCENARIO) because the db handle is a singleton.

const os = require('os');
const fs = require('fs');
const path = require('path');
const net = require('net');
const Module = require('module');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'awanstream-r19-'));
const TMP_DB = path.join(TMP_DIR, 'test.db');
const SCENARIO = process.env.R19_SCENARIO || 'main';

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
  process.env.SESSION_SECRET = 'test-secret-r19';
  process.env.NODE_ENV = 'test';
  process.env.AWANSTREAM_REPROBE_DELAY_MS = '600000';
  const logs = [];
  const orig = console.error;
  console.error = (...args) => { logs.push(args.map(String).join(' ')); };
  try {
    require(path.join(ROOT, 'app.js'));
  } finally {
    console.error = orig;
  }
  const { db } = require(path.join(ROOT, 'src', 'db'));
  check('DB handle points at temp file',
    path.resolve(db.name) === path.resolve(TMP_DB), db.name);
  return { db, logs };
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
const noSecretInLogs = (logs, values) =>
  !values.some((v) => logs.join('\n').includes(v));
const call = (fn) => new Promise((resolve) => fn((err, val) => resolve({ err, val })));

async function scenarioMain() {
  console.log('[child scenarios]');
  for (const scenario of [
    'identity-scheduler', 'identity-scheduler-worowid',
    'identity-uploader-boot', 'session-expired-types',
    'uploader-resume-int64', 'scheduler-int64',
    'reprobe-boot', 'reprobe-plan',
    'collation-nospace-double', 'collation-nospace-bracket',
    'collation-nospace-single', 'collation-nospace-backtick',
    'collation-unique-constraint',
    'collation-unique-rtrim', 'generated-secret',
    'healthy',
  ]) {
    const res = spawnSync(process.execPath, [__filename], {
      env: { ...process.env, R19_SCENARIO: scenario },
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

// --- Mayor 1: identity alias shadowing, scheduler ---
function fakeSchedulerDb(extraCols, ddl) {
  const fakeDb = seedDb();
  fakeDb.exec(ddl || ('CREATE TABLE schedules(id INTEGER, stream_id INTEGER, '
    + 'status TEXT, paused INTEGER, schedule_type TEXT, '
    + 'daily_time_start TEXT, daily_time_stop TEXT, mode_duration TEXT, '
    + 'duration_hours REAL, repeat_days TEXT, date_range_start TEXT, '
    + 'date_range_end TEXT, start_at TEXT, stop_at TEXT, last_error '
    + 'TEXT' + (extraCols || '') + ')'));
  fakeDb.exec('CREATE TABLE streams(id INTEGER, video_id INTEGER, '
    + 'playlist_id INTEGER, audio_id INTEGER, status TEXT, '
    + 'rtmp_url TEXT, stream_key TEXT)');
  fakeDb.exec('CREATE TABLE videos(id INTEGER, filename TEXT, status TEXT)');
  fakeDb.exec('CREATE TABLE audio_tracks(id INTEGER, status TEXT)');
  return fakeDb;
}
function mockSm() {
  const calls = { started: [], stopped: [] };
  return {
    calls,
    isRunning: () => false,
    startStream: (stream) => { calls.started.push(stream.id); },
    stopStream: (id) => { calls.stopped.push(id); },
  };
}

function scenarioIdentityScheduler() {
  // Reviewer probe: expired pending id=10 with user __rid='2'
  // and future pending id=11 also __rid='2' (plus every other
  // alias name a user could own, incl. the dynamic ones).
  const fakeDb = fakeSchedulerDb(', __rid TEXT, __pk0 TEXT, '
    + '__idmatch TEXT, __awan_rid TEXT, __awan_rid_1 TEXT, '
    + '__awan_pk0 TEXT, __awan_idmatch TEXT');
  fakeDb.exec("INSERT INTO streams VALUES (1,1,NULL,NULL,'idle',"
    + "'rtmp://x/live','key1'),(2,2,NULL,NULL,'idle','rtmp://y/live','key2')");
  fakeDb.exec("INSERT INTO videos VALUES (1,'a.mp4','ready'),(2,'b.mp4','ready')");
  const shadow = "'2','2','2','2','2','2','2'";
  fakeDb.exec('INSERT INTO schedules(id,stream_id,status,paused,'
    + 'schedule_type,start_at,stop_at,__rid,__pk0,__idmatch,'
    + '__awan_rid,__awan_rid_1,__awan_pk0,__awan_idmatch) VALUES '
    + "(10,1,'pending',0,'once','2026-12-20T00:00:00.000Z',"
    + "'2026-12-20T01:00:00.000Z'," + shadow + '),'
    + "(11,2,'pending',0,'once','2026-12-22T00:00:00.000Z',"
    + "'2026-12-22T01:00:00.000Z'," + shadow + '),'
    // Started row whose stop passed, same shadow values: must
    // stop even though another schedule starts this tick
    // (justStarted/busy keys must not collide).
    + "(12,2,'started',0,'once','2026-12-20T00:00:00.000Z',"
    + "'2026-12-20T02:00:00.000Z'," + shadow + '),'
    // Due pending row that starts this tick.
    + "(13,1,'pending',0,'once','2026-12-20T03:00:00.000Z',"
    + "'2026-12-20T09:00:00.000Z'," + shadow + ')');
  const scheduler = require(path.join(ROOT, 'src', 'scheduler'));
  const sm = mockSm();
  const { logs } = captureLogs(() => scheduler.tick(
    fakeDb, sm, 'Asia/Jakarta', new Date('2026-12-20T04:00:00.000Z')));
  const rows = fakeDb.prepare(
    'SELECT id, status, __rid FROM schedules ORDER BY id').all();
  check('shadow scheduler: expired done, future pending, '
    + 'started stopped->done, due started',
    rows.map((r) => r.id + ':' + r.status).join(',')
      === '10:done,11:pending,12:done,13:started',
    rows.map((r) => r.id + ':' + r.status).join(','));
  check('shadow scheduler: user __rid values preserved',
    rows.every((r) => r.__rid === '2'));
  check('shadow scheduler: correct streams started/stopped',
    sm.calls.started.join(',') === '1' && sm.calls.stopped.join(',') === '2',
    JSON.stringify(sm.calls));
  check('shadow scheduler: no identity failure log',
    !logs.some((l) => /tidak diubah|tidak dijalankan|tidak dihentikan/.test(l)),
    logs.join(' | '));
  fakeDb.close();
}

function scenarioIdentitySchedulerWoRowid() {
  // WITHOUT ROWID: PK identity, user __pk0/__awan_pk0 columns.
  const fakeDb = fakeSchedulerDb(null,
    'CREATE TABLE schedules(id INTEGER, stream_id INTEGER, '
    + 'status TEXT, paused INTEGER, schedule_type TEXT, '
    + 'daily_time_start TEXT, start_at TEXT, stop_at TEXT, '
    + 'last_error TEXT, __pk0 TEXT, __awan_pk0 TEXT, '
    + '__awan_pk0_1 TEXT, PRIMARY KEY(id)) WITHOUT ROWID');
  fakeDb.exec("INSERT INTO streams VALUES (1,1,NULL,NULL,'idle','rtmp://x','k')");
  fakeDb.exec("INSERT INTO videos VALUES (1,'a.mp4','ready')");
  fakeDb.exec('INSERT INTO schedules VALUES '
    + "(10,1,'pending',0,'once',NULL,'2026-12-20T00:00:00.000Z',"
    + "'2026-12-20T01:00:00.000Z',NULL,'11','11','11'),"
    + "(11,1,'pending',0,'once',NULL,'2026-12-22T00:00:00.000Z',"
    + "'2026-12-22T01:00:00.000Z',NULL,'10','10','10')");
  const scheduler = require(path.join(ROOT, 'src', 'scheduler'));
  const sm = mockSm();
  captureLogs(() => scheduler.tick(
    fakeDb, sm, 'Asia/Jakarta', new Date('2026-12-20T04:00:00.000Z')));
  const rows = fakeDb.prepare(
    'SELECT id, status FROM schedules ORDER BY id').all();
  check('shadow WITHOUT ROWID scheduler: expired done, future pending',
    rows.map((r) => r.id + ':' + r.status).join(',') === '10:done,11:pending',
    rows.map((r) => r.id + ':' + r.status).join(','));
  fakeDb.close();
}

async function scenarioIdentityUploaderBoot() {
  const seed = seedDb();
  seed.exec('CREATE TABLE youtube_uploads(id INTEGER, status TEXT, '
    + 'resumable_session_enc TEXT, last_error TEXT, __rid TEXT, '
    + '__pk0 TEXT, __idmatch TEXT, __awan_rid TEXT)');
  seed.exec("INSERT INTO youtube_uploads VALUES "
    + "(1,'pending',NULL,NULL,'2','2','2','2'),"
    + "(2,'done',NULL,NULL,'1','1','1','1'),"
    + "(3,'uploading',NULL,NULL,'2','2','2','2')");
  seed.close();
  const { db, logs } = await boot();
  const rows = db.prepare(
    'SELECT id, status, __rid FROM youtube_uploads ORDER BY rowid').all();
  check('shadow uploader boot: only interrupted rows error, done intact',
    rows.map((r) => r.id + ':' + r.status).join(',')
      === '1:error,2:done,3:error',
    rows.map((r) => r.id + ':' + r.status).join(','));
  check('shadow uploader boot: user __rid preserved, no false log',
    rows.map((r) => r.__rid).join(',') === '2,1,2'
      && !logs.some((l) => /tidak ditandai error|tidak tuntas/.test(l)
        && l.includes('youtubeUploader')),
    logs.join(' | '));
}

// --- Mayor 2: session expired types ---
async function scenarioSessionExpiredTypes() {
  const dir = path.join(TMP_DIR, 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  const now = Date.now();
  const past = now - 60 * 1000;
  const future = now + 60 * 60 * 1000;
  const seed = seedDb();
  seed.exec('DROP TABLE IF EXISTS sessions');
  // No affinity on expired: values keep their stored type.
  seed.exec('CREATE TABLE sessions(sid TEXT, expired, sess TEXT, '
    + '__rid TEXT, __awan_rid TEXT)');
  const ins = seed.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?)');
  const sess = JSON.stringify({ cookie: {}, user: 'u' });
  ins.run('int-past', past, sess, 'x', 'x');
  ins.run('int-future', future, sess, 'x', 'x');
  ins.run('text-past', String(past), sess, 'x', 'x');
  ins.run('text-future', String(future), sess, 'x', 'x');
  ins.run('text-float-future', future + '.0', sess, 'x', 'x');
  ins.run('blob-past', Buffer.from(String(past)), sess, 'x', 'x');
  ins.run('blob-future', Buffer.from(String(future)), sess, 'x', 'x');
  ins.run('real-past', past + 0.5, sess, 'x', 'x');
  ins.run('real-future', future + 0.5, sess, 'x', 'x');
  ins.run('text-5', '5', sess, 'x', 'x');
  ins.run('text-abc', 'abc', sess, 'x', 'x');
  ins.run('blob-garbage', Buffer.from([0xff, 0x00, 0xfe]), sess, 'x', 'x');
  ins.run('null-exp', null, sess, 'x', 'x');
  ins.run('negative', -1000, sess, 'x', 'x');
  seed.exec("INSERT INTO sessions VALUES ('int64-future', "
    + '9223372036854775807, \'' + sess + '\', \'x\', \'x\')');
  // Duplicate sid copies: one garbage, one valid. Seeded
  // before store creation so no unique index blocks them.
  ins.run('dup-sid', 'sampah', sess, 'x', 'x');
  ins.run('dup-sid', String(future), sess, 'x', 'x');
  seed.close();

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
  const db = seedDb();
  const remaining = db.prepare('SELECT sid FROM sessions ORDER BY sid')
    .all().map((r) => r.sid);
  check('session cleanup: only valid future expiries remain',
    remaining.join(',') === 'blob-future,dup-sid,int-future,'
      + 'int64-future,real-future,text-float-future,text-future',
    remaining.join(','));
  check('session cleanup: garbage expiry logged once with count',
    logs.some((l) => /expired tidak terbaca/.test(l) && /4 sesi/.test(l)),
    logs.join(' | '));
  for (const sid of ['text-future', 'blob-future', 'int64-future']) {
    const got = await call((cb) => store.get(sid, cb));
    check('session get valid ' + sid, !got.err && got.val && got.val.user === 'u',
      JSON.stringify(got));
  }
  for (const sid of ['text-past', 'blob-past', 'text-abc', 'null-exp']) {
    const got = await call((cb) => store.get(sid, cb));
    check('session get refused ' + sid, !got.err && got.val === null);
  }
  // Garbage inserted after boot: get refuses + deletes + logs.
  db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?)')
    .run('late-garbage', 'bukan-epoch', sess, 'x', 'x');
  const lateLogs = [];
  console.error = (...args) => { lateLogs.push(args.map(String).join(' ')); };
  let late; let dup;
  try {
    late = await call((cb) => store.get('late-garbage', cb));
    dup = await call((cb) => store.get('dup-sid', cb));
  } finally {
    console.error = orig;
  }
  check('session get late garbage: refused, deleted, logged',
    !late.err && late.val === null
      && !db.prepare("SELECT 1 FROM sessions WHERE sid='late-garbage'").get()
      && lateLogs.some((l) => /expired tidak terbaca|ditolak/.test(l)),
    lateLogs.join(' | '));
  check('session dup sid: valid copy returned, garbage copy deleted',
    !dup.err && dup.val && dup.val.user === 'u'
      && db.prepare("SELECT COUNT(*) AS c FROM sessions WHERE sid='dup-sid'")
        .get().c === 1);
  // Touch on blob-digit expiry verifies numerically.
  const touch = await call((cb) => store.touch('blob-future',
    { cookie: { expires: new Date(future + 1000).toISOString() } }, cb));
  check('session touch blob expiry: success', !touch.err,
    touch.err && touch.err.message);
  store.close();
  db.close();
}

// --- Mayor 3: uploader resume int64 + scheduler int64 ---
async function scenarioUploaderResumeInt64() {
  const BIG = '9007199254740993';
  const NEIGHBOUR = '9007199254740992';
  process.env.YOUTUBE_CLIENT_ID = 'fake-client-id';
  process.env.YOUTUBE_CLIENT_SECRET = 'fake-client-secret';
  process.env.YOUTUBE_REDIRECT_URI = 'http://localhost/youtube/callback';
  const uploadDir = path.join(ROOT, 'public', 'uploads');
  fs.mkdirSync(uploadDir, { recursive: true });
  const filename = 'r19-int64-video.mp4';
  fs.writeFileSync(path.join(uploadDir, filename), Buffer.alloc(16, 7));
  const seed = seedDb();
  seed.exec('CREATE TABLE videos(id INTEGER, title TEXT, filename TEXT, '
    + 'status TEXT)');
  seed.exec("INSERT INTO videos VALUES (5, 'Video Lima', '" + filename
    + "', 'ready')");
  seed.exec('CREATE TABLE youtube_accounts(id INTEGER, channel_id TEXT, '
    + 'channel_title TEXT, access_token TEXT, refresh_token TEXT, '
    + 'validation_state TEXT, last_validated_at TEXT)');
  seed.exec("INSERT INTO youtube_accounts VALUES (7, 'chan-7', 'Chan', "
    + "NULL, 'refresh-plain', 'valid', CURRENT_TIMESTAMP)");
  seed.exec('CREATE TABLE youtube_uploads(id INTEGER, video_id INTEGER, '
    + 'account_id INTEGER, channel_id TEXT, title TEXT, description '
    + 'TEXT, tags TEXT, is_ai_content INTEGER, template_id INTEGER, '
    + 'privacy TEXT, category_id TEXT, status TEXT, bytes_sent '
    + 'INTEGER, total_bytes INTEGER, resumable_session_enc TEXT, '
    + 'last_error TEXT, youtube_video_id TEXT, percent INTEGER, '
    + 'finished_at TEXT)');
  seed.close();
  const { db, logs } = await boot();
  // Insert the int64 rows AFTER boot so reconcile does not
  // consume them before the stubbed resume below.
  const { encryptSecret } = require(path.join(ROOT, 'src', 'secretBox'));
  const sessionEnc = encryptSecret(
    'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=r19');
  db.prepare('INSERT INTO youtube_uploads(id, video_id, account_id, '
    + 'channel_id, title, privacy, category_id, status, bytes_sent, '
    + 'total_bytes, resumable_session_enc) VALUES '
    + '(9007199254740993, 5, 7, ?, ?, ?, ?, ?, 0, 16, ?), '
    + '(9007199254740992, 5, 7, ?, ?, ?, ?, ?, 0, 16, ?)')
    .run('chan-7', 'Besar', 'unlisted', '10', 'uploading', sessionEnc,
      'chan-7', 'Tetangga', 'unlisted', '10', 'done', sessionEnc);
  const manager = require(path.join(ROOT, 'src', 'youtubeManager'));
  class FakeOAuth2 {
    setCredentials(c) { this.creds = c; }
    on() {}
    async getAccessToken() { return { token: 'access-r19' }; }
  }
  manager._setGoogleForTest({
    auth: { OAuth2: FakeOAuth2 },
    youtube: () => ({
      channels: {
        list: async () => ({
          data: { items: [{ id: 'chan-7', snippet: { title: 'Chan' }, statistics: {} }] },
        }),
      },
    }),
  });
  const uploader = require(path.join(ROOT, 'src', 'youtubeUploader'));
  uploader._setDepsForTest({
    chunkSize: 4,
    sleepImpl: async () => {},
    fetchImpl: async () => ({
      status: 200,
      headers: { get: () => null },
      text: async () => JSON.stringify({
        id: 'yt-r19',
        status: { privacyStatus: 'unlisted' },
        snippet: { channelId: 'chan-7' },
      }),
    }),
  });
  // Unsafe Number input must be refused, touching nothing.
  let threw = false;
  const refuse = captureLogs(() => {});
  const orig = console.error;
  const refuseLogs = [];
  console.error = (...args) => { refuseLogs.push(args.map(String).join(' ')); };
  try {
    await uploader.resume(9007199254740993); // already rounded by JS
  } catch (_) { threw = true; } finally { console.error = orig; }
  void refuse;
  let rows = db.prepare('SELECT CAST(id AS TEXT) AS id, status '
    + 'FROM youtube_uploads ORDER BY id').all();
  check('uploader resume unsafe Number: refused + logged, rows untouched',
    threw && refuseLogs.some((l) => /Resume ditolak/.test(l))
      && rows.map((r) => r.id + ':' + r.status).join(',')
        === NEIGHBOUR + ':done,' + BIG + ':uploading',
    rows.map((r) => r.id + ':' + r.status).join(',') + ' '
      + refuseLogs.join(' | '));
  // Exact string id resumes exactly that row to done.
  const job = await uploader.resume(BIG);
  check('uploader resume exact id: job carries exact id string',
    job.uploadId === BIG, JSON.stringify(job));
  for (let i = 0; i < 100; i++) {
    const p = uploader.getProgress(job.jobId);
    if (p && ['done', 'error', 'cancelled'].includes(p.status)) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  rows = db.prepare('SELECT CAST(id AS TEXT) AS id, status, '
    + 'youtube_video_id FROM youtube_uploads ORDER BY id').all();
  check('uploader resume exact id: big row done, neighbour untouched',
    rows.map((r) => r.id + ':' + r.status).join(',')
      === NEIGHBOUR + ':done,' + BIG + ':done'
      && rows[1].youtube_video_id === 'yt-r19'
      && !rows[0].youtube_video_id,
    JSON.stringify(rows));
  const got = uploader.getUpload(BIG);
  check('uploader getUpload exact id: string id, no session leak',
    got && got.id === BIG && got.has_resumable_session === false
      && !('resumable_session_enc' in got),
    JSON.stringify(got));
  check('uploader int64: no secret/session value in boot logs',
    noSecretInLogs(logs, ['refresh-plain', 'upload_id=r19']));
  try { fs.unlinkSync(path.join(uploadDir, filename)); } catch (_) {}
}

function scenarioSchedulerInt64() {
  const fakeDb = fakeSchedulerDb('');
  fakeDb.exec("INSERT INTO streams VALUES (5,1,NULL,NULL,'idle',"
    + "'rtmp://x','k5'),(9007199254740993,1,NULL,NULL,'idle',"
    + "'rtmp://y','kbig')");
  fakeDb.exec("INSERT INTO videos VALUES (1,'a.mp4','ready')");
  fakeDb.exec('INSERT INTO schedules(id,stream_id,status,paused,'
    + 'schedule_type,start_at,stop_at) VALUES '
    + "(9007199254740993,5,'pending',0,'once',"
    + "'2026-12-20T03:00:00.000Z','2026-12-20T09:00:00.000Z'),"
    + "(20,9007199254740993,'pending',0,'once',"
    + "'2026-12-20T03:00:00.000Z','2026-12-20T09:00:00.000Z'),"
    + "(9007199254740995,5,'pending',0,'once',"
    + "'2026-12-20T00:00:00.000Z','2026-12-20T01:00:00.000Z'),"
    + "(21,'bukan-id','pending',0,'once',"
    + "'2026-12-20T03:00:00.000Z','2026-12-20T09:00:00.000Z'),"
    + "(22,5,'pending',0,'once',x'00ff','2026-12-20T09:00:00.000Z')");
  const scheduler = require(path.join(ROOT, 'src', 'scheduler'));
  const sm = mockSm();
  const { logs } = captureLogs(() => scheduler.tick(
    fakeDb, sm, 'Asia/Jakarta', new Date('2026-12-20T04:00:00.000Z')));
  const rows = fakeDb.prepare('SELECT CAST(id AS TEXT) AS id, status '
    + 'FROM schedules ORDER BY rowid').all();
  check('scheduler int64: unsafe due rows stay pending, '
    + 'expired unsafe window still closes by identity',
    rows.map((r) => r.id + ':' + r.status).join(',')
      === '9007199254740993:pending,20:pending,'
        + '9007199254740995:done,21:pending,22:pending',
    rows.map((r) => r.id + ':' + r.status).join(','));
  check('scheduler int64: nothing started/stopped on wrong row',
    sm.calls.started.length === 0 && sm.calls.stopped.length === 0,
    JSON.stringify(sm.calls));
  check('scheduler int64: precise ids logged, garbage time logged',
    logs.some((l) => l.includes('9007199254740993')
      && /tidak dijalankan/.test(l))
      && logs.some((l) => /stream_id 9007199254740993/.test(l))
      && logs.some((l) => /start_at\/stop_at tidak terbaca/.test(l)),
    logs.join(' | '));
  fakeDb.close();
}

// --- Mayor 4: reprobe ---
function scenarioReprobePlan() {
  const { planBootReprobe } = require(path.join(ROOT, 'src', 'reprobe'));
  const plan = planBootReprobe([
    { id: 5n, dupCount: 1n },
    { id: 0n, dupCount: 1n },
    { id: null, dupCount: 1n },
    { id: 'abc', dupCount: 1n },
    { id: '7', dupCount: 1n },
    { id: 7.5, dupCount: 1n },
    { id: Buffer.from('9'), dupCount: 1n },
    { id: 9007199254740993n, dupCount: 1n },
    { id: 8n, dupCount: 2n },
    { id: -3n, dupCount: 1n },
  ]);
  check('reprobe plan: only safe unique integers scheduled',
    plan.ids.join(',') === '5,0,-3', plan.ids.join(','));
  check('reprobe plan: every bad id skipped with precise reason',
    plan.skipped.length === 7
      && plan.skipped.some((s) => /NULL/.test(s.reason))
      && plan.skipped.some((s) => /"abc"/.test(s.reason))
      && plan.skipped.some((s) => /9007199254740993/.test(s.reason))
      && plan.skipped.some((s) => /cocok dengan 2 baris/.test(s.reason)),
    plan.skipped.map((s) => s.reason).join(' | '));
}

async function scenarioReprobeBoot() {
  const seed = seedDb();
  for (const table of ['videos', 'audio_tracks', 'images']) {
    seed.exec('CREATE TABLE ' + table + '(id, status TEXT, '
      + 'filename TEXT, title TEXT)');
    const ins = seed.prepare('INSERT INTO ' + table
      + ' VALUES (?, ?, ?, ?)');
    ins.run(null, 'unverified', 'null.mp4', 'null');
    ins.run('abc', 'unverified', 'abc.mp4', 'abc');
    // Integer literals (a JS number bind would store REAL).
    seed.exec('INSERT INTO ' + table
      + " VALUES (7, 'unverified', 'dup1.mp4', 'dup1'),"
      + "(7, 'unverified', 'dup2.mp4', 'dup2')");
    ins.run(7.5, 'unverified', 'real.mp4', 'real');
    seed.exec('INSERT INTO ' + table
      + " VALUES (9007199254740993, 'unverified', 'big.mp4', 'big')");
    ins.run(0, 'uploaded', 'zero.mp4', 'zero');
  }
  seed.close();
  const { db, logs } = await boot();
  for (const table of ['videos', 'audio_tracks', 'images']) {
    const rows = db.prepare('SELECT status FROM ' + table
      + ' ORDER BY rowid').all();
    check('reprobe boot ' + table + ': bad rows left unverified, '
      + 'healthy row untouched',
      rows.map((r) => r.status).join(',')
        === 'unverified,unverified,unverified,unverified,'
          + 'unverified,unverified,uploaded',
      rows.map((r) => r.status).join(','));
  }
  const joined = logs.join('\n');
  check('reprobe boot: NULL/text/real/dup/int64 each logged '
    + 'for video+audio+image',
    (joined.match(/tidak di-reprobe saat boot/g) || []).length >= 15
      && /id NULL bukan integer/.test(joined)
      && /id "abc" bukan integer/.test(joined)
      && /9007199254740993 melewati batas aman/.test(joined)
      && /cocok dengan 2 baris/.test(joined),
    joined.split('\n').filter((l) => /reprobe/i.test(l)).join(' | '));
}

// --- Minor 1: collation forms ---
async function scenarioCollationNospace(form, dupValue) {
  const seed = seedDb();
  seed.exec('CREATE TABLE playlists(' + form
    + 'TEXT COLLATE "NOCASE", name TEXT, UNIQUE(id))');
  seed.exec("INSERT INTO playlists VALUES ('A', 'lama')");
  seed.close();
  const { db, logs } = await boot();
  const indexes = db.prepare("SELECT name FROM sqlite_master "
    + "WHERE type='index' AND tbl_name='playlists'")
    .all().map((r) => r.name);
  check('collation nospace ' + form + ': no redundant index, '
    + 'no false log',
    !indexes.some((n) => n.startsWith('idx_playlists_id_unique'))
      && !logs.some((l) => /Unique index penuh id tabel playlists TIDAK/.test(l)),
    indexes.join(',') + ' ' + logs.join(' | '));
  let dupRejected = false;
  try {
    db.prepare('INSERT INTO playlists(id, name) VALUES (?, ?)')
      .run(dupValue, 'duplikat');
  } catch (_) { dupRejected = true; }
  check('collation nospace ' + form + ': duplicate really rejected',
    dupRejected
      && db.prepare('SELECT name FROM playlists').get().name === 'lama');
}

async function scenarioCollationUniqueConstraint(coll, dupValue) {
  const seed = seedDb();
  seed.exec('CREATE TABLE playlists(id TEXT, name TEXT, '
    + 'UNIQUE(id COLLATE ' + coll + '))');
  seed.exec("INSERT INTO playlists VALUES ('A', 'lama')");
  seed.close();
  const { db, logs } = await boot();
  const indexes = db.prepare("SELECT name FROM sqlite_master "
    + "WHERE type='index' AND tbl_name='playlists'")
    .all().map((r) => r.name);
  // The coarser-collation autoindex prevents duplicates but
  // is NOT an FK parent key (SQLite: foreign key mismatch),
  // so the exact-collation index is required, not redundant;
  // what must not happen is a false "not installed" log.
  check('unique constraint COLLATE ' + coll
    + ': FK-valid index ensured, no false log',
    indexes.some((n) => n.startsWith('idx_playlists_id_unique'))
      && !logs.some((l) => /Unique index penuh id tabel playlists TIDAK/.test(l)),
    indexes.join(',') + ' ' + logs.join(' | '));
  let fkOk = true;
  try {
    db.exec('CREATE TABLE child19(pid TEXT REFERENCES playlists(id))');
    db.exec("INSERT INTO child19 VALUES ('A')");
  } catch (_) { fkOk = false; }
  check('unique constraint COLLATE ' + coll + ': FK parent works', fkOk);
  let dupRejected = false;
  try {
    db.prepare('INSERT INTO playlists(id, name) VALUES (?, ?)')
      .run(dupValue, 'duplikat');
  } catch (_) { dupRejected = true; }
  check('unique constraint COLLATE ' + coll
    + ': duplicate really rejected, row intact',
    dupRejected
      && db.prepare('SELECT name FROM playlists').get().name === 'lama');
}

// --- Minor 2: generated secret ---
function scenarioGeneratedSecret() {
  process.env.SESSION_SECRET = 'test-secret-r19';
  const { migrateSecrets, decryptSecret, isEncrypted } =
    require(path.join(ROOT, 'src', 'secretBox'));
  const db = seedDb();
  db.exec('CREATE TABLE streams(id INTEGER, stream_key TEXT)');
  db.exec('CREATE TABLE youtube_accounts(id INTEGER, '
    + 'refresh_token TEXT, access_token TEXT GENERATED ALWAYS '
    + 'AS (refresh_token) VIRTUAL)');
  db.exec("INSERT INTO youtube_accounts(id, refresh_token) "
    + "VALUES (1, 'refGen19')");
  const first = captureLogs(() => migrateSecrets(db));
  const yt = db.prepare(
    'SELECT refresh_token, access_token FROM youtube_accounts').get();
  check('generated secret: refresh encrypted, generated access '
    + 'is ciphertext',
    isEncrypted(yt.refresh_token)
      && decryptSecret(yt.refresh_token) === 'refGen19'
      && isEncrypted(yt.access_token));
  const second = captureLogs(() => migrateSecrets(db));
  const third = captureLogs(() => migrateSecrets(db));
  check('generated secret: repeated boots have no false '
    + 'plaintext log',
    !second.logs.some((l) => /GENERATED|plaintext/.test(l))
      && !third.logs.some((l) => /GENERATED|plaintext/.test(l)),
    second.logs.join(' | ') + ' // ' + third.logs.join(' | '));
  check('generated secret: value never logged',
    noSecretInLogs(first.logs.concat(second.logs), ['refGen19']));
  db.close();

  // Real plaintext generated values still warn; NULL/empty
  // generated values stay silent.
  const db2 = seedDb();
  db2.exec('DROP TABLE youtube_accounts');
  db2.exec('DROP TABLE streams');
  db2.exec("CREATE TABLE streams(id INTEGER, stream_key TEXT "
    + "GENERATED ALWAYS AS ('plainKey19') VIRTUAL)");
  db2.exec('CREATE TABLE youtube_accounts(id INTEGER, '
    + 'access_token TEXT GENERATED ALWAYS AS (NULL) VIRTUAL, '
    + 'refresh_token TEXT GENERATED ALWAYS AS (12345) VIRTUAL)');
  db2.exec('INSERT INTO streams(id) VALUES (1)');
  db2.exec('INSERT INTO youtube_accounts(id) VALUES (1)');
  const plain = captureLogs(() => migrateSecrets(db2));
  const joined = plain.logs.join('\n');
  check('generated plaintext string/int: still logged',
    /streams\.stream_key/.test(joined)
      && /youtube_accounts\.refresh_token/.test(joined)
      && /GENERATED/.test(joined),
    joined);
  check('generated NULL: no log, plaintext value not logged',
    !/youtube_accounts\.access_token/.test(joined)
      && noSecretInLogs(plain.logs, ['plainKey19', '12345']),
    joined);
  db2.close();

  // Generated blob plaintext warns; generated empty stays silent.
  const db3 = seedDb();
  db3.exec('DROP TABLE youtube_accounts');
  db3.exec('DROP TABLE streams');
  db3.exec('CREATE TABLE streams(id INTEGER, stream_key BLOB '
    + "GENERATED ALWAYS AS (x'736563') VIRTUAL)");
  db3.exec("CREATE TABLE youtube_accounts(id INTEGER, "
    + "access_token TEXT GENERATED ALWAYS AS ('') VIRTUAL, "
    + 'refresh_token TEXT)');
  db3.exec('INSERT INTO streams(id) VALUES (1)');
  db3.exec('INSERT INTO youtube_accounts(id, refresh_token) '
    + 'VALUES (1, NULL)');
  const blob = captureLogs(() => migrateSecrets(db3));
  check('generated blob: logged; generated empty: silent',
    /streams\.stream_key/.test(blob.logs.join('\n'))
      && !/access_token/.test(blob.logs.join('\n')),
    blob.logs.join(' | '));
  db3.close();
}

async function scenarioHealthy() {
  const { db, logs } = await boot();
  check('healthy boot: schema present',
    !!db.prepare("SELECT 1 FROM sqlite_master WHERE name='playlists'").get());
  check('healthy boot: no secret/session/unique/infer/reprobe '
    + 'failure logs',
    !logs.some((l) => /\[secretBox\]|\[session\]|Unique index penuh|Inferensi tipe|tidak tuntas|TIDAK|tidak di-reprobe|tidak dijalankan|tidak terbaca/.test(l)),
    logs.join(' | '));
}

(async () => {
  try {
    if (SCENARIO === 'main') await scenarioMain();
    else if (SCENARIO === 'identity-scheduler') scenarioIdentityScheduler();
    else if (SCENARIO === 'identity-scheduler-worowid') scenarioIdentitySchedulerWoRowid();
    else if (SCENARIO === 'identity-uploader-boot') await scenarioIdentityUploaderBoot();
    else if (SCENARIO === 'session-expired-types') await scenarioSessionExpiredTypes();
    else if (SCENARIO === 'uploader-resume-int64') await scenarioUploaderResumeInt64();
    else if (SCENARIO === 'scheduler-int64') scenarioSchedulerInt64();
    else if (SCENARIO === 'reprobe-boot') await scenarioReprobeBoot();
    else if (SCENARIO === 'reprobe-plan') scenarioReprobePlan();
    else if (SCENARIO === 'collation-nospace-double') await scenarioCollationNospace('"id"', 'a');
    else if (SCENARIO === 'collation-nospace-bracket') await scenarioCollationNospace('[id]', 'a');
    else if (SCENARIO === 'collation-nospace-single') await scenarioCollationNospace("'id'", 'a');
    else if (SCENARIO === 'collation-nospace-backtick') await scenarioCollationNospace('`id`', 'a');
    else if (SCENARIO === 'collation-unique-constraint') await scenarioCollationUniqueConstraint('NOCASE', 'a');
    else if (SCENARIO === 'collation-unique-rtrim') await scenarioCollationUniqueConstraint('RTRIM', 'A ');
    else if (SCENARIO === 'generated-secret') scenarioGeneratedSecret();
    else if (SCENARIO === 'healthy') await scenarioHealthy();
    else throw new Error('unknown scenario ' + SCENARIO);
  } catch (err) {
    failed++;
    console.log('  FAIL  scenario threw -> ' + (err && err.stack ? err.stack : err));
  }
  console.log('[round19 ' + SCENARIO + '] ' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();
