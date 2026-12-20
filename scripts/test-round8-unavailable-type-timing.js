// Round 8 regression tests (re-reviewer playlist/judul):
//   1. Login timing oracle: ghost username answered 2-3ms (no
//      bcrypt compare) vs real username + wrong password 84-110ms.
//      Fix: verifyPassword always runs a cost-10 compare (dummy
//      hash for ghost/malformed, incl. array/empty password).
//   2+3. Not-yet-available fields (smart_stop_viewers>0,
//      unlist_replay_after=1, auto_youtube_event=1,
//      use_youtube_api=1, filled yt_privacy; junk shapes too) were
//      swallowed on every POST path that never called the
//      route-local helper: stream create/edit/schedule, schedule
//      create/edit/duplicate/resume/delete, playlist create, ...
//      Fix: one check in validatePostedFields (body+query) for
//      every mutating POST; pause/stop/cancel/logout exempt;
//      0/false/absent/empty still works.
//   Minor: foreign `type` swallowed (type=video on a thumbnail
//      group's pull-file and on POST /streams). Fix: type must
//      equal the endpoint/group type, rejects with no type context.
//
//   node scripts/test-round8-unavailable-type-timing.js
//
// ISOLATION: better-sqlite3 redirected to a temp DB (same pattern
// as test-playlist-title-majors.js).

const os = require('os');
const fs = require('fs');
const path = require('path');
const net = require('net');
const Module = require('module');

const ROOT = path.join(__dirname, '..');
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'awanstream-r8-'));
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

const UNAVAILABLE = [
  ['smart_stop_viewers', '5'],
  ['unlist_replay_after', '1'],
  ['auto_youtube_event', '1'],
  ['use_youtube_api', '1'],
  ['yt_privacy', 'public'],
];
const UNAVAILABLE_JUNK = [
  ['smart_stop_viewers', 'banana'],
  ['smart_stop_viewers', '-1'],
  ['unlist_replay_after', 'banana'],
  ['auto_youtube_event', 'yes'],
  ['use_youtube_api', '2'],
  ['yt_privacy', 'banana'],
];
// Once per field for HTTP legit forms (repeating a field is an
// array shape and correctly junk); unit matrix below also covers
// the '' variants one at a time.
const UNAVAILABLE_OFF_ONCE = [
  ['smart_stop_viewers', '0'],
  ['unlist_replay_after', '0'],
  ['auto_youtube_event', ''],
  ['use_youtube_api', 'false'],
  ['yt_privacy', ''],
];
const UNAVAILABLE_OFF = [
  ['smart_stop_viewers', '0'], ['smart_stop_viewers', ''],
  ['unlist_replay_after', '0'], ['unlist_replay_after', 'false'],
  ['unlist_replay_after', ''],
  ['auto_youtube_event', '0'], ['auto_youtube_event', ''],
  ['use_youtube_api', '0'], ['use_youtube_api', ''],
  ['yt_privacy', ''],
];

async function main() {
  // ---- unit: verifyPassword + central validator matrix -------------------
  console.log('\n[0] Unit: verifyPassword dummy compare + validator matrix');
  const bcrypt = require('bcryptjs');
  const compareCalls = [];
  const realCompare = bcrypt.compareSync;
  bcrypt.compareSync = function spyCompare(pw, hash) {
    compareCalls.push(hash);
    return realCompare.call(this, pw, hash);
  };
  const { verifyPassword, DUMMY_HASH } = require(path.join(ROOT, 'src', 'passwords'));
  const realHash = bcrypt.hashSync('secret123', 10);
  compareCalls.length = 0;
  check('verifyPassword ghost runs dummy cost-10 compare, false',
    verifyPassword('salah123', null) === false
    && compareCalls.length === 1 && compareCalls[0] === DUMMY_HASH
    && /^\$2a\$10\$/.test(DUMMY_HASH), JSON.stringify(compareCalls));
  compareCalls.length = 0;
  check('verifyPassword array password ghost still dummy-compares',
    verifyPassword(['secret123'], null) === false
    && compareCalls.length === 1 && compareCalls[0] === DUMMY_HASH);
  compareCalls.length = 0;
  check('verifyPassword empty password ghost still dummy-compares',
    verifyPassword('', undefined) === false
    && compareCalls.length === 1 && compareCalls[0] === DUMMY_HASH);
  compareCalls.length = 0;
  check('verifyPassword malformed stored hash dummy-compares, false',
    verifyPassword('secret123', 'bukan-hash') === false
    && compareCalls.length === 1 && compareCalls[0] === DUMMY_HASH);
  compareCalls.length = 0;
  check('verifyPassword real wrong compares real hash once',
    verifyPassword('salah123', realHash) === false
    && compareCalls.length === 1 && compareCalls[0] === realHash);
  check('verifyPassword real correct true',
    verifyPassword('secret123', realHash) === true);
  const t0 = Date.now();
  verifyPassword('salah123', null);
  check('ghost verify takes coarse bcrypt time (>=20ms)',
    Date.now() - t0 >= 20, String(Date.now() - t0));

  const { validatePostedFields } = require(path.join(ROOT, 'src', 'postedFields'));
  const fakeDb = { prepare: () => ({ get: () => null, all: () => [] }) };
  const unit = (body, opts) => validatePostedFields(fakeDb, body,
    { userId: 1, ...(opts || {}) });
  for (const [f, v] of [...UNAVAILABLE, ...UNAVAILABLE_JUNK]) {
    check('validator body ' + f + '=' + v + ' rejected',
      !!unit({ [f]: v }).error);
    check('validator query ' + f + '=' + v + ' rejected',
      !!unit({}, { query: { [f]: v } }).error);
  }
  for (const [f, v] of UNAVAILABLE_OFF) {
    check('validator ' + f + "='" + v + "' allowed",
      !unit({ [f]: v }).error, JSON.stringify(unit({ [f]: v })));
  }
  check('validator boolean true/1 numeric active rejected',
    !!unit({ use_youtube_api: true }).error
    && !!unit({ auto_youtube_event: 1 }).error
    && !!unit({ smart_stop_viewers: 5 }).error
    && !!unit({ yt_privacy: ['public'] }).error
    && !!unit({ unlist_replay_after: ['1', '0'] }).error);
  check('validator type: no-context filled type rejected',
    !!unit({ type: 'video' }).error && !!unit({}, { query: { type: 'video' } }).error);
  check('validator type: own folder type allowed, foreign rejected',
    !unit({ type: 'audio' }, { folderType: 'audio' }).error
    && !!unit({ type: 'video' }, { folderType: 'audio' }).error);
  check('validator type: group expectedType enforced with includeType',
    !unit({ type: 'thumbnail' }, { includeType: true, expectedType: 'thumbnail', folderType: 'image' }).error
    && !!unit({ type: 'video' }, { includeType: true, expectedType: 'thumbnail', folderType: 'image' }).error
    && !!unit({ type: 'video' }, { includeType: true, expectedType: null }).error);
  check('validator type: create (includeType, no group) any playlist type',
    !unit({ type: 'title' }, { includeType: true }).error
    && !!unit({ type: 'audio' }, { includeType: true }).error
    && !unit({ type: '' }).error && !unit({}).error);

  // ---- HTTP setup ---------------------------------------------------------
  const port = await freePort();
  process.env.PORT = String(port);
  process.env.SESSION_SECRET = 'test-secret-r8';
  process.env.NODE_ENV = 'test';
  const base = 'http://127.0.0.1:' + port;
  require(path.join(ROOT, 'app.js'));
  const { db } = require(path.join(ROOT, 'src', 'db'));
  const rateLimit = require(path.join(ROOT, 'src', 'rateLimit'));
  check('DB handle points at temp file',
    path.resolve(db.name) === path.resolve(TMP_DB), db.name);

  const USER_HASH = bcrypt.hashSync('secret123', 10);
  const USER = Number(db.prepare(
    'INSERT INTO users (username, password_hash) VALUES (?, ?)')
    .run('tester', USER_HASH).lastInsertRowid);
  const OTHER = Number(db.prepare(
    'INSERT INTO users (username, password_hash) VALUES (?, ?)')
    .run('lainnya', bcrypt.hashSync('secret456', 10)).lastInsertRowid);
  const V1 = Number(db.prepare(
    "INSERT INTO videos (title, filename, status) VALUES ('Vid 1', 'v1.mp4', 'ready')")
    .run().lastInsertRowid);
  const IMG_FILE = path.join(ROOT, 'public', 'uploads', 'images', 'r8-img.jpg');
  fs.mkdirSync(path.dirname(IMG_FILE), { recursive: true });
  fs.writeFileSync(IMG_FILE, 'r8-test-image');
  const IMG = Number(db.prepare(
    "INSERT INTO images (title, filename, status) VALUES ('Img', 'r8-img.jpg', 'uploaded')")
    .run().lastInsertRowid);
  const mkPlaylist = (name, type) => Number(db.prepare(
    'INSERT INTO playlists (name, type) VALUES (?, ?)').run(name, type).lastInsertRowid);
  const PLV = mkPlaylist('PL Video', 'video');
  const TITLE = mkPlaylist('Grup Judul', 'title');
  const THUMB = mkPlaylist('Grup Thumb', 'thumbnail');
  db.prepare('INSERT INTO playlist_items (playlist_id, video_id, position) VALUES (?,?,1)')
    .run(PLV, V1);

  const form = (pairs) => new URLSearchParams(pairs).toString();
  const cookiesOf = (r) => r.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  async function freshLoginPage() {
    const r = await fetch(base + '/login', { redirect: 'manual' });
    const html = await r.text();
    return {
      cookie: cookiesOf(r),
      csrf: (/name="_csrf" value="([^"]+)"/.exec(html) || [])[1] || '',
    };
  }
  async function postLogin(pairs, query) {
    const page = await freshLoginPage();
    const started = Date.now();
    const r = await fetch(base + '/login' + (query || ''), {
      method: 'POST', redirect: 'manual',
      headers: { cookie: page.cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: form([...pairs, ['_csrf', page.csrf]]),
    });
    const html = await r.text();
    const m = /alert-error">([^<]*)</.exec(html);
    return {
      status: r.status, location: r.headers.get('location') || '',
      error: m ? m[1] : '', cookie: cookiesOf(r) || page.cookie,
      csrf: page.csrf, ms: Date.now() - started,
    };
  }

  console.log('\n[1] Login timing oracle: ghost vs real identical + dummy compare');
  rateLimit._buckets.clear(); compareCalls.length = 0;
  const ghost = await postLogin([['username', 'hantu_r8'], ['password', 'salah123']]);
  check('ghost login generic 401 via dummy compare',
    ghost.status === 401 && ghost.error === 'Invalid username or password.'
    && compareCalls.length === 1 && compareCalls[0] === DUMMY_HASH,
    ghost.status + ' ' + ghost.error + ' calls=' + compareCalls.length);
  check('ghost login not instant (>=20ms coarse)', ghost.ms >= 20, ghost.ms + 'ms');
  rateLimit._buckets.clear(); compareCalls.length = 0;
  const realWrong = await postLogin([['username', 'tester'], ['password', 'salah123']]);
  check('real wrong-password identical answer, real hash compared',
    realWrong.status === ghost.status && realWrong.error === ghost.error
    && compareCalls.length === 1 && compareCalls[0] === USER_HASH,
    realWrong.status + ' ' + realWrong.error);
  for (const [label, pairs] of [
    ['ghost array password', [['username', 'hantu_r8'], ['password', 'a'], ['password', 'b']]],
    ['ghost empty password', [['username', 'hantu_r8'], ['password', '']]],
    ['ghost no password field', [['username', 'hantu_r8']]],
    ['repeated username', [['username', 'tester'], ['username', 'tester'], ['password', 'secret123']]],
    ['empty username', [['username', ''], ['password', 'secret123']]],
  ]) {
    rateLimit._buckets.clear(); compareCalls.length = 0;
    const r = await postLogin(pairs);
    check(label + ': generic 401 + dummy compare, no 500',
      r.status === 401 && r.error === 'Invalid username or password.'
      && compareCalls.length === 1 && compareCalls[0] === DUMMY_HASH,
      r.status + ' ' + r.error + ' calls=' + JSON.stringify(compareCalls.length));
  }
  rateLimit._buckets.clear();
  const loginOk = await postLogin([['username', 'tester'], ['password', 'secret123']]);
  check('valid login still works', loginOk.status === 302 && loginOk.location === '/',
    loginOk.status + ' ' + loginOk.location);
  const cookie = loginOk.cookie;
  const home = await fetch(base + '/', { headers: { cookie }, redirect: 'manual' });
  const homeHtml = await home.text();
  const csrfToken = (/name="csrf-token" content="([^"]+)"/.exec(homeHtml) || [])[1] || '';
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
  const streamByName = (n) => db.prepare('SELECT * FROM streams WHERE name=?').get(n);
  const schedCount = () => db.prepare('SELECT COUNT(*) c FROM schedules').get().c;
  const streamCount = () => db.prepare('SELECT COUNT(*) c FROM streams').get().c;
  const isErr = (r) => /error=/.test(decodeURIComponent(r.location)) || r.status >= 400;
  const isOk = (r) => /notice=/.test(r.location);

  // A legit stream to schedule/edit against.
  let r = await post('/streams', [
    ['name', 'Stream R8'], ['video_id', V1], ['platform', 'custom'],
    ['rtmp_url', 'rtmp://host.example/live'], ['stream_key', 'key-r8'],
    ...UNAVAILABLE_OFF_ONCE,
  ]);
  check('stream create with all unavailable fields 0/empty still works',
    isOk(r) && !!streamByName('Stream R8'), r.location);
  const STREAM = streamByName('Stream R8').id;

  console.log('\n[2] Streams: unavailable + foreign type on create/edit/schedule/start/delete');
  for (const [f, v] of [...UNAVAILABLE, ...UNAVAILABLE_JUNK]) {
    const nm = 'Stream Tolak ' + f + ' ' + v;
    const beforeS = streamCount(); const beforeSch = schedCount();
    r = await post('/streams', [
      ['name', nm], ['video_id', V1], ['platform', 'custom'],
      ['rtmp_url', 'rtmp://host.example/live'], ['stream_key', 'key-x'],
      ['schedule_enabled', '1'], ['start_at', '2099-03-01T10:00'],
      ['stop_at', '2099-03-01T12:00'], [f, v],
    ]);
    check('stream create+schedule ' + f + '=' + v + ' rejected, nothing stored',
      isErr(r) && !streamByName(nm) && streamCount() === beforeS
      && schedCount() === beforeSch, r.location);
    r = await post('/streams/' + STREAM + '/schedule?' + f + '=' + encodeURIComponent(v),
      [['start_at', '2099-03-02T10:00'], ['stop_at', '2099-03-02T12:00']]);
    check('stream schedule query ' + f + '=' + v + ' rejected',
      isErr(r) && schedCount() === beforeSch, r.location);
    r = await post('/streams/' + STREAM + '/schedule',
      [['start_at', '2099-03-02T10:00'], ['stop_at', '2099-03-02T12:00'], [f, v]]);
    check('stream schedule body ' + f + '=' + v + ' rejected',
      isErr(r) && schedCount() === beforeSch, r.location);
    r = await post('/streams/' + STREAM + '/edit', [
      ['name', 'Stream R8 Ubah'], ['video_id', V1], ['platform', 'custom'],
      ['rtmp_url', 'rtmp://host.example/live'],
      ['schedule_enabled', '1'], ['start_at', '2099-03-03T10:00'],
      ['stop_at', '2099-03-03T12:00'], [f, v],
    ]);
    check('stream edit+schedule ' + f + '=' + v + ' rejected, unchanged',
      isErr(r) && streamByName('Stream R8') && schedCount() === beforeSch,
      r.location);
  }
  // The exact reviewer probe: all three together.
  const beforeProbe = schedCount();
  r = await post('/streams', [
    ['name', 'Stream Probe R8'], ['video_id', V1], ['platform', 'custom'],
    ['rtmp_url', 'rtmp://host.example/live'], ['stream_key', 'key-probe'],
    ['schedule_enabled', '1'], ['start_at', '2099-03-04T10:00'],
    ['stop_at', '2099-03-04T12:00'],
    ['smart_stop_viewers', '5'], ['unlist_replay_after', '1'],
    ['auto_youtube_event', '1'],
  ]);
  check('reviewer probe stream+smart/unlist/auto rejected whole',
    isErr(r) && !streamByName('Stream Probe R8') && schedCount() === beforeProbe,
    r.location);
  for (const [label, p, pairs] of [
    ['create', '/streams', [['name', 'Stream Type'], ['video_id', V1],
      ['platform', 'custom'], ['rtmp_url', 'rtmp://host.example/live'],
      ['stream_key', 'key-t'], ['type', 'video']]],
    ['edit', '/streams/' + STREAM + '/edit', [['name', 'Stream R8'], ['video_id', V1],
      ['platform', 'custom'], ['rtmp_url', 'rtmp://host.example/live'], ['type', 'video']]],
    ['schedule', '/streams/' + STREAM + '/schedule',
      [['start_at', '2099-03-05T10:00'], ['type', 'video']]],
    ['start', '/streams/' + STREAM + '/start', [['type', 'video']]],
    ['start unavailable', '/streams/' + STREAM + '/start', [['smart_stop_viewers', '5']]],
  ]) {
    const beforeSch = schedCount();
    r = await post(p, pairs);
    check('stream ' + label + ' foreign/unavailable field rejected',
      isErr(r) && !streamByName('Stream Type') && schedCount() === beforeSch
      && db.prepare('SELECT status FROM streams WHERE id=?').get(STREAM).status !== 'running',
      r.location);
  }
  const sacStream = Number(db.prepare(
    `INSERT INTO streams (name, video_id, platform, rtmp_url, stream_key, status)
     VALUES ('Stream Korban', ?, 'custom', 'rtmp://host.example/live', 'k', 'idle')`)
    .run(V1).lastInsertRowid);
  r = await post('/streams/' + sacStream + '/delete', [['yt_privacy', 'public']]);
  check('stream delete + yt_privacy rejected, row remains',
    isErr(r) && !!db.prepare('SELECT id FROM streams WHERE id=?').get(sacStream),
    r.location);
  r = await post('/streams/' + sacStream + '/delete?type=video', []);
  check('stream delete query type=video rejected, row remains',
    isErr(r) && !!db.prepare('SELECT id FROM streams WHERE id=?').get(sacStream),
    r.location);
  r = await post('/streams/' + STREAM + '/schedule',
    [['start_at', '2099-03-06T10:00'], ['stop_at', '2099-03-06T12:00'],
     ...UNAVAILABLE_OFF_ONCE]);
  check('stream schedule legit (0/empty fields) still works',
    isOk(r) && schedCount() === beforeProbe + 1, r.location);

  r = await post('/streams/' + STREAM + '/edit', [
    ['name', 'Stream R8'], ['video_id', V1], ['platform', 'custom'],
    ['rtmp_url', 'rtmp://host.example/live'], ...UNAVAILABLE_OFF_ONCE,
  ]);
  check('stream edit legit (0/empty) still works', isOk(r), r.location);

  console.log('\n[3] Schedules: unavailable on create/edit/duplicate/resume/delete');
  const timing = [['schedule_type', 'daily'], ['daily_time_start', '10:00'],
    ['daily_time_stop', '12:00'], ['mode_duration', 'fixed']];
  for (const [f, v] of UNAVAILABLE) {
    const beforeSch = schedCount(); const beforeS = streamCount();
    r = await post('/schedules', [
      ['stream_id', STREAM], ...timing, [f, v],
    ]);
    check('schedule create existing-stream ' + f + ' rejected',
      isErr(r) && schedCount() === beforeSch, r.location);
    const nm = 'Jadwal Tolak ' + f;
    r = await post('/schedules', [
      ['name', nm], ['video_id', V1], ['stream_key', 'key-' + f],
      ['schedule_type', 'once'], ['start_at', '2099-04-01T10:00'], [f, v],
    ]);
    check('schedule create new-stream ' + f + ' rejected, nothing stored',
      isErr(r) && !streamByName(nm) && schedCount() === beforeSch
      && streamCount() === beforeS, r.location);
    r = await post('/schedules?' + f + '=' + encodeURIComponent(v),
      [['stream_id', STREAM], ...timing]);
    check('schedule create query ' + f + ' rejected',
      isErr(r) && schedCount() === beforeSch, r.location);
  }
  // One paused schedule for edit/duplicate/resume/delete probes.
  const SCHED = Number(db.prepare(
    `INSERT INTO schedules (stream_id, start_at, stop_at, status, schedule_type,
       daily_time_start, daily_time_stop, mode_duration, paused)
     VALUES (?, '2099-01-01T03:00:00.000Z', '2099-01-01T05:00:00.000Z',
       'cancelled', 'daily', '20:00', '21:00', 'fixed', 1)`).run(STREAM).lastInsertRowid);
  for (const [f, v] of [...UNAVAILABLE, ['type', 'video']]) {
    const beforeSch = schedCount(); const beforeS = streamCount();
    r = await post('/schedules/' + SCHED + '/edit', [...timing, [f, v]]);
    check('schedule edit ' + f + ' rejected, stays paused',
      isErr(r) && db.prepare('SELECT paused FROM schedules WHERE id=?').get(SCHED).paused === 1,
      r.location);
    r = await post('/schedules/' + SCHED + '/duplicate', [[f, v]]);
    check('schedule duplicate ' + f + ' rejected, no copy',
      isErr(r) && schedCount() === beforeSch && streamCount() === beforeS,
      r.location);
    r = await post('/schedules/' + SCHED + '/toggle', [[f, v]]);
    check('schedule resume ' + f + ' rejected, stays paused',
      isErr(r) && db.prepare('SELECT paused FROM schedules WHERE id=?').get(SCHED).paused === 1,
      r.location);
    r = await post('/schedules/' + SCHED + '/delete', [[f, v]]);
    check('schedule delete ' + f + ' rejected, row remains',
      isErr(r) && !!db.prepare('SELECT id FROM schedules WHERE id=?').get(SCHED),
      r.location);
    r = await post('/schedules/' + SCHED + '/delete?' + f + '=' + encodeURIComponent(v), []);
    check('schedule delete query ' + f + ' rejected, row remains',
      isErr(r) && !!db.prepare('SELECT id FROM schedules WHERE id=?').get(SCHED),
      r.location);
  }
  r = await post('/schedules/' + SCHED + '/toggle', [...UNAVAILABLE_OFF_ONCE]);
  check('schedule resume legit (0/empty) still works',
    isOk(r) && db.prepare('SELECT paused FROM schedules WHERE id=?').get(SCHED).paused === 0,
    r.location);
  r = await post('/schedules/' + SCHED + '/toggle',
    [['smart_stop_viewers', 'banana'], ['yt_privacy', 'public'], ['type', 'video']]);
  check('schedule pause with junk/unavailable/type still allowed (safe)',
    isOk(r) && db.prepare('SELECT paused FROM schedules WHERE id=?').get(SCHED).paused === 1,
    r.location);
  r = await post('/schedules/' + SCHED + '/cancel',
    [['smart_stop_viewers', '5'], ['use_youtube_api', '1']]);
  check('schedule cancel with unavailable fields still allowed (safe)',
    isOk(r), r.location);
  r = await post('/streams/' + STREAM + '/stop',
    [['smart_stop_viewers', '5'], ['type', 'video']]);
  check('stream stop with unavailable/type still allowed (safe)', isOk(r), r.location);

  console.log('\n[4] Playlists: unavailable create + foreign type per group');
  const plCount = () => db.prepare('SELECT COUNT(*) c FROM playlists').get().c;
  for (const [f, v] of UNAVAILABLE) {
    const before = plCount();
    r = await post('/playlists', [['name', 'PL Tolak ' + f], ['type', 'video'], [f, v]]);
    check('playlist create ' + f + ' rejected, nothing created',
      isErr(r) && plCount() === before, r.location);
  }
  r = await post('/playlists', [['name', 'PL Sah R8'], ['type', 'video'], ...UNAVAILABLE_OFF_ONCE]);
  check('playlist create legit (0/empty) still works',
    isOk(r) && !!db.prepare("SELECT id FROM playlists WHERE name='PL Sah R8'").get(),
    r.location);
  r = await post('/playlists?type=thumbnail', [['name', 'PL Query Type'], ['type', 'video']]);
  check('playlist create query type mismatch rejected',
    isErr(r) && !db.prepare("SELECT id FROM playlists WHERE name='PL Query Type'").get(),
    r.location);
  const thumbItems = () => db.prepare(
    'SELECT COUNT(*) c FROM playlist_thumbnail_items WHERE playlist_id=?').get(THUMB).c;
  r = await post('/playlists/' + THUMB + '/thumbnails/pull-file',
    [['image_id', IMG], ['type', 'video']]);
  check('thumbnail pull-file + type=video rejected, item not added',
    isErr(r) && thumbItems() === 0, r.location);
  r = await post('/playlists/' + THUMB + '/thumbnails/pull-file',
    [['image_id', IMG], ['type', 'thumbnail'], ['smart_stop_viewers', '5']]);
  check('thumbnail pull-file + smart_stop rejected, item not added',
    isErr(r) && thumbItems() === 0, r.location);
  r = await post('/playlists/' + THUMB + '/thumbnails/pull-file',
    [['image_id', IMG], ['type', 'thumbnail']]);
  check('thumbnail pull-file + own type=thumbnail still works',
    isOk(r) && thumbItems() === 1, r.location);
  r = await post('/playlists/' + TITLE + '/titles',
    [['title', 'Judul Type Asing'], ['type', 'video']]);
  check('title add + type=video rejected',
    isErr(r) && !db.prepare(
      "SELECT id FROM playlist_title_items WHERE title='Judul Type Asing'").get(),
    r.location);
  r = await post('/playlists/' + TITLE + '/titles',
    [['title', 'Judul Sah R8'], ['type', 'title']]);
  check('title add + own type=title still works',
    isOk(r) && !!db.prepare(
      "SELECT id FROM playlist_title_items WHERE title='Judul Sah R8'").get(),
    r.location);
  r = await post('/playlists/' + PLV + '/add-video',
    [['video_id', V1], ['type', 'title']]);
  check('add-video + type=title rejected', isErr(r), r.location);
  let jr = await postJson('/playlists/' + PLV + '/sync',
    { video_ids: [V1], type: 'title' });
  check('sync + type=title rejected', jr.status === 400, jr.text);
  jr = await postJson('/playlists/' + PLV + '/sync',
    { video_ids: [V1], type: 'video', smart_stop_viewers: 5 });
  check('sync + smart_stop_viewers=5 rejected', jr.status === 400, jr.text);
  jr = await postJson('/playlists/' + PLV + '/sync',
    { video_ids: [V1], type: 'video', smart_stop_viewers: 0, yt_privacy: '' });
  check('sync legit own type + 0/empty still works', jr.status === 200, jr.text);
  jr = await postJson('/playlists/' + PLV + '/edit',
    { name: 'PL Video', type: 'thumbnail' });
  check('playlist edit + foreign type rejected', jr.status === 400, jr.text);
  r = await post('/playlists/' + PLV + '/settings',
    [['loop_playlist', '1'], ['shuffle', '0'], ['type', 'muxing']]);
  check('playlist settings + foreign type rejected', isErr(r), r.location);
  const sacPl = mkPlaylist('PL Korban', 'video');
  r = await post('/playlists/' + sacPl + '/delete', [['type', 'title']]);
  check('playlist delete + foreign type rejected, row remains',
    isErr(r) && !!db.prepare('SELECT id FROM playlists WHERE id=?').get(sacPl),
    r.location);
  r = await post('/playlists/' + sacPl + '/delete', [['use_youtube_api', '1']]);
  check('playlist delete + use_youtube_api rejected, row remains',
    isErr(r) && !!db.prepare('SELECT id FROM playlists WHERE id=?').get(sacPl),
    r.location);

  console.log('\n[5] Other POST families + auth paths');
  const HIST = Number(db.prepare(
    "INSERT INTO stream_history (stream_name) VALUES ('Hist R8')").run().lastInsertRowid);
  r = await post('/history/' + HIST + '/delete', [['smart_stop_viewers', '5']]);
  check('history delete + smart_stop rejected, row remains',
    isErr(r) && !!db.prepare('SELECT id FROM stream_history WHERE id=?').get(HIST),
    r.location);
  r = await post('/history/' + HIST + '/delete', [['type', 'video']]);
  check('history delete + type=video rejected, row remains',
    isErr(r) && !!db.prepare('SELECT id FROM stream_history WHERE id=?').get(HIST),
    r.location);
  r = await post('/users/me', [['username', 'tester'], ['yt_privacy', 'public']]);
  check('users/me + yt_privacy rejected', isErr(r), r.location);
  r = await post('/youtube/templates',
    [['title', 'Tpl R8'], ['privacy', 'public'], ['use_youtube_api', '1']]);
  check('youtube template + use_youtube_api rejected, nothing stored',
    isErr(r) && !db.prepare("SELECT id FROM youtube_templates WHERE title='Tpl R8'").get(),
    r.location);
  r = await post('/videos/folders/create',
    [['name', 'Folder R8'], ['type', 'audio'], ['redirect', '/videos']]);
  check('videos folders/create + type=audio rejected',
    isErr(r) && !db.prepare("SELECT id FROM folders WHERE name='Folder R8'").get(),
    r.location);
  r = await post('/videos/folders/create',
    [['name', 'Folder R8'], ['type', 'video'], ['smart_stop_viewers', '5'],
     ['redirect', '/videos']]);
  check('videos folders/create + smart_stop rejected',
    isErr(r) && !db.prepare("SELECT id FROM folders WHERE name='Folder R8'").get(),
    r.location);
  r = await post('/videos/folders/create',
    [['name', 'Folder R8'], ['type', 'video'], ['redirect', '/videos']]);
  check('videos folders/create legit own type still works',
    isOk(r) && !!db.prepare("SELECT id FROM folders WHERE name='Folder R8'").get(),
    r.location);
  // Change/reset/delete password: array shapes never 500, wrong
  // own-password answers identical for real vs ghost target.
  r = await post('/users/me/password', [
    ['current_password', 'salah123'], ['current_password', 'x'],
    ['new_password', 'baru12345'], ['confirm_password', 'baru12345'],
  ]);
  check('change password array current rejected, no 500, hash unchanged',
    r.status === 302 && isErr(r)
    && db.prepare('SELECT password_hash FROM users WHERE id=?').get(USER).password_hash === USER_HASH,
    r.status + ' ' + r.location);
  const resetReal = await post('/users/' + OTHER + '/reset-password', [
    ['my_password', 'salah123'], ['new_password', 'baru12345'],
    ['confirm_password', 'baru12345'],
  ]);
  const resetGhost = await post('/users/99999/reset-password', [
    ['my_password', 'salah123'], ['new_password', 'baru12345'],
    ['confirm_password', 'baru12345'],
  ]);
  check('reset wrong my-password real vs ghost target identical',
    resetReal.location === resetGhost.location && isErr(resetReal),
    resetReal.location + ' vs ' + resetGhost.location);
  r = await post('/users/' + OTHER + '/delete',
    [['my_password', 'salah123'], ['my_password', 'x']]);
  check('delete user array my_password rejected, no 500, user remains',
    r.status === 302 && isErr(r)
    && !!db.prepare('SELECT id FROM users WHERE id=?').get(OTHER),
    r.status + ' ' + r.location);
  r = await post('/users', [
    ['username', 'baru_r8'], ['password', 'secret123'], ['password', 'x'],
    ['confirm_password', 'secret123'],
  ]);
  check('create user array password rejected, no 500, no user',
    r.status === 302 && isErr(r)
    && !db.prepare("SELECT id FROM users WHERE username='baru_r8'").get(),
    r.status + ' ' + r.location);
  r = await post('/profile', [['username', 'tester'], ['smart_stop_viewers', '5']]);
  check('profile query/body smart_stop rejected (307 target validates)',
    r.status === 307, r.status + ' ' + r.location);
  r = await post('/profile?smart_stop_viewers=5', [['username', 'tester']]);
  check('profile query smart_stop rejected before 307',
    isErr(r) && r.status === 302, r.status + ' ' + r.location);
  r = await post('/youtube/disconnect', [['use_youtube_api', '1']]);
  check('youtube disconnect + use_youtube_api rejected', isErr(r), r.location);
  const AUD = Number(db.prepare(
    "INSERT INTO audio_tracks (title, filename, status) VALUES ('Aud R8', 'a-r8.mp3', 'uploaded')")
    .run().lastInsertRowid);
  r = await post('/audio/' + AUD + '/delete', [['auto_youtube_event', '1']]);
  check('audio delete + auto_youtube_event rejected, row remains',
    isErr(r) && !!db.prepare('SELECT id FROM audio_tracks WHERE id=?').get(AUD),
    r.location);
  r = await post('/audio/' + AUD + '/rename',
    [['title', 'Aud R8 Baru'], ['type', 'video']]);
  check('audio rename + type=video rejected, title unchanged',
    isErr(r) && db.prepare('SELECT title FROM audio_tracks WHERE id=?').get(AUD).title === 'Aud R8',
    r.location);
  // Logout with junk fields stays a safe action (fresh session).
  rateLimit._buckets.clear();
  const second = await postLogin([['username', 'tester'], ['password', 'secret123']]);
  const home2 = await fetch(base + '/', { headers: { cookie: second.cookie }, redirect: 'manual' });
  const csrf2 = (/name="csrf-token" content="([^"]+)"/.exec(await home2.text()) || [])[1] || '';
  const lo = await fetch(base + '/logout', {
    method: 'POST', redirect: 'manual',
    headers: { cookie: second.cookie, 'content-type': 'application/x-www-form-urlencoded' },
    body: form([['smart_stop_viewers', 'banana'], ['type', 'video'],
      ['_csrf', csrf2]]),
  });
  await lo.text();
  check('logout with junk fields still allowed (safe)',
    lo.status === 302 && (lo.headers.get('location') || '') === '/login',
    lo.status + ' ' + (lo.headers.get('location') || ''));

  bcrypt.compareSync = realCompare;
  try { fs.unlinkSync(IMG_FILE); } catch (_) {}
}

main().then(() => finish(), (e) => { console.error('TEST CRASH:', e); failed++; finish(); });

function finish() {
  console.log('\nRESULT: ' + passed + ' passed, ' + failed + ' failed');
  try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch (_) {}
  process.exit(failed ? 1 : 0);
}
