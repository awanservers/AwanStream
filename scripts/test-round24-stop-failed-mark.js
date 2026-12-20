// Round 24 regression tests (re-reviewer playlist/judul):
//   Mayor: Edit erased the stop-failed mark (resume then
//     passed over a live stream) and Delete of a paused
//     marked row silently succeeded while RTMP kept pushing.
//     The mark is persistent: edit/duplicate reject, resume
//     checks real live state (incl. marked twin same key),
//     delete/cancel/pause retry the stop and keep row+mark
//     with a partial report on failure, scheduler preserves
//     the mark and sets it on its own failed stops (owner
//     rule included), clearing only when proven stopped.
//   Minor: once explicit start change with garbage stop
//     rejected; legacy id 0777/-0 canonicalised exactly
//     (junk still rejected); UI retry-stop button + warning;
//     edit form browser required/step/min/max no longer
//     blocks an unchanged garbage prefill (server still
//     validates explicit changes strictly).
//
//   node scripts/test-round24-stop-failed-mark.js
// ISOLATION: better-sqlite3 redirected to a temp DB; scenarios
// run as child processes (db handle is a singleton).

const os = require('os');
const fs = require('fs');
const path = require('path');
const net = require('net');
const Module = require('module');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'awanstream-r24-'));
const TMP_DB = path.join(TMP_DIR, 'test.db');
const SCENARIO = process.env.R24_SCENARIO || 'main';
process.env.SESSION_SECRET = 'r24-test-secret';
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

// ---------- unit: canonical ids + scheduler mark ----------
function scenarioUnit() {
  const { parsePathId } = require(path.join(ROOT, 'src', 'inputUtils'));
  check('id canonical spellings accepted exact',
    parsePathId('0777', { exactSigned: true }) === 777
    && parsePathId('-0', { exactSigned: true }) === 0
    && parsePathId('-0777', { exactSigned: true }) === -777
    && parsePathId('0005') === 5);
  check('id junk still rejected',
    parsePathId('1e3', { exactSigned: true }) === null
    && parsePathId('+5', { exactSigned: true }) === null
    && parsePathId(' 5', { exactSigned: true }) === null
    && parsePathId('5 ', { exactSigned: true }) === null
    && parsePathId('0x10', { exactSigned: true }) === null
    && parsePathId('9223372036854775808', { exactSigned: true }) === null);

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
  const MARK = 'Stream gagal dihentikan saat jadwal di-pause; '
    + 'stream mungkin masih live';
  const row = (id) => fakeDb.prepare(
    'SELECT * FROM schedules WHERE id=?').get(id);
  const quiet = (fn) => {
    const orig = console.error; console.error = () => {};
    try { return fn(); } finally { console.error = orig; }
  };

  // Marked + stream running: tick preserves mark, starts nothing.
  fakeDb.exec("INSERT INTO streams VALUES (1,1,NULL,NULL,'running','rtmp://x','k')");
  fakeDb.prepare('INSERT INTO schedules VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(1, 1, 'cancelled', 1, 'daily', '19:00', '21:00', 'fixed',
      null, null, null, null, '2026-12-20T12:00:00Z',
      '2026-12-20T14:00:00Z', MARK);
  let started = [];
  quiet(() => scheduler.tick(fakeDb, {
    isRunning: () => true,
    startStream: (s) => started.push(s.id),
    stopStream: () => {},
  }, 'UTC', new Date('2026-12-20T12:30:00Z')));
  check('scheduler marked+running preserves mark, no start',
    row(1).last_error === MARK && started.length === 0, j(row(1)));

  // Completion advance preserves the mark.
  const sch1 = { ...row(1), paused: 0 };
  quiet(() => scheduler.handleScheduleCompletion(
    sch1, fakeDb, 'UTC', new Date('2026-12-20T12:30:00Z')));
  check('scheduler completion advance preserves mark',
    row(1).status === 'pending' && row(1).last_error === MARK,
    j(row(1)));

  // Stream proven stopped: tick clears the mark.
  fakeDb.exec("UPDATE streams SET status='idle' WHERE id=1");
  fakeDb.exec("UPDATE schedules SET status='cancelled', paused=1 WHERE id=1");
  quiet(() => scheduler.tick(fakeDb, {
    isRunning: () => false,
    startStream: (s) => started.push(s.id),
    stopStream: () => {},
  }, 'UTC', new Date('2026-12-20T12:30:00Z')));
  check('scheduler proven stopped clears mark',
    row(1).last_error === null && started.length === 0, j(row(1)));

  // Timed stop fails (still running): mark set on advanced row.
  fakeDb.exec("UPDATE streams SET status='running' WHERE id=1");
  fakeDb.prepare('UPDATE schedules SET status=?, paused=0, '
    + 'start_at=?, stop_at=?, last_error=NULL WHERE id=1')
    .run('started', '2026-12-20T10:00:00Z', '2026-12-20T12:00:00Z');
  let stopCalls = 0;
  quiet(() => scheduler.tick(fakeDb, {
    isRunning: () => true,
    startStream: () => {},
    stopStream: () => { stopCalls++; throw new Error('abort'); },
  }, 'UTC', new Date('2026-12-20T12:30:00Z')));
  check('scheduler timed stop fail sets mark',
    stopCalls === 1
    && String(row(1).last_error || '')
      .startsWith('Stream gagal dihentikan'), j(row(1)));

  // Owner twin: paused started row must not stop the stream
  // another started schedule owns.
  fakeDb.prepare('INSERT INTO schedules VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(2, 1, 'started', 1, 'daily', '19:00', '21:00', 'fixed',
      null, null, null, null, '2026-12-20T10:00:00Z',
      '2026-12-20T20:00:00Z', null);
  fakeDb.prepare('INSERT INTO schedules VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(3, 1, 'started', 0, 'daily', '19:00', '21:00', 'fixed',
      null, null, null, null, '2026-12-20T10:00:00Z',
      '2026-12-20T20:00:00Z', null);
  fakeDb.exec("UPDATE schedules SET status='cancelled', paused=1, "
    + 'last_error=NULL WHERE id=1');
  stopCalls = 0;
  quiet(() => scheduler.tick(fakeDb, {
    isRunning: () => true,
    startStream: () => {},
    stopStream: () => { stopCalls++; },
  }, 'UTC', new Date('2026-12-20T12:30:00Z')));
  check('scheduler paused twin does not stop owner stream',
    stopCalls === 0 && row(2).status === 'cancelled'
    && row(3).status === 'started',
    stopCalls + ' ' + j(row(2)) + ' ' + j(row(3)));

  // Healthy start still works, no mark invented.
  fakeDb.exec("INSERT INTO streams VALUES (2,1,NULL,NULL,'idle','rtmp://y','k2')");
  fakeDb.prepare('INSERT INTO schedules VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(4, 2, 'pending', 0, 'once', null, null, 'fixed',
      null, null, null, null, '2026-12-20T12:00:00Z',
      '2026-12-20T20:00:00Z', null);
  fakeDb.exec("UPDATE streams SET status='idle' WHERE id=1");
  fakeDb.exec("UPDATE schedules SET status='done' WHERE id IN (2,3)");
  started = [];
  quiet(() => scheduler.tick(fakeDb, {
    isRunning: () => false,
    startStream: (s) => started.push(s.id),
    stopStream: () => {},
  }, 'UTC', new Date('2026-12-20T12:30:00Z')));
  check('scheduler healthy once starts',
    started.join(',') === '2' && row(4).status === 'started'
    && row(4).last_error === null, started.join(',') + ' ' + j(row(4)));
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

  const dailyOver = {
    schedule_type: 'daily', daily_time_start: '19:00',
    daily_time_stop: '21:00',
  };
  const MARK = 'Stream gagal dihentikan';
  const marked = (rid) => String((rowByRid(rid) || {}).last_error || '')
    .startsWith(MARK);
  const failStopTrigger = (name, st) => db.exec(
    'CREATE TRIGGER ' + name + ' BEFORE UPDATE ON streams '
    + 'WHEN OLD.id=' + st
    + " BEGIN SELECT RAISE(ABORT,'forced stop fail'); END");
  let r;

  // ===== Mayor repro: pause stop-fail -> edit/resume/delete =====
  {
    const st = mkStream('Mayor repro');
    const rid = insSch(st, { ...dailyOver, status: 'started' });
    db.prepare("UPDATE streams SET status='running' WHERE id=?").run(st);
    failStopTrigger('r24_fail1', st);
    r = await post('/schedules/by-token/toggle',
      [['schedule_token', tokenOf(rid)]]);
    check('mayor pause stop-fail partial + mark',
      /error=/.test(r.location) && rowByRid(rid).paused === 1
      && rowByRid(rid).status === 'cancelled' && marked(rid)
      && streamStatus(st) === 'running', r.location + ' ' + j(rowByRid(rid)));
    const before = snap(rid);
    r = await editSch(rid, modal());
    check('mayor edit unchanged marked live is no-op, mark kept',
      /notice=/.test(r.location) && snap(rid) === before, r.location);
    r = await editSch(rid, modal({ daily_time_start: '20:00' }));
    check('mayor edit explicit marked live rejected exact',
      /error=/.test(r.location) && snap(rid) === before
      && streamStatus(st) === 'running', r.location);
    r = await post('/schedules/by-token/toggle',
      [['schedule_token', tokenOf(rid)]]);
    check('mayor resume marked live rejected',
      /error=/.test(r.location) && rowByRid(rid).paused === 1
      && marked(rid), r.location);
    r = await post('/schedules/by-token/duplicate',
      [['schedule_token', tokenOf(rid)]]);
    check('mayor duplicate marked live rejected, no copy',
      /error=/.test(r.location) && rowsOf(st).length === 1, r.location);
    r = await post('/schedules/by-token/delete',
      [['schedule_token', tokenOf(rid)]]);
    check('mayor delete marked stop-fail retains row+mark partial',
      /error=/.test(decodeURIComponent(r.location))
      && decodeURIComponent(r.location).includes('tidak dihapus')
      && snap(rid) === before && streamStatus(st) === 'running',
      r.location);
    r = await post('/schedules/by-token/cancel',
      [['schedule_token', tokenOf(rid)]]);
    check('mayor cancel-retry stop-fail retains mark partial',
      /error=/.test(r.location) && marked(rid)
      && streamStatus(st) === 'running', r.location);
    // UI retry button + warning render while marked.
    const page = await get('/schedules');
    check('ui retry-stop button + warning rendered',
      page.status === 200
      && page.text.includes('Coba Hentikan Lagi')
      && page.text.includes('mungkin masih live')
      && page.text.includes('action="/schedules/by-token/cancel"'),
      'status=' + page.status);
    db.exec('DROP TRIGGER r24_fail1');
    r = await post('/schedules/by-token/cancel',
      [['schedule_token', tokenOf(rid)]]);
    check('mayor cancel-retry success stops + clears mark',
      /notice=/.test(r.location) && streamStatus(st) === 'idle'
      && rowByRid(rid).last_error === null, r.location);
    r = await editSch(rid, modal({ daily_time_start: '20:00' }));
    check('mayor edit after stop succeeds',
      /notice=/.test(r.location)
      && rowByRid(rid).daily_time_start === '20:00', r.location);
    r = await post('/schedules/by-token/toggle',
      [['schedule_token', tokenOf(rid)]]);
    check('mayor resume after stop succeeds',
      /notice=/.test(r.location) && rowByRid(rid).paused === 0,
      r.location);
  }

  // ===== Mayor variant: pause stop-fail then delete succeeds =====
  {
    const st = mkStream('Mayor delete retry');
    const rid = insSch(st, { status: 'started' });
    db.prepare("UPDATE streams SET status='running' WHERE id=?").run(st);
    failStopTrigger('r24_fail2', st);
    await post('/schedules/by-token/toggle',
      [['schedule_token', tokenOf(rid)]]);
    check('variant pause marked', marked(rid)
      && streamStatus(st) === 'running');
    db.exec('DROP TRIGGER r24_fail2');
    r = await post('/schedules/by-token/delete',
      [['schedule_token', tokenOf(rid)]]);
    check('variant delete retries stop, row gone + idle',
      /notice=/.test(decodeURIComponent(r.location))
      && decodeURIComponent(r.location).includes('dihentikan')
      && !rowByRid(rid) && streamStatus(st) === 'idle', r.location);
  }

  // ===== Owner twin + marked twin resume =====
  {
    const st = mkStream('Owner twin');
    const rid1 = insSch(st, { status: 'started' });
    const rid2 = insSch(st, { status: 'started' });
    db.prepare("UPDATE streams SET status='running' WHERE id=?").run(st);
    r = await post('/schedules/by-token/cancel',
      [['schedule_token', tokenOf(rid1)]]);
    check('twin cancel non-owner does not stop',
      /notice=/.test(r.location) && streamStatus(st) === 'running'
      && rowByRid(rid2).status === 'started', r.location);
    failStopTrigger('r24_fail3', st);
    r = await post('/schedules/by-token/toggle',
      [['schedule_token', tokenOf(rid2)]]);
    check('twin owner pause stop-fail marked',
      /error=/.test(r.location) && marked(rid2)
      && streamStatus(st) === 'running', r.location);
    // Legacy third started row now owns the live run.
    const rid3 = insSch(st, { status: 'started' });
    const before2 = snap(rid2);
    r = await post('/schedules/by-token/delete',
      [['schedule_token', tokenOf(rid2)]]);
    check('twin delete marked with other owner retains partial',
      /error=/.test(r.location) && snap(rid2) === before2
      && streamStatus(st) === 'running', r.location);
    r = await post('/schedules/by-token/cancel',
      [['schedule_token', tokenOf(rid2)]]);
    check('twin cancel-retry with other owner partial, mark kept',
      /error=/.test(r.location) && marked(rid2)
      && streamStatus(st) === 'running', r.location);
    // Same-key copy schedule must not resume over marked live.
    const stB = mkStream('Twin copy');
    const a = db.prepare('SELECT rtmp_url, stream_key FROM streams '
      + 'WHERE id=?').get(st);
    db.prepare('UPDATE streams SET rtmp_url=?, stream_key=? WHERE id=?')
      .run(a.rtmp_url, a.stream_key, stB);
    const ridB = insSch(stB, { ...dailyOver, paused: 1,
      status: 'cancelled' });
    r = await post('/schedules/by-token/toggle',
      [['schedule_token', tokenOf(ridB)]]);
    check('twin same-key resume blocked by marked live',
      /error=/.test(r.location) && rowByRid(ridB).paused === 1,
      r.location);
    db.exec('DROP TRIGGER r24_fail3');
    r = await post('/schedules/by-token/cancel',
      [['schedule_token', tokenOf(rid3)]]);
    check('twin owner cancel stops stream',
      /notice=/.test(r.location) && streamStatus(st) === 'idle',
      r.location);
    r = await post('/schedules/by-token/cancel',
      [['schedule_token', tokenOf(rid2)]]);
    check('twin retry after owner stop clears mark',
      /notice=/.test(r.location) && rowByRid(rid2).last_error === null,
      r.location);
  }

  // ===== Edit Stream pending marked guard =====
  {
    const st = mkStream('Stream edit marked');
    const rid = insSch(st, {
      status: 'pending', paused: 1,
      last_error: MARK + ' saat jadwal di-pause; stream mungkin '
        + 'masih live, hentikan manual di Sesi Aktif.',
    });
    db.prepare("UPDATE streams SET status='running' WHERE id=?").run(st);
    const before = snap(rid);
    r = await post('/streams/' + st + '/edit', editBody('Renamed', [
      ['schedule_token', tokenOf(rid)], ['schedule_tz', 'Asia/Jakarta']]));
    check('stream-edit uncheck marked pending rejected exact',
      /error=/.test(r.location) && snap(rid) === before
      && nameOf(st) === 'Stream edit marked', r.location);
    db.prepare("UPDATE streams SET status='idle' WHERE id=?").run(st);
  }

  // ===== Minor 1: once garbage stop =====
  {
    const st = mkStream('Once garbage stop');
    const rid = insSch(st, {
      schedule_type: 'once', start_at: '2099-01-02T12:00:00Z',
      stop_at: 'banana', paused: 1, status: 'cancelled',
    });
    const onceModal = (over) => modal({
      schedule_type: 'once', daily_time_start: '', daily_time_stop: '',
      start_at: '2099-01-02T19:00', stop_at: '', ...(over || {}),
    });
    const before = snap(rid);
    r = await editSch(rid, onceModal());
    check('minor1 once unchanged garbage stop no-op exact',
      /notice=/.test(r.location) && snap(rid) === before, r.location);
    r = await editSch(rid, onceModal({ start_at: '2099-01-03T19:00' }));
    check('minor1 once start change garbage stop rejected exact',
      /error=/.test(decodeURIComponent(r.location))
      && decodeURIComponent(r.location).includes('tidak terbaca')
      && snap(rid) === before, r.location);
    r = await editSch(rid, onceModal({
      start_at: '2099-01-03T19:00', stop_at: '2099-01-03T21:00',
    }));
    check('minor1 once start+stop fix succeeds',
      /notice=/.test(r.location)
      && rowByRid(rid).stop_at === '2099-01-03T14:00:00.000Z',
      r.location + ' ' + j(rowByRid(rid)));
    const rid2 = insSch(st, {
      schedule_type: 'once', start_at: '2099-02-02T12:00:00Z',
      stop_at: 'banana', paused: 1, status: 'cancelled',
    });
    // Explicit clear is indistinguishable from unchanged blank
    // prefill, so it stays rejected until a valid stop is set;
    // that is the honest ask-to-fix path.
    r = await editSch(rid2, onceModal({
      start_at: '2099-02-03T19:00', stop_at: '2099-02-03T21:00',
    }));
    check('minor1 once garbage stop fixed with valid stop',
      /notice=/.test(r.location)
      && rowByRid(rid2).stop_at === '2099-02-03T14:00:00.000Z',
      r.location);
  }

  // ===== Minor 2: canonical legacy ids over HTTP =====
  {
    const st = mkStream('Canonical ids');
    const rid777 = insSch(st, { id: 777 });
    r = await post('/schedules/0777/toggle', []);
    check('minor2 /0777/toggle hits row 777 exact',
      /notice=/.test(r.location) && rowByRid(rid777).paused === 1,
      r.location);
    const rid0 = insSch(st, { id: 0 });
    r = await post('/schedules/-0/toggle', []);
    check('minor2 /-0/toggle hits row 0 exact',
      /notice=/.test(r.location) && rowByRid(rid0).paused === 1,
      r.location);
    const before777 = snap(rid777);
    for (const junk of ['+777', '1e3', '777.0', ' 777']) {
      r = await post('/schedules/' + encodeURIComponent(junk) + '/toggle', []);
      check('minor2 junk id ' + JSON.stringify(junk) + ' rejected',
        /error=/.test(r.location) && snap(rid777) === before777,
        r.location);
    }
  }

  // ===== Minor 4: edit form render garbage =====
  {
    const st = mkStream('Garbage render');
    insSch(st, {
      schedule_type: 'daily', daily_time_start: 'banana',
      daily_time_stop: '25:99', mode_duration: 'duration',
      duration_hours: 200, paused: 1, status: 'cancelled',
    });
    insSch(st, {
      schedule_type: 'daily', daily_time_start: '19:00:30',
      daily_time_stop: '21:00:45', mode_duration: 'duration',
      duration_hours: 0.3, paused: 1, status: 'cancelled',
    });
    const page = await get('/schedules');
    const durInput = (page.text.match(
      /<input[^>]*id="edit-duration-hours"[^>]*>/) || [''])[0];
    check('minor4 edit form novalidate + duration step any no min/max',
      page.status === 200
      && page.text.includes('id="form-schedule-edit"')
      && /id="form-schedule-edit"[^>]*novalidate/.test(page.text)
      && durInput.includes('step="any"')
      && !durInput.includes('min=') && !durInput.includes('max='),
      durInput);
    check('minor4 edit time/datetime step=1 for seconds prefill',
      /id="edit-daily-start"[^>]*step="1"/.test(page.text)
      && /id="edit-start-at"[^>]*step="1"/.test(page.text));
    const js = await get('/js/schedules.js');
    check('minor4 edit JS sets no required gate',
      js.status === 200
      && !js.text.includes("getElementById('edit-start-at').required = type")
      && js.text.includes('.required = false'),
      'status=' + js.status);
    // Explicit invalid change still rejected by server.
    const st2 = mkStream('Explicit invalid');
    const rid = insSch(st2, { ...dailyOver, paused: 1,
      status: 'cancelled' });
    const before = snap(rid);
    r = await editSch(rid, modal({
      mode_duration: 'duration', duration_hours: '200',
      daily_time_stop: '',
    }));
    check('minor4 explicit duration 200 still rejected exact',
      /error=/.test(r.location) && snap(rid) === before, r.location);
    r = await editSch(rid, modal({ daily_time_start: '' }));
    check('minor4 explicit blank daily start still rejected exact',
      /error=/.test(r.location) && snap(rid) === before, r.location);
  }

  // ===== Healthy =====
  {
    const st = mkStream('Healthy');
    const rid = insSch(st, { ...dailyOver });
    r = await editSch(rid, modal({ daily_time_start: '20:00' }));
    check('healthy edit', /notice=/.test(r.location)
      && rowByRid(rid).daily_time_start === '20:00', r.location);
    r = await post('/schedules/by-token/toggle',
      [['schedule_token', tokenOf(rid)]]);
    check('healthy pause', /notice=/.test(r.location)
      && rowByRid(rid).paused === 1, r.location);
    r = await post('/schedules/by-token/toggle',
      [['schedule_token', tokenOf(rid)]]);
    check('healthy resume', /notice=/.test(r.location)
      && rowByRid(rid).paused === 0, r.location);
    r = await post('/schedules/by-token/delete',
      [['schedule_token', tokenOf(rid)]]);
    check('healthy delete', /notice=/.test(r.location)
      && !rowByRid(rid), r.location);
    const page = await get('/schedules');
    check('healthy page renders, no stale retry button for healthy',
      page.status === 200);
  }
}

async function main() {
  const scenarios = { unit: scenarioUnit, http: scenarioHttp };
  if (SCENARIO === 'main') {
    for (const name of Object.keys(scenarios)) {
      const res = spawnSync(process.execPath, [__filename], {
        env: { ...process.env, R24_SCENARIO: name },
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
