// Round 39 regression tests (re-reviewer38 playlist/judul):
//   Mayor 1: a semi-entity terminator may itself be
//   terminated by a percent/double/entity form
//   (&commat&#59%253B, &commat&semi%253B,
//   &commat&#59&#59;, &commat&#37&#59;3B,
//   &commat&#37%253B3B) in every position — @, colon,
//   scheme colon, first cross entity, interleave,
//   key/fragment boundary — outer and embedded.
//   The terminator grammar is recursive (semi/percnt
//   entity prefixes over a base terminator, bounded
//   at 8 prefix layers for linear matching; deeper
//   nesting is declared sisa, as is the '3B' tail
//   count not being tied to the percent-prefix count).
//   Mayor 2: percent-encoded entity body applies to
//   the amp/semi/percnt/interleave prefixes too
//   (&#%33%38;commat;, &%61mp;commat;,
//   &commat&#%35%39;, &commat&%73emi;, &#x3%41;,
//   &%43ommat;/&%43olon; uppercase percent letters,
//   &#%33%32;, &#37;%32%30, &#38;%6ebsp;), and a
//   healthy percent-body whitespace port
//   (h3&%6ebsp;:1935) stays exact and distinct.
//   Minor 1: literal whitespace after the port digits
//   before a password fragment carrying a literal
//   query/fragment (h3:1935 PASS?token=1, PASS#frag,
//   multi-word PASS word?token=1) is the same
//   credential companion as the entity/percent form;
//   plain prose after a port (done ok) stays exact.
//   Minor 2: healthy entity-percent UTF-8 tail with
//   percent-encoded tail characters
//   ([::1]&#37;%63%32%a0:1935, h3:&#37;%63%32%a01935)
//   is exact and canonical-distinct, outer/embedded.
//   Declared sisa: terminator prefix nesting beyond
//   8 layers, triple encodings, entities without a
//   terminator, lookalikes beyond the tables, beyond
//   the 16K writer cap, a port companion fragment
//   with no path/@/literal query-fragment proof
//   (prose boundary, done ok exact).
//
//   node scripts/test-round39-nested-terminator-percent-body.js

const os = require('os');
const fs = require('fs');
const path = require('path');
const net = require('net');
const Module = require('module');

const ROOT = path.join(__dirname, '..');
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'awanstream-r39-'));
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
  sameRtmpTarget, rtmpHoldbackLength,
} = require(path.join(ROOT, 'src', 'rtmpUrl'));
const { redactRtmpTargets, makeRedactingStream, createLogRedactor } =
  require(path.join(ROOT, 'src', 'stream', 'logRedactor'));
const rejects = (u) => {
  try { assertValidRtmpUrl(u); return false; } catch (_) { return true; }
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

const PASS = 'PASS39SECRET';
const KEY = 'KEY39SECRET';

function cred(u) {
  const surfaces = [
    sanitize(u), canon(u), redact(u),
    redactRtmpTargets(u + '/' + KEY + ' done'),
  ];
  check('credential rejected+hidden ' + u,
    rejects(u)
      && surfaces.every((v) => !v.includes(PASS) && !v.includes(KEY)),
    surfaces.join(' | '));
}
function healthy(u) {
  const tgt = redactRtmpTargets(u + '/' + KEY);
  check('healthy exact ' + u,
    !rejects(u) && sanitize(u) === u && redact(u) === u
      && canon(canon(u)) === canon(u)
      && tgt === u + '/***REDACTED***',
    'rej=' + rejects(u) + ' san=' + sanitize(u)
      + ' can=' + canon(u) + ' tgt=' + tgt);
}
function keyBlank(t) {
  check('targets key blanked: ' + t,
    !redactRtmpTargets(t).includes(KEY), redactRtmpTargets(t));
}

// ---- Mayor 1: nested terminator, every position ----
const SEMIS = [
  '&#59%253B', '&semi%253B', '&#59&#59;', '&#37&#59;3B',
  '&#37%253B3B', '%26semi;', '%26#59;', '%26percnt;3B',
  '&#%35%39;', '&%73emi;', '&#x3%42;', '&semi&#59;',
  '&#59&semi;', '&#37&semi;3B', '&percnt&#59%253B3B',
  '&#59&#59&#59;', '&#37&#37;3B3B', '%253B', '%%33B',
  '%3%42', '&#59%%33B',
];
for (const semi of SEMIS) {
  cred('rtmp://u2&commat' + semi + 'h3/live');
  cred('rtmp://u2:' + PASS + '&commat' + semi + 'h3/live');
  cred('rtmp://host/live/rtmp://u2&commat' + semi + 'h3/live');
  cred('rtmp://h3&colon' + semi + PASS + '/live');
  cred('rtmp://u2&colon' + semi + PASS + '@h3/live');
  cred('rtmp://host/live/rtmp&colon' + semi
    + '//u2:' + PASS + '@h3/live');
  healthy('rtmp://host/live/rtmp&colon' + semi + '//h3/live');
  healthy('rtmp://h3&colon' + semi + '1935/live');
  healthy('rtmp://host/live/rtmp://h3&colon' + semi + '1935/live');
  keyBlank('x rtmp://host/live/' + KEY + '/&commat' + semi + 'frag y');
  keyBlank('x rtmp://host/live/' + KEY + '&commat' + semi + '/frag y');
  // First cross entity and interleave carry the same
  // nested terminator, healthy exact like the final
  // position.
  cred('rtmp://host/live/rtmp&#38' + semi
    + 'colon;//u2:' + PASS + '@h3/live');
  healthy('rtmp://host/live/rtmp&#38' + semi + 'colon;//h3/live');
  cred('rtmp://u2&#32' + semi + ':' + PASS + '@h3/live');
  healthy('rtmp://h3&#32' + semi + ':1935/live');
}

// ---- Mayor 2: percent-encoded body in prefixes ----
const AMPS = [
  '&#%33%38;', '&%61mp;', '&%41mp;', '&#x%32%36;',
  '&%23%33%38;', '%26%61mp;', '%%32%36amp;', '&#38;', '&amp;',
];
for (const amp of AMPS) {
  cred('rtmp://u2' + amp + 'commat;h3/live');
  cred('rtmp://u2' + amp + 'colon;' + PASS + '@h3/live');
  cred('rtmp://u2' + amp + 'nbsp;:' + PASS + '@h3/live');
  healthy('rtmp://h3' + amp + 'nbsp;:1935/live');
  keyBlank('x rtmp://host/live/' + KEY + '/' + amp + 'commat;frag y');
  keyBlank('x rtmp://host/live/' + KEY + amp + 'commat;/frag y');
}
for (const at of [
  '&%43ommat;', '&%63ommat;', '&#%36%34;', '&#x%34%30;',
  '&#x4%30;', '%%34%30', '%4%30', '%26%43ommat;',
]) {
  cred('rtmp://u2' + at + 'h3/live');
  keyBlank('x rtmp://host/live/' + KEY + '/' + at + 'frag y');
}
for (const col of [
  '&%43olon;', '&%63olon;', '&#%35%38;', '&#x3%41;',
  '&#x%33%61;', '%%33A', '%3%61',
]) {
  cred('rtmp://h3' + col + PASS + '/live');
  healthy('rtmp://h3' + col + '1935/live');
  cred('rtmp://host/live/rtmp' + col + '//u2:' + PASS + '@h3/live');
  healthy('rtmp://host/live/rtmp' + col + '//h3/live');
  keyBlank('x rtmp://host/live/' + KEY + '/' + col + 'frag y');
}
for (const sol of ['&%73ol;', '&#%34%37;', '&sol&#59%253B', '%%32F', '%2%46']) {
  cred('rtmp://host/live/rtmp&colon;' + sol + sol
    + 'u2:' + PASS + '@h3/live');
  healthy('rtmp://host/live/rtmp&colon;' + sol + sol + 'h3/live');
  keyBlank('x rtmp://host' + sol + 'live' + sol + KEY + ' y');
}
for (const il of [
  '&#%33%32;', '&#37;%32%30', '&#38;%6ebsp;', '&%6ebsp;',
  '&#x%61%30;', '&%4ebsp;', '%%32%30', '&#37;%30%39',
  '&Tab&#59%253B', '&#9&#59%253B',
]) {
  cred('rtmp://u2' + il + ':' + PASS + '@h3/live');
  healthy('rtmp://h3' + il + ':1935/live');
  healthy('rtmp://host/live/rtmp://h3' + il + ':1935/live');
  cred('rtmp://host/live/r' + il + 'tmp://u2:' + PASS + '@h3/live');
}
// Healthy percent-body whitespace port: canonical
// keeps the port and stays distinct from both twins.
{
  const u = 'rtmp://h3&%6ebsp;:1935/live';
  check('percent-body nbsp port canonical exact+distinct',
    canon(u) === u
      && !sameRtmpTarget({ url: u, key: 'K1' },
        { url: 'rtmp://h3&%6ebsp;/live', key: 'K1' })
      && !sameRtmpTarget({ url: u, key: 'K1' },
        { url: 'rtmp://h3:1935/live', key: 'K1' })
      && sameRtmpTarget({ url: u, key: 'K1' }, { url: u, key: 'K1' }),
    canon(u));
}

// ---- Minor 2: entity-percent UTF-8 tail percent-body ----
for (const ws of [
  '&#37;%63%32%a0', '&#37;c%32%a0', '&#37;%63%32%25%61%30',
  '&percnt;%63%32%a0', '&#37;%65%32%25%38%30%25%38%62',
]) {
  for (const u of [
    'rtmp://[::1]' + ws + ':1935/live',
    'rtmp://h3:' + ws + '1935/live',
    'rtmp://h3' + ws + ':1935/live',
    'rtmp://host/live/rtmp://[::1]' + ws + ':1935/live',
    'rtmp://host/live/rtmp://h3:' + ws + '1935/live',
  ]) {
    healthy(u);
    check('entity-percent tail canonical exact ' + u,
      canon(u) === u, canon(u));
  }
  const u = 'rtmp://[::1]' + ws + ':1935/live';
  check('entity-percent tail canonical distinct ' + u,
    !sameRtmpTarget({ url: u, key: 'K1' },
      { url: 'rtmp://[::1]/live', key: 'K1' })
      && !sameRtmpTarget({ url: u, key: 'K1' },
        { url: 'rtmp://[::1]:1935/live', key: 'K1' }));
}

// ---- Minor 1: port-digit whitespace password + query ----
for (const auth of [
  'h3:1935 ' + PASS + '?token=1',
  'h3:1935 ' + PASS + '#frag',
  'h3:1935 ' + PASS + ' word?token=1',
  'h3:1935 ' + PASS + ' word#frag',
  'h3 : 1935 ' + PASS + '?x=1',
  'h3:1935\t' + PASS + '#frag',
  'h3:1935 ' + PASS + ' ?token=1',
]) {
  cred('rtmp://' + auth);
  cred('rtmp://host/live/rtmp://' + auth);
}
// Plain prose after a port stays exact everywhere.
for (const t of [
  'push rtmp://h3:1935 done ok',
  'push rtmp://h3:1935/live/key done ok',
]) {
  check('healthy port prose exact: ' + t, redact(t) === t, redact(t));
}
check('healthy port prose targets exact',
  redactRtmpTargets('push rtmp://h3:1935 done ok')
    === 'push rtmp://h3:1935 done ok');

// Writer: every split safe for nested-terminator,
// percent-body prefix and port-query forms, including
// splits inside the nested terminator itself.
for (const [name, line] of [
  ['nested-at', 'push rtmp://u2:' + PASS + '&commat&#59%253Bh3/live/' + KEY + ' done'],
  ['nested-scheme', 'push rtmp://host/live/rtmp&colon&#59%253B//u2:' + PASS + '@h3/live done'],
  ['nested-cross-first', 'push rtmp&#38&#59%253Bcolon;//u2:' + PASS + '@h3/live done'],
  ['nested-scheme-standalone', 'push rtmp&colon&#59%253B//u2:' + PASS + '@h3/live done'],
  ['amp-percent-body', 'push rtmp://u2&#%33%38;commat;h3/live done'],
  ['amp-percent-body-named', 'push rtmp://u2&%61mp;commat;h3/live done'],
  ['colon-percent-body', 'push rtmp://h3&colon&#%35%39;' + PASS + '/live done'],
  ['interleave-percent-body', 'push rtmp://u2&#38;%6ebsp;:' + PASS + '@h3/live done'],
  ['port-query', 'push rtmp://h3:1935 ' + PASS + '?token=1 done'],
  ['key-amp-percent-body', 'push rtmp://host/live/' + KEY + '/&#%33%38;commat;frag done'],
]) {
  check('writer every split safe: ' + name,
    everySplitSafe(line, KEY, [PASS, KEY]) === 0);
  check('holdback holds token: ' + name,
    rtmpHoldbackLength(line.slice(0, -5)) > 0);
}

// Tail (log endpoint path): nested/percent-body key
// and port-query password hide, healthy tail exact.
{
  const logsDir = path.join(TMP_DIR, 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  fs.writeFileSync(path.join(logsDir, 'stream-7.log'),
    'push rtmp://host/live/' + KEY + '/&commat&#59%253Bfrag done\n'
    + 'push rtmp://host/live/' + KEY + '/&#%33%38;commat;frag done\n'
    + 'push rtmp://h3:1935 ' + PASS + '?token=1 done\n'
    + 'push rtmp://[::1]&#37;%63%32%a0:1935/live/' + KEY + ' done\n');
  const tail = createLogRedactor({
    db: { prepare: () => ({ get: () => null }) }, logsDir,
  }).tailLog(7);
  check('tailLog hides nested key + port-query password, healthy exact',
    !tail.includes(KEY) && !tail.includes(PASS)
      && tail.includes('rtmp://[::1]&#37;%63%32%a0:1935/live/***REDACTED***'),
    tail);
}

// ---- Performance: linear on dense new grammar ----
{
  // Warm up the JIT/regex caches first, as round 38.
  redactRtmpTargets('rtmp://host/live/KEY/&commat&#59%253Bfrag done '.repeat(100));
  const t0 = Date.now();
  for (let i = 0; i < 5; i++) {
    redactRtmpTargets('rtmp://host/live/KEY/&commat&#59%253Bfrag done '.repeat(5000));
    redactRtmpTargets('rtmp://host/live/KEY/&#%33%38;commat;frag done '.repeat(5000));
    redactRtmpTargets('rtmp://host/live/rtmp&colon&#59%253B//h3/live/KEY done '.repeat(5000));
    redactRtmpTargets('rtmp://host/live/rtmp&#38&#59%253Bcolon;//h3/live/KEY done '.repeat(5000));
    redactRtmpTargets('rtmp://h3&%6ebsp;:1935/live/KEY done '.repeat(5000));
    redactRtmpTargets('rtmp://[::1]&#37;%63%32%a0:1935/live/KEY done '.repeat(5000));
    redact('rtmp://h3:1935 pass?token=1 '.repeat(5000));
    redact('rtmp://h3:1935 done ok '.repeat(10000));
    redact('&commat&#59%253B'.repeat(20000));
    redact('&#%33%38;commat;'.repeat(20000));
    // Unterminated terminator-prefix run: bounded
    // nesting keeps this linear, not quadratic.
    redact('&#59'.repeat(20000));
    redact('&semi'.repeat(20000));
    rtmpHoldbackLength('&#59'.repeat(5000));
  }
  const elapsed = Date.now() - t0;
  check('performance linear', elapsed < 6000, elapsed + 'ms');
}

// ---- HTTP: create accepts healthy, rejects credential,
// legacy display/log hide nested key + password ----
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
  process.env.SESSION_SECRET = 'test-secret-round39';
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
    ['Healthy Nested Port', 'rtmp://h3&colon&#59%253B1935/live'],
    ['Healthy PctBody Nbsp Port', 'rtmp://h3&%6ebsp;:1935/live'],
    ['Healthy EntityPct Tail', 'rtmp://[::1]&#37;%63%32%a0:1935/live'],
    ['Healthy Nested Scheme', 'rtmp://host/live/rtmp&colon&#59%253B//h3/live'],
  ]) {
    const r = await post('/streams', [
      ['name', name], ['playlist_id', PL], ['platform', 'custom'],
      ['rtmp_url', url], ['stream_key', 'key-1111-2222'],
    ]);
    check('create accepts ' + name,
      !/error=/.test(r.location) && !!streamByName(name),
      r.location);
  }
  for (const [name, url] of [
    ['Cred Nested At', 'rtmp://u2:' + PASS + '&commat&#59%253Bh3/live'],
    ['Cred Amp PctBody', 'rtmp://u2&#%33%38;commat;h3/live'],
    ['Cred Colon PctBody', 'rtmp://h3&colon&#%35%39;' + PASS + '/live'],
    ['Cred Nested Scheme', 'rtmp://host/live/rtmp&colon&#59%253B//u2:' + PASS + '@h3/live'],
    ['Cred Port Query', 'rtmp://host/live/rtmp://h3:1935 ' + PASS + '?token=1'],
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
    ['name', 'Sched Cred Nested'], ['playlist_id', PL],
    ['playlist_mode', 'acak'], ['platform', 'custom'],
    ['rtmp_url', 'rtmp://u2&%61mp;commat;h3/live'],
    ['stream_key', 'key-3333'], ['schedule_type', 'once'],
    ['start_at', '2099-01-01T10:00'],
  ]);
  check('schedule create rejects percent-body credential, nothing written',
    /error=/.test(rs.location) && !streamByName('Sched Cred Nested')
      && db.prepare('SELECT COUNT(*) c FROM schedules').get().c === schedBefore,
    rs.location);

  const legacyId = Number(db.prepare(`INSERT INTO streams
    (name, video_id, playlist_id, platform, rtmp_url, stream_key, loop_video, status)
    VALUES ('Legacy Nested Cred', ?, ?, 'custom',
      'rtmp://u2:${PASS}&commat&#59%253Bh3/live',
      'key-legacy39', 0, 'idle')`)
    .run(V, PL).lastInsertRowid);
  for (const p of ['/streams/playlist', '/streams', '/schedules']) {
    const pg = await get(p);
    check('GET ' + p + ' legacy nested password hidden',
      pg.status === 200 && !pg.text.includes(PASS),
      'status=' + pg.status);
  }
  const logPath = path.join(ROOT, 'logs', 'stream-' + legacyId + '.log');
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  fs.writeFileSync(logPath,
    'Opening rtmp://host/live/' + KEY + '/&commat&#59%253Bfrag for writing\n'
    + 'retry rtmp://host/live/' + KEY + '/&#%33%38;commat;frag done\n'
    + 'retry rtmp://h3:1935 ' + PASS + '?token=1 done\n'
    + 'retry rtmp://[::1]&#37;%63%32%a0:1935/live/' + KEY + ' done\n');
  try {
    const log = await get('/streams/' + legacyId + '/log');
    check('log endpoint nested key + password hidden, healthy exact',
      log.status === 200 && !log.text.includes(PASS)
        && !log.text.includes(KEY)
        && !log.text.includes('key-legacy39')
        && log.text.includes('rtmp://[::1]&#37;%63%32%a0:1935/live/***REDACTED***'),
      log.text.slice(0, 200));
  } finally {
    try { fs.unlinkSync(logPath); } catch (_) {}
  }
}

httpMain().then(() => finish(), (e) => {
  console.error('TEST CRASH:', e); failed++; finish();
});
function finish() {
  console.log('round39: ' + passed + ' passed, ' + failed + ' failed');
  try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch (_) {}
  process.exit(failed ? 1 : 0);
}
