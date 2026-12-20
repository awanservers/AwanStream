// Round 21 regression tests (re-reviewer playlist/judul):
//   Mayor: started schedule with garbage start_at but valid
//     past stop_at was never stopped (combined-times gate);
//     garbage stop_at blocked recurring missed/error advance
//     (zombie pending/error). Gates are per-decision now.
//   Minor: next schedule (Streams label/prefill, dashboard,
//     notifications) chosen lexicographically by start_at
//     text; parseDbTime normalised impossible dates and
//     dropped date-only. Epoch choice everywhere now, plus
//     Edit Stream save targets the same next row it prefilled
//     (was arbitrary .get() / delete-all-pending).
//
//   node scripts/test-round21-schedule-gates-next.js
// ISOLATION: better-sqlite3 redirected to a temp DB, seeded
// BEFORE module load; scenarios run as child processes of
// this file (R21_SCENARIO) because the db handle is a singleton.

const os = require('os');
const fs = require('fs');
const path = require('path');
const net = require('net');
const Module = require('module');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'awanstream-r21-'));
const TMP_DB = path.join(TMP_DIR, 'test.db');
const SCENARIO = process.env.R21_SCENARIO || 'main';
process.env.SESSION_SECRET = 'r21-test-secret';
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
function seedDb() {
  const Database = require('better-sqlite3');
  return new Database('ignored-redirected-to-temp');
}
function captureLogs(fn) {
  const logs = [];
  const orig = console.error;
  console.error = (...args) => { logs.push(args.map(String).join(' ')); };
  try { return { result: fn(), logs }; }
  finally { console.error = orig; }
}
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
  const calls = { started: [], stopped: [] };
  return {
    calls,
    isRunning: () => false,
    startStream: (stream) => { calls.started.push(stream.id); },
    stopStream: (id) => { calls.stopped.push(id); },
  };
}
const NOW = new Date('2026-12-20T13:00:00.000Z');
const rowsById = (fakeDb) => {
  const rows = {};
  for (const r of fakeDb.prepare(
    'SELECT id,status,start_at,stop_at,last_error,schedule_type FROM schedules').all()) {
    rows[r.id] = r;
  }
  return rows;
};

// ---------- Mayor: per-decision gates in tick ----------
function scenarioGatesTick() {
  const fakeDb = fakeSchedulerDb();
  const insStream = fakeDb.prepare('INSERT INTO streams VALUES (?,?,?,?,?,?,?)');
  for (let i = 1; i <= 20; i++) {
    insStream.run(i, i, null, null,
      [1, 2, 3, 4, 17].includes(i) ? 'running' : 'idle',
      'rtmp://x/' + i, 'key' + i);
    fakeDb.prepare('INSERT INTO videos VALUES (?,?,?)')
      .run(i, 'v' + i + '.mp4', 'ready');
  }
  const ins = fakeDb.prepare('INSERT INTO schedules(id,stream_id,status,paused,'
    + 'schedule_type,daily_time_start,start_at,stop_at) VALUES (?,?,?,?,?,?,?,?)');
  // started: garbage start, valid past stop (mayor probe + variants)
  ins.run(1, 1, 'started', 0, 'once', null, 'sampah', '2026-12-20T12:00:00Z');
  ins.run(2, 2, 'started', 0, 'daily', '20:00', 'sampah', '2026-12-20 12:00:00');
  ins.run(17, 17, 'started', 0, 'once', null, 'sampah', '2026-12-20');
  // started: garbage stop (and both garbage) — no invented stop
  ins.run(3, 3, 'started', 0, 'once', null, '2026-12-20T10:00:00Z', 'sampah');
  ins.run(4, 4, 'started', 0, 'once', null, 'sampah', 'sampah');
  // pending recurring blocked by garbage stop / garbage start / both
  ins.run(5, 5, 'pending', 0, 'daily', '20:00', '2026-12-20T19:00:00+07:00', 'sampah');
  ins.run(6, 6, 'pending', 0, 'daily', '20:00', 'sampah', '2026-12-20T23:00:00Z');
  ins.run(7, 7, 'pending', 0, 'daily', '20:00', 'sampah', 'sampah');
  // pending once: past start + garbage stop -> honest error, never run
  ins.run(8, 8, 'pending', 0, 'once', null, '2026-12-20 10:00:00', 'sampah');
  // pending once garbage start: left for manual fix
  ins.run(9, 9, 'pending', 0, 'once', null, 'sampah', '2026-12-21T10:00:00Z');
  ins.run(10, 10, 'pending', 0, 'once', null, 'sampah', 'sampah');
  // pending recurring future start + garbage stop: not yet, untouched
  ins.run(11, 11, 'pending', 0, 'daily', '20:00', '2026-12-20T21:00:00+07:00', 'sampah');
  // error recurring variants
  ins.run(12, 12, 'error', 0, 'daily', '20:00', '2026-12-20T10:00:00Z', 'sampah');
  ins.run(13, 13, 'error', 0, 'daily', '20:00', '2026-12-20T12:45:00Z', 'sampah');
  ins.run(14, 14, 'error', 0, 'daily', '20:00', 'sampah', 'sampah');
  ins.run(15, 15, 'error', 0, 'daily', '20:00', 'sampah', '2026-12-20T12:00:00Z');
  // recurring config itself garbage: honest close reason
  ins.run(18, 18, 'pending', 0, 'daily', '99:99', 'sampah', 'sampah');
  // paused pending recurring garbage: resume owns it, tick leaves it
  ins.run(19, 19, 'pending', 1, 'daily', '20:00', 'sampah', 'sampah');

  const scheduler = require(path.join(ROOT, 'src', 'scheduler'));
  const sm = mockSm();
  const first = captureLogs(() => scheduler.tick(fakeDb, sm, 'UTC', NOW));
  const rows = rowsById(fakeDb);
  const expect = {
    1: 'done', 2: 'pending', 17: 'done', 3: 'started', 4: 'started',
    5: 'pending', 6: 'pending', 7: 'pending', 8: 'error',
    9: 'pending', 10: 'pending', 11: 'pending', 12: 'pending',
    13: 'error', 14: 'pending', 15: 'pending', 18: 'done',
    19: 'pending',
  };
  for (const [id, status] of Object.entries(expect)) {
    check('tick gate schedule ' + id + ' -> ' + status,
      rows[id].status === status, JSON.stringify(rows[id]));
  }
  check('garbage-start started streams actually stopped (1,2,17)',
    [...new Set(sm.calls.stopped)].sort((a, b) => a - b).join(',')
      === '1,2,17', sm.calls.stopped.join(','));
  check('nothing started outside a provable window',
    sm.calls.started.length === 0, sm.calls.started.join(','));
  for (const id of [2, 5, 6, 7, 12, 14, 15]) {
    check('recurring ' + id + ' advanced to next occurrence 20Z',
      rows[id].start_at === '2026-12-20T20:00:00.000Z',
      rows[id].start_at);
  }
  check('future recurring garbage stop untouched',
    rows[11].start_at === '2026-12-20T21:00:00+07:00');
  check('once past+garbage stop error explains unbounded risk',
    /tidak terbaca/.test(rows[8].last_error || '')
    && /tanpa batas/.test(rows[8].last_error || ''), rows[8].last_error);
  check('broken recurring config closed with honest reason',
    /Konfigurasi jadwal berulang tidak terbaca/.test(rows[18].last_error || ''),
    rows[18].last_error);
  check('paused garbage pending untouched by tick',
    rows[19].start_at === 'sampah');

  const stoppedBefore = sm.calls.stopped.length;
  const second = captureLogs(() => scheduler.tick(fakeDb, sm, 'UTC', NOW));
  const rows2 = rowsById(fakeDb);
  check('second tick: no double stop, no re-advance, statuses stable',
    sm.calls.stopped.length === stoppedBefore
    && Object.entries(expect).every(([id, st]) => rows2[id].status === st));
  check('second tick does not re-log bad times',
    second.logs.filter((l) => l.includes('tidak terbaca sebagai waktu')).length === 0,
    second.logs.join(' | '));
  check('first tick logged bad times once per row state',
    first.logs.filter((l) => l.includes('tidak terbaca sebagai waktu')).length >= 10,
    String(first.logs.length));
  fakeDb.close();
}

// ---------- Mayor: reconcile gates ----------
function scenarioGatesReconcile() {
  const fakeDb = fakeSchedulerDb();
  const ins = fakeDb.prepare('INSERT INTO schedules(id,stream_id,status,paused,'
    + 'schedule_type,daily_time_start,start_at,stop_at) VALUES (?,?,?,?,?,?,?,?)');
  ins.run(1, 1, 'pending', 0, 'daily', '20:00', '2026-12-20T19:00:00+07:00', 'sampah');
  ins.run(2, 2, 'pending', 0, 'daily', '20:00', 'sampah', '2026-12-20T23:00:00Z');
  ins.run(3, 3, 'pending', 0, 'daily', '20:00', 'sampah', 'sampah');
  ins.run(4, 4, 'pending', 0, 'daily', '20:00', '2026-12-20T21:00:00+07:00', 'sampah');
  ins.run(5, 5, 'pending', 0, 'once', null, 'sampah', '2026-12-20T12:00:00Z');
  ins.run(6, 6, 'pending', 0, 'once', null, '2026-12-20T10:00:00Z', 'sampah');
  ins.run(7, 7, 'started', 0, 'daily', '20:00', 'sampah', '2026-12-20T12:00:00Z');
  const scheduler = require(path.join(ROOT, 'src', 'scheduler'));
  captureLogs(() => scheduler.reconcileOnBoot(fakeDb, 'UTC', NOW));
  const rows = rowsById(fakeDb);
  for (const id of [1, 2, 3, 7]) {
    check('reconcile recurring ' + id + ' advanced despite garbage time',
      rows[id].status === 'pending'
      && rows[id].start_at === '2026-12-20T20:00:00.000Z',
      JSON.stringify(rows[id]));
  }
  check('reconcile future recurring garbage stop untouched',
    rows[4].start_at === '2026-12-20T21:00:00+07:00');
  check('reconcile once garbage start + past stop done (missed)',
    rows[5].status === 'done', rows[5].status);
  check('reconcile once past start + garbage stop left for tick error',
    rows[6].status === 'pending', rows[6].status);
  fakeDb.close();
}

// ---------- Minor: next-schedule epoch choice (unit) ----------
function scenarioNextUnit() {
  const {
    parseScheduleTime, pickNextSchedule, sortByScheduleStart,
  } = require(path.join(ROOT, 'src', 'scheduleTime'));
  const pick = (rows) => (pickNextSchedule(rows) || {}).id;
  check('offset 19+07 (=12Z) beats 13Z',
    pick([{ id: 1, start_at: '2026-12-20T13:00:00Z' },
      { id: 2, start_at: '2026-12-20T19:00:00+07:00' }]) === 2);
  check('space 23:00 loses to T10:00Z',
    pick([{ id: 1, start_at: '2026-12-20 23:00:00' },
      { id: 2, start_at: '2026-12-20T10:00:00Z' }]) === 2);
  check('date-only is midnight UTC and can be next',
    pick([{ id: 1, start_at: '2026-12-20T01:00:00Z' },
      { id: 2, start_at: '2026-12-20' }]) === 2);
  check('fractional orders before whole second',
    pick([{ id: 1, start_at: '2026-12-20T10:00:01Z' },
      { id: 2, start_at: '2026-12-20T10:00:00.500Z' }]) === 2);
  check('impossible/garbage start never picked',
    pick([{ id: 1, start_at: '2026-02-30T10:00:00Z' },
      { id: 2, start_at: 'sampah' },
      { id: 3, start_at: '2027-01-01T00:00:00Z' }]) === 3);
  check('all invalid -> null, not normalised',
    pickNextSchedule([{ id: 1, start_at: '2026-02-30' }]) === null);
  check('tie start: earlier stop wins',
    pick([{ id: 1, start_at: '2026-12-20T10:00:00Z', stop_at: '2026-12-20T15:00:00Z' },
      { id: 2, start_at: '2026-12-20T10:00:00Z', stop_at: '2026-12-20T12:00:00Z' }]) === 2);
  check('tie start+stop: started before pending',
    pick([{ id: 1, start_at: '2026-12-20T10:00:00Z', status: 'pending' },
      { id: 2, start_at: '2026-12-20T10:00:00Z', status: 'started' }]) === 2);
  check('tie all: exact int64 id order, no Number collapse',
    pick([{ id: 9007199254740993n, start_at: '2026-12-20T10:00:00Z' },
      { id: 9007199254740992n, start_at: '2026-12-20T10:00:00Z' }])
      === 9007199254740992n);
  const sorted = sortByScheduleStart([
    { id: 1, start_at: 'sampah' }, { id: 2, start_at: 'juga sampah' },
    { id: 3, start_at: '2026-12-20T10:00:00Z' }]);
  check('sort invalid last, comparator never NaN',
    sorted.map((r) => r.id).join(',') === '3,1,2',
    sorted.map((r) => r.id).join(','));
  const { _parseDbTime } = require(path.join(ROOT, 'src', 'notifications'));
  check('parseDbTime Feb30 null (not normalised)',
    _parseDbTime('2026-02-30T10:00:00Z') === null
    && _parseDbTime('2026-02-30 10:00:00') === null);
  check('parseDbTime date-only midnight UTC',
    _parseDbTime('2026-12-20') === Date.UTC(2026, 11, 20));
  check('parseDbTime space/offset/fractional',
    _parseDbTime('2026-12-20 10:00:00') === Date.UTC(2026, 11, 20, 10)
    && _parseDbTime('2026-12-20T19:00:00+07:00') === Date.UTC(2026, 11, 20, 12)
    && _parseDbTime('2026-12-20T10:00:00.500') === Date.UTC(2026, 11, 20, 10, 0, 0, 500)
    && parseScheduleTime(12345) === null);
}

// ---------- Minor: HTTP label/prefill/dashboard/notifications/edit ----------
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port; srv.close(() => resolve(p));
    });
    srv.on('error', reject);
  });
}
async function scenarioHttpNext() {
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
  const mkStream = (name) => Number(db.prepare(
    'INSERT INTO streams (name, video_id, platform, rtmp_url, stream_key, status) '
    + "VALUES (?,?,'custom','rtmp://host.example/live','key-1111-2222','idle')")
    .run(name, V).lastInsertRowid);
  const A = mkStream('Stream A');
  const B = mkStream('Stream B');
  const C = mkStream('Stream C');
  const insSch = db.prepare('INSERT INTO schedules '
    + '(stream_id,start_at,stop_at,status,schedule_type,daily_time_start,paused) '
    + 'VALUES (?,?,?,?,?,?,?)');
  // A: next is offset 19+07=12Z, not 13Z / space 23:00 / Feb30
  const aLater = Number(insSch.run(A, '2099-01-02T13:00:00Z',
    '2099-01-02T15:00:00Z', 'pending', 'once', null, 0).lastInsertRowid);
  const aNext = Number(insSch.run(A, '2099-01-02T19:00:00+07:00',
    '2099-01-02T21:00:00+07:00', 'pending', 'once', null, 0).lastInsertRowid);
  insSch.run(A, '2099-02-30T10:00:00Z', null, 'pending', 'once', null, 0);
  insSch.run(A, '2099-01-02 23:00:00', null, 'pending', 'once', null, 0);
  // B: only unreadable pending
  insSch.run(B, 'sampah', 'sampah', 'pending', 'once', null, 0);
  // C: recurring next + a later once pending
  const cRec = Number(insSch.run(C, '2099-02-01T10:00:00Z',
    '2099-02-01T12:00:00Z', 'pending', 'daily', '17:00', 0).lastInsertRowid);
  const cLater = Number(insSch.run(C, '2099-03-01T10:00:00Z',
    '2099-03-01T12:00:00Z', 'pending', 'once', null, 0).lastInsertRowid);
  // history badge: space + offset recent errors count, Feb30 does not
  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString();
  const space = (ms) => iso(ms).replace('T', ' ').slice(0, 19);
  const insHist = db.prepare('INSERT INTO stream_history '
    + '(stream_name,status,started_at,stopped_at) VALUES (?,?,?,?)');
  insHist.run('H1', 'error', space(now - 3600000), space(now - 3500000));
  insHist.run('H2', 'error', iso(now - 7200000), iso(now - 7100000));
  insHist.run('H3', 'error', '2026-02-30T10:00:00Z', '2026-02-30T11:00:00Z');
  insHist.run('H4', 'error', space(now - 3 * 86400000), space(now - 3 * 86400000));

  const { getNotifications } = require(path.join(ROOT, 'src', 'notifications'));
  const notif = getNotifications();
  const schedItems = notif.items.filter((i) => i.kind === 'schedule');
  check('notifications next schedule is epoch-first (Stream A)',
    schedItems.length > 0 && schedItems[0].title === 'Jadwal: Stream A',
    JSON.stringify(notif.items));
  check('notifications badge counts space+offset recent errors only',
    notif.badge === 2, String(notif.badge));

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
  check('dashboard next schedule is Stream A at 12Z (19.00 WIB)',
    homeHtml.includes('Jadwal terdekat: Stream A')
    && homeHtml.includes('19.00'), homeHtml.slice(0, 400));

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

  const single = await get('/streams/single');
  check('streams/single Scheduled label uses epoch-next (19.00 WIB)',
    single.text.includes('Scheduled') && single.text.includes('19.00'));
  check('prefill start/stop from same next row (local 19:00-21:00)',
    single.text.includes('data-stream-start-at="2099-01-02T19:00"')
    && single.text.includes('data-stream-stop-at="2099-01-02T21:00"'));
  check('garbage-only stream labelled waktu tidak terbaca + scheduled flag',
    single.text.includes('Scheduled (waktu tidak terbaca)'));

  const schRow = (id) => db.prepare('SELECT * FROM schedules WHERE id=?').get(id);
  const editBody = (extra) => [
    ['name', 'Stream C'], ['video_id', String(V)], ['platform', 'custom'],
    ['rtmp_url', 'rtmp://host.example/live'], ...extra];
  // Unchanged prefill (17:00-19:00 WIB) must not convert recurring->once
  let r = await post('/streams/' + C + '/edit', editBody([
    ['schedule_enabled', '1'], ['start_at', '2099-02-01T17:00'],
    ['stop_at', '2099-02-01T19:00']]));
  check('edit unchanged recurring occurrence stays recurring',
    /notice=/.test(r.location) && schRow(cRec).schedule_type === 'daily',
    r.location + ' ' + JSON.stringify(schRow(cRec)));
  // Changed times update only the next row, later pending untouched
  r = await post('/streams/' + C + '/edit', editBody([
    ['schedule_enabled', '1'], ['start_at', '2099-02-02T17:00'],
    ['stop_at', '2099-02-02T19:00']]));
  check('edit changed times updates next row only',
    schRow(cRec).start_at === '2099-02-02T10:00:00.000Z'
    && schRow(cLater).start_at === '2099-03-01T10:00:00Z',
    JSON.stringify([schRow(cRec), schRow(cLater)]));
  // Uncheck deletes only that row, later pending survives
  r = await post('/streams/' + C + '/edit', editBody([]));
  check('uncheck deletes prefilled row only, later pending survives',
    !schRow(cRec) && Boolean(schRow(cLater)),
    JSON.stringify(db.prepare(
      'SELECT id FROM schedules WHERE stream_id=?').all(C)));
  check('other stream schedules untouched by C edits',
    Boolean(schRow(aNext)) && Boolean(schRow(aLater)));

  // Resume/duplicate once with garbage stop: rejected, stays paused
  const pausedId = Number(insSch.run(A, '2099-05-01T10:00:00Z',
    'sampah', 'cancelled', 'once', null, 1).lastInsertRowid);
  const streamsBefore = db.prepare('SELECT COUNT(*) c FROM streams').get().c;
  r = await post('/schedules/' + pausedId + '/toggle', []);
  check('resume once garbage stop rejected, stays paused',
    /error=/.test(decodeURIComponent(r.location))
    && schRow(pausedId).paused === 1, r.location);
  r = await post('/schedules/' + pausedId + '/duplicate', []);
  check('duplicate once garbage stop rejected, no copy made',
    /error=/.test(decodeURIComponent(r.location))
    && db.prepare('SELECT COUNT(*) c FROM streams').get().c === streamsBefore,
    r.location);
}

function scenarioHealthy() {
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
}

async function main() {
  const scenarios = {
    'gates-tick': scenarioGatesTick,
    'gates-reconcile': scenarioGatesReconcile,
    'next-unit': scenarioNextUnit,
    'http-next': scenarioHttpNext,
    healthy: scenarioHealthy,
  };
  if (SCENARIO === 'main') {
    for (const name of Object.keys(scenarios)) {
      const res = spawnSync(process.execPath, [__filename], {
        env: { ...process.env, R21_SCENARIO: name },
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
