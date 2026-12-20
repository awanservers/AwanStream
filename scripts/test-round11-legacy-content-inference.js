// Round 11 regression tests (re-reviewer playlist/judul):
//   Mayor 1: the unconditional "folder holding audio -> audio"
//     boot update flipped image/video/banana folders containing an
//     audio track to 'audio' on every boot. Inference now applies
//     ONLY to rows that were ''/NULL before normalization; known
//     and unknown types are never touched, whatever they contain.
//   Mayor 2: blanket ''/NULL -> 'video' stranded other contents
//     (image-only folder, video+audio folder, title/thumbnail/
//     audio-only playlist became an empty-looking video row).
//     ''/NULL rows now infer from actual contents when the content
//     is a single unambiguous kind (folder image/audio/video,
//     playlist title/thumbnail/muxing/video); ambiguous mixed
//     contents are quarantined as type 'unknown' (rejected by
//     handlers, deletable for cleanup), never guessed.
//   Minor 1: unknown-type folders had no cleanup path (rename and
//     all three folder delete endpoints rejected them). The videos
//     folder delete endpoint now also deletes unknown-type folders
//     (contents unfiled); known types still only delete via their
//     own endpoint.
//   Minor 2: round 8/9/10/11 suites added to CI.
//
//   node scripts/test-round11-legacy-content-inference.js
// ISOLATION: better-sqlite3 redirected to a temp DB (round 8/9/10
// pattern), pre-seeded with a legacy schema + contents BEFORE app
// boot so the migration itself is what is under test.

const os = require('os');
const fs = require('fs');
const path = require('path');
const net = require('net');
const Module = require('module');

const ROOT = path.join(__dirname, '..');
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'awanstream-r11-'));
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
  // ---- Pre-seed legacy DB: nullable type + real contents -----------
  const Database = require('better-sqlite3');
  const seed = new Database('ignored-redirected-to-temp');
  seed.exec(`
    CREATE TABLE playlists (id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL, loop_playlist INTEGER NOT NULL DEFAULT 1,
      shuffle INTEGER NOT NULL DEFAULT 0, type TEXT,
      user_id INTEGER DEFAULT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE folders (id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL, type TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE videos (id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL, filename TEXT NOT NULL,
      size_bytes INTEGER NOT NULL DEFAULT 0, duration_seconds REAL,
      status TEXT NOT NULL DEFAULT 'uploaded', folder_id INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE audio_tracks (id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL, filename TEXT NOT NULL,
      size_bytes INTEGER NOT NULL DEFAULT 0, duration_seconds REAL,
      status TEXT NOT NULL DEFAULT 'uploaded', folder_id INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE images (id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL, filename TEXT NOT NULL,
      size_bytes INTEGER NOT NULL DEFAULT 0, width INTEGER DEFAULT 0,
      height INTEGER DEFAULT 0, mime_type TEXT, folder_id INTEGER,
      status TEXT NOT NULL DEFAULT 'uploaded',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE playlist_items (id INTEGER PRIMARY KEY AUTOINCREMENT,
      playlist_id INTEGER NOT NULL, video_id INTEGER NOT NULL,
      position INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE playlist_audio_items (id INTEGER PRIMARY KEY AUTOINCREMENT,
      playlist_id INTEGER NOT NULL, audio_id INTEGER NOT NULL,
      position INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE playlist_title_items (id INTEGER PRIMARY KEY AUTOINCREMENT,
      playlist_id INTEGER NOT NULL, title TEXT NOT NULL,
      description TEXT DEFAULT '', tags TEXT DEFAULT '',
      position INTEGER NOT NULL DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE playlist_thumbnail_items (id INTEGER PRIMARY KEY AUTOINCREMENT,
      playlist_id INTEGER NOT NULL, image_id INTEGER, custom_title TEXT,
      position INTEGER NOT NULL DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
  `);
  let seq = 0;
  const mkFolder = (type) => Number(seed.prepare(
    'INSERT INTO folders (name, type) VALUES (?, ?)')
    .run('F R11 ' + (++seq) + ' ' + String(type), type).lastInsertRowid);
  const mkPl = (type) => Number(seed.prepare(
    'INSERT INTO playlists (name, type) VALUES (?, ?)')
    .run('PL R11 ' + (++seq) + ' ' + String(type), type).lastInsertRowid);
  const addVideo = (folderId) => Number(seed.prepare(
    "INSERT INTO videos (title, filename, status, folder_id) VALUES (?, ?, 'ready', ?)")
    .run('Vid R11 ' + (++seq), 'v' + seq + '.mp4', folderId).lastInsertRowid);
  const addAudio = (folderId) => Number(seed.prepare(
    "INSERT INTO audio_tracks (title, filename, status, folder_id) VALUES (?, ?, 'uploaded', ?)")
    .run('Aud R11 ' + (++seq), 'a' + seq + '.mp3', folderId).lastInsertRowid);
  const addImage = (folderId) => Number(seed.prepare(
    "INSERT INTO images (title, filename, status, folder_id) VALUES (?, ?, 'uploaded', ?)")
    .run('Img R11 ' + (++seq), 'i' + seq + '.jpg', folderId).lastInsertRowid);
  // Shared assets for playlist items (folder-less).
  const V = addVideo(null); const A = addAudio(null); const I = addImage(null);
  const plVideo = (pl) => seed.prepare(
    'INSERT INTO playlist_items (playlist_id, video_id, position) VALUES (?,?,1)').run(pl, V);
  const plAudio = (pl) => seed.prepare(
    'INSERT INTO playlist_audio_items (playlist_id, audio_id, position) VALUES (?,?,1)').run(pl, A);
  const plTitle = (pl) => seed.prepare(
    "INSERT INTO playlist_title_items (playlist_id, title, position) VALUES (?,'Judul R11',1)").run(pl);
  const plThumb = (pl) => seed.prepare(
    'INSERT INTO playlist_thumbnail_items (playlist_id, image_id, position) VALUES (?,?,1)').run(pl, I);

  // Folder ''/NULL cases: [label, type, contents, expected]
  const folderCases = [];
  const folderCase = (label, type, kinds, expected) => {
    const id = mkFolder(type);
    for (const k of kinds) ({ v: addVideo, a: addAudio, i: addImage })[k](id);
    folderCases.push([label, id, expected]);
    return id;
  };
  folderCase("folder '' empty -> video", '', [], 'video');
  folderCase('folder NULL empty -> video', null, [], 'video');
  folderCase("folder '' video-only -> video", '', ['v'], 'video');
  folderCase('folder NULL video-only -> video', null, ['v', 'v'], 'video');
  folderCase("folder '' audio-only -> audio", '', ['a'], 'audio');
  folderCase('folder NULL audio-only -> audio', null, ['a', 'a'], 'audio');
  folderCase("folder '' image-only -> image", '', ['i'], 'image');
  folderCase('folder NULL image-only -> image', null, ['i'], 'image');
  folderCase("folder '' video+audio -> unknown", '', ['v', 'a'], 'unknown');
  folderCase('folder NULL video+image -> unknown', null, ['v', 'i'], 'unknown');
  folderCase("folder '' audio+image -> unknown", '', ['a', 'i'], 'unknown');
  const F_MIXED = folderCase("folder '' video+audio+image -> unknown", '', ['v', 'a', 'i'], 'unknown');
  // Known/unknown folder types containing audio (Mayor 1): untouched.
  const F_VIDEO_AUDIO = folderCase('folder video + audio stays video', 'video', ['a'], 'video');
  folderCase('folder video + video+audio+image stays video', 'video', ['v', 'a', 'i'], 'video');
  const F_AUDIO = folderCase('folder audio + video+image stays audio', 'audio', ['v', 'i'], 'audio');
  const F_IMAGE = folderCase('folder image + audio stays image', 'image', ['a'], 'image');
  const F_BANANA = folderCase('folder banana + audio stays banana', 'banana', ['a'], 'banana');
  folderCase('folder banana + all stays banana', 'banana', ['v', 'a', 'i'], 'banana');
  folderCase('folder unknown + audio stays unknown', 'unknown', ['a'], 'unknown');

  // Playlist ''/NULL cases.
  const plCases = [];
  const plCase = (label, type, kinds, expected) => {
    const id = mkPl(type);
    for (const k of kinds) ({ v: plVideo, a: plAudio, t: plTitle, h: plThumb })[k](id);
    plCases.push([label, id, expected]);
    return id;
  };
  plCase("playlist '' empty -> video", '', [], 'video');
  plCase('playlist NULL empty -> video', null, [], 'video');
  plCase("playlist '' video-only -> video", '', ['v'], 'video');
  plCase("playlist '' audio-only -> muxing", '', ['a'], 'muxing');
  plCase('playlist NULL audio-only -> muxing', null, ['a'], 'muxing');
  plCase("playlist '' video+audio -> muxing", '', ['v', 'a'], 'muxing');
  plCase('playlist NULL video+audio -> muxing', null, ['v', 'a'], 'muxing');
  const PL_TITLE = plCase("playlist '' title-only -> title", '', ['t'], 'title');
  plCase('playlist NULL title-only -> title', null, ['t', 't'], 'title');
  plCase("playlist '' thumbnail-only -> thumbnail", '', ['h'], 'thumbnail');
  plCase('playlist NULL thumbnail-only -> thumbnail', null, ['h'], 'thumbnail');
  plCase("playlist '' video+title -> unknown", '', ['v', 't'], 'unknown');
  plCase("playlist '' audio+title -> unknown", '', ['a', 't'], 'unknown');
  plCase('playlist NULL title+thumbnail -> unknown', null, ['t', 'h'], 'unknown');
  plCase("playlist '' video+thumbnail -> unknown", '', ['v', 'h'], 'unknown');
  plCase("playlist '' video+audio+title -> unknown", '', ['v', 'a', 't'], 'unknown');
  plCase("playlist '' audio+thumbnail -> unknown", '', ['a', 'h'], 'unknown');
  // Known/unknown playlist types with any contents: untouched.
  plCase('playlist video + title stays video', 'video', ['t'], 'video');
  plCase('playlist muxing + title stays muxing', 'muxing', ['v', 'a', 't'], 'muxing');
  plCase('playlist title + video stays title', 'title', ['v', 't'], 'title');
  plCase('playlist thumbnail + audio stays thumbnail', 'thumbnail', ['a', 'h'], 'thumbnail');
  const PL_BANANA = plCase('playlist banana + all stays banana', 'banana', ['v', 'a', 't', 'h'], 'banana');
  plCase('playlist unknown + title stays unknown', 'unknown', ['t'], 'unknown');
  seed.close();

  // ---- Boot (ensureSchema runs the inference) -----------------------
  const port = await freePort();
  process.env.PORT = String(port);
  process.env.SESSION_SECRET = 'test-secret-round11';
  process.env.NODE_ENV = 'test';
  const base = 'http://127.0.0.1:' + port;
  require(path.join(ROOT, 'app.js'));
  const { db, ensureSchema } = require(path.join(ROOT, 'src', 'db'));
  check('DB handle points at temp file',
    path.resolve(db.name) === path.resolve(TMP_DB), db.name);
  const fType = (id) => { const r = db.prepare('SELECT type FROM folders WHERE id=?').get(id); return r && r.type; };
  const plType = (id) => { const r = db.prepare('SELECT type FROM playlists WHERE id=?').get(id); return r && r.type; };

  console.log('\n[0] Folder inference: only \'\'/NULL, by contents');
  for (const [label, id, expected] of folderCases) {
    check(label, fType(id) === expected, String(fType(id)));
  }
  console.log('\n[1] Playlist inference: only \'\'/NULL, by contents');
  for (const [label, id, expected] of plCases) {
    check(label, plType(id) === expected, String(plType(id)));
  }
  // Contents of quarantined rows are untouched.
  check('quarantined folder contents intact',
    db.prepare('SELECT COUNT(*) c FROM videos WHERE folder_id=?').get(F_MIXED).c === 1
    && db.prepare('SELECT COUNT(*) c FROM audio_tracks WHERE folder_id=?').get(F_MIXED).c === 1
    && db.prepare('SELECT COUNT(*) c FROM images WHERE folder_id=?').get(F_MIXED).c === 1);
  check('banana playlist contents intact',
    db.prepare('SELECT COUNT(*) c FROM playlist_title_items WHERE playlist_id=?').get(PL_BANANA).c === 1);

  console.log('\n[2] Idempotent on repeated boot; late \'\' rows healed by contents');
  const snapshot = () => JSON.stringify(
    db.prepare('SELECT id, type FROM playlists ORDER BY id').all()
      .concat(db.prepare('SELECT id, type FROM folders ORDER BY id').all()));
  const before = snapshot();
  ensureSchema(); ensureSchema();
  check('repeated ensureSchema changes nothing (no sticky audio flip)',
    snapshot() === before);
  const lateFolder = Number(db.prepare(
    "INSERT INTO folders (name, type) VALUES ('Folder Telat Gambar R11','')").run().lastInsertRowid);
  db.prepare("INSERT INTO images (title, filename, status, folder_id) VALUES ('Img Telat','late.jpg','uploaded',?)")
    .run(lateFolder);
  const latePl = Number(db.prepare(
    "INSERT INTO playlists (name, type) VALUES ('PL Telat Judul R11','')").run().lastInsertRowid);
  db.prepare("INSERT INTO playlist_title_items (playlist_id, title) VALUES (?, 'Judul Telat R11')").run(latePl);
  const lateMixed = Number(db.prepare(
    "INSERT INTO folders (name, type) VALUES ('Folder Telat Campur R11',NULL)").run().lastInsertRowid);
  db.prepare("INSERT INTO videos (title, filename, status, folder_id) VALUES ('Vid Telat','late.mp4','ready',?)")
    .run(lateMixed);
  db.prepare("INSERT INTO audio_tracks (title, filename, status, folder_id) VALUES ('Aud Telat','late.mp3','uploaded',?)")
    .run(lateMixed);
  ensureSchema();
  check("late '' image folder -> image", fType(lateFolder) === 'image', String(fType(lateFolder)));
  check("late '' title playlist -> title", plType(latePl) === 'title', String(plType(latePl)));
  check('late NULL mixed folder -> unknown', fType(lateMixed) === 'unknown', String(fType(lateMixed)));

  // ---- Login ---------------------------------------------------------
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
  const isErr = (r) => /error=/.test(decodeURIComponent(r.location)) || r.status >= 400;
  const isOk = (r) => /notice=/.test(decodeURIComponent(r.location));
  const folderRow = (id) => db.prepare('SELECT * FROM folders WHERE id=?').get(id);

  console.log('\n[3] Inferred rows visible in their own lists');
  let page = await get('/playlists?type=title');
  const titleName = db.prepare('SELECT name FROM playlists WHERE id=?').get(PL_TITLE).name;
  check('inferred title playlist in title list',
    page.status === 200 && page.text.includes(titleName), 'status=' + page.status);
  page = await get('/images');
  const lateFolderName = 'Folder Telat Gambar R11';
  check('inferred image folder in image folder bar',
    page.status === 200 && page.text.includes(lateFolderName), 'status=' + page.status);

  console.log('\n[4] Unknown-type folder cleanup via videos delete endpoint');
  // Rename still rejected for banana (only delete is the cleanup).
  let r = await post('/videos/folders/' + F_BANANA + '/rename', [['name', 'Banana Baru R11']]);
  check('rename banana folder still rejected',
    isErr(r) && folderRow(F_BANANA) && folderRow(F_BANANA).name !== 'Banana Baru R11', r.location);
  // Banana via audio/image delete: still rejected (one endpoint only).
  r = await post('/audio/folders/' + F_BANANA + '/delete', []);
  check('delete banana via audio endpoint rejected, intact',
    isErr(r) && !!folderRow(F_BANANA), r.location);
  r = await post('/images/folders/' + F_BANANA + '/delete', []);
  check('delete banana via images endpoint rejected, intact',
    isErr(r) && !!folderRow(F_BANANA), r.location);
  // Banana via videos delete: allowed, contents unfiled not deleted.
  const bananaAudio = db.prepare('SELECT id FROM audio_tracks WHERE folder_id=?').get(F_BANANA).id;
  r = await post('/videos/folders/' + F_BANANA + '/delete', []);
  check('delete banana via videos endpoint allowed (cleanup)',
    isOk(r) && !folderRow(F_BANANA), r.location);
  check('banana folder contents unfiled, not deleted',
    db.prepare('SELECT folder_id FROM audio_tracks WHERE id=?').get(bananaAudio).folder_id === null);
  // Quarantined 'unknown' (ambiguous legacy) via videos delete.
  const mixedCounts = () => ['videos', 'audio_tracks', 'images'].map((t) =>
    db.prepare('SELECT COUNT(*) c FROM ' + t + ' WHERE folder_id=?').get(F_MIXED).c);
  r = await post('/videos/folders/' + F_MIXED + '/delete', []);
  check('delete quarantined unknown folder via videos allowed',
    isOk(r) && !folderRow(F_MIXED), r.location);
  check('unknown folder contents all unfiled',
    JSON.stringify(mixedCounts()) === '[0,0,0]', JSON.stringify(mixedCounts()));
  // '' folder inserted after boot (not yet migrated) also cleanable.
  const emptyFolder = Number(db.prepare(
    "INSERT INTO folders (name, type) VALUES ('Folder Kosong Tipe R11','')").run().lastInsertRowid);
  r = await post('/videos/folders/' + emptyFolder + '/delete', []);
  check("delete '' folder via videos allowed", isOk(r) && !folderRow(emptyFolder), r.location);

  console.log('\n[5] Known types still only delete via their own endpoint');
  r = await post('/videos/folders/' + F_AUDIO + '/delete', []);
  check('audio folder via videos delete rejected, intact',
    isErr(r) && !!folderRow(F_AUDIO), r.location);
  r = await post('/videos/folders/' + F_IMAGE + '/delete', []);
  check('image folder via videos delete rejected, intact',
    isErr(r) && !!folderRow(F_IMAGE), r.location);
  r = await post('/audio/folders/' + F_VIDEO_AUDIO + '/delete', []);
  check('video folder via audio delete rejected, intact',
    isErr(r) && !!folderRow(F_VIDEO_AUDIO), r.location);
  r = await post('/images/folders/' + F_VIDEO_AUDIO + '/delete', []);
  check('video folder via images delete rejected, intact',
    isErr(r) && !!folderRow(F_VIDEO_AUDIO), r.location);
  r = await post('/audio/folders/' + F_IMAGE + '/delete', []);
  check('image folder via audio delete rejected, intact',
    isErr(r) && !!folderRow(F_IMAGE), r.location);
  // Own-endpoint deletes still work.
  r = await post('/audio/folders/' + F_AUDIO + '/delete', []);
  check('audio folder via audio delete still works', isOk(r) && !folderRow(F_AUDIO), r.location);
  r = await post('/images/folders/' + F_IMAGE + '/delete', []);
  check('image folder via images delete still works', isOk(r) && !folderRow(F_IMAGE), r.location);
  r = await post('/videos/folders/' + F_VIDEO_AUDIO + '/delete', []);
  check('video folder (holding audio) via videos delete still works',
    isOk(r) && !folderRow(F_VIDEO_AUDIO), r.location);
}

main().then(() => finish(), (e) => { console.error('TEST CRASH:', e); failed++; finish(); });

function finish() {
  console.log('\nRESULT: ' + passed + ' passed, ' + failed + ' failed');
  try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch (_) {}
  process.exit(failed ? 1 : 0);
}
