// Round 28 regression tests (re-reviewer playlist/judul):
//   Minor 1: redactRtmpCredentials stopped at the FIRST '@',
//     so a raw '@' in the password (user:p@ssw0rd@host)
//     leaked the rest into logs. The delimiter is now the
//     last '@' before the path slash; a raw '/' in the
//     password (unparseable legacy fallback user:pa/ss@host)
//     redacts the same way in logs and in the canonical
//     fallback, percent-encoded credentials redact like raw
//     ones, and an '@' in the path/key or a healthy
//     host:port authority is preserved. Every surface is
//     covered: unit redaction, log writer (incl. a URL split
//     across chunks), tailLog, the log endpoint, sanitized
//     HTML, and validation errors (never echo the password).
//   Minor 2: the stop-failed mark definition drifted — SQL
//     LIKE is ASCII case-insensitive, JS startsWith exact —
//     so a lowercase legacy orphan mark listed without a
//     warning/retry button while the gate still held. One
//     ASCII case-insensitive prefix definition now serves
//     the gate query, orphan list, scheduler preserve/clear,
//     every handler, and the UI annotation; a lowercase mark
//     shows retry, gates while live, and clears when proven
//     stopped. A Unicode lookalike is a mark nowhere.
//
//   node scripts/test-round28-redact-orphan-case.js
// ISOLATION: better-sqlite3 redirected to a temp DB;
// scenarios run as child processes (db handle singleton).

const os = require('os');
const fs = require('fs');
const path = require('path');
const net = require('net');
const Module = require('module');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'awanstream-r28-'));
const TMP_DB = path.join(TMP_DIR, 'test.db');
const SCENARIO = process.env.R28_SCENARIO || 'main';
process.env.SESSION_SECRET = 'test-secret-round28';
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
const MARK_LOWER = MARK.toLowerCase();

// ---------- unit: redaction + mark definition + scheduler ----------
function scenarioUnit() {
  const {
    redactRtmpCredentials: redact, sanitizeRtmpUrl,
    canonicalRtmpUrl: canon, assertValidRtmpUrl,
  } = require(path.join(ROOT, 'src', 'rtmpUrl'));

  const cases = [
    // Raw '@' in password: greedy to last '@' before slash.
    ['rtmp://user:p@ssw0rd@host/live/key', 'rtmp://***@host/live/key'],
    ['rtmp://user:p@ss@w0rd@host/live', 'rtmp://***@host/live'],
    ['Opening rtmp://user:p@ssw0rd@host/live for writing',
      'Opening rtmp://***@host/live for writing'],
    ['RTMP://USER:P@SS@HOST/LIVE', 'RTMP://***@HOST/LIVE'],
    // Raw '/' in password (legacy fallback): same redaction,
    // host + real path preserved, '@' in key segment kept.
    ['rtmp://user:pa/ss@host/live', 'rtmp://***@host/live'],
    ['rtmp://user:pa/ss/tt@host/live/key@x',
      'rtmp://***@host/live/key@x'],
    // Percent-encoded credentials redact like raw ones.
    ['rtmp://user:p%40ss@host/live', 'rtmp://***@host/live'],
    ['rtmp://user:p%2Fss@host/live', 'rtmp://***@host/live'],
    ['rtmp://us%40er:p%40ss%2Fx@host/live', 'rtmp://***@host/live'],
    // '@' in path/key is not userinfo: preserved.
    ['rtmp://user:pass@host/live/key@foo',
      'rtmp://***@host/live/key@foo'],
    ['rtmp://host/live/key@foo', 'rtmp://host/live/key@foo'],
    // Healthy host:port / IPv6 authority untouched.
    ['rtmp://host:1935/live/key@foo', 'rtmp://host:1935/live/key@foo'],
    ['rtmp://[::1]:1935/live/key@foo',
      'rtmp://[::1]:1935/live/key@foo'],
    ['rtmp://user:pass@[::1]:1935/live', 'rtmp://***@[::1]:1935/live'],
    // Query/fragment credentials blanked.
    ['rtmp://user:p@ss@host/live?token=t@x',
      'rtmp://***@host/live?***'],
    ['rtmp://host/live#token=t', 'rtmp://host/live#***'],
    // No delimiter / no path garbage still cannot leak.
    ['rtmp://user:pass@host', 'rtmp://***@host'],
    ['rtmp://user:pass/live', 'rtmp://***/live'],
    // Multiple URLs in one log line.
    ['rtmp://u:p@1@h1/a rtmps://u2:p@2@h2/b?token=z',
      'rtmp://***@h1/a rtmps://***@h2/b?***'],
    // Healthy URL unchanged.
    ['rtmp://a.rtmp.youtube.com/live2',
      'rtmp://a.rtmp.youtube.com/live2'],
  ];
  for (const [input, expected] of cases) {
    check('redact ' + input, redact(input) === expected,
      redact(input) + ' !== ' + expected);
  }

  // Sanitize (HTML surface): URL parser already takes the
  // last '@'; slash-password garbage renders as ''.
  check('sanitize raw-@ password',
    sanitizeRtmpUrl('rtmp://user:p@ssw0rd@host/live')
      === 'rtmp://host/live');
  check('sanitize slash password is empty',
    sanitizeRtmpUrl('rtmp://user:pa/ss@host/live') === '');
  check('sanitize percent + query + fragment',
    sanitizeRtmpUrl('rtmp://user:p%40ss@host/live?token=t#frag')
      === 'rtmp://host/live');
  check('sanitize healthy preserved',
    sanitizeRtmpUrl('rtmp://host:1935/live/key@foo')
      === 'rtmp://host:1935/live/key@foo');

  // Canonical fallback redacts identically and stays distinct
  // from the clean target (fallback semantics preserved);
  // parseable userinfo still drops to the clean endpoint.
  check('canonical slash fallback redacted, distinct from clean',
    canon('rtmp://user:pa/ss@host/live') === 'rtmp://***@host/live'
    && canon('rtmp://user:pa/ss@host/live')
      !== canon('rtmp://host/live'));
  check('canonical whitespace fallback redacted',
    !canon('rtmp://user:p@ssw0rd@ho st/live').includes('ssw0rd'));
  check('canonical raw-@ userinfo drops to clean (round 27)',
    canon('rtmp://user:p@ssw0rd@host/live')
      === canon('rtmp://host/live'));

  // Validation errors never echo the credential.
  for (const u of ['rtmp://user:p@ssw0rd@host/live',
    'rtmp://user:pa/ss@host/live',
    'rtmp://host/live?token=sekret']) {
    let msg = '';
    try { assertValidRtmpUrl(u); } catch (e) { msg = e.message; }
    check('assert rejects without echo ' + u,
      !!msg && !msg.includes('ssw0rd') && !msg.includes('pa/ss')
      && !msg.includes('sekret'), msg);
  }

  // toClientStream (HTML/JSON surface).
  const { toClientStream } = require(
    path.join(ROOT, 'src', 'streamKeyMask'));
  const client = toClientStream({
    rtmp_url: 'rtmp://user:p@ssw0rd@host/live',
    stream_rtmp_url: 'rtmp://user:pa/ss@host/live',
    stream_key: 'secret-key-28',
  });
  check('toClientStream sanitizes both URL fields, drops key',
    client.rtmp_url === 'rtmp://host/live'
    && client.stream_rtmp_url === ''
    && !('stream_key' in client)
    && !j(client).includes('ssw0rd')
    && !j(client).includes('secret-key-28'), j(client));

  // Log writer: redact() with the stream key, tailLog over
  // old log lines, and a URL split across chunk boundaries.
  const {
    redact: redactWithKey, makeRedactingStream, createLogRedactor,
  } = require(path.join(ROOT, 'src', 'stream', 'logRedactor'));
  check('redact with key blanks raw-@ password + key',
    redactWithKey('push rtmp://user:p@ssw0rd@host/live/KEY28 end',
      'KEY28') === 'push rtmp://***@host/live/***REDACTED*** end');
  const logsDir = path.join(TMP_DIR, 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  fs.writeFileSync(path.join(logsDir, 'stream-7.log'),
    'Opening rtmp://user:p@ssw0rd@host/live/oldkey for writing\n'
    + 'retry rtmp://user:pa/ss@host/live/oldkey?token=t\n');
  const redactor = createLogRedactor({
    db: { prepare: () => ({ get: () => undefined }) }, logsDir,
  });
  const tail = redactor.tailLog(7);
  check('tailLog redacts raw-@ + slash + query + old key',
    !tail.includes('ssw0rd') && !tail.includes('pa/ss')
    && !tail.includes('oldkey') && !tail.includes('token=t')
    && tail.includes('***@host/live'), tail);
  const collect = () => {
    const chunks = [];
    return {
      chunks,
      stream: {
        write: (t) => chunks.push(t),
        end: () => {}, on: () => {},
      },
    };
  };
  for (const [label, parts] of [
    ['split inside password',
      ['Opening rtmp://user:p@ss', 'w0rd@host/live/KEY28 done\n']],
    ['split inside scheme',
      ['Opening rt', 'mp://user:p@ssw0rd@host/live done\n']],
    ['split before delimiter',
      ['Opening rtmp://user:p@ssw0rd', '@host/live done\n']],
  ]) {
    const c = collect();
    const safe = makeRedactingStream(c.stream, 'KEY28');
    for (const part of parts) safe.write(part);
    safe.end();
    const out = c.chunks.join('');
    check('log writer ' + label + ' never leaks',
      !out.includes('ssw0rd') && !out.includes('KEY28')
      && out.includes('***@host/live'), out);
  }

  // Mark definition: JS and SQL agree on every variant.
  const {
    isStopFailedMarkText, hasStopFailedMark, stopFailedMarkWhere,
  } = require(path.join(ROOT, 'src', 'stopFailedMark'));
  const variants = [
    [MARK, true], [MARK_LOWER, true],
    [MARK.toUpperCase(), true],
    ['StReAm GaGaL DiHeNtIkAn x', true],
    ['Stream gagal dihentikan', true],
    [' stream gagal dihentikan', false],
    ['Stream gagal dihentika', false],
    ['Stream gagal dihentikan'.replace('k', '\u212a'), false],
    ['Stream%gagal dihentikan', false],
    ['', false], [null, false], [42, false],
  ];
  const fakeDb = seedDb();
  fakeDb.exec('CREATE TABLE mark_probe(last_error TEXT)');
  const insProbe = fakeDb.prepare(
    'INSERT INTO mark_probe VALUES (?)');
  for (const [text] of variants) insProbe.run(text);
  const sqlRows = fakeDb.prepare(
    'SELECT last_error FROM mark_probe WHERE '
    + stopFailedMarkWhere('last_error')).all()
    .map((r) => r.last_error);
  for (const [text, expected] of variants) {
    check('mark JS/SQL agree ' + j(text),
      isStopFailedMarkText(text) === expected
      && hasStopFailedMark({ last_error: text }) === expected
      && sqlRows.includes(text) === expected,
      'js=' + isStopFailedMarkText(text)
      + ' sql=' + sqlRows.includes(text));
  }
  fakeDb.exec('DROP TABLE mark_probe');

  // Scheduler: lowercase orphan gates while manager-running,
  // clears when proven stopped, healthy candidate starts;
  // a Unicode lookalike gates nothing; reconcile preserves
  // a lowercase mark instead of overwriting it.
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
  const tick = (runningIds) => {
    const started = [];
    const orig = console.error;
    console.error = () => {};
    try {
      scheduler.tick(fakeDb, {
        isRunning: (id) => runningIds.includes(id),
        startStream: (s) => started.push(s.id),
        stopStream: () => {},
      }, 'UTC', new Date('2026-12-20T12:30:00Z'));
    } finally { console.error = orig; }
    return started;
  };
  const wipe = () => fakeDb.exec(
    'DELETE FROM schedules; DELETE FROM streams');

  insStream(17, 'idle', 'rtmp://orphan-cand.example/live', 'key-orphan');
  insSch(17, 999, { status: 'cancelled', paused: 1, last_error: MARK_LOWER });
  insSch(18, 17, {});
  let started = tick([999]);
  check('lowercase orphan manager-running defers candidate',
    started.length === 0 && row(18).status === 'pending'
    && row(17).last_error === MARK_LOWER,
    started.join(',') + ' ' + j(row(18)));
  started = tick([]);
  check('lowercase orphan proven stopped clears, candidate starts',
    started.includes(17) && row(17).last_error === null
    && row(18).status === 'started', started.join(','));
  wipe();

  // Unicode lookalike: not a mark in gate or clear query.
  const kelvin = MARK.replace('dihentikan', 'dihenti\u212aan');
  insStream(19, 'idle', 'rtmp://free.example/live', 'key-free');
  insSch(19, 998, { status: 'cancelled', paused: 1, last_error: kelvin });
  insSch(20, 19, {});
  started = tick([998]);
  check('kelvin lookalike does not gate, healthy starts',
    started.includes(19) && row(20).status === 'started'
    && row(19).last_error === kelvin, started.join(','));
  wipe();

  // Reconcile: lowercase mark preserved, not overwritten by
  // the restart message (preserveMark SQL definition).
  insStream(21, 'running', 'rtmp://rec.example/live', 'key-rec');
  insSch(21, 21, { status: 'started', last_error: MARK_LOWER });
  const origErr = console.error;
  console.error = () => {};
  try {
    scheduler.reconcileOnBoot(fakeDb, 'UTC',
      new Date('2026-12-20T12:30:00Z'));
  } finally { console.error = origErr; }
  check('reconcile preserves lowercase mark',
    row(21).status === 'error' && row(21).last_error === MARK_LOWER,
    j(row(21)));
  wipe();

  // Healthy: no mark, pending starts.
  insStream(22, 'idle', 'rtmp://healthy.example/live', 'key-h');
  insSch(22, 22, {});
  started = tick([]);
  check('healthy pending starts, no mark invented',
    started.includes(22) && row(22).last_error === null,
    started.join(','));
  fakeDb.close();
}

// ---------- http: HTML/log endpoint + lowercase orphan UI/gate ----------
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
      .run(400000 + streamSeq * 10, name, V, url, key,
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
  let schSeq = 4000;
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
  const get = async (p) => {
    const r = await fetch(base + p,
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

  // ===== Minor 1: legacy raw-@ credential, HTML + log endpoint =====
  const legacy = mkStream('Legacy raw at',
    'rtmp://user:p@ssw0rd@host.example/live2', 'secret-key-28', 'idle');
  insSch(legacy, {});
  for (const p of ['/streams/single', '/streams', '/schedules']) {
    const page = await get(p);
    check('GET ' + p + ' no raw-@ password/key',
      page.status === 200 && !page.html.includes('ssw0rd')
      && !page.html.includes('secret-key-28'),
      'status=' + page.status);
  }
  {
    const page = await get('/streams/single');
    check('HTML shows sanitized clean URL',
      page.html.includes('rtmp://host.example/live2'));
  }
  const logPath = path.join(ROOT, 'logs', 'stream-' + legacy + '.log');
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  fs.writeFileSync(logPath,
    'Opening rtmp://user:p@ssw0rd@host.example/live2/secret-key-28 for writing\n'
    + 'retry rtmp://user:pa/ss@host.example/live2/secret-key-28?token=t\n');
  try {
    const log = await get('/streams/' + legacy + '/log');
    check('log endpoint redacts raw-@ + slash + key + token',
      log.status === 200 && !log.html.includes('ssw0rd')
      && !log.html.includes('pa/ss')
      && !log.html.includes('secret-key-28')
      && !log.html.includes('token=t')
      && log.html.includes('***@host.example/live2'),
      log.html.slice(0, 200));
  } finally {
    try { fs.unlinkSync(logPath); } catch (_) {}
  }
  // Create with raw-@ userinfo: rejected, error echoes nothing.
  {
    const before = countStreams();
    r = await post('/streams', [
      ['name', 'Raw at new'], ['video_id', String(V)],
      ['platform', 'custom'],
      ['rtmp_url', 'rtmp://user:p@ssw0rd@host.example/live2'],
      ['stream_key', 'key-new-28'],
    ]);
    check('create raw-@ URL rejected, no echo, no insert',
      /error=/.test(r.location) && !r.decoded.includes('ssw0rd')
      && countStreams() === before, r.decoded);
  }

  // ===== Minor 2: lowercase orphan lists with warning + retry =====
  const ridOrphan = insSch(987650, {
    status: 'cancelled', paused: 1, last_error: MARK_LOWER,
  });
  insSch(987651, { status: 'cancelled', paused: 1 }); // unmarked orphan
  {
    const { status, html } = await get('/schedules');
    const orphanCount = (html.match(/\(orphan\)/g) || []).length;
    check('lowercase orphan lists once with warning + retry button',
      status === 200 && orphanCount === 1
      && html.includes('Stream jadwal ini sudah tidak ada (orphan)')
      && html.includes('Coba Hentikan Lagi')
      && html.includes('data-stop-failed="1"')
      && html.includes(tokenOf(ridOrphan)),
      'status=' + status + ' orphan=' + orphanCount);
  }
  // Proven stopped (manager idle, no stream row): a healthy
  // candidate is not blocked forever by the lowercase orphan.
  {
    const beforeS = countSchedules();
    r = await post('/schedules', [
      ['name', 'Healthy after orphan'], ['video_id', String(V)],
      ['platform', 'custom'],
      ['rtmp_url', 'rtmp://healthy28.example/live'],
      ['stream_key', 'key-healthy-28'], ...dailyAt('19'),
    ]);
    check('healthy create allowed over proven-stopped lowercase orphan',
      /notice=/.test(r.location) && countSchedules() === beforeS + 1,
      r.decoded);
  }
  // Retry-stop by token clears the lowercase mark honestly.
  r = await post('/schedules/by-token/cancel',
    [['schedule_token', tokenOf(ridOrphan)]]);
  check('lowercase orphan retry-stop clears mark',
    /notice=/.test(r.location)
    && rowByRid(ridOrphan).last_error === null
    && rowByRid(ridOrphan).status === 'cancelled', r.decoded);
  {
    const { html } = await get('/schedules');
    check('cleared lowercase orphan no longer lists',
      !html.includes('Stream tidak ditemukan'));
  }

  // ===== Minor 2: lowercase mark on a live stream gates =====
  const KEY2 = 'key-lower-28';
  const marked = mkStream('Marked lower',
    'rtmp://lower.example/live2', KEY2, 'running');
  const ridMarked = insSch(marked, {
    status: 'cancelled', paused: 1, last_error: MARK_LOWER,
  });
  {
    const { html } = await get('/schedules');
    check('lowercase marked live schedule shows warning + retry',
      html.includes('Marked lower')
      && html.includes('Coba Hentikan Lagi')
      && html.includes('data-stop-failed="1"'));
  }
  // Create clean twin same url+key: gate holds (SQL definition).
  {
    const beforeSt = countStreams(); const beforeS = countSchedules();
    r = await post('/schedules', [
      ['name', 'Lower twin'], ['video_id', String(V)],
      ['platform', 'custom'],
      ['rtmp_url', 'rtmp://LOWER.example.:1935/live2'],
      ['stream_key', KEY2], ...dailyAt('20'),
    ]);
    check('create twin over lowercase mark rejected, no insert',
      markedMsg(r) && countStreams() === beforeSt
      && countSchedules() === beforeS
      && rowByRid(ridMarked).last_error === MARK_LOWER, r.decoded);
  }
  // Handler checks: duplicate + resume of the marked row itself.
  {
    const beforeS = countSchedules();
    r = await post('/schedules/by-token/duplicate',
      [['schedule_token', tokenOf(ridMarked)]]);
    check('duplicate lowercase marked row rejected',
      /error=/.test(r.location) && countSchedules() === beforeS
      && rowByRid(ridMarked).last_error === MARK_LOWER, r.decoded);
    r = await post('/schedules/by-token/toggle',
      [['schedule_token', tokenOf(ridMarked)],
        ['schedule_tz', 'Asia/Jakarta']]);
    check('resume lowercase marked row rejected, still paused',
      /error=/.test(r.location)
      && rowByRid(ridMarked).paused === 1
      && rowByRid(ridMarked).last_error === MARK_LOWER, r.decoded);
  }
  // Edit-stream pending-schedule check (streams route handler):
  // disabling the schedule of a stream whose pending row
  // carries a lowercase mark must not delete the mark.
  const pendingStream = mkStream('Pending lower',
    'rtmp://pending28.example/live', 'key-pending-28', 'running');
  const ridPending = insSch(pendingStream, { last_error: MARK_LOWER });
  r = await post('/streams/' + pendingStream + '/edit', [
    ['name', 'Pending lower'], ['video_id', String(V)],
    ['platform', 'custom'],
    ['rtmp_url', 'rtmp://pending28.example/live'],
    ['schedule_enabled', '0'],
  ]);
  check('edit-stream schedule delete over lowercase mark rejected',
    /error=/.test(r.location)
    && r.decoded.includes('gagal dihentikan')
    && rowByRid(ridPending).last_error === MARK_LOWER, r.decoded);
  // Proven stopped: retry clears, then healthy paths open.
  db.prepare("UPDATE streams SET status='idle' WHERE id=?").run(marked);
  r = await post('/schedules/by-token/cancel',
    [['schedule_token', tokenOf(ridMarked)]]);
  check('lowercase marked retry-stop clears when proven stopped',
    /notice=/.test(r.location)
    && rowByRid(ridMarked).last_error === null, r.decoded);
  {
    const beforeS = countSchedules();
    r = await post('/schedules', [
      ['name', 'Lower twin healthy'], ['video_id', String(V)],
      ['platform', 'custom'],
      ['rtmp_url', 'rtmp://lower.example/live2'],
      ['stream_key', KEY2], ...dailyAt('21'),
    ]);
    check('healthy twin create allowed after lowercase mark cleared',
      /notice=/.test(r.location) && countSchedules() === beforeS + 1,
      r.decoded);
  }
}

async function main() {
  if (SCENARIO === 'unit') scenarioUnit();
  else if (SCENARIO === 'http') await scenarioHttp();
  else {
    for (const sc of ['unit', 'http']) {
      console.log('== scenario ' + sc + ' ==');
      const res = spawnSync(process.execPath, [__filename], {
        env: { ...process.env, R28_SCENARIO: sc },
        stdio: 'inherit',
      });
      if (res.status !== 0) process.exit(res.status || 1);
    }
    return;
  }
  console.log('round28 ' + SCENARIO + ': ' + passed + ' passed, '
    + failed + ' failed');
  try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch (_) {}
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
