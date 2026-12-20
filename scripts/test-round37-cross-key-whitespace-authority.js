// Round 37 regression tests (re-reviewer36 playlist/judul):
//   Minor 1: target key with a slash before a cross '@'
//   (host/live/KEY/%26#65312;frag, &#38;commat;, %26#64;,
//   &#38;#64;, %26commat;, &amp;#64;) leaked the key in
//   targets / tail / log endpoint: redactTargetPiece cut
//   the piece at the ';' inside the cross entity before
//   blankTargetPiece could blank the key region. Entity /
//   cross units are now content in the boundary scan, the
//   whole key region blanks for cross '@' (and alt colon)
//   with the slash before or after, and healthy prose
//   after a bare ';' / ',' boundary stays exact.
//   Minor 2: healthy whitespace authority was exact
//   embedded but rejected / drifted outer (h3 :/live,
//   h3:&#32;/live, [::1]&#32;/live, h%33 whitespace port,
//   literal ZWSP in the port percent-encoded by sanitize
//   embedded). One healthy-authority parser equalises
//   assert / canonical / sanitize / redact / targets
//   byte-exact outer and embedded, without accepting the
//   credential companions.
//   Declared sisa: triple encodings, entities without
//   ';', lookalikes beyond the tables, beyond 16K cap,
//   whitespace inside host/digit runs (embedded rejects
//   those too).
//
//   node scripts/test-round37-cross-key-whitespace-authority.js

const os = require('os');
const fs = require('fs');
const path = require('path');
const net = require('net');
const Module = require('module');

const ROOT = path.join(__dirname, '..');
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'awanstream-r37-'));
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

const PASS = 'PASS37SECRET';
const KEY = 'KEY37SECRET';

// ---- Minor 1: key slash cross-'@' (and alt colon) ----
// Slash before the cross form, slash after it, both, and
// a fragment segment after it: the whole key region
// blanks, whatever the cross spelling.
const CROSS_AT = [
  '%26#65312;', '&#38;commat;', '%26#64;', '&#38;#64;',
  '%26commat;', '&amp;#64;', '%26#x40;', '&#38;#xFF20;',
  '&commat%3B', '&%2364;', '&#64%3B', '&#00000064;',
  '%26#0000064;', '%26commat%3B', '&#38;#0065312;',
];
const CROSS_COLON = [
  '%26colon;', '&#38;colon;', '&amp;#58;', '%3A', '&#58;',
  '&colon;', '：', '%26#58;',
];
for (const f of [...CROSS_AT, ...CROSS_COLON]) {
  for (const t of [
    'x rtmp://host/live/' + KEY + '/' + f + 'frag y',
    'x rtmp://host/live/' + KEY + f + '/frag y',
    'x rtmp://host/live/' + KEY + '/' + f + '/frag y',
    'x rtmp://host/live/' + KEY + f + 'frag/x y',
    'x rtmp://host/app/live/' + KEY + '/' + f + 'frag y',
  ]) {
    check('targets key cross blanked: ' + t,
      !redactRtmpTargets(t).includes(KEY), redactRtmpTargets(t));
  }
}
// Prose after a bare boundary stays exact; the key
// before it still blanks. An entity inside the app
// segment is content and the app stays exact.
for (const [t, want] of [
  ['x rtmp://host/live/' + KEY + ';contact admin@example.com y',
    'x rtmp://host/live/***REDACTED***;contact admin@example.com y'],
  ['x rtmp://host/live/' + KEY + ',done y',
    'x rtmp://host/live/***REDACTED***,done y'],
  ['x rtmp://host/live/' + KEY + '/%26#64;frag;prose y',
    null],
  ['x rtmp://host/li&amp;ve/' + KEY + ' y',
    'x rtmp://host/li&amp;ve/***REDACTED*** y'],
  ['x rtmp://host/app/live/' + KEY + ' y',
    'x rtmp://host/app/live/***REDACTED*** y'],
]) {
  const got = redactRtmpTargets(t);
  check('targets prose healthy: ' + t,
    !got.includes(KEY) && (want === null
      ? got.endsWith(';prose y') : got === want), got);
}
// Tail (log endpoint path): cross key forms hide.
{
  const logsDir = path.join(TMP_DIR, 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  fs.writeFileSync(path.join(logsDir, 'stream-7.log'),
    'push rtmp://host/live/' + KEY + '/%26#65312;frag done\n'
    + 'push rtmp://host/live/' + KEY + '/&#38;commat;frag done\n'
    + 'push rtmp://host/live/' + KEY + '&amp;#64;/frag done\n'
    + 'push rtmp://h3 :/live/' + KEY + ' done\n'
    + 'push rtmp://host/live/rtmp://h3:\u200b1935/live/' + KEY + ' done\n');
  const tail = createLogRedactor({
    db: { prepare: () => ({ get: () => null }) }, logsDir,
  }).tailLog(7);
  check('tailLog hides cross key, healthy authority exact',
    !tail.includes(KEY)
      && tail.includes('rtmp://h3 :/live/***REDACTED***')
      && tail.includes('rtmp://h3:\u200b1935/live/***REDACTED***'),
    tail);
}

// ---- Minor 2: healthy whitespace authority ----
// Outer and embedded: assert accepts, canonical /
// sanitize / redact byte-exact, targets blank only the
// key and keep the authority exact.
const HEALTHY_AUTH = [
  'h3 :', 'h3:&#32;', '[::1]&#32;', 'h3 : ', 'h3: ',
  '[::1] ', 'h3&#32;:', 'h3%20:', '[::1]%20',
  '[::1]&#x20;', 'h%33 : 1935', 'h%33: 1935',
  'h%33 :1935', '%683 : 1935', 'h%33 %3A 1935',
  'h%33 :', 'h%33:&#32;', '[::1] :', '[::1]:&#32;',
  'h3 :&#32;', 'h3:\u00a0', 'h3\u00a0:', ' h3:1935',
  ' h3', '%20h3:1935', '\u00a0h3:1935', 'h3 ',
  'h3:1935\u200b', 'h3:\u200b1935', 'h3\u200b:1935',
  'h3:\u200c1935', 'h3:\u200d1935', 'h3:\u20601935',
  'h3\u200b', 'h3:\u200b', '[::1]\u200b:1935',
  '\u200bh3:1935', 'h3:1935%e2%80%8b', 'h3:%e2%80%8b1935',
  'h3 : 1935', 'h3&#32;:&#32;1935', '[::1] : 1935',
];
for (const auth of HEALTHY_AUTH) {
  for (const u of [
    'rtmp://' + auth + '/live',
    'rtmp://host/live/rtmp://' + auth + '/live',
  ]) {
    check('healthy ws authority exact ' + JSON.stringify(u),
      !rejects(u) && sanitize(u) === u && redact(u) === u
        && canon(u) === u && canon(canon(u)) === u
        && redactRtmpTargets(u + '/' + KEY) === u + '/***REDACTED***',
      'rej=' + rejects(u) + ' san=' + JSON.stringify(sanitize(u))
        + ' can=' + JSON.stringify(canon(u))
        + ' red=' + JSON.stringify(redact(u))
        + ' tgt=' + JSON.stringify(redactRtmpTargets(u + '/' + KEY)));
  }
}
// Canonical identity: healthy whitespace forms stay
// distinct from the clean twin and from each other;
// differing passwords in the companion form equate.
check('canonical healthy ws identity',
  canon('rtmp://h3 :/live') === 'rtmp://h3 :/live'
    && !sameRtmpTarget(
      { url: 'rtmp://h3 :/live', key: 'K1' },
      { url: 'rtmp://h3/live', key: 'K1' })
    && sameRtmpTarget(
      { url: 'rtmp://u2 : ' + PASS + ' @h3/live', key: 'K1' },
      { url: 'rtmp://u2 : OTHERPASS @h3/live', key: 'K1' }));

// Credential companions: never accepted, never shown.
for (const auth of [
  'u2 : ' + PASS + ' @h3', 'u2:&#32;' + PASS + '@h3',
  'h%33 : ' + PASS + '@h3', 'u2 : 1935@h3',
  'h3 : ' + PASS, 'h3:&#32;' + PASS,
  '[::1]&#32;' + PASS + '@h3', 'u2\u200b:' + PASS + '@h3',
  'u2:' + PASS + '\u200b@h3', 'h3:1935\u200b@h3',
  ' u2:' + PASS + '@h3', 'h3:19\u200b35',
]) {
  for (const u of [
    'rtmp://' + auth + '/live',
    'rtmp://host/live/rtmp://' + auth + '/live',
  ]) {
    const surfaces = [
      sanitize(u), canon(u), redact(u),
      redactRtmpTargets(u + '/' + KEY),
    ];
    check('credential companion rejected+hidden ' + JSON.stringify(u),
      rejects(u)
        && surfaces.every((v) => !v.includes(PASS) && !v.includes(KEY)),
      surfaces.join(' | '));
  }
}
for (const [name, line] of [
  ['ws credential', 'push rtmp://u2 : ' + PASS + ' @h3/live done'],
  ['zwsp credential', 'push rtmp://host/live/rtmp://u2:' + PASS + '\u200b@h3/live done'],
  ['cross key', 'push rtmp://host/live/' + KEY + '/%26#65312;frag done'],
]) {
  check('writer every split safe: ' + name,
    everySplitSafe(line, KEY, [PASS]) === 0);
  check('holdback holds token: ' + name,
    rtmpHoldbackLength(line.slice(0, -5)) > 0);
}

// Mayor 36 cross canonical spot-check (no regression).
{
  const a = 'rtmp://host/live/rtmp://u2%26#65306;' + PASS + '%26#65312;h3/live';
  const b = 'rtmp://u2&#0032;:' + PASS + '&#0032;@h3/live';
  check('round36 cross canonical no regression',
    rejects(a) && rejects(b)
      && !sanitize(a).includes(PASS) && !canon(a).includes(PASS)
      && canon(b) === 'rtmp://***@h3/live'
      && !redactRtmpTargets(a + '/' + KEY).includes(KEY));
}

// ---- Performance: linear on dense cross/whitespace ----
{
  const t0 = Date.now();
  for (let i = 0; i < 5; i++) {
    redactRtmpTargets('rtmp://host/live/KEY/%26#65312;frag done '.repeat(5000));
    redactRtmpTargets('rtmp://host/live/KEY/&#38;commat;frag done '.repeat(5000));
    redactRtmpTargets('rtmp://host/live/KEY/&amp;#64;/frag done '.repeat(5000));
    redactRtmpTargets('rtmp://h3 :/live/key done '.repeat(5000));
    redactRtmpTargets('rtmp://host/live/rtmp://h3:\u200b1935/live/key done '.repeat(2000));
    redact('rtmp://u2 : pass @h3/live '.repeat(5000));
    redact('%26#65312;'.repeat(20000));
    redact('&#38;commat;'.repeat(20000));
    sanitize('rtmp://host/live/rtmp://h3:\u200b1935/live');
    canon('rtmp://h%33 : 1935/live');
  }
  const elapsed = Date.now() - t0;
  check('performance linear', elapsed < 4000, elapsed + 'ms');
}

// ---- HTTP: create accepts healthy, rejects credential,
// legacy display/log hide cross key ----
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
  process.env.SESSION_SECRET = 'test-secret-round37';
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
    ['Healthy Empty Port', 'rtmp://h3 :/live'],
    ['Healthy Entity Port', 'rtmp://h3:&#32;/live'],
    ['Healthy Bracket WS', 'rtmp://[::1]&#32;/live'],
    ['Healthy Pct Host', 'rtmp://h%33 : 1935/live'],
    ['Healthy ZWSP Port', 'rtmp://h3:\u200b1935/live'],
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
    ['Cred WS', 'rtmp://u2 : ' + PASS + ' @h3/live'],
    ['Cred Entity', 'rtmp://h3:&#32;' + PASS + '/live'],
    ['Cred ZWSP', 'rtmp://host/live/rtmp://u2:' + PASS + '\u200b@h3/live'],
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
    ['name', 'Sched Cred WS'], ['playlist_id', PL],
    ['playlist_mode', 'acak'], ['platform', 'custom'],
    ['rtmp_url', 'rtmp://u2 : ' + PASS + ' @h3/live'],
    ['stream_key', 'key-3333'], ['schedule_type', 'once'],
    ['start_at', '2099-01-01T10:00'],
  ]);
  check('schedule create rejects ws credential, nothing written',
    /error=/.test(rs.location) && !streamByName('Sched Cred WS')
      && db.prepare('SELECT COUNT(*) c FROM schedules').get().c === schedBefore
      && !decodeURIComponent(rs.location).includes(PASS),
    rs.location);

  const legacyId = Number(db.prepare(`INSERT INTO streams
    (name, video_id, playlist_id, platform, rtmp_url, stream_key, loop_video, status)
    VALUES ('Legacy WS Cred', ?, ?, 'custom',
      'rtmp://u2 : ${PASS} @h3/live',
      'key-legacy37', 0, 'idle')`)
    .run(V, PL).lastInsertRowid);
  for (const p of ['/streams/playlist', '/streams', '/schedules']) {
    const pg = await get(p);
    check('GET ' + p + ' legacy ws password hidden',
      pg.status === 200 && !pg.text.includes(PASS),
      'status=' + pg.status);
  }
  const logPath = path.join(ROOT, 'logs', 'stream-' + legacyId + '.log');
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  fs.writeFileSync(logPath,
    'Opening rtmp://host/live/' + KEY + '/%26#65312;frag for writing\n'
    + 'retry rtmp://host/live/' + KEY + '/&#38;commat;frag done\n'
    + 'retry rtmp://u2 : ' + PASS + ' @h3/live/' + KEY + ' done\n'
    + 'retry rtmp://h3 :/live/' + KEY + ' done\n');
  try {
    const log = await get('/streams/' + legacyId + '/log');
    check('log endpoint cross key + ws password hidden, healthy exact',
      log.status === 200 && !log.text.includes(PASS)
        && !log.text.includes(KEY)
        && !log.text.includes('key-legacy37')
        && log.text.includes('rtmp://h3 :/live/***REDACTED***'),
      log.text.slice(0, 200));
  } finally {
    try { fs.unlinkSync(logPath); } catch (_) {}
  }
}

httpMain().then(() => finish(), (e) => {
  console.error('TEST CRASH:', e); failed++; finish();
});
function finish() {
  console.log('round37: ' + passed + ' passed, ' + failed + ' failed');
  try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch (_) {}
  process.exit(failed ? 1 : 0);
}
