// Auth oracle regression tests (reviewer round 7, playlist/judul):
// login/setup ran the full posted-fields validator — including DB
// existence, audio status, group type/ownership checks — BEFORE
// credentials, so an unauthenticated caller could probe what rows
// exist: wrong password + real video_id answered 401 generic,
// wrong password + video_id=99999 answered 400 "Video tidak
// ditemukan" (likewise user/folder/stream/schedule/group/channel/
// template ids, audio status, group type/ownership), and junk
// fields counted as password failures toward the lockout.
//
// Fix under test: login/setup validate field SHAPE only
// (boolean/enum/numeric/id-token, folder_id rejected uniformly as
// not-applicable), real-vs-ghost answers are identical in status
// and message, junk fields never feed the rate limiter, valid
// login/setup still work, and wrong-password lockout still works.
//
//   node scripts/test-auth-oracle.js
//
// ISOLATION: same pattern as test-playlist-title-majors.js —
// better-sqlite3 is redirected to a throw-away temp database
// before app.js loads. Starts with NO user so /setup is reachable
// while asset rows already exist (the oracle surface).

const os = require('os');
const fs = require('fs');
const path = require('path');
const net = require('net');
const Module = require('module');

const ROOT = path.join(__dirname, '..');
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'awanstream-auth-oracle-'));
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
  else { failed++; console.log('  FAIL  ' + name + (detail ? '  -> ' + detail : '')); }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)); });
    srv.on('error', reject);
  });
}

async function main() {
  const port = await freePort();
  process.env.PORT = String(port);
  process.env.SESSION_SECRET = 'test-secret-auth-oracle';
  process.env.NODE_ENV = 'test';
  const base = 'http://127.0.0.1:' + port;

  require(path.join(ROOT, 'app.js'));
  const { db } = require(path.join(ROOT, 'src', 'db'));
  const rateLimit = require(path.join(ROOT, 'src', 'rateLimit'));
  check('DB handle points at temp file',
    path.resolve(db.name) === path.resolve(TMP_DB), db.name);
  check('starts with no user (setup reachable)',
    db.prepare('SELECT COUNT(*) c FROM users').get().c === 0);

  // Seed every row kind the old validator could leak.
  const V = Number(db.prepare(
    "INSERT INTO videos (title, filename, status) VALUES ('Vid', 'v.mp4', 'ready')")
    .run().lastInsertRowid);
  const A = Number(db.prepare(
    "INSERT INTO audio_tracks (title, filename, status) VALUES ('Aud', 'a.mp3', 'uploaded')")
    .run().lastInsertRowid);
  const AERR = Number(db.prepare(
    "INSERT INTO audio_tracks (title, filename, status) VALUES ('AudErr', 'e.mp3', 'error')")
    .run().lastInsertRowid);
  const IMG = Number(db.prepare(
    "INSERT INTO images (title, filename, status) VALUES ('Img', 'i.jpg', 'uploaded')")
    .run().lastInsertRowid);
  const FVID = Number(db.prepare(
    "INSERT INTO folders (name, type) VALUES ('Folder Video', 'video')")
    .run().lastInsertRowid);
  const PLV = Number(db.prepare(
    "INSERT INTO playlists (name, type) VALUES ('PL Video', 'video')")
    .run().lastInsertRowid);
  const TITLE = Number(db.prepare(
    "INSERT INTO playlists (name, type) VALUES ('Grup Judul', 'title')")
    .run().lastInsertRowid);
  const THUMB = Number(db.prepare(
    "INSERT INTO playlists (name, type) VALUES ('Grup Thumb', 'thumbnail')")
    .run().lastInsertRowid);
  const OWNED = Number(db.prepare(
    "INSERT INTO playlists (name, type, user_id) VALUES ('Grup Orang', 'title', 777)")
    .run().lastInsertRowid);
  const STREAM = Number(db.prepare(`INSERT INTO streams
      (name, video_id, platform, rtmp_url, stream_key, status)
    VALUES ('Stream', ?, 'custom', 'rtmp://host.example/live', 'key', 'idle')`)
    .run(V).lastInsertRowid);
  const SCHED = Number(db.prepare(`INSERT INTO schedules
      (stream_id, start_at, stop_at, status, schedule_type, paused)
    VALUES (?, '2099-01-01T03:00:00.000Z', '2099-01-01T05:00:00.000Z',
      'cancelled', 'daily', 1)`).run(STREAM).lastInsertRowid);
  const TPL = Number(db.prepare(
    "INSERT INTO youtube_templates (title) VALUES ('Tpl')").run().lastInsertRowid);
  const ACC = Number(db.prepare(
    "INSERT INTO youtube_accounts (channel_id, refresh_token) VALUES ('UCx', 'tok')")
    .run().lastInsertRowid);
  const GHOST = '99999';

  const form = (pairs) => new URLSearchParams(pairs).toString();
  const cookiesOf = (r) => r.headers.getSetCookie()
    .map((c) => c.split(';')[0]).join('; ');
  const errorOf = (html) => {
    const m = /alert-error">([^<]*)</.exec(html);
    return m ? m[1] : '';
  };
  async function freshPage(p) {
    const r = await fetch(base + p, { redirect: 'manual' });
    const html = await r.text();
    return {
      status: r.status,
      cookie: cookiesOf(r),
      csrf: (/name="_csrf" value="([^"]+)"/.exec(html) || [])[1] || '',
      html,
    };
  }
  async function postAuth(p, pairs, pagePath) {
    const page = await freshPage(pagePath || p.split('?')[0]);
    const r = await fetch(base + p, {
      method: 'POST', redirect: 'manual',
      headers: {
        cookie: page.cookie,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: form([...pairs, ['_csrf', page.csrf]]),
    });
    const html = await r.text();
    return {
      status: r.status,
      location: r.headers.get('location') || '',
      error: errorOf(html),
      cookie: cookiesOf(r) || page.cookie,
    };
  }
  const resetLimiter = () => rateLimit._buckets.clear();
  const sameAnswer = (a, b) => a.status === b.status && a.error === b.error
    && a.location === b.location;

  // Field families: [label, real value] — ghost is always 99999.
  const families = [
    ['video_id', V], ['audio_id', A], ['audio_id error-status', AERR, 'audio_id'],
    ['image_id', IMG], ['stream_id', STREAM], ['reuse_stream_id', STREAM],
    ['youtube_template', TPL], ['template_id', TPL], ['account_id', ACC],
    ['playlist_id', PLV], ['title_playlist_id', TITLE],
    ['title_playlist_id wrong-type', PLV, 'title_playlist_id'],
    ['title_playlist_id other-owner', OWNED, 'title_playlist_id'],
    ['thumbnail_playlist_id', THUMB],
    ['rotation_title_playlist_id', TITLE],
    ['rotation_thumbnail_playlist_id', THUMB],
    ['folder_id', FVID], ['id', V], ['video_ids', V], ['audio_ids', A],
    ['ids', V], ['item_ids', V],
  ];

  console.log('\n[1] Setup: real vs ghost id answers are identical');
  // Confirm-mismatch credentials: shape-valid fields reach the
  // credential check (identical 400), nothing is created.
  const setupPairs = (extra) => [
    ['username', 'adminr7'], ['password', 'secret123'],
    ['confirm', 'beda12345'], ...extra,
  ];
  for (const [label, real, field] of families) {
    const f = field || label;
    resetLimiter();
    const a = await postAuth('/setup', setupPairs([[f, String(real)]]));
    resetLimiter();
    const b = await postAuth('/setup', setupPairs([[f, GHOST]]));
    check('setup ' + label + ' real vs ghost identical',
      sameAnswer(a, b) && a.status === 400,
      JSON.stringify({ a: [a.status, a.error], b: [b.status, b.error] }));
  }
  resetLimiter();
  const setupQueryReal = await postAuth('/setup?video_id=' + V, setupPairs([]));
  resetLimiter();
  const setupQueryGhost = await postAuth('/setup?video_id=' + GHOST, setupPairs([]));
  check('setup query video_id real vs ghost identical',
    sameAnswer(setupQueryReal, setupQueryGhost),
    JSON.stringify([setupQueryReal.error, setupQueryGhost.error]));
  check('setup probes created no user',
    db.prepare('SELECT COUNT(*) c FROM users').get().c === 0);

  console.log('\n[2] Setup: junk fields are not password failures; valid setup works');
  resetLimiter();
  let junkAll400 = true;
  for (let i = 0; i < 6; i++) {
    const jr = await postAuth('/setup', [
      ['username', 'adminr7'], ['password', 'secret123'],
      ['confirm', 'secret123'], ['shuffle', 'banana'],
    ]);
    if (jr.status !== 400) junkAll400 = false;
  }
  check('6x setup junk field all 400 (never lockout 429)', junkAll400);
  check('junk setup attempts created no user',
    db.prepare('SELECT COUNT(*) c FROM users').get().c === 0);
  // Valid setup even carries a ghost id: shape-only means it does
  // not block (and a real id would answer the same way).
  const setupOk = await postAuth('/setup', [
    ['username', 'adminr7'], ['password', 'secret123'],
    ['confirm', 'secret123'], ['video_id', GHOST],
  ]);
  check('valid setup still works (redirect, admin created)',
    setupOk.status === 302
    && !!db.prepare("SELECT id FROM users WHERE username='adminr7'").get(),
    setupOk.status + ' ' + setupOk.location);
  // /setup itself redirects once an admin exists, so borrow the
  // CSRF token/session from the login page for this probe.
  const setupAgain = await postAuth('/setup', [
    ['username', 'kedua'], ['password', 'secret123'], ['confirm', 'secret123'],
    ['video_id', String(V)],
  ], '/login');
  check('setup after admin exists redirects to login, no second user',
    setupAgain.status === 302 && setupAgain.location === '/login'
    && db.prepare('SELECT COUNT(*) c FROM users').get().c === 1,
    setupAgain.status + ' ' + setupAgain.location);
  const USER = db.prepare("SELECT id FROM users WHERE username='adminr7'").get().id;

  console.log('\n[3] Login: wrong password real vs ghost id identical');
  const loginPairs = (extra) => [
    ['username', 'adminr7'], ['password', 'salah123'], ...extra,
  ];
  const loginFamilies = [...families, ['id user', USER, 'id']];
  for (const [label, real, field] of loginFamilies) {
    const f = field || label;
    resetLimiter();
    const a = await postAuth('/login', loginPairs([[f, String(real)]]));
    resetLimiter();
    const b = await postAuth('/login', loginPairs([[f, GHOST]]));
    check('login wrong-password ' + label + ' real vs ghost identical',
      sameAnswer(a, b),
      JSON.stringify({ a: [a.status, a.error], b: [b.status, b.error] }));
  }
  resetLimiter();
  const loginVideoReal = await postAuth('/login', loginPairs([['video_id', String(V)]]));
  check('login wrong-password + real video_id is generic 401',
    loginVideoReal.status === 401
    && loginVideoReal.error === 'Invalid username or password.',
    loginVideoReal.status + ' ' + loginVideoReal.error);
  resetLimiter();
  const loginQueryReal = await postAuth('/login?video_id=' + V, loginPairs([]));
  resetLimiter();
  const loginQueryGhost = await postAuth('/login?video_id=' + GHOST, loginPairs([]));
  check('login query video_id real vs ghost identical',
    sameAnswer(loginQueryReal, loginQueryGhost)
    && loginQueryReal.status === 401,
    JSON.stringify([loginQueryReal.error, loginQueryGhost.error]));
  // Repeated/array credential fields are a generic failure, not 500.
  resetLimiter();
  const loginArrayUser = await postAuth('/login', [
    ['username', 'adminr7'], ['username', 'adminr7'], ['password', 'secret123'],
  ]);
  check('login repeated username is generic 401, not 500',
    loginArrayUser.status === 401
    && loginArrayUser.error === 'Invalid username or password.',
    loginArrayUser.status + ' ' + loginArrayUser.error);

  console.log('\n[4] Login: junk not counted, valid login works, lockout still works');
  resetLimiter();
  junkAll400 = true;
  for (let i = 0; i < 6; i++) {
    const jr = await postAuth('/login', [
      ['username', 'adminr7'], ['password', 'salah123'],
      ['shuffle', 'banana'],
    ]);
    if (jr.status !== 400) junkAll400 = false;
  }
  check('6x login junk field all 400 (never lockout 429)', junkAll400);
  const loginOk = await postAuth('/login', [
    ['username', 'adminr7'], ['password', 'secret123'], ['video_id', GHOST],
  ]);
  check('valid login still works after junk attempts',
    loginOk.status === 302 && loginOk.location === '/',
    loginOk.status + ' ' + loginOk.location);
  // Folder field with VALID credentials: real vs ghost identical
  // rejection, and it does not count toward lockout either.
  const folderReal = await postAuth('/login', [
    ['username', 'adminr7'], ['password', 'secret123'],
    ['folder_id', String(FVID)],
  ]);
  const folderGhost = await postAuth('/login', [
    ['username', 'adminr7'], ['password', 'secret123'],
    ['folder_id', GHOST],
  ]);
  check('valid login + folder_id real vs ghost identical rejection',
    sameAnswer(folderReal, folderGhost) && folderReal.status === 400,
    JSON.stringify([folderReal.error, folderGhost.error]));
  const loginOk2 = await postAuth('/login', [
    ['username', 'adminr7'], ['password', 'secret123'],
  ]);
  check('valid login still works after folder rejections',
    loginOk2.status === 302 && loginOk2.location === '/',
    loginOk2.status + ' ' + loginOk2.location);
  // Wrong-password rate limit: 4 generic 401, 5th locks (429),
  // even the correct password is then refused by the limiter.
  resetLimiter();
  const wrongStatuses = [];
  for (let i = 0; i < 5; i++) {
    const wr = await postAuth('/login', loginPairs([]));
    wrongStatuses.push(wr.status);
  }
  check('wrong password x5: 401,401,401,401,429 lockout',
    JSON.stringify(wrongStatuses) === JSON.stringify([401, 401, 401, 401, 429]),
    JSON.stringify(wrongStatuses));
  const lockedOk = await postAuth('/login', [
    ['username', 'adminr7'], ['password', 'secret123'],
  ]);
  check('correct password during lockout still 429',
    lockedOk.status === 429, String(lockedOk.status));
}

main().then(() => finish(), (e) => { console.error('TEST CRASH:', e); failed++; finish(); });

function finish() {
  console.log('\nRESULT: ' + passed + ' passed, ' + failed + ' failed');
  try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch (_) {}
  process.exit(failed ? 1 : 0);
}
