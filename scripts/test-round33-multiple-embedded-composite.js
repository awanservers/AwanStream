// Round 33 regression tests (re-reviewer playlist/judul):
//   1. assertValid only checked the FIRST embedded scheme:
//      a healthy first embedded URL (exact or pseudo)
//      covered a second credential-bearing one, which was
//      accepted and written on create. Now every embedded
//      match is checked (exact/pseudo, any glue, any case);
//      healthy multiple embedded URLs stay accepted, the
//      error never echoes the password, nothing is written.
//   2. Writer composite: pseudo credential + a healthy
//      rtmp/ fragment segment (user:live rtmp/live +
//      ss@host) — holdback held only the last scheme-like
//      segment, so the emitted prefix redacted the first
//      fragment and the held segment recombined into
//      rtmp/livess@host. Now every candidate token in the
//      cap window is evaluated, earliest open token holds
//      the whole composite; snapshot and final are safe at
//      every split.
//   3. Partial scheme with a long interleave run (>64
//      chars: r + 100 tabs, rtmp + tabs + %3, tabs between
//      every letter) fell out of the old 64-char partial
//      regex window and leaked the password whole. A
//      table-driven scanner recognises the partial suffix
//      over the last cap (16K) chars, linear time.
//   4. Scheme-like encoding/separator gaps: percent
//      letters (%72tmp, r%74mp), rtmp%5c%5c without colon,
//      and target path separators %5c / fullwidth backslash
//      leaked credential/key. One grammar table now feeds
//      assert/canonical/sanitize/redact/targets/holdback.
//   Exotic scope closed consistently (same table, healthy
//   prose byte-exact): HTML entities (rtmp&#58;//,
//   &#114;tmp, &colon;/&sol;), ZWSP / space / vtab /
//   formfeed interleaving (incl. percent/entity encodings),
//   small/modifier colon + slash lookalikes (﹕ ꞉ ∶ ∕ ⁄ ⧵),
//   double-percent forms. Still ambiguous / out of scope:
//   entities without ';', triple-percent, other unicode
//   lookalikes, and anything beyond the 16K writer cap.
//
//   node scripts/test-round33-multiple-embedded-composite.js

const os = require('os');
const fs = require('fs');
const path = require('path');
const net = require('net');
const Module = require('module');

const ROOT = path.join(__dirname, '..');
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'awanstream-r33-'));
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

// ---- 1. Multiple embedded: healthy first, credential later ----
{
  const healthyFirsts = [
    'rtmp://host2/live', 'rtmps://host2/live',
    'rtmp%3A%2F%2Fhost2/live', 'rtmp:/host2/live',
    '%72tmp://host2/live', 'rtmp%5c%5chost2/live',
    'r tmp://host2/live', 'rtmp%253A%252F%252Fhost2/live',
  ];
  const credSeconds = [
    'rtmp://user2:pass2@host3/live',
    'RTMP://user2:pass2@host3/live',
    'rtmp%3A%2F%2Fuser2:pass2@host3/live',
    '%72tmp://user2:pass2@host3/live',
    'rtmp%5c%5cuser2:pass2@host3/live',
    'rtmp:/user2:pass2@host3/live',
  ];
  const glues = ['/', ')', ']', '}', ',', ';', '|', '=', ':', '.', 'x', ''];
  const bad = [];
  for (const h of healthyFirsts) {
    for (const c of credSeconds) {
      for (const g of glues) {
        const v = 'rtmp://host/live/' + h + g + c;
        if (!rejects(v) || rejectMessage(v).includes('pass2')) {
          bad.push(j(v));
        }
      }
    }
  }
  check('assert multiple embedded healthy+credential matrix ('
    + (healthyFirsts.length * credSeconds.length * glues.length) + ')',
    bad.length === 0, bad.slice(0, 3).join(' | '));
}
check('assert two healthy then credential, healthy multiple accepted',
  rejects('rtmp://host/live/rtmp://host2/live/rtmp://host3/live'
    + '/rtmp://user2:pass2@host4/live')
  && !rejects('rtmp://host/live/rtmp://host2/live/rtmp://host3/live')
  && !rejects('rtmp://host/live/rtmp%3A%2F%2Fhost2/live'
    + '/%72tmp://host3/live')
  && !rejects('rtmp://rtmp/live') && !rejects('rtmp://rtmp:1935/live'));
check('multiple embedded canon/sanitize/redact/targets no leak',
  [
    'rtmp://host/live/rtmp://host2/live/rtmp://user2:pass2@host3/live/KEY33',
    'rtmp://host/live/rtmp%3A%2F%2Fhost2/live)rtmp%3A%2F%2Fuser2:pass2@host3/live/KEY33',
    'rtmp://host/live/%72tmp://host2/live/%72tmp://user2:pass2@host3/live/KEY33',
  ].every((v) => [canon(v), sanitize(v), redact('push ' + v + ' done')]
    .every((o) => !o.includes('pass2'))
    && !redactRtmpTargets('push ' + v + ' done').includes('pass2')
    && !redactRtmpTargets('push ' + v + ' done').includes('KEY33')));
check('canonical multiple embedded equate/differ/idempotent',
  canon('rtmp://host/live/rtmp://host2/live/rtmp://user2:pass2@host3/live')
    === canon('rtmp://host/live/rtmp://host2/live/rtmp://user2:other2@host3/live')
  && canon('rtmp://host/live/rtmp://host2/live/rtmp://user2:pass2@host3/live')
    !== canon('rtmp://host/live/rtmp://host2/live/rtmp://user2:pass2@host4/live')
  && canon(canon('rtmp://host/live/rtmp://host2/live/rtmp://user2:pass2@host3/live'))
    === canon('rtmp://host/live/rtmp://host2/live/rtmp://user2:pass2@host3/live'));

// ---- 2. Writer composite: every split, snapshot + final ----
for (const v of [
  'push rtmp%3A%2F%2Fuser:live rtmp/live' + 'ss@host/live done\n',
  'push rtmp:/user:live rtmp/live' + 'ss@host/live done\n',
  'push rtmp://user:live rtmp/live' + 'ss@host/live done\n',
  'push %72tmp://user:live rtmp/live' + 'ss@host/live done\n',
  'push rtmp%3A%2F%2Fuser:live rtmp%3A%2F%2Fhost2/live '
    + 'ss@host/live done\n',
  'push rtmp%3A%2F%2Fhost/live?token=live rtmp/live'
    + 'ss@host/live done\n',
  'push rtmp%3A%2F%2Fuser:live/rtmp/live' + 'ss@host/live done\n',
  'push rtmp%3A%2F%2Fuser:live frag1 rtmp/live frag2 '
    + 'ss@host/live done\n',
]) {
  const bad = everySplitSafe(v, null, ['livess', 'live rtmp']);
  check('writer composite every split ' + j(v.slice(5, 34)),
    bad === 0, 'bad splits=' + bad);
}
check('writer healthy complete before composite emits exact',
  (() => {
    const v = 'push rtmp://host/live/key done '
      + 'rtmp%3A%2F%2Fuser:live rtmp/live' + 'ss@host/live end\n';
    const { snaps, out } = runChunks([v.slice(0, 60), v.slice(60)]);
    return out === 'push rtmp://host/live/key done '
      + 'rtmp%3A%2F%2F***@host/live end\n'
      && snaps[0].startsWith('push rtmp://host/live/key done')
      && !snaps.some((x) => x.includes('livess'));
  })());

// ---- 3. Partial scheme, long interleave, cap, linear ----
check('holdback long tab interleave partials',
  rtmpHoldbackLength('done r' + '\t'.repeat(100)) === 101
  && rtmpHoldbackLength('done rtmp' + '\t'.repeat(100)) === 104
  && rtmpHoldbackLength('done rtmp' + '\t'.repeat(100) + '%3') === 106
  && rtmpHoldbackLength('done r' + '\t'.repeat(50) + 't'
    + '\t'.repeat(50) + 'm') === 103
  && rtmpHoldbackLength('done rtmp%5') === 6
  && rtmpHoldbackLength('done r%7') === 3
  && rtmpHoldbackLength('done rtmp&#5') === 7
  && rtmpHoldbackLength('done rtmp&col') === 8
  && rtmpHoldbackLength('done rtmp%253') === 8
  && rtmpHoldbackLength('hello for') === 1
  && rtmpHoldbackLength('done alarm') === 0
  && rtmpHoldbackLength('push rtmp://host/live/key done ok') === 0);
check('holdback bounded by cap',
  rtmpHoldbackLength('r' + '\t'.repeat(50000)) <= 16384
  && rtmpHoldbackLength('rtmp%3A%2F%2Fuser:'
    + 'a'.repeat(50000)) <= 16384);
for (const v of [
  'push r' + '\t'.repeat(100) + 'tmp://user2:pass2@host/live/KEY33 done\n',
  'push rtmp' + '\t'.repeat(100) + '://user2:pass2@host/live/KEY33 done\n',
  'push rtmp' + '\t'.repeat(50) + '%3A' + '\t'.repeat(50)
    + '%2F%2Fuser2:pass2@host/live/KEY33 done\n',
  'push r' + '\t'.repeat(40) + 't' + '\t'.repeat(40) + 'm'
    + '\t'.repeat(40) + 'p://user2:pass2@host/live/KEY33 done\n',
  'push rtmp' + '\t'.repeat(100)
    + '%3a%2f%2fuser2:pass2@host/live/KEY33 done\n',
]) {
  const bad = everySplitSafe(v, 'KEY33', ['pass2', 'KEY33']);
  check('writer long-tab partial every split len=' + v.length,
    bad === 0, 'bad splits=' + bad);
}

// ---- 4. Encoding / separator grammar, all surfaces ----
const schemeForms = [
  '%72tmp://', 'r%74mp://', 'rt%6dp://', 'rtm%70://',
  '%52TMP://', 'rtmp%5c%5c', 'rtmp＼＼',
  'rtmp%ef%bc%bc%ef%bc%bc', 'rtmp&#58;//', '&#114;tmp://',
  'rtmp&colon;&sol;&sol;', 'r tmp://', 'r\u200btmp://',
  'r\vtmp://', 'r\ftmp://', 'rtmp﹕//', 'rtmp꞉//',
  'rtmp%253A%252F%252F', '%2572tmp://', 'r%20tmp://',
  'r&#32;tmp://', 'rtmp∕∕', 'rtmp⁄⁄', 'rtmp⧵⧵',
  'rtmp%3A%2F%2F', 'rtmp：／／', 'rtmp:\\\\',
];
{
  const bad = [];
  for (const f of schemeForms) {
    const cred = f + 'user2:pass2@host2/live/KEY33';
    const healthy = f + 'host2/live/KEY33';
    const outs = [
      redact('push ' + cred + ' done'),
      canon('rtmp://host/live/' + cred),
      sanitize('rtmp://host/live/' + cred),
      redactRtmpTargets('push ' + cred + ' done'),
    ];
    if (outs.some((o) => o.includes('pass2'))
      || redactRtmpTargets('push ' + healthy + ' done').includes('KEY33')
      || redact('push ' + healthy + ' done') !== 'push ' + healthy + ' done'
      || !rejects('rtmp://host/live/' + cred)) {
      bad.push(j(f) + ' ' + j(outs));
    }
  }
  check('scheme-like encoding forms x surfaces ('
    + schemeForms.length + ')',
    bad.length === 0, bad.slice(0, 3).join(' | '));
}
{
  const seps = [
    '/', '\\', '／', '＼', '%2f', '%5c', '%ef%bc%8f',
    '%ef%bc%bc', '&#47;', '&#92;', '&sol;', '&bsol;',
    '%252f', '%255c', '∕', '⁄', '⧵',
  ];
  const bad = seps.filter((sep) => {
    const v = 'push rtmp://host' + sep + 'live' + sep + 'KEY33 done';
    return redactRtmpTargets(v).includes('KEY33')
      || redact(v) !== v;
  });
  check('target separator forms key blanking (' + seps.length + ')',
    bad.length === 0, j(bad));
}
check('healthy host/path/query/prose exact',
  !rejects('rtmp://rtmp/live') && !rejects('rtmp://rtmp:1935/live')
  && canon('rtmp://host/rtmp/key@foo') === 'rtmp://host/rtmp/key@foo'
  && canon('rtmp://host/live?token=zz') === 'rtmp://host/live?token=zz'
  && canon('rtmp://host/live/%72tmp://host2/live')
    === 'rtmp://host/live/%72tmp://host2/live'
  && sanitize('rtmp://host/live/%72tmp://host2/live')
    === 'rtmp://host/live/%72tmp://host2/live'
  && redact('hello rtmp: guide, for tmp live, stream alarm done')
    === 'hello rtmp: guide, for tmp live, stream alarm done'
  && redactRtmpTargets('hello rtmp: guide, for tmp live, stream alarm done')
    === 'hello rtmp: guide, for tmp live, stream alarm done'
  && redactRtmpTargets('push rtmp://rtmp/live/KEY33 done')
    === 'push rtmp://rtmp/live/***REDACTED*** done');
for (const v of [
  'push %72tmp://user2:pass2@host/live/KEY33 done\n',
  'push rtmp%5c%5cuser2:pass2@host/live/KEY33 done\n',
  'push rtmp&#58;//user2:pass2@host/live/KEY33 done\n',
  'push r tmp://user2:pass2@host/live/KEY33 done\n',
  'push rtmp%253A%252F%252Fuser2:pass2@host/live/KEY33 done\n',
]) {
  const bad = everySplitSafe(v, 'KEY33', ['pass2', 'KEY33']);
  check('writer encoding form every split ' + j(v.slice(5, 26)),
    bad === 0, 'bad splits=' + bad);
}

// ---- Performance: linear scans ----
{
  const t0 = Date.now();
  for (let i = 0; i < 5; i++) {
    redact('rtmp%3A%2F%2Fhost/live/'.repeat(5000));
    redactRtmpTargets('rtmp%3A%2F%2Fhost/live/'.repeat(5000));
    redactRtmpTargets('rtmp://host/live/key done '.repeat(5000));
    redact('word '.repeat(20000));
    redact('r' + '\t'.repeat(50000) + 'x');
    rtmpHoldbackLength('word '.repeat(20000) + 'r' + '\t'.repeat(5000));
    rtmpHoldbackLength('r' + '\t'.repeat(100000));
    rtmpHoldbackLength('rtmp%3A%2F%2Fuser:pass '.repeat(2000)
      + 'rtmp/live');
  }
  const elapsed = Date.now() - t0;
  check('performance linear', elapsed < 3000, elapsed + 'ms');
}

// ---- HTTP: create/schedule reject multiple embedded ----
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
  process.env.SESSION_SECRET = 'round33-test-secret';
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
    ['Multi Exact',
      'rtmp://host/live/rtmp://host2/live/rtmp://user2:pass2@host3/live'],
    ['Multi Pseudo',
      'rtmp://host/live/rtmp%3A%2F%2Fhost2/live)RTMP%3A%2F%2Fuser2:pass2@host3/live'],
    ['Multi Percent Letter',
      'rtmp://host/live/%72tmp://host2/live/%72tmp://user2:pass2@host3/live'],
  ]) {
    const r = await post('/streams', [
      ['name', name], ['playlist_id', PL], ['platform', 'custom'],
      ['rtmp_url', url], ['stream_key', 'key-1111-2222'],
    ]);
    check('create rejects ' + name + ', no write, error hides password',
      /error=/.test(r.location) && !streamByName(name)
      && !decodeURIComponent(r.location).includes('pass2'),
      r.location);
  }
  const schedBefore = db.prepare('SELECT COUNT(*) c FROM schedules').get().c;
  const rs = await post('/schedules', [
    ['name', 'Sched Multi'], ['playlist_id', PL],
    ['playlist_mode', 'acak'], ['platform', 'custom'],
    ['rtmp_url',
      'rtmp://host/live/rtmp://host2/live/rtmp%5c%5cuser2:pass2@host3/live'],
    ['stream_key', 'key-3333'], ['schedule_type', 'once'],
    ['start_at', '2099-01-01T10:00'],
  ]);
  check('schedule create rejects multiple embedded, nothing written',
    /error=/.test(rs.location) && !streamByName('Sched Multi')
    && db.prepare('SELECT COUNT(*) c FROM schedules').get().c === schedBefore
    && !decodeURIComponent(rs.location).includes('pass2'),
    rs.location);

  const legacyId = Number(db.prepare(`INSERT INTO streams
    (name, video_id, playlist_id, platform, rtmp_url, stream_key, loop_video, status)
    VALUES ('Legacy Multi', ?, ?, 'custom',
      'rtmp://host/live/rtmp://host2/live/rtmp://user2:pass2@host3/live',
      'key-legacy33', 0, 'idle')`)
    .run(V, PL).lastInsertRowid);
  for (const p of ['/streams/playlist', '/streams', '/schedules']) {
    const pg = await get(p);
    check('GET ' + p + ' legacy multiple password hidden',
      pg.status === 200 && !pg.text.includes('pass2')
      && !pg.text.includes('user2'),
      'status=' + pg.status);
  }
  const logPath = path.join(ROOT, 'logs', 'stream-' + legacyId + '.log');
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  fs.writeFileSync(logPath,
    'Opening rtmp://host/live/rtmp://host2/live/rtmp://user2:pass2@host3/live/KEY33 for writing\n'
    + 'retry %72tmp://user2:pass2@host/live/KEY33 done\n'
    + 'retry rtmp%5c%5chost%5clive%5cKEY33 done\n');
  try {
    const log = await get('/streams/' + legacyId + '/log');
    check('log endpoint multiple/encoding password+key hidden',
      log.status === 200 && !log.text.includes('pass2')
      && !log.text.includes('user2') && !log.text.includes('KEY33')
      && !log.text.includes('key-legacy33'),
      log.text.slice(0, 160));
  } finally {
    try { fs.unlinkSync(logPath); } catch (_) {}
  }
}

httpMain().then(() => finish(), (e) => {
  console.error('TEST CRASH:', e); failed++; finish();
});
function finish() {
  console.log('round33: ' + passed + ' passed, ' + failed + ' failed');
  try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch (_) {}
  process.exit(failed ? 1 : 0);
}
