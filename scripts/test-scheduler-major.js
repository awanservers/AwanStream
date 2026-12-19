// Regression tests: scheduler critical/major fixes.
//   node scripts/test-scheduler-major.js
// Covers: pause/delete/cancel of a LIVE schedule stops the stream, expired
// pending windows are closed/advanced (no zombies), overlap prevention
// (same stream and same RTMP url+key, incl. recurring patterns), duplicate
// created paused, resume/duplicate of a past one-time schedule rejected,
// explicit timing validation (empty start, empty fixed stop, duration
// 0/negative/>7d), real edit, invalid TZ never crashes tick/boot, and card
// times rendered in the app timezone. HTTP part runs the real app against a
// throw-away temp DB (better-sqlite3 redirected), like test-batch1.js.

const os = require('os');
const fs = require('fs');
const path = require('path');
const net = require('net');
const Module = require('module');

const ROOT = path.join(__dirname, '..');
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'awanstream-sched-major-'));
const TMP_DB = path.join(TMP_DIR, 'test.db');

const origLoad = Module._load;
Module._load = function patchedLoad(request) {
  const mod = origLoad.apply(this, arguments);
  if (request === 'better-sqlite3') {
    const Real = mod;
    function PatchedDatabase(file, opts) {
      // App DB -> temp file; unit-test DBs keep their explicit temp paths.
      const target = file && String(file).endsWith('awanstream.db') ? TMP_DB : file;
      return new Real(target, opts);
    }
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

// ---------------- unit: occurrence validation ----------------
console.log('[unit] occurrence validation (no silent defaults)');
const { computeNextOccurrence } = require('../src/scheduler/occurrence');
const { schedulesOverlap } = require('../src/scheduler/overlap');
const scheduler = require('../src/scheduler');
const Database = require('better-sqlite3');
const ref = new Date('2026-11-05T00:00:00.000Z');
const occBase = { scheduleType: 'daily', dailyTimeStart: '10:00', dailyTimeStop: '12:00', tz: 'Asia/Jakarta', refTime: ref };
check('empty daily start -> null (not 06:00)', computeNextOccurrence({ ...occBase, dailyTimeStart: '' }) === null);
check('invalid daily start 99:99 -> null', computeNextOccurrence({ ...occBase, dailyTimeStart: '99:99' }) === null);
check('invalid fixed stop -> null', computeNextOccurrence({ ...occBase, dailyTimeStop: '25:00' }) === null);
check('duration 0 -> null', computeNextOccurrence({ ...occBase, modeDuration: 'duration', durationHours: 0 }) === null);
check('duration negative -> null', computeNextOccurrence({ ...occBase, modeDuration: 'duration', durationHours: -2 }) === null);
check('duration >7d -> null', computeNextOccurrence({ ...occBase, modeDuration: 'duration', durationHours: 169 }) === null);
check('duration 168 ok', computeNextOccurrence({ ...occBase, modeDuration: 'duration', durationHours: 168 }) !== null);
check('invalid date range -> null', computeNextOccurrence({ ...occBase, dateRangeStart: '2026-02-30' }) === null);
check('invalid TZ does not throw', computeNextOccurrence({ ...occBase, tz: 'Bogus/Zone' }) !== null);

// ---------------- unit: overlap ----------------
console.log('[unit] overlap patterns');
const daily = (s, e, extra = {}) => ({
  schedule_type: 'daily', daily_time_start: s, daily_time_stop: e, mode_duration: 'fixed',
  start_at: '2026-11-05T03:00:00.000Z', stop_at: '2026-11-05T05:00:00.000Z', ...extra,
});
check('daily 10-12 vs 11-13 (stored windows apart) overlaps',
  schedulesOverlap(daily('10:00', '12:00'),
    daily('11:00', '13:00', { start_at: '2026-11-06T04:00:00.000Z', stop_at: '2026-11-06T06:00:00.000Z' }), 'Asia/Jakarta'));
check('back-to-back 10-12 vs 12-13 does not overlap',
  !schedulesOverlap(daily('10:00', '12:00'),
    daily('12:00', '13:00', { start_at: '2026-11-06T05:00:00.000Z', stop_at: '2026-11-06T06:00:00.000Z' }), 'Asia/Jakarta'));
check('overnight 23-01 vs 00:30-02 overlaps',
  schedulesOverlap(daily('23:00', '01:00'),
    daily('00:30', '02:00', { start_at: '2026-11-07T17:30:00.000Z', stop_at: '2026-11-07T19:00:00.000Z' }), 'Asia/Jakarta'));
const days = (d, s, e, extra = {}) => ({
  schedule_type: 'days', repeat_days: d, daily_time_start: s, daily_time_stop: e, mode_duration: 'fixed',
  start_at: '2027-01-04T03:00:00.000Z', stop_at: '2027-01-04T05:00:00.000Z', ...extra,
});
check('different weekdays do not overlap',
  !schedulesOverlap(days('1', '10:00', '12:00'),
    days('2', '11:00', '13:00', { start_at: '2027-01-05T04:00:00.000Z', stop_at: '2027-01-05T06:00:00.000Z' }), 'Asia/Jakarta'));
check('disjoint date ranges do not overlap',
  !schedulesOverlap(daily('10:00', '12:00', { date_range_end: '2026-12-31' }),
    daily('11:00', '13:00', { date_range_start: '2027-01-01', start_at: '2027-01-01T04:00:00.000Z', stop_at: '2027-01-01T06:00:00.000Z' }), 'Asia/Jakarta'));
check('future once inside daily window overlaps',
  schedulesOverlap({ schedule_type: 'once', start_at: '2026-12-01T04:30:00.000Z', stop_at: '2026-12-01T05:30:00.000Z' },
    daily('10:00', '12:00'), 'Asia/Jakarta'));

// ---------------- unit: scheduler tick ----------------
console.log('[unit] scheduler tick');
function unitDb() {
  const dbPath = path.join(TMP_DIR, `unit-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE streams (id INTEGER PRIMARY KEY, name TEXT, video_id INTEGER,
      platform TEXT DEFAULT 'youtube', rtmp_url TEXT DEFAULT 'rtmp://127.0.0.1/live',
      stream_key TEXT DEFAULT 'k', loop_video INTEGER DEFAULT 1,
      status TEXT DEFAULT 'idle', audio_id INTEGER);
    CREATE TABLE videos (id INTEGER PRIMARY KEY, title TEXT, filename TEXT, status TEXT DEFAULT 'ready');
    CREATE TABLE schedules (id INTEGER PRIMARY KEY, stream_id INTEGER NOT NULL,
      start_at TEXT NOT NULL, stop_at TEXT, status TEXT DEFAULT 'pending', last_error TEXT,
      schedule_type TEXT DEFAULT 'daily', daily_time_start TEXT, daily_time_stop TEXT,
      mode_duration TEXT DEFAULT 'fixed', duration_hours REAL, repeat_days TEXT,
      date_range_start TEXT, date_range_end TEXT, playlist_pattern TEXT DEFAULT 'all',
      paused INTEGER NOT NULL DEFAULT 0);
    INSERT INTO videos (id, title, filename) VALUES (1, 'V', 'v.mp4');
  `);
  return db;
}
function mockSm(db, runningIds = []) {
  const running = new Set(runningIds);
  return {
    starts: [], stops: [],
    isRunning: (id) => running.has(id),
    startStream(stream) {
      this.starts.push(stream.id); running.add(stream.id);
      db.prepare("UPDATE streams SET status='running' WHERE id=?").run(stream.id);
    },
    stopStream(id) {
      this.stops.push(id); running.delete(id);
      db.prepare("UPDATE streams SET status='idle' WHERE id=?").run(id);
    },
  };
}
{
  // Expired pending once + daily: closed/advanced, never started, no zombie.
  const db = unitDb(); const sm = mockSm(db);
  db.prepare("INSERT INTO streams (id, name, video_id) VALUES (1,'S1',1),(2,'S2',1)").run();
  db.prepare(`INSERT INTO schedules (id, stream_id, start_at, stop_at, status, schedule_type)
    VALUES (1,1,'2026-11-05T01:00:00.000Z','2026-11-05T02:00:00.000Z','pending','once')`).run();
  db.prepare(`INSERT INTO schedules (id, stream_id, start_at, stop_at, status, schedule_type, daily_time_start, daily_time_stop)
    VALUES (2,2,'2026-11-04T03:00:00.000Z','2026-11-04T05:00:00.000Z','pending','daily','10:00','12:00')`).run();
  scheduler.tick(db, sm, 'Asia/Jakarta', new Date('2026-11-05T03:00:00.000Z'));
  const r1 = db.prepare('SELECT * FROM schedules WHERE id=1').get();
  const r2 = db.prepare('SELECT * FROM schedules WHERE id=2').get();
  check('expired pending once -> done', r1.status === 'done', r1.status);
  check('expired pending daily -> advanced to future pending',
    r2.status === 'pending' && r2.start_at > '2026-11-05T03:00:00.000Z', JSON.stringify(r2));
  check('expired pending never started a stream', sm.starts.length === 0);
  db.close();
}
{
  // Busy stream (manual live): due schedule waits, does not steal; starts
  // once the stream is free inside its window.
  const db = unitDb(); const sm = mockSm(db, [1]);
  db.prepare("INSERT INTO streams (id, name, video_id, status) VALUES (1,'S1',1,'running')").run();
  db.prepare(`INSERT INTO schedules (id, stream_id, start_at, stop_at, status, schedule_type)
    VALUES (1,1,'2026-11-05T03:00:00.000Z','2026-11-05T05:00:00.000Z','pending','once')`).run();
  scheduler.tick(db, sm, 'Asia/Jakarta', new Date('2026-11-05T03:01:00.000Z'));
  let row = db.prepare('SELECT * FROM schedules WHERE id=1').get();
  check('due schedule on busy stream stays pending (no steal)', row.status === 'pending' && sm.starts.length === 0, row.status);
  sm.stopStream(1); sm.stops.length = 0;
  scheduler.tick(db, sm, 'Asia/Jakarta', new Date('2026-11-05T03:02:00.000Z'));
  row = db.prepare('SELECT * FROM schedules WHERE id=1').get();
  check('schedule starts once stream is free', row.status === 'started' && sm.starts.length === 1, row.status);
  db.close();
}
{
  // Same RTMP url+key on another stream row already started: do not start.
  const db = unitDb(); const sm = mockSm(db, [1]);
  db.prepare(`INSERT INTO streams (id, name, video_id, status, rtmp_url, stream_key)
    VALUES (1,'S1',1,'running','rtmp://x/live','samekey'),(2,'S2',1,'idle','rtmp://x/live','samekey')`).run();
  db.prepare(`INSERT INTO schedules (id, stream_id, start_at, stop_at, status, schedule_type)
    VALUES (1,1,'2026-11-05T03:00:00.000Z','2026-11-05T05:00:00.000Z','started','once'),
           (2,2,'2026-11-05T03:00:00.000Z','2026-11-05T05:00:00.000Z','pending','once')`).run();
  scheduler.tick(db, sm, 'Asia/Jakarta', new Date('2026-11-05T03:01:00.000Z'));
  const row = db.prepare('SELECT * FROM schedules WHERE id=2').get();
  check('same-key schedule does not start while twin is live', row.status === 'pending' && sm.starts.length === 0, row.status);
  db.close();
}
{
  // Paused-but-started row: tick stops the stream (safety net).
  const db = unitDb(); const sm = mockSm(db, [1]);
  db.prepare("INSERT INTO streams (id, name, video_id, status) VALUES (1,'S1',1,'running')").run();
  db.prepare(`INSERT INTO schedules (id, stream_id, start_at, stop_at, status, schedule_type, paused)
    VALUES (1,1,'2026-11-05T03:00:00.000Z','2026-11-05T05:00:00.000Z','started','once',1)`).run();
  scheduler.tick(db, sm, 'Bogus/Zone', new Date('2026-11-05T03:01:00.000Z'));
  const row = db.prepare('SELECT * FROM schedules WHERE id=1').get();
  check('paused started schedule stops stream (invalid TZ, no crash)',
    sm.stops.includes(1) && row.status === 'cancelled', JSON.stringify(row));
  let threw = false;
  try { scheduler.reconcileOnBoot(db, 'Bogus/Zone', new Date()); } catch (_) { threw = true; }
  check('reconcileOnBoot invalid TZ does not throw', !threw);
  db.close();
}

// ---------------- HTTP: real app ----------------
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)); });
    srv.on('error', reject);
  });
}

async function main() {
  const port = await freePort();
  process.env.PORT = String(port);
  process.env.SESSION_SECRET = 'test-secret-sched-major';
  process.env.NODE_ENV = 'test';
  process.env.TZ = 'Asia/Makassar'; // WITA (UTC+8): card-time assertions below
  const base = 'http://127.0.0.1:' + port;

  require(path.join(ROOT, 'app.js'));
  const { db } = require(path.join(ROOT, 'src', 'db'));
  const bcrypt = require('bcryptjs');
  check('DB handle points at temp file', path.resolve(db.name) === path.resolve(TMP_DB), db.name);

  db.prepare('INSERT INTO users (username, password_hash) VALUES (?, ?)')
    .run('tester', bcrypt.hashSync('secret123', 4));
  const V = Number(db.prepare(
    "INSERT INTO videos (title, filename, status, duration_seconds) VALUES ('Vid','v1.mp4','ready',60)"
  ).run().lastInsertRowid);

  const form = (pairs) => new URLSearchParams(pairs).toString();
  let csrfToken = '';
  const cookiesOf = (r) => r.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  async function login() {
    const page = await fetch(base + '/login', { redirect: 'manual' });
    const html = await page.text();
    csrfToken = (/name="_csrf" value="([^"]+)"/.exec(html) || [])[1] || '';
    const anonCookie = cookiesOf(page);
    const r = await fetch(base + '/login', {
      method: 'POST', redirect: 'manual',
      headers: { cookie: anonCookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: form([['username', 'tester'], ['password', 'secret123'], ['_csrf', csrfToken]]),
    });
    await r.text();
    const cookie = cookiesOf(r) || anonCookie;
    const home = await fetch(base + '/', { headers: { cookie }, redirect: 'manual' });
    const homeHtml = await home.text();
    csrfToken = (/name="csrf-token" content="([^"]+)"/.exec(homeHtml) || [])[1] || csrfToken;
    return cookie;
  }
  const get = async (p, cookie) => {
    const r = await fetch(base + p, { headers: { cookie }, redirect: 'manual' });
    return { status: r.status, text: await r.text() };
  };
  const post = async (p, pairs, cookie) => {
    const r = await fetch(base + p, {
      method: 'POST', redirect: 'manual',
      headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: form([...pairs, ['_csrf', csrfToken]]),
    });
    await r.text();
    return { status: r.status, location: decodeURIComponent(r.headers.get('location') || '') };
  };
  const cookie = await login();
  check('login works', /connect\.sid=/.test(cookie));

  const seedLive = (name) => {
    const sid = Number(db.prepare(
      `INSERT INTO streams (name, video_id, platform, rtmp_url, stream_key, loop_video, status, started_at)
       VALUES (?, ?, 'youtube', 'rtmp://x/live', ?, 1, 'running', CURRENT_TIMESTAMP)`
    ).run(name, V, 'key-' + name).lastInsertRowid);
    const stop = new Date(Date.now() + 3600 * 1000).toISOString();
    const start = new Date(Date.now() - 600 * 1000).toISOString();
    const schId = Number(db.prepare(
      `INSERT INTO schedules (stream_id, start_at, stop_at, status, schedule_type, paused)
       VALUES (?, ?, ?, 'started', 'once', 0)`
    ).run(sid, start, stop).lastInsertRowid);
    return { sid, schId };
  };
  const streamStatus = (id) => db.prepare('SELECT status FROM streams WHERE id=?').get(id).status;
  const schedRow = (id) => db.prepare('SELECT * FROM schedules WHERE id=?').get(id);

  console.log('[http] KRITIS: pause/delete/cancel saat live menghentikan stream');
  {
    const a = seedLive('LivePause');
    const r = await post(`/schedules/${a.schId}/toggle`, [], cookie);
    check('pause live -> notice stream dihentikan', /dihentikan/.test(r.location), r.location);
    check('pause live -> stream idle', streamStatus(a.sid) === 'idle');
    check('pause live -> schedule paused/cancelled',
      schedRow(a.schId).paused === 1 && schedRow(a.schId).status === 'cancelled');
  }
  {
    const b = seedLive('LiveDelete');
    const r = await post(`/schedules/${b.schId}/delete`, [], cookie);
    check('delete live -> notice stream dihentikan', /dihentikan/.test(r.location), r.location);
    check('delete live -> stream idle + row gone', streamStatus(b.sid) === 'idle' && !schedRow(b.schId));
  }
  {
    const c = seedLive('LiveCancel');
    await post(`/schedules/${c.schId}/cancel`, [], cookie);
    check('cancel live -> stream idle + cancelled',
      streamStatus(c.sid) === 'idle' && schedRow(c.schId).status === 'cancelled');
    const d = seedLive('LiveEdit');
    const r = await post(`/schedules/${d.schId}/edit`,
      [['schedule_type', 'daily'], ['daily_time_start', '10:00'], ['daily_time_stop', '12:00']], cookie);
    check('edit saat live ditolak', /error=.*sedang live/.test(r.location), r.location);
    await post(`/schedules/${d.schId}/delete`, [], cookie);
  }

  console.log('[http] validasi jam/durasi eksplisit');
  const countStreams = () => db.prepare('SELECT COUNT(*) c FROM streams').get().c;
  const badCases = [
    ['jam mulai kosong', [['schedule_type', 'daily'], ['daily_time_start', ''], ['daily_time_stop', '12:00']]],
    ['jam stop kosong mode tetap', [['schedule_type', 'daily'], ['daily_time_start', '10:00'], ['daily_time_stop', '']]],
    ['durasi 0', [['schedule_type', 'daily'], ['daily_time_start', '10:00'], ['mode_duration', 'duration'], ['duration_hours', '0']]],
    ['durasi negatif', [['schedule_type', 'daily'], ['daily_time_start', '10:00'], ['mode_duration', 'duration'], ['duration_hours', '-3']]],
    ['durasi >7 hari', [['schedule_type', 'daily'], ['daily_time_start', '10:00'], ['mode_duration', 'duration'], ['duration_hours', '200']]],
    ['durasi kosong', [['schedule_type', 'daily'], ['daily_time_start', '10:00'], ['mode_duration', 'duration'], ['duration_hours', '']]],
    ['sekali jalan lampau', [['schedule_type', 'once'], ['start_at', '2020-01-01T10:00'], ['stop_at', '2020-01-01T12:00']]],
    ['hari tertentu tanpa hari', [['schedule_type', 'days'], ['daily_time_start', '10:00'], ['daily_time_stop', '12:00'], ['repeat_days', '']]],
  ];
  for (const [label, pairs] of badCases) {
    const before = countStreams();
    const r = await post('/schedules',
      [['name', 'Bad ' + label], ['video_id', V], ['stream_key', 'bad-key-' + label], ...pairs], cookie);
    check('tolak: ' + label, /error=/.test(r.location) && countStreams() === before, r.location);
  }

  console.log('[http] overlap stream/key sama');
  const mkDaily = (name, key, start, stop) => post('/schedules', [
    ['name', name], ['video_id', V], ['stream_key', key],
    ['schedule_type', 'daily'], ['daily_time_start', start], ['daily_time_stop', stop],
  ], cookie);
  let r = await mkDaily('DailyA', 'shared-key-1', '10:00', '12:00');
  check('daily 10-12 dibuat', /notice=/.test(r.location), r.location);
  r = await mkDaily('DailyB', 'shared-key-1', '11:00', '13:00');
  check('daily 11-13 key sama ditolak bentrok', /error=.*bentrok/.test(r.location), r.location);
  r = await mkDaily('DailyC', 'shared-key-1', '12:00', '13:00');
  check('daily 12-13 key sama (back-to-back) diterima', /notice=/.test(r.location), r.location);
  const streamA = db.prepare("SELECT id FROM streams WHERE name='DailyA'").get().id;
  r = await post('/schedules', [
    ['stream_id', streamA], ['schedule_type', 'once'],
    ['start_at', '2099-01-01T11:00'], ['stop_at', '2099-01-01T11:30'],
  ], cookie);
  check('once di dalam jendela daily stream sama ditolak', /error=.*bentrok/.test(r.location), r.location);

  console.log('[http] edit sungguhan');
  const schedC = db.prepare(
    "SELECT sc.id FROM schedules sc JOIN streams st ON st.id=sc.stream_id WHERE st.name='DailyC'"
  ).get().id;
  r = await post(`/schedules/${schedC}/edit`, [
    ['schedule_type', 'daily'], ['daily_time_start', '14:00'], ['daily_time_stop', '15:00'],
    ['mode_duration', 'fixed'],
  ], cookie);
  check('edit 12-13 -> 14-15 tersimpan',
    /notice=/.test(r.location) && schedRow(schedC).daily_time_start === '14:00', r.location);
  r = await post(`/schedules/${schedC}/edit`, [
    ['schedule_type', 'daily'], ['daily_time_start', '11:00'], ['daily_time_stop', '12:30'],
    ['mode_duration', 'fixed'],
  ], cookie);
  check('edit ke slot bentrok ditolak, nilai lama utuh',
    /error=.*bentrok/.test(r.location) && schedRow(schedC).daily_time_start === '14:00', r.location);

  console.log('[http] duplicate paused + resume guard');
  const schedA = db.prepare(
    "SELECT sc.id FROM schedules sc JOIN streams st ON st.id=sc.stream_id WHERE st.name='DailyA'"
  ).get().id;
  r = await post(`/schedules/${schedA}/duplicate`, [], cookie);
  check('duplicate notice menyebut PAUSE + stream key sama',
    /PAUSE/.test(r.location) && /stream key/.test(r.location), r.location);
  const copy = db.prepare(
    "SELECT sc.* FROM schedules sc JOIN streams st ON st.id=sc.stream_id WHERE st.name='DailyA (Copy)'"
  ).get();
  check('duplicate dibuat paused/cancelled', !!copy && copy.paused === 1 && copy.status === 'cancelled',
    JSON.stringify(copy));
  r = await post(`/schedules/${copy.id}/toggle`, [], cookie);
  check('resume duplicate saat asal aktif ditolak bentrok, tetap paused',
    /error=.*bentrok/.test(r.location) && schedRow(copy.id).paused === 1, r.location);

  console.log('[http] resume/duplicate once lampau');
  const pastStream = Number(db.prepare(
    `INSERT INTO streams (name, video_id, platform, rtmp_url, stream_key, loop_video, status)
     VALUES ('PastOnce', ?, 'youtube', 'rtmp://x/live', 'past-key', 1, 'idle')`
  ).run(V).lastInsertRowid);
  const pastSched = Number(db.prepare(
    `INSERT INTO schedules (stream_id, start_at, stop_at, status, schedule_type, paused)
     VALUES (?, '2020-01-01T02:00:00.000Z', '2020-01-01T04:00:00.000Z', 'cancelled', 'once', 1)`
  ).run(pastStream).lastInsertRowid);
  r = await post(`/schedules/${pastSched}/toggle`, [], cookie);
  check('resume once lampau ditolak, tetap paused',
    /error=.*sudah lewat/.test(r.location) && schedRow(pastSched).paused === 1, r.location);
  const beforeDup = countStreams();
  r = await post(`/schedules/${pastSched}/duplicate`, [], cookie);
  check('duplicate once lampau ditolak tanpa row baru',
    /error=.*sudah lewat/.test(r.location) && countStreams() === beforeDup, r.location);

  console.log('[http] kartu TZ aplikasi + UI jujur');
  const tzStream = Number(db.prepare(
    `INSERT INTO streams (name, video_id, platform, rtmp_url, stream_key, loop_video, status)
     VALUES ('TzCard', ?, 'youtube', 'rtmp://x/live', 'tz-key', 1, 'idle')`
  ).run(V).lastInsertRowid);
  db.prepare(
    `INSERT INTO schedules (stream_id, start_at, stop_at, status, schedule_type, paused)
     VALUES (?, '2099-01-01T00:00:00.000Z', '2099-01-01T02:00:00.000Z', 'pending', 'once', 0)`
  ).run(tzStream);
  const page = await get('/schedules', cookie);
  check('GET /schedules 200', page.status === 200);
  check('kartu once memakai TZ aplikasi (WITA 08:00, bukan server 00:00)',
    page.text.includes('01 Jan 2099, 08:00'));
  check('modal edit ada + tombol edit terhubung', page.text.includes('modal-schedule-edit') && page.text.includes('js-edit-schedule'));
  check('pola cepat disabled + keterangan belum tersedia',
    /id="sch-pola-1v1a"[^>]*disabled/.test(page.text) && page.text.includes('Belum Tersedia'));
}

main()
  .catch((e) => { console.error('TEST CRASH:', e); failed++; })
  .finally(() => {
    console.log(`\nRESULT: ${passed} passed, ${failed} failed`);
    try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch (_) {}
    process.exit(failed ? 1 : 0);
  });
