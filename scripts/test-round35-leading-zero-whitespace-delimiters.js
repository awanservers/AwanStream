// Round 35 regression tests (re-reviewer playlist/judul):
//   Mayor 1: numeric entities with leading zeros
//   (u2&#058;PASS&#064;h3, &#x003a;/&#x0040;, many zeros,
//   scheme rtmp&#058;// / &#0114;tmp / r&#009;tmp) were
//   not recognised: assert accepted embedded/outer and
//   sanitize/canonical/redact/targets/writer leaked.
//   Grammar now allows leading zeros in every position
//   (delimiter/scheme/interleave); healthy entity scheme
//   and alt-colon port forms stay exact.
//   Mayor 2: whitespace around the credential delimiter
//   (u2 %3A PASS %40 h3, literal colon/@, one-sided
//   variants) was accepted and leaked through canonical/
//   redact/targets/writer; sanitize outer tab leaked via
//   assembly. The fragment that is exactly the @
//   delimiter after a colon-bearing fragment now counts.
//   Minor: composite cross-encoding delimiters
//   (&#37;3A, %26colon%3B, %26commat%3B, %26%2358%3B and
//   symmetric forms), whitespace adjacent to a path
//   separator before the key (host/live/ KEY), and the
//   outer IPv6 alt-colon port overblock ([::1]%3A1935
//   healthy embedded, rejected outer) are closed.
//   Declared consistently: whitespace replacing a
//   delimiter (host/live KEY) is a prose boundary;
//   entities without ';', triple encodings, lookalikes
//   beyond the tables, beyond the 16K writer cap.
//
//   node scripts/test-round35-leading-zero-whitespace-delimiters.js

const os = require('os');
const fs = require('fs');
const path = require('path');
const net = require('net');
const Module = require('module');

const ROOT = path.join(__dirname, '..');
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'awanstream-r35-'));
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

const PASS = 'PASS35SECRET';
const KEY = 'KEY35SECRET';

// Credential forms: embedded + outer + nested must reject
// on assert and hide password/key on every surface.
function credentialForm(name, cred) {
  const embedded = 'rtmp://host/live/rtmp://' + cred + '/live';
  const outer = 'rtmp://' + cred + '/live';
  const nested = 'rtmp://rtmp://' + cred + '/live';
  const surfaces = [
    sanitize(embedded), canon(embedded),
    redact('x ' + embedded + ' y'),
    redactRtmpTargets('x ' + embedded + '/' + KEY + ' y'),
    sanitize(outer), canon(outer),
    redact('x ' + outer + ' y'),
    redactRtmpTargets('x ' + outer + '/' + KEY + ' y'),
    sanitize(nested), canon(nested),
    redact('x ' + nested + ' y'),
    redactRtmpTargets('x ' + nested + '/' + KEY + ' y'),
  ];
  check(name + ': assert rejects embedded+outer+nested, error hides password',
    rejects(embedded) && rejects(outer) && rejects(nested)
      && !rejectMessage(embedded).includes(PASS)
      && !rejectMessage(outer).includes(PASS),
    embedded);
  check(name + ': sanitize/canonical/redact/targets hide password+key, canonical idempotent',
    surfaces.every((v) => !v.includes(PASS) && !v.includes(KEY))
      && canon(canon(embedded)) === canon(embedded)
      && canon(canon(outer)) === canon(outer),
    surfaces.join(' | '));
}

// ---- Mayor 1: leading-zero numeric entities ----
for (const [name, cred] of [
  ['leading-zero dec', 'u2&#058;' + PASS + '&#064;h3'],
  ['leading-zero hex', 'u2&#x003a;' + PASS + '&#x0040;h3'],
  ['leading-zero many', 'u2&#00000058;' + PASS + '&#0000000064;h3'],
  ['leading-zero hex many', 'u2&#x000003A;' + PASS + '&#x0000040;h3'],
  ['leading-zero one side', 'u2&#058;' + PASS + '@h3'],
  ['leading-zero at only', 'u2:' + PASS + '&#064;h3'],
]) credentialForm(name, cred);

// Scheme / interleave positions with leading zeros.
for (const sch of [
  'rtmp&#058;//', '&#0114;tmp://', 'r&#009;tmp://',
  'rtmp&#x003a;//', '&#x0072;tmp://', 'r&#x0009;tmp://',
  'rtmp&#00058;//', 'r&#0009;tmp://',
]) {
  const cred = 'rtmp://host/live/' + sch + 'u2:' + PASS + '@h3/live';
  const keyLine = 'x rtmp://host/live/' + sch + 'h3/live/' + KEY + ' y';
  const healthy = 'rtmp://host/live/' + sch + 'h3/live';
  check('leading-zero scheme ' + sch
    + ': credential rejected+hidden, key blanked, healthy exact',
  rejects(cred)
    && !sanitize(cred).includes(PASS) && !canon(cred).includes(PASS)
    && !redact(cred).includes(PASS)
    && !redactRtmpTargets(cred + '/' + KEY).includes(PASS)
    && !redactRtmpTargets(keyLine).includes(KEY)
    && !rejects(healthy) && sanitize(healthy) === healthy
    && redact(healthy) === healthy && canon(healthy) === healthy,
  sanitize(cred) + ' | ' + redactRtmpTargets(keyLine)
    + ' | ' + sanitize(healthy));
  check('writer every split safe: leading-zero scheme ' + sch,
    everySplitSafe('push ' + cred + ' done', KEY, [PASS]) === 0);
}

// ---- Minor: composite cross-encoding delimiters ----
for (const [name, cred] of [
  ['cross entity-percent', 'u2&#37;3A' + PASS + '&#37;40h3'],
  ['cross entity-percent hex', 'u2&#x25;3a' + PASS + '&#x0025;40h3'],
  ['cross percnt', 'u2&percnt;3A' + PASS + '&percnt;40h3'],
  ['cross percent-entity named', 'u2%26colon%3B' + PASS + '%26commat%3Bh3'],
  ['cross percent-entity semi', 'u2%26colon;' + PASS + '%26commat;h3'],
  ['cross percent-entity numeric', 'u2%26%2358%3B' + PASS + '%26%2364%3Bh3'],
  ['cross percent-entity hash', 'u2%26#58;' + PASS + '%26#64%3Bh3'],
  ['cross percent-entity leading-zero', 'u2%26%23058%3B' + PASS + '%26%230064%3Bh3'],
  ['cross entity-entity', 'u2&#38;colon;' + PASS + '&#038;#64;h3'],
  ['cross amp', 'u2&amp;colon;' + PASS + '&amp;#64;h3'],
  ['cross percent semicolon', 'u2&colon%3B' + PASS + '&#64%3Bh3'],
  ['cross percent hash', 'u2&%2358;' + PASS + '&%2364%3Bh3'],
]) credentialForm(name, cred);

// Cross-encoding scheme positions.
for (const sch of [
  'rtmp&#37;3A//', 'rtmp%26colon%3B//', '&#37;72tmp://',
  'r&#37;09tmp://', 'r%26#9%3Btmp://',
]) {
  const cred = 'rtmp://host/live/' + sch + 'u2:' + PASS + '@h3/live';
  const healthy = 'rtmp://host/live/' + sch + 'h3/live';
  check('cross scheme ' + sch + ': credential hidden, healthy exact',
    rejects(cred) && !sanitize(cred).includes(PASS)
      && !canon(cred).includes(PASS) && !redact(cred).includes(PASS)
      && !redactRtmpTargets(cred + '/' + KEY).includes(KEY)
      && !rejects(healthy) && sanitize(healthy) === healthy
      && redact(healthy) === healthy,
    sanitize(cred) + ' | ' + sanitize(healthy));
  check('writer every split safe: cross scheme ' + sch,
    everySplitSafe('push ' + cred + ' done', KEY, [PASS]) === 0);
}

// ---- Mayor 2: whitespace around credential delimiter ----
for (const [name, cred] of [
  ['ws alt both', 'u2 %3A ' + PASS + ' %40 h3'],
  ['ws literal both', 'u2 : ' + PASS + ' @ h3'],
  ['ws before colon', 'u2 %3A' + PASS + '%40h3'],
  ['ws after colon', 'u2%3A ' + PASS + ' %40h3'],
  ['ws after literal colon', 'u2: ' + PASS + '@h3'],
  ['ws before literal colon', 'u2 :' + PASS + '@h3'],
  ['ws before at', 'u2:' + PASS + ' @h3'],
  ['ws after at', 'u2:' + PASS + '@ h3'],
  ['ws tab alt', 'u2\t%3A\t' + PASS + '\t%40\th3'],
  ['ws nbsp alt', 'u2\u00a0%3A\u00a0' + PASS + '\u00a0%40\u00a0h3'],
  ['ws mixed alt-literal', 'u2 %3A ' + PASS + ' @ h3'],
  ['ws mixed literal-alt', 'u2 : ' + PASS + ' %40 h3'],
  ['ws username only', 'u2 @h3'],
  ['ws no colon', 'u2 ' + PASS + ' @h3'],
  ['ws numeric password', 'u2 : 12345 @h3'],
  ['ws leading-zero entity', 'u2 &#058; ' + PASS + ' &#064; h3'],
  ['ws cross entity', 'u2 &#37;3A ' + PASS + ' &#37;40 h3'],
]) credentialForm(name, cred);

// Incomplete credential: whitespace after colon, no '@'.
for (const cred of ['u2 : ' + PASS, 'u2: ' + PASS, 'u2 %3A ' + PASS]) {
  const embedded = 'rtmp://host/live/rtmp://' + cred + '/live';
  check('ws incomplete credential ' + JSON.stringify(cred)
    + ': rejected+hidden',
  rejects(embedded) && !sanitize(embedded).includes(PASS)
    && !canon(embedded).includes(PASS) && !redact(embedded).includes(PASS)
    && !redactRtmpTargets(embedded + '/' + KEY).includes(PASS),
  sanitize(embedded) + ' | ' + redact(embedded));
}
for (const [name, line] of [
  ['ws alt credential+key',
    'push rtmp://host/live/rtmp://u2 %3A ' + PASS + ' %40 h3/live/' + KEY + ' done'],
  ['ws literal credential',
    'push rtmp://host/live/rtmp://u2 : ' + PASS + ' @ h3/live done'],
  ['ws outer incomplete',
    'push rtmp://u2 : ' + PASS + ' done'],
  ['ws tab outer',
    'push rtmp://u2\t%3A\t' + PASS + '\t%40\th3/live done'],
]) {
  check('writer every split safe: ' + name,
    everySplitSafe(line, KEY, [PASS]) === 0);
  check('holdback holds ws composite token: ' + name,
    rtmpHoldbackLength(line.slice(0, -5)) > 0);
}

// ---- Healthy exact: entity/cross/ws port, IPv6 alt port ----
for (const u of [
  'rtmp://h3&#058;1935/live',
  'rtmp://host/live/rtmp://h3&#058;1935/live',
  'rtmp://host/live/rtmp://h3&#37;3A1935/live',
  'rtmp://host/live/rtmp://h3%26colon%3B1935/live',
  'rtmp://host/live/rtmp&#058;//h3/live',
  'rtmp://host/live/&#0114;tmp://h3/live',
  'rtmp://[::1]%3A1935/live',
  'rtmp://[::1]&#58;1935/live',
  'rtmp://[::1]&#058;1935/live',
  'rtmp://[::1]&#37;3A1935/live',
  'rtmp://host/live/rtmp://[::1]%3A1935/live',
  'rtmp://host/live/rtmp://h3 : 1935/live',
  'rtmp://host/live/rtmp://h3 %3A 1935/live',
  'rtmp://host/live/rtmp://h3: 1935/live',
  'rtmp://host/live/rtmp://h3 :1935/live',
  'rtmp://host/live/rtmp://[::1] %3A 1935/live',
]) {
  check('healthy exact ' + u,
    !rejects(u) && sanitize(u) === u && redact(u) === u
      && canon(canon(u)) === canon(u)
      && !redactRtmpTargets(u + '/' + KEY).includes(KEY),
    'rej=' + rejects(u) + ' san=' + sanitize(u)
      + ' can=' + canon(u) + ' tgt=' + redactRtmpTargets(u + '/' + KEY));
}
for (const t of [
  'rtmp://host/live admin@example.com',
  'rtmp://host @mention',
  'mail foo%40bar.example done',
  'rtmp: guide %40 done',
]) {
  check('healthy prose exact: ' + t,
    redact(t) === t && redactRtmpTargets(t) === t,
    redactRtmpTargets(t));
}

// ---- Minor: whitespace adjacent to separator before key ----
for (const t of [
  'x rtmp://host/live/ ' + KEY + ' y',
  'x rtmp://host /live/' + KEY + ' y',
  'x rtmp://host/ live/' + KEY + ' y',
  'x rtmp://host/live /' + KEY + ' y',
  'x rtmp://host / live / ' + KEY + ' y',
  'x rtmp://h3 : 1935/live/' + KEY + ' y',
  'x rtmp://host/live/' + KEY + ' / done y',
  'x rtmp://host / live / ' + KEY + ' / done y',
]) {
  check('ws key targets blanked: ' + t,
    !redactRtmpTargets(t).includes(KEY), redactRtmpTargets(t));
}
// Declared prose boundary: whitespace replacing the
// separator is not a key delimiter on any surface.
check('ws replacing separator is prose (declared)',
  redactRtmpTargets('x rtmp://host/live ' + KEY + ' y')
    === 'x rtmp://host/live ' + KEY + ' y'
  && redactRtmpTargets('x rtmp://host/live done y')
    === 'x rtmp://host/live done y');

// Tail (log endpoint path): leading-zero + ws credential/key.
{
  const logsDir = path.join(TMP_DIR, 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  fs.writeFileSync(path.join(logsDir, 'stream-7.log'),
    'push rtmp://host/live/rtmp://u2&#058;' + PASS + '&#064;h3/live/' + KEY + '\n'
    + 'push rtmp://host/live/rtmp://u2 %3A ' + PASS + ' %40 h3/live/' + KEY + ' done\n'
    + 'push rtmp://host/live/ ' + KEY + ' done\n'
    + 'push rtmp://h3 : 1935/live/' + KEY + ' done\n');
  const tail = createLogRedactor({
    db: { prepare: () => ({ get: () => null }) }, logsDir,
  }).tailLog(7);
  check('tailLog hides leading-zero/ws password+key',
    !tail.includes(PASS) && !tail.includes(KEY), tail);
}

// ---- Performance: linear on dense forms ----
{
  const t0 = Date.now();
  for (let i = 0; i < 5; i++) {
    redact('rtmp://u2&#058;pass&#064;h3/live '.repeat(5000));
    redact('rtmp://u2&#37;3Apass&#37;40h3/live '.repeat(5000));
    redact('rtmp://u2%26colon%3Bpass%26commat%3Bh3/live '.repeat(5000));
    redactRtmpTargets('rtmp://host/live/rtmp://u2 %3A pass %40 h3/live/key done '.repeat(2000));
    redactRtmpTargets('rtmp://host/live/ key done '.repeat(5000));
    redact('&#058;'.repeat(20000));
    redact('%26colon%3B'.repeat(20000));
    redact('rtmp://host word '.repeat(5000));
    rtmpHoldbackLength('rtmp://host/live/rtmp://u2 %3A pass'.repeat(200));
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
  process.env.SESSION_SECRET = 'test-secret-round35';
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
  db.prepare(
    'INSERT INTO playlist_items (playlist_id, video_id, position) VALUES (?, ?, 1)')
    .run(PL, V);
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
    ['LZ Delim', 'rtmp://host/live/rtmp://u2&#058;' + PASS + '&#064;h3/live'],
    ['LZ Scheme', 'rtmp://host/live/rtmp&#058;//u2:' + PASS + '@h3/live'],
    ['Cross Delim', 'rtmp://host/live/rtmp://u2&#37;3A' + PASS + '&#37;40h3/live'],
    ['WS Delim', 'rtmp://host/live/rtmp://u2 %3A ' + PASS + ' %40 h3/live'],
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
    ['name', 'Sched LZ'], ['playlist_id', PL],
    ['playlist_mode', 'acak'], ['platform', 'custom'],
    ['rtmp_url', 'rtmp://host/live/rtmp://u2%26colon%3B' + PASS + '%26commat%3Bh3/live'],
    ['stream_key', 'key-3333'], ['schedule_type', 'once'],
    ['start_at', '2099-01-01T10:00'],
  ]);
  check('schedule create rejects cross delimiter, nothing written',
    /error=/.test(rs.location) && !streamByName('Sched LZ')
      && db.prepare('SELECT COUNT(*) c FROM schedules').get().c === schedBefore
      && !decodeURIComponent(rs.location).includes(PASS),
    rs.location);

  // Healthy outer IPv6 alt-colon port is accepted (equal
  // to the embedded form) and displays exact.
  const rh = await post('/streams', [
    ['name', 'Healthy V6 Port'], ['playlist_id', PL],
    ['platform', 'custom'],
    ['rtmp_url', 'rtmp://[::1]%3A1935/live'],
    ['stream_key', 'key-4444'],
  ]);
  check('create accepts healthy outer IPv6 alt-colon port',
    !/error=/.test(rh.location) && !!streamByName('Healthy V6 Port'),
    rh.location);

  const legacyId = Number(db.prepare(`INSERT INTO streams
    (name, video_id, playlist_id, platform, rtmp_url, stream_key, loop_video, status)
    VALUES ('Legacy LZ', ?, ?, 'custom',
      'rtmp://host/live/rtmp://u2&#058;${PASS}&#064;h3/live',
      'key-legacy35', 0, 'idle')`)
    .run(V, PL).lastInsertRowid);
  for (const p of ['/streams/playlist', '/streams', '/schedules']) {
    const pg = await get(p);
    check('GET ' + p + ' legacy leading-zero password hidden',
      pg.status === 200 && !pg.text.includes(PASS),
      'status=' + pg.status);
  }
  const logPath = path.join(ROOT, 'logs', 'stream-' + legacyId + '.log');
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  fs.writeFileSync(logPath,
    'Opening rtmp://host/live/rtmp://u2&#058;' + PASS + '&#064;h3/live/' + KEY + ' for writing\n'
    + 'retry rtmp://host/live/rtmp://u2 %3A ' + PASS + ' %40 h3/live/' + KEY + ' done\n'
    + 'retry rtmp://host/live/ ' + KEY + ' done\n');
  try {
    const log = await get('/streams/' + legacyId + '/log');
    check('log endpoint leading-zero/ws password+key hidden',
      log.status === 200 && !log.text.includes(PASS)
        && !log.text.includes(KEY)
        && !log.text.includes('key-legacy35'),
      log.text.slice(0, 160));
  } finally {
    try { fs.unlinkSync(logPath); } catch (_) {}
  }
}

httpMain().then(() => finish(), (e) => {
  console.error('TEST CRASH:', e); failed++; finish();
});
function finish() {
  console.log('round35: ' + passed + ' passed, ' + failed + ' failed');
  try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch (_) {}
  process.exit(failed ? 1 : 0);
}
