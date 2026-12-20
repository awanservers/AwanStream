// Round 9 regression tests (re-reviewer playlist/judul):
//   Mayor 1: cross-type folders could be renamed/deleted via the
//     VIDEO folder endpoints (no type='video' filter), unfiling
//     audio/image assets; delete-videos accepted an audio folder.
//   Mayor 2: bcrypt-shaped hash with cost outside 4..31 made
//     compareSync throw (instant 500 + timing oracle) or hang
//     (cost 20..31). Out-of-4..12 is malformed -> dummy compare;
//     any compare throw falls back to dummy + false.
//   Minor 3: legacy cost-9 hash totalled cost9+dummy10 (117ms vs
//     ghost ~80ms). Padding now sums to exactly cost-10 work.
//   Minor 4: legacy playlist type='' settings rejected type=video
//     with an empty-type message; edit/sync/settings now share the
//     type||'video' normalization.
//
//   node scripts/test-round9-folder-cost-legacy.js
// ISOLATION: better-sqlite3 redirected to a temp DB (round 8 pattern).

const os = require('os');
const fs = require('fs');
const path = require('path');
const net = require('net');
const Module = require('module');

const ROOT = path.join(__dirname, '..');
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'awanstream-r9-'));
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
const costOf = (h) => Number(/^\$2[aby]\$(\d{2})\$/.exec(h)[1]);
const workUnits = (hashes) => hashes.reduce((sum, h) => sum + (1 << costOf(h)), 0);

async function main() {
  console.log('\n[0] Unit: verifyPassword cost range + padding');
  const bcrypt = require('bcryptjs');
  const compareCalls = [];
  const realCompare = bcrypt.compareSync;
  let throwOnHash = null;
  bcrypt.compareSync = function spyCompare(pw, hash) {
    compareCalls.push(hash);
    if (hash === throwOnHash) throw new Error('Illegal number of rounds (simulated corrupt)');
    return realCompare.call(this, pw, hash);
  };
  const { verifyPassword, DUMMY_HASH } = require(path.join(ROOT, 'src', 'passwords'));
  const shaped = (cost) => '$2a$' + cost + '$' + 'A'.repeat(53);
  for (const cost of ['00', '03', '13', '20', '31', '32', '99']) {
    compareCalls.length = 0;
    let result; let threw = false;
    try { result = verifyPassword('secret123', shaped(cost)); } catch (_) { threw = true; }
    check('cost ' + cost + ' hash: malformed -> dummy cost-10 only, false, no throw',
      !threw && result === false && compareCalls.length === 1
      && compareCalls[0] === DUMMY_HASH,
      'threw=' + threw + ' calls=' + JSON.stringify(compareCalls.map(costOf)));
  }
  // A real hash re-labelled with an out-of-range cost must not be
  // compared (and the correct password must not authenticate).
  const real10 = bcrypt.hashSync('secret123', 10);
  compareCalls.length = 0;
  check('real hash relabelled cost 32: correct password still false via dummy',
    verifyPassword('secret123', real10.replace('$10$', '$32$')) === false
    && compareCalls.length === 1 && compareCalls[0] === DUMMY_HASH);
  // Compare throwing for any other corrupt shape -> dummy + false.
  throwOnHash = real10;
  compareCalls.length = 0;
  let corruptResult; let corruptThrew = false;
  try { corruptResult = verifyPassword('secret123', real10); } catch (_) { corruptThrew = true; }
  throwOnHash = null;
  check('compareSync throw: falls back to dummy compare, false, no 500 path',
    !corruptThrew && corruptResult === false
    && compareCalls.length === 2 && compareCalls[1] === DUMMY_HASH,
    JSON.stringify(compareCalls.map(costOf)));
  // Padding: total work exactly 2^10 for every legacy cost 4..9,
  // correct password still authenticates.
  for (const cost of [4, 5, 6, 7, 8, 9]) {
    const legacy = bcrypt.hashSync('secret123', cost);
    compareCalls.length = 0;
    const wrong = verifyPassword('salah123', legacy);
    check('legacy cost ' + cost + ' wrong: total work = cost-10 units',
      wrong === false && compareCalls[0] === legacy
      && workUnits(compareCalls) === 1024,
      JSON.stringify(compareCalls.map(costOf)));
    check('legacy cost ' + cost + ' correct password still true',
      verifyPassword('secret123', legacy) === true);
  }
  compareCalls.length = 0;
  check('cost 10 wrong: single real compare, 1024 units',
    verifyPassword('salah123', real10) === false
    && compareCalls.length === 1 && workUnits(compareCalls) === 1024);
  const real12 = bcrypt.hashSync('secret123', 12);
  check('cost 12 (accepted max) correct true / wrong false',
    verifyPassword('secret123', real12) === true
    && verifyPassword('salah123', real12) === false);
  // Loose timing: cost-9 wrong vs ghost, median of 3, same coarse
  // band (was ~1.5x). Generous bounds, not a flaky stopwatch test.
  const legacy9 = bcrypt.hashSync('secret123', 9);
  const medianMs = (fn) => {
    const times = [];
    for (let i = 0; i < 3; i++) {
      const t = Date.now(); fn(); times.push(Date.now() - t);
    }
    return times.sort((a, b) => a - b)[1];
  };
  const ghostMs = medianMs(() => verifyPassword('salah123', null));
  const legacy9Ms = medianMs(() => verifyPassword('salah123', legacy9));
  check('timing cost9 wrong ~= ghost (ratio 0.5..1.6)',
    legacy9Ms >= ghostMs * 0.5 && legacy9Ms <= ghostMs * 1.6,
    'ghost=' + ghostMs + 'ms cost9=' + legacy9Ms + 'ms');

  // ---- HTTP setup ---------------------------------------------------
  const port = await freePort();
  process.env.PORT = String(port);
  process.env.SESSION_SECRET = 'r9-test-secret';
  process.env.NODE_ENV = 'test';
  const base = 'http://127.0.0.1:' + port;
  require(path.join(ROOT, 'app.js'));
  const { db } = require(path.join(ROOT, 'src', 'db'));
  const rateLimit = require(path.join(ROOT, 'src', 'rateLimit'));
  check('DB handle points at temp file',
    path.resolve(db.name) === path.resolve(TMP_DB), db.name);

  const mkUser = (name, hash) => Number(db.prepare(
    'INSERT INTO users (username, password_hash) VALUES (?, ?)')
    .run(name, hash).lastInsertRowid);
  mkUser('tester', bcrypt.hashSync('secret123', 10));
  mkUser('cost03', shaped('03'));
  mkUser('cost32', shaped('32'));
  mkUser('cost20', shaped('20'));
  mkUser('legacy9', bcrypt.hashSync('secret123', 9));

  const form = (pairs) => new URLSearchParams(pairs).toString();
  const cookiesOf = (r) => r.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  async function postLogin(username, password) {
    const page = await fetch(base + '/login', { redirect: 'manual' });
    const html = await page.text();
    const cookie = cookiesOf(page);
    const csrf = (/name="_csrf" value="([^"]+)"/.exec(html) || [])[1] || '';
    rateLimit._buckets.clear();
    compareCalls.length = 0;
    const started = Date.now();
    const r = await fetch(base + '/login', {
      method: 'POST', redirect: 'manual',
      headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: form([['username', username], ['password', password], ['_csrf', csrf]]),
    });
    const body = await r.text();
    const m = /alert-error">([^<]*)</.exec(body);
    return {
      status: r.status, location: r.headers.get('location') || '',
      error: m ? m[1] : '', cookie: cookiesOf(r) || cookie,
      ms: Date.now() - started, calls: [...compareCalls],
    };
  }

  console.log('\n[1] Login: out-of-range-cost stored hash = generic 401, never 500/hang');
  const ghost = await postLogin('hantu_r9', 'salah123');
  check('ghost login generic 401 dummy compare',
    ghost.status === 401 && ghost.error === 'Invalid username or password.'
    && ghost.calls.length === 1 && ghost.calls[0] === DUMMY_HASH,
    ghost.status + ' ' + ghost.error);
  for (const name of ['cost03', 'cost32', 'cost20']) {
    const r = await postLogin(name, 'secret123');
    check(name + ' login: identical 401 via dummy, not instant, not hang',
      r.status === 401 && r.error === ghost.error
      && r.calls.length === 1 && r.calls[0] === DUMMY_HASH
      && r.ms >= 20 && r.ms < 5000,
      r.status + ' ' + r.error + ' ' + r.ms + 'ms calls=' + r.calls.length);
  }
  const legacyWrong = await postLogin('legacy9', 'salah123');
  check('legacy cost9 wrong login: 401, total work cost-10 units',
    legacyWrong.status === 401 && legacyWrong.error === ghost.error
    && workUnits(legacyWrong.calls) === 1024,
    legacyWrong.status + ' ' + JSON.stringify(legacyWrong.calls.map(costOf)));
  const legacyOk = await postLogin('legacy9', 'secret123');
  check('legacy cost9 correct login still works',
    legacyOk.status === 302 && legacyOk.location === '/',
    legacyOk.status + ' ' + legacyOk.location);
  const loginOk = await postLogin('tester', 'secret123');
  check('valid cost10 login still works',
    loginOk.status === 302 && loginOk.location === '/',
    loginOk.status + ' ' + loginOk.location);
  const cookie = loginOk.cookie;
  const home = await fetch(base + '/', { headers: { cookie }, redirect: 'manual' });
  const csrfToken = (/name="csrf-token" content="([^"]+)"/.exec(await home.text()) || [])[1] || '';
  check('session csrf obtained', !!csrfToken);
  const post = async (p, pairs) => {
    const r = await fetch(base + p, {
      method: 'POST', redirect: 'manual',
      headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: form([...pairs, ['_csrf', csrfToken]]),
    });
    await r.text();
    return { status: r.status, location: r.headers.get('location') || '' };
  };
  const postJson = async (p, obj) => {
    const r = await fetch(base + p, {
      method: 'POST', redirect: 'manual',
      headers: {
        cookie, 'content-type': 'application/json',
        'x-csrf-token': csrfToken, accept: 'application/json',
      },
      body: JSON.stringify(obj),
    });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch (_) {}
    return { status: r.status, json, text };
  };
  const isErr = (r) => /error=/.test(decodeURIComponent(r.location)) || r.status >= 400;
  const isOk = (r) => /notice=/.test(decodeURIComponent(r.location));

  console.log('\n[2] Folders: cross-type rename/delete/delete-videos rejected, no mutation');
  const mkFolder = (name, type) => Number(db.prepare(
    'INSERT INTO folders (name, type) VALUES (?, ?)').run(name, type).lastInsertRowid);
  const folderRow = (id) => db.prepare('SELECT * FROM folders WHERE id=?').get(id);
  const F_VIDEO = mkFolder('Folder Video R9', 'video');
  const F_AUDIO = mkFolder('Folder Audio R9', 'audio');
  const F_IMAGE = mkFolder('Folder Image R9', 'image');
  const V1 = Number(db.prepare(
    "INSERT INTO videos (title, filename, status, folder_id) VALUES ('Vid R9','v9.mp4','ready',?)")
    .run(F_VIDEO).lastInsertRowid);
  const V_IN_AUDIO_FOLDER = Number(db.prepare(
    "INSERT INTO videos (title, filename, status, folder_id) VALUES ('Vid Salah Folder','v9b.mp4','ready',?)")
    .run(F_AUDIO).lastInsertRowid);
  const AUD = Number(db.prepare(
    "INSERT INTO audio_tracks (title, filename, status, folder_id) VALUES ('Aud R9','a9.mp3','uploaded',?)")
    .run(F_AUDIO).lastInsertRowid);
  const IMG = Number(db.prepare(
    "INSERT INTO images (title, filename, status, folder_id) VALUES ('Img R9','i9.jpg','uploaded',?)")
    .run(F_IMAGE).lastInsertRowid);
  const videoRow = (id) => db.prepare('SELECT * FROM videos WHERE id=?').get(id);

  let r = await post('/videos/folders/' + F_AUDIO + '/rename', [['name', 'Dibajak']]);
  check('audio folder rename via videos: not found, name unchanged',
    isErr(r) && /Folder\+not\+found/.test(r.location)
    && folderRow(F_AUDIO).name === 'Folder Audio R9', r.location);
  r = await post('/videos/folders/' + F_IMAGE + '/rename', [['name', 'Dibajak']]);
  check('image folder rename via videos: not found, name unchanged',
    isErr(r) && folderRow(F_IMAGE).name === 'Folder Image R9', r.location);
  r = await post('/videos/folders/' + F_IMAGE + '/delete', []);
  check('image folder delete via videos: not found, folder+asset filing intact',
    isErr(r) && !!folderRow(F_IMAGE)
    && db.prepare('SELECT folder_id FROM images WHERE id=?').get(IMG).folder_id === F_IMAGE,
    r.location);
  r = await post('/videos/folders/' + F_AUDIO + '/delete', []);
  check('audio folder delete via videos: not found, folder+assets intact',
    isErr(r) && !!folderRow(F_AUDIO)
    && db.prepare('SELECT folder_id FROM audio_tracks WHERE id=?').get(AUD).folder_id === F_AUDIO
    && videoRow(V_IN_AUDIO_FOLDER).folder_id === F_AUDIO, r.location);
  r = await post('/videos/folders/' + F_AUDIO + '/delete-videos', []);
  check('delete-videos on audio folder: not found, video inside survives',
    isErr(r) && /Folder\+not\+found/.test(r.location)
    && !!videoRow(V_IN_AUDIO_FOLDER), r.location);
  r = await post('/videos/folders/' + F_IMAGE + '/delete-videos', []);
  check('delete-videos on image folder: not found',
    isErr(r) && !!folderRow(F_IMAGE), r.location);
  // The mirror directions (already type-filtered, keep them honest).
  r = await post('/audio/folders/' + F_VIDEO + '/delete', []);
  check('video folder delete via audio: rejected, intact',
    isErr(r) && !!folderRow(F_VIDEO) && videoRow(V1).folder_id === F_VIDEO, r.location);
  r = await post('/images/folders/' + F_VIDEO + '/delete', []);
  check('video folder delete via images: rejected, intact',
    isErr(r) && !!folderRow(F_VIDEO) && videoRow(V1).folder_id === F_VIDEO, r.location);
  r = await post('/audio/folders/' + F_IMAGE + '/delete', []);
  check('image folder delete via audio: rejected, intact',
    isErr(r) && !!folderRow(F_IMAGE), r.location);
  r = await post('/images/folders/' + F_AUDIO + '/delete', []);
  check('audio folder delete via images: rejected, intact',
    isErr(r) && !!folderRow(F_AUDIO), r.location);
  r = await post('/videos/folders/99999/rename', [['name', 'Hantu']]);
  check('ghost folder rename via videos: not found', isErr(r), r.location);
  // Legit own-type operations still work.
  r = await post('/videos/folders/' + F_VIDEO + '/rename', [['name', 'Folder Video Baru']]);
  check('video folder rename via videos still works',
    isOk(r) && folderRow(F_VIDEO).name === 'Folder Video Baru', r.location);
  const F_VIDEO2 = mkFolder('Folder Video Hapus', 'video');
  const V2 = Number(db.prepare(
    "INSERT INTO videos (title, filename, status, folder_id) VALUES ('Vid R9b','v9c.mp4','ready',?)")
    .run(F_VIDEO2).lastInsertRowid);
  r = await post('/videos/folders/' + F_VIDEO2 + '/delete-videos', []);
  check('delete-videos on own video folder still works',
    isOk(r) && !videoRow(V2) && !!folderRow(F_VIDEO2), r.location);
  r = await post('/videos/folders/' + F_VIDEO + '/delete', []);
  check('video folder delete via videos still works, asset unfiled not deleted',
    isOk(r) && !folderRow(F_VIDEO) && !!videoRow(V1)
    && videoRow(V1).folder_id === null, r.location);
  r = await post('/audio/folders/' + F_AUDIO + '/delete', []);
  check('audio folder delete via audio still works',
    (isOk(r) || r.status === 200) && !folderRow(F_AUDIO), r.location);
  r = await post('/images/folders/' + F_IMAGE + '/delete', []);
  check('image folder delete via images still works',
    (isOk(r) || r.status === 200) && !folderRow(F_IMAGE), r.location);

  console.log("\n[3] Legacy playlist type='': settings/edit/sync agree it is video");
  const LEGACY = Number(db.prepare(
    "INSERT INTO playlists (name, type, loop_playlist, shuffle) VALUES ('PL Legacy','',1,0)")
    .run().lastInsertRowid);
  const plRow = (id) => db.prepare('SELECT * FROM playlists WHERE id=?').get(id);
  r = await post('/playlists/' + LEGACY + '/settings',
    [['type', 'video'], ['name', 'PL Legacy Baru'], ['loop_playlist', '1'], ['shuffle', '0']]);
  check("settings type=video on type='' accepted, saved",
    isOk(r) && plRow(LEGACY).name === 'PL Legacy Baru', r.location);
  r = await post('/playlists/' + LEGACY + '/settings',
    [['type', 'title'], ['name', 'PL Bajakan']]);
  check("settings type=title on type='' rejected naming video, unchanged",
    isErr(r) && /harus video|sekarang: video/.test(decodeURIComponent(r.location))
    && plRow(LEGACY).name === 'PL Legacy Baru', r.location);
  r = await post('/playlists/' + LEGACY + '/edit',
    [['type', 'video'], ['name', 'PL Legacy Edit']]);
  check("edit type=video on type='' accepted",
    isOk(r) && plRow(LEGACY).name === 'PL Legacy Edit', r.location);
  let jr = await postJson('/playlists/' + LEGACY + '/sync',
    { type: 'video', video_ids: [V1] });
  check("sync type=video on type='' accepted, item stored",
    jr.status === 200 && jr.json && jr.json.ok === true
    && db.prepare('SELECT COUNT(*) c FROM playlist_items WHERE playlist_id=?')
      .get(LEGACY).c === 1,
    jr.status + ' ' + jr.text);
  jr = await postJson('/playlists/' + LEGACY + '/sync',
    { type: 'title', video_ids: [] });
  check("sync type=title on type='' rejected, items intact",
    jr.status === 400
    && db.prepare('SELECT COUNT(*) c FROM playlist_items WHERE playlist_id=?')
      .get(LEGACY).c === 1,
    jr.status + ' ' + jr.text);
  r = await post('/playlists/' + LEGACY + '/add-video', [['video_id', V_IN_AUDIO_FOLDER]]);
  check("add-video on type='' works (video playlist)",
    isOk(r) && db.prepare('SELECT COUNT(*) c FROM playlist_items WHERE playlist_id=?')
      .get(LEGACY).c === 2, r.location);
  // Unknown (non-empty, non-allowlist) type: clear rejection, no save.
  const WEIRD = Number(db.prepare(
    "INSERT INTO playlists (name, type) VALUES ('PL Aneh','banana')").run().lastInsertRowid);
  jr = await postJson('/playlists/' + WEIRD + '/sync', { video_ids: [V1] });
  check('sync unknown type: clear message, nothing stored',
    jr.status === 400 && /tidak dikenal/.test(jr.text)
    && db.prepare('SELECT COUNT(*) c FROM playlist_items WHERE playlist_id=?')
      .get(WEIRD).c === 0,
    jr.status + ' ' + jr.text);
  r = await post('/playlists/' + WEIRD + '/settings', [['type', 'video'], ['name', 'X']]);
  check('settings unknown type + type=video rejected, unchanged',
    isErr(r) && plRow(WEIRD).name === 'PL Aneh', r.location);

  bcrypt.compareSync = realCompare;
}

main().then(() => finish(), (e) => { console.error('TEST CRASH:', e); failed++; finish(); });

function finish() {
  console.log('\nRESULT: ' + passed + ' passed, ' + failed + ' failed');
  try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch (_) {}
  process.exit(failed ? 1 : 0);
}
