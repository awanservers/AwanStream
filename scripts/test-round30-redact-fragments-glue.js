// Round 30 regression tests (re-reviewer playlist/judul):
//   Minor 1: the credential/query extension lookahead stopped
//     after 4 fragment chunks, so a password/query split by
//     space/tab/newline/quote delimiters into more than 4
//     fragments (many-word passphrase) leaked intact in the
//     log writer, tailLog, canonical fallback and across
//     chunk splits; the streaming holdback had the same
//     4-chunk cap. Fragment count is now uncapped (extension
//     until the '@' delimiter chunk is proven) with linear
//     scans (failed-scan horizon cache, no per-fragment
//     re-analysis, no whole-run slice per glued token).
//   Minor 2: redactRtmpTargets matched two URLs glued by a
//     comma/semicolon as one non-space run and blanked only
//     the last key, leaking the first. Every embedded scheme
//     is now a URL boundary and each piece blanks its own
//     old key; a log delimiter after the key segment ends
//     the URL so glued prose/e-mail is preserved, while the
//     same character inside authority/app is not a boundary.
//   Over-redaction noted safe by the reviewer (valid
//     authority with '@' in a non-last path segment, bare
//     host followed by an e-mail) is ambiguous with a
//     password fragment, so it stays over-redacted: asserted
//     here only as "no fragment leaks".
//
//   node scripts/test-round30-redact-fragments-glue.js
// ISOLATION: better-sqlite3 redirected to a temp DB;
// scenarios run as child processes (db handle singleton).

const os = require('os');
const fs = require('fs');
const path = require('path');
const net = require('net');
const Module = require('module');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'awanstream-r30-'));
const TMP_DB = path.join(TMP_DIR, 'test.db');
const SCENARIO = process.env.R30_SCENARIO || 'main';
process.env.SESSION_SECRET = 'test-secret-round30';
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
const j = (v) => JSON.stringify(v);
const FRAGMENTS = ['correct horse', 'battery staple', 'extra words',
  'pa ss', 'ss tt', 'tt uu', 'uu vv', 'vv ww', 'se aa', 'aa bb',
  'bb cc', 'cc dd', 'dd ee', 'pass2', 'key1', 'key2', 'key3',
  'oldkey1', 'oldkey2'];

function scenarioUnit() {
  const {
    redactRtmpCredentials: redact, canonicalRtmpUrl: canon,
    assertValidRtmpUrl, rtmpHoldbackLength,
  } = require(path.join(ROOT, 'src', 'rtmpUrl'));
  const {
    redact: redactWithKey, redactRtmpTargets,
    makeRedactingStream, createLogRedactor,
  } = require(path.join(ROOT, 'src', 'stream', 'logRedactor'));

  // ---- Minor 1: >4 fragments, every delimiter family ----
  const fragCases = [
    ['rtmp://user:pa ss tt uu vv ww@host/live/key',
      'rtmp://***@host/live/key'],
    ['rtmp://user:pa\tss\ttt\tuu\tvv\tww@host/live',
      'rtmp://***@host/live'],
    ['rtmp://user:pa\nss\ntt\nuu\nvv\nww@host/live',
      'rtmp://***@host/live'],
    ['rtmp://user:pa\rss\rtt\ruu\rvv\rww@host/live',
      'rtmp://***@host/live'],
    ["rtmp://user:pa'ss'tt'uu'vv'ww@host/live",
      'rtmp://***@host/live'],
    ['rtmp://user:pa"ss"tt"uu"vv"ww@host/live',
      'rtmp://***@host/live'],
    ['rtmp://user:pa<ss<tt<uu<vv<ww@host/live',
      'rtmp://***@host/live'],
    ['rtmp://user:pa`ss`tt`uu`vv`ww@host/live',
      'rtmp://***@host/live'],
    ['rtmp://user:pa\u0001ss\u0001tt\u0001uu\u0001vv\u0001ww@host/live',
      'rtmp://***@host/live'],
    // Mixed delimiters, many-word passphrase.
    ['rtmp://user:correct horse\tbattery\nstaple extra'
      + " words'here@host/live/key",
      'rtmp://***@host/live/key'],
    ['rtmp://user:one two three four five six seven eight'
      + ' nine ten@host/live/key admin@example.com done',
      'rtmp://***@host/live/key admin@example.com done'],
    // Username-only many fragments.
    ['rtmp://user name parts here more words@host/live',
      'rtmp://***@host/live'],
    // Query/fragment >4 fragments, every delimiter family.
    ['rtmp://host/live?token=se aa bb cc dd ee@x done ok',
      'rtmp://host/live?*** done ok'],
    ['rtmp://host/live?token=se\taa\tbb\tcc\tdd\tee@x done',
      'rtmp://host/live?*** done'],
    ['rtmp://host/live?token=se\naa\nbb\ncc\ndd\nee@x done',
      'rtmp://host/live?*** done'],
    ["rtmp://host/live?token=se'aa'bb'cc'dd'ee@x done",
      'rtmp://host/live?*** done'],
    ['rtmp://host/live#token=se aa bb cc dd ee@x done',
      'rtmp://host/live#*** done'],
    ['rtmp://user:pass@host/live?token=se aa bb cc dd ee@x done',
      'rtmp://***@host/live?*** done'],
    // Healthy complete URL never extends into prose/e-mail.
    ['rtmp://host/live/key admin@example.com done ok fine',
      'rtmp://host/live/key admin@example.com done ok fine'],
    ['rtmp://host:1935/live/key@x admin@example.com',
      'rtmp://host:1935/live/key@x admin@example.com'],
    ["'rtmp://host/live/KEY' for writing admin@example.com",
      "'rtmp://host/live/KEY' for writing admin@example.com"],
  ];
  for (const [input, expected] of fragCases) {
    check('redact >4 frag ' + j(input.slice(0, 52)),
      redact(input) === expected,
      redact(input) + ' !== ' + expected);
  }

  // Delimiter matrix at >4 fragments: no fragment survives.
  const delims = [' ', '\t', '\n', '\r', "'", '"', '<', '>', '`',
    '\u0001', '\u007f'];
  let matrixBad = [];
  for (const d of delims) {
    const u = 'rtmp://user:pa' + d + 'ss' + d + 'tt' + d + 'uu'
      + d + 'vv' + d + 'ww@host/live/key@x';
    if (redact(u) !== 'rtmp://***@host/live/key@x') {
      matrixBad.push(j(u) + ' -> ' + redact(u));
    }
    const q = 'rtmp://host/live?token=se' + d + 'aa' + d + 'bb'
      + d + 'cc' + d + 'dd' + d + 'ee@x done';
    if (redact(q) !== 'rtmp://host/live?*** done') {
      matrixBad.push(j(q) + ' -> ' + redact(q));
    }
  }
  check('>4 fragment delimiter matrix (password + query)',
    matrixBad.length === 0, matrixBad.slice(0, 3).join(' | '));

  // Canonical fallback + validation error: no fragment, and
  // the fallback stays distinct from the clean target.
  for (const u of [
    'rtmp://user:correct horse battery staple extra words@host/live',
    'rtmp://user:pa\tss\ttt\tuu\tvv\tww@host/live',
    'rtmp://host/live?token=se aa bb cc dd ee@x',
  ]) {
    check('canonical >4 frag redacted, distinct ' + j(u.slice(0, 44)),
      !FRAGMENTS.some((f) => canon(u).includes(f))
      && canon(u) !== canon('rtmp://host/live'), canon(u));
    let msg = '';
    try { assertValidRtmpUrl(u); } catch (e) { msg = e.message; }
    check('assert rejects without echo ' + j(u.slice(0, 44)),
      !!msg && !FRAGMENTS.some((f) => msg.includes(f)), msg);
  }
  check('canonical passphrase fallback exact',
    canon('rtmp://user:correct horse battery staple@host/live')
      === 'rtmp://***@host/live');

  // Holdback audit: >4 fragments held whole, healthy not held.
  check('holdback >4 passphrase fragments held',
    rtmpHoldbackLength('push rtmp://user:pa ss tt uu vv ww')
      === 'rtmp://user:pa ss tt uu vv ww'.length);
  check('holdback >4 query fragments held',
    rtmpHoldbackLength('push rtmp://host/live?token=se aa bb cc dd')
      > 0);
  check('holdback healthy complete + prose not held',
    rtmpHoldbackLength('push rtmp://host/live/key done ok fine') === 0);
  check('holdback passphrase + delimiter held',
    rtmpHoldbackLength('push rtmp://user:pa ss tt uu vv ww@host/live ')
      > 0);

  // ---- Minor 2: glued URLs, comma/semicolon + delimiters ----
  const glueCases = [
    ['rtmp://host/live/oldkey1,rtmp://host2/live/oldkey2',
      'rtmp://host/live/***REDACTED***,rtmp://host2/live/***REDACTED***'],
    ['rtmp://host/live/oldkey1;rtmp://host2/live/oldkey2',
      'rtmp://host/live/***REDACTED***;rtmp://host2/live/***REDACTED***'],
    ['rtmp://host/live/oldkey1;rtmp://host2/live/oldkey2'
      + ',rtmps://host3/live/oldkey3',
      'rtmp://host/live/***REDACTED***;rtmp://host2/live/***REDACTED***'
      + ',rtmps://host3/live/***REDACTED***'],
    ["'rtmp://host/live/oldkey1','rtmp://host2/live/oldkey2'",
      "'rtmp://host/live/***REDACTED***','rtmp://host2/live/***REDACTED***'"],
    ['rtmp://host/live/oldkey1,rtmp://user2:pass2@host2/live/oldkey2',
      'rtmp://host/live/***REDACTED***,rtmp://***@host2/live/***REDACTED***'],
    ['rtmp://host/live/oldkey1?token=z;rtmp://host2/live/oldkey2',
      'rtmp://host/live/***REDACTED***?***;rtmp://host2/live/***REDACTED***'],
    // Other log delimiters gluing the second URL.
    ['rtmp://host/live/oldkey1|rtmp://host2/live/oldkey2',
      'rtmp://host/live/***REDACTED***|rtmp://host2/live/***REDACTED***'],
    ['rtmp://host/live/oldkey1)rtmp://host2/live/oldkey2',
      'rtmp://host/live/***REDACTED***)rtmp://host2/live/***REDACTED***'],
    ['rtmp://host/live/oldkey1"rtmp://host2/live/oldkey2',
      'rtmp://host/live/***REDACTED***"rtmp://host2/live/***REDACTED***'],
    ['rtmp://host/live/oldkey1<rtmp://host2/live/oldkey2',
      'rtmp://host/live/***REDACTED***<rtmp://host2/live/***REDACTED***'],
    ['rtmp://host/live/oldkey1\u0001rtmp://host2/live/oldkey2',
      'rtmp://host/live/***REDACTED***\u0001rtmp://host2/live/***REDACTED***'],
    ['rtmp://host/live/oldkey1/rtmp://host2/live/oldkey2',
      'rtmp://host/live/***REDACTED***/rtmp://host2/live/***REDACTED***'],
    // Glued prose/e-mail after the key: preserved.
    ['rtmp://host/live/oldkey1,admin@example.com done',
      'rtmp://host/live/***REDACTED***,admin@example.com done'],
    ['rtmp://host/live/oldkey1;admin@example.com done',
      'rtmp://host/live/***REDACTED***;admin@example.com done'],
    ['rtmp://host/live/oldkey1,contact done',
      'rtmp://host/live/***REDACTED***,contact done'],
    ['rtmp://host/live/oldkey1; contact admin@example.com',
      'rtmp://host/live/***REDACTED***; contact admin@example.com'],
    ['Opening rtmp://host/live/oldkey1 for writing, '
      + 'admin@example.com notified',
      'Opening rtmp://host/live/***REDACTED*** for writing, '
      + 'admin@example.com notified'],
    // Delimiter inside authority/app is not a boundary.
    ['rtmp://host/li,ve/oldkey1 done',
      'rtmp://host/li,ve/***REDACTED*** done'],
    ['rtmp://host/li;ve/oldkey1 done',
      'rtmp://host/li;ve/***REDACTED*** done'],
    ['rtmp://host:1935/live/oldkey1,admin@example.com',
      'rtmp://host:1935/live/***REDACTED***,admin@example.com'],
    // Healthy shapes preserved / key-only blanking.
    ['rtmp://host/live,admin@example.com done',
      'rtmp://host/live,admin@example.com done'],
    ['rtmp://host/live/key@x', 'rtmp://host/live/***REDACTED***'],
    ["Opening 'rtmp://host/live/oldkey1' for writing",
      "Opening 'rtmp://host/live/***REDACTED***' for writing"],
    ['href="rtmp://host/live/oldkey1">click',
      'href="rtmp://host/live/***REDACTED***">click'],
    ["rtmp://host/live/old'frag@x",
      'rtmp://host/live/***REDACTED***'],
    ['rtmp://host/live', 'rtmp://host/live'],
    ['rtmp://user:correct horse battery staple@host/live/oldkey1',
      'rtmp://***@host/live/***REDACTED***'],
  ];
  for (const [input, expected] of glueCases) {
    check('targets glue ' + j(input.slice(0, 52)),
      redactRtmpTargets(input) === expected,
      redactRtmpTargets(input) + ' !== ' + expected);
  }
  // Credentials surface: glued second credential redacted.
  for (const d of [',', ';', '|', ')', ']', '}', '(', '[', '{',
    '=', ':', '.', '/', "'", '"', '<', '>', '`', '\u0001']) {
    const u = 'rtmp://host/live/key1' + d
      + 'rtmp://user2:pass2@host2/live/key2';
    check('redact glue delimiter ' + j(d),
      !redact(u).includes('pass2')
      && redact(u).includes('***@host2/live/key2'), redact(u));
  }

  // Over-redaction (safe, ambiguous): no fragment leaks.
  check('valid authority @ non-last path: no leak',
    !redact('rtmp://user:pass@host/live@x/key').includes('pass')
    && !redactRtmpTargets('rtmp://user:pass@host/live@x/oldkey1')
      .includes('oldkey1'));
  check('bare host + e-mail: no credential leak',
    redact('rtmp://host admin@example.com')
      === 'rtmp://***@example.com');

  // tailLog: passphrase + glue + query in one file.
  const logsDir = path.join(TMP_DIR, 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  fs.writeFileSync(path.join(logsDir, 'stream-30.log'),
    'Opening rtmp://user:correct horse battery staple extra'
    + ' words@host/live/oldkey1 for writing\n'
    + 'retry rtmp://host/live/oldkey1,rtmp://host2/live/oldkey2\n'
    + 'query rtmp://host/live?token=se aa bb cc dd ee@x done\n');
  const redactor = createLogRedactor({
    db: { prepare: () => ({ get: () => undefined }) }, logsDir,
  });
  const tail = redactor.tailLog(30);
  check('tailLog passphrase + glue + query, no fragment/key',
    !FRAGMENTS.some((f) => tail.includes(f))
    && tail.includes('***@host/live/***REDACTED***')
    && (tail.match(/\*\*\*REDACTED\*\*\*/g) || []).length >= 3,
    tail);

  // Log writer chunk splits: every split position, snapshots
  // included, for passphrase / query / glue samples.
  const runChunks = (parts, secret) => {
    const chunks = [];
    const safe = makeRedactingStream({
      write: (t) => chunks.push(t), end: () => {}, on: () => {},
    }, secret);
    const snaps = [];
    for (const part of parts) {
      safe.write(part); snaps.push(chunks.join(''));
    }
    safe.end();
    return { snaps, out: chunks.join('') };
  };
  const samples = [
    ['push rtmp://user:correct horse battery staple extra'
      + ' words here@host/live/KEY30 done\n',
      'push rtmp://***@host/live/***REDACTED*** done\n'],
    ['push rtmp://host/live?token=se aa bb cc dd ee@x done\n',
      'push rtmp://host/live?*** done\n'],
    ["push rtmp://user:pa'ss'tt'uu'vv'ww@host/live/KEY30 done\n",
      'push rtmp://***@host/live/***REDACTED*** done\n'],
    ['push rtmp://host/live/KEY30,rtmp://user2:pass2@host2'
      + '/live/KEY30 done\n',
      'push rtmp://host/live/***REDACTED***,rtmp://***@host2'
      + '/live/***REDACTED*** done\n'],
  ];
  for (const [sample, expected] of samples) {
    let bad = 0;
    for (let i = 0; i <= sample.length; i++) {
      const { snaps, out } = runChunks(
        [sample.slice(0, i), sample.slice(i)], 'KEY30');
      if (out !== expected
        || snaps.some((x) => FRAGMENTS.some((f) => x.includes(f))
          || x.includes('KEY30'))) bad++;
    }
    check('chunk every split ' + j(sample.slice(0, 44)),
      bad === 0, 'bad splits=' + bad);
  }
  {
    // Sampled 3-way splits + byte splits (multibyte fragment).
    const sample = samples[0][0];
    let bad = 0;
    for (let i = 0; i <= sample.length; i += 3) {
      for (let k = i; k <= sample.length; k += 5) {
        const { snaps, out } = runChunks(
          [sample.slice(0, i), sample.slice(i, k), sample.slice(k)],
          'KEY30');
        if (out !== samples[0][1]
          || snaps.some((x) => FRAGMENTS.some((f) => x.includes(f))
            || x.includes('KEY30'))) bad++;
      }
    }
    check('chunk sampled 3-way splits (passphrase)',
      bad === 0, 'bad=' + bad);
    const buf = Buffer.from('push rtmp://user:pä ss tt uu vv'
      + ' ww@host/live/KEY30 done\n');
    bad = 0;
    for (let i = 0; i <= buf.length; i++) {
      const { snaps, out } = runChunks(
        [buf.slice(0, i), buf.slice(i)], 'KEY30');
      if (!out.includes('***@host/live')
        || /pä|ss tt|KEY30/.test(out)
        || snaps.some((x) => /pä|ss tt|KEY30/.test(x))) bad++;
    }
    check('chunk every byte split (multibyte passphrase)',
      bad === 0, 'bad=' + bad);
  }
  check('redact with key blanks passphrase + key',
    redactWithKey('push rtmp://user:correct horse battery'
      + ' staple@host/live/KEY30 end', 'KEY30')
      === 'push rtmp://***@host/live/***REDACTED*** end');

  // Performance / ReDoS: linear scans, generous bound.
  const t0 = Date.now();
  const bigPass = redact('rtmp://user:'
    + Array(20000).fill('word').join(' ') + '@host/live/key done');
  const bigGlue = redactRtmpTargets(
    Array(5000).fill('rtmp://host/live/oldkey1').join(','));
  const bigIncomplete = redact('rtmp://user:pa '
    + 'x,rtmp://user:pa '.repeat(3000) + 'prose '.repeat(20000));
  const bigQuery = redact('rtmp://host/live?token='
    + Array(20000).fill('frag').join(' ') + '@x done');
  const elapsed = Date.now() - t0;
  check('performance linear (passphrase/glue/incomplete/query)',
    bigPass === 'rtmp://***@host/live/key done'
    && !bigGlue.includes('oldkey1')
    && bigIncomplete.includes('rtmp://***')
    && bigQuery === 'rtmp://host/live?*** done'
    && elapsed < 2000, 'elapsed=' + elapsed + 'ms');
}

// ---- HTTP: HTML + log endpoint surfaces ----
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
  const legacy = Number(db.prepare(
    'INSERT INTO streams (id, name, video_id, platform, rtmp_url, stream_key, status) '
    + "VALUES (?,?,?, 'custom',?,?, 'idle')")
    .run(500300, 'Legacy passphrase', V,
      'rtmp://user:correct horse battery staple extra words@host.example/live2',
      'secret-key-30').lastInsertRowid);
  const form = (pairs) => new URLSearchParams(pairs).toString();
  const cookiesOf = (r) => r.headers.getSetCookie()
    .map((c) => c.split(';')[0]).join('; ');
  const loginPage = await fetch(base + '/login', { redirect: 'manual' });
  const loginHtml = await loginPage.text();
  let csrfToken = (/name="_csrf" value="([^"]+)"/.exec(loginHtml) || [])[1] || '';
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
  const get = async (p) => {
    const r = await fetch(base + p,
      { headers: { cookie }, redirect: 'manual' });
    return { status: r.status, html: await r.text() };
  };
  for (const p of ['/streams/single', '/streams']) {
    const page = await get(p);
    check('GET ' + p + ' no passphrase fragment/key',
      page.status === 200
      && !FRAGMENTS.some((f) => page.html.includes(f))
      && !page.html.includes('secret-key-30'),
      'status=' + page.status + ' frag=' + page.html.slice(Math.max(0,page.html.indexOf('correct horse')-120), page.html.indexOf('correct horse')+160));
  }
  const logPath = path.join(ROOT, 'logs', 'stream-' + legacy + '.log');
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  fs.writeFileSync(logPath,
    'Opening rtmp://user:correct horse battery staple extra'
    + ' words@host.example/live2/secret-key-30 for writing\n'
    + 'retry rtmp://host/live/oldkey1,rtmp://host2/live/oldkey2\n'
    + 'query rtmp://host/live?token=se aa bb cc dd ee@x done\n');
  try {
    const log = await get('/streams/' + legacy + '/log');
    check('log endpoint passphrase + glue + query redacted',
      log.status === 200
      && !FRAGMENTS.some((f) => log.html.includes(f))
      && !log.html.includes('secret-key-30')
      && log.html.includes('***@host.example/live2'),
      log.html.slice(0, 200));
  } finally {
    try { fs.unlinkSync(logPath); } catch (_) {}
  }
  const before = db.prepare('SELECT COUNT(*) AS c FROM streams').get().c;
  const r = await fetch(base + '/streams', {
    method: 'POST', redirect: 'manual',
    headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
    body: form([['name', 'Bad passphrase'], ['video_id', String(V)],
      ['platform', 'custom'],
      ['rtmp_url', 'rtmp://user:correct horse battery staple@host.example/live2'],
      ['stream_key', 'key-new-30'], ['_csrf', csrfToken]]),
  });
  await r.text();
  const location = r.headers.get('location') || '';
  const decoded = decodeURIComponent(location.replace(/\+/g, ' '));
  check('create passphrase URL rejected, no echo, no insert',
    /error=/.test(location)
    && !FRAGMENTS.some((f) => decoded.includes(f))
    && db.prepare('SELECT COUNT(*) AS c FROM streams').get().c === before,
    decoded);
}

async function main() {
  if (SCENARIO === 'unit') scenarioUnit();
  else if (SCENARIO === 'http') await scenarioHttp();
  else {
    for (const sc of ['unit', 'http']) {
      console.log('== scenario ' + sc + ' ==');
      const res = spawnSync(process.execPath, [__filename], {
        env: { ...process.env, R30_SCENARIO: sc },
        stdio: 'inherit',
      });
      if (res.status !== 0) process.exit(res.status || 1);
    }
    return;
  }
  console.log('round30 ' + SCENARIO + ': ' + passed + ' passed, '
    + failed + ' failed');
  try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch (_) {}
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
