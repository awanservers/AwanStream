// Round 20 regression tests (re-reviewer playlist/judul):
//   Mayor A: legacy schedule times (space/offset/date-only/
//     fractional/no-zone) compared lexicographically in SQL;
//     impossible dates normalised. Epoch comparison everywhere.
//   Mayor B: sessions sid/sess COLLATE NOCASE matched/deleted
//     the case-variant row. Binary byte-exact now.
//   Mayor C: duplicate ids guessed by uploader/manager
//     (video/template/account/upload/latest, disconnect).
//   Minor 1-8: paused/finished garbage stop, int64 route ids,
//     audio getFilePath, generated secret first boot, rowKey
//     composite collision, session log spam, irrelevant badRef,
//     displayId blob.
//
//   node scripts/test-round20-schedule-session-duplicates.js
// ISOLATION: better-sqlite3 redirected to a temp DB, seeded
// BEFORE module load; scenarios run as child processes of this
// file (R20_SCENARIO) because the db handle is a singleton.

const os = require('os');
const fs = require('fs');
const path = require('path');
const Module = require('module');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'awanstream-r20-'));
const TMP_DB = path.join(TMP_DIR, 'test.db');
const SCENARIO = process.env.R20_SCENARIO || 'main';
process.env.SESSION_SECRET = 'r20-test-secret';
process.env.NODE_ENV = 'test';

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
async function captureLogsAsync(fn) {
  const logs = [];
  const orig = console.error;
  console.error = (...args) => { logs.push(args.map(String).join(' ')); };
  try {
    return { result: await fn(), logs };
  } finally {
    console.error = orig;
  }
}
const call = (fn) => new Promise((resolve) => fn((err, val) => resolve({ err, val })));
const noSecret = (logs, values) =>
  !values.some((v) => logs.join('\n').includes(v));

// ---------- schedule times (Mayor A + minor 1/7) ----------
function fakeSchedulerDb() {
  const fakeDb = seedDb();
  fakeDb.exec('CREATE TABLE schedules(id INTEGER, stream_id INTEGER, '
    + 'status TEXT, paused INTEGER, schedule_type TEXT, '
    + 'daily_time_start TEXT, daily_time_stop TEXT, mode_duration TEXT, '
    + 'duration_hours REAL, repeat_days TEXT, date_range_start TEXT, '
    + 'date_range_end TEXT, start_at TEXT, stop_at TEXT, last_error TEXT)');
  fakeDb.exec('CREATE TABLE streams(id INTEGER, video_id INTEGER, '
    + 'playlist_id INTEGER, audio_id INTEGER, status TEXT, '
    + 'rtmp_url TEXT, stream_key TEXT)');
  fakeDb.exec('CREATE TABLE videos(id INTEGER, filename TEXT, status TEXT)');
  fakeDb.exec('CREATE TABLE audio_tracks(id INTEGER, filename TEXT, status TEXT)');
  fakeDb.exec('CREATE TABLE playlists(id INTEGER, type TEXT)');
  return fakeDb;
}
function mockSm() {
  const calls = { started: [], stopped: [], streams: [] };
  return {
    calls,
    isRunning: () => false,
    startStream: (stream) => {
      calls.started.push(stream.id);
      calls.streams.push(stream);
    },
    stopStream: (id) => { calls.stopped.push(id); },
  };
}
const NOW = new Date('2026-12-20T13:00:00.000Z');

function scenarioScheduleTimes() {
  const { parseScheduleTime } = require(path.join(ROOT, 'src', 'scheduleTime'));
  check('parse space = UTC', parseScheduleTime('2026-12-20 10:00:00')
    === Date.UTC(2026, 11, 20, 10));
  check('parse offset honoured', parseScheduleTime('2026-12-20T19:00:00+07:00')
    === Date.UTC(2026, 11, 20, 12));
  check('parse date-only = midnight UTC', parseScheduleTime('2026-12-20')
    === Date.UTC(2026, 11, 20));
  check('parse fractional/no-zone', parseScheduleTime('2026-12-20T10:00:00.500')
    === Date.UTC(2026, 11, 20, 10, 0, 0, 500));
  check('parse Feb30 rejected', parseScheduleTime('2026-02-30T10:00:00Z') === null);
  check('parse T24 rejected', parseScheduleTime('2026-12-20T24:00:00Z') === null);
  check('parse garbage/blob rejected',
    parseScheduleTime('besok') === null
    && parseScheduleTime(Buffer.from('2026-12-20')) === null);

  const fakeDb = fakeSchedulerDb();
  const insStream = fakeDb.prepare('INSERT INTO streams VALUES (?,?,?,?,?,?,?)');
  for (let i = 1; i <= 16; i++) {
    insStream.run(i, i, null, null, 'idle', 'rtmp://x/' + i, 'key' + i);
    fakeDb.prepare('INSERT INTO videos VALUES (?,?,?)')
      .run(i, 'v' + i + '.mp4', 'ready');
  }
  // muxing stream 12: unsafe irrelevant video/audio refs
  fakeDb.prepare('UPDATE streams SET playlist_id=50, video_id=?, audio_id=? WHERE id=12')
    .run(9007199254740993n, 9007199254740995n);
  fakeDb.exec("INSERT INTO playlists VALUES (50,'muxing')");
  // single stream 13: unsafe playlist ref blocks
  fakeDb.prepare('UPDATE streams SET playlist_id=? WHERE id=13')
    .run(9007199254740993n);
  // duplicate stream id 14, duplicate video id for stream 15
  insStream.run(14, 14, null, null, 'idle', 'rtmp://x/dup', 'keydup');
  fakeDb.prepare('UPDATE streams SET video_id=60 WHERE id=15').run();
  fakeDb.exec("INSERT INTO videos VALUES (60,'a.mp4','ready'),(60,'b.mp4','ready')");
  fakeDb.prepare("UPDATE streams SET status='running' WHERE id IN (7,8)").run();

  const ins = fakeDb.prepare('INSERT INTO schedules(id,stream_id,status,paused,'
    + 'schedule_type,daily_time_start,start_at,stop_at) VALUES (?,?,?,?,?,?,?,?)');
  ins.run(1, 1, 'pending', 0, 'once', null, '2026-12-20 10:00:00', '2026-12-20 23:59:00');
  ins.run(2, 2, 'pending', 0, 'once', null, '2026-12-20T19:00:00+07:00', '2026-12-20T23:00:00+07:00');
  ins.run(3, 3, 'pending', 0, 'once', null, '2026-12-20T21:00:00+07:00', '2026-12-20T23:00:00+07:00');
  ins.run(4, 4, 'pending', 0, 'once', null, '2026-02-30T10:00:00Z', '2026-12-21T10:00:00Z');
  ins.run(5, 5, 'pending', 0, 'once', null, '2026-12-20', '2026-12-21');
  ins.run(6, 6, 'pending', 0, 'once', null, '2026-12-20T12:59:59.500', '2026-12-20T13:00:00.500');
  ins.run(7, 7, 'started', 0, 'once', null, '2026-12-20 10:00:00', '2026-12-20 12:00:00');
  ins.run(8, 8, 'started', 1, 'once', null, '2026-12-20T10:00:00Z', 'sampah');
  ins.run(9, 9, 'started', 0, 'once', null, '2026-12-20T10:00:00Z', 'sampah');
  ins.run(10, 10, 'pending', 0, 'once', null, '2026-12-20T10:00:00+07:00', '2026-12-20T19:00:00+07:00');
  ins.run(11, 11, 'pending', 0, 'once', null, '2026-12-20T24:00:00Z', '2026-12-21T10:00:00Z');
  ins.run(12, 12, 'pending', 0, 'once', null, '2026-12-20T12:00:00Z', '2026-12-20T20:00:00Z');
  ins.run(13, 13, 'pending', 0, 'once', null, '2026-12-20T12:00:00Z', '2026-12-20T20:00:00Z');
  ins.run(14, 14, 'pending', 0, 'once', null, '2026-12-20T12:00:00Z', '2026-12-20T20:00:00Z');
  ins.run(15, 15, 'pending', 0, 'once', null, '2026-12-20T12:00:00Z', '2026-12-20T20:00:00Z');
  ins.run(16, 16, 'error', 0, 'daily', '20:00', '2026-12-20T10:00:00+07:00', '2026-12-20T19:00:00+07:00');

  const scheduler = require(path.join(ROOT, 'src', 'scheduler'));
  const sm = mockSm();
  const first = captureLogs(() => scheduler.tick(fakeDb, sm, 'UTC', NOW));
  const rows = {};
  for (const r of fakeDb.prepare('SELECT id,status,start_at FROM schedules').all()) {
    rows[r.id] = r;
  }
  const second = captureLogs(() => scheduler.tick(fakeDb, sm, 'UTC', NOW));
  const expect = {
    1: 'started', 2: 'started', 3: 'pending', 4: 'pending',
    5: 'started', 6: 'started', 7: 'done', 8: 'cancelled',
    9: 'done', 10: 'done', 11: 'pending', 12: 'started',
    13: 'pending', 14: 'pending', 15: 'pending', 16: 'pending',
  };
  for (const [id, status] of Object.entries(expect)) {
    check('tick schedule ' + id + ' -> ' + status,
      rows[id].status === status, rows[id].status);
  }
  check('error recurring advanced to next occurrence',
    rows[16].start_at === '2026-12-20T20:00:00.000Z', rows[16].start_at);
  check('started streams exact set',
    [...new Set(sm.calls.started)].sort((a, b) => a - b).join(',')
      === '1,2,5,6,12', sm.calls.started.join(','));
  check('stopped streams (timed + paused garbage stop)',
    [...new Set(sm.calls.stopped)].sort((a, b) => a - b).join(',')
      === '7,8', sm.calls.stopped.join(','));
  const mux = sm.calls.streams.find((s) => s.id === 12);
  check('muxing irrelevant unsafe refs nulled, not rounded',
    mux && mux.video_id === null && mux.audio_id === null
      && mux.playlist_id === 50, JSON.stringify(mux));
  const badTimeLogs = first.logs.filter((l) => l.includes('tidak terbaca sebagai waktu'));
  check('impossible/garbage times logged once each (4,8,9,11)',
    badTimeLogs.length === 4, badTimeLogs.join(' | '));
  check('second tick does not re-log bad times',
    second.logs.filter((l) => l.includes('tidak terbaca sebagai waktu')).length === 0,
    second.logs.join(' | '));
  check('duplicate stream/video + badRef logged',
    first.logs.some((l) => l.includes('baris streams'))
    && first.logs.some((l) => l.includes('baris videos'))
    && first.logs.some((l) => l.includes('playlist_id')),
    first.logs.join(' | '));
  check('no stream key in logs', noSecret(first.logs, ['key1', 'keydup']));
  fakeDb.close();
}

function scenarioReconcileTimes() {
  const fakeDb = fakeSchedulerDb();
  const ins = fakeDb.prepare('INSERT INTO schedules(id,stream_id,status,paused,'
    + 'schedule_type,daily_time_start,start_at,stop_at) VALUES (?,?,?,?,?,?,?,?)');
  ins.run(1, 1, 'pending', 0, 'once', null, '2026-12-20 10:00:00', '2026-12-20 23:59:00');
  ins.run(2, 2, 'pending', 0, 'once', null, '2026-12-20T10:00:00+07:00', '2026-12-20T19:00:00+07:00');
  ins.run(3, 3, 'pending', 0, 'once', null, '2026-02-30T10:00:00Z', '2026-02-30T12:00:00Z');
  ins.run(4, 4, 'pending', 0, 'daily', '20:00', '2026-12-20T19:00:00+07:00', '2026-12-20T23:00:00+07:00');
  ins.run(5, 5, 'pending', 0, 'daily', '20:00', '2026-12-20T21:00:00+07:00', '2026-12-20T23:00:00+07:00');
  const scheduler = require(path.join(ROOT, 'src', 'scheduler'));
  const { logs } = captureLogs(
    () => scheduler.reconcileOnBoot(fakeDb, 'UTC', NOW));
  const rows = {};
  for (const r of fakeDb.prepare('SELECT id,status,start_at FROM schedules').all()) {
    rows[r.id] = r;
  }
  check('reconcile space window still open stays pending', rows[1].status === 'pending');
  check('reconcile offset window passed done', rows[2].status === 'done');
  check('reconcile impossible date untouched + logged',
    rows[3].status === 'pending'
    && logs.some((l) => l.includes('tidak terbaca sebagai waktu')));
  check('reconcile missed recurring offset advanced',
    rows[4].status === 'pending'
    && rows[4].start_at === '2026-12-20T20:00:00.000Z', JSON.stringify(rows[4]));
  check('reconcile future recurring offset untouched',
    rows[5].status === 'pending'
    && rows[5].start_at === '2026-12-20T21:00:00+07:00');
  fakeDb.close();
}

// ---------- sessions (Mayor B + minor 6) ----------
async function scenarioSessionNocase() {
  const { createSessionStore } = require(path.join(ROOT, 'src', 'sessionStore'));
  class FakeStore {}
  const future = Date.now() + 3600000;
  const mk = (name, ddl, rows) => {
    // better-sqlite3 is redirected to TMP_DB in this harness,
    // so seed the sessions table there; the store opens the
    // same file whatever dir it is given.
    const dir = path.join(TMP_DIR, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'sessions.db'), '');
    const seed = seedDb();
    seed.exec('DROP TABLE IF EXISTS sessions');
    seed.exec(ddl);
    const ins = seed.prepare('INSERT INTO sessions VALUES (?,?,?)');
    for (const r of rows) ins.run(...r);
    seed.close();
    return createSessionStore({ Store: FakeStore }, { dir });
  };

  // (a) sid/sess NOCASE, no unique key: corrupt abc copy must
  // not take healthy ABC/AbC with it.
  let store = mk('a',
    'CREATE TABLE sessions(sid TEXT COLLATE NOCASE, expired INTEGER, '
    + 'sess TEXT COLLATE NOCASE)',
    [['ABC', future, '{"user":"A"}'],
     ['abc', future, 'rusak'],
     ['AbC', future, '{"user":"C"}']]);
  let got = await call((cb) => store.get('abc', cb));
  check('get abc corrupt copy refused', !got.err && got.val === null);
  got = await call((cb) => store.get('ABC', cb));
  check('get ABC returns own session', got.val && got.val.user === 'A');
  got = await call((cb) => store.get('AbC', cb));
  check('get AbC returns own session', got.val && got.val.user === 'C');
  let left = store.db.prepare('SELECT sid FROM sessions ORDER BY sid').all()
    .map((r) => r.sid).join(',');
  check('corrupt copy deleted alone', left === 'ABC,AbC', left);
  await call((cb) => store.set('abc', { user: 'b' }, cb));
  got = await call((cb) => store.get('ABC', cb));
  check('set abc does not overwrite ABC', got.val && got.val.user === 'A');
  await call((cb) => store.touch('abc', { cookie: {} }, cb));
  const exp = store.db.prepare(
    'SELECT sid, expired FROM sessions').all();
  check('touch abc only extends abc',
    exp.find((r) => r.sid === 'ABC').expired === future
    && exp.find((r) => r.sid === 'abc').expired !== future,
    JSON.stringify(exp));
  await call((cb) => store.destroy('abc', cb));
  left = store.db.prepare('SELECT sid FROM sessions ORDER BY sid').all()
    .map((r) => r.sid).join(',');
  check('destroy abc leaves case variants', left === 'ABC,AbC', left);
  store.close();

  // (b) sid NOCASE PRIMARY KEY: get/set variant must not hit ABC.
  store = mk('b',
    'CREATE TABLE sessions(sid TEXT COLLATE NOCASE PRIMARY KEY, '
    + 'expired INTEGER, sess TEXT)',
    [['ABC', future, '{"user":"A"}']]);
  got = await call((cb) => store.get('abc', cb));
  check('PK NOCASE get abc is null', !got.err && got.val === null);
  const setRes = await call((cb) => store.set('abc', { user: 'b' }, cb));
  got = await call((cb) => store.get('ABC', cb));
  check('PK NOCASE set abc refused, ABC intact',
    !!setRes.err && got.val && got.val.user === 'A');
  store.close();

  // (c) garbage + RAISE(IGNORE) delete: log once, not per request.
  store = mk('c',
    'CREATE TABLE sessions(sid TEXT, expired, sess TEXT); '
    + 'CREATE TRIGGER no_del BEFORE DELETE ON sessions '
    + 'BEGIN SELECT RAISE(IGNORE); END',
    [['garbage-sid', 'bukan-epoch', '{}']]);
  const logs = [];
  const orig = console.error;
  console.error = (...a) => logs.push(a.map(String).join(' '));
  for (let i = 0; i < 3; i++) await call((cb) => store.get('garbage-sid', cb));
  console.error = orig;
  check('garbage get logs once per state (2 lines total)',
    logs.length === 2, logs.join(' | '));
  check('sid credential never logged', noSecret(logs, ['garbage-sid']));
  store.close();

  // (d) healthy: binary unique index on NOCASE column with
  // pre-existing case variants; each sid its own session.
  store = mk('d',
    'CREATE TABLE sessions(sid TEXT COLLATE NOCASE, expired INTEGER, sess TEXT)',
    [['ABC', future, '{"user":"A"}'], ['abc', future, '{"user":"b"}']]);
  const idx = store.db.prepare('PRAGMA index_list(sessions)').all()
    .filter((i) => i.unique);
  const colls = idx.map((i) => store.db.prepare(
    'PRAGMA index_xinfo("' + i.name + '")').all()
    .filter((c) => c.key === 1).map((c) => c.coll).join(','));
  check('created sid unique index is BINARY', colls.includes('BINARY'),
    colls.join(' | '));
  await call((cb) => store.set('abc', { user: 'b2' }, cb));
  got = await call((cb) => store.get('ABC', cb));
  const got2 = await call((cb) => store.get('abc', cb));
  check('case variants stay separate under binary index',
    got.val.user === 'A' && got2.val.user === 'b2');
  store.close();
}

// ---------- duplicates (Mayor C + minor 2/3/5/8) ----------
async function scenarioDuplicates() {
  const seed = seedDb();
  seed.exec('CREATE TABLE videos(id INTEGER, title TEXT, filename TEXT, status TEXT)');
  seed.exec('CREATE TABLE youtube_templates(id INTEGER, title TEXT, '
    + 'description TEXT, tags TEXT, category_id TEXT, privacy TEXT, '
    + 'is_ai_content INTEGER)');
  seed.exec('CREATE TABLE youtube_accounts(id INTEGER, channel_id TEXT, '
    + 'channel_title TEXT, access_token TEXT, refresh_token TEXT, '
    + 'validation_state TEXT, last_validated_at TEXT)');
  seed.exec('CREATE TABLE youtube_uploads(id INTEGER, video_id INTEGER, '
    + 'account_id INTEGER, status TEXT, title, privacy TEXT, '
    + 'resumable_session_enc TEXT, total_bytes INTEGER)');
  seed.exec('CREATE TABLE audio_tracks(id INTEGER, title TEXT, '
    + 'filename TEXT, status TEXT)');
  seed.exec("INSERT INTO videos VALUES (7,'A','a.mp4','ready'),"
    + "(7,'B','b.mp4','ready'),(8,'C','c.mp4','ready')");
  seed.exec("INSERT INTO youtube_templates VALUES "
    + "(5,'T1','desc1','','10','public',0),"
    + "(5,'T2','desc2','','10','private',0),"
    + "(6,'T3','desc3','','10','unlisted',0)");
  seed.exec("INSERT INTO youtube_accounts VALUES "
    + "(9,'UC1','Satu',NULL,'refresh-1','valid',CURRENT_TIMESTAMP),"
    + "(9,'UC2','Dua',NULL,'refresh-2','valid',CURRENT_TIMESTAMP)");
  seed.exec("INSERT INTO audio_tracks VALUES "
    + "(40,'X','x.mp3','uploaded'),(40,'Y','y.mp3','uploaded')");
  seed.prepare('INSERT INTO audio_tracks VALUES (?,?,?,?)')
    .run(9007199254740992n, 'Tetangga', 'r20-neighbour.mp3', 'uploaded');
  seed.prepare('INSERT INTO audio_tracks VALUES (?,?,?,?)')
    .run(9007199254740993n, 'Eksak', 'r20-exact.mp3', 'uploaded');
  seed.close();

  const { db } = require(path.join(ROOT, 'src', 'db'));
  const { encryptSecret } = require(path.join(ROOT, 'src', 'secretBox'));
  const manager = require(path.join(ROOT, 'src', 'youtubeManager'));
  const uploader = require(path.join(ROOT, 'src', 'youtubeUploader'));
  const audio = require(path.join(ROOT, 'src', 'audioManager'));

  // template duplicate: privacy must not be guessed
  let threw = null;
  const tpl = captureLogs(() => {
    try {
      uploader._resolveOptions({ title: 'V' }, { templateId: '5' });
    } catch (e) { threw = e; }
  });
  check('duplicate template rejected + logged',
    threw && /ambigu/.test(threw.message)
    && tpl.logs.some((l) => l.includes('youtube_templates')),
    threw && threw.message);
  const okTpl = uploader._resolveOptions({ title: 'V' }, { templateId: '6' });
  check('healthy template resolves', okTpl.privacy === 'unlisted');

  // resume duplicate video
  db.prepare('INSERT INTO youtube_uploads(id,video_id,account_id,status,'
    + 'resumable_session_enc,total_bytes) VALUES (10,7,9,?,?,10)')
    .run('error', encryptSecret(
      'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=x'));
  const resume = await captureLogsAsync(async () => {
    try { await uploader.resume('10'); return null; }
    catch (e) { return e; }
  });
  check('resume duplicate video rejected + logged',
    resume.result && /ambigu/.test(resume.result.message)
    && resume.logs.some((l) => l.includes('baris videos')),
    resume.result && resume.result.message);

  // disconnect duplicate / ghost / garbage
  const disc = await captureLogsAsync(() => manager.disconnect('9'));
  check('disconnect duplicate honest failure, rows kept',
    disc.result.ok === false && !disc.result.alreadyDisconnected
    && db.prepare('SELECT COUNT(*) AS c FROM youtube_accounts WHERE id=9')
      .get().c === 2
    && disc.logs.some((l) => l.includes('Disconnect ditolak')),
    JSON.stringify(disc.result));
  const ghost = await manager.disconnect('999');
  check('disconnect ghost alreadyDisconnected',
    ghost.ok === true && ghost.alreadyDisconnected === true);
  const garbage = await captureLogsAsync(() => manager.disconnect('abc'));
  check('disconnect garbage honest failure',
    garbage.result.ok === false && !garbage.result.alreadyDisconnected);
  check('no token in disconnect logs',
    noSecret(disc.logs.concat(garbage.logs),
      ['refresh-1', 'refresh-2']));

  // getUpload / latest duplicate + blob sanitize
  db.exec("INSERT INTO youtube_uploads(id,video_id,status,title) VALUES "
    + "(20,30,'done','satu'),(20,30,'error','dua'),"
    + "(21,31,'done','lama'),(23,31,'error','baru')");
  db.prepare('INSERT INTO youtube_uploads(id,video_id,status,title) '
    + 'VALUES (24,32,?,?)').run('done', Buffer.from([1, 2, 3]));
  const up1 = captureLogs(() => uploader.getUpload('20'));
  const up2 = captureLogs(() => uploader.getUpload('20'));
  check('getUpload duplicate null + log once',
    up1.result === null && up1.logs.length === 1
    && up2.result === null && up2.logs.length === 0);
  const latestDup = captureLogs(() => uploader.getLatestUploadForVideo(30));
  check('latest duplicate tie null + logged',
    latestDup.result === null && latestDup.logs.length === 1);
  const latestOk = uploader.getLatestUploadForVideo(31);
  check('latest healthy picks newest', latestOk && latestOk.id === 23);
  const blobRow = uploader.getUpload('24');
  check('displayId blob sanitized in upload row',
    blobRow && blobRow.title === '<blob 3 byte>'
    && !JSON.stringify(blobRow).includes('"type":"Buffer"'),
    JSON.stringify(blobRow));

  // audio exact int64 + duplicate
  const audioDir = path.join(ROOT, 'public', 'uploads', 'audio');
  fs.mkdirSync(audioDir, { recursive: true });
  fs.writeFileSync(path.join(audioDir, 'r20-exact.mp3'), 'x');
  fs.writeFileSync(path.join(audioDir, 'r20-neighbour.mp3'), 'y');
  try {
    const exactPath = audio.getFilePath('9007199254740993');
    check('audio getFilePath int64 exact file',
      exactPath && exactPath.endsWith('r20-exact.mp3'), exactPath);
    const dupPath = captureLogs(() => audio.getFilePath(40));
    check('audio getFilePath duplicate null + logged',
      dupPath.result === null && dupPath.logs.length === 1);
    check('audio get duplicate undefined', audio.get(40) === undefined);
    check('audio get int64 exact',
      audio.get('9007199254740993').title === 'Eksak');
  } finally {
    fs.rmSync(path.join(audioDir, 'r20-exact.mp3'), { force: true });
    fs.rmSync(path.join(audioDir, 'r20-neighbour.mp3'), { force: true });
  }

  // rowKey composite collision + displayId
  const { resolveRowIdentity } = require(path.join(ROOT, 'src', 'rowIdentity'));
  const { displayId } = require(path.join(ROOT, 'src', 'exactId'));
  db.exec('CREATE TABLE r20_pk(a TEXT, b TEXT, PRIMARY KEY(a,b)) WITHOUT ROWID');
  db.exec("INSERT INTO r20_pk VALUES ('a|b','c'),('a','b|c')");
  const identity = resolveRowIdentity(db, 'r20_pk');
  const pkRows = db.prepare('SELECT ' + identity.selectSql()
    + ', a, b FROM r20_pk').all();
  check('rowKey composite a|b,c vs a,b|c differ',
    identity.rowKey(pkRows[0]) !== identity.rowKey(pkRows[1]),
    pkRows.map((r) => identity.rowKey(r)).join(' vs '));
  check('displayId blob placeholder',
    displayId(Buffer.from([9, 9])) === '<blob 2 byte>');

  // exact id parsers (minor 2)
  const { parseOptionalId, parsePathId } = require(
    path.join(ROOT, 'src', 'inputUtils'));
  check('parseOptionalId exact string int64',
    parseOptionalId('9007199254740993', { exact: true }).id
      === '9007199254740993');
  check('parseOptionalId non-exact rejects int64 string',
    parseOptionalId('9007199254740993').error === true);
  check('parseOptionalId JSON unsafe number rejected even exact',
    parseOptionalId(9007199254740992, { exact: true }).error === true);
  check('parsePathId exact string int64',
    parsePathId('9007199254740993', { exact: true })
      === '9007199254740993'
    && parsePathId('9007199254740993') === null);
  const { validatePostedFields } = require(
    path.join(ROOT, 'src', 'postedFields'));
  const postedDup = validatePostedFields(db,
    { account_id: '9' }, { exactIdFields: ['account_id'] });
  check('postedFields duplicate account ambigu',
    !!postedDup.error && /ambigu/.test(postedDup.error),
    postedDup.error);
}

// ---------- generated secret (minor 4) ----------
function scenarioGeneratedSecret() {
  const seed = seedDb();
  seed.exec('CREATE TABLE streams(id INTEGER, stream_key TEXT)');
  seed.exec("INSERT INTO streams VALUES (1,'stream-secret-plain')");
  seed.exec('CREATE TABLE youtube_accounts(id INTEGER, '
    + 'refresh_token TEXT, access_token TEXT GENERATED ALWAYS AS '
    + '(refresh_token) VIRTUAL)');
  seed.exec("INSERT INTO youtube_accounts(id,refresh_token) "
    + "VALUES (1,'refresh-secret-plain')");
  seed.close();
  const { db } = require(path.join(ROOT, 'src', 'db'));
  const { migrateSecrets: migrateBoot } = require(
    path.join(ROOT, 'src', 'secretBox'));
  const { logs } = captureLogs(() => migrateBoot(db));
  const row = db.prepare(
    'SELECT access_token, refresh_token FROM youtube_accounts').get();
  const { isEncrypted, migrateSecrets } = require(
    path.join(ROOT, 'src', 'secretBox'));
  check('generated access_token ciphertext after first boot',
    isEncrypted(row.access_token) && isEncrypted(row.refresh_token));
  check('no false generated plaintext log on first boot',
    !logs.some((l) => l.includes('access_token')
      && l.includes('GENERATED')), logs.join(' | '));
  check('no secret values in boot logs',
    noSecret(logs, ['stream-secret-plain', 'refresh-secret-plain']));
  const again = captureLogs(() => migrateSecrets(db));
  check('second migrate silent for generated',
    !again.logs.some((l) => l.includes('GENERATED')),
    again.logs.join(' | '));
}
function scenarioGeneratedPlain() {
  const seed = seedDb();
  seed.exec('CREATE TABLE streams(id INTEGER, stream_key TEXT)');
  seed.exec('CREATE TABLE youtube_accounts(id INTEGER, '
    + 'refresh_token TEXT, access_token TEXT GENERATED ALWAYS AS '
    + "('literal-secret-plain') VIRTUAL)");
  seed.exec('INSERT INTO youtube_accounts(id,refresh_token) VALUES (1,NULL)');
  seed.close();
  const { db } = require(path.join(ROOT, 'src', 'db'));
  const { migrateSecrets } = require(path.join(ROOT, 'src', 'secretBox'));
  const { logs } = captureLogs(() => migrateSecrets(db));
  check('generated literal plaintext still logged',
    logs.some((l) => l.includes('access_token')
      && l.includes('GENERATED')), logs.join(' | '));
  check('literal secret not in log',
    noSecret(logs, ['literal-secret-plain']));
}

// ---------- routes int64 (minor 2 end-to-end) ----------
async function scenarioRoutesInt64() {
  process.env.YOUTUBE_CLIENT_ID = 'r20-client';
  process.env.YOUTUBE_CLIENT_SECRET = 'r20-secret';
  process.env.YOUTUBE_REDIRECT_URI = 'http://127.0.0.1/callback';
  const seed = seedDb();
  seed.exec('CREATE TABLE videos(id INTEGER, title TEXT, filename TEXT, status TEXT)');
  seed.exec('CREATE TABLE youtube_templates(id INTEGER, title TEXT, '
    + 'description TEXT, tags TEXT, category_id TEXT, privacy TEXT, '
    + 'is_ai_content INTEGER)');
  seed.exec('CREATE TABLE youtube_accounts(id INTEGER, channel_id TEXT, '
    + 'channel_title TEXT, access_token TEXT, refresh_token TEXT, '
    + 'validation_state TEXT, last_validated_at TEXT)');
  const BIG = 9007199254740993n;
  seed.prepare('INSERT INTO videos VALUES (?,?,?,?)')
    .run(BIG, 'Video Besar', 'r20-big.mp4', 'ready');
  seed.prepare('INSERT INTO youtube_templates VALUES (?,?,?,?,?,?,?)')
    .run(BIG + 2n, 'Tpl', 'desc', '', '10', 'private', 0);
  seed.close();

  const { db, ensureSchema } = require(path.join(ROOT, 'src', 'db'));
  ensureSchema();
  const { encryptSecret } = require(path.join(ROOT, 'src', 'secretBox'));
  db.prepare('INSERT INTO youtube_accounts(id,channel_id,channel_title,'
    + 'refresh_token,validation_state,last_validated_at) '
    + 'VALUES (?,?,?,?,?,CURRENT_TIMESTAMP)')
    .run(BIG + 4n, 'UC_BIG', 'Channel Besar',
      encryptSecret('refresh-big'), 'valid');
  db.prepare('INSERT INTO youtube_uploads(id,video_id,account_id,status,'
    + 'resumable_session_enc,total_bytes) VALUES (?,?,?,?,?,10)')
    .run(BIG + 6n, BIG, BIG + 4n, 'error', encryptSecret(
      'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=big'));

  const manager = require(path.join(ROOT, 'src', 'youtubeManager'));
  const uploader = require(path.join(ROOT, 'src', 'youtubeUploader'));
  const revoked = [];
  class FakeOAuth2 {
    setCredentials(c) { this.creds = c; }
    on() {}
    async getAccessToken() { return { token: 'access-big' }; }
    async revokeToken(t) { revoked.push(t); }
  }
  manager._setGoogleForTest({
    auth: { OAuth2: FakeOAuth2 },
    youtube: () => ({
      channels: {
        list: async () => ({
          data: {
            items: [{
              id: 'UC_BIG',
              snippet: { title: 'Channel Besar', thumbnails: {} },
              statistics: { subscriberCount: '1', videoCount: '1', viewCount: '1' },
            }],
          },
        }),
      },
    }),
  });
  const uploadDir = path.join(ROOT, 'public', 'uploads');
  fs.mkdirSync(uploadDir, { recursive: true });
  fs.writeFileSync(path.join(uploadDir, 'r20-big.mp4'), '0123456789');
  let fetchMeta = null;
  uploader._setDepsForTest({
    chunkSize: 4,
    sleepImpl: async () => {},
    fetchImpl: async (url, options = {}) => {
      const headers = options.headers || {};
      const resp = (status, hdrs = {}, body = '') => ({
        status,
        headers: {
          get: (n) => hdrs[String(n).toLowerCase()] ?? null,
        },
        text: async () => body,
      });
      if (options.method === 'POST') {
        fetchMeta = JSON.parse(options.body);
        return resp(200, {
          location: 'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=new',
        });
      }
      if (String(headers['Content-Range'] || '').startsWith('bytes */')) {
        return resp(308, { range: 'bytes=0-3' });
      }
      const m = /bytes (\d+)-(\d+)\/(\d+)/.exec(headers['Content-Range'] || '');
      if (m && Number(m[2]) + 1 >= Number(m[3])) {
        return resp(200, {}, JSON.stringify({ id: 'yt-big' }));
      }
      return resp(308, { range: 'bytes=0-' + (m ? m[2] : '3') });
    },
  });

  const express = require('express');
  const app = express();
  app.use(express.urlencoded({ extended: true }));
  app.use(express.json());
  app.use((req, res, next) => { req.session = {}; next(); });
  app.use('/youtube', require(path.join(ROOT, 'src', 'routes', 'youtube')));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.on('listening', r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const post = async (urlPath, body) => {
    const res = await fetch(base + urlPath, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
      },
      body: new URLSearchParams(body || {}).toString(),
    });
    return { status: res.status, location: res.headers.get('location'),
      text: await res.text() };
  };
  try {
    // validate int64 account id (string path)
    let r = await post('/youtube/validate/' + (BIG + 4n).toString());
    check('route validate int64 account ok',
      decodeURIComponent(r.location || '').includes('terverifikasi'),
      r.location);
    // upload int64 video + account/template string ids
    r = await post('/youtube/upload/' + BIG.toString(), {
      account_id: (BIG + 4n).toString(),
      template_id: (BIG + 2n).toString(),
      title: 'Video Besar',
    });
    check('route upload int64 ids accepted', r.status === 200
      && JSON.parse(r.text).ok === true, r.status + ' ' + r.text);
    await new Promise((res) => setTimeout(res, 300));
    check('upload used template privacy private',
      fetchMeta && fetchMeta.status.privacyStatus === 'private',
      JSON.stringify(fetchMeta));
    // resume int64 upload id
    r = await post('/youtube/uploads/' + (BIG + 6n).toString() + '/resume');
    check('route resume int64 upload accepted', r.status === 200
      && JSON.parse(r.text).ok === true, r.status + ' ' + r.text);
    await new Promise((res) => setTimeout(res, 300));
    const resumed = db.prepare(
      'SELECT status FROM youtube_uploads WHERE id IS ?')
      .get(BIG + 6n);
    check('resumed int64 upload row done', resumed.status === 'done',
      resumed.status);
    // disconnect int64 via body string id
    r = await post('/youtube/disconnect', { id: (BIG + 4n).toString() });
    check('route disconnect int64 body id ok',
      decodeURIComponent(r.location || '').includes('berhasil diputuskan')
      && revoked.includes('refresh-big'), r.location);
    check('account row gone after disconnect',
      db.prepare('SELECT COUNT(*) AS c FROM youtube_accounts').get().c === 0);
  } finally {
    server.close();
    fs.rmSync(path.join(uploadDir, 'r20-big.mp4'), { force: true });
  }
}

// ---------- healthy ----------
async function scenarioHealthy() {
  const fakeDb = fakeSchedulerDb();
  fakeDb.exec("INSERT INTO streams VALUES (1,1,NULL,NULL,'idle','rtmp://x','k')");
  fakeDb.exec("INSERT INTO videos VALUES (1,'a.mp4','ready')");
  fakeDb.exec('INSERT INTO schedules(id,stream_id,status,paused,'
    + 'schedule_type,start_at,stop_at) VALUES '
    + "(1,1,'pending',0,'once','2026-12-20T12:00:00.000Z',"
    + "'2026-12-20T20:00:00.000Z')");
  const scheduler = require(path.join(ROOT, 'src', 'scheduler'));
  const sm = mockSm();
  const { logs } = captureLogs(() => scheduler.tick(fakeDb, sm, 'UTC', NOW));
  check('healthy ISO schedule starts, no error logs',
    sm.calls.started.join(',') === '1' && logs.length === 0,
    logs.join(' | '));
  fakeDb.close();

  const { createSessionStore } = require(path.join(ROOT, 'src', 'sessionStore'));
  class FakeStore {}
  const dir = path.join(TMP_DIR, 'healthy');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'sessions.db'), '');
  const store = createSessionStore({ Store: FakeStore }, { dir });
  await call((cb) => store.set('sid-1', { user: 'admin' }, cb));
  const got = await call((cb) => store.get('sid-1', cb));
  check('healthy session roundtrip', got.val && got.val.user === 'admin');
  store.close();
}

async function main() {
  const scenarios = {
    'schedule-times': scenarioScheduleTimes,
    'reconcile-times': scenarioReconcileTimes,
    'session-nocase': scenarioSessionNocase,
    duplicates: scenarioDuplicates,
    'generated-secret': scenarioGeneratedSecret,
    'generated-plain': scenarioGeneratedPlain,
    'routes-int64': scenarioRoutesInt64,
    healthy: scenarioHealthy,
  };
  if (SCENARIO === 'main') {
    for (const name of Object.keys(scenarios)) {
      const res = spawnSync(process.execPath, [__filename], {
        env: { ...process.env, R20_SCENARIO: name },
        encoding: 'utf8',
        timeout: 120000,
      });
      for (const line of (res.stdout || '').split('\n')) {
        if (line.trim()) console.log('  [' + name + '] ' + line);
      }
      if (res.stderr) {
        console.log('  [' + name + ' stderr] ' + res.stderr.slice(0, 800));
      }
      check('child scenario ' + name + ' passes', res.status === 0,
        'exit=' + res.status);
    }
  } else {
    await scenarios[SCENARIO]();
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch (_) {}
  process.exit(failed ? 1 : 0);
}
main().catch((err) => {
  console.error(err && err.stack || err);
  process.exit(1);
});
