// Round 25 regression tests (re-reviewer playlist/judul):
//   Mayor 1: scheduler start ignored the stop-failed mark.
//     A marked cancelled/paused row (manager running) did not
//     block a same url+key twin pending row (double-push),
//     and a marked pending row itself started over its own
//     DB-running/manager-idle stream. Start now defers
//     (pending, mark untouched, honest log once) until the
//     marked stream is proven stopped on both sides.
//   Mayor 2: creating a new schedule bypassed the mark —
//     POST /schedules (existing + new same-key stream),
//     POST /streams/:id/schedule, Edit Stream insert with an
//     empty token, POST /streams armed (schedule/start_now)
//     with the same url+key, duplicate/edit/resume of a twin,
//     and manual start of the twin all succeeded. All reject
//     with the resume wording and insert/start nothing; a
//     proven-stopped mark allows them again.
//   Minor: delete stream whose stop fails was a bare 500
//     with the row left behind; now an honest partial report
//     keeps the row for a retry.
//
//   node scripts/test-round25-marked-start-create.js
// ISOLATION: better-sqlite3 redirected to a temp DB; scenarios
// run as child processes (db handle is a singleton).

const os = require('os');
const fs = require('fs');
const path = require('path');
const net = require('net');
const Module = require('module');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'awanstream-r25-'));
const TMP_DB = path.join(TMP_DIR, 'test.db');
const SCENARIO = process.env.R25_SCENARIO || 'main';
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
function scenarioUnit() {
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
    fakeDb.prepare('INSERT INTO schedules VALUES '
      + '(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(id, streamId, r.status, r.paused, r.schedule_type,
        r.daily_time_start, r.daily_time_stop, r.mode_duration,
        r.duration_hours, r.repeat_days, r.date_range_start,
        r.date_range_end, r.start_at, r.stop_at, r.last_error);
  };
  const logs = [];
  const tick = (runningIds, started) => {
    const orig = console.error;
    console.error = (...a) => logs.push(a.join(' '));
    try {
      scheduler.tick(fakeDb, {
        isRunning: (id) => runningIds.includes(id),
        startStream: (s) => started.push(s.id),
        stopStream: () => {},
      }, 'UTC', new Date('2026-12-20T12:30:00Z'));
    } finally { console.error = orig; }
  };

  // Twin same-key: A marked cancelled/paused, manager running;
  // B pending due idle. Must defer, mark + B untouched, log once.
  insStream(1, 'running', 'rtmp://x/live', 'key-same');
  insStream(2, 'idle', 'rtmp://x/live', 'key-same');
  insSch(1, 1, { status: 'cancelled', paused: 1, last_error: MARK });
  insSch(2, 2, {});
  let started = [];
  tick([1], started);
  tick([1], started);
  check('mayor1 twin same-key deferred, no double-push',
    started.length === 0 && row(2).status === 'pending'
    && row(2).last_error === null && row(1).last_error === MARK,
    started.join(',') + ' ' + j(row(2)) + ' ' + j(row(1)));
  check('mayor1 defer log honest once',
    logs.filter((l) => l.includes('Jadwal id=2 ditunda')
      && l.includes('gagal dihentikan')).length === 1,
    j(logs));

  // Marked pending itself: DB running, manager idle, due.
  insStream(3, 'running', 'rtmp://y/live', 'key-own');
  insSch(3, 3, { last_error: MARK });
  started = [];
  tick([1], started);
  check('mayor1 marked pending own deferred, mark intact',
    started.length === 0 && row(3).status === 'pending'
    && row(3).last_error === MARK,
    started.join(',') + ' ' + j(row(3)));

  // Same-stream twin: marked cancelled + pending, same stream
  // DB running, manager idle.
  insStream(7, 'running', 'rtmp://z/live', 'key-stream');
  insSch(7, 7, { status: 'cancelled', paused: 1, last_error: MARK });
  insSch(8, 7, {});
  started = [];
  tick([1], started);
  check('mayor1 same-stream twin deferred',
    started.length === 0 && row(8).status === 'pending'
    && row(7).last_error === MARK,
    started.join(',') + ' ' + j(row(8)));

  // Recurring twin due: defer without claim/advance.
  insStream(4, 'running', 'rtmp://r/live', 'key-rec');
  insStream(5, 'idle', 'rtmp://r/live', 'key-rec');
  insSch(4, 4, { status: 'cancelled', paused: 1, last_error: MARK });
  insSch(5, 5, {
    schedule_type: 'daily', daily_time_start: '12:00',
    daily_time_stop: '20:00',
  });
  started = [];
  tick([1, 4], started);
  check('mayor1 recurring twin deferred unclaimed',
    started.length === 0 && row(5).status === 'pending'
    && row(5).start_at === '2026-12-20T12:00:00Z'
    && row(4).last_error === MARK,
    started.join(',') + ' ' + j(row(5)));

  // Proven stopped both sides: marks clear, deferred rows start.
  fakeDb.exec("UPDATE streams SET status='idle' WHERE id IN (1,3,4,7)");
  started = [];
  tick([], started);
  check('mayor1 proven stopped allows twin+own+recurring start',
    [2, 3, 5, 7].every((id) => started.includes(id))
    && row(1).last_error === null && row(3).last_error === null
    && row(4).last_error === null && row(7).last_error === null
    && row(2).status === 'started' && row(3).status === 'started',
    started.join(',') + ' ' + j([row(1), row(2), row(3), row(5)]));

  // Healthy distinct pending still starts, no mark invented.
  insStream(6, 'idle', 'rtmp://h/live', 'key-healthy');
  insSch(6, 6, {});
  started = [];
  tick([], started);
  check('healthy pending starts',
    started.includes(6) && row(6).status === 'started'
    && row(6).last_error === null,
    started.join(',') + ' ' + j(row(6)));
  fakeDb.close();
}

// ---------- HTTP ----------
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

  // ===== Marked fixture: A running + cancelled/paused mark,
  // B idle twin same url+key =====
  const URL1 = 'rtmp://host.example/live';
  const KEY1 = 'key-twin-1111';
  const A = mkStream('Marked A', URL1, KEY1, 'running');
  const ridA = insSch(A, {
    status: 'cancelled', paused: 1, last_error: MARK,
  });
  const B = mkStream('Twin B', URL1, KEY1, 'idle');

  // POST /schedules existing stream same as marked (A itself + twin B)
  for (const [label, sid] of [['same-stream', A], ['twin', B]]) {
    const beforeS = countSchedules();
    r = await post('/schedules', [['stream_id', String(sid)], ...daily]);
    check('mayor2 create schedule ' + label + ' rejected, no insert',
      markedMsg(r) && countSchedules() === beforeS
      && rowByRid(ridA).last_error === MARK,
      r.decoded);
  }
  // POST /schedules new stream same url+key
  {
    const beforeSt = countStreams(); const beforeS = countSchedules();
    r = await post('/schedules', [
      ['name', 'New twin'], ['video_id', String(V)],
      ['platform', 'custom'], ['rtmp_url', URL1],
      ['stream_key', KEY1], ...daily]);
    check('mayor2 create schedule new same-key stream rejected, no insert',
      markedMsg(r) && countStreams() === beforeSt
      && countSchedules() === beforeS, r.decoded);
  }
  // POST /streams/:id/schedule twin
  {
    const beforeS = countSchedules();
    r = await post('/streams/' + B + '/schedule', [
      ['start_at', '2099-01-02T19:00'], ['stop_at', '2099-01-02T21:00'],
      ['schedule_tz', 'Asia/Jakarta']]);
    check('mayor2 streams/:id/schedule twin rejected, no insert',
      markedMsg(r) && countSchedules() === beforeS, r.decoded);
  }
  // Edit Stream enabled, empty token (form saw no pending) insert
  {
    const beforeS = countSchedules();
    r = await post('/streams/' + B + '/edit', [
      ['name', 'Twin B renamed'], ['video_id', String(V)],
      ['platform', 'custom'], ['rtmp_url', URL1],
      ['schedule_enabled', '1'],
      ['start_at', '2099-01-02T19:00'], ['stop_at', '2099-01-02T21:00'],
      ['schedule_token', ''], ['schedule_tz', 'Asia/Jakarta']]);
    check('mayor2 edit-stream empty-token insert rejected exact',
      markedMsg(r) && countSchedules() === beforeS
      && streamRow(B).name === 'Twin B', r.decoded);
  }
  // POST /streams armed same url+key: schedule + start_now
  for (const [label, extra] of [
    ['schedule', [['schedule_enabled', '1'],
      ['start_at', '2099-01-02T19:00'], ['stop_at', '2099-01-02T21:00'],
      ['schedule_tz', 'Asia/Jakarta']]],
    ['start_now', [['start_now', '1']]],
  ]) {
    const beforeSt = countStreams(); const beforeS = countSchedules();
    r = await post('/streams', [
      ['name', 'Armed twin ' + label], ['video_id', String(V)],
      ['platform', 'custom'], ['rtmp_url', URL1],
      ['stream_key', KEY1], ...extra]);
    check('mayor2 create stream ' + label + ' same-key rejected, no insert',
      markedMsg(r) && countStreams() === beforeSt
      && countSchedules() === beforeS, r.decoded);
  }
  // Plain unarmed same-key copy: allowed, but cannot arm/start
  // (gates above); delete it again to keep the fixture clean.
  {
    const beforeSt = countStreams();
    r = await post('/streams', [
      ['name', 'Plain twin'], ['video_id', String(V)],
      ['platform', 'custom'], ['rtmp_url', URL1],
      ['stream_key', KEY1]]);
    const plain = db.prepare(
      "SELECT id FROM streams WHERE name='Plain twin'").get();
    check('plain unarmed same-key stream create allowed',
      /notice=/.test(r.location) && countStreams() === beforeSt + 1
      && !!plain, r.decoded);
    if (plain) {
      r = await post('/streams/' + plain.id + '/delete', []);
      check('plain twin cleanup delete',
        /notice=/.test(r.location) && !streamRow(plain.id), r.decoded);
    }
  }
  // Manual start: twin B and marked A itself (real route fixture)
  for (const [label, sid] of [['twin', B], ['marked itself', A]]) {
    r = await post('/streams/' + sid + '/start', []);
    check('mayor2 manual start ' + label + ' rejected, not started',
      markedMsg(r) && r.decoded.includes('tidak dimulai')
      && streamRow(B).status === 'idle', r.decoded);
  }
  // Duplicate / edit / resume of unmarked twin schedules
  const ridDup = insSch(B, {
    status: 'cancelled', paused: 1,
    schedule_type: 'daily', daily_time_start: '19:00',
    daily_time_stop: '21:00',
  });
  {
    const beforeSt = countStreams(); const beforeS = countSchedules();
    r = await post('/schedules/by-token/duplicate',
      [['schedule_token', tokenOf(ridDup)]]);
    check('mayor2 duplicate twin rejected, no copy',
      markedMsg(r) && countStreams() === beforeSt
      && countSchedules() === beforeS, r.decoded);
    r = await post('/schedules/by-token/toggle',
      [['schedule_token', tokenOf(ridDup)]]);
    check('mayor2 resume twin rejected, stays paused',
      markedMsg(r) && rowByRid(ridDup).paused === 1, r.decoded);
  }
  const ridEdit = insSch(B, {
    schedule_type: 'daily', daily_time_start: '19:00',
    daily_time_stop: '21:00',
  });
  {
    const before = j(rowByRid(ridEdit));
    r = await post('/schedules/by-token/edit', [
      ['schedule_type', 'daily'], ['mode_duration', 'fixed'],
      ['daily_time_start', '20:00'], ['daily_time_stop', '21:00'],
      ['duration_hours', ''], ['repeat_days', ''],
      ['date_range_start', ''], ['date_range_end', ''],
      ['start_at', '2099-01-02T19:00'], ['stop_at', '2099-01-02T21:00'],
      ['schedule_token', tokenOf(ridEdit)],
      ['schedule_tz', 'Asia/Jakarta']]);
    check('mayor2 edit active twin rejected exact',
      markedMsg(r) && j(rowByRid(ridEdit)) === before, r.decoded);
  }

  // ===== Minor: delete stream, stop fails =====
  {
    const D = mkStream('Delete stop fail',
      'rtmp://host.example/del', 'key-del-1111', 'running');
    db.exec('CREATE TRIGGER r25_fail_del BEFORE UPDATE ON streams '
      + 'WHEN OLD.id=' + D
      + " BEGIN SELECT RAISE(ABORT,'forced stop fail'); END");
    r = await post('/streams/' + D + '/delete', []);
    check('minor delete stop-fail honest partial, row kept, no 500',
      r.status === 302 && /error=/.test(r.location)
      && r.decoded.includes('tidak dihapus')
      && r.decoded.includes('gagal dihentikan')
      && r.decoded.includes('coba hapus lagi')
      && !!streamRow(D) && streamRow(D).status === 'running',
      r.status + ' ' + r.decoded);
    db.exec('DROP TRIGGER r25_fail_del');
    r = await post('/streams/' + D + '/delete', []);
    check('minor delete retry after stop succeeds',
      /notice=/.test(r.location) && !streamRow(D), r.decoded);
  }

  // ===== Healthy distinct key: create schedule + stream armed =====
  {
    const beforeS = countSchedules();
    r = await post('/streams', [
      ['name', 'Healthy armed'], ['video_id', String(V)],
      ['platform', 'custom'], ['rtmp_url', 'rtmp://host.example/ok'],
      ['stream_key', 'key-healthy-1111'],
      ['schedule_enabled', '1'],
      ['start_at', '2099-01-02T19:00'], ['stop_at', '2099-01-02T21:00'],
      ['schedule_tz', 'Asia/Jakarta']]);
    check('healthy armed stream+schedule created',
      /notice=/.test(r.location) && countSchedules() === beforeS + 1,
      r.decoded);
  }

  // ===== Proven stopped: mark no longer blocks =====
  db.prepare("UPDATE streams SET status='idle' WHERE id=?").run(A);
  {
    const beforeS = countSchedules();
    r = await post('/schedules', [['stream_id', String(B)],
      ['schedule_type', 'daily'], ['mode_duration', 'fixed'],
      ['daily_time_start', '22:00'], ['daily_time_stop', '23:00'],
      ['schedule_tz', 'Asia/Jakarta']]);
    check('proven stopped create schedule twin allowed',
      /notice=/.test(r.location) && countSchedules() === beforeS + 1,
      r.decoded);
    // Manual start gate passes too: it now reaches codec
    // validation (fixture file missing) instead of the mark.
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
        env: { ...process.env, R25_SCENARIO: sc },
        stdio: 'inherit',
      });
      if (res.status !== 0) process.exit(res.status || 1);
    }
    return;
  }
  console.log('round25 ' + SCENARIO + ': ' + passed + ' passed, '
    + failed + ' failed');
  try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch (_) {}
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
