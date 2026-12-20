// Round 38 regression tests (re-reviewer37 playlist/judul):
//   Mayor: the first entity of a cross form terminated
//   by %3B (&#38%3Bcommat;, &amp%3B#64;, &#x26%3Bcommat;,
//   &amp%3Bcommat;, &#38%3B#64;, %26%3Bcommat;,
//   &%2338%3Bcommat;, colon variants, %26%23%36%34;)
//   leaked the key in targets (slash before the key)
//   and the password in sanitize/canonical outer. Every
//   entity terminator may now be percent (%3B), entity
//   (&#59;/&semi;) or double-percent (%253B) in every
//   grammar position (scheme letter/colon/separator,
//   colon/@, interleave), the entity body may be
//   percent-encoded, and the target boundary scan
//   skips the whole cross unit through its final
//   terminator (literal ';' included), never stopping
//   at the inner %3B.
//   Minor 1: percent-UTF8 whitespace before the port
//   colon (h3%c2%a0:1935, ZWSP/ideographic/em kin,
//   h%33 variant) drifted canonical outer (port lost,
//   same target as the portless twin) while embedded
//   stayed exact. It is interleave, not host bytes:
//   assert/canonical/sanitize/redact/targets exact
//   and distinct, outer and embedded.
//   Minor 2: literal whitespace after the port digits
//   before a password fragment (h3:1935 PASS/live)
//   showed in canonical/redact and was accepted
//   embedded, while entity/ZWSP/percent forms were
//   safe. It is the same credential companion; plain
//   prose after a port stays exact.
//   Declared sisa: triple encodings, entities without
//   a terminator, lookalikes beyond the tables, beyond
//   the 16K writer cap, whitespace inside host/digit
//   runs.
//
//   node scripts/test-round38-cross-terminator-percent-whitespace.js

const os = require('os');
const fs = require('fs');
const path = require('path');
const net = require('net');
const Module = require('module');

const ROOT = path.join(__dirname, '..');
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'awanstream-r38-'));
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

const PASS = 'PASS38SECRET';
const KEY = 'KEY38SECRET';

// ---- Mayor: cross terminator %3B / entity / double ----
// '@' forms: first-entity %3B, percent body, final
// terminator percent/entity/double.
const CROSS_AT = [
  '&#38%3Bcommat;', '&amp%3B#64;', '&#x26%3Bcommat;',
  '&amp%3Bcommat;', '&#38%3B#64;', '%26%3Bcommat;',
  '&%2338%3Bcommat;', '%26%23%36%34;', '&commat&#59;',
  '&commat%253B', '&commat&semi;', '&#38&#59;commat;',
  '&amp&semi;#64;', '&#38%253Bcommat;', '%26commat&#59;',
  '&%63ommat;', '&#%36%34;', '%26amp;commat;',
  '&amp%3Bcommat%3B', '&#38%3B#x40;',
];
const CROSS_COLON = [
  '&#38%3Bcolon;', '&amp%3B#58;', '%26%3Bcolon;',
  '&%2338%3Bcolon;', '%26%23%35%38;', '&colon&#59;',
  '&colon%253B', '&#38&#59;colon;', '&%63olon;',
];
for (const f of CROSS_AT) {
  for (const u of [
    'rtmp://u2:' + PASS + f + 'h3/live',
    'rtmp://host/live/rtmp://u2:' + PASS + f + 'h3/live',
    'rtmp://u2' + f + 'h3/live',
    'rtmp://host/live/rtmp://u2' + f + 'h3/live',
  ]) {
    const surfaces = [
      sanitize(u), canon(u), redact(u),
      redactRtmpTargets(u + '/' + KEY + ' done'),
    ];
    check('cross-at credential rejected+hidden ' + u,
      rejects(u)
        && surfaces.every((v) => !v.includes(PASS) && !v.includes(KEY)),
      surfaces.join(' | '));
  }
}
for (const f of CROSS_COLON) {
  for (const u of [
    'rtmp://u2' + f + PASS + '@h3/live',
    'rtmp://host/live/rtmp://u2' + f + PASS + '@h3/live',
    'rtmp://h3' + f + PASS + '/live',
    'rtmp://host/live/rtmp://h3' + f + PASS + '/live',
  ]) {
    const surfaces = [
      sanitize(u), canon(u), redact(u),
      redactRtmpTargets(u + ' done'),
    ];
    check('cross-colon credential rejected+hidden ' + u,
      rejects(u) && surfaces.every((v) => !v.includes(PASS)),
      surfaces.join(' | '));
  }
  // Healthy cross-colon port stays exact and accepted.
  for (const u of [
    'rtmp://h3' + f + '1935/live',
    'rtmp://host/live/rtmp://h3' + f + '1935/live',
  ]) {
    check('healthy cross-colon port exact ' + u,
      !rejects(u) && sanitize(u) === u && redact(u) === u
        && canon(canon(u)) === canon(u)
        && redactRtmpTargets(u + '/' + KEY) === u + '/***REDACTED***',
      'rej=' + rejects(u) + ' san=' + sanitize(u)
        + ' can=' + canon(u)
        + ' tgt=' + redactRtmpTargets(u + '/' + KEY));
  }
}
// Targets: slash before/after the cross form, the
// whole key region blanks; prose after a bare
// boundary stays exact.
for (const f of [...CROSS_AT, ...CROSS_COLON]) {
  for (const t of [
    'x rtmp://host/live/' + KEY + '/' + f + 'frag y',
    'x rtmp://host/live/' + KEY + f + '/frag y',
    'x rtmp://host/live/' + KEY + '/' + f + '/frag y',
    'x rtmp://host/app/live/' + KEY + '/' + f + 'frag y',
  ]) {
    check('targets key cross-terminator blanked: ' + t,
      !redactRtmpTargets(t).includes(KEY), redactRtmpTargets(t));
  }
}
for (const [t, want] of [
  ['x rtmp://host/live/' + KEY + ';contact admin@example.com y',
    'x rtmp://host/live/***REDACTED***;contact admin@example.com y'],
  ['x rtmp://host/live/' + KEY + ',done y',
    'x rtmp://host/live/***REDACTED***,done y'],
  ['x rtmp://host/li&amp%3Bve/' + KEY + ' y', null],
]) {
  const got = redactRtmpTargets(t);
  check('targets prose healthy: ' + t,
    !got.includes(KEY) && (want === null || got === want), got);
}
// Scheme letter / colon / separator / interleave
// positions carry the same terminator grammar.
const SCHEMES = [
  '&#38%3B#114;tmp://', 'rtmp&#38%3Bcolon;//',
  'rtmp&colon&#59;//', 'rtmp%26%3Bcolon;//',
  'rtmp&#38%3Bsol;&#38%3Bsol;',
  'rtmp&colon%253B&sol%253B&sol%253B',
  '%26%23%31%31%34;tmp://', 'r&#38%3B#116;mp://',
];
for (const sch of SCHEMES) {
  const cred = 'rtmp://host/live/' + sch + 'u2:' + PASS + '@h3/live';
  const healthy = 'rtmp://host/live/' + sch + 'h3/live';
  const surfaces = [
    sanitize(cred), canon(cred), redact(cred),
    redactRtmpTargets(cred + '/' + KEY + ' done'),
  ];
  check('scheme cross-terminator credential hidden ' + cred,
    rejects(cred)
      && surfaces.every((v) => !v.includes(PASS) && !v.includes(KEY)),
    surfaces.join(' | '));
  check('scheme cross-terminator healthy exact ' + healthy,
    !rejects(healthy) && sanitize(healthy) === healthy
      && redact(healthy) === healthy
      && redactRtmpTargets(healthy + '/' + KEY)
        === healthy + '/***REDACTED***',
    'rej=' + rejects(healthy) + ' san=' + sanitize(healthy)
      + ' tgt=' + redactRtmpTargets(healthy + '/' + KEY));
}
const INTERLEAVES = [
  '&#38%3B#9;', '&#9%3B', '&#9&#59;', '&Tab%253B',
  '%26%3B#9;', '&#37%3B09', '&#32%3B', '&#32&#59;',
];
for (const il of INTERLEAVES) {
  for (const u of [
    'rtmp://host/live/r' + il + 'tmp://u2:' + PASS + '@h3/live',
    'rtmp://u2' + il + ':' + PASS + il + '@h3/live',
  ]) {
    const surfaces = [
      sanitize(u), canon(u), redact(u),
      redactRtmpTargets(u + ' done'),
    ];
    check('interleave cross-terminator credential hidden ' + u,
      rejects(u) && surfaces.every((v) => !v.includes(PASS)),
      surfaces.join(' | '));
  }
  const healthy = 'rtmp://h3' + il + ':1935/live';
  check('interleave cross-terminator healthy exact ' + healthy,
    !rejects(healthy) && sanitize(healthy) === healthy
      && redact(healthy) === healthy,
    'rej=' + rejects(healthy) + ' san=' + sanitize(healthy)
      + ' can=' + canon(healthy));
}

// ---- Minor 1: percent-UTF8 whitespace authority ----
const PCT_WS = [
  '%c2%a0', '%e2%80%8b', '%e2%80%8c', '%e2%80%8d',
  '%e2%81%a0', '%e3%80%80', '%e2%80%83', '%e2%80%82',
  '%e1%9a%80', '%ef%bb%bf',
];
for (const ws of PCT_WS) {
  for (const auth of [
    'h3' + ws + ':1935', 'h%33' + ws + ':1935',
    'h3' + ws, '[::1]' + ws + ':1935',
  ]) {
    for (const u of [
      'rtmp://' + auth + '/live',
      'rtmp://host/live/rtmp://' + auth + '/live',
    ]) {
      check('percent-utf8 ws authority exact ' + u,
        !rejects(u) && sanitize(u) === u && redact(u) === u
          && canon(u) === u && canon(canon(u)) === u
          && redactRtmpTargets(u + '/' + KEY)
            === u + '/***REDACTED***',
        'rej=' + rejects(u) + ' san=' + sanitize(u)
          + ' can=' + canon(u)
          + ' tgt=' + redactRtmpTargets(u + '/' + KEY));
    }
  }
  const u = 'rtmp://h3' + ws + ':1935/live';
  check('percent-utf8 ws canonical distinct ' + u,
    !sameRtmpTarget({ url: u, key: 'K1' },
      { url: 'rtmp://h3/live', key: 'K1' })
      && !sameRtmpTarget({ url: u, key: 'K1' },
        { url: 'rtmp://h3:1935/live', key: 'K1' })
      && sameRtmpTarget({ url: u, key: 'K1' },
        { url: u, key: 'K1' }));
}

// ---- Minor 2: port-digit whitespace password ----
for (const auth of [
  'h3:1935 ' + PASS + '/live',
  'h3:1935 ' + PASS + ' /live',
  'h3:1935 ' + PASS + ' word/live',
  'h3 : 1935 ' + PASS + '/live',
  'h3: 1935 ' + PASS + '/live',
  'h3:1935\t' + PASS + '/live',
  'h3:1935&#32;' + PASS + '/live',
  'h3:1935%20' + PASS + '/live',
  'h3:1935\u200b' + PASS + '/live',
]) {
  for (const u of [
    'rtmp://' + auth,
    'rtmp://host/live/rtmp://' + auth,
  ]) {
    const surfaces = [
      sanitize(u), canon(u), redact(u),
      redactRtmpTargets(u + '/' + KEY + ' done'),
    ];
    check('port-digit ws password rejected+hidden '
      + JSON.stringify(u),
      rejects(u)
        && surfaces.every((v) => !v.includes(PASS) && !v.includes(KEY)),
      surfaces.join(' | '));
  }
}
// Plain prose after a port stays exact everywhere.
for (const t of [
  'push rtmp://h3:1935 done ok',
  'push rtmp://h3:1935/live/key done ok',
  'push rtmp://h3 : 1935/live/key done ok',
]) {
  check('healthy port prose exact: ' + t,
    redact(t) === t
      && (!t.includes('/key')
        || !redactRtmpTargets(t).includes('/key')),
    redactRtmpTargets(t));
}
check('healthy port prose targets exact',
  redactRtmpTargets('push rtmp://h3:1935 done ok')
    === 'push rtmp://h3:1935 done ok'
    && redactRtmpTargets('push rtmp://h3 : 1935/live/key done')
      === 'push rtmp://h3 : 1935/live/***REDACTED*** done');

// Writer: every split safe for cross-terminator and
// port-digit forms; holdback holds the open token.
for (const [name, line] of [
  ['cross-at', 'push rtmp://u2:' + PASS + '&#38%3Bcommat;h3/live done'],
  ['cross-scheme', 'push rtmp://host/live/&#38%3B#114;tmp://u2:' + PASS + '@h3/live done'],
  ['cross-colon-scheme', 'push rtmp&#38%3Bcolon;//u2:' + PASS + '@h3/live done'],
  ['cross-colon', 'push rtmp://u2&#38%3Bcolon;' + PASS + '@h3/live done'],
  ['port-digit', 'push rtmp://h3:1935 ' + PASS + '/live done'],
]) {
  check('writer every split safe: ' + name,
    everySplitSafe(line, KEY, [PASS]) === 0);
  check('holdback holds token: ' + name,
    rtmpHoldbackLength(line.slice(0, -5)) > 0);
}

// Tail (log endpoint path): cross key + port-digit
// password hide, healthy percent-ws authority exact.
{
  const logsDir = path.join(TMP_DIR, 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  fs.writeFileSync(path.join(logsDir, 'stream-7.log'),
    'push rtmp://host/live/' + KEY + '/&#38%3Bcommat;frag done\n'
    + 'push rtmp://host/live/' + KEY + '/%26%3Bcommat;frag done\n'
    + 'push rtmp://h3:1935 ' + PASS + '/live/' + KEY + ' done\n'
    + 'push rtmp://h3%c2%a0:1935/live/' + KEY + ' done\n');
  const tail = createLogRedactor({
    db: { prepare: () => ({ get: () => null }) }, logsDir,
  }).tailLog(7);
  check('tailLog hides cross key + port-digit password, healthy exact',
    !tail.includes(KEY) && !tail.includes(PASS)
      && tail.includes('rtmp://h3%c2%a0:1935/live/***REDACTED***'),
    tail);
}

// ---- Performance: linear on dense cross/whitespace ----
{
  const t0 = Date.now();
  for (let i = 0; i < 5; i++) {
    redactRtmpTargets('rtmp://host/live/KEY/&#38%3Bcommat;frag done '.repeat(5000));
    redactRtmpTargets('rtmp://host/live/KEY/%26%3Bcommat;frag done '.repeat(5000));
    redactRtmpTargets('rtmp://host/live/KEY/&amp%3B#64;/frag done '.repeat(5000));
    redactRtmpTargets('rtmp://h3%c2%a0:1935/live/key done '.repeat(5000));
    redactRtmpTargets('rtmp://h3:1935 done ok '.repeat(5000));
    redact('rtmp://h3:1935 pass/live '.repeat(5000));
    redact('&#38%3Bcommat;'.repeat(20000));
    redact('%26%23%36%34;'.repeat(20000));
    sanitize('rtmp://h3%c2%a0:1935/live');
    canon('rtmp://h%33%c2%a0:1935/live');
  }
  const elapsed = Date.now() - t0;
  check('performance linear', elapsed < 4000, elapsed + 'ms');
}

// ---- HTTP: create accepts healthy, rejects credential,
// legacy display/log hide cross key + password ----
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
  process.env.SESSION_SECRET = 'test-secret-round38';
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
    ['Healthy Pct WS Port', 'rtmp://h3%c2%a0:1935/live'],
    ['Healthy Pct Host WS', 'rtmp://h%33%e2%80%8b:1935/live'],
    ['Healthy Cross Port', 'rtmp://h3&#38%3Bcolon;1935/live'],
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
    ['Cred Cross At', 'rtmp://u2:' + PASS + '&#38%3Bcommat;h3/live'],
    ['Cred Cross Colon', 'rtmp://u2&amp%3B#58;' + PASS + '@h3/live'],
    ['Cred Port Digit', 'rtmp://host/live/rtmp://h3:1935 ' + PASS + '/live'],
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
    ['name', 'Sched Cred Cross'], ['playlist_id', PL],
    ['playlist_mode', 'acak'], ['platform', 'custom'],
    ['rtmp_url', 'rtmp://u2%26%3Bcommat;h3/live'],
    ['stream_key', 'key-3333'], ['schedule_type', 'once'],
    ['start_at', '2099-01-01T10:00'],
  ]);
  check('schedule create rejects cross credential, nothing written',
    /error=/.test(rs.location) && !streamByName('Sched Cred Cross')
      && db.prepare('SELECT COUNT(*) c FROM schedules').get().c === schedBefore,
    rs.location);

  const legacyId = Number(db.prepare(`INSERT INTO streams
    (name, video_id, playlist_id, platform, rtmp_url, stream_key, loop_video, status)
    VALUES ('Legacy Cross Cred', ?, ?, 'custom',
      'rtmp://u2:${PASS}&#38%3Bcommat;h3/live',
      'key-legacy38', 0, 'idle')`)
    .run(V, PL).lastInsertRowid);
  for (const p of ['/streams/playlist', '/streams', '/schedules']) {
    const pg = await get(p);
    check('GET ' + p + ' legacy cross password hidden',
      pg.status === 200 && !pg.text.includes(PASS),
      'status=' + pg.status);
  }
  const logPath = path.join(ROOT, 'logs', 'stream-' + legacyId + '.log');
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  fs.writeFileSync(logPath,
    'Opening rtmp://host/live/' + KEY + '/&#38%3Bcommat;frag for writing\n'
    + 'retry rtmp://host/live/' + KEY + '/%26%3Bcommat;frag done\n'
    + 'retry rtmp://h3:1935 ' + PASS + '/live/' + KEY + ' done\n'
    + 'retry rtmp://h3%c2%a0:1935/live/' + KEY + ' done\n');
  try {
    const log = await get('/streams/' + legacyId + '/log');
    check('log endpoint cross key + password hidden, healthy exact',
      log.status === 200 && !log.text.includes(PASS)
        && !log.text.includes(KEY)
        && !log.text.includes('key-legacy38')
        && log.text.includes('rtmp://h3%c2%a0:1935/live/***REDACTED***'),
      log.text.slice(0, 200));
  } finally {
    try { fs.unlinkSync(logPath); } catch (_) {}
  }
}

httpMain().then(() => finish(), (e) => {
  console.error('TEST CRASH:', e); failed++; finish();
});
function finish() {
  console.log('round38: ' + passed + ' passed, ' + failed + ' failed');
  try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch (_) {}
  process.exit(failed ? 1 : 0);
}
