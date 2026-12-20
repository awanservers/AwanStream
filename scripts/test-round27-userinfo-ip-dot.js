// Round 27 regression tests (re-reviewer playlist/judul):
//   Mayor 1: a legacy marked URL with userinfo
//     (rtmp://user:pass@h/live2) let a clean twin with the
//     same key double-push — ffmpeg drops userinfo on the
//     wire (app/tcUrl/publish identical), so canonical now
//     drops it in every gate and never leaks it.
//   Mayor 2: numeric IPv4 spellings (127.1, 0x7f000001,
//     2130706433, 0177.0.0.1) and IPv4-mapped IPv6
//     ([::ffff:127.0.0.1]) slipped past a 127.0.0.1 mark.
//     Canonical parses inet_aton forms deterministically,
//     no DNS guessing: invalid forms (08.0.0.1, 256.0.0.1,
//     127.0.0.1. root dot), zone ids and ::1 stay distinct.
//   Minor: dot segments (./live2, live/../live2) were
//     WHATWG-resolved to /live2 and blocked a healthy
//     different app; raw path is kept exact now. A tab in
//     the host was silently stripped by WHATWG while
//     ffmpeg fails to resolve it; whitespace/control URLs
//     are exact-only now.
//   Minor: an orphan stop-failed mark (stream row gone)
//     never showed in the schedule list (JOIN), so its
//     retry-stop button was unreachable; marked orphans
//     now list with an orphan warning + by-token button,
//     normal/duplicate rows unchanged.
//   Minor: a marked URL that was empty gated everything
//     while whitespace-only let everything through; both
//     are unknown-target now (gate unless proven different
//     by key, honest log reason, proven-stopped clears).
//
//   node scripts/test-round27-userinfo-ip-dot.js
// ISOLATION: better-sqlite3 redirected to a temp DB;
// scenarios run as child processes (db handle singleton).
// Wire scenario needs ffmpeg (CI installs it); it proves
// userinfo/dot-segment/IP-form behaviour against a local
// RTMP handshake listener. IPv4-mapped wire is not
// asserted (dual-stack listener behaviour varies by
// sandbox); its canonical equivalence is unit-tested.

const os = require('os');
const fs = require('fs');
const path = require('path');
const net = require('net');
const Module = require('module');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'awanstream-r27-'));
const TMP_DB = path.join(TMP_DIR, 'test.db');
const SCENARIO = process.env.R27_SCENARIO || 'main';
process.env.SESSION_SECRET = 'r27-test-secret';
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

// ---------- unit: canonical + scheduler gates ----------
function scenarioUnit() {
  const { canonicalRtmpUrl: c, sameRtmpTarget } = require(
    path.join(ROOT, 'src', 'rtmpUrl'));
  const eq = [
    // Mayor 1: userinfo dropped, every spelling.
    ['rtmp://user:pass@host/live2', 'rtmp://host/live2'],
    ['rtmp://user@host/live2', 'rtmp://host/live2'],
    ['rtmp://:pass@host/live2', 'rtmp://host/live2'],
    ['rtmp://@host/live2', 'rtmp://host/live2'],
    ['rtmp://user%40x:p%40ss@host/live2', 'rtmp://host/live2'],
    ['rtmp://user@@host/live2', 'rtmp://host/live2'],
    ['rtmp://a:b@host/live2', 'rtmp://c:d@host/live2'],
    ['RTMP://user:pass@HOST.:1935/live2/', 'rtmp://host/live2'],
    ['rtmp://user:pass@host/live2?x=1', 'rtmp://host/live2?x=1'],
    // Mayor 2: numeric IPv4 forms + mapped IPv6.
    ['rtmp://127.1/live2', 'rtmp://127.0.0.1/live2'],
    ['rtmp://127.0.1/live2', 'rtmp://127.0.0.1/live2'],
    ['rtmp://0x7f000001/live2', 'rtmp://127.0.0.1/live2'],
    ['rtmp://0X7F000001/live2', 'rtmp://127.0.0.1/live2'],
    ['rtmp://2130706433/live2', 'rtmp://127.0.0.1/live2'],
    ['rtmp://017700000001/live2', 'rtmp://127.0.0.1/live2'],
    ['rtmp://0177.0.0.1/live2', 'rtmp://127.0.0.1/live2'],
    ['rtmp://127.000.0.1/live2', 'rtmp://127.0.0.1/live2'],
    ['rtmp://0x7f.1/live2', 'rtmp://127.0.0.1/live2'],
    ['rtmp://0177.1/live2', 'rtmp://127.0.0.1/live2'],
    ['rtmp://[::ffff:127.0.0.1]/live2', 'rtmp://127.0.0.1/live2'],
    ['rtmp://[::ffff:7f00:1]/live2', 'rtmp://127.0.0.1/live2'],
    ['rtmp://[0:0:0:0:0:ffff:127.0.0.1]:1935/live2',
      'rtmp://127.0.0.1/live2'],
    ['rtmp://[::ffff:192.168.0.1]/live', 'rtmp://192.168.1/live'],
    ['rtmp://10.1/live', 'rtmp://10.0.0.1/live'],
    ['rtmp://0/live', 'rtmp://0.0.0.0/live'],
    ['rtmp://4294967295/live', 'rtmp://255.255.255.255/live'],
    ['rtmp://1.2.65535/live', 'rtmp://1.2.255.255/live'],
    ['rtmp://user:pass@127.1/live2', 'rtmp://127.0.0.1/live2'],
    // Round 26 behaviour kept.
    ['RTMP://A.RTMP.YOUTUBE.COM:1935/live2/',
      'rtmp://a.rtmp.youtube.com./live2'],
    ['rtmp://[0:0:0:0:0:0:0:1]/live', 'rtmp://[::1]/live'],
  ];
  for (const [a, b] of eq) {
    check('canonical same ' + a, c(a) === c(b), c(a) + ' vs ' + c(b));
  }
  const ne = [
    // Minor: dot segments are a different ffmpeg app.
    ['rtmp://host/./live2', 'rtmp://host/live2'],
    ['rtmp://host/live/../live2', 'rtmp://host/live2'],
    ['rtmp://host/%2e/live2', 'rtmp://host/live2'],
    ['rtmp://host/%2e%2e/live2', 'rtmp://host/live2'],
    ['rtmp://host/a/./b', 'rtmp://host/a/b'],
    ['rtmp://host/../live2', 'rtmp://host/live2'],
    // Minor: tab/whitespace/control never canonicalised.
    ['rtmp://ho\tst/live2', 'rtmp://host/live2'],
    ['rtmp://host/li\tve2', 'rtmp://host/live2'],
    ['rtmp://host/li\nve2', 'rtmp://host/live2'],
    ['rtmp://host/live 2', 'rtmp://host/live%202'],
    // Mayor 2 audit: invalid/non-deterministic numeric.
    ['rtmp://08.0.0.1/live', 'rtmp://8.0.0.1/live'],
    ['rtmp://09/live', 'rtmp://9.0.0.9/live'],
    ['rtmp://256.0.0.1/live', 'rtmp://0.0.0.1/live'],
    ['rtmp://127.0.0.1./live', 'rtmp://127.0.0.1/live'],
    ['rtmp://127.1./live', 'rtmp://127.0.0.1/live'],
    ['rtmp://2130706433./live', 'rtmp://127.0.0.1/live'],
    ['rtmp://1.2.3.4.5/live', 'rtmp://1.2.3.4/live'],
    ['rtmp://4294967296/live', 'rtmp://0.0.0.0/live'],
    ['rtmp://127.16777216/live', 'rtmp://127.0.0.0/live'],
    ['rtmp://1..2/live', 'rtmp://1.0.0.2/live'],
    // IPv6: loopback family + zone + translated stay apart.
    ['rtmp://[::1]/live', 'rtmp://127.0.0.1/live'],
    ['rtmp://[::ffff:0:127.0.0.1]/live', 'rtmp://127.0.0.1/live'],
    ['rtmp://[fe80::1%25eth0]/live', 'rtmp://[fe80::1%25eth1]/live'],
    ['rtmp://[fe80::1%25eth0]/live', 'rtmp://[fe80::1]/live'],
    // Kept exact from round 26.
    ['rtmp://host../live', 'rtmp://host/live'],
    ['rtmp://host/Live', 'rtmp://host/live'],
    ['rtmp://host/live?x=1', 'rtmp://host/live'],
    ['rtmp://user:pass@host/live?x=1', 'rtmp://host/live'],
    ['rtmp://127.0.0.2/live', 'rtmp://127.0.0.1/live'],
  ];
  for (const [a, b] of ne) {
    check('canonical different ' + a + ' <> ' + b, c(a) !== c(b),
      c(a) + ' vs ' + c(b));
  }
  check('canonical drops credential value',
    !c('rtmp://user:s3cret@host/live').includes('s3cret')
    && !c('rtmp://user:s3cret@host/live').includes('@'));
  check('canonical idempotent',
    [...eq.flat(), ...ne.flat()].every((u) => c(c(u)) === c(u)));
  check('canonical empty/whitespace',
    c('') === '' && c('   ') === '' && c(null) === '');
  check('sameTarget userinfo+IP same key',
    sameRtmpTarget({ url: 'rtmp://u:p@127.1/live2', key: 'K' },
      { url: 'rtmp://[::ffff:127.0.0.1]/live2', key: 'K' }));
  check('sameTarget dot-segment different app',
    !sameRtmpTarget({ url: 'rtmp://h/./live2', key: 'K' },
      { url: 'rtmp://h/live2', key: 'K' }));
  check('sameTarget tab host different',
    !sameRtmpTarget({ url: 'rtmp://h\tost/live2', key: 'K' },
      { url: 'rtmp://host/live2', key: 'K' }));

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

  // Mayor 1 scheduler: marked userinfo, clean twin defers;
  // dot-segment twin is a different app and starts.
  insStream(1, 'running', 'rtmp://user:pass@h.example/live2', 'key-u');
  insStream(2, 'idle', 'rtmp://h.example/live2', 'key-u');
  insSch(1, 1, { status: 'cancelled', paused: 1, last_error: MARK });
  insSch(2, 2, {});
  let started = tick([1]);
  check('mayor1 scheduler clean twin of userinfo mark deferred',
    started.length === 0 && row(2).status === 'pending'
    && row(1).last_error === MARK
    && !logs.join(' ').includes('pass'),
    started.join(',') + ' ' + j(logs.slice(-2)));
  fakeDb.exec("UPDATE streams SET rtmp_url='rtmp://h.example/./live2' "
    + 'WHERE id=2');
  started = tick([1]);
  check('minor dot-segment healthy starts over userinfo mark',
    started.includes(2) && row(2).status === 'started',
    started.join(','));
  wipe();

  // Mayor 2 scheduler: marked dotted quad, hex twin defers;
  // ::1 same key is a different family and starts.
  insStream(3, 'running', 'rtmp://127.0.0.1/live2', 'key-ip');
  insStream(4, 'idle', 'rtmp://0x7f000001/live2', 'key-ip');
  insSch(3, 3, { status: 'cancelled', paused: 1, last_error: MARK });
  insSch(4, 4, {});
  started = tick([3]);
  check('mayor2 scheduler hex-IP twin deferred',
    started.length === 0 && row(4).status === 'pending',
    started.join(','));
  fakeDb.exec("UPDATE streams SET rtmp_url='rtmp://[::1]/live2' "
    + 'WHERE id=4');
  started = tick([3]);
  check('ipv6 loopback different family starts',
    started.includes(4), started.join(','));
  wipe();

  // Busy gate (no mark): started owner 127.1 blocks the
  // single-number spelling with the same key.
  insStream(5, 'running', 'rtmp://127.1/live2', 'key-busy');
  insStream(6, 'idle', 'rtmp://2130706433/live2', 'key-busy');
  insSch(5, 5, { status: 'started' });
  insSch(6, 6, {});
  started = tick([5]);
  check('mayor2 busy numeric-IP twin deferred',
    started.length === 0 && row(6).status === 'pending',
    started.join(','));
  wipe();

  // Minor empty/whitespace marked URL: both unknown-target.
  for (const [label, url] of [['whitespace', '   '], ['empty', '']]) {
    insStream(7, 'running', url, 'key-unknown-url');
    insStream(8, 'idle', 'rtmp://cand.example/live', 'key-unknown-url');
    insSch(7, 7, { status: 'cancelled', paused: 1, last_error: MARK });
    insSch(8, 8, {});
    started = tick([7]);
    check('minor ' + label + ' marked URL gates same key, log honest',
      started.length === 0 && row(8).status === 'pending'
      && logs.some((l) => l.includes('Jadwal id=8 ditunda')
        && l.includes('URL target jadwal bertanda kosong')),
      started.join(',') + ' ' + j(logs.slice(-2)));
    // Proven different by key: healthy candidate starts.
    fakeDb.exec("UPDATE streams SET stream_key='key-other' WHERE id=8");
    started = tick([7]);
    check(label + ' marked URL different key starts',
      started.includes(8), started.join(','));
    wipe();
    // Proven stopped: mark clears, same-key candidate starts.
    insStream(7, 'idle', url, 'key-unknown-url');
    insStream(8, 'idle', 'rtmp://cand.example/live', 'key-unknown-url');
    insSch(7, 7, { status: 'cancelled', paused: 1, last_error: MARK });
    insSch(8, 8, {});
    started = tick([]);
    check(label + ' marked URL proven stopped clears + starts',
      started.includes(8) && row(7).last_error === null,
      started.join(','));
    wipe();
  }

  // Tab-host marked URL does not block the clean spelling.
  insStream(9, 'running', 'rtmp://ho\tst.example/live2', 'key-tab');
  insStream(10, 'idle', 'rtmp://host.example/live2', 'key-tab');
  insSch(9, 9, { status: 'cancelled', paused: 1, last_error: MARK });
  insSch(10, 10, {});
  started = tick([9]);
  check('minor tab-host mark does not block clean healthy',
    started.includes(10), started.join(','));
  wipe();
  fakeDb.close();
}

// ---------- wire: real ffmpeg vs local RTMP listener ----------
function captureConnect(url) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    const srv = net.createServer((sock) => {
      let buf = Buffer.alloc(0);
      let sent = false;
      sock.on('data', (d) => {
        buf = Buffer.concat([buf, d]);
        if (!sent && buf.length >= 1537) {
          sent = true;
          const c1 = buf.subarray(1, 1537);
          sock.write(Buffer.concat(
            [Buffer.from([3]), Buffer.alloc(1536), c1]));
          buf = buf.subarray(1537);
        } else if (sent && buf.length > 1600) {
          const txt = buf.toString('latin1');
          sock.destroy(); srv.close(); finish({ txt });
        }
      });
      sock.on('error', () => {});
    });
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      const p = spawn('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i',
        'testsrc2=duration=1:size=64x64:rate=5', '-c:v', 'libx264',
        '-f', 'flv', url.replace('PORT', String(port))],
      { stdio: ['ignore', 'pipe', 'pipe'] });
      let err = '';
      p.stderr.on('data', (d) => { err += d; });
      const to = setTimeout(() => p.kill('SIGKILL'), 8000);
      p.on('close', (code) => {
        clearTimeout(to); srv.close();
        finish({ txt: '', code, err });
      });
    });
  });
}
const wireStrings = (txt) => (txt.match(/[\x20-\x7e]{3,}/g) || [])
  .join('|');
async function scenarioWire() {
  const clean = await captureConnect(
    'rtmp://127.0.0.1:PORT/live2/KEYWIRE');
  const userinfo = await captureConnect(
    'rtmp://user:passwire@127.0.0.1:PORT/live2/KEYWIRE');
  // The RTMP chunk header (0xc3) lands inside the tcUrl
  // string and splits the printable runs; where exactly
  // depends on the ffmpeg build (flashVer length), e.g.
  // '127.0.0.1:|42419/' locally vs '127.0.0.1:3|9943/'
  // in CI. Rejoin the runs before normalising the
  // ephemeral listener port, so the comparison is about
  // the AMF content, not the chunk boundary.
  const norm = (s) => wireStrings(s)
    .replace(/\|/g, '')
    .replace(/127\.0\.0\.1:\d+\//g, '127.0.0.1:PORT/')
    .replace(/Lavf[\d.]+/g, 'Lavf');
  check('wire userinfo app/tcUrl identical to clean, no credential',
    clean.txt.includes('live2') && userinfo.txt.includes('live2')
    && norm(clean.txt).includes('tcUrlrtmp://127.0.0.1:PORT/live2')
    && norm(userinfo.txt).includes('tcUrlrtmp://127.0.0.1:PORT/live2')
    && norm(clean.txt) === norm(userinfo.txt)
    && !userinfo.txt.includes('passwire')
    && !userinfo.txt.includes('user'),
    norm(clean.txt).slice(0, 200) + ' VS '
    + norm(userinfo.txt).slice(0, 200));
  const dot = await captureConnect(
    'rtmp://127.0.0.1:PORT/./live2/KEYWIRE');
  check('wire dot-segment app differs from /live2',
    wireStrings(dot.txt).includes('app|./live2'),
    wireStrings(dot.txt).slice(0, 200));
  for (const host of ['127.1', '0x7f000001', '2130706433',
    '0177.0.0.1']) {
    const r = await captureConnect(
      'rtmp://' + host + ':PORT/live2/KEYWIRE');
    check('wire numeric IP ' + host + ' reaches 127.0.0.1 listener',
      r.txt.includes('live2'), (r.err || '').slice(0, 160));
  }
  const tab = await captureConnect(
    'rtmp://127.0.0.\t1:PORT/live2/KEYWIRE');
  check('wire tab host fails, never connects',
    !tab.txt && tab.code !== 0 && tab.code !== null,
    'code=' + tab.code + ' ' + (tab.err || '').slice(0, 160));
}

// ---------- http: gates + orphan UI ----------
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
      .run(300000 + streamSeq * 10, name, V, url, key,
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
  let schSeq = 3000;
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
  const getSchedules = async () => {
    const r = await fetch(base + '/schedules',
      { headers: { cookie }, redirect: 'manual' });
    return { status: r.status, html: await r.text() };
  };
  const dailyAt = (h) => [
    ['schedule_type', 'daily'], ['mode_duration', 'fixed'],
    ['daily_time_start', h + ':00'],
    ['daily_time_stop',
      String(Number(h) + 1).padStart(2, '0') + ':00'],
    ['schedule_tz', 'Asia/Jakarta'],
  ];
  const markedMsg = (r) => /error=/.test(r.location)
    && r.decoded.includes('gagal dihentikan')
    && r.decoded.includes('Coba Hentikan Lagi');
  let r;

  // ===== Mayor 1: marked userinfo, clean twins rejected =====
  const KEY1 = 'key-userinfo-1111';
  const A = mkStream('Marked userinfo',
    'rtmp://user:pass-secret@h.example/live2', KEY1, 'running');
  const ridA = insSch(A, {
    status: 'cancelled', paused: 1, last_error: MARK,
  });
  const B = mkStream('Clean twin', 'rtmp://h.example/live2', KEY1, 'idle');
  {
    const beforeS = countSchedules();
    r = await post('/schedules', [['stream_id', String(B)], ...dailyAt('19')]);
    check('mayor1 create schedule clean twin rejected, no leak',
      markedMsg(r) && countSchedules() === beforeS
      && rowByRid(ridA).last_error === MARK
      && !r.decoded.includes('pass-secret'), r.decoded);
  }
  r = await post('/streams/' + B + '/start', []);
  check('mayor1 manual start clean twin rejected',
    markedMsg(r) && streamRow(B).status === 'idle', r.decoded);
  {
    const beforeSt = countStreams();
    r = await post('/streams', [
      ['name', 'Clean new'], ['video_id', String(V)],
      ['platform', 'custom'], ['rtmp_url', 'rtmp://H.EXAMPLE.:1935/live2'],
      ['stream_key', KEY1], ['start_now', '1']]);
    check('mayor1 create+start clean twin rejected, no insert',
      markedMsg(r) && countStreams() === beforeSt, r.decoded);
  }
  // Dot-segment candidate is a different app: allowed.
  {
    const beforeS = countSchedules();
    r = await post('/schedules', [
      ['name', 'Dot healthy'], ['video_id', String(V)],
      ['platform', 'custom'], ['rtmp_url', 'rtmp://h.example/./live2'],
      ['stream_key', KEY1], ...dailyAt('20')]);
    check('minor dot-segment create allowed over userinfo mark',
      /notice=/.test(r.location) && countSchedules() === beforeS + 1,
      r.decoded);
  }

  // ===== Mayor 2: marked dotted quad, numeric twins =====
  const KEY2 = 'key-ip-1111';
  const C = mkStream('Marked IP', 'rtmp://127.0.0.1/live2', KEY2, 'running');
  insSch(C, { status: 'cancelled', paused: 1, last_error: MARK });
  for (const [label, url] of [
    ['octal', 'rtmp://0177.0.0.1/live2'],
    ['mapped', 'rtmp://[::ffff:127.0.0.1]/live2'],
    ['short', 'rtmp://127.1/live2'],
  ]) {
    const beforeSt = countStreams(); const beforeS = countSchedules();
    r = await post('/schedules', [
      ['name', 'IP twin ' + label], ['video_id', String(V)],
      ['platform', 'custom'], ['rtmp_url', url],
      ['stream_key', KEY2], ...dailyAt('21')]);
    check('mayor2 create schedule ' + label + ' twin rejected',
      markedMsg(r) && countStreams() === beforeSt
      && countSchedules() === beforeS, r.decoded);
  }
  // Conflict check (no mark): active owner, hex spelling.
  const E = mkStream('Conflict IP', 'rtmp://10.0.0.1/live',
    'key-conf-ip', 'idle');
  insSch(E, {
    schedule_type: 'daily', daily_time_start: '19:00',
    daily_time_stop: '20:00',
  });
  {
    const beforeS = countSchedules();
    r = await post('/schedules', [
      ['name', 'Conflict hex'], ['video_id', String(V)],
      ['platform', 'custom'], ['rtmp_url', 'rtmp://0x0a000001/live'],
      ['stream_key', 'key-conf-ip'], ...dailyAt('19')]);
    check('mayor2 schedule conflict hex-IP rejected',
      /error=/.test(r.location) && r.decoded.includes('bentrok')
      && countSchedules() === beforeS, r.decoded);
  }

  // ===== Minor: empty/whitespace marked URL =====
  for (const [label, url, key, hour] of [
    ['whitespace', '   ', 'key-ws-1111', '22'],
    ['empty', '', 'key-empty-1111', '03'],
  ]) {
    const M = mkStream('Marked ' + label, url, key, 'running');
    insSch(M, { status: 'cancelled', paused: 1, last_error: MARK });
    const beforeSt = countStreams(); const beforeS = countSchedules();
    r = await post('/schedules', [
      ['name', 'Unknown twin ' + label], ['video_id', String(V)],
      ['platform', 'custom'],
      ['rtmp_url', 'rtmp://cand-' + label + '.example/live'],
      ['stream_key', key], ...dailyAt(hour)]);
    check('minor ' + label + ' marked URL create same key rejected',
      markedMsg(r) && countStreams() === beforeSt
      && countSchedules() === beforeS, r.decoded);
    // Different key is proven different: allowed.
    r = await post('/schedules', [
      ['name', 'Unknown other ' + label], ['video_id', String(V)],
      ['platform', 'custom'],
      ['rtmp_url', 'rtmp://cand-' + label + '.example/live'],
      ['stream_key', key + '-other'], ...dailyAt(hour)]);
    check(label + ' marked URL different key allowed',
      /notice=/.test(r.location) && countSchedules() === beforeS + 1,
      r.decoded);
    // Proven stopped: same key allowed again.
    db.prepare("UPDATE streams SET status='idle' WHERE id=?").run(M);
    r = await post('/schedules', [
      ['name', 'Unknown proven ' + label], ['video_id', String(V)],
      ['platform', 'custom'],
      ['rtmp_url', 'rtmp://cand-' + label + '.example/live'],
      ['stream_key', key],
      ['schedule_type', 'daily'], ['mode_duration', 'fixed'],
      ['daily_time_start', '01:00'], ['daily_time_stop', '02:00'],
      ['schedule_tz', 'Asia/Jakarta']]);
    check(label + ' marked URL proven stopped allowed',
      /notice=/.test(r.location), r.decoded);
  }

  // ===== Minor: orphan mark lists with retry button =====
  const ridOrphan = insSch(987650, {
    status: 'cancelled', paused: 1, last_error: MARK,
  });
  insSch(987651, { status: 'cancelled', paused: 1 }); // unmarked orphan
  // Normal + duplicate-id schedule rows still list as before.
  const N = mkStream('Normal listed', 'rtmp://normal.example/live',
    'key-normal', 'idle');
  const ridN = insSch(N, {});
  const dupId = rowByRid(ridN).id;
  db.prepare('INSERT INTO schedules (id, stream_id, start_at, stop_at, '
    + 'status, schedule_type, mode_duration, paused, last_error) '
    + 'VALUES (?,?,?,?,?,?,?,?,?)')
    .run(dupId, N, '2099-01-03T12:00:00Z', '2099-01-03T14:00:00Z',
      'pending', 'once', 'fixed', 0, null);
  {
    const { status, html } = await getSchedules();
    const orphanCount = (html.match(/\(orphan\)/g) || []).length;
    const normalCount = (html.match(/Normal listed/g) || []).length;
    check('minor orphan marked lists once with warning + button',
      status === 200 && orphanCount === 1
      && html.includes('(orphan)')
      && html.includes('Coba Hentikan Lagi')
      && html.includes('/schedules/by-token/cancel'),
      'status=' + status + ' orphan=' + orphanCount);
    check('orphan token present in list html',
      html.includes(tokenOf(ridOrphan)));
    check('unmarked orphan stays hidden, normal+duplicate listed',
      orphanCount === 1 && normalCount >= 2,
      'orphan=' + orphanCount + ' normal=' + normalCount);
    check('list html never leaks userinfo password',
      !html.includes('pass-secret'));
  }
  // Retry-stop by token: manager idle + no stream row is
  // proven stopped, so the mark clears honestly.
  r = await post('/schedules/by-token/cancel',
    [['schedule_token', tokenOf(ridOrphan)]]);
  check('orphan retry-stop by-token clears mark',
    /notice=/.test(r.location)
    && rowByRid(ridOrphan).last_error === null
    && rowByRid(ridOrphan).status === 'cancelled', r.decoded);
  {
    const { html } = await getSchedules();
    check('cleared orphan no longer lists',
      !html.includes('Stream tidak ditemukan'));
  }
}

async function main() {
  if (SCENARIO === 'unit') scenarioUnit();
  else if (SCENARIO === 'wire') await scenarioWire();
  else if (SCENARIO === 'http') await scenarioHttp();
  else {
    for (const sc of ['unit', 'wire', 'http']) {
      console.log('== scenario ' + sc + ' ==');
      const res = spawnSync(process.execPath, [__filename], {
        env: { ...process.env, R27_SCENARIO: sc },
        stdio: 'inherit',
      });
      if (res.status !== 0) process.exit(res.status || 1);
    }
    return;
  }
  console.log('round27 ' + SCENARIO + ': ' + passed + ' passed, '
    + failed + ' failed');
  try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch (_) {}
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
