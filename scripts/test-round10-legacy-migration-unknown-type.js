// Round 10 regression tests (re-reviewer playlist/judul):
//   Mayor 1: legacy playlist/folder type='' (or NULL) was invisible
//     in lists/counts/dropdowns and rejected as stream/schedule
//     source outside the playlist handlers. ensureSchema now
//     normalizes ''/NULL -> 'video' once at the root (the pre-type
//     default; both columns DEFAULT 'video'), idempotently, without
//     touching known or unknown types.
//   Mayor 2: editing a playlist whose stored type is unknown
//     ('banana') validated video_ids/audio_ids, applied neither,
//     renamed the row and reported ok:true. Edit (+settings, same
//     as sync) now rejects unknown stored types before any
//     mutation; content handlers already did via getPlaylistOfType;
//     delete stays allowed for cleanup.
//   Minor 3: bcrypt cost 11/12 imported hashes still authenticate
//     (accepted timing tradeoff, documented in src/passwords.js +
//     CHANGELOG) — asserted here so nobody "fixes" it by locking
//     valid passwords out.
//
//   node scripts/test-round10-legacy-migration-unknown-type.js
// ISOLATION: better-sqlite3 redirected to a temp DB (round 8/9
// pattern), pre-seeded with a legacy schema BEFORE app boot so the
// migration itself is what is under test.

const os = require('os');
const fs = require('fs');
const path = require('path');
const net = require('net');
const Module = require('module');

const ROOT = path.join(__dirname, '..');
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'awanstream-r10-'));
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
  // ---- Pre-seed a legacy DB (type columns nullable, ''/NULL rows) --
  const Database = require('better-sqlite3');
  const seed = new Database('ignored-redirected-to-temp');
  seed.exec(`
    CREATE TABLE playlists (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      loop_playlist INTEGER NOT NULL DEFAULT 1,
      shuffle INTEGER NOT NULL DEFAULT 0,
      type TEXT,
      user_id INTEGER DEFAULT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE folders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      type TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE audio_tracks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      filename TEXT NOT NULL,
      size_bytes INTEGER NOT NULL DEFAULT 0,
      duration_seconds REAL,
      codec TEXT,
      bitrate INTEGER,
      sample_rate INTEGER,
      channels INTEGER,
      status TEXT NOT NULL DEFAULT 'uploaded',
      folder_id INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);
  const seedPl = (name, type) => Number(seed.prepare(
    'INSERT INTO playlists (name, type) VALUES (?, ?)').run(name, type).lastInsertRowid);
  const seedFolder = (name, type) => Number(seed.prepare(
    'INSERT INTO folders (name, type) VALUES (?, ?)').run(name, type).lastInsertRowid);
  const PL_EMPTY = seedPl('PL Legacy Kosong R10', '');
  const PL_NULL = seedPl('PL Legacy Null R10', null);
  const PL_MUX = seedPl('PL Muxing R10', 'muxing');
  const PL_TITLE = seedPl('Grup Judul R10', 'title');
  const PL_THUMB = seedPl('Grup Thumb R10', 'thumbnail');
  const PL_BANANA = seedPl('PL Banana R10', 'banana');
  const F_EMPTY = seedFolder('Folder Legacy Kosong R10', '');
  const F_NULL = seedFolder('Folder Legacy Null R10', null);
  const F_AUDIO = seedFolder('Folder Audio R10', 'audio');
  const F_IMAGE = seedFolder('Folder Image R10', 'image');
  const F_BANANA = seedFolder('Folder Banana R10', 'banana');
  const F_LEGACY_AUDIO = seedFolder('Folder Legacy Isi Audio R10', '');
  seed.prepare(
    "INSERT INTO audio_tracks (title, filename, status, folder_id) VALUES ('Aud Legacy R10','al10.mp3','uploaded',?)"
  ).run(F_LEGACY_AUDIO);
  seed.close();

  // ---- Boot (ensureSchema runs the migration) ----------------------
  const port = await freePort();
  process.env.PORT = String(port);
  process.env.SESSION_SECRET = 'test-secret-round10';
  process.env.NODE_ENV = 'test';
  const base = 'http://127.0.0.1:' + port;
  require(path.join(ROOT, 'app.js'));
  const { db, ensureSchema } = require(path.join(ROOT, 'src', 'db'));
  check('DB handle points at temp file',
    path.resolve(db.name) === path.resolve(TMP_DB), db.name);
  const plType = (id) => db.prepare('SELECT type FROM playlists WHERE id=?').get(id).type;
  const fType = (id) => db.prepare('SELECT type FROM folders WHERE id=?').get(id).type;

  console.log('\n[0] Migration: legacy type empty/null -> video, others untouched');
  check("playlist type='' normalized to video", plType(PL_EMPTY) === 'video', plType(PL_EMPTY));
  check('playlist type NULL normalized to video', plType(PL_NULL) === 'video', String(plType(PL_NULL)));
  check("folder type='' normalized to video", fType(F_EMPTY) === 'video', fType(F_EMPTY));
  check('folder type NULL normalized to video', fType(F_NULL) === 'video', String(fType(F_NULL)));
  check('known playlist types untouched',
    plType(PL_MUX) === 'muxing' && plType(PL_TITLE) === 'title' && plType(PL_THUMB) === 'thumbnail');
  check('known folder types untouched', fType(F_AUDIO) === 'audio' && fType(F_IMAGE) === 'image');
  check('unknown types untouched (quarantine, not guessed)',
    plType(PL_BANANA) === 'banana' && fType(F_BANANA) === 'banana');
  check("legacy folder holding audio tracks ends 'audio' (existing inference)",
    fType(F_LEGACY_AUDIO) === 'audio', fType(F_LEGACY_AUDIO));
  // Idempotent: a second boot/migration changes nothing, and a row
  // inserted later with '' (hand-edit) is healed on next boot too.
  const before = db.prepare('SELECT id, type FROM playlists ORDER BY id').all()
    .concat(db.prepare('SELECT id, type FROM folders ORDER BY id').all());
  ensureSchema();
  const after = db.prepare('SELECT id, type FROM playlists ORDER BY id').all()
    .concat(db.prepare('SELECT id, type FROM folders ORDER BY id').all());
  check('migration idempotent on re-run', JSON.stringify(before) === JSON.stringify(after));
  const PL_LATE = Number(db.prepare(
    "INSERT INTO playlists (name, type) VALUES ('PL Legacy Telat R10','')").run().lastInsertRowid);
  ensureSchema();
  check("late '' row healed by next ensureSchema", plType(PL_LATE) === 'video', plType(PL_LATE));

  // ---- Login --------------------------------------------------------
  const bcrypt = require('bcryptjs');
  db.prepare('INSERT INTO users (username, password_hash) VALUES (?, ?)')
    .run('tester', bcrypt.hashSync('secret123', 10));
  const form = (pairs) => new URLSearchParams(pairs).toString();
  const cookiesOf = (r) => r.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  const loginPage = await fetch(base + '/login', { redirect: 'manual' });
  const loginHtml = await loginPage.text();
  const loginCookie = cookiesOf(loginPage);
  const loginCsrf = (/name="_csrf" value="([^"]+)"/.exec(loginHtml) || [])[1] || '';
  const loginRes = await fetch(base + '/login', {
    method: 'POST', redirect: 'manual',
    headers: { cookie: loginCookie, 'content-type': 'application/x-www-form-urlencoded' },
    body: form([['username', 'tester'], ['password', 'secret123'], ['_csrf', loginCsrf]]),
  });
  await loginRes.text();
  const cookie = cookiesOf(loginRes) || loginCookie;
  check('valid login works', loginRes.status === 302, String(loginRes.status));
  const home = await fetch(base + '/', { headers: { cookie }, redirect: 'manual' });
  const csrfToken = (/name="csrf-token" content="([^"]+)"/.exec(await home.text()) || [])[1] || '';
  check('session csrf obtained', !!csrfToken);
  const get = async (p) => {
    const r = await fetch(base + p, { headers: { cookie }, redirect: 'manual' });
    return { status: r.status, text: await r.text(), location: r.headers.get('location') || '' };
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

  const V1 = Number(db.prepare(
    "INSERT INTO videos (title, filename, status) VALUES ('Vid R10','v10.mp4','ready')")
    .run().lastInsertRowid);
  const A1 = Number(db.prepare(
    "INSERT INTO audio_tracks (title, filename, status) VALUES ('Aud R10','a10.mp3','uploaded')")
    .run().lastInsertRowid);
  db.prepare('INSERT INTO playlist_items (playlist_id, video_id, position) VALUES (?,?,1)')
    .run(PL_EMPTY, V1);

  console.log('\n[1] Legacy rows visible: list, dropdowns, folder bar, rename');
  let page = await get('/playlists?type=video');
  check('legacy playlists in video list',
    page.status === 200 && page.text.includes('PL Legacy Kosong R10')
    && page.text.includes('PL Legacy Null R10'), 'status=' + page.status);
  page = await get('/streams/playlist');
  check('legacy playlist in stream dropdown',
    page.status === 200 && page.text.includes('PL Legacy Kosong R10'), 'status=' + page.status);
  page = await get('/schedules');
  check('legacy playlist in schedule dropdown',
    page.status === 200 && page.text.includes('PL Legacy Kosong R10'), 'status=' + page.status);
  page = await get('/videos');
  check('legacy folders in video folder bar',
    page.status === 200 && page.text.includes('Folder Legacy Kosong R10')
    && page.text.includes('Folder Legacy Null R10'), 'status=' + page.status);
  let r = await post('/videos/folders/' + F_EMPTY + '/rename',
    [['name', 'Folder Legacy Baru R10']]);
  check('legacy folder rename via videos works',
    isOk(r) && db.prepare('SELECT name FROM folders WHERE id=?').get(F_EMPTY).name
      === 'Folder Legacy Baru R10', r.location);
  r = await post('/videos/folders/' + F_AUDIO + '/rename', [['name', 'Dibajak R10']]);
  check('cross-type folder rename still rejected',
    isErr(r) && db.prepare('SELECT name FROM folders WHERE id=?').get(F_AUDIO).name
      === 'Folder Audio R10', r.location);

  console.log('\n[2] Legacy playlist usable as stream + schedule source');
  r = await post('/streams', [
    ['name', 'Stream Legacy R10'], ['playlist_id', PL_EMPTY], ['platform', 'custom'],
    ['rtmp_url', 'rtmp://host.example/live'], ['stream_key', 'key-r10-stream'],
  ]);
  const streamRow = db.prepare('SELECT * FROM streams WHERE name=?').get('Stream Legacy R10');
  check('stream create with legacy playlist source works',
    isOk(r) && !!streamRow && streamRow.playlist_id === PL_EMPTY, r.location);
  r = await post('/schedules', [
    ['name', 'Jadwal Legacy R10'], ['playlist_id', PL_EMPTY],
    ['platform', 'custom'], ['rtmp_url', 'rtmp://host.example/live'],
    ['stream_key', 'key-r10-sched'], ['schedule_type', 'once'],
    ['start_at', '2099-01-01T10:00'],
  ]);
  const schedStream = db.prepare('SELECT * FROM streams WHERE name=?').get('Jadwal Legacy R10');
  const schedCount = schedStream
    ? db.prepare('SELECT COUNT(*) c FROM schedules WHERE stream_id=?').get(schedStream.id).c : 0;
  check('schedule create with legacy playlist source works',
    isOk(r) && !!schedStream && schedStream.playlist_id === PL_EMPTY && schedCount === 1,
    r.location);
  // Reference validation helper agrees (streams/schedules/start paths).
  const { playlistRefError, postedPlaylistRefs } = require(path.join(ROOT, 'src', 'playlistTypes'));
  check('playlistRefError accepts legacy (now video) source',
    playlistRefError(db, { playlist_id: PL_NULL }) === null);
  check('postedPlaylistRefs accepts legacy source, rejects banana source',
    !postedPlaylistRefs(db, { playlist_id: String(PL_NULL) }).error
    && !!postedPlaylistRefs(db, { playlist_id: String(PL_BANANA) }).error);

  console.log('\n[3] Unknown stored type: edit/settings/content rejected, no mutation');
  const plRow = (id) => db.prepare('SELECT * FROM playlists WHERE id=?').get(id);
  const itemCount = (id) => db.prepare(
    'SELECT COUNT(*) c FROM playlist_items WHERE playlist_id=?').get(id).c;
  const audioItemCount = (id) => db.prepare(
    'SELECT COUNT(*) c FROM playlist_audio_items WHERE playlist_id=?').get(id).c;
  let jr = await postJson('/playlists/' + PL_BANANA + '/edit',
    { name: 'Banana Diganti', video_ids: [V1], audio_ids: [A1] });
  check('edit banana JSON: 400 tidak dikenal, name+items unchanged',
    jr.status === 400 && /tidak dikenal/.test(jr.text)
    && plRow(PL_BANANA).name === 'PL Banana R10'
    && itemCount(PL_BANANA) === 0 && audioItemCount(PL_BANANA) === 0,
    jr.status + ' ' + jr.text);
  jr = await postJson('/playlists/' + PL_BANANA + '/muxing',
    { name: 'Banana Diganti', video_ids: [V1], audio_ids: [A1] });
  check('muxing-endpoint edit banana: 400, unchanged',
    jr.status === 400 && /tidak dikenal/.test(jr.text)
    && plRow(PL_BANANA).name === 'PL Banana R10' && itemCount(PL_BANANA) === 0,
    jr.status + ' ' + jr.text);
  r = await post('/playlists/' + PL_BANANA + '/edit',
    [['name', 'Banana Diganti'], ['video_ids', V1]]);
  check('edit banana form: error redirect, unchanged',
    isErr(r) && /tidak dikenal/.test(decodeURIComponent(r.location))
    && plRow(PL_BANANA).name === 'PL Banana R10' && itemCount(PL_BANANA) === 0,
    r.location);
  r = await post('/playlists/' + PL_BANANA + '/settings',
    [['name', 'Banana Diganti'], ['loop_playlist', '0'], ['shuffle', '1']]);
  check('settings banana: rejected, name/loop/shuffle unchanged',
    isErr(r) && /tidak dikenal/.test(decodeURIComponent(r.location))
    && plRow(PL_BANANA).name === 'PL Banana R10'
    && plRow(PL_BANANA).loop_playlist === 1 && plRow(PL_BANANA).shuffle === 0,
    r.location);
  jr = await postJson('/playlists/' + PL_BANANA + '/sync', { video_ids: [V1] });
  check('sync banana: 400 tidak dikenal (unchanged behaviour)',
    jr.status === 400 && /tidak dikenal/.test(jr.text) && itemCount(PL_BANANA) === 0,
    jr.status + ' ' + jr.text);
  r = await post('/playlists/' + PL_BANANA + '/add-video', [['video_id', V1]]);
  check('add-video banana rejected, no item', isErr(r) && itemCount(PL_BANANA) === 0, r.location);
  r = await post('/playlists/' + PL_BANANA + '/move-up/1', []);
  check('move-up banana rejected', isErr(r), r.location);
  r = await post('/playlists/' + PL_BANANA + '/remove-item/1', []);
  check('remove-item banana rejected', isErr(r), r.location);
  r = await post('/playlists/' + PL_BANANA + '/titles', [['title', 'Judul Nyasar R10']]);
  check('add-title banana rejected, no title stored',
    isErr(r) && db.prepare('SELECT COUNT(*) c FROM playlist_title_items WHERE playlist_id=?')
      .get(PL_BANANA).c === 0, r.location);
  r = await post('/playlists/' + PL_BANANA + '/titles/bulk-delete', [['item_ids', '1']]);
  check('bulk-delete titles banana rejected', isErr(r), r.location);
  const fd = new FormData();
  fd.append('file', new Blob(['Judul Import R10,Desc,tags'], { type: 'text/csv' }), 'judul.csv');
  const importRes = await fetch(base + '/playlists/' + PL_BANANA + '/titles/import', {
    method: 'POST', redirect: 'manual',
    headers: { cookie, 'x-csrf-token': csrfToken }, body: fd,
  });
  await importRes.text();
  check('import titles banana rejected, nothing stored',
    /error=/.test(importRes.headers.get('location') || '')
    && db.prepare('SELECT COUNT(*) c FROM playlist_title_items WHERE playlist_id=?')
      .get(PL_BANANA).c === 0, importRes.headers.get('location') || '');
  page = await get('/playlists/' + PL_BANANA + '/titles/export');
  check('export titles banana 404', page.status === 404, 'status=' + page.status);
  r = await post('/playlists/' + PL_BANANA + '/thumbnails/pull-folder',
    [['folder_id', F_IMAGE]]);
  check('thumbnail pull-folder banana rejected, no item',
    isErr(r) && db.prepare('SELECT COUNT(*) c FROM playlist_thumbnail_items WHERE playlist_id=?')
      .get(PL_BANANA).c === 0, r.location);
  r = await post('/playlists/' + PL_BANANA + '/thumbnails/pull-file', [['image_id', '1']]);
  check('thumbnail pull-file banana rejected', isErr(r), r.location);
  // Legit edit still applies (guard must not break known types).
  jr = await postJson('/playlists/' + PL_NULL + '/edit',
    { name: 'PL Legacy Null Edit R10', video_ids: [V1] });
  check('edit legacy (now video) playlist applies name+items',
    jr.status === 200 && jr.json && jr.json.ok === true
    && plRow(PL_NULL).name === 'PL Legacy Null Edit R10' && itemCount(PL_NULL) === 1,
    jr.status + ' ' + jr.text);
  // Delete remains the cleanup path for unknown-type rows.
  r = await post('/playlists/' + PL_BANANA + '/delete', []);
  check('delete banana still allowed (cleanup)',
    isOk(r) && !plRow(PL_BANANA), r.location);

  console.log('\n[4] Bcrypt cost 11/12 imported hash: still authenticates (tradeoff)');
  const compareCalls = [];
  const realCompare = bcrypt.compareSync;
  bcrypt.compareSync = function spyCompare(pw, hash) {
    compareCalls.push(hash);
    return realCompare.call(this, pw, hash);
  };
  const { verifyPassword, DUMMY_HASH } = require(path.join(ROOT, 'src', 'passwords'));
  const costOf = (h) => Number(/^\$2[aby]\$(\d{2})\$/.exec(h)[1]);
  const workUnits = (hashes) => hashes.reduce((sum, h) => sum + (1 << costOf(h)), 0);
  for (const cost of [11, 12]) {
    const imported = bcrypt.hashSync('secret123', cost);
    compareCalls.length = 0;
    check('cost ' + cost + ' correct password still true (not locked out)',
      verifyPassword('secret123', imported) === true
      && workUnits(compareCalls) === (1 << cost),
      JSON.stringify(compareCalls.map(costOf)));
    check('cost ' + cost + ' wrong password false',
      verifyPassword('salah123', imported) === false);
  }
  compareCalls.length = 0;
  check('ghost still exactly cost-10 work (dummy not raised)',
    verifyPassword('salah123', null) === false
    && compareCalls.length === 1 && compareCalls[0] === DUMMY_HASH
    && workUnits(compareCalls) === 1024);
  bcrypt.compareSync = realCompare;
}

main().then(() => finish(), (e) => { console.error('TEST CRASH:', e); failed++; finish(); });

function finish() {
  console.log('\nRESULT: ' + passed + ' passed, ' + failed + ' failed');
  try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch (_) {}
  process.exit(failed ? 1 : 0);
}
