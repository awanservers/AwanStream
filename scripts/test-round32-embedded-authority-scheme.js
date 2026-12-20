// Round 32 regression tests (re-reviewer playlist/judul):
//   Minor: a second scheme nested in AUTHORITY position
//     (rtmp://rtmp://user2:pass2@host2/live, and the
//     rtmps/xrtmp/)rtmp glue variants) parsed as host
//     "rtmp" + path "//user2:pass2@host2/live": assertValid
//     accepted it, canonical/sanitize assembly dropped the
//     embedded colon (rtmp//user2:pass2@...) and leaked,
//     redact treated authority "rtmp:" as healthy host:port
//     and left the token intact, targets/tail blanked only
//     the key. Now: assertValid rejects nested authority
//     schemes and credential-bearing embedded scheme-like
//     forms anywhere; canonical/sanitize bypass assembly
//     for nested forms and redact the raw value; redact
//     splits an authority-position embedded scheme (unless
//     the prefix shows it is password/query content);
//     scheme-like forms (percent rtmp%3A%2F%2F, fullwidth
//     rtmp：／／ incl. encoded, backslash rtmp:\\, tab-
//     interleaved, slash variants rtmp:/ rtmp// rtmp///
//     rtmp:) redact credential/query tokens on every
//     surface incl. holdback splits and target key
//     blanking. Healthy exactness kept: host literally
//     named rtmp, rtmp:1935, healthy embedded URL, key@foo,
//     main query exactness, healthy prose.
//   Accepted sisa: 16K holdback cap snapshot and ambiguous
//     fragments before a new scheme (round 31).
//
//   node scripts/test-round32-embedded-authority-scheme.js

const os = require('os');
const fs = require('fs');
const path = require('path');
const net = require('net');
const Module = require('module');

const ROOT = path.join(__dirname, '..');
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'awanstream-r32-'));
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
const j = (v) => JSON.stringify(v);
const {
  assertValidRtmpUrl, sanitizeRtmpUrl: sanitize,
  redactRtmpCredentials: redact, canonicalRtmpUrl: canon,
  rtmpHoldbackLength,
} = require(path.join(ROOT, 'src', 'rtmpUrl'));
const { redactRtmpTargets, makeRedactingStream } =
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

// ---- Nested authority: reviewer reproductions, exact ----
const nested = [
  'rtmp://rtmp://user2:pass2@host2/live',
  'rtmp://rtmps://user2:pass2@host2/live',
  'rtmps://rtmp://user2:pass2@host2/live',
  'rtmp://xrtmp://user2:pass2@host2/live',
  'rtmp://)rtmp://user2:pass2@host2/live',
];
for (const v of nested) {
  const embedded = v.slice(0, v.indexOf('user2'))
    + '***@host2/live';
  check('nested authority all surfaces ' + v,
    rejects(v)
    && canon(v) === embedded
    && sanitize(v) === embedded
    && redact('push ' + v + '/KEY31 done')
      === 'push ' + embedded + '/KEY31 done'
    && redactRtmpTargets('push ' + v + '/KEY31 done')
      === 'push ' + embedded + '/***REDACTED*** done',
    j([canon(v), sanitize(v),
      redact('push ' + v + '/KEY31 done'),
      redactRtmpTargets('push ' + v + '/KEY31 done')]));
}
check('nested authority case variants',
  rejects('RTMP://RTMP://user2:pass2@host2/live')
  && canon('RTMP://RTMP://user2:pass2@host2/live')
    === 'rtmp://RTMP://***@host2/live'
  && sanitize('RTMP://RtMpS://user2:pass2@host2/live')
    === 'RTMP://RtMpS://***@host2/live'
  && !redact('push RTMP://RTMP://user2:pass2@host2/live done')
    .includes('pass2'));

// ---- Prefix glue matrix: every ASCII punct/space/control ----
{
  const glues = [...'!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~',
    ' ', '\t', '\u0001', 'x', 'Z', '9', 'é', ''];
  const bad = [];
  for (const g of glues) {
    const v = 'rtmp://' + g + 'rtmp://user2:pass2@host2/live';
    const outs = [canon(v), sanitize(v),
      redact('push ' + v + '/KEY31 done'),
      redactRtmpTargets('push ' + v + '/KEY31 done')];
    if (!rejects(v) || outs.some((o) => o.includes('pass2'))
      || outs[3].includes('KEY31')) {
      bad.push(j(g) + ' ' + j(outs));
    }
  }
  check('nested prefix glue matrix (' + glues.length + ')',
    bad.length === 0, bad.slice(0, 3).join(' | '));
}

// ---- Healthy nested / embedded / host named rtmp exact ----
check('healthy nested authority preserved, save rejected',
  rejects('rtmp://rtmp://host2/live')
  && canon('rtmp://rtmp://host2/live') === 'rtmp://rtmp://host2/live'
  && sanitize('rtmp://xrtmp://host2/live')
    === 'rtmp://xrtmp://host2/live'
  && redact('push rtmp://rtmp://host2/live done')
    === 'push rtmp://rtmp://host2/live done');
check('healthy host named rtmp exact everywhere',
  !rejects('rtmp://rtmp/live') && !rejects('rtmp://rtmp:1935/live')
  && canon('rtmp://rtmp/live') === 'rtmp://rtmp/live'
  && canon('rtmp://rtmp:1935/live') === 'rtmp://rtmp/live'
  && sanitize('rtmp://rtmp:1935/live') === 'rtmp://rtmp:1935/live'
  && redact('push rtmp://rtmp/live/KEY31 done')
    === 'push rtmp://rtmp/live/KEY31 done'
  && redactRtmpTargets('push rtmp://rtmp/live/KEY31 done')
    === 'push rtmp://rtmp/live/***REDACTED*** done');
check('healthy embedded path + key@foo + main query exact',
  !rejects('rtmp://host/live/key)rtmp://host2/live/key2')
  && canon('rtmp://host/live/key)rtmp://host2/live/key2')
    === 'rtmp://host/live/key)rtmp://host2/live/key2'
  && canon('rtmp://host/rtmp/key@foo')
    === 'rtmp://host/rtmp/key@foo'
  && sanitize('rtmp://host/live/key@foo')
    === 'rtmp://host/live/key@foo'
  && canon('rtmp://host/live?token=zz')
    === 'rtmp://host/live?token=zz'
  && canon('rtmp://rtmp/live?token=zz')
    === 'rtmp://rtmp/live?token=zz'
  && redact('hello rtmp: guide, stream alarm done')
    === 'hello rtmp: guide, stream alarm done');

// ---- Canonical gate: equate password, differ host/clean ----
check('canonical nested equate/differ/idempotent',
  canon('rtmp://rtmp://user2:pass2@host2/live')
    === canon('rtmp://rtmp://user2:other2@host2/live')
  && canon('rtmp://rtmp://user2:pass2@host2/live')
    !== canon('rtmp://rtmp://user2:pass2@host3/live')
  && canon('rtmp://rtmp://user2:pass2@host2/live')
    !== canon('rtmp://host2/live')
  && canon(canon('rtmp://rtmp://user2:pass2@host2/live'))
    === canon('rtmp://rtmp://user2:pass2@host2/live')
  && canon('rtmp://rtmp://host2/live/')
    === 'rtmp://rtmp://host2/live');

// ---- Query/fragment/userinfo-delimiter variants ----
{
  const vs = [
    'rtmp://host/live?next=rtmp://user2:pass2@host2/live',
    'rtmp://host/live#rtmp://user2:pass2@host2/live',
    'rtmp://host?rtmp://user2:pass2@host2/live',
    'rtmp://rtmp://user2;pass2@host2/live',
    'rtmp://rtmp://user2:pa/ss@x/y@host2/live',
    "rtmp://rtmp://user2:pa'ss@host2/live",
    'rtmp://rtmp://user2:pa ss@host2/live',
    'rtmp://user:pa@ssrtmp://x@host/live',
    'rtmp://user@rtmp://pass@host/live',
    'rtmp://rtmp://host2/live?token=zz',
  ];
  const bad = vs.filter((v) => !rejects(v)
    || [canon(v), sanitize(v), redact('push ' + v + ' done'),
      redactRtmpTargets('push ' + v + '/KEY31 done')]
      .some((o) => o.includes('pass2') || o.includes('KEY31')));
  check('query/fragment/delimiter nested variants',
    bad.length === 0, j(bad));
}

// ---- Scheme-like (pseudo) forms, all surfaces ----
const pseudos = [
  'rtmp%3A%2F%2F', 'rtmp%3a%2f%2f', 'rtmp：／／',
  'ｒｔｍｐ：／／', 'rtmp:\\\\', 'rtmp:\\/', 'rtmp:/\\',
  'r\ttmp://', 'rtmp\t://', 'rtmp:\t//', 'rtmp:/',
  'rtmp//', 'rtmp///', 'rtmp:', 'rtmps%3A%2F%2F',
  'RTMP%3A%2F%2F',
  'rtmp%ef%bc%9a%ef%bc%8f%ef%bc%8f',
  '%ef%bd%92%ef%bd%94%ef%bd%8d%ef%bd%90'
    + '%ef%bc%9a%ef%bc%8f%ef%bc%8f',
];
{
  const bad = [];
  for (const p of pseudos) {
    for (const v of [
      'rtmp://host/live/' + p + 'user2:pass2@host2/live',
      p + 'user2:pass2@host2/live',
      'rtmp://' + p + 'user2:pass2@host2/live',
    ]) {
      const outs = [canon(v), sanitize(v),
        redact('push ' + v + '/KEY31 done'),
        redactRtmpTargets('push ' + v + '/KEY31 done')];
      if (outs.some((o) => o.includes('pass2'))) {
        bad.push(j(v) + ' ' + j(outs));
      }
      // Save path: only a well-formed outer URL reaches
      // assert; embedded credential forms must reject.
      if (v.startsWith('rtmp://host/') && !rejects(v)) {
        bad.push(j(v) + ' assert valid');
      }
    }
  }
  check('pseudo-scheme forms x positions (' + pseudos.length + ')',
    bad.length === 0, bad.slice(0, 3).join(' | '));
}
check('pseudo healthy preserved',
  canon('rtmp://host/live/rtmp%3A%2F%2Fhost2/live')
    === 'rtmp://host/live/rtmp%3A%2F%2Fhost2/live'
  && redact('push rtmp%3A%2F%2Fhost2/live done')
    === 'push rtmp%3A%2F%2Fhost2/live done'
  && !rejects('rtmp://host/live/rtmp%3A%2F%2Fhost2/live'));
check('targets pseudo key blanking + separators',
  redactRtmpTargets('push rtmp%3A%2F%2Fhost/live/KEY31 done')
    === 'push rtmp%3A%2F%2Fhost/live/***REDACTED*** done'
  && redactRtmpTargets('push rtmp:\\\\host\\live\\KEY31 done')
    === 'push rtmp:\\\\host\\live\\***REDACTED*** done'
  && redactRtmpTargets('push rtmp%3A%2F%2Fhost%2Flive%2FKEY31 done')
    === 'push rtmp%3A%2F%2Fhost%2Flive%2F***REDACTED*** done'
  && redactRtmpTargets('push rtmp：／／host／live／KEY31 done')
    === 'push rtmp：／／host／live／***REDACTED*** done');

// ---- Writer: every split, nested + pseudo (round 31 kept) ----
for (const form of [
  'rtmp://rtmp://user2:pass2@host2/live/KEY31',
  'rtmp://xrtmp://user2:pass2@host2/live/KEY31',
  'rtmp%3A%2F%2Fuser2:pass2@host2/live/KEY31',
  'rtmp：／／user2:pass2@host2/live/KEY31',
  'ｒｔｍｐ：／／user2:pass2@host2/live/KEY31',
  'rtmp:\\\\user2:pass2@host2/live/KEY31',
  'r\ttmp://user2:pass2@host2/live/KEY31',
  'rtmp:/user2:pass2@host2/live/KEY31',
  'rtmp%ef%bc%9a%ef%bc%8f%ef%bc%8fuser2:pass2@host2/live/KEY31',
]) {
  const v = 'push ' + form + ' done\n';
  let bad = 0;
  for (let i = 0; i <= v.length; i++) {
    const { snaps, out } = runChunks([v.slice(0, i), v.slice(i)], 'KEY31');
    if (out.includes('pass2') || out.includes('KEY31')
      || snaps.some((x) => x.includes('pass2') || x.includes('KEY31'))) bad++;
  }
  check('writer every split ' + j(form.slice(0, 24)), bad === 0,
    'bad splits=' + bad);
}
check('holdback partial scheme-like suffixes',
  rtmpHoldbackLength('done rtmp%') === 5
  && rtmpHoldbackLength('done rtmp%3') === 6
  && rtmpHoldbackLength('done rtmp%3a%2') === 9
  && rtmpHoldbackLength('done rtmp:') === 5
  && rtmpHoldbackLength('done rtmp/') === 5
  && rtmpHoldbackLength('done rtmp：／') === 6
  && rtmpHoldbackLength('done rtmp%ef%bc%9') === 12
  && rtmpHoldbackLength('hello for') === 1
  && rtmpHoldbackLength('done alarm') === 0
  && rtmpHoldbackLength('push rtmp://host/live/key done ok') === 0);

// ---- Performance: scans stay linear ----
{
  const t0 = Date.now();
  for (let i = 0; i < 10; i++) {
    redact('word '.repeat(20000));
    redactRtmpTargets('rtmp://host/live/key done '.repeat(5000));
    rtmpHoldbackLength('word '.repeat(20000) + 'rtmp%3');
    canon('rtmp://host/live/' + 'a'.repeat(50000));
  }
  const elapsed = Date.now() - t0;
  check('performance linear', elapsed < 3000, elapsed + 'ms');
}

// ---- HTTP: create rejects, legacy HTML/log endpoint clean ----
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
  process.env.SESSION_SECRET = 'round32-test-secret';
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
    ['Nested Cred', 'rtmp://rtmp://user2:pass2@host2/live'],
    ['Pseudo Cred', 'rtmp://host/live/rtmp%3A%2F%2Fuser2:pass2@host2/live'],
  ]) {
    const r = await post('/streams', [
      ['name', name], ['playlist_id', PL], ['platform', 'custom'],
      ['rtmp_url', url], ['stream_key', 'key-1111-2222'],
    ]);
    check('create rejects ' + name + ', error hides password',
      /error=/.test(r.location) && !streamByName(name)
      && !decodeURIComponent(r.location).includes('pass2'),
      r.location);
  }
  const schedBefore = db.prepare('SELECT COUNT(*) c FROM schedules').get().c;
  const rs = await post('/schedules', [
    ['name', 'Sched Nested'], ['playlist_id', PL],
    ['playlist_mode', 'acak'], ['platform', 'custom'],
    ['rtmp_url', 'rtmp://xrtmp://user2:pass2@host2/live'],
    ['stream_key', 'key-3333'], ['schedule_type', 'once'],
    ['start_at', '2099-01-01T10:00'],
  ]);
  check('schedule create rejects nested, nothing written',
    /error=/.test(rs.location) && !streamByName('Sched Nested')
    && db.prepare('SELECT COUNT(*) c FROM schedules').get().c === schedBefore
    && !decodeURIComponent(rs.location).includes('pass2'),
    rs.location);

  const legacyId = Number(db.prepare(`INSERT INTO streams
    (name, video_id, playlist_id, platform, rtmp_url, stream_key, loop_video, status)
    VALUES ('Legacy Nested', ?, ?, 'custom',
      'rtmp://rtmp://user2:pass2@host2/live', 'key-legacy32', 0, 'idle')`)
    .run(V, PL).lastInsertRowid);
  for (const p of ['/streams/playlist', '/streams', '/schedules']) {
    const pg = await get(p);
    check('GET ' + p + ' legacy nested password hidden',
      pg.status === 200 && !pg.text.includes('pass2')
      && !pg.text.includes('user2'),
      'status=' + pg.status);
  }
  const logPath = path.join(ROOT, 'logs', 'stream-' + legacyId + '.log');
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  fs.writeFileSync(logPath,
    'Opening rtmp://rtmp://user2:pass2@host2/live/KEY31 for writing\n'
    + 'retry rtmp%3A%2F%2Fuser2:pass2@host2/live/KEY31 done\n');
  try {
    const log = await get('/streams/' + legacyId + '/log');
    check('log endpoint nested/pseudo password+key hidden',
      log.status === 200 && !log.text.includes('pass2')
      && !log.text.includes('user2') && !log.text.includes('KEY31')
      && !log.text.includes('key-legacy32'),
      log.text.slice(0, 160));
  } finally {
    try { fs.unlinkSync(logPath); } catch (_) {}
  }
}

httpMain().then(() => finish(), (e) => {
  console.error('TEST CRASH:', e); failed++; finish();
});
function finish() {
  console.log('round32: ' + passed + ' passed, ' + failed + ' failed');
  try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch (_) {}
  process.exit(failed ? 1 : 0);
}
