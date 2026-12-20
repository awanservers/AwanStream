// Round 23 regression tests (re-reviewer playlist/judul):
//   Mayor A: Edit Stream form with schedule_token present but
//     EMPTY (saw no schedule) treated as legacy no-token, so a
//     stale form deleted/converted a pending schedule that
//     appeared after GET. Present-empty now fails for reload;
//     absent field keeps legacy behaviour.
//   Mayor B: Edit Jadwal untouched save rewrote garbage/NULL/
//     default fields from their blank/default/subset browser
//     prefill (range sampah->NULL + occurrence 2099->today,
//     repeat 1,banana,3->1,3, type NULL->daily, weekly select
//     empty->daily, mode banana->fixed, once exact seconds +
//     garbage stop -> stop NULL). Unchanged-aware per field
//     against the prefill representation; explicit changes
//     only move their clear target, unclear semantics reject.
//   Mayor C: schedule actions dead for NULL/int64/negative
//     ids (URL /schedules//toggle, guard rejecting int64/-5).
//     UI actions now post by-token; legacy id URL is exact
//     signed. Live pause/cancel/delete write DB before
//     stopping, DB failure changes nothing, stop failure is
//     reported partial with a working cancel retry.
//   Minor: tokens + forms bind the prefill timezone.
//
//   node scripts/test-round23-stale-prefill-token-actions.js
// ISOLATION: better-sqlite3 redirected to a temp DB; scenarios
// run as child processes (db handle is a singleton).

const os = require('os');
const fs = require('fs');
const path = require('path');
const net = require('net');
const Module = require('module');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'awanstream-r23-'));
const TMP_DB = path.join(TMP_DIR, 'test.db');
const SCENARIO = process.env.R23_SCENARIO || 'main';
process.env.SESSION_SECRET = 'r23-test-secret';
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

// ---------- unit: exact signed ids + token TZ context ----------
function scenarioUnit() {
  const { parsePathId } = require(path.join(ROOT, 'src', 'inputUtils'));
  check('exactSigned accepts negative/zero/int64',
    parsePathId('-5', { exactSigned: true }) === -5
    && parsePathId('0', { exactSigned: true }) === 0
    && parsePathId('9007199254740993', { exactSigned: true })
      === '9007199254740993'
    && parsePathId('-9223372036854775808', { exactSigned: true })
      === '-9223372036854775808');
  check('exactSigned rejects junk/out-of-int64',
    parsePathId('1e3', { exactSigned: true }) === null
    && parsePathId('+5', { exactSigned: true }) === null
    && parsePathId(' 5', { exactSigned: true }) === null
    && parsePathId('9223372036854775808', { exactSigned: true }) === null
    && parsePathId('', { exactSigned: true }) === null);
  const db = seedDb();
  db.exec('CREATE TABLE plain(id INTEGER, val TEXT)');
  db.exec("INSERT INTO plain VALUES (NULL,'x')");
  const {
    resolveRowIdentity, encodeRowToken, matchRowToken,
  } = require(path.join(ROOT, 'src', 'rowIdentity'));
  const identity = resolveRowIdentity(db, 'plain');
  const row = db.prepare('SELECT ' + identity.selectSql()
    + ', * FROM plain').safeIntegers(true).all()[0];
  const token = encodeRowToken(identity, row, { tz: 'Asia/Jakarta' });
  check('token matches under its TZ context',
    matchRowToken(identity, [row], token, { tz: 'Asia/Jakarta' }).row === row);
  check('token rejected under another TZ context',
    !matchRowToken(identity, [row], token, { tz: 'Asia/Makassar' }).row);
  const legacyToken = encodeRowToken(identity, row);
  check('context-less token rejected when context expected',
    !matchRowToken(identity, [row], legacyToken, { tz: 'Asia/Jakarta' }).row);
  db.close();
}

// ---------- healthy scheduler tick ----------
function scenarioHealthy() {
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
  fakeDb.exec("INSERT INTO streams VALUES (1,1,NULL,NULL,'idle','rtmp://x','k')");
  fakeDb.exec("INSERT INTO videos VALUES (1,'a.mp4','ready')");
  fakeDb.exec('INSERT INTO schedules(id,stream_id,status,paused,'
    + 'schedule_type,start_at,stop_at) VALUES '
    + "(1,1,'pending',0,'once','2026-12-20T12:00:00.000Z',"
    + "'2026-12-20T20:00:00.000Z')");
  const scheduler = require(path.join(ROOT, 'src', 'scheduler'));
  const started = [];
  const sm = {
    isRunning: () => false,
    startStream: (s) => started.push(s.id),
    stopStream: () => {},
  };
  const logs = [];
  const origErr = console.error;
  console.error = (...a) => logs.push(a.map(String).join(' '));
  try {
    scheduler.tick(fakeDb, sm, 'UTC', new Date('2026-12-20T12:30:00Z'));
  } finally { console.error = origErr; }
  check('healthy ISO schedule starts, no error logs',
    started.join(',') === '1' && logs.length === 0, logs.join(' | '));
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
  const mkStream = (name, playlistId) => {
    streamSeq++;
    return Number(db.prepare(
      'INSERT INTO streams (id, name, video_id, playlist_id, platform, rtmp_url, stream_key, status) '
      + "VALUES (?,?,?,?, 'custom',?,?,'idle')")
      .run(100000 + streamSeq * 10, name, V, playlistId || null,
        'rtmp://host.example/live' + streamSeq,
        'key-' + streamSeq + '-1111').lastInsertRowid);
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
  let schSeq = 1000;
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
    const info = db.prepare('INSERT INTO schedules ('
      + SCH_COLS.join(',') + ') VALUES ('
      + SCH_COLS.map(() => '?').join(',') + ')')
      .run(...SCH_COLS.map((c) => row[c]));
    return Number(info.lastInsertRowid);
  };
  const { normalizeRow } = require(path.join(ROOT, 'src', 'exactId'));
  const rowByRid = (rid) => {
    const row = db.prepare(
      'SELECT rowid AS _rid, * FROM schedules WHERE rowid=?')
      .safeIntegers(true).get(rid);
    return row ? normalizeRow(row) : row;
  };
  const rowsOf = (streamId) => db.prepare(
    'SELECT rowid AS _rid, * FROM schedules WHERE stream_id=? '
    + 'ORDER BY rowid').safeIntegers(true).all(streamId)
    .map(normalizeRow);
  const snap = (rid) => j(rowByRid(rid));
  const { resolveRowIdentity, encodeRowToken } = require(
    path.join(ROOT, 'src', 'rowIdentity'));
  const identity = resolveRowIdentity(db, 'schedules');
  const tokenOf = (rid, tz) => {
    const row = db.prepare('SELECT ' + identity.selectSql()
      + ', * FROM schedules WHERE rowid=?')
      .safeIntegers(true).get(rid);
    return encodeRowToken(identity, row, { tz: tz || 'Asia/Jakarta' });
  };
  const nameOf = (id) => db.prepare(
    'SELECT name FROM streams WHERE id=?').get(id).name;
  const streamStatus = (id) => db.prepare(
    'SELECT status FROM streams WHERE id=?').get(id).status;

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
  const get = async (p) => {
    const r = await fetch(base + p, { headers: { cookie }, redirect: 'manual' });
    return { status: r.status, text: await r.text() };
  };
  const post = async (p, pairs) => {
    const r = await fetch(base + p, {
      method: 'POST', redirect: 'manual',
      headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: form([...pairs, ['_csrf', csrfToken]]),
    });
    await r.text();
    return { status: r.status, location: r.headers.get('location') || '' };
  };
  const editBody = (name, extra) => [
    ['name', name], ['video_id', String(V)], ['platform', 'custom'],
    ['rtmp_url', 'rtmp://host.example/live'], ...extra];
  const modal = (over) => {
    const f = {
      schedule_type: 'daily', mode_duration: 'fixed',
      daily_time_start: '19:00', daily_time_stop: '21:00',
      duration_hours: '', repeat_days: '',
      date_range_start: '', date_range_end: '',
      start_at: '2099-01-02T19:00', stop_at: '2099-01-02T21:00',
      ...(over || {}),
    };
    return Object.entries(f);
  };
  const editSch = (rid, pairs) => post('/schedules/by-token/edit',
    [...pairs, ['schedule_token', tokenOf(rid)],
      ['schedule_tz', 'Asia/Jakarta']]);

  // ================= Mayor A: present-empty token =================
  const A1 = mkStream('A1 NoSched');
  const A2 = mkStream('A2 NoSched');
  const P = Number(db.prepare(
    "INSERT INTO playlists (name, type) VALUES ('PL','video')")
    .run().lastInsertRowid);
  db.prepare('INSERT INTO playlist_items (playlist_id, video_id, position) '
    + 'VALUES (?,?,0)').run(P, V);
  const A3 = mkStream('A3 PlaylistNoSched', P);
  const single0 = await get('/streams/single');
  check('single page renders schedule_tz + empty-token form',
    single0.status === 200 && single0.text.includes('name="schedule_tz"')
    && single0.text.includes('name="schedule_token"'));
  // Daily schedules appear after GET.
  const dailyOver = {
    schedule_type: 'daily', daily_time_start: '19:00',
    daily_time_stop: '21:00',
  };
  const a1Rid = insSch(A1, dailyOver);
  const a2Rid = insSch(A2, dailyOver);
  const a3Rid = insSch(A3, dailyOver);
  const a1Snap = snap(a1Rid);
  let r = await post('/streams/' + A1 + '/edit', editBody('A1 Renamed', [
    ['schedule_token', ''], ['schedule_tz', 'Asia/Jakarta']]));
  check('A unchecked present-empty token does not delete appeared schedule',
    /error=/.test(r.location) && nameOf(A1) === 'A1 NoSched'
    && snap(a1Rid) === a1Snap, r.location);
  r = await post('/streams/' + A2 + '/edit', editBody('A2 Renamed', [
    ['schedule_enabled', '1'], ['start_at', '2099-02-02T19:00'],
    ['stop_at', '2099-02-02T21:00'], ['schedule_token', ''],
    ['schedule_tz', 'Asia/Jakarta']]));
  check('A checked present-empty token does not convert appeared daily',
    /error=/.test(r.location) && nameOf(A2) === 'A2 NoSched'
    && rowsOf(A2).length === 1
    && rowsOf(A2)[0].schedule_type === 'daily', r.location);
  r = await post('/streams/' + A3 + '/edit', [
    ['name', 'A3 Renamed'], ['video_id', String(V)],
    ['playlist_id', String(P)], ['playlist_mode', 'urut'],
    ['platform', 'custom'], ['rtmp_url', 'rtmp://host.example/live'],
    ['schedule_token', ''], ['schedule_tz', 'Asia/Jakarta']]);
  check('A playlist present-empty token does not delete appeared schedule',
    /error=/.test(r.location) && nameOf(A3) === 'A3 PlaylistNoSched'
    && rowsOf(A3).length === 1
    && rowsOf(A3)[0].schedule_type === 'daily', r.location);
  void a2Rid; void a3Rid;
  // Present-empty with still no schedule: insert / rename work.
  const A4 = mkStream('A4 Insert');
  r = await post('/streams/' + A4 + '/edit', editBody('A4 Insert', [
    ['schedule_enabled', '1'], ['start_at', '2099-02-02T19:00'],
    ['stop_at', ''], ['schedule_token', ''],
    ['schedule_tz', 'Asia/Jakarta']]));
  check('A present-empty + still none + checked inserts once',
    /notice=/.test(r.location) && rowsOf(A4).length === 1
    && rowsOf(A4)[0].schedule_type === 'once', r.location);
  const A5 = mkStream('A5 Rename');
  r = await post('/streams/' + A5 + '/edit', editBody('A5 Renamed', [
    ['schedule_token', ''], ['schedule_tz', 'Asia/Jakarta']]));
  check('A present-empty + still none + unchecked renames',
    /notice=/.test(r.location) && nameOf(A5) === 'A5 Renamed'
    && rowsOf(A5).length === 0, r.location);
  // Absent field = legacy epoch-next behaviour preserved.
  const A6 = mkStream('A6 Legacy');
  insSch(A6, dailyOver);
  r = await post('/streams/' + A6 + '/edit', editBody('A6 Legacy', []));
  check('A absent token legacy uncheck still deletes epoch-next',
    /notice=/.test(r.location) && rowsOf(A6).length === 0, r.location);
  // Schedule disappeared under a real token: honest fail.
  const A7 = mkStream('A7 Vanished');
  const a7Rid = insSch(A7, dailyOver);
  const a7Token = tokenOf(a7Rid);
  db.prepare('DELETE FROM schedules WHERE rowid=?').run(a7Rid);
  r = await post('/streams/' + A7 + '/edit', editBody('A7 Renamed', [
    ['schedule_token', a7Token], ['schedule_tz', 'Asia/Jakarta']]));
  check('A vanished schedule token fails, rename not saved',
    /error=/.test(r.location) && nameOf(A7) === 'A7 Vanished', r.location);
  // Schedule action present-empty token rejected; absent legacy works.
  const A8 = mkStream('A8 Action');
  const a8Rid = insSch(A8, { id: 8801 });
  r = await post('/schedules/8801/toggle', [['schedule_token', '']]);
  check('A schedule toggle present-empty token rejected, row untouched',
    /error=/.test(r.location) && rowByRid(a8Rid).paused === 0, r.location);
  r = await post('/schedules/by-token/toggle', [['schedule_token', '']]);
  check('A by-token empty token rejected',
    /error=/.test(r.location) && rowByRid(a8Rid).paused === 0, r.location);
  r = await post('/schedules/by-token/toggle', []);
  check('A by-token absent token rejected',
    /error=/.test(r.location) && rowByRid(a8Rid).paused === 0, r.location);
  r = await post('/schedules/8801/toggle', []);
  check('A legacy absent-token toggle still works',
    /notice=/.test(r.location) && rowByRid(a8Rid).paused === 1, r.location);

  // ================= Mayor B: unchanged prefill =================
  const unchangedCase = async (label, over, modalOver) => {
    const st = mkStream('B ' + label);
    const rid = insSch(st, over);
    const before = snap(rid);
    const rr = await editSch(rid, modal(modalOver));
    check('B unchanged ' + label + ' row byte-exact',
      /notice=/.test(rr.location) && snap(rid) === before,
      rr.location + ' ' + snap(rid));
    return { st, rid };
  };
  await unchangedCase('daily range sampah/juga seconds', {
    ...dailyOver, start_at: '2099-01-02T12:00:30Z',
    stop_at: '2099-01-02T14:00:45Z',
    date_range_start: 'sampah', date_range_end: 'juga',
  });
  await unchangedCase('days repeat 1,banana,3', {
    schedule_type: 'days', daily_time_start: '19:00',
    daily_time_stop: '21:00', repeat_days: '1,banana,3',
    start_at: '2099-01-04T12:00:30Z', stop_at: '2099-01-04T14:00:45Z',
  }, { schedule_type: 'days', repeat_days: '1,3' });
  await unchangedCase('type NULL daily fields', {
    schedule_type: null, daily_time_start: '19:00',
    daily_time_stop: '21:00',
  });
  await unchangedCase('type weekly select empty', {
    schedule_type: 'weekly', daily_time_start: '19:00',
    daily_time_stop: '21:00',
  }, { schedule_type: '' });
  await unchangedCase('mode banana select empty', {
    ...dailyOver, mode_duration: 'banana',
  }, { mode_duration: '' });
  await unchangedCase('mode NULL shown fixed', {
    ...dailyOver, mode_duration: null,
  });
  await unchangedCase('duration banana blank', {
    schedule_type: 'daily', daily_time_start: '19:00',
    daily_time_stop: null, mode_duration: 'duration',
    duration_hours: 'banana',
  }, { mode_duration: 'duration', daily_time_stop: '', duration_hours: '' });
  await unchangedCase('duration negative prefill', {
    schedule_type: 'daily', daily_time_start: '19:00',
    daily_time_stop: null, mode_duration: 'duration',
    duration_hours: -5,
  }, { mode_duration: 'duration', daily_time_stop: '', duration_hours: '-5' });
  await unchangedCase('once exact seconds + garbage stop', {
    schedule_type: 'once', start_at: '2099-01-02T12:00:30Z',
    stop_at: 'sampah',
  }, {
    schedule_type: 'once', daily_time_start: '', daily_time_stop: '',
    start_at: '2099-01-02T19:00:30', stop_at: '',
  });
  await unchangedCase('once minute prefill + garbage stop', {
    schedule_type: 'once', start_at: '2099-01-02T12:00:30Z',
    stop_at: 'sampah',
  }, {
    schedule_type: 'once', daily_time_start: '', daily_time_stop: '',
    start_at: '2099-01-02T19:00', stop_at: '',
  });
  await unchangedCase('daily times with seconds', {
    schedule_type: 'daily', daily_time_start: '19:00:30',
    daily_time_stop: '21:00:45',
  }, { daily_time_start: '19:00:30', daily_time_stop: '21:00:45' });
  await unchangedCase('daily times garbage blank', {
    schedule_type: 'daily', daily_time_start: 'banana',
    daily_time_stop: 'juga',
  }, { daily_time_start: '', daily_time_stop: '' });
  await unchangedCase('range valid start garbage end', {
    ...dailyOver, date_range_start: '2099-01-01',
    date_range_end: 'sampah',
  }, { date_range_start: '2099-01-01', date_range_end: '' });
  await unchangedCase('days repeat NULL blank', {
    schedule_type: 'days', daily_time_start: '19:00',
    daily_time_stop: '21:00', repeat_days: null,
  }, { schedule_type: 'days', repeat_days: '' });
  await unchangedCase('once garbage start+stop blank', {
    schedule_type: 'once', start_at: 'sampah', stop_at: 'juga',
  }, {
    schedule_type: 'once', daily_time_start: '', daily_time_stop: '',
    start_at: '', stop_at: '',
  });
  await unchangedCase('daily repeat garbage subset posted', {
    ...dailyOver, repeat_days: '1,banana,3',
  }, { repeat_days: '1,3' });
  // Absent-field legacy subset post is unchanged too.
  {
    const st = mkStream('B absent subset');
    const rid = insSch(st, {
      ...dailyOver, start_at: '2099-01-02T12:00:30Z',
      stop_at: 'sampah',
    });
    const before = snap(rid);
    const rr = await post('/schedules/' + rowByRid(rid).id + '/edit', [
      ['schedule_type', 'daily'], ['daily_time_start', '19:00'],
      ['mode_duration', 'fixed'], ['daily_time_stop', '21:00']]);
    check('B absent-field subset unchanged exact',
      /notice=/.test(rr.location) && snap(rid) === before, rr.location);
  }
  // Junk non-timing field with untouched modal still rejects.
  {
    const st = mkStream('B junk title group');
    const rid = insSch(st, { ...dailyOver, date_range_start: 'sampah' });
    const before = snap(rid);
    const rr = await editSch(rid,
      [...modal(), ['title_playlist_id', '99999']]);
    check('B unchanged modal + ghost title group rejected exact',
      /error=/.test(rr.location) && snap(rid) === before, rr.location);
  }

  // ---- Mayor B explicit changes: only clear target moves ----
  {
    const st = mkStream('Bx range garbage time change');
    const rid = insSch(st, {
      ...dailyOver, date_range_start: 'sampah', date_range_end: 'juga',
    });
    const before = snap(rid);
    const rr = await editSch(rid, modal({ daily_time_start: '20:00' }));
    check('Bx time change with garbage range rejected exact',
      /error=/.test(rr.location) && snap(rid) === before, rr.location);
    const rr2 = await editSch(rid, modal({
      date_range_start: '2027-01-01', date_range_end: '2027-12-31',
    }));
    const row = rowByRid(rid);
    check('Bx fixing both ranges explicit works, daily time kept',
      /notice=/.test(rr2.location)
      && row.date_range_start === '2027-01-01'
      && row.date_range_end === '2027-12-31'
      && row.daily_time_start === '19:00'
      && row.start_at.startsWith('2027-01-01'), rr2.location + ' ' + j(row));
  }
  {
    const st = mkStream('Bx repeat explicit');
    const rid = insSch(st, {
      schedule_type: 'days', daily_time_start: '19:00',
      daily_time_stop: '21:00', repeat_days: '1,banana,3',
    });
    const rr = await editSch(rid, modal({
      schedule_type: 'days', repeat_days: '1,3,5',
    }));
    const row = rowByRid(rid);
    check('Bx explicit repeat change stores new set only',
      /notice=/.test(rr.location) && row.repeat_days === '1,3,5'
      && row.daily_time_start === '19:00', rr.location + ' ' + j(row));
  }
  {
    const st = mkStream('Bx weekly repair');
    const rid = insSch(st, {
      schedule_type: 'weekly', daily_time_start: '19:00',
      daily_time_stop: '21:00',
    });
    const before = snap(rid);
    let rr = await editSch(rid, modal({
      schedule_type: '', daily_time_start: '20:00',
    }));
    check('Bx weekly time change without choosing type rejected',
      /error=/.test(rr.location) && snap(rid) === before, rr.location);
    rr = await editSch(rid, modal({ schedule_type: 'daily' }));
    check('Bx weekly explicit choose daily converts',
      /notice=/.test(rr.location)
      && rowByRid(rid).schedule_type === 'daily', rr.location);
  }
  {
    const st = mkStream('Bx mode banana repair');
    const rid = insSch(st, { ...dailyOver, mode_duration: 'banana' });
    const before = snap(rid);
    let rr = await editSch(rid, modal({
      mode_duration: '', daily_time_start: '20:00',
    }));
    check('Bx banana mode time change without choosing mode rejected',
      /error=/.test(rr.location) && snap(rid) === before, rr.location);
    rr = await editSch(rid, modal({ mode_duration: 'fixed' }));
    check('Bx banana mode explicit choose fixed converts',
      /notice=/.test(rr.location)
      && rowByRid(rid).mode_duration === 'fixed', rr.location);
  }
  {
    const st = mkStream('Bx once garbage stop start change');
    const rid = insSch(st, {
      schedule_type: 'once', start_at: '2099-01-02T12:00:30Z',
      stop_at: 'sampah',
    });
    const rr = await editSch(rid, modal({
      schedule_type: 'once', daily_time_start: '', daily_time_stop: '',
      start_at: '2099-02-02T19:00', stop_at: '',
    }));
    const row = rowByRid(rid);
    // Round 24 minor supersedes: explicit start change with
    // an unchanged garbage stop is rejected asking for the
    // stop to be fixed (row byte-exact), instead of saving a
    // pending row the scheduler refuses to run.
    check('Bx once explicit start garbage stop rejected exact (r24)',
      /error=/.test(rr.location)
      && row.start_at === '2099-01-02T12:00:30Z'
      && row.stop_at === 'sampah', rr.location + ' ' + j(row));
  }
  {
    const st = mkStream('Bx once seconds stop change');
    const rid = insSch(st, {
      schedule_type: 'once', start_at: '2099-01-02T12:00:30Z',
      stop_at: '2099-01-02T14:00:00Z',
    });
    const rr = await editSch(rid, modal({
      schedule_type: 'once', daily_time_start: '', daily_time_stop: '',
      start_at: '2099-01-02T19:00', stop_at: '2099-01-02T22:00',
    }));
    const row = rowByRid(rid);
    check('Bx once explicit stop keeps exact start seconds',
      /notice=/.test(rr.location)
      && row.start_at === '2099-01-02T12:00:30Z'
      && row.stop_at === '2099-01-02T15:00:00.000Z',
      rr.location + ' ' + j(row));
    const rr2 = await editSch(rid, modal({
      schedule_type: 'once', daily_time_start: '', daily_time_stop: '',
      start_at: '2099-01-02T19:00', stop_at: '',
    }));
    check('Bx once explicit clear stop = manual NULL',
      /notice=/.test(rr2.location) && rowByRid(rid).stop_at === null,
      rr2.location);
  }
  {
    const st = mkStream('Bx type null time change');
    const rid = insSch(st, {
      schedule_type: null, daily_time_start: '19:00',
      daily_time_stop: '21:00',
    });
    const rr = await editSch(rid, modal({ daily_time_start: '20:00' }));
    const row = rowByRid(rid);
    check('Bx NULL type explicit time change normalises daily',
      /notice=/.test(rr.location) && row.schedule_type === 'daily'
      && row.daily_time_start === '20:00', rr.location + ' ' + j(row));
  }
  {
    const st = mkStream('Bx duration banana fix');
    const rid = insSch(st, {
      schedule_type: 'daily', daily_time_start: '19:00',
      daily_time_stop: null, mode_duration: 'duration',
      duration_hours: 'banana',
    });
    const rr = await editSch(rid, modal({
      mode_duration: 'duration', daily_time_stop: '',
      duration_hours: '3',
    }));
    const row = rowByRid(rid);
    check('Bx explicit duration fix stores 3h occurrence',
      /notice=/.test(rr.location) && Number(row.duration_hours) === 3
      && Date.parse(row.stop_at) - Date.parse(row.start_at) === 3 * 3600e3,
      rr.location + ' ' + j(row));
  }
  {
    const st = mkStream('Bx stop garbage');
    const rid = insSch(st, {
      schedule_type: 'daily', daily_time_start: '19:00',
      daily_time_stop: 'sampah',
    });
    const before = snap(rid);
    let rr = await editSch(rid, modal({
      daily_time_start: '20:00', daily_time_stop: '',
    }));
    check('Bx garbage stop + start change asks fill stop, exact',
      /error=/.test(rr.location) && snap(rid) === before, rr.location);
    rr = await editSch(rid, modal({ daily_time_stop: '22:00' }));
    check('Bx explicit stop fix works',
      /notice=/.test(rr.location)
      && rowByRid(rid).daily_time_stop === '22:00', rr.location);
  }
  {
    const st = mkStream('Bx junk type explicit');
    const rid = insSch(st, { ...dailyOver });
    const before = snap(rid);
    const rr = await editSch(rid, modal({ schedule_type: 'banana' }));
    check('Bx explicit junk type rejected exact',
      /error=/.test(rr.location) && snap(rid) === before, rr.location);
  }

  // ================= Mayor C: token actions legacy ids =================
  const schedPage = await get('/schedules');
  check('C schedules page uses by-token forms, no empty-id URL',
    schedPage.status === 200
    && schedPage.text.includes('action="/schedules/by-token/toggle"')
    && schedPage.text.includes('action="/schedules/by-token/duplicate"')
    && !schedPage.text.includes('action="/schedules//')
    && !schedPage.text.includes('action="/schedules/null/'));
  const jsText = fs.readFileSync(
    path.join(ROOT, 'public', 'js', 'schedules.js'), 'utf8');
  check('C edit/delete JS posts by-token',
    jsText.includes("'/schedules/by-token/edit'")
    && jsText.includes("'/schedules/by-token/delete'"));
  // NULL id: token taken from the rendered page itself.
  {
    const st = mkStream('C NullId');
    const rid = insSch(st, { id: null });
    const page = await get('/schedules');
    const idx = page.text.indexOf('C NullId');
    const m = /data-schedule-token="([^"]+)"/.exec(page.text.slice(idx));
    check('C NULL id card carries token + valid form action',
      idx >= 0 && !!m && page.text.includes('by-token/toggle'));
    r = await post('/schedules/by-token/toggle', [
      ['schedule_token', m ? m[1] : ''], ['schedule_tz', 'Asia/Jakarta']]);
    check('C NULL id toggle pause by page token works',
      /notice=/.test(r.location) && rowByRid(rid).paused === 1,
      r.location);
    r = await post('/schedules/by-token/toggle', [
      ['schedule_token', tokenOf(rid)], ['schedule_tz', 'Asia/Jakarta']]);
    check('C NULL id toggle resume by token works',
      /notice=/.test(r.location) && rowByRid(rid).paused === 0
      && rowByRid(rid).status === 'pending', r.location);
  }
  const actionCase = async (label, idValue, action) => {
    const st = mkStream('C ' + label);
    const rid = insSch(st, { id: idValue });
    let rr;
    if (action === 'toggle') {
      rr = await post('/schedules/by-token/toggle',
        [['schedule_token', tokenOf(rid)]]);
      check('C ' + label + ' toggle by-token',
        /notice=/.test(rr.location) && rowByRid(rid).paused === 1,
        rr.location);
    } else if (action === 'cancel') {
      rr = await post('/schedules/by-token/cancel',
        [['schedule_token', tokenOf(rid)]]);
      check('C ' + label + ' cancel by-token',
        /notice=/.test(rr.location)
        && rowByRid(rid).status === 'cancelled'
        && rowByRid(rid).paused === 1, rr.location);
    } else if (action === 'delete') {
      rr = await post('/schedules/by-token/delete',
        [['schedule_token', tokenOf(rid)]]);
      check('C ' + label + ' delete by-token',
        /notice=/.test(rr.location) && !rowByRid(rid), rr.location);
    } else if (action === 'duplicate') {
      rr = await post('/schedules/by-token/duplicate',
        [['schedule_token', tokenOf(rid)]]);
      const copies = db.prepare(
        "SELECT * FROM schedules WHERE stream_id != ? AND paused=1 "
        + "AND start_at='2099-01-02T12:00:00Z'").all(st);
      check('C ' + label + ' duplicate by-token paused copy',
        /notice=/.test(rr.location) && copies.length >= 1, rr.location);
    } else if (action === 'edit') {
      rr = await editSch(rid, modal({
        schedule_type: 'once', daily_time_start: '', daily_time_stop: '',
        start_at: '2099-03-03T19:00', stop_at: '2099-03-03T21:00',
      }));
      check('C ' + label + ' edit by-token',
        /notice=/.test(rr.location)
        && rowByRid(rid).start_at === '2099-03-03T12:00:00.000Z',
        rr.location);
    }
    return { st, rid };
  };
  for (const [label, idValue] of [
    ['null', null], ['int64', 9007199254740993n],
    ['negative', -5], ['zero', 0],
  ]) {
    for (const action of ['toggle', 'edit', 'duplicate', 'cancel', 'delete']) {
      await actionCase(label + '-' + action, idValue, action);
    }
  }
  // Legacy id URL exact signed.
  {
    const st = mkStream('C legacy negative');
    const rid = insSch(st, { id: -77 });
    r = await post('/schedules/-77/toggle', []);
    check('C legacy URL negative id toggle works',
      /notice=/.test(r.location) && rowByRid(rid).paused === 1, r.location);
  }
  {
    const st = mkStream('C legacy int64');
    const rid = insSch(st, { id: 9007199254740995n });
    r = await post('/schedules/9007199254740995/toggle', []);
    check('C legacy URL int64 id toggle exact row',
      /notice=/.test(r.location) && rowByRid(rid).paused === 1, r.location);
  }
  {
    db.prepare('DELETE FROM schedules WHERE id=0').run();
    const st = mkStream('C legacy zero');
    const rid = insSch(st, { id: 0 });
    r = await post('/schedules/0/cancel', []);
    check('C legacy URL zero id cancel works',
      /notice=/.test(r.location)
      && rowByRid(rid).status === 'cancelled', r.location);
  }
  // Duplicate twins: token pins one, absent ambiguous.
  {
    const st = mkStream('C dup twins');
    const jan = insSch(st, {
      id: 777, start_at: '2099-01-10T12:00:00Z',
      stop_at: '2099-01-10T14:00:00Z',
    });
    const mar = insSch(st, {
      id: 777, start_at: '2099-03-10T12:00:00Z',
      stop_at: '2099-03-10T14:00:00Z',
    });
    r = await post('/schedules/777/delete', []);
    check('C duplicate id absent token ambiguous, both kept',
      /error=/.test(r.location) && rowByRid(jan) && rowByRid(mar),
      r.location);
    r = await post('/schedules/by-token/delete',
      [['schedule_token', tokenOf(jan)]]);
    check('C duplicate id delete by-token removes Jan only',
      /notice=/.test(r.location) && !rowByRid(jan) && !!rowByRid(mar),
      r.location);
  }
  // Junk ids never reach a handler.
  {
    const st = mkStream('C junk guard');
    const rid = insSch(st, { id: 1000 });
    for (const bad of ['1e3', '+5', '9223372036854775808', '-9223372036854775809']) {
      r = await post('/schedules/' + bad + '/toggle', []);
      check('C junk id ' + bad + ' rejected, row 1000 untouched',
        /error=/.test(r.location) && rowByRid(rid).paused === 0,
        r.location);
    }
  }

  // ================= Minor: TZ context =================
  {
    const st = mkStream('TZ token context');
    const rid = insSch(st, { ...dailyOver, date_range_start: 'sampah' });
    const before = snap(rid);
    r = await post('/schedules/by-token/edit', [
      ...modal(), ['schedule_token', tokenOf(rid, 'Asia/Makassar')],
      ['schedule_tz', 'Asia/Jakarta']]);
    check('TZ token issued in other zone rejected exact',
      /error=/.test(r.location) && snap(rid) === before, r.location);
    r = await post('/schedules/by-token/edit', [
      ...modal(), ['schedule_token', tokenOf(rid)],
      ['schedule_tz', 'Asia/Makassar']]);
    check('TZ form schedule_tz mismatch rejected exact',
      /error=/.test(r.location) && snap(rid) === before, r.location);
  }
  {
    const st = mkStream('TZ stream edit');
    r = await post('/streams/' + st + '/edit', editBody('TZ Renamed', [
      ['schedule_enabled', '1'], ['start_at', '2099-02-02T19:00'],
      ['stop_at', ''], ['schedule_token', ''],
      ['schedule_tz', 'Asia/Makassar']]));
    check('TZ stream edit stale zone rejected, nothing saved',
      /error=/.test(r.location) && nameOf(st) === 'TZ stream edit'
      && rowsOf(st).length === 0, r.location);
  }
  {
    const st = mkStream('TZ schedule create');
    r = await post('/schedules', [
      ['stream_id', String(st)], ['schedule_type', 'once'],
      ['start_at', '2099-02-02T19:00'], ['stop_at', '2099-02-02T21:00'],
      ['schedule_tz', 'Asia/Makassar']]);
    check('TZ schedule create stale zone rejected, no row',
      /error=/.test(r.location) && rowsOf(st).length === 0, r.location);
  }

  // ================= Minor: live action DB/stop failure =================
  const liveCase = async (label, action) => {
    const st = mkStream('Live ' + label);
    const rid = insSch(st, { status: 'started' });
    db.prepare("UPDATE streams SET status='running' WHERE id=?").run(st);
    db.exec('CREATE TRIGGER r23_fail_sched BEFORE UPDATE ON schedules '
      + 'WHEN OLD.stream_id=' + st
      + " BEGIN SELECT RAISE(ABORT,'forced db fail'); END");
    if (action === 'delete') {
      db.exec('DROP TRIGGER r23_fail_sched');
      db.exec('CREATE TRIGGER r23_fail_sched BEFORE DELETE ON schedules '
        + 'WHEN OLD.stream_id=' + st
        + " BEGIN SELECT RAISE(ABORT,'forced db fail'); END");
    }
    const rr = await post('/schedules/by-token/' + action,
      [['schedule_token', tokenOf(rid)]]);
    check('Live ' + label + ' DB fail: error not 500, row+stream untouched',
      rr.status === 302 && /error=/.test(rr.location)
      && rowByRid(rid).status === 'started'
      && rowByRid(rid).paused === 0
      && streamStatus(st) === 'running',
      rr.status + ' ' + rr.location);
    db.exec('DROP TRIGGER r23_fail_sched');
    const rr2 = await post('/schedules/by-token/' + action,
      [['schedule_token', tokenOf(rid)]]);
    const row = rowByRid(rid);
    check('Live ' + label + ' retry after DB fail succeeds once',
      /notice=/.test(rr2.location) && streamStatus(st) === 'idle'
      && (action === 'delete' ? !row
        : row.paused === 1 && row.status === 'cancelled'),
      rr2.location + ' ' + j(row));
  };
  await liveCase('toggle', 'toggle');
  await liveCase('cancel', 'cancel');
  await liveCase('delete', 'delete');
  // Stop failure after DB write: partial truth + cancel retry.
  {
    const st = mkStream('Live stop fail cancel');
    const rid = insSch(st, { status: 'started' });
    db.prepare("UPDATE streams SET status='running' WHERE id=?").run(st);
    db.exec('CREATE TRIGGER r23_fail_stream BEFORE UPDATE ON streams '
      + 'WHEN OLD.id=' + st
      + " BEGIN SELECT RAISE(ABORT,'forced stop fail'); END");
    r = await post('/schedules/by-token/cancel',
      [['schedule_token', tokenOf(rid)]]);
    const row = rowByRid(rid);
    check('Live stop fail cancel: partial error, row cancelled, mark set',
      /error=/.test(decodeURIComponent(r.location))
      && decodeURIComponent(r.location).includes('gagal dihentikan')
      && row.status === 'cancelled' && row.paused === 1
      && String(row.last_error || '').startsWith('Stream gagal dihentikan')
      && streamStatus(st) === 'running', r.location + ' ' + j(row));
    db.exec('DROP TRIGGER r23_fail_stream');
    r = await post('/schedules/by-token/cancel',
      [['schedule_token', tokenOf(rid)]]);
    check('Live stop fail cancel retry finishes stop, mark cleared',
      /notice=/.test(r.location) && streamStatus(st) === 'idle'
      && rowByRid(rid).last_error === null, r.location);
  }
  {
    const st = mkStream('Live stop fail delete');
    const rid = insSch(st, { status: 'started' });
    db.prepare("UPDATE streams SET status='running' WHERE id=?").run(st);
    db.exec('CREATE TRIGGER r23_fail_stream2 BEFORE UPDATE ON streams '
      + 'WHEN OLD.id=' + st
      + " BEGIN SELECT RAISE(ABORT,'forced stop fail'); END");
    r = await post('/schedules/by-token/delete',
      [['schedule_token', tokenOf(rid)]]);
    check('Live stop fail delete: partial error, row gone, stream running',
      /error=/.test(decodeURIComponent(r.location))
      && decodeURIComponent(r.location).includes('gagal dihentikan')
      && !rowByRid(rid) && streamStatus(st) === 'running', r.location);
    db.exec('DROP TRIGGER r23_fail_stream2');
    r = await post('/streams/' + st + '/stop', []);
    check('Live stop fail delete manual stop works',
      streamStatus(st) === 'idle', r.location);
  }
  {
    const st = mkStream('Live stop fail toggle');
    const rid = insSch(st, { status: 'started' });
    db.prepare("UPDATE streams SET status='running' WHERE id=?").run(st);
    db.exec('CREATE TRIGGER r23_fail_stream3 BEFORE UPDATE ON streams '
      + 'WHEN OLD.id=' + st
      + " BEGIN SELECT RAISE(ABORT,'forced stop fail'); END");
    r = await post('/schedules/by-token/toggle',
      [['schedule_token', tokenOf(rid)]]);
    check('Live stop fail toggle: partial error, paused + mark',
      /error=/.test(decodeURIComponent(r.location))
      && rowByRid(rid).paused === 1
      && String(rowByRid(rid).last_error || '')
        .startsWith('Stream gagal dihentikan'), r.location);
    db.exec('DROP TRIGGER r23_fail_stream3');
    r = await post('/schedules/by-token/toggle',
      [['schedule_token', tokenOf(rid)]]);
    check('Live stop fail toggle resume blocked while stream running',
      /error=/.test(r.location) && rowByRid(rid).paused === 1, r.location);
    await post('/streams/' + st + '/stop', []);
    r = await post('/schedules/by-token/toggle',
      [['schedule_token', tokenOf(rid)]]);
    check('Live stop fail toggle resume after manual stop works',
      /notice=/.test(r.location) && rowByRid(rid).paused === 0, r.location);
  }
  // ---- audit lanjutan ronde 23 ----
  {
    const st = mkStream('Bx repeat space tokens');
    const rid = insSch(st, {
      schedule_type: 'days', daily_time_start: '19:00',
      daily_time_stop: '21:00', repeat_days: '1, 3',
    });
    const before = snap(rid);
    let rr = await editSch(rid, modal({
      schedule_type: 'days', repeat_days: '1',
    }));
    check('Bx repeat space tokens unchanged exact',
      /notice=/.test(rr.location) && snap(rid) === before, rr.location);
    rr = await editSch(rid, modal({
      schedule_type: 'days', repeat_days: '1', daily_time_start: '20:00',
    }));
    check('Bx repeat space tokens time change asks reselect days',
      /error=/.test(rr.location) && snap(rid) === before, rr.location);
    rr = await editSch(rid, modal({
      schedule_type: 'days', repeat_days: '1,3', daily_time_start: '20:00',
    }));
    check('Bx repeat reselect explicit fixes space tokens',
      /notice=/.test(rr.location) && rowByRid(rid).repeat_days === '1,3'
      && rowByRid(rid).daily_time_start === '20:00', rr.location);
  }
  await actionCase('textid-toggle', 'abc', 'toggle');
  {
    const st = mkStream('C blob id');
    const rid = insSch(st, { id: Buffer.from([1, 2]) });
    r = await post('/schedules/by-token/toggle',
      [['schedule_token', tokenOf(rid)]]);
    check('C blob id toggle by-token works',
      /notice=/.test(r.location) && rowByRid(rid).paused === 1, r.location);
  }
  {
    // Legacy stream row id itself int64: schedule edit/duplicate
    // resolve the stream exactly, never a rounded neighbour.
    const bigStream = 9007199254740993n;
    db.prepare('INSERT INTO streams (id, name, video_id, platform, '
      + 'rtmp_url, stream_key, status) VALUES (?,?,?,?,?,?,?)')
      .run(bigStream, 'C BigStream', V, 'custom',
        'rtmp://host.example/big', 'key-big-1111', 'idle');
    const rid = insSch(bigStream, { id: null });
    r = await editSch(rid, modal({
      schedule_type: 'once', daily_time_start: '', daily_time_stop: '',
      start_at: '2099-04-04T19:00', stop_at: '2099-04-04T21:00',
    }));
    check('C int64 stream_id schedule edit by-token works',
      /notice=/.test(r.location)
      && rowByRid(rid).start_at === '2099-04-04T12:00:00.000Z',
      r.location);
    r = await post('/schedules/by-token/duplicate',
      [['schedule_token', tokenOf(rid)]]);
    check('C int64 stream_id schedule duplicate by-token works',
      /notice=/.test(r.location), r.location);
    // Clean up so later auto stream ids stay in safe range.
    db.prepare('DELETE FROM schedules WHERE stream_id > ?')
      .run(9007199254740992n);
    db.prepare('DELETE FROM streams WHERE id > ?')
      .run(9007199254740992n);
  }
  {
    const st = mkStream('Live other owner');
    const rid1 = insSch(st, { status: 'started' });
    const rid2 = insSch(st, { status: 'started' });
    db.prepare("UPDATE streams SET status='running' WHERE id=?").run(st);
    r = await post('/schedules/by-token/cancel',
      [['schedule_token', tokenOf(rid1)]]);
    check('Live cancel one of two owners does not stop stream',
      /notice=/.test(r.location) && streamStatus(st) === 'running'
      && rowByRid(rid2).status === 'started', r.location);
    r = await post('/schedules/by-token/cancel',
      [['schedule_token', tokenOf(rid2)]]);
    check('Live cancel last owner stops stream',
      /notice=/.test(r.location) && streamStatus(st) === 'idle',
      r.location);
  }
  {
    const st = mkStream('Bx edit DB fail');
    const rid = insSch(st, { ...dailyOver });
    const before = snap(rid);
    db.exec('CREATE TRIGGER r23_fail_edit BEFORE UPDATE ON schedules '
      + 'WHEN OLD.stream_id=' + st
      + " BEGIN SELECT RAISE(ABORT,'forced db fail'); END");
    r = await editSch(rid, modal({ daily_time_start: '20:00' }));
    check('Bx edit DB fail error not 500, row exact',
      r.status === 302 && /error=/.test(r.location)
      && snap(rid) === before, r.status + ' ' + r.location);
    db.exec('DROP TRIGGER r23_fail_edit');
  }

}

async function main() {
  const scenarios = {
    unit: scenarioUnit,
    healthy: scenarioHealthy,
    http: scenarioHttp,
  };
  if (SCENARIO === 'main') {
    for (const name of Object.keys(scenarios)) {
      const res = spawnSync(process.execPath, [__filename], {
        env: { ...process.env, R23_SCENARIO: name },
        encoding: 'utf8',
        timeout: 180000,
      });
      for (const line of (res.stdout || '').split('\n')) {
        if (line.trim() && !line.includes('[AwanStream]')) {
          console.log('  [' + name + '] ' + line);
        }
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
