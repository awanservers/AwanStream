// Round 26 regression tests (re-reviewer playlist/judul):
//   Mayor: endpoint equivalence was trim-trailing-slash only,
//     so RTMP://A.RTMP.YOUTUBE.COM:1935/live2, trailing-dot
//     host and rtmps :443 respellings of a marked/busy/
//     conflicting endpoint double-pushed one stream key past
//     scheduler start (mark + busy), schedule create, manual
//     start, edit-stream insert, duplicate/resume and
//     findScheduleConflict. One canonical helper
//     (src/rtmpUrl.js): scheme/host case, host trailing dot,
//     default port (1935/443), IPv6 spelling, trailing
//     slashes. Path case, percent-encoding,
//     query/fragment, non-default port and key case stay
//     exact — not proven same, still allowed. (Userinfo
//     was kept exact here; round 27 proved ffmpeg drops
//     it on the wire, so it is canonicalised away now —
//     see test-round27.)
//   Minor: a marked key that no longer decrypts (enc:v1: +
//     rotated secret) compared null !== candidate and let
//     the real key push again; unknown now gates on the same
//     canonical URL (both directions, also busy/conflict)
//     until proven stopped. An orphan mark (stream row gone)
//     gates keyed candidates while the manager still pushes
//     its id, and stops blocking once proven stopped (mark
//     clears); a garbage stream_id never blocks forever.
//
//   node scripts/test-round26-url-equivalence.js
// ISOLATION: better-sqlite3 redirected to a temp DB; scenarios
// run as child processes (db handle is a singleton).

const os = require('os');
const fs = require('fs');
const path = require('path');
const net = require('net');
const Module = require('module');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'awanstream-r26-'));
const TMP_DB = path.join(TMP_DIR, 'test.db');
const SCENARIO = process.env.R26_SCENARIO || 'main';
process.env.SESSION_SECRET = 'r25-test-secret';
process.env.NODE_ENV = 'test';
process.env.TZ = 'Asia/Jakarta';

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
const j = (v) => JSON.stringify(v, (k, x) =>
  (typeof x === 'bigint' ? String(x) : x));
function seedDb() {
  const Database = require('better-sqlite3');
  return new Database('ignored-redirected-to-temp');
}
const MARK = 'Stream gagal dihentikan saat jadwal di-pause; '
  + 'stream mungkin masih live, hentikan manual di Sesi Aktif.';

// ---------- unit: scheduler gate ----------

// ---------- unit: canonical + scheduler gates ----------
function scenarioUnit() {
  const { canonicalRtmpUrl: c, sameRtmpTarget } = require(
    path.join(ROOT, 'src', 'rtmpUrl'));
  const eq = [
    ['RTMP://A.RTMP.YOUTUBE.COM:1935/live2/', 'rtmp://a.rtmp.youtube.com./live2'],
    ['rtmps://HOST:443/Live', 'rtmps://host/Live'],
    ['rtmp://[0:0:0:0:0:0:0:1]:1935/live', 'rtmp://[::1]/live'],
    ['rtmp://host:01935/live', 'rtmp://host/live'],
    ['rtmp://host/live//', 'rtmp://host/live'],
    // Round 27 mayor: ffmpeg drops userinfo on the wire.
    ['rtmp://user:pass@host/live', 'rtmp://host/live'],
  ];
  for (const [a, b] of eq) {
    check('canonical same ' + a, c(a) === c(b), c(a) + ' vs ' + c(b));
  }
  const ne = [
    ['rtmp://host:443/live', 'rtmp://host/live'],       // non-default port
    ['rtmps://host:1935/live', 'rtmps://host/live'],    // non-default port
    ['rtmp://host/Live', 'rtmp://host/live'],           // path case
    ['rtmp://host/live%6C', 'rtmp://host/live%6c'],     // percent exact
    ['rtmp://host/live%6c', 'rtmp://host/livel'],       // percent vs raw
    ['rtmp://host/live?x=1', 'rtmp://host/live'],       // query kept
    ['rtmp://host/live#f', 'rtmp://host/live'],         // fragment kept
    ['rtmp://host//live', 'rtmp://host/live'],          // internal slash
    ['rtmp://host/live', 'rtmps://host/live'],          // scheme differs
    ['rtmp://other.example/live', 'rtmp://host/live'],
  ];
  for (const [a, b] of ne) {
    check('canonical different ' + a + ' <> ' + b, c(a) !== c(b),
      c(a) + ' vs ' + c(b));
  }
  check('sameTarget key case exact',
    !sameRtmpTarget({ url: 'rtmp://h/live', key: 'KeyA' },
      { url: 'RTMP://H:1935/live', key: 'keya' }));
  check('sameTarget unknown key gates same url',
    sameRtmpTarget({ url: 'rtmp://h/live', key: null, keyUnknown: true },
      { url: 'rtmp://H./live', key: 'real' }));
  check('sameTarget unknown key different url allowed',
    !sameRtmpTarget({ url: 'rtmp://h/live', key: null, keyUnknown: true },
      { url: 'rtmp://other/live', key: 'real' }));
  check('sameTarget unknown vs empty known different',
    !sameRtmpTarget({ url: 'rtmp://h/live', key: null, keyUnknown: true },
      { url: 'rtmp://h/live', key: '' }));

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
  fakeDb.exec("INSERT INTO videos VALUES (1,'a.mp4','ready')");
  const scheduler = require(path.join(ROOT, 'src', 'scheduler'));
  const row = (id) => fakeDb.prepare(
    'SELECT * FROM schedules WHERE id=?').get(id);
  const insStream = (id, status, url, key) => fakeDb.prepare(
    'INSERT INTO streams VALUES (?,1,NULL,NULL,?,?,?)')
    .run(id, status, url, key);
  const insSch = (id, streamId, over) => {
    const r = {
      status: 'pending', paused: 0, schedule_type: 'once',
      daily_time_start: null, daily_time_stop: null,
      mode_duration: 'fixed', duration_hours: null,
      repeat_days: null, date_range_start: null,
      date_range_end: null,
      start_at: '2026-12-20T12:00:00Z',
      stop_at: '2026-12-20T20:00:00Z', last_error: null,
      ...(over || {}),
    };
    fakeDb.prepare('INSERT INTO schedules(rowid,id,stream_id,status,'
      + 'paused,schedule_type,daily_time_start,daily_time_stop,'
      + 'mode_duration,duration_hours,repeat_days,date_range_start,'
      + 'date_range_end,start_at,stop_at,last_error) VALUES '
      + '(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(id, id, streamId, r.status, r.paused, r.schedule_type,
        r.daily_time_start, r.daily_time_stop, r.mode_duration,
        r.duration_hours, r.repeat_days, r.date_range_start,
        r.date_range_end, r.start_at, r.stop_at, r.last_error);
  };
  const logs = [];
  const tick = (runningIds) => {
    const started = [];
    const orig = console.error;
    console.error = (...a) => logs.push(a.join(' '));
    try {
      scheduler.tick(fakeDb, {
        isRunning: (id) => runningIds.includes(id),
        startStream: (s) => started.push(s.id),
        stopStream: () => {},
      }, 'UTC', new Date('2026-12-20T12:30:00Z'));
    } finally { console.error = orig; }
    return started;
  };
  const wipe = () => fakeDb.exec('DELETE FROM schedules; DELETE FROM streams');
  const ENC_BAD = 'enc:v1:AAAA:AAAA:AAAA';

  // Mayor: marked twin respelled (scheme/host case, default
  // port, trailing dot) defers; mark intact.
  insStream(1, 'running', 'rtmp://a.rtmp.youtube.com/live2', 'key-same');
  insStream(2, 'idle', 'RTMP://A.RTMP.YOUTUBE.COM:1935/live2/', 'key-same');
  insSch(1, 1, { status: 'cancelled', paused: 1, last_error: MARK });
  insSch(2, 2, {});
  let started = tick([1]);
  check('mayor scheduler variant twin deferred',
    started.length === 0 && row(2).status === 'pending'
    && row(1).last_error === MARK, started.join(',') + ' ' + j(row(2)));
  wipe();
  insStream(3, 'running', 'rtmps://secure.example/live', 'key-s');
  insStream(4, 'idle', 'RTMPS://SECURE.EXAMPLE.:443/live', 'key-s');
  insSch(3, 3, { status: 'cancelled', paused: 1, last_error: MARK });
  insSch(4, 4, {});
  started = tick([3]);
  check('mayor scheduler rtmps default-port/dot twin deferred',
    started.length === 0 && row(4).status === 'pending',
    started.join(',') + ' ' + j(row(4)));
  wipe();

  // Path case / key case are NOT proven same: candidate starts.
  insStream(5, 'running', 'rtmp://h.example/live', 'key-case');
  insStream(6, 'idle', 'rtmp://H.EXAMPLE/Live', 'key-case');
  insSch(5, 5, { status: 'cancelled', paused: 1, last_error: MARK });
  insSch(6, 6, {});
  started = tick([5]);
  check('path case different starts', started.includes(6)
    && row(6).status === 'started', started.join(','));
  wipe();
  insStream(7, 'running', 'rtmp://h.example/live', 'KeyCase');
  insStream(8, 'idle', 'RTMP://H.EXAMPLE:1935/live', 'keycase');
  insSch(7, 7, { status: 'cancelled', paused: 1, last_error: MARK });
  insSch(8, 8, {});
  started = tick([7]);
  check('key case different starts', started.includes(8), started.join(','));
  wipe();

  // Busy gate (no mark): live started owner respelled blocks;
  // path-case twin is a different target and starts.
  insStream(9, 'running', 'rtmp://busy.example/live', 'key-busy');
  insStream(10, 'idle', 'RTMP://BUSY.EXAMPLE.:1935/live', 'key-busy');
  insSch(9, 9, { status: 'started' });
  insSch(10, 10, {});
  started = tick([9]);
  check('mayor busy variant deferred', started.length === 0
    && row(10).status === 'pending', started.join(','));
  fakeDb.exec("UPDATE streams SET rtmp_url='rtmp://busy.example/Live' WHERE id=10");
  started = tick([9]);
  check('busy path-case different starts', started.includes(10),
    started.join(','));
  wipe();

  // Minor: marked key undecryptable + candidate real key same
  // canonical url defers (unknown != proven different), log says so.
  insStream(11, 'running', 'rtmp://broken.example/live', ENC_BAD);
  insStream(12, 'idle', 'RTMP://BROKEN.EXAMPLE:1935/live', 'key-real');
  insSch(11, 11, { status: 'cancelled', paused: 1, last_error: MARK });
  insSch(12, 12, {});
  started = tick([11]);
  check('minor decrypt-broken marked defers candidate',
    started.length === 0 && row(12).status === 'pending'
    && logs.some((l) => l.includes('Jadwal id=12 ditunda')
      && l.includes('tidak bisa didekripsi')),
    started.join(',') + ' ' + j(logs.slice(-3)));
  // Proven stopped: no longer blocks.
  fakeDb.exec("UPDATE streams SET status='idle' WHERE id=11");
  started = tick([]);
  check('decrypt-broken proven stopped allows start',
    started.includes(12) && row(11).last_error === null,
    started.join(','));
  wipe();
  // Symmetric: candidate key undecryptable, marked key real.
  insStream(13, 'running', 'rtmp://broken2.example/live', 'key-real2');
  insStream(14, 'idle', 'rtmp://broken2.example./live', ENC_BAD);
  insSch(13, 13, { status: 'cancelled', paused: 1, last_error: MARK });
  insSch(14, 14, {});
  started = tick([13]);
  check('minor decrypt-broken candidate defers',
    started.length === 0 && row(14).status === 'pending',
    started.join(','));
  wipe();
  // Unknown key on a DIFFERENT url does not block healthy.
  insStream(15, 'running', 'rtmp://broken3.example/live', ENC_BAD);
  insStream(16, 'idle', 'rtmp://healthy.example/live', 'key-h');
  insSch(15, 15, { status: 'cancelled', paused: 1, last_error: MARK });
  insSch(16, 16, {});
  started = tick([15]);
  check('decrypt-broken different url healthy starts',
    started.includes(16), started.join(','));
  wipe();

  // Minor orphan: marked stream row gone, manager still
  // pushing its id -> keyed candidate defers; proven stopped
  // (manager idle, no row) -> mark clears, candidate starts.
  insStream(17, 'idle', 'rtmp://orphan-cand.example/live', 'key-orphan');
  insSch(17, 999, { status: 'cancelled', paused: 1, last_error: MARK });
  insSch(18, 17, {});
  started = tick([999]);
  check('minor orphan manager-running defers candidate',
    started.length === 0 && row(18).status === 'pending'
    && row(17).last_error === MARK
    && logs.some((l) => l.includes('Jadwal id=18 ditunda')
      && l.includes('tidak diketahui')),
    started.join(',') + ' ' + j(logs.slice(-3)));
  started = tick([]);
  check('orphan proven stopped clears mark, candidate starts',
    started.includes(17) && row(17).last_error === null
    && row(18).status === 'started', started.join(','));
  wipe();
  // Orphan with garbage stream_id: cannot prove or stop it,
  // must not block unrelated candidates forever.
  insStream(19, 'idle', 'rtmp://free.example/live', 'key-free');
  insSch(19, 'abc', { status: 'cancelled', paused: 1, last_error: MARK });
  insSch(20, 19, {});
  started = tick([]);
  check('orphan garbage id does not block forever',
    started.includes(19) && row(20).status === 'started',
    started.join(','));
  wipe();

  // Healthy distinct pending starts, no mark invented.
  insStream(21, 'idle', 'rtmp://h2.example/live', 'key-healthy');
  insSch(21, 21, {});
  started = tick([]);
  check('healthy pending starts', started.includes(21)
    && row(21).last_error === null, started.join(','));
  fakeDb.close();
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port; srv.close(() => resolve(p));
    });
    srv.on('error', reject);
  });
}
async function scenarioHttp() {
  const port = await freePort();
  process.env.PORT = String(port);
  const base = 'http://127.0.0.1:' + port;
  require(path.join(ROOT, 'app.js'));
  const { db } = require(path.join(ROOT, 'src', 'db'));
  const bcrypt = require('bcryptjs');
  db.prepare('INSERT INTO users (username, password_hash) VALUES (?, ?)')
    .run('tester', bcrypt.hashSync('secret123', 4));
  const V = Number(db.prepare(
    "INSERT INTO videos (title, filename, status) VALUES ('Vid','v.mp4','ready')")
    .run().lastInsertRowid);
  let streamSeq = 0;
  const mkStream = (name, url, key, status) => {
    streamSeq++;
    return Number(db.prepare(
      'INSERT INTO streams (id, name, video_id, platform, rtmp_url, stream_key, status) '
      + "VALUES (?,?,?, 'custom',?,?,?)")
      .run(200000 + streamSeq * 10, name, V, url, key,
        status || 'idle').lastInsertRowid);
  };
  db.exec('DROP TABLE schedules');
  db.exec('CREATE TABLE schedules(id INTEGER, stream_id INTEGER, '
    + 'start_at TEXT, stop_at TEXT, status TEXT, schedule_type TEXT, '
    + 'daily_time_start TEXT, daily_time_stop TEXT, mode_duration TEXT, '
    + 'duration_hours REAL, repeat_days TEXT, date_range_start TEXT, '
    + 'date_range_end TEXT, playlist_pattern TEXT, paused INTEGER, '
    + 'last_error TEXT, created_at TEXT)');
  const SCH_COLS = ['id', 'stream_id', 'start_at', 'stop_at', 'status',
    'schedule_type', 'daily_time_start', 'daily_time_stop',
    'mode_duration', 'duration_hours', 'repeat_days',
    'date_range_start', 'date_range_end', 'playlist_pattern',
    'paused', 'last_error', 'created_at'];
  let schSeq = 2000;
  const insSch = (streamId, over) => {
    const row = {
      id: ++schSeq, stream_id: streamId,
      start_at: '2099-01-02T12:00:00Z', stop_at: '2099-01-02T14:00:00Z',
      status: 'pending', schedule_type: 'once',
      daily_time_start: null, daily_time_stop: null,
      mode_duration: 'fixed', duration_hours: null, repeat_days: null,
      date_range_start: null, date_range_end: null,
      playlist_pattern: 'all', paused: 0, last_error: null,
      created_at: '2026-01-01 00:00:00', ...(over || {}),
    };
    return Number(db.prepare('INSERT INTO schedules ('
      + SCH_COLS.join(',') + ') VALUES ('
      + SCH_COLS.map(() => '?').join(',') + ')')
      .run(...SCH_COLS.map((c) => row[c])).lastInsertRowid);
  };
  const { normalizeRow } = require(path.join(ROOT, 'src', 'exactId'));
  const rowByRid = (rid) => {
    const row = db.prepare(
      'SELECT rowid AS _rid, * FROM schedules WHERE rowid=?')
      .safeIntegers(true).get(rid);
    return row ? normalizeRow(row) : row;
  };
  const { resolveRowIdentity, encodeRowToken } = require(
    path.join(ROOT, 'src', 'rowIdentity'));
  const identity = resolveRowIdentity(db, 'schedules');
  const tokenOf = (rid) => {
    const row = db.prepare('SELECT ' + identity.selectSql()
      + ', * FROM schedules WHERE rowid=?')
      .safeIntegers(true).get(rid);
    return encodeRowToken(identity, row, { tz: 'Asia/Jakarta' });
  };
  const countStreams = () => db.prepare(
    'SELECT COUNT(*) AS c FROM streams').get().c;
  const countSchedules = () => db.prepare(
    'SELECT COUNT(*) AS c FROM schedules').get().c;
  const streamRow = (id) => db.prepare(
    'SELECT * FROM streams WHERE id=?').get(id);

  const form = (pairs) => new URLSearchParams(pairs).toString();
  let csrfToken = '';
  const cookiesOf = (r) => r.headers.getSetCookie()
    .map((c) => c.split(';')[0]).join('; ');
  const loginPage = await fetch(base + '/login', { redirect: 'manual' });
  const loginHtml = await loginPage.text();
  csrfToken = (/name="_csrf" value="([^"]+)"/.exec(loginHtml) || [])[1] || '';
  const anon = cookiesOf(loginPage);
  const loginRes = await fetch(base + '/login', {
    method: 'POST', redirect: 'manual',
    headers: { cookie: anon, 'content-type': 'application/x-www-form-urlencoded' },
    body: form([['username', 'tester'], ['password', 'secret123'],
      ['_csrf', csrfToken]]),
  });
  await loginRes.text();
  const cookie = cookiesOf(loginRes) || anon;
  const home = await fetch(base + '/', { headers: { cookie }, redirect: 'manual' });
  const homeHtml = await home.text();
  csrfToken = (/name="csrf-token" content="([^"]+)"/.exec(homeHtml) || [])[1]
    || csrfToken;
  const post = async (p, pairs) => {
    const r = await fetch(base + p, {
      method: 'POST', redirect: 'manual',
      headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: form([...pairs, ['_csrf', csrfToken]]),
    });
    await r.text();
    const location = r.headers.get('location') || '';
    return {
      status: r.status, location,
      decoded: decodeURIComponent(location.replace(/\+/g, ' ')),
    };
  };
  const daily = [
    ['schedule_type', 'daily'], ['mode_duration', 'fixed'],
    ['daily_time_start', '19:00'], ['daily_time_stop', '21:00'],
    ['schedule_tz', 'Asia/Jakarta'],
  ];
  const markedMsg = (r) => /error=/.test(r.location)
    && r.decoded.includes('gagal dihentikan')
    && r.decoded.includes('Coba Hentikan Lagi');
  let r;

  const ENC_BAD = 'enc:v1:AAAA:AAAA:AAAA';
  // ===== Mayor: marked A, respelled twins everywhere =====
  const URL1 = 'rtmp://a.rtmp.youtube.com/live2';
  const KEY1 = 'key-twin-1111';
  const A = mkStream('Marked A', URL1, KEY1, 'running');
  const ridA = insSch(A, {
    status: 'cancelled', paused: 1, last_error: MARK,
  });
  const B = mkStream('Twin B', 'RTMP://A.RTMP.YOUTUBE.COM:1935/live2/',
    KEY1, 'idle');
  // create schedule existing variant twin
  {
    const beforeS = countSchedules();
    r = await post('/schedules', [['stream_id', String(B)], ...daily]);
    check('mayor create schedule variant twin rejected, no insert',
      markedMsg(r) && countSchedules() === beforeS
      && rowByRid(ridA).last_error === MARK, r.decoded);
  }
  // create schedule new stream, trailing-dot spelling
  {
    const beforeSt = countStreams(); const beforeS = countSchedules();
    r = await post('/schedules', [
      ['name', 'New dot twin'], ['video_id', String(V)],
      ['platform', 'custom'],
      ['rtmp_url', 'rtmp://a.rtmp.youtube.com./live2'],
      ['stream_key', KEY1], ...daily]);
    check('mayor create schedule trailing-dot twin rejected',
      markedMsg(r) && countStreams() === beforeSt
      && countSchedules() === beforeS, r.decoded);
  }
  // rtmps default port: marked secure + respelled new stream
  const A2 = mkStream('Marked secure', 'rtmps://secure.example/live',
    'key-secure-1111', 'running');
  insSch(A2, { status: 'cancelled', paused: 1, last_error: MARK });
  {
    const beforeSt = countStreams(); const beforeS = countSchedules();
    r = await post('/streams', [
      ['name', 'Secure twin'], ['video_id', String(V)],
      ['platform', 'custom'],
      ['rtmp_url', 'RTMPS://SECURE.EXAMPLE.:443/live'],
      ['stream_key', 'key-secure-1111'], ['start_now', '1']]);
    check('mayor create stream rtmps variant rejected, no insert',
      markedMsg(r) && countStreams() === beforeSt
      && countSchedules() === beforeS, r.decoded);
  }
  // manual start variant twin
  r = await post('/streams/' + B + '/start', []);
  check('mayor manual start variant twin rejected, not started',
    markedMsg(r) && r.decoded.includes('tidak dimulai')
    && streamRow(B).status === 'idle', r.decoded);
  // edit-stream insert variant twin (empty token), exact no-change
  {
    const beforeS = countSchedules();
    r = await post('/streams/' + B + '/edit', [
      ['name', 'Twin B renamed'], ['video_id', String(V)],
      ['platform', 'custom'],
      ['rtmp_url', 'rtmp://A.RTMP.YOUTUBE.COM./live2'],
      ['schedule_enabled', '1'],
      ['start_at', '2099-01-02T19:00'], ['stop_at', '2099-01-02T21:00'],
      ['schedule_token', ''], ['schedule_tz', 'Asia/Jakarta']]);
    check('mayor edit-stream variant insert rejected exact',
      markedMsg(r) && countSchedules() === beforeS
      && streamRow(B).name === 'Twin B', r.decoded);
  }
  // resume/edit/duplicate variant twin schedule
  const ridDup = insSch(B, {
    status: 'cancelled', paused: 1, schedule_type: 'daily',
    daily_time_start: '19:00', daily_time_stop: '21:00',
  });
  {
    const beforeS = countSchedules();
    r = await post('/schedules/by-token/duplicate',
      [['schedule_token', tokenOf(ridDup)]]);
    check('mayor duplicate variant twin rejected',
      markedMsg(r) && countSchedules() === beforeS, r.decoded);
    r = await post('/schedules/by-token/toggle',
      [['schedule_token', tokenOf(ridDup)]]);
    check('mayor resume variant twin rejected, stays paused',
      markedMsg(r) && rowByRid(ridDup).paused === 1, r.decoded);
  }
  // Path case / key case different: allowed (not proven same)
  for (const [label, url, key] of [
    ['path-case', 'rtmp://a.rtmp.youtube.com/Live2', KEY1],
    ['key-case', 'RTMP://A.RTMP.YOUTUBE.COM:1935/live2',
      KEY1.toUpperCase()],
  ]) {
    const beforeS = countSchedules();
    r = await post('/schedules', [
      ['name', 'Allowed ' + label], ['video_id', String(V)],
      ['platform', 'custom'], ['rtmp_url', url],
      ['stream_key', key],
      ['schedule_type', 'daily'], ['mode_duration', 'fixed'],
      ['daily_time_start', '22:00'], ['daily_time_stop', '23:00'],
      ['schedule_tz', 'Asia/Jakarta']]);
    check(label + ' different create schedule allowed',
      /notice=/.test(r.location) && countSchedules() === beforeS + 1,
      r.decoded);
  }
  // findScheduleConflict: active pending owner, respelled
  // overlapping create conflicts even without any mark.
  const E = mkStream('Conflict owner', 'rtmp://conflict.example/live',
    'key-conflict-1111', 'idle');
  insSch(E, {
    schedule_type: 'daily', daily_time_start: '19:00',
    daily_time_stop: '21:00',
  });
  {
    const beforeSt = countStreams(); const beforeS = countSchedules();
    r = await post('/schedules', [
      ['name', 'Conflict twin'], ['video_id', String(V)],
      ['platform', 'custom'],
      ['rtmp_url', 'RTMP://CONFLICT.EXAMPLE.:1935/live'],
      ['stream_key', 'key-conflict-1111'], ...daily]);
    check('mayor schedule conflict variant rejected, no insert',
      /error=/.test(r.location) && r.decoded.includes('bentrok')
      && countStreams() === beforeSt && countSchedules() === beforeS,
      r.decoded);
  }
  // ===== Minor: marked key undecryptable =====
  const D = mkStream('Marked broken key', 'rtmp://broken.example/live',
    ENC_BAD, 'running');
  insSch(D, { status: 'cancelled', paused: 1, last_error: MARK });
  {
    const beforeSt = countStreams(); const beforeS = countSchedules();
    r = await post('/schedules', [
      ['name', 'Broken twin'], ['video_id', String(V)],
      ['platform', 'custom'],
      ['rtmp_url', 'RTMP://BROKEN.EXAMPLE:1935/live'],
      ['stream_key', 'key-whatever-1111'], ...daily]);
    check('minor decrypt-broken marked create rejected, no insert',
      markedMsg(r) && countStreams() === beforeSt
      && countSchedules() === beforeS, r.decoded);
    r = await post('/streams', [
      ['name', 'Broken manual'], ['video_id', String(V)],
      ['platform', 'custom'], ['rtmp_url', 'rtmp://broken.example./live'],
      ['stream_key', 'key-whatever-2222'], ['start_now', '1']]);
    check('minor decrypt-broken marked start_now rejected',
      markedMsg(r) && countStreams() === beforeSt, r.decoded);
  }
  // conflict check unknown key: active owner key broken
  const F = mkStream('Conflict broken', 'rtmp://confbroken.example/live',
    ENC_BAD, 'idle');
  insSch(F, {
    schedule_type: 'daily', daily_time_start: '19:00',
    daily_time_stop: '21:00',
  });
  {
    const beforeS = countSchedules();
    r = await post('/schedules', [
      ['name', 'Conf broken twin'], ['video_id', String(V)],
      ['platform', 'custom'],
      ['rtmp_url', 'rtmp://CONFBROKEN.EXAMPLE/live'],
      ['stream_key', 'key-whatever-3333'], ...daily]);
    check('minor conflict unknown-key variant rejected',
      /error=/.test(r.location) && r.decoded.includes('bentrok')
      && countSchedules() === beforeS, r.decoded);
  }
  // ===== Minor orphan proven stopped (no stream row, manager
  // idle): healthy candidate is not blocked forever =====
  insSch(987654, { status: 'cancelled', paused: 1, last_error: MARK });
  {
    const beforeS = countSchedules();
    r = await post('/streams', [
      ['name', 'Healthy armed'], ['video_id', String(V)],
      ['platform', 'custom'], ['rtmp_url', 'rtmp://host.example/ok'],
      ['stream_key', 'key-healthy-1111'],
      ['schedule_enabled', '1'],
      ['start_at', '2099-01-02T19:00'], ['stop_at', '2099-01-02T21:00'],
      ['schedule_tz', 'Asia/Jakarta']]);
    check('orphan proven + healthy armed created',
      /notice=/.test(r.location) && countSchedules() === beforeS + 1,
      r.decoded);
  }
  // Proven stopped marked A: variant twin allowed again.
  db.prepare("UPDATE streams SET status='idle' WHERE id IN (?,?,?)")
    .run(A, A2, D);
  {
    const beforeS = countSchedules();
    r = await post('/schedules', [['stream_id', String(B)],
      ['schedule_type', 'daily'], ['mode_duration', 'fixed'],
      ['daily_time_start', '22:00'], ['daily_time_stop', '23:00'],
      ['schedule_tz', 'Asia/Jakarta']]);
    check('proven stopped variant twin create allowed',
      /notice=/.test(r.location) && countSchedules() === beforeS + 1,
      r.decoded);
    r = await post('/streams/' + B + '/start', []);
    check('proven stopped manual start passes mark gate',
      !r.decoded.includes('gagal dihentikan'), r.decoded);
  }
}

async function main() {
  if (SCENARIO === 'unit') scenarioUnit();
  else if (SCENARIO === 'http') await scenarioHttp();
  else {
    for (const sc of ['unit', 'http']) {
      console.log('== scenario ' + sc + ' ==');
      const res = spawnSync(process.execPath, [__filename], {
        env: { ...process.env, R26_SCENARIO: sc },
        stdio: 'inherit',
      });
      if (res.status !== 0) process.exit(res.status || 1);
    }
    return;
  }
  console.log('round26 ' + SCENARIO + ': ' + passed + ' passed, '
    + failed + ' failed');
  try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch (_) {}
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
