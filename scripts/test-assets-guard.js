// Asset guard regression tests (QA 2026-12-18, aset/upload/import):
//   - video dipakai stream playlist/muxing berjalan tidak bisa dihapus
//     (guard lama hanya cek streams.video_id), termasuk bulk folder
//   - upload/move/edit/import dengan folder tidak ada / salah tipe ditolak
//     (dulu aset hilang dari UI atau diam-diam jadi unfiled)
//   - upload audio menghormati folder_id (dulu diabaikan)
//   - nama file tabrakan upload massal: suffix unik atomik video/audio/image
//   - minor: tipe folder bebas + nama folder dobel ditolak, judul
//     whitespace tidak jadi judul kosong, hapus image lapor jujur,
//     badge pemakaian grup thumbnail di daftar image
//   - folder dihapus di tengah import audio/image: validasi ulang
//     sesudah download + file hasil download dibersihkan pada semua
//     kegagalan pasca-download (tidak ada file yatim)
//   - downloader.start INSERT gagal tidak membocorkan file/job,
//     ekstensi sangat panjang dipotong (ENAMETOOLONG), parseFolderId
//     hanya menerima ^\d+$, hapus folder audio/image meng-unfile aset
//     legacy salah tipe, bulk-delete image id dobel/basi bukan gagal
//
//   node scripts/test-assets-guard.js
//
// Upload/import sukses memakai fixture media asli (ffmpeg): sejak
// validasi isi (fix/assets-probe) file palsu memang ditolak/dihapus,
// jadi isi 'xxx' tidak bisa lagi dipakai untuk jalur sukses.
//
// ISOLATION: same pattern as test-stream-routes.js — better-sqlite3 is
// redirected to a throw-away temp database before app.js loads. Uploaded
// test files (marker "guardtest") are removed from public/uploads after.

const os = require('os');
const fs = require('fs');
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const Module = require('module');

const ROOT = path.join(__dirname, '..');
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'awanstream-assets-'));
const TMP_DB = path.join(TMP_DIR, 'test.db');

const origLoad = Module._load;
Module._load = function patchedLoad(request) {
  // Disk capacity is not under test here, and ensureSpace demands a 1 GB
  // free buffer that small tmpfs worktrees (512 MB) can never satisfy —
  // without this stub every valid upload is rejected before the guard runs.
  if (/(^|\/)diskCheck$/.test(request)) {
    return {
      ensureSpace() {},
      checkSpace: () => ({ ok: true, stats: null, reason: null }),
      getStats: () => null,
      fmtBytes: (n) => String(n),
      ABSOLUTE_MIN_FREE: 0,
      MIN_FREE_PERCENT: 0,
    };
  }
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

const uploadDirs = [
  path.join(ROOT, 'public', 'uploads'),
  path.join(ROOT, 'public', 'uploads', 'audio'),
  path.join(ROOT, 'public', 'uploads', 'images'),
];
function filesWithMarker(marker) {
  const found = [];
  for (const dir of uploadDirs) {
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir)) {
      if (f.includes(marker)) found.push(path.join(dir, f));
    }
  }
  return found;
}
function cleanupMarkerFiles() {
  for (const f of filesWithMarker('guardtest')) {
    try { fs.rmSync(f, { recursive: true, force: true }); } catch (_) {}
  }
}

async function main() {
  // ---- unit: atomic unique filename reservation ---------------------------
  console.log('\n[0] reserveUniqueFilename');
  const assetGuard = require(path.join(ROOT, 'src', 'assetGuard'));
  const reserveDir = path.join(TMP_DIR, 'reserve');
  const names = new Set();
  for (let i = 0; i < 30; i++) names.add(assetGuard.reserveUniqueFilename(reserveDir, 'sama persis.mp4'));
  check('30x nama sama -> 30 nama beda', names.size === 30, String(names.size));
  check('semua nama tereservasi di disk (O_EXCL)',
    [...names].every((n) => fs.existsSync(path.join(reserveDir, n))));
  check('suffix unik sebelum ekstensi',
    [...names].every((n) => /_sama_persis_[0-9a-f]{12}\.mp4$/.test(n)), [...names][0]);
  check('parseFolderId kosong/0 = unfiled, sampah = error',
    assetGuard.parseFolderId('').folderId === null
    && assetGuard.parseFolderId('0').folderId === null
    && !!assetGuard.parseFolderId('abc').error
    && !!assetGuard.parseFolderId('-3').error
    && !!assetGuard.parseFolderId('1.5').error);
  check('parseFolderId hanya ^\\d+$ (1e3/0x10/+5/5.0/boolean/overflow ditolak)',
    !!assetGuard.parseFolderId('1e3').error
    && !!assetGuard.parseFolderId('0x10').error
    && !!assetGuard.parseFolderId('+5').error
    && !!assetGuard.parseFolderId('5.0').error
    && !!assetGuard.parseFolderId(true).error
    && !!assetGuard.parseFolderId('99999999999999999999').error
    && assetGuard.parseFolderId(' 007 ').folderId === 7
    && assetGuard.parseFolderId(5).folderId === 5
    && assetGuard.parseFolderId('00').folderId === null);
  let longExtName = null;
  let longExtErr = null;
  try {
    longExtName = assetGuard.reserveUniqueFilename(
      reserveDir, 'guardtest-panjang.' + 'a'.repeat(300));
  } catch (e) { longExtErr = e; }
  check('ekstensi sangat panjang dipotong maks 16, tidak ENAMETOOLONG',
    !longExtErr && !!longExtName && path.extname(longExtName).length <= 16
    && fs.existsSync(path.join(reserveDir, longExtName)),
    longExtErr ? longExtErr.code + ' ' + longExtErr.message : longExtName);

  // Real-media fixtures (distinct bytes per variant so same-name
  // collision checks can prove neither file overwrote the other).
  const ffmpeg = (args) => execFileSync('ffmpeg',
    ['-v', 'error', '-y', ...args], { stdio: 'pipe' });
  const fixture = (name, args) => {
    const fp = path.join(TMP_DIR, name);
    ffmpeg([...args, fp]);
    return fs.readFileSync(fp);
  };
  const vidA = fixture('vid-a.mp4',
    ['-f', 'lavfi', '-i', 'color=red:size=64x64:rate=10:duration=1',
     '-c:v', 'libx264', '-pix_fmt', 'yuv420p']);
  const vidB = fixture('vid-b.mp4',
    ['-f', 'lavfi', '-i', 'color=blue:size=64x64:rate=10:duration=1',
     '-c:v', 'libx264', '-pix_fmt', 'yuv420p']);
  const audA = fixture('aud-a.mp3',
    ['-f', 'lavfi', '-i', 'sine=frequency=440:duration=1']);
  const audB = fixture('aud-b.mp3',
    ['-f', 'lavfi', '-i', 'sine=frequency=880:duration=1']);
  const imgA = fixture('img-a.png',
    ['-f', 'lavfi', '-i', 'color=red:size=64x64', '-frames:v', '1']);
  const imgB = fixture('img-b.png',
    ['-f', 'lavfi', '-i', 'color=blue:size=64x64', '-frames:v', '1']);

  const port = await freePort();
  process.env.PORT = String(port);
  process.env.SESSION_SECRET = crypto.randomBytes(32).toString('hex');
  process.env.NODE_ENV = 'test';
  const base = 'http://127.0.0.1:' + port;

  require(path.join(ROOT, 'app.js'));
  const { db } = require(path.join(ROOT, 'src', 'db'));
  const bcrypt = require('bcryptjs');
  check('DB handle points at temp file', path.resolve(db.name) === path.resolve(TMP_DB), db.name);

  db.prepare('INSERT INTO users (username, password_hash) VALUES (?, ?)')
    .run('tester', bcrypt.hashSync('secret123', 4));

  const mkFolder = (name, type) => Number(
    db.prepare('INSERT INTO folders (name, type) VALUES (?, ?)').run(name, type).lastInsertRowid);
  const VF = mkFolder('Folder Video', 'video');
  const AF = mkFolder('Folder Audio', 'audio');
  const IF = mkFolder('Folder Gambar', 'image');
  const mkVideo = (title, folderId = null) => Number(db.prepare(
    "INSERT INTO videos (title, filename, status, folder_id) VALUES (?, ?, 'ready', ?)")
    .run(title, 'guardtest-' + title.replace(/\s+/g, '-') + '.mp4', folderId).lastInsertRowid);
  const mkPlaylist = (name, type, videoIds) => {
    const id = Number(db.prepare('INSERT INTO playlists (name, type) VALUES (?, ?)').run(name, type).lastInsertRowid);
    videoIds.forEach((vid, i) => db.prepare(
      'INSERT INTO playlist_items (playlist_id, video_id, position) VALUES (?, ?, ?)').run(id, vid, i + 1));
    return id;
  };
  const mkStream = (name, videoId, playlistId, status) => Number(db.prepare(
    `INSERT INTO streams (name, video_id, playlist_id, platform, rtmp_url, stream_key, status)
     VALUES (?, ?, ?, 'custom', 'rtmp://host.example/live', 'key-test', ?)`)
    .run(name, videoId, playlistId, status).lastInsertRowid);
  const videoRow = (id) => db.prepare('SELECT * FROM videos WHERE id=?').get(id);

  // ---- login ---------------------------------------------------------------
  const form = (pairs) => new URLSearchParams(pairs).toString();
  let csrfToken = '';
  const cookiesOf = (r) => r.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  async function login() {
    const page = await fetch(base + '/login', { redirect: 'manual' });
    const html = await page.text();
    csrfToken = (/name="_csrf" value="([^"]+)"/.exec(html) || [])[1] || '';
    const anonCookie = cookiesOf(page);
    const r = await fetch(base + '/login', {
      method: 'POST', redirect: 'manual',
      headers: { cookie: anonCookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: form([['username', 'tester'], ['password', 'secret123'], ['_csrf', csrfToken]]),
    });
    await r.text();
    const cookie = cookiesOf(r) || anonCookie;
    const home = await fetch(base + '/', { headers: { cookie }, redirect: 'manual' });
    const homeHtml = await home.text();
    csrfToken = (/name="csrf-token" content="([^"]+)"/.exec(homeHtml) || [])[1] || csrfToken;
    return cookie;
  }
  const cookie = await login();
  const post = async (p, pairs, headers = {}) => {
    const r = await fetch(base + p, {
      method: 'POST', redirect: 'manual',
      headers: { cookie, 'content-type': 'application/x-www-form-urlencoded', ...headers },
      body: form([...pairs, ['_csrf', csrfToken]]),
    });
    const text = await r.text();
    return { status: r.status, location: r.headers.get('location') || '', text };
  };
  const postJson = async (p, obj) => {
    const r = await fetch(base + p, {
      method: 'POST', redirect: 'manual',
      headers: { cookie, 'content-type': 'application/json', accept: 'application/json', 'x-csrf-token': csrfToken },
      body: JSON.stringify(obj),
    });
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch (_) {}
    return { status: r.status, location: r.headers.get('location') || '', text, json };
  };
  const upload = async (p, fields, files) => {
    const fd = new FormData();
    for (const [k, v] of fields) fd.append(k, v);
    for (const f of files) fd.append(f.field, new Blob([f.content]), f.name);
    fd.append('_csrf', csrfToken);
    const r = await fetch(base + p, {
      method: 'POST', redirect: 'manual',
      headers: { cookie, 'x-csrf-token': csrfToken },
      body: fd,
    });
    const text = await r.text();
    return { status: r.status, location: r.headers.get('location') || '', text };
  };
  const isError = (r) => /[?&]error=/.test(r.location);
  const isNotice = (r) => /[?&]notice=/.test(r.location);

  // ---- [1] delete guard: playlist + muxing running -------------------------
  console.log('\n[1] Hapus video dipakai stream playlist/muxing berjalan ditolak');
  const anchor = mkVideo('Anchor');
  const inPlaylist = mkVideo('Di Playlist', VF);
  const inMuxing = mkVideo('Di Muxing', VF);
  const bulkFree = mkVideo('Bulk Bebas', VF);
  const plId = mkPlaylist('PL Biasa', 'video', [anchor, inPlaylist]);
  const muxId = mkPlaylist('PL Muxing', 'muxing', [inMuxing]);
  const plStream = mkStream('Live Playlist', anchor, plId, 'running');
  const muxStream = mkStream('Live Muxing', anchor, muxId, 'running');

  let r = await post(`/videos/${inPlaylist}/delete`, [['back', '/videos']]);
  check('hapus video di playlist berjalan -> error, row utuh',
    isError(r) && !!videoRow(inPlaylist), r.location);
  r = await post(`/videos/${inMuxing}/delete`, [['back', '/videos']]);
  check('hapus video di muxing berjalan -> error, row utuh',
    isError(r) && !!videoRow(inMuxing), r.location);

  r = await post(`/videos/folders/${VF}/delete-videos`, []);
  check('bulk folder: yang bebas terhapus, yang live dilewati + dilaporkan',
    isNotice(r) && decodeURIComponent(r.location).includes('skipped')
    && !videoRow(bulkFree) && !!videoRow(inPlaylist) && !!videoRow(inMuxing),
    r.location);

  db.prepare("UPDATE streams SET status='idle' WHERE id IN (?, ?)").run(plStream, muxStream);
  r = await post(`/videos/${inPlaylist}/delete`, [['back', '/videos']]);
  check('stream berhenti -> hapus boleh lagi', isNotice(r) && !videoRow(inPlaylist), r.location);

  // ---- [2] folder validation: upload/move/edit/import video ----------------
  console.log('\n[2] Folder tidak valid/salah tipe ditolak (video)');
  const countVideos = () => db.prepare('SELECT COUNT(*) c FROM videos').get().c;
  let before = countVideos();
  r = await upload('/videos/upload', [['folder_id', '99999']],
    [{ field: 'video', name: 'guardtest-badfolder.mp4', content: 'x'.repeat(64) }]);
  check('upload folder tidak ada -> error, tanpa row, file dibersihkan',
    isError(r) && countVideos() === before && filesWithMarker('guardtest-badfolder').length === 0,
    r.location);
  r = await upload('/videos/upload', [['folder_id', String(AF)]],
    [{ field: 'video', name: 'guardtest-wrongtype.mp4', content: 'x'.repeat(64) }]);
  check('upload folder tipe audio -> error, tanpa row, file dibersihkan',
    isError(r) && countVideos() === before && filesWithMarker('guardtest-wrongtype').length === 0,
    r.location);
  r = await upload('/videos/upload', [['folder_id', 'abc']],
    [{ field: 'video', name: 'guardtest-nanfolder.mp4', content: 'x'.repeat(64) }]);
  check('upload folder bukan angka -> error', isError(r) && countVideos() === before, r.location);

  r = await post(`/videos/${anchor}/move-folder`, [['folder_id', '99999']], { accept: 'application/json' });
  check('move ke folder tidak ada -> 400, folder tidak berubah',
    r.status === 400 && videoRow(anchor).folder_id === null, r.status + ' ' + r.text.slice(0, 80));
  r = await post(`/videos/${anchor}/move-folder`, [['folder_id', String(IF)]], { accept: 'application/json' });
  check('move ke folder image -> 400', r.status === 400 && videoRow(anchor).folder_id === null);
  r = await post(`/videos/${anchor}/move-folder`, [['folder_id', String(VF)]], { accept: 'application/json' });
  check('move ke folder video valid -> ok', r.status === 200 && videoRow(anchor).folder_id === VF);
  r = await post(`/videos/${anchor}/move-folder`, [['folder_id', '']], { accept: 'application/json' });
  check('move keluar folder (kosong) -> unfiled', r.status === 200 && videoRow(anchor).folder_id === null);

  r = await post(`/videos/${anchor}/edit`, [['title', 'Anchor Baru'], ['folder_id', String(AF)]]);
  check('edit folder salah tipe -> error, judul tidak berubah',
    isError(r) && videoRow(anchor).title === 'Anchor', r.location);

  before = countVideos();
  r = await post('/videos/import-url', [['url', 'https://example.com/guardtest.mp4'], ['folder_id', '99999']]);
  check('import-url folder tidak ada -> error sebelum download, tanpa row',
    isError(r) && countVideos() === before, r.location);

  const chunkBad = await postJson('/videos/chunked/' + 'a'.repeat(32) + '/finalize',
    { title: 'x', folder_id: 99999 });
  check('chunked finalize folder tidak ada -> 400 folder',
    chunkBad.status === 400 && /Folder/.test(chunkBad.text), chunkBad.text.slice(0, 100));

  // ---- [3] upload audio menghormati folder + validasi ----------------------
  console.log('\n[3] Upload audio hormati folder');
  const audioByTitle = (t) => db.prepare('SELECT * FROM audio_tracks WHERE title=?').get(t);
  const countAudio = () => db.prepare('SELECT COUNT(*) c FROM audio_tracks').get().c;
  r = await upload('/audio/upload', [['folder_id', String(AF)], ['title', 'guardtest lagu folder']],
    [{ field: 'audio', name: 'guardtest-lagu.mp3', content: audA }]);
  const lagu = audioByTitle('guardtest lagu folder');
  check('upload audio dengan folder -> row masuk folder itu',
    isNotice(r) && !!lagu && lagu.folder_id === AF, r.location + ' ' + JSON.stringify(lagu && lagu.folder_id));

  before = countAudio();
  r = await upload('/audio/upload', [['folder_id', '99999']],
    [{ field: 'audio', name: 'guardtest-audio-bad.mp3', content: 'y'.repeat(64) }]);
  check('upload audio folder tidak ada -> error, tanpa row, file dibersihkan',
    isError(r) && countAudio() === before && filesWithMarker('guardtest-audio-bad').length === 0,
    r.location);
  r = await upload('/audio/upload', [['folder_id', String(VF)]],
    [{ field: 'audio', name: 'guardtest-audio-wrong.mp3', content: 'y'.repeat(64) }]);
  check('upload audio folder video -> error', isError(r) && countAudio() === before, r.location);

  r = await post(`/audio/${lagu.id}/move-folder`, [['folder_id', String(VF)]], { accept: 'application/json' });
  check('move audio ke folder video -> 400, tetap di folder audio',
    r.status === 400 && audioByTitle('guardtest lagu folder').folder_id === AF);
  r = await post(`/audio/${lagu.id}/edit`,
    [['title', 'guardtest lagu folder'], ['folder_id', '99999'], ['redirect', '/audio']]);
  check('edit audio folder tidak ada -> error, folder utuh',
    isError(r) && audioByTitle('guardtest lagu folder').folder_id === AF, r.location);
  r = await post('/audio/import-url', [['url', 'https://example.com/guardtest.mp3'], ['folder_id', String(IF)]]);
  check('import audio folder image -> error sebelum download', isError(r), r.location);

  // ---- [4] image folder validation -----------------------------------------
  console.log('\n[4] Folder tidak valid/salah tipe ditolak (image)');
  const countImages = () => db.prepare('SELECT COUNT(*) c FROM images').get().c;
  before = countImages();
  r = await upload('/images/upload', [['folder_id', '99999']],
    [{ field: 'files', name: 'guardtest-bad.png', content: 'z'.repeat(64) }]);
  check('upload image folder tidak ada -> error (bukan diam-diam unfiled), file dibersihkan',
    isError(r) && countImages() === before && filesWithMarker('guardtest-bad').length === 0,
    r.location);
  r = await upload('/images/upload', [['folder_id', String(VF)]],
    [{ field: 'files', name: 'guardtest-wrong.png', content: 'z'.repeat(64) }]);
  check('upload image folder video -> error', isError(r) && countImages() === before, r.location);
  r = await post('/images/import-url', [['url', 'https://example.com/guardtest.png'], ['folder_id', '99999']]);
  check('import image folder tidak ada -> error sebelum download', isError(r), r.location);

  const imgId = Number(db.prepare(
    "INSERT INTO images (title, filename, size_bytes, folder_id) VALUES ('guardtest move', 'guardtest-move.png', 1, ?)")
    .run(IF).lastInsertRowid);
  const imgRow = (id) => db.prepare('SELECT * FROM images WHERE id=?').get(id);
  r = await postJson(`/images/${imgId}/move-folder`, { folder_id: AF });
  check('move image ke folder audio -> 400, folder utuh',
    r.status === 400 && imgRow(imgId).folder_id === IF, r.status + ' ' + r.text.slice(0, 80));
  r = await postJson(`/images/${imgId}/move-folder`, { folder_id: null });
  check('move image keluar folder -> unfiled', r.status === 200 && imgRow(imgId).folder_id === null);

  // ---- [5] nama file tabrakan ----------------------------------------------
  console.log('\n[5] Nama file sama tidak saling menimpa');
  await upload('/videos/upload', [],
    [{ field: 'video', name: 'guardtest-same.mp4', content: vidA }]);
  await upload('/videos/upload', [],
    [{ field: 'video', name: 'guardtest-same.mp4', content: vidB }]);
  const sameVideos = db.prepare(
    "SELECT * FROM videos WHERE filename LIKE '%guardtest-same%' ORDER BY id").all();
  check('2 upload video nama sama -> 2 filename beda',
    sameVideos.length === 2 && sameVideos[0].filename !== sameVideos[1].filename,
    JSON.stringify(sameVideos.map((v) => v.filename)));
  check('isi kedua file video utuh (tidak tertimpa)',
    sameVideos.length === 2
    && fs.readFileSync(path.join(ROOT, 'public', 'uploads', sameVideos[0].filename)).equals(vidA)
    && fs.readFileSync(path.join(ROOT, 'public', 'uploads', sameVideos[1].filename)).equals(vidB));

  await upload('/audio/upload', [],
    [{ field: 'audio', name: 'guardtest-same.mp3', content: audA }]);
  await upload('/audio/upload', [],
    [{ field: 'audio', name: 'guardtest-same.mp3', content: audB }]);
  const sameAudio = db.prepare(
    "SELECT * FROM audio_tracks WHERE filename LIKE '%guardtest-same%' ORDER BY id").all();
  check('2 upload audio nama sama -> 2 filename beda, isi utuh',
    sameAudio.length === 2 && sameAudio[0].filename !== sameAudio[1].filename
    && fs.readFileSync(path.join(ROOT, 'public', 'uploads', 'audio', sameAudio[0].filename)).equals(audA)
    && fs.readFileSync(path.join(ROOT, 'public', 'uploads', 'audio', sameAudio[1].filename)).equals(audB),
    JSON.stringify(sameAudio.map((a) => a.filename)));

  r = await upload('/images/upload', [['folder_id', String(IF)]], [
    { field: 'files', name: 'guardtest-same.png', content: imgA },
    { field: 'files', name: 'guardtest-same.png', content: imgB },
  ]);
  const sameImages = db.prepare(
    "SELECT * FROM images WHERE filename LIKE '%guardtest-same%' ORDER BY id").all();
  check('bulk image nama sama dalam 1 request -> 2 filename beda, isi utuh, masuk folder',
    isNotice(r) && sameImages.length === 2 && sameImages[0].filename !== sameImages[1].filename
    && sameImages.every((i) => i.folder_id === IF)
    && fs.readFileSync(path.join(ROOT, 'public', 'uploads', 'images', sameImages[0].filename)).equals(imgA)
    && fs.readFileSync(path.join(ROOT, 'public', 'uploads', 'images', sameImages[1].filename)).equals(imgB),
    r.location + ' ' + JSON.stringify(sameImages.map((i) => i.filename)));

  // ---- [6] minor: folder tipe bebas/dobel, judul kosong --------------------
  console.log('\n[6] Folder tipe bebas/nama dobel + judul kosong');
  const countFolders = () => db.prepare('SELECT COUNT(*) c FROM folders').get().c;
  before = countFolders();
  r = await post('/videos/folders/create', [['name', 'Folder Aneh'], ['type', 'hacked']]);
  check('folder tipe bebas -> error, tidak tercipta',
    isError(r) && countFolders() === before, r.location);
  r = await post('/videos/folders/create', [['name', '  folder video '], ['type', 'video']]);
  check('nama folder dobel (beda case/spasi) -> error',
    isError(r) && countFolders() === before, r.location);
  // Round 7: a foreign type on a typed folders/create endpoint
  // rejects (type=audio no longer creates an audio folder through
  // the video endpoint); same name in another type is created
  // through that type's own endpoint instead.
  r = await post('/videos/folders/create', [['name', 'Folder Video'], ['type', 'audio']]);
  check('type asing di videos/folders/create -> error, tidak tercipta',
    isError(r) && countFolders() === before, r.location);
  r = await post('/audio/folders/create', [['name', 'Folder Video'], ['type', 'audio'], ['redirect', '/audio']]);
  check('nama sama beda tipe -> boleh', isNotice(r) && countFolders() === before + 1, r.location);
  r = await post('/audio/folders/create', [['name', 'Folder Audio'], ['type', 'audio'], ['redirect', '/audio']]);
  check('folder audio dobel -> error', isError(r), r.location);
  r = await post('/images/folders/create', [['name', 'Folder Gambar'], ['type', 'image'], ['redirect', '/images']]);
  check('folder image dobel -> error', isError(r), r.location);
  const vf2 = mkFolder('Folder Video Dua', 'video');
  r = await post(`/videos/folders/${vf2}/rename`, [['name', 'Folder Video']]);
  check('rename folder jadi nama dobel -> error, nama utuh',
    isError(r) && db.prepare('SELECT name FROM folders WHERE id=?').get(vf2).name === 'Folder Video Dua',
    r.location);

  r = await upload('/videos/upload', [['title', '   ']],
    [{ field: 'video', name: 'guardtest-judul.mp4', content: vidA }]);
  const judulVideo = db.prepare(
    "SELECT * FROM videos WHERE filename LIKE '%guardtest-judul%'").get();
  check('judul video whitespace -> fallback nama file, bukan kosong',
    !!judulVideo && judulVideo.title.trim() !== '', judulVideo && JSON.stringify(judulVideo.title));
  r = await upload('/audio/upload', [['title', '   ']],
    [{ field: 'audio', name: 'guardtest-judul.mp3', content: audA }]);
  const judulAudio = db.prepare(
    "SELECT * FROM audio_tracks WHERE filename LIKE '%guardtest-judul%'").get();
  check('judul audio whitespace -> fallback nama file, bukan kosong',
    !!judulAudio && judulAudio.title.trim() !== '', judulAudio && JSON.stringify(judulAudio.title));
  r = await upload('/images/upload', [],
    [{ field: 'files', name: 'guardtest- .png', content: imgA }]);
  const judulImage = db.prepare(
    "SELECT * FROM images WHERE filename LIKE '%guardtest%' ORDER BY id DESC").get();
  check('judul image tidak kosong', !!judulImage && judulImage.title.trim() !== '',
    judulImage && JSON.stringify(judulImage.title));

  // ---- [7] image: badge thumbnail + hapus jujur ----------------------------
  console.log('\n[7] Badge pemakaian thumbnail + hapus image jujur');
  const badgeImg = Number(db.prepare(
    "INSERT INTO images (title, filename, size_bytes) VALUES ('guardtest badge', 'guardtest-badge.png', 1)")
    .run().lastInsertRowid);
  const thumbGroup = Number(db.prepare(
    "INSERT INTO playlists (name, type) VALUES ('Grup Thumb', 'thumbnail')").run().lastInsertRowid);
  db.prepare('INSERT INTO playlist_thumbnail_items (playlist_id, image_id, position) VALUES (?, ?, 1)')
    .run(thumbGroup, badgeImg);
  await upload(`/playlists/${thumbGroup}/thumbnails/upload`, [],
    [{ field: 'file', name: 'guardtest-thumb.png', content: imgA }]);
  await upload(`/playlists/${thumbGroup}/thumbnails/upload`, [],
    [{ field: 'file', name: 'guardtest-thumb.png', content: imgB }]);
  const thumbUploads = db.prepare(
    "SELECT * FROM images WHERE filename LIKE '%guardtest-thumb%' ORDER BY id").all();
  check('upload thumbnail grup nama sama -> filename beda, isi utuh',
    thumbUploads.length === 2 && thumbUploads[0].filename !== thumbUploads[1].filename
    && fs.readFileSync(path.join(ROOT, 'public', 'uploads', 'images', thumbUploads[0].filename)).equals(imgA)
    && fs.readFileSync(path.join(ROOT, 'public', 'uploads', 'images', thumbUploads[1].filename)).equals(imgB),
    JSON.stringify(thumbUploads.map((i) => i.filename)));
  r = await post(`/playlists/${thumbGroup}/thumbnails/pull-folder`, [['folder_id', String(VF)]]);
  check('pull-folder thumbnail dari folder video -> error', isError(r), r.location);

  const imagesPage = await fetch(base + '/images', { headers: { cookie }, redirect: 'manual' });
  const imagesHtml = await imagesPage.text();
  check('daftar image menampilkan badge Dipakai di 1 grup thumbnail',
    imagesPage.status === 200 && imagesHtml.includes('Dipakai di 1 grup thumbnail'),
    'status=' + imagesPage.status);

  // File berupa direktori: unlink gagal (EISDIR) -> harus lapor error.
  const dirImgName = 'guardtest-dir.png';
  fs.mkdirSync(path.join(ROOT, 'public', 'uploads', 'images', dirImgName), { recursive: true });
  const dirImg = Number(db.prepare(
    'INSERT INTO images (title, filename, size_bytes) VALUES (?, ?, 1)')
    .run('guardtest dir', dirImgName).lastInsertRowid);
  r = await postJson(`/images/${dirImg}/delete`, {});
  check('hapus image gagal di disk -> 500 ok:false, row dipertahankan',
    r.status === 500 && r.json && r.json.ok === false && !!imgRow(dirImg),
    r.status + ' ' + r.text.slice(0, 100));

  const goodImgName = 'guardtest-good.png';
  fs.writeFileSync(path.join(ROOT, 'public', 'uploads', 'images', goodImgName), 'z'.repeat(32));
  const goodImgId = Number(db.prepare(
    'INSERT INTO images (title, filename, size_bytes) VALUES (?, ?, 1)')
    .run('guardtest good', goodImgName).lastInsertRowid);
  r = await post('/images/bulk-delete',
    [['ids', goodImgId + ',' + dirImg]], { accept: 'application/json' });
  let bulkJson = null; try { bulkJson = JSON.parse(r.text); } catch (_) {}
  check('bulk hapus image sebagian gagal -> count/failed jujur',
    bulkJson && bulkJson.count === 1 && bulkJson.failed === 1 && bulkJson.ok === false
    && !imgRow(goodImgId) && !!imgRow(dirImg),
    r.status + ' ' + r.text.slice(0, 120));

  r = await postJson(`/images/${badgeImg}/delete`, {});
  check('hapus image normal (file sudah tidak ada) -> ok, row hilang',
    r.status === 200 && r.json && r.json.ok === true && !imgRow(badgeImg),
    r.status + ' ' + r.text.slice(0, 100));

  // ---- [8] reviewer: file yatim import + minor guard -----------------------
  console.log('\n[8] Import folder dihapus tengah download / insert gagal: tanpa file yatim');
  const downloader = require(path.join(ROOT, 'src', 'downloader'));
  let importStub = null;
  // Import kini job background (fix/assets-import): stub lewat seam
  // downloader, lalu poll progress job sampai selesai/gagal. Assertion
  // guard-nya sama: folder hilang / INSERT gagal -> tanpa row, file bersih.
  downloader._setDownloadFileToDirForTest(
    async (url, targetDir) => importStub(url, targetDir));
  const importAndWait = async (route, pairs) => {
    const started = await post(route, pairs, { accept: 'application/json' });
    let startedJson = null;
    try { startedJson = JSON.parse(started.text); } catch (_) {}
    if (!startedJson || !startedJson.progressUrl) {
      return { started, progress: { status: 'not-started' } };
    }
    const deadline = Date.now() + 10000;
    let progress = { status: 'downloading' };
    while (Date.now() < deadline) {
      const pr = await fetch(base + startedJson.progressUrl,
        { headers: { cookie }, redirect: 'manual' });
      progress = await pr.json();
      if (['done', 'error', 'cancelled', 'unknown'].includes(progress.status)) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return { started, progress };
  };
  const stubDownload = (filename, onDownload) => {
    importStub = async (_url, targetDir) => {
      const destPath = path.join(targetDir, filename);
      const content = filename.endsWith('.mp3') ? audA : imgA;
      fs.mkdirSync(targetDir, { recursive: true });
      fs.writeFileSync(destPath, content);
      if (onDownload) onDownload();
      return {
        filename, destFilename: filename, destPath, size: content.length,
        title: path.parse(filename).name,
      };
    };
  };
  const audioRowByFilename = (f) => db.prepare(
    'SELECT * FROM audio_tracks WHERE filename=?').get(f);
  const imageRowByFilename = (f) => db.prepare(
    'SELECT * FROM images WHERE filename=?').get(f);

  // Folder audio dihapus selagi download berjalan.
  const afImpDel = mkFolder('Folder Import Audio Dihapus', 'audio');
  stubDownload('guardtest-import-audio-del.mp3',
    () => db.prepare('DELETE FROM folders WHERE id=?').run(afImpDel));
  let imp = await importAndWait('/audio/import-url', [
    ['url', 'https://example.com/guardtest-import-audio-del.mp3'],
    ['folder_id', String(afImpDel)],
  ]);
  check('import audio folder dihapus tengah download -> job error, tanpa row, file dibersihkan',
    imp.progress.status === 'error' && !audioRowByFilename('guardtest-import-audio-del.mp3')
    && filesWithMarker('guardtest-import-audio-del').length === 0,
    JSON.stringify(imp.progress) + ' files=' + filesWithMarker('guardtest-import-audio-del').length);

  // Folder image dihapus selagi download berjalan.
  const ifImpDel = mkFolder('Folder Import Image Dihapus', 'image');
  stubDownload('guardtest-import-image-del.png',
    () => db.prepare('DELETE FROM folders WHERE id=?').run(ifImpDel));
  imp = await importAndWait('/images/import-url', [
    ['url', 'https://example.com/guardtest-import-image-del.png'],
    ['folder_id', String(ifImpDel)],
  ]);
  check('import image folder dihapus tengah download -> job error, tanpa row, file dibersihkan',
    imp.progress.status === 'error' && !imageRowByFilename('guardtest-import-image-del.png')
    && filesWithMarker('guardtest-import-image-del').length === 0,
    JSON.stringify(imp.progress) + ' files=' + filesWithMarker('guardtest-import-image-del').length);

  // Kegagalan pasca-download lain (INSERT ditolak DB) juga harus unlink.
  const afImp = mkFolder('Folder Import Audio', 'audio');
  db.exec(`CREATE TRIGGER guardtest_fail_audio_insert
    BEFORE INSERT ON audio_tracks
    BEGIN SELECT RAISE(ABORT, 'guardtest insert audio gagal'); END`);
  stubDownload('guardtest-import-audio-insfail.mp3');
  imp = await importAndWait('/audio/import-url', [
    ['url', 'https://example.com/guardtest-import-audio-insfail.mp3'],
    ['folder_id', String(afImp)],
  ]);
  db.exec('DROP TRIGGER guardtest_fail_audio_insert');
  check('import audio INSERT gagal sesudah download -> job error, file dibersihkan',
    imp.progress.status === 'error' && !audioRowByFilename('guardtest-import-audio-insfail.mp3')
    && filesWithMarker('guardtest-import-audio-insfail').length === 0,
    JSON.stringify(imp.progress) + ' files=' + filesWithMarker('guardtest-import-audio-insfail').length);

  const ifImp = mkFolder('Folder Import Image', 'image');
  db.exec(`CREATE TRIGGER guardtest_fail_image_insert
    BEFORE INSERT ON images
    BEGIN SELECT RAISE(ABORT, 'guardtest insert image gagal'); END`);
  stubDownload('guardtest-import-image-insfail.png');
  imp = await importAndWait('/images/import-url', [
    ['url', 'https://example.com/guardtest-import-image-insfail.png'],
    ['folder_id', String(ifImp)],
  ]);
  db.exec('DROP TRIGGER guardtest_fail_image_insert');
  check('import image INSERT gagal sesudah download -> job error, file dibersihkan',
    imp.progress.status === 'error' && !imageRowByFilename('guardtest-import-image-insfail.png')
    && filesWithMarker('guardtest-import-image-insfail').length === 0,
    JSON.stringify(imp.progress) + ' files=' + filesWithMarker('guardtest-import-image-insfail').length);

  // Import sukses tetap menyimpan file + row di folder tujuan.
  stubDownload('guardtest-import-audio-ok.mp3');
  imp = await importAndWait('/audio/import-url', [
    ['url', 'https://example.com/guardtest-import-audio-ok.mp3'],
    ['folder_id', String(afImp)],
  ]);
  const impAudioOk = audioRowByFilename('guardtest-import-audio-ok.mp3');
  check('import audio sukses -> job done, row di folder, file utuh',
    imp.progress.status === 'done' && !!impAudioOk && impAudioOk.folder_id === afImp
    && filesWithMarker('guardtest-import-audio-ok').length === 1,
    JSON.stringify(imp.progress));
  stubDownload('guardtest-import-image-ok.png');
  imp = await importAndWait('/images/import-url', [
    ['url', 'https://example.com/guardtest-import-image-ok.png'],
    ['folder_id', String(ifImp)],
  ]);
  const impImageOk = imageRowByFilename('guardtest-import-image-ok.png');
  check('import image sukses -> job done, row di folder, file utuh',
    imp.progress.status === 'done' && !!impImageOk && impImageOk.folder_id === ifImp
    && filesWithMarker('guardtest-import-image-ok').length === 1,
    JSON.stringify(imp.progress));
  downloader._setDownloadFileToDirForTest(null);

  // downloader.start: INSERT videos gagal -> file reservasi dibersihkan.
  db.exec(`CREATE TRIGGER guardtest_fail_video_insert
    BEFORE INSERT ON videos
    BEGIN SELECT RAISE(ABORT, 'guardtest insert video gagal'); END`);
  let startErr = null;
  try {
    await downloader.start('https://example.com/guardtest-dlstart.mp4', 'guardtest dlstart', null);
  } catch (e) { startErr = e; }
  db.exec('DROP TRIGGER guardtest_fail_video_insert');
  check('downloader.start INSERT gagal -> throw, file reservasi dibersihkan',
    !!startErr && filesWithMarker('guardtest-dlstart').length === 0,
    (startErr && startErr.message) + ' files=' + filesWithMarker('guardtest-dlstart').length);

  console.log('\n[9] Hapus folder audio/image unfile legacy salah tipe + bulk-delete dobel/basi');
  // Legacy: video/image menunjuk folder audio, audio/video menunjuk folder image.
  const afDel = mkFolder('Folder Audio Dihapus Legacy', 'audio');
  const legacyVideoInAudio = mkVideo('guardtest legacy video di audio', afDel);
  const legacyImageInAudio = Number(db.prepare(
    "INSERT INTO images (title, filename, size_bytes, folder_id) VALUES ('guardtest legacy image di audio', 'guardtest-legacy-image-audio.png', 1, ?)")
    .run(afDel).lastInsertRowid);
  const legacyAudioInAudio = Number(db.prepare(
    "INSERT INTO audio_tracks (title, filename, size_bytes, status, folder_id) VALUES ('guardtest legacy audio di audio', 'guardtest-legacy-audio-audio.mp3', 1, 'uploaded', ?)")
    .run(afDel).lastInsertRowid);
  r = await post(`/audio/folders/${afDel}/delete`,
    [['redirect', '/audio']], { accept: 'application/json' });
  check('hapus folder audio -> video/image/audio legacy semua unfiled, folder hilang',
    r.status === 200
    && !db.prepare('SELECT id FROM folders WHERE id=?').get(afDel)
    && videoRow(legacyVideoInAudio).folder_id === null
    && imgRow(legacyImageInAudio).folder_id === null
    && db.prepare('SELECT folder_id FROM audio_tracks WHERE id=?').get(legacyAudioInAudio).folder_id === null,
    r.status + ' ' + r.text.slice(0, 100));

  const ifDel = mkFolder('Folder Image Dihapus Legacy', 'image');
  const legacyVideoInImage = mkVideo('guardtest legacy video di image', ifDel);
  const legacyAudioInImage = Number(db.prepare(
    "INSERT INTO audio_tracks (title, filename, size_bytes, status, folder_id) VALUES ('guardtest legacy audio di image', 'guardtest-legacy-audio-image.mp3', 1, 'uploaded', ?)")
    .run(ifDel).lastInsertRowid);
  const legacyImageInImage = Number(db.prepare(
    "INSERT INTO images (title, filename, size_bytes, folder_id) VALUES ('guardtest legacy image di image', 'guardtest-legacy-image-image.png', 1, ?)")
    .run(ifDel).lastInsertRowid);
  r = await post(`/images/folders/${ifDel}/delete`,
    [['redirect', '/images']], { accept: 'application/json' });
  check('hapus folder image -> video/audio/image legacy semua unfiled, folder hilang',
    r.status === 200
    && !db.prepare('SELECT id FROM folders WHERE id=?').get(ifDel)
    && videoRow(legacyVideoInImage).folder_id === null
    && db.prepare('SELECT folder_id FROM audio_tracks WHERE id=?').get(legacyAudioInImage).folder_id === null
    && imgRow(legacyImageInImage).folder_id === null,
    r.status + ' ' + r.text.slice(0, 100));

  const bulkIds = [];
  for (const n of [1, 2]) {
    const name = 'guardtest-bulk' + n + '.png';
    fs.writeFileSync(path.join(ROOT, 'public', 'uploads', 'images', name), 'z'.repeat(16));
    bulkIds.push(Number(db.prepare(
      'INSERT INTO images (title, filename, size_bytes) VALUES (?, ?, 1)')
      .run('guardtest bulk' + n, name).lastInsertRowid));
  }
  r = await post('/images/bulk-delete',
    [['ids', bulkIds[0] + ',' + bulkIds[0] + ',99999,' + bulkIds[1]]],
    { accept: 'application/json' });
  let bulkDupJson = null; try { bulkDupJson = JSON.parse(r.text); } catch (_) {}
  check('bulk-delete image id dobel/basi -> count 2, failed 0, ok',
    r.status === 200 && bulkDupJson && bulkDupJson.ok === true
    && bulkDupJson.count === 2 && bulkDupJson.failed === 0
    && !imgRow(bulkIds[0]) && !imgRow(bulkIds[1]),
    r.status + ' ' + r.text.slice(0, 120));
}

main().then(() => finish(), (e) => { console.error('TEST CRASH:', e); failed++; finish(); });

function finish() {
  console.log('\nRESULT: ' + passed + ' passed, ' + failed + ' failed');
  cleanupMarkerFiles();
  try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch (_) {}
  process.exit(failed ? 1 : 0);
}
