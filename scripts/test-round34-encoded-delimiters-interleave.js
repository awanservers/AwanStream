// Round 34 regression tests (re-reviewer playlist/judul):
//   Mayor 1: encoded credential DELIMITERS (u2%3APASS%40h3,
//   fullwidth, entity named/numeric/hex, double-percent,
//   small-colon/at lookalikes, percent-encoded fullwidth)
//   were accepted on create and leaked through canonical/
//   sanitize/redact/targets because bearing only saw a
//   literal ':'/'@' (one literal already rejected). Alt
//   colon/@ now share one grammar across assert/canonical/
//   sanitize/redact/targets/writer/holdback; an alt-colon
//   host:port stays healthy.
//   Mayor 2: a whitespace-interleaved embedded scheme glued
//   onto a non-space run (host/live/r tmp://h3/live/KEY,
//   rtmp: //, rtmp:/ /, space/tab/vtab/formfeed/NBSP in any
//   scheme position) leaked its key in targets/tail/log
//   because target matching stopped at the whitespace.
//   Standalone interleaved targets were already safe.
//   Minor: healthy embedded numeric-entity forms
//   (rtmp&#58;//h3/live) were rejected as fragment and
//   truncated by sanitize at the entity '#'; now exact.
//   Still ambiguous / out of scope, declared consistently:
//   entities without ';', triple-percent, unicode
//   lookalikes beyond the tables, beyond the 16K writer cap.
//
//   node scripts/test-round34-encoded-delimiters-interleave.js

const os = require('os');
const fs = require('fs');
const path = require('path');
const net = require('net');
const Module = require('module');

const ROOT = path.join(__dirname, '..');
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'awanstream-r34-'));
const TMP_DB = path.join(TMP_DIR, 'test.db');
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
  else {
    failed++;
    console.log('  FAIL  ' + name + (detail ? '  -> ' + detail : ''));
  }
}
const {
  assertValidRtmpUrl, sanitizeRtmpUrl: sanitize,
  redactRtmpCredentials: redact, canonicalRtmpUrl: canon,
  rtmpHoldbackLength,
} = require(path.join(ROOT, 'src', 'rtmpUrl'));
const { redactRtmpTargets, makeRedactingStream, createLogRedactor } =
  require(path.join(ROOT, 'src', 'stream', 'logRedactor'));
const rejects = (u) => {
  try { assertValidRtmpUrl(u); return false; } catch (_) { return true; }
};
const rejectMessage = (u) => {
  try { assertValidRtmpUrl(u); return ''; } catch (e) { return e.message; }
};
function runChunks(parts, secret) {
  const chunks = [];
  const safe = makeRedactingStream({
    write: (t) => chunks.push(t), end: () => {}, on: () => {},
  }, secret);
  const snaps = [];
  for (const part of parts) { safe.write(part); snaps.push(chunks.join('')); }
  safe.end();
  return { snaps, out: chunks.join('') };
}
function everySplitSafe(v, secret, needles) {
  let bad = 0;
  for (let i = 0; i <= v.length; i++) {
    const { snaps, out } = runChunks([v.slice(0, i), v.slice(i)], secret);
    if (needles.some((n) => out.includes(n)
      || snaps.some((x) => x.includes(n)))) bad++;
  }
  return bad;
}

const PASS = 'PASS34SECRET';
const KEY = 'KEY34SECRET';
// [name, user<colon>PASS<at>host] delimiter encodings.
const DELIMS = [
  ['percent', 'u2%3A' + PASS + '%40h3'],
  ['fullwidth', 'u2\uFF1A' + PASS + '\uFF20h3'],
  ['pct-fullwidth', 'u2%EF%BC%9A' + PASS + '%EF%BC%A0h3'],
  ['entity-named', 'u2&colon;' + PASS + '&commat;h3'],
  ['entity-numeric', 'u2&#58;' + PASS + '&#64;h3'],
  ['entity-hex', 'u2&#x3a;' + PASS + '&#x40;h3'],
  ['double-percent', 'u2%253A' + PASS + '%2540h3'],
  ['small-lookalike', 'u2\uFE55' + PASS + '\uFE6Bh3'],
  ['ratio-colon', 'u2\u2236' + PASS + '\uFF20h3'],
  ['modifier-colon', 'u2\uA789' + PASS + '%40h3'],
  ['pct-colon-literal-at', 'u2%3A' + PASS + '@h3'],
  ['literal-colon-pct-at', 'u2:' + PASS + '%40h3'],
  ['username-only-alt-at', 'u2%40h3'],
  ['alt-colon-no-at', 'u2%3A' + PASS],
];

// ---- Mayor 1: encoded delimiters, every surface ----
for (const [name, cred] of DELIMS) {
  const embedded = 'rtmp://host/live/rtmp://' + cred + '/live';
  const outer = 'rtmp://' + cred + '/live';
  const schemeLike = 'rtmp%3A%2F%2F' + cred + '/live';
  const nested = 'rtmp://rtmp://' + cred + '/live';
  const surfaces = [
    sanitize(embedded), canon(embedded),
    redact('x ' + embedded + ' y'),
    redactRtmpTargets('x ' + embedded + '/' + KEY + ' y'),
    sanitize(outer), canon(outer),
    redact('x ' + outer + ' y'),
    redactRtmpTargets('x ' + outer + '/' + KEY + ' y'),
    canon(schemeLike), redact('x ' + schemeLike + ' y'),
    redactRtmpTargets('x ' + schemeLike + '/' + KEY + ' y'),
    sanitize(nested), canon(nested),
    redact('x ' + nested + ' y'),
    redactRtmpTargets('x ' + nested + '/' + KEY + ' y'),
  ];
  check('encoded delimiter ' + name
    + ': assert rejects embedded+outer, error hides password',
  rejects(embedded) && rejects(outer)
    && !rejectMessage(embedded).includes(PASS)
    && !rejectMessage(outer).includes(PASS),
  embedded);
  check('encoded delimiter ' + name
    + ': sanitize/canonical/redact/targets hide password+key, canonical idempotent',
  surfaces.every((v) => !v.includes(PASS) && !v.includes(KEY))
    && canon(canon(embedded)) === canon(embedded)
    && canon(canon(outer)) === canon(outer),
  surfaces.join(' | '));
}

// Writer: every split of encoded-delimiter credentials.
for (const [name, line] of [
  ['embedded percent',
    'push rtmp://host/live/rtmp://u2%3A' + PASS + '%40h3/live/' + KEY + ' done'],
  ['outer entity',
    'push rtmp://u2&#58;' + PASS + '&#64;h3/live/' + KEY + ' done'],
  ['scheme-like double',
    'push rtmp%3A%2F%2Fu2%253A' + PASS + '%2540h3/live done'],
  ['fragment alt-at extension',
    'push rtmp://user:pa ss%40host/live done'],
]) {
  check('writer every split safe: ' + name,
    everySplitSafe(line, KEY, [PASS, KEY]) === 0);
}

// ---- Minor: healthy entity / alt-port / prose exact ----
for (const u of [
  'rtmp://host/live/rtmp&#58;//h3/live',
  'rtmp://host/live/&#114;tmp://h3/live',
  'rtmp://host/live/rtmp&#x3a;//h3/live',
  'rtmp://host/live/rtmp&colon;//h3/live',
  'rtmp://h3%3A1935/live',
  'rtmp://h3&#58;1935/live',
  'rtmp://host/live/rtmp://h3%3A1935/live',
  'rtmp://host/live/rtmp://h3&#58;1935/live',
  'rtmp://host/live/rtmp://[::1]%3A1935/live',
  'rtmp://host/live/foo%40bar',
  'rtmp://host/live/rtmp://h3/live/foo%40bar',
]) {
  check('healthy exact ' + u,
    !rejects(u) && sanitize(u) === u && redact(u) === u
      && canon(canon(u)) === canon(u) && !canon(u).includes(PASS),
    'san=' + sanitize(u) + ' can=' + canon(u));
}
for (const t of [
  'mail foo%40bar.example done',
  'rtmp: guide %40 done',
  'see host%3A1935/live done',
]) {
  check('healthy prose exact: ' + t,
    redact(t) === t && redactRtmpTargets(t) === t,
    redactRtmpTargets(t));
}

// ---- Mayor 2: interleaved embedded glued onto a run ----
const WS = [
  ['space', ' '], ['tab', '\t'], ['vtab', '\v'],
  ['formfeed', '\f'], ['nbsp', '\u00a0'], ['zwsp', '\u200b'],
];
const POSITIONS = [
  (w) => 'r' + w + 'tmp://h3/live/' + KEY,
  (w) => 'rt' + w + 'mp://h3/live/' + KEY,
  (w) => 'rtmp' + w + '://h3/live/' + KEY,
  (w) => 'rtmp:' + w + '//h3/live/' + KEY,
  (w) => 'rtmp:/' + w + '/h3/live/' + KEY,
  (w) => 'rtmp:' + w + '/h3/live/' + KEY,
];
for (const [wsName, w] of WS) {
  let gluedOk = true;
  let standaloneOk = true;
  let detail = '';
  for (const pos of POSITIONS) {
    const glued = 'push rtmp://host/live/' + pos(w) + ' done';
    const out = redactRtmpTargets(glued);
    if (out.includes(KEY) || !out.includes('***REDACTED***')) {
      gluedOk = false; detail = JSON.stringify(out);
    }
    const alone = 'push ' + pos(w) + ' done';
    const outAlone = redactRtmpTargets(alone);
    if (outAlone.includes(KEY)) {
      standaloneOk = false; detail = JSON.stringify(outAlone);
    }
  }
  check('interleave ' + wsName
    + ' glued embedded: targets blank key all positions',
  gluedOk, detail);
  check('interleave ' + wsName
    + ' standalone: targets blank key all positions',
  standaloneOk, detail);
}
// Credential form: assert/canonical/sanitize/redact/writer.
for (const [wsName, w] of WS) {
  const cred = 'rtmp://host/live/r' + w + 'tmp://u2:' + PASS + '@h3/live';
  const healthy = 'rtmp://host/live/r' + w + 'tmp://h3/live';
  check('interleave ' + wsName
    + ' embedded credential: assert rejects, surfaces hide password',
  rejects(cred) && !sanitize(cred).includes(PASS)
    && !canon(cred).includes(PASS) && !redact(cred).includes(PASS)
    && !redactRtmpTargets(cred + '/' + KEY).includes(PASS)
    && !redactRtmpTargets(cred + '/' + KEY).includes(KEY),
  sanitize(cred) + ' | ' + canon(cred));
  check('interleave ' + wsName + ' embedded healthy accepted',
    !rejects(healthy), healthy);
}
for (const [name, line] of [
  ['glued space credential+key',
    'push rtmp://host/live/r tmp://u2:' + PASS + '@h3/live/' + KEY + ' done'],
  ['glued tab colon-slash credential',
    'push rtmp://host/live/rtmp:\t//u2:' + PASS + '@h3/live done'],
  ['glued nbsp credential',
    'push rtmp://host/live/r\u00a0tmp://u2:' + PASS + '@h3/live done'],
]) {
  check('writer every split safe: ' + name,
    everySplitSafe(line, KEY, [PASS, KEY]) === 0);
  check('holdback holds glued interleave token: ' + name,
    rtmpHoldbackLength(line.slice(0, -5)) > 0);
}

// Tail (log endpoint path): alt delimiter + interleave.
{
  const logsDir = path.join(TMP_DIR, 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  fs.writeFileSync(path.join(logsDir, 'stream-7.log'),
    'push rtmp://host/live/rtmp://u2%3A' + PASS + '%40h3/live/' + KEY + '\n'
    + 'push rtmp://host/live/r tmp://h3/live/' + KEY + ' done\n'
    + 'push rtmp://host/live/rtmp:\t//h3/live/' + KEY + ' done\n');
  const tail = createLogRedactor({
    db: { prepare: () => ({ get: () => null }) }, logsDir,
  }).tailLog(7);
  check('tailLog hides encoded-delimiter password + interleaved key',
    !tail.includes(PASS) && !tail.includes(KEY), tail);
}

// ---- Performance: linear on alt/interleave-dense text ----
{
  const t0 = Date.now();
  for (let i = 0; i < 5; i++) {
    redact('rtmp://u2%3Apass%40h3/live '.repeat(5000));
    redactRtmpTargets('rtmp://host/live/r tmp://h3/live/key done '.repeat(5000));
    redactRtmpTargets('rtmp://host/live/rtmp://u2&#58;pass&#64;h3/live/key '.repeat(5000));
    redact('%40'.repeat(50000));
    redact('&#64;'.repeat(20000));
    rtmpHoldbackLength('rtmp://host/live/r tmp://u2%3Apass'.repeat(200));
  }
  const elapsed = Date.now() - t0;
  check('performance linear', elapsed < 3000, elapsed + 'ms');
}

// ---- HTTP: create/schedule reject, legacy display/log hide ----
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port; srv.close(() => resolve(p));
    });
    srv.on('error', reject);
  });
}

async function httpMain() {
  const port = await freePort();
  process.env.PORT = String(port);
  process.env.SESSION_SECRET = 'test-secret-round34';
  process.env.NODE_ENV = 'test';
  const base = 'http://127.0.0.1:' + port;
  require(path.join(ROOT, 'app.js'));
  const { db } = require(path.join(ROOT, 'src', 'db'));
  const bcrypt = require('bcryptjs');
  check('http DB is temp', path.resolve(db.name) === path.resolve(TMP_DB),
    db.name);
  db.prepare('INSERT INTO users (username, password_hash) VALUES (?, ?)')
    .run('tester', bcrypt.hashSync('secret123', 4));
  const V = Number(db.prepare(
    "INSERT INTO videos (title, filename, status) VALUES ('Vid','v.mp4','ready')")
    .run().lastInsertRowid);
  const PL = Number(db.prepare(
    "INSERT INTO playlists (name, type) VALUES ('PL','video')")
    .run().lastInsertRowid);
  const form = (pairs) => new URLSearchParams(pairs).toString();
  let csrfToken = '';
  const cookiesOf = (r) => r.headers.getSetCookie()
    .map((c) => c.split(';')[0]).join('; ');
  const page = await fetch(base + '/login', { redirect: 'manual' });
  csrfToken = (/name="_csrf" value="([^"]+)"/.exec(await page.text())
    || [])[1] || '';
  const anon = cookiesOf(page);
  const loginRes = await fetch(base + '/login', {
    method: 'POST', redirect: 'manual',
    headers: { cookie: anon, 'content-type': 'application/x-www-form-urlencoded' },
    body: form([['username', 'tester'], ['password', 'secret123'],
      ['_csrf', csrfToken]]),
  });
  await loginRes.text();
  const cookie = cookiesOf(loginRes) || anon;
  const home = await fetch(base + '/', { headers: { cookie } });
  csrfToken = (/name="csrf-token" content="([^"]+)"/.exec(await home.text())
    || [])[1] || csrfToken;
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
  const streamByName = (n) => db.prepare(
    'SELECT * FROM streams WHERE name=?').get(n);

  for (const [name, url] of [
    ['Enc Delim Percent',
      'rtmp://host/live/rtmp://u2%3A' + PASS + '%40h3/live'],
    ['Enc Delim Entity',
      'rtmp://host/live/rtmp://u2&#58;' + PASS + '&#64;h3/live'],
    ['Enc Delim Outer', 'rtmp://u2%253A' + PASS + '%2540h3/live'],
    ['Interleave Cred',
      'rtmp://host/live/r tmp://u2:' + PASS + '@h3/live'],
  ]) {
    const r = await post('/streams', [
      ['name', name], ['playlist_id', PL], ['platform', 'custom'],
      ['rtmp_url', url], ['stream_key', 'key-1111-2222'],
    ]);
    check('create rejects ' + name + ', no write, error hides password',
      /error=/.test(r.location) && !streamByName(name)
        && !decodeURIComponent(r.location).includes(PASS),
      r.location);
  }
  const schedBefore = db.prepare('SELECT COUNT(*) c FROM schedules').get().c;
  const rs = await post('/schedules', [
    ['name', 'Sched Enc'], ['playlist_id', PL],
    ['playlist_mode', 'acak'], ['platform', 'custom'],
    ['rtmp_url', 'rtmp://host/live/rtmp://u2&colon;' + PASS + '&commat;h3/live'],
    ['stream_key', 'key-3333'], ['schedule_type', 'once'],
    ['start_at', '2099-01-01T10:00'],
  ]);
  check('schedule create rejects encoded delimiter, nothing written',
    /error=/.test(rs.location) && !streamByName('Sched Enc')
      && db.prepare('SELECT COUNT(*) c FROM schedules').get().c === schedBefore
      && !decodeURIComponent(rs.location).includes(PASS),
    rs.location);

  const legacyId = Number(db.prepare(`INSERT INTO streams
    (name, video_id, playlist_id, platform, rtmp_url, stream_key, loop_video, status)
    VALUES ('Legacy Enc', ?, ?, 'custom',
      'rtmp://host/live/rtmp://u2%3A${PASS}%40h3/live',
      'key-legacy34', 0, 'idle')`)
    .run(V, PL).lastInsertRowid);
  for (const p of ['/streams/playlist', '/streams', '/schedules']) {
    const pg = await get(p);
    check('GET ' + p + ' legacy encoded-delimiter password hidden',
      pg.status === 200 && !pg.text.includes(PASS)
        && !pg.text.includes('u2%3A'),
      'status=' + pg.status);
  }
  const logPath = path.join(ROOT, 'logs', 'stream-' + legacyId + '.log');
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  fs.writeFileSync(logPath,
    'Opening rtmp://host/live/rtmp://u2%3A' + PASS + '%40h3/live/' + KEY + ' for writing\n'
    + 'retry rtmp://host/live/r tmp://h3/live/' + KEY + ' done\n'
    + 'retry rtmp://host/live/rtmp:\t//h3/live/' + KEY + ' done\n');
  try {
    const log = await get('/streams/' + legacyId + '/log');
    check('log endpoint encoded-delimiter + interleave password/key hidden',
      log.status === 200 && !log.text.includes(PASS)
        && !log.text.includes(KEY)
        && !log.text.includes('key-legacy34'),
      log.text.slice(0, 160));
  } finally {
    try { fs.unlinkSync(logPath); } catch (_) {}
  }
}

httpMain().then(() => finish(), (e) => {
  console.error('TEST CRASH:', e); failed++; finish();
});
function finish() {
  console.log('round34: ' + passed + ' passed, ' + failed + ' failed');
  try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch (_) {}
  process.exit(failed ? 1 : 0);
}
