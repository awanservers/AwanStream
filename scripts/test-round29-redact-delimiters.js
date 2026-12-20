// Round 29 regression tests (re-reviewer playlist/judul):
//   Minor: a raw password combining '/' + '@' + '/' leaked its
//     middle fragments (rtmp://user:pa/ss@x/y@host/live ->
//     ***@x/y@host/live) into the log writer, tailLog, the log
//     endpoint and the canonical fallback, because the
//     delimiter was bounded by the first slash after the first
//     '@'. The same family with a quote/'<'/space/control/
//     backslash/query/fragment delimiter inside the password
//     ended the token early (user:pa'ss@host -> ***'ss@host).
//     Invalid-authority credentials now take the last '@'
//     before the last slash (pa/ss@host/live/key@x keeps its
//     app/key@x; an '@' in the app segment over-redacts,
//     which is safe), credential/query tokens extend across
//     token delimiters to the '@' chunk, and every surface is
//     covered: unit redaction (delimiter matrix + combos),
//     log writer holdback (every chunk split), tailLog, the
//     log endpoint, canonical fallback, sanitized HTML, and
//     validation errors. Healthy host:port authority and an
//     '@' in the path/key are preserved, and the round 28
//     lowercase orphan mark definition does not regress.
//
//   node scripts/test-round29-redact-delimiters.js
// ISOLATION: better-sqlite3 redirected to a temp DB;
// scenarios run as child processes (db handle singleton).

const os = require('os');
const fs = require('fs');
const path = require('path');
const net = require('net');
const Module = require('module');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'awanstream-r29-'));
const TMP_DB = path.join(TMP_DIR, 'test.db');
const SCENARIO = process.env.R29_SCENARIO || 'main';
process.env.SESSION_SECRET = 'test-secret-round29';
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
const FRAGMENTS = ['pa/ss', 'ss@x', 'x/y@', "pa'ss", "'ss@", 'pa ss',
  'pa?ss', 'pa#ss', 'ss/tt', 'tt@x'];

// ---------- unit: redaction matrix + surfaces + mark ----------
function scenarioUnit() {
  const {
    redactRtmpCredentials: redact, sanitizeRtmpUrl,
    canonicalRtmpUrl: canon, assertValidRtmpUrl, sameRtmpTarget,
  } = require(path.join(ROOT, 'src', 'rtmpUrl'));

  const cases = [
    // The reported minor: '/' + '@' + '/' in the password.
    ['rtmp://user:pa/ss@x/y@host/live', 'rtmp://***@host/live'],
    ['rtmp://user:pa/ss@x/y@host/live/key@x',
      'rtmp://***@host/live/key@x'],
    // App/key '@' after the last slash is preserved.
    ['rtmp://user:pa/ss@host/live/key@x',
      'rtmp://***@host/live/key@x'],
    // No path: last '@' overall, fragments cannot survive.
    ['rtmp://user:pa/ss@x/y@host', 'rtmp://***@host'],
    // '@' in the app segment over-redacts (safe).
    ['rtmp://user:pa/ss@host/live@x', 'rtmp://***@x'],
    // '@' + '/' + '@' permutation.
    ['rtmp://user:pa@ss/tt@host/live', 'rtmp://***@host/live'],
    ['rtmp://user:pa@ss/tt@x/y@host/live/key@x',
      'rtmp://***@host/live/key@x'],
    // Quote / angle / backtick delimiters in the password.
    ["rtmp://user:pa'ss@host/live", 'rtmp://***@host/live'],
    ['rtmp://user:pa"ss@host/live', 'rtmp://***@host/live'],
    ['rtmp://user:pa<ss@host/live', 'rtmp://***@host/live'],
    ['rtmp://user:pa>ss@host/live', 'rtmp://***@host/live'],
    ['rtmp://user:pa`ss@host/live', 'rtmp://***@host/live'],
    ["Opening 'rtmp://user:pa'ss@host/live/KEY' for writing",
      "Opening 'rtmp://***@host/live/KEY' for writing"],
    // Whitespace / control / backslash delimiters.
    ['rtmp://user:pa ss@host/live', 'rtmp://***@host/live'],
    ['rtmp://user:pa\tss@host/live', 'rtmp://***@host/live'],
    ['rtmp://user:pa\nss@host/live', 'rtmp://***@host/live'],
    ['rtmp://user:pa\rss@host/live', 'rtmp://***@host/live'],
    ['rtmp://user:pa\u0001ss@host/live', 'rtmp://***@host/live'],
    ['rtmp://user:pa\u007fss@host/live', 'rtmp://***@host/live'],
    ['rtmp://user:pa\\ss@host/live', 'rtmp://***@host/live'],
    ["rtmp://user:pa\\'ss@host/live", 'rtmp://***@host/live'],
    // Query/fragment inside the password.
    ['rtmp://user:pa?ss@host/live', 'rtmp://***@host/live'],
    ['rtmp://user:pa#ss@host/live', 'rtmp://***@host/live'],
    ['rtmp://user:pa/ss@x?y@host/live', 'rtmp://***@host/live'],
    ['rtmp://user:pa?ss@x/y@host/live', 'rtmp://***@host/live'],
    // Delimiter + slash/@ combos, both orders.
    ["rtmp://user:pa'ss@x/y@host/live", 'rtmp://***@host/live'],
    ["rtmp://user:pa/ss@x'y@host/live", 'rtmp://***@host/live'],
    ["rtmp://user:pa/ss@x/y'z@host/live", 'rtmp://***@host/live'],
    ['rtmp://user:pa ss@x/y@host/live', 'rtmp://***@host/live'],
    ["rtmp://user:pa'ss\"tt@host/live", 'rtmp://***@host/live'],
    // Username-only with a delimiter.
    ["rtmp://user'name@host/live", 'rtmp://***@host/live'],
    // Fragment with no '@' at all still cannot leak.
    ["rtmp://user:pa'ss failed", 'rtmp://*** failed'],
    // Query/fragment credentials, incl. quote inside the value.
    ['rtmp://host/live?token=sekret', 'rtmp://host/live?***'],
    ["rtmp://host/live?token=se'kret@x", 'rtmp://host/live?***'],
    ['rtmp://host/live#token=sekret', 'rtmp://host/live#***'],
    ['rtmp://host/live?token=sekret, next',
      'rtmp://host/live?***, next'],
    ['rtmp://host/live?token=sekret">click',
      'rtmp://host/live?***">click'],
    // Healthy authority / path '@' preserved exactly.
    ['rtmp://host/live/key@x', 'rtmp://host/live/key@x'],
    ['rtmp://host:1935/live/key@x', 'rtmp://host:1935/live/key@x'],
    ['rtmp://[::1]:1935/live/key@x',
      'rtmp://[::1]:1935/live/key@x'],
    ["'rtmp://host/live/KEY' for writing",
      "'rtmp://host/live/KEY' for writing"],
    ['rtmp://host/live admin@example.com',
      'rtmp://host/live admin@example.com'],
    ['rtmp://user:pass@host/live admin@example.com',
      'rtmp://***@host/live admin@example.com'],
    ['rtmp://a.rtmp.youtube.com/live2',
      'rtmp://a.rtmp.youtube.com/live2'],
    ['rtmp://user:pass@host/live/key@x',
      'rtmp://***@host/live/key@x'],
    ['rtmp://user:p@ss@host/live/key@x',
      'rtmp://***@host/live/key@x'],
    // Multiple URLs, incl. punctuation-glued second scheme.
    ['rtmp://u:p@1@h1/a rtmps://u2:p@2@h2/b?token=z',
      'rtmp://***@h1/a rtmps://***@h2/b?***'],
    ['rtmp://host/live/key,rtmp://user:pass@host2/live',
      'rtmp://host/live/key,rtmp://***@host2/live'],
    // Round 28 shapes keep working.
    ['rtmp://user:p@ssw0rd@host/live/key',
      'rtmp://***@host/live/key'],
    ['rtmp://user:pa/ss@host/live', 'rtmp://***@host/live'],
    ['rtmp://user:p%40ss@host/live', 'rtmp://***@host/live'],
    ['rtmp://user:pass@host', 'rtmp://***@host'],
    ['rtmp://user:pass/live', 'rtmp://***/live'],
  ];
  for (const [input, expected] of cases) {
    check('redact ' + j(input), redact(input) === expected,
      redact(input) + ' !== ' + expected);
  }

  // Delimiter matrix: every invalidating delimiter, alone and
  // combined, in every password position — no fragment survives
  // and the real host/app/key@x is what remains.
  const delims = ['/', "'", '"', '<', '>', '`', ' ', '\t', '\n',
    '\u0001', '\\', '?', '#'];
  let matrixBad = [];
  for (const d of delims) {
    for (const u of [
      `rtmp://user:pa${d}ss@host/live/key@x`,
      `rtmp://user:pa/ss@x${d}y@host/live/key@x`,
      `rtmp://user:pa${d}ss@x/y@host/live/key@x`,
    ]) {
      if (redact(u) !== 'rtmp://***@host/live/key@x') {
        matrixBad.push(u + ' -> ' + redact(u));
      }
    }
  }
  for (const d1 of delims) {
    for (const d2 of delims) {
      const u = `rtmp://user:pa${d1}ss${d2}tt@x/y@host/live/key@x`;
      if (redact(u) !== 'rtmp://***@host/live/key@x') {
        matrixBad.push(u + ' -> ' + redact(u));
      }
    }
  }
  check('delimiter matrix + combos redact to host/live/key@x',
    matrixBad.length === 0, matrixBad.slice(0, 3).join(' | '));

  // Canonical fallback redacts identically and stays distinct
  // from the clean target; parseable userinfo drops to clean.
  for (const u of ['rtmp://user:pa/ss@x/y@host/live',
    'rtmp://user:pa ss@x/y@host/live',
    'rtmp://user:pa\tss@host/live',
    'rtmp://user:pa\\ss@x/y@host/live',
    'rtmp://user:pa?ss@x/y@host/live',
    "rtmp://user:pa/ss@x'y@host/live"]) {
    check('canonical fallback redacted, distinct ' + j(u),
      canon(u) === 'rtmp://***@host/live'
      && canon(u) !== canon('rtmp://host/live'), canon(u));
  }
  check('canonical parseable quote userinfo drops to clean',
    canon("rtmp://user:pa'ss@host/live") === canon('rtmp://host/live'));
  check('canonical healthy preserved',
    canon('rtmp://host:1935/live/key@x') === 'rtmp://host/live/key@x');
  check('sameRtmpTarget slash-fallback vs clean distinct, self same',
    !sameRtmpTarget(
      { url: 'rtmp://user:pa/ss@x/y@host/live', key: 'k' },
      { url: 'rtmp://host/live', key: 'k' })
    && sameRtmpTarget(
      { url: 'rtmp://user:pa/ss@x/y@host/live', key: 'k' },
      { url: 'rtmp://user:pa/ss@x/y@host/live', key: 'k' }));

  // Sanitize (HTML surface): no fragment in any shape.
  check('sanitize slash/@/slash is empty',
    sanitizeRtmpUrl('rtmp://user:pa/ss@x/y@host/live') === '');
  check('sanitize quote/space password is clean host',
    sanitizeRtmpUrl("rtmp://user:pa'ss@host/live")
      === 'rtmp://host/live'
    && sanitizeRtmpUrl('rtmp://user:pa ss@host/live')
      === 'rtmp://host/live');
  check('sanitize query/fragment stripped, healthy key@ kept',
    sanitizeRtmpUrl('rtmp://host/live?token=sekret#frag')
      === 'rtmp://host/live'
    && sanitizeRtmpUrl('rtmp://host:1935/live/key@foo')
      === 'rtmp://host:1935/live/key@foo');
  const { toClientStream } = require(
    path.join(ROOT, 'src', 'streamKeyMask'));
  const client = toClientStream({
    rtmp_url: 'rtmp://user:pa/ss@x/y@host/live',
    stream_rtmp_url: "rtmp://user:pa'ss@host/live",
    stream_key: 'secret-key-29',
  });
  check('toClientStream sanitizes both fields, drops key',
    client.rtmp_url === '' && client.stream_rtmp_url
      === 'rtmp://host/live' && !('stream_key' in client)
    && !FRAGMENTS.some((f) => j(client).includes(f))
    && !j(client).includes('secret-key-29'), j(client));

  // Validation errors never echo the credential.
  for (const u of ['rtmp://user:pa/ss@x/y@host/live',
    "rtmp://user:pa'ss@host/live",
    'rtmp://user:pa ss@host/live',
    'rtmp://host/live?token=sekret']) {
    let msg = '';
    try { assertValidRtmpUrl(u); } catch (e) { msg = e.message; }
    check('assert rejects without echo ' + j(u),
      !!msg && !FRAGMENTS.some((f) => msg.includes(f))
      && !msg.includes('sekret'), msg);
  }

  // Log writer + tail: credentials first, then key segment.
  const {
    redact: redactWithKey, redactRtmpTargets,
    makeRedactingStream, createLogRedactor,
  } = require(path.join(ROOT, 'src', 'stream', 'logRedactor'));
  check('redact with key blanks slash/@/slash + key',
    redactWithKey('push rtmp://user:pa/ss@x/y@host/live/KEY29 end',
      'KEY29') === 'push rtmp://***@host/live/***REDACTED*** end');
  for (const [input, expected] of [
    ['rtmp://user:pa/ss@x/y@host/live/oldkey',
      'rtmp://***@host/live/***REDACTED***'],
    ["rtmp://user:pa'ss@host/live/oldkey",
      'rtmp://***@host/live/***REDACTED***'],
    ['rtmp://user:pa ss@host/live/oldkey',
      'rtmp://***@host/live/***REDACTED***'],
    ['rtmp://host/live/key@x', 'rtmp://host/live/***REDACTED***'],
    ["Opening 'rtmp://host/live/oldkey' for writing",
      "Opening 'rtmp://host/live/***REDACTED***' for writing"],
    ['href="rtmp://host/live/oldkey">click',
      'href="rtmp://host/live/***REDACTED***">click'],
    ["rtmp://host/live/old'frag@x",
      'rtmp://host/live/***REDACTED***'],
    ['rtmp://host/live', 'rtmp://host/live'],
    ['rtmp://user:pa/ss@x/y@host/live', 'rtmp://***@host/live'],
  ]) {
    check('targets ' + j(input),
      redactRtmpTargets(input) === expected,
      redactRtmpTargets(input) + ' !== ' + expected);
  }
  const logsDir = path.join(TMP_DIR, 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  fs.writeFileSync(path.join(logsDir, 'stream-7.log'),
    'Opening rtmp://user:pa/ss@x/y@host/live/oldkey for writing\n'
    + "retry rtmp://user:pa'ss@host/live/oldkey?token=t\n"
    + 'again rtmp://user:pa ss@host/live/oldkey\n');
  const redactor = createLogRedactor({
    db: { prepare: () => ({ get: () => undefined }) }, logsDir,
  });
  const tail = redactor.tailLog(7);
  check('tailLog redacts every delimiter family + old key + token',
    !FRAGMENTS.some((f) => tail.includes(f))
    && !tail.includes('oldkey') && !tail.includes('token=t')
    && tail.includes('***@host/live/***REDACTED***'), tail);

  // Chunk splits: EVERY split position, intermediate writes
  // included, for each delimiter family; plus sampled 3-way
  // splits and byte splits through a multibyte fragment.
  const runChunks = (parts, secret) => {
    const chunks = [];
    const safe = makeRedactingStream({
      write: (t) => chunks.push(t), end: () => {}, on: () => {},
    }, secret);
    const snaps = [];
    for (const part of parts) { safe.write(part); snaps.push(chunks.join('')); }
    safe.end();
    return { snaps, out: chunks.join('') };
  };
  const samples = [
    ["Opening 'rtmp://user:pa/ss@x/y@host/live/KEY29' for writing\n",
      "Opening 'rtmp://***@host/live/***REDACTED***' for writing\n"],
    ["Opening 'rtmp://user:pa'ss@host/live/KEY29' for writing\n",
      "Opening 'rtmp://***@host/live/***REDACTED***' for writing\n"],
    ['push rtmp://user:pa ss@x/y@host/live/KEY29 done\n',
      'push rtmp://***@host/live/***REDACTED*** done\n'],
    ['push rtmp://user:pa?ss@x/y@host/live/KEY29?token=sekret done\n',
      'push rtmp://***@host/live/***REDACTED***?*** done\n'],
    ['push rtmp://user:pa\\ss@host/live/KEY29 done\n',
      'push rtmp://***@host/live/***REDACTED*** done\n'],
    ['push rtmp://host/live/KEY29 done\n',
      'push rtmp://host/live/***REDACTED*** done\n'],
  ];
  for (const [sample, expected] of samples) {
    let bad = 0;
    for (let i = 0; i <= sample.length; i++) {
      const { snaps, out } = runChunks(
        [sample.slice(0, i), sample.slice(i)], 'KEY29');
      if (out !== expected
        || snaps.some((x) => FRAGMENTS.some((f) => x.includes(f))
          || x.includes('KEY29') || x.includes('sekret'))) bad++;
    }
    check('chunk every split ' + j(sample.slice(0, 44)),
      bad === 0, 'bad splits=' + bad);
  }
  {
    const sample = samples[0][0];
    let bad = 0;
    for (let i = 0; i <= sample.length; i += 3) {
      for (let k = i; k <= sample.length; k += 5) {
        const { snaps, out } = runChunks(
          [sample.slice(0, i), sample.slice(i, k), sample.slice(k)],
          'KEY29');
        if (out !== samples[0][1]
          || snaps.some((x) => FRAGMENTS.some((f) => x.includes(f))
            || x.includes('KEY29'))) bad++;
      }
    }
    check('chunk sampled 3-way splits', bad === 0, 'bad=' + bad);
    const buf = Buffer.from(
      'push rtmp://user:pä/ss@x/y@host/live/KEY29 done\n');
    bad = 0;
    for (let i = 0; i <= buf.length; i++) {
      const { snaps, out } = runChunks(
        [buf.slice(0, i), buf.slice(i)], 'KEY29');
      if (!out.includes('***@host/live')
        || /pä|ss@x|KEY29/.test(out)
        || snaps.some((x) => /pä|ss@x|KEY29/.test(x))) bad++;
    }
    check('chunk every byte split (multibyte fragment)',
      bad === 0, 'bad=' + bad);
  }

  // Mark orphan (round 28) does not regress: one ASCII
  // case-insensitive definition in JS and SQL, lowercase
  // orphan gates while manager-running and clears when
  // proven stopped, healthy candidate starts.
  const {
    isStopFailedMarkText, hasStopFailedMark, stopFailedMarkWhere,
  } = require(path.join(ROOT, 'src', 'stopFailedMark'));
  const fakeDb = seedDb();
  fakeDb.exec('CREATE TABLE mark_probe(last_error TEXT)');
  const insProbe = fakeDb.prepare('INSERT INTO mark_probe VALUES (?)');
  const variants = [[MARK, true], [MARK_LOWER, true],
    [MARK.toUpperCase(), true], [' stream gagal dihentikan', false],
    ['Stream gagal dihentikan'.replace('k', '\u212a'), false],
    ['', false], [null, false]];
  for (const [text] of variants) insProbe.run(text);
  const sqlRows = fakeDb.prepare(
    'SELECT last_error FROM mark_probe WHERE '
    + stopFailedMarkWhere('last_error')).all()
    .map((r) => r.last_error);
  for (const [text, expected] of variants) {
    check('mark JS/SQL agree ' + j(text),
      isStopFailedMarkText(text) === expected
      && hasStopFailedMark({ last_error: text }) === expected
      && sqlRows.includes(text) === expected);
  }
  fakeDb.exec('DROP TABLE mark_probe');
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
  fakeDb.prepare('INSERT INTO streams VALUES (17,1,NULL,NULL,?,?,?)')
    .run('idle', 'rtmp://orphan29.example/live', 'key-orphan');
  const insSch = (id, streamId, over) => {
    const r = {
      status: 'pending', paused: 0, schedule_type: 'once',
      daily_time_start: null, daily_time_stop: null,
      mode_duration: 'fixed', duration_hours: null,
      repeat_days: null, date_range_start: null,
      date_range_end: null, start_at: '2026-12-20T12:00:00Z',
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
  insSch(17, 999, { status: 'cancelled', paused: 1, last_error: MARK_LOWER });
  insSch(18, 17, {});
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
  let started = tick([999]);
  check('lowercase orphan manager-running defers candidate',
    started.length === 0 && row(18).status === 'pending'
    && row(17).last_error === MARK_LOWER, started.join(','));
  started = tick([]);
  check('lowercase orphan proven stopped clears, candidate starts',
    started.includes(17) && row(17).last_error === null
    && row(18).status === 'started', started.join(','));
  fakeDb.close();
}

// ---------- http: HTML/log endpoint + orphan UI ----------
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
      .run(500000 + streamSeq * 10, name, V, url, key,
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
  let schSeq = 5000;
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
  let r;

  // Legacy slash/@/slash + quote credentials: HTML + log endpoint.
  const legacy = mkStream('Legacy slash at',
    'rtmp://user:pa/ss@x/y@host.example/live2', 'secret-key-29', 'idle');
  mkStream('Legacy quote',
    "rtmp://user:pa'ss@host.example/live2", 'secret-key-29b', 'idle');
  insSch(legacy, {});
  for (const p of ['/streams/single', '/streams', '/schedules']) {
    const page = await get(p);
    check('GET ' + p + ' no password fragment/key',
      page.status === 200
      && !FRAGMENTS.some((f) => page.html.includes(f))
      && !page.html.includes('secret-key-29'),
      'status=' + page.status);
  }
  const logPath = path.join(ROOT, 'logs', 'stream-' + legacy + '.log');
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  fs.writeFileSync(logPath,
    'Opening rtmp://user:pa/ss@x/y@host.example/live2/secret-key-29 for writing\n'
    + "retry rtmp://user:pa'ss@host.example/live2/secret-key-29?token=t\n"
    + 'again rtmp://user:pa ss@host.example/live2/secret-key-29\n');
  try {
    const log = await get('/streams/' + legacy + '/log');
    check('log endpoint redacts slash/@/slash + quote + space + key',
      log.status === 200
      && !FRAGMENTS.some((f) => log.html.includes(f))
      && !log.html.includes('secret-key-29')
      && !log.html.includes('token=t')
      && log.html.includes('***@host.example/live2'),
      log.html.slice(0, 200));
  } finally {
    try { fs.unlinkSync(logPath); } catch (_) {}
  }
  // Create with those credentials: rejected, error echoes nothing.
  for (const u of ['rtmp://user:pa/ss@x/y@host.example/live2',
    "rtmp://user:pa'ss@host.example/live2"]) {
    const before = countStreams();
    r = await post('/streams', [
      ['name', 'Bad cred new'], ['video_id', String(V)],
      ['platform', 'custom'], ['rtmp_url', u],
      ['stream_key', 'key-new-29'],
    ]);
    check('create credential URL rejected, no echo, no insert ' + j(u),
      /error=/.test(r.location)
      && !FRAGMENTS.some((f) => r.decoded.includes(f))
      && countStreams() === before, r.decoded);
  }

  // Lowercase orphan still lists with warning + retry, healthy
  // create is allowed over it, retry-stop clears it.
  const ridOrphan = insSch(987650, {
    status: 'cancelled', paused: 1, last_error: MARK_LOWER,
  });
  {
    const { status, html } = await get('/schedules');
    check('lowercase orphan lists with warning + retry button',
      status === 200
      && (html.match(/\(orphan\)/g) || []).length === 1
      && html.includes('Coba Hentikan Lagi')
      && html.includes(tokenOf(ridOrphan)), 'status=' + status);
  }
  {
    const beforeS = countSchedules();
    r = await post('/schedules', [
      ['name', 'Healthy after orphan'], ['video_id', String(V)],
      ['platform', 'custom'],
      ['rtmp_url', 'rtmp://healthy29.example/live'],
      ['stream_key', 'key-healthy-29'], ...dailyAt('19'),
    ]);
    check('healthy create allowed over proven-stopped orphan',
      /notice=/.test(r.location) && countSchedules() === beforeS + 1,
      r.decoded);
  }
  r = await post('/schedules/by-token/cancel',
    [['schedule_token', tokenOf(ridOrphan)]]);
  check('lowercase orphan retry-stop clears mark',
    /notice=/.test(r.location), r.decoded);
}

async function main() {
  if (SCENARIO === 'unit') scenarioUnit();
  else if (SCENARIO === 'http') await scenarioHttp();
  else {
    for (const sc of ['unit', 'http']) {
      console.log('== scenario ' + sc + ' ==');
      const res = spawnSync(process.execPath, [__filename], {
        env: { ...process.env, R29_SCENARIO: sc },
        stdio: 'inherit',
      });
      if (res.status !== 0) process.exit(res.status || 1);
    }
    return;
  }
  console.log('round29 ' + SCENARIO + ': ' + passed + ' passed, '
    + failed + ' failed');
  try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch (_) {}
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
