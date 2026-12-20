// Playlist/muxing/title major regression tests (QA 2026-12-18):
//   - title CSV import corrupted data: multiline descriptions torn into
//     junk titles, "" never unescaped (roundtrip doubled quotes),
//     semicolon Excel-ID files read as one title, first real title
//     starting with Judul/Title dropped as a "header", no BOM on export
//   - sync could empty a muxing playlist to 0 video / 0 audio
//   - playlist type was not validated: free-form type on create, type
//     changeable in settings, items of any kind into any playlist,
//     mismatched stream/schedule playlist combinations
//   - empty titles / duplicate titles in one group
//   - verification that playlist_mode is per-stream (shared playlist
//     untouched) and shuffle honours loop=0 (finishes, never wraps)
//   - reviewer round: over-long title/description/tags rejected in
//     add/edit (no silent truncation past the duplicate check),
//     legacy mismatched streams rejected on every schedule path
//     (create/edit/resume/duplicate/start), wrong-type rotation
//     fields rejected on stream create/edit, malformed CSV quoting
//     (unclosed quote / junk after closing quote) rejects the whole
//     import, apostrophe-formula titles roundtrip exactly
//   - reviewer round 2: junk (non-numeric/decimal/negative/repeated/
//     array/object) playlist+rotation ids silently dropped to null
//     on stream create/edit (edit erased the stored group), schedule
//     create (existing + new stream), schedule edit/duplicate/resume
//     and POST /streams/:id/schedule; CRLF inside a quoted CSV field
//     lost on roundtrip; import length limits counted quoted padding
//     that manual add/edit trims away
//
//   node scripts/test-playlist-title-majors.js
//
// ISOLATION: same pattern as test-stream-routes.js — better-sqlite3 is
// redirected to a throw-away temp database before app.js loads.

const os = require('os');
const fs = require('fs');
const path = require('path');
const net = require('net');
const Module = require('module');

const ROOT = path.join(__dirname, '..');
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'awanstream-pltitle-'));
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
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)); });
    srv.on('error', reject);
  });
}

const createdFiles = [];

async function main() {
  // ---- unit: title CSV ----------------------------------------------------
  console.log('\n[0] titleCsv unit: roundtrip, semicolon, header, BOM');
  const { parseTitleCsv, formatTitleCsv } = require(path.join(ROOT, 'src', 'titleCsv'));
  const tricky = [
    { title: 'Judul Lagu "Hebat" 🌿', description: 'Baris satu\nBaris dua, dengan koma; dan titik-koma', tags: 'acoustic, guitar' },
    { title: '=SUM(A1:A2) bukan rumus', description: '"Kutip" di awal\n\nBaris kosong di tengah', tags: '' },
    { title: 'Title of a Real Song', description: '', tags: 'sleep; ambient' },
    { title: 'Biasa saja', description: 'Deskripsi "berkutip ""ganda""" di dalam', tags: 'x' },
  ];
  const exported = formatTitleCsv(tricky);
  check('export starts with UTF-8 BOM', exported.charCodeAt(0) === 0xFEFF);
  const roundtrip = parseTitleCsv(exported);
  check('export->import roundtrip exact (count + content)',
    eq(roundtrip.rows, tricky), JSON.stringify(roundtrip.rows));
  check('second roundtrip still exact (quotes do not grow)',
    eq(parseTitleCsv(formatTitleCsv(roundtrip.rows)).rows, tricky));

  const semi = parseTitleCsv(
    'Judul;Deskripsi;Tags\r\n"Lagu; Satu";"Desc; multi\nbaris kedua";"tag1, tag2"\r\nLagu Dua;Desc dua, pakai koma;tag');
  check('semicolon Excel-ID file parses as 3 columns, multiline intact',
    semi.delimiter === ';' && semi.rows.length === 2
    && semi.rows[0].title === 'Lagu; Satu'
    && semi.rows[0].description === 'Desc; multi\nbaris kedua'
    && semi.rows[1].description === 'Desc dua, pakai koma',
    JSON.stringify(semi));

  const headerLike = parseTitleCsv(
    'Judul Lagu Pertama,Deskripsi asli,tags\nTitle Kedua,Desc,tags\nJudul,Deskripsi,Tags');
  check('first title starting with Judul/Title is NOT dropped as header',
    headerLike.rows.length === 3 && headerLike.rows[0].title === 'Judul Lagu Pertama'
    && headerLike.rows[1].title === 'Title Kedua',
    JSON.stringify(headerLike.rows));

  const plain = parseTitleCsv('Satu judul saja\nJudul kedua\n\n,deskripsi tanpa judul,tags');
  check('plain TXT titles + empty-title row skipped and counted',
    plain.rows.length === 2 && plain.skippedEmpty === 1, JSON.stringify(plain));

  // ---- HTTP setup ----------------------------------------------------------
  const port = await freePort();
  process.env.PORT = String(port);
  process.env.SESSION_SECRET = 'test-secret-playlist-title';
  process.env.NODE_ENV = 'test';
  const base = 'http://127.0.0.1:' + port;

  require(path.join(ROOT, 'app.js'));
  const { db } = require(path.join(ROOT, 'src', 'db'));
  const bcrypt = require('bcryptjs');
  check('DB handle points at temp file', path.resolve(db.name) === path.resolve(TMP_DB), db.name);

  db.prepare('INSERT INTO users (username, password_hash) VALUES (?, ?)')
    .run('tester', bcrypt.hashSync('secret123', 4));
  const mkVideo = (n) => Number(db.prepare(
    "INSERT INTO videos (title, filename, status) VALUES (?, ?, 'ready')")
    .run('Vid ' + n, 'v' + n + '.mp4').lastInsertRowid);
  const V1 = mkVideo(1); const V2 = mkVideo(2); const V3 = mkVideo(3);
  const mkAudio = (n) => Number(db.prepare(
    "INSERT INTO audio_tracks (title, filename, status) VALUES (?, ?, 'uploaded')")
    .run('Aud ' + n, 'a' + n + '.mp3').lastInsertRowid);
  const A1 = mkAudio(1); const A2 = mkAudio(2);
  const mkPlaylist = (name, type, shuffle = 0, loop = 1) => Number(db.prepare(
    'INSERT INTO playlists (name, type, shuffle, loop_playlist) VALUES (?, ?, ?, ?)')
    .run(name, type, shuffle, loop).lastInsertRowid);
  const PLV = mkPlaylist('PL Video', 'video');
  const PLM = mkPlaylist('PL Muxing', 'muxing');
  const TITLE = mkPlaylist('Grup Judul', 'title');
  const THUMB = mkPlaylist('Grup Thumb', 'thumbnail');
  db.prepare('INSERT INTO playlist_items (playlist_id, video_id, position) VALUES (?,?,1)').run(PLV, V1);
  db.prepare('INSERT INTO playlist_items (playlist_id, video_id, position) VALUES (?,?,1)').run(PLM, V1);
  db.prepare('INSERT INTO playlist_audio_items (playlist_id, audio_id, position) VALUES (?,?,1)').run(PLM, A1);
  const IMG = Number(db.prepare(
    "INSERT INTO images (title, filename, status) VALUES ('Img', 'img.jpg', 'uploaded')")
    .run().lastInsertRowid);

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
      headers: { cookie, 'content-type': 'application/json', 'x-csrf-token': csrfToken, accept: 'application/json' },
      body: JSON.stringify(obj),
    });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch (_) {}
    return { status: r.status, json, text };
  };
  const get = async (p) => {
    const r = await fetch(base + p, { headers: { cookie }, redirect: 'manual' });
    return { status: r.status, text: await r.text() };
  };
  const importCsv = async (groupId, content, filename = 'judul.csv') => {
    const fd = new FormData();
    fd.append('file', new Blob([content], { type: 'text/csv' }), filename);
    const r = await fetch(base + '/playlists/' + groupId + '/titles/import', {
      method: 'POST', redirect: 'manual',
      headers: { cookie, 'x-csrf-token': csrfToken },
      body: fd,
    });
    await r.text();
    return { status: r.status, location: r.headers.get('location') || '' };
  };
  const plCount = () => db.prepare('SELECT COUNT(*) c FROM playlists').get().c;
  const plByName = (n) => db.prepare('SELECT * FROM playlists WHERE name=?').get(n);
  const titleRows = (gid) => db.prepare(
    'SELECT title, description, tags FROM playlist_title_items WHERE playlist_id=? ORDER BY position ASC, id ASC')
    .all(gid);
  const itemIds = (pid) => db.prepare(
    'SELECT video_id FROM playlist_items WHERE playlist_id=? ORDER BY position ASC, id ASC')
    .all(pid).map((r) => r.video_id);
  const audioIds = (pid) => db.prepare(
    'SELECT audio_id FROM playlist_audio_items WHERE playlist_id=? ORDER BY position ASC, id ASC')
    .all(pid).map((r) => r.audio_id);

  console.log('\n[1] Create: type whitelist + items must match type');
  let before = plCount();
  let r = await post('/playlists', [['name', 'Tipe Ngawur'], ['type', 'banana']]);
  check('unknown type rejected, nothing created',
    /error=/.test(r.location) && plCount() === before && !plByName('Tipe Ngawur'), r.location);
  r = await post('/playlists', [['name', 'Judul Isi Video'], ['type', 'title'], ['video_ids', V1]]);
  check('title group with video_ids rejected',
    /error=/.test(r.location) && !plByName('Judul Isi Video'), r.location);
  r = await post('/playlists', [['name', 'Video Isi Audio'], ['type', 'video'], ['audio_ids', A1]]);
  check('video playlist with audio_ids rejected',
    /error=/.test(r.location) && !plByName('Video Isi Audio'), r.location);
  r = await post('/playlists', [['name', 'Mux Tanpa Audio'], ['type', 'muxing'], ['video_ids', V1]]);
  check('muxing without audio rejected',
    /error=/.test(r.location) && !plByName('Mux Tanpa Audio'), r.location);
  r = await post('/playlists', [['name', 'Video Hantu'], ['type', 'video'], ['video_ids', '99999']]);
  check('nonexistent video id rejected, not silently dropped',
    /error=/.test(r.location) && !plByName('Video Hantu'), r.location);
  r = await post('/playlists', [['name', 'Grup Judul Baru'], ['type', 'title']]);
  check('valid title group created', /notice=/.test(r.location) && !!plByName('Grup Judul Baru'), r.location);

  console.log('\n[2] Sync: muxing can never be emptied, failures keep old items');
  let j = await postJson('/playlists/' + PLM + '/sync', { video_ids: [], audio_ids: [] });
  check('sync muxing to 0/0 rejected', j.status === 400 && j.json && j.json.ok === false, j.text);
  check('old muxing items intact after rejected sync',
    eq(itemIds(PLM), [V1]) && eq(audioIds(PLM), [A1]));
  j = await postJson('/playlists/' + PLM + '/sync', { video_ids: [V2] });
  check('sync muxing without audio_ids rejected', j.status === 400, j.text);
  check('items still intact', eq(itemIds(PLM), [V1]) && eq(audioIds(PLM), [A1]));
  j = await postJson('/playlists/' + PLM + '/sync', { video_ids: [99999], audio_ids: [A2] });
  check('sync with nonexistent video rejected', j.status === 400, j.text);
  check('items still intact (no partial delete)',
    eq(itemIds(PLM), [V1]) && eq(audioIds(PLM), [A1]));
  j = await postJson('/playlists/' + PLM + '/sync', { video_ids: ['abc'], audio_ids: [A2] });
  check('sync with junk id rejected', j.status === 400 && eq(itemIds(PLM), [V1]), j.text);
  j = await postJson('/playlists/' + PLM + '/sync', { video_ids: [V2, V3], audio_ids: [A2] });
  check('valid muxing sync applies', j.status === 200 && j.json.ok === true
    && eq(itemIds(PLM), [V2, V3]) && eq(audioIds(PLM), [A2]), j.text);
  j = await postJson('/playlists/' + TITLE + '/sync', { video_ids: [V1] });
  check('sync into title group rejected', j.status === 400 && eq(itemIds(TITLE), []), j.text);
  j = await postJson('/playlists/' + PLV + '/sync', { video_ids: [V1], audio_ids: [A1] });
  check('sync audio into video playlist rejected', j.status === 400 && eq(audioIds(PLV), []), j.text);
  j = await postJson('/playlists/' + PLV + '/sync', {});
  check('sync without video_ids rejected (not silent empty)',
    j.status === 400 && eq(itemIds(PLV), [V1]), j.text);

  console.log('\n[3] Edit/settings: type cannot change, items must match type');
  r = await post('/playlists/' + TITLE + '/settings',
    [['name', 'Grup Judul'], ['type', 'video']]);
  check('settings type change title->video rejected',
    /error=/.test(r.location) && plByName('Grup Judul').type === 'title', r.location);
  j = await postJson('/playlists/' + PLV + '/edit',
    { name: 'PL Video', type: 'muxing', video_ids: [V1] });
  check('edit type change video->muxing rejected',
    j.status === 400 && db.prepare('SELECT type FROM playlists WHERE id=?').get(PLV).type === 'video', j.text);
  j = await postJson('/playlists/' + TITLE + '/edit',
    { name: 'Grup Judul', video_ids: [V1] });
  check('edit adding videos to title group rejected',
    j.status === 400 && eq(itemIds(TITLE), []), j.text);
  j = await postJson('/playlists/' + PLM + '/edit',
    { name: 'PL Muxing', video_ids: [], audio_ids: [A2] });
  check('edit emptying muxing videos rejected, items intact',
    j.status === 400 && eq(itemIds(PLM), [V2, V3]) && eq(audioIds(PLM), [A2]), j.text);
  j = await postJson('/playlists/' + PLM + '/edit', { name: 'PL Muxing Renamed' });
  check('name-only muxing edit keeps items',
    j.status === 200 && eq(itemIds(PLM), [V2, V3]) && eq(audioIds(PLM), [A2]), j.text);
  r = await post('/playlists/' + TITLE + '/add-video', [['video_id', V1]]);
  check('add-video into title group rejected', /error=/.test(r.location) && eq(itemIds(TITLE), []), r.location);
  r = await post('/playlists/' + PLV + '/add-video', [['video_id', '99999']]);
  check('add-video nonexistent video rejected (no 500)',
    r.status === 302 && /error=/.test(r.location), r.location);

  console.log('\n[4] Titles: empty + duplicate rejected, wrong-type group rejected');
  r = await post('/playlists/' + TITLE + '/titles', [['title', '   '], ['description', 'x']]);
  check('empty title rejected', /error=/.test(r.location) && titleRows(TITLE).length === 0, r.location);
  r = await post('/playlists/' + TITLE + '/titles',
    [['title', 'Lagu Satu'], ['description', 'Desc'], ['tags', 'a']]);
  check('title added', /notice=/.test(r.location) && titleRows(TITLE).length === 1, r.location);
  r = await post('/playlists/' + TITLE + '/titles', [['title', 'lagu  satu']]);
  check('duplicate title (case/space-insensitive) rejected',
    /error=/.test(r.location) && titleRows(TITLE).length === 1, r.location);
  r = await post('/playlists/' + PLV + '/titles', [['title', 'Judul Nyasar']]);
  check('title into video playlist rejected',
    /error=/.test(r.location) && titleRows(PLV).length === 0, r.location);
  r = await post('/playlists/' + PLV + '/thumbnails/pull-file', [['image_id', IMG]]);
  check('thumbnail into video playlist rejected',
    /error=/.test(r.location)
    && db.prepare('SELECT COUNT(*) c FROM playlist_thumbnail_items WHERE playlist_id=?').get(PLV).c === 0,
    r.location);

  console.log('\n[5] CSV import/export over HTTP: exact roundtrip');
  const SRC = mkPlaylist('Grup Sumber', 'title');
  const insTitle = db.prepare(
    'INSERT INTO playlist_title_items (playlist_id, title, description, tags, position) VALUES (?, ?, ?, ?, ?)');
  tricky.forEach((t, i) => insTitle.run(SRC, t.title, t.description, t.tags, i + 1));
  const expRes = await fetch(base + '/playlists/' + SRC + '/titles/export',
    { headers: { cookie }, redirect: 'manual' });
  const expBytes = Buffer.from(await expRes.arrayBuffer());
  const exp = { status: expRes.status, text: expBytes.toString('utf8') };
  check('export 200 + BOM bytes EF BB BF',
    exp.status === 200 && expBytes[0] === 0xEF && expBytes[1] === 0xBB && expBytes[2] === 0xBF,
    'status=' + exp.status + ' firstBytes=' + [...expBytes.slice(0, 3)].join(','));
  const DST = mkPlaylist('Grup Tujuan', 'title');
  r = await importCsv(DST, exp.text);
  check('import of export succeeds', /notice=/.test(r.location), r.location);
  check('roundtrip rows exact (count + content)', eq(titleRows(DST), tricky),
    JSON.stringify(titleRows(DST)));
  r = await importCsv(DST, exp.text);
  check('re-import into same group dedups instead of doubling',
    /notice=/.test(r.location) && titleRows(DST).length === tricky.length
    && decodeURIComponent(r.location).includes('duplikat dilewati'), r.location);

  const SEMI = mkPlaylist('Grup Semicolon', 'title');
  r = await importCsv(SEMI,
    'Judul;Deskripsi;Tags\r\n"Lagu; Satu";"Desc; multi\nbaris";"tag1, tag2"\r\nJudul Lagu Kedua;Desc;tag');
  check('semicolon file imports 2 intact rows',
    titleRows(SEMI).length === 2
    && titleRows(SEMI)[0].description === 'Desc; multi\nbaris'
    && titleRows(SEMI)[1].title === 'Judul Lagu Kedua',
    JSON.stringify(titleRows(SEMI)));

  const FIRST = mkPlaylist('Grup Pertama', 'title');
  r = await importCsv(FIRST, 'Judul Lagu Pembuka,Deskripsi,tags\nLagu Berikutnya,,');
  check('first row Judul... kept as a real title',
    titleRows(FIRST).length === 2 && titleRows(FIRST)[0].title === 'Judul Lagu Pembuka',
    JSON.stringify(titleRows(FIRST)));
  r = await importCsv(PLV, 'Judul Nyasar,Desc,tags');
  check('import into video playlist rejected',
    /error=/.test(r.location) && titleRows(PLV).length === 0, r.location);
  const expWrong = await get('/playlists/' + PLV + '/titles/export');
  check('export from video playlist 404', expWrong.status === 404, 'status=' + expWrong.status);

  console.log('\n[6] Stream/schedule playlist-type combinations');
  const streamByName = (n) => db.prepare('SELECT * FROM streams WHERE name=?').get(n);
  r = await post('/streams', [
    ['name', 'Sumber Judul'], ['playlist_id', TITLE], ['platform', 'custom'],
    ['rtmp_url', 'rtmp://host.example/live'], ['stream_key', 'key-1111'],
  ]);
  check('title group as stream source rejected',
    /error=/.test(r.location) && !streamByName('Sumber Judul'), r.location);
  r = await post('/streams', [
    ['name', 'Judul Salah Tipe'], ['playlist_id', PLV], ['title_playlist_id', THUMB],
    ['platform', 'custom'], ['rtmp_url', 'rtmp://host.example/live'], ['stream_key', 'key-2222'],
  ]);
  check('thumbnail group as title_playlist_id rejected',
    /error=/.test(r.location) && !streamByName('Judul Salah Tipe'), r.location);
  r = await post('/schedules', [
    ['name', 'Rotasi Salah'], ['video_id', V1], ['stream_key', 'key-3333'],
    ['schedule_type', 'once'], ['start_at', '2099-01-01T10:00'],
    ['rotation_title_playlist_id', PLV],
  ]);
  check('video playlist as rotation title group rejected',
    /error=/.test(r.location) && !streamByName('Rotasi Salah'), r.location);
  r = await post('/schedules', [
    ['name', 'Thumb Salah'], ['video_id', V1], ['stream_key', 'key-4444'],
    ['schedule_type', 'once'], ['start_at', '2099-01-01T10:00'],
    ['thumbnail_playlist_id', TITLE],
  ]);
  check('title group as thumbnail_playlist_id on schedule rejected',
    /error=/.test(r.location) && !streamByName('Thumb Salah'), r.location);

  console.log('\n[7] playlist_mode per-stream + shuffle honours loop=0');
  const plRow = () => db.prepare('SELECT shuffle, loop_playlist FROM playlists WHERE id=?').get(PLV);
  r = await post('/streams', [
    ['name', 'Mode Acak'], ['playlist_id', PLV], ['playlist_mode', 'acak'],
    ['platform', 'custom'], ['rtmp_url', 'rtmp://host.example/live'], ['stream_key', 'key-5555'],
  ]);
  const modeStream = streamByName('Mode Acak');
  check('mode stored on stream, shared playlist untouched',
    /notice=/.test(r.location) && modeStream
    && modeStream.playlist_shuffle === 1 && modeStream.playlist_loop === 1
    && plRow().shuffle === 0 && plRow().loop_playlist === 1,
    JSON.stringify({ modeStream, pl: plRow() }));

  // Shuffle + loop off must play every video once, then finish — even
  // though the shared playlist itself has loop_playlist=1.
  const streamManager = require(path.join(ROOT, 'src', 'streamManager'));
  const uploadDir = path.join(ROOT, 'public', 'uploads');
  fs.mkdirSync(uploadDir, { recursive: true });
  const stamp = process.pid + '-' + Date.now();
  const advVideos = [1, 2, 3].map((n) => {
    const filename = 'test-pltitle-' + stamp + '-' + n + '.mp4';
    const filePath = path.join(uploadDir, filename);
    fs.writeFileSync(filePath, 'not-a-real-video');
    createdFiles.push(filePath);
    return Number(db.prepare(
      "INSERT INTO videos (title, filename, status) VALUES (?, ?, 'ready')")
      .run('Adv ' + n, filename).lastInsertRowid);
  });
  const ADV_PL = mkPlaylist('PL Advance', 'video', 1, 1); // playlist: shuffle+loop ON
  advVideos.forEach((vid, i) => db.prepare(
    'INSERT INTO playlist_items (playlist_id, video_id, position) VALUES (?, ?, ?)')
    .run(ADV_PL, vid, i + 1));
  const advStreamId = Number(db.prepare(`
    INSERT INTO streams (name, video_id, playlist_id, platform, rtmp_url, stream_key,
      loop_video, status, playlist_shuffle, playlist_loop)
    VALUES ('Adv Shuffle NoLoop', ?, ?, 'custom', 'rtmp://127.0.0.1:1/live', 'testkey', 0, 'running', 1, 0)`)
    .run(advVideos[0], ADV_PL).lastInsertRowid);
  const played = [advVideos[0]];
  let advanced = true;
  // Advance synchronously: each call replaces the pending delayed-start
  // timer, so no ffmpeg ever spawns, while the shuffle played-set (which
  // a real Stop would reset) carries across advances like a live session.
  for (let step = 0; step < 5 && advanced; step++) {
    const row = db.prepare('SELECT * FROM streams WHERE id=?').get(advStreamId);
    advanced = streamManager.advancePlaylist(row);
    if (advanced) {
      played.push(db.prepare('SELECT video_id FROM streams WHERE id=?').get(advStreamId).video_id);
    }
  }
  streamManager.stopStream(advStreamId); // cancel the last delayed start
  check('shuffle+loop=0 plays each video once then finishes (no wrap)',
    advanced === false && played.length === 3
    && eq([...played].sort(), [...advVideos].sort()),
    'played=' + JSON.stringify(played));
  check('shared playlist shuffle/loop unchanged by advance',
    (() => { const p = db.prepare('SELECT shuffle, loop_playlist FROM playlists WHERE id=?').get(ADV_PL);
      return p.shuffle === 1 && p.loop_playlist === 1; })());

  console.log('\n[8] CSV malformed quoting + apostrophe roundtrip + tab delimiter');
  const throwsCsv = (text) => {
    try { parseTitleCsv(text); return false; } catch (_) { return true; }
  };
  check('unclosed quote (comma header) is a parse error, rows not merged',
    throwsCsv('Judul,Deskripsi,Tags\n"Lagu,desc\nLain,desc2\nKetiga,desc3'));
  check('unclosed quote (semicolon, no header) is a parse error',
    throwsCsv('Lagu;"desc tak tertutup\nLain;desc'));
  check('characters after closing quote are a parse error',
    throwsCsv('"Lagu"xyz,desc\nLain,desc2'));
  check('valid comma file with semicolons inside quoted desc still parses',
    eq(parseTitleCsv('"Lagu","desc; a; b","tags"').rows,
      [{ title: 'Lagu', description: 'desc; a; b', tags: 'tags' }]));
  const tabbed = parseTitleCsv(
    'Judul\tDeskripsi\tTags\n"Lagu Tab"\t"Desc, pakai koma"\ttag1');
  check('tab-delimited file parses as 3 columns',
    tabbed.delimiter === '\t' && tabbed.rows.length === 1
    && tabbed.rows[0].title === 'Lagu Tab'
    && tabbed.rows[0].description === 'Desc, pakai koma',
    JSON.stringify(tabbed));
  const apos = [
    { title: "'=SUM asli", description: "'@mention", tags: "'-minus" },
    { title: "'+plus", description: "''=dobel", tags: "'\ttab" },
    { title: '=SUM rumus', description: '', tags: '' },
  ];
  check("literal '= '@ '- '+ titles roundtrip exactly",
    eq(parseTitleCsv(formatTitleCsv(apos)).rows, apos),
    JSON.stringify(parseTitleCsv(formatTitleCsv(apos)).rows));

  console.log('\n[9] Title length limits: add/edit/import reject, never truncate');
  const LIM = mkPlaylist('Grup Batas', 'title');
  const title101 = 'A'.repeat(101);
  r = await post('/playlists/' + LIM + '/titles', [['title', title101]]);
  check('add 101-char title rejected', /error=/.test(r.location)
    && decodeURIComponent(r.location).includes('maksimal 100')
    && titleRows(LIM).length === 0, r.location);
  r = await post('/playlists/' + LIM + '/titles', [['title', title101]]);
  check('same 101-char title again still rejected (no truncated duplicate)',
    /error=/.test(r.location) && titleRows(LIM).length === 0, r.location);
  r = await post('/playlists/' + LIM + '/titles',
    [['title', 'B'.repeat(100)], ['description', 'd'.repeat(5000)], ['tags', 't'.repeat(500)]]);
  check('boundary 100/5000/500 accepted intact', /notice=/.test(r.location)
    && titleRows(LIM).length === 1 && titleRows(LIM)[0].title.length === 100
    && titleRows(LIM)[0].description.length === 5000
    && titleRows(LIM)[0].tags.length === 500, r.location);
  r = await post('/playlists/' + LIM + '/titles',
    [['title', 'Desc Panjang'], ['description', 'd'.repeat(5001)]]);
  check('add 5001-char description rejected, nothing stored',
    /error=/.test(r.location) && titleRows(LIM).length === 1, r.location);
  r = await post('/playlists/' + LIM + '/titles',
    [['title', 'Tags Panjang'], ['tags', 't'.repeat(501)]]);
  check('add 501-char tags rejected, nothing stored',
    /error=/.test(r.location) && titleRows(LIM).length === 1, r.location);
  r = await post('/playlists/' + LIM + '/titles', [['title', 'Lagu Kedua']]);
  const limRows = db.prepare(
    'SELECT id, title FROM playlist_title_items WHERE playlist_id=? ORDER BY id').all(LIM);
  const secondId = limRows[1].id;
  r = await post('/playlists/' + LIM + '/titles/' + secondId + '/edit',
    [['title', 'b'.repeat(100)]]);
  check('edit into duplicate title rejected, row unchanged',
    /error=/.test(r.location)
    && db.prepare('SELECT title FROM playlist_title_items WHERE id=?').get(secondId).title === 'Lagu Kedua',
    r.location);
  r = await post('/playlists/' + LIM + '/titles/' + secondId + '/edit',
    [['title', title101]]);
  check('edit to 101-char title rejected, row unchanged',
    /error=/.test(r.location)
    && db.prepare('SELECT title FROM playlist_title_items WHERE id=?').get(secondId).title === 'Lagu Kedua',
    r.location);
  r = await post('/playlists/' + LIM + '/titles/' + secondId + '/edit',
    [['title', 'Lagu Kedua'], ['description', 'd'.repeat(5001)]]);
  check('edit to 5001-char description rejected',
    /error=/.test(r.location)
    && db.prepare('SELECT description FROM playlist_title_items WHERE id=?').get(secondId).description === '',
    r.location);
  r = await post('/playlists/' + LIM + '/titles/' + secondId + '/edit',
    [['title', 'Lagu Kedua'], ['tags', 't'.repeat(501)]]);
  check('edit to 501-char tags rejected',
    /error=/.test(r.location)
    && db.prepare('SELECT tags FROM playlist_title_items WHERE id=?').get(secondId).tags === '',
    r.location);

  const IMP = mkPlaylist('Grup Import Batas', 'title');
  r = await importCsv(IMP, 'Judul,Deskripsi,Tags\nJudul Valid,desc,tag\n'
    + title101 + ',desc,tag');
  check('import with 101-char title rejects whole file (valid row not imported)',
    /error=/.test(r.location) && titleRows(IMP).length === 0, r.location);
  r = await importCsv(IMP, 'Judul,Deskripsi,Tags\nJudul Valid,'
    + 'd'.repeat(5001) + ',tag');
  check('import with 5001-char description rejects whole file',
    /error=/.test(r.location) && titleRows(IMP).length === 0, r.location);
  r = await importCsv(IMP, 'Judul,Deskripsi,Tags\nJudul Valid,desc,'
    + 't'.repeat(501));
  check('import with 501-char tags rejects whole file',
    /error=/.test(r.location) && titleRows(IMP).length === 0, r.location);
  r = await importCsv(IMP, 'Judul,Deskripsi,Tags\n"Lagu,desc\nLain,desc2');
  check('import unclosed quote rejects whole file, nothing merged/imported',
    /error=/.test(r.location)
    && decodeURIComponent(r.location).includes('tidak tertutup')
    && titleRows(IMP).length === 0, r.location);
  r = await importCsv(IMP, '"Lagu"xyz,desc\nLain,desc2');
  check('import junk after closing quote rejects whole file',
    /error=/.test(r.location) && titleRows(IMP).length === 0, r.location);
  r = await importCsv(IMP, 'Judul\tDeskripsi\tTags\nLagu Tab\tDesc tab\ttag');
  check('tab-delimited import succeeds',
    /notice=/.test(r.location) && titleRows(IMP).length === 1
    && titleRows(IMP)[0].title === 'Lagu Tab', r.location);

  console.log('\n[10] Remove-item: last muxing video cannot be removed');
  const MUX1 = mkPlaylist('Muxing Satu Video', 'muxing');
  const muxItemId = Number(db.prepare(
    'INSERT INTO playlist_items (playlist_id, video_id, position) VALUES (?,?,1)')
    .run(MUX1, V1).lastInsertRowid);
  db.prepare('INSERT INTO playlist_audio_items (playlist_id, audio_id, position) VALUES (?,?,1)')
    .run(MUX1, A1);
  r = await post('/playlists/' + MUX1 + '/remove-item/' + muxItemId, []);
  check('remove last muxing video rejected, item intact',
    /error=/.test(r.location) && eq(itemIds(MUX1), [V1]), r.location);
  db.prepare('INSERT INTO playlist_items (playlist_id, video_id, position) VALUES (?,?,2)')
    .run(MUX1, V2);
  r = await post('/playlists/' + MUX1 + '/remove-item/' + muxItemId, []);
  check('remove muxing video allowed when another remains',
    /notice=/.test(r.location) && eq(itemIds(MUX1), [V2]), r.location);

  console.log('\n[11] Legacy mismatched stream: every schedule path + start reject');
  const mkStreamRow = (name, playlistId, titlePlid, thumbPlid) => Number(db.prepare(`
    INSERT INTO streams (name, video_id, playlist_id, title_playlist_id,
      thumbnail_playlist_id, platform, rtmp_url, stream_key, loop_video,
      re_encode, status)
    VALUES (?, ?, ?, ?, ?, 'custom', 'rtmp://host.example/live', 'key-legacy', 0, 1, 'idle')`)
    .run(name, V1, playlistId, titlePlid, thumbPlid).lastInsertRowid);
  // Legacy row written before type validation: title group as source.
  const LEGACY = mkStreamRow('Stream Legacy Salah Tipe', TITLE, null, null);
  const VALID = mkStreamRow('Stream Valid Jadwal', PLV, TITLE, THUMB);
  const schedCount = (sid) => db.prepare(
    'SELECT COUNT(*) c FROM schedules WHERE stream_id=?').get(sid).c;
  r = await post('/schedules', [
    ['stream_id', LEGACY], ['schedule_type', 'once'],
    ['start_at', '2099-01-01T10:00'],
  ]);
  check('schedule create for legacy stream rejected, no schedule stored',
    /error=/.test(r.location) && schedCount(LEGACY) === 0, r.location);
  r = await post('/schedules', [
    ['stream_id', LEGACY], ['schedule_type', 'once'],
    ['start_at', '2099-01-01T10:00'],
    ['playlist_id', PLV], ['title_playlist_id', TITLE],
    ['thumbnail_playlist_id', THUMB],
  ]);
  check('legacy stream + correct posted fields still rejected (stored combo checked)',
    /error=/.test(r.location) && schedCount(LEGACY) === 0, r.location);
  r = await post('/schedules', [
    ['stream_id', VALID], ['schedule_type', 'once'],
    ['start_at', '2099-01-01T10:00'], ['title_playlist_id', THUMB],
  ]);
  check('valid stream + wrong-type posted field rejected, no schedule stored',
    /error=/.test(r.location) && schedCount(VALID) === 0, r.location);
  r = await post('/streams/' + LEGACY + '/schedule',
    [['start_at', '2099-01-01T10:00']]);
  check('POST /streams/:id/schedule for legacy stream rejected',
    /error=/.test(r.location) && schedCount(LEGACY) === 0, r.location);
  const legacySchedId = Number(db.prepare(`
    INSERT INTO schedules (stream_id, start_at, stop_at, status, schedule_type,
      daily_time_start, daily_time_stop, mode_duration, paused)
    VALUES (?, '2099-01-01T03:00:00.000Z', '2099-01-01T05:00:00.000Z',
      'pending', 'daily', '10:00', '12:00', 'fixed', 0)`).run(LEGACY).lastInsertRowid);
  r = await post('/schedules/' + legacySchedId + '/edit', [
    ['schedule_type', 'daily'], ['daily_time_start', '13:00'],
    ['daily_time_stop', '15:00'], ['mode_duration', 'fixed'],
  ]);
  check('edit legacy schedule rejected, timing unchanged',
    /error=/.test(r.location)
    && db.prepare('SELECT daily_time_start FROM schedules WHERE id=?')
      .get(legacySchedId).daily_time_start === '10:00', r.location);
  r = await post('/schedules/' + legacySchedId + '/toggle', []);
  check('pausing legacy schedule still allowed',
    /notice=/.test(r.location)
    && db.prepare('SELECT paused FROM schedules WHERE id=?').get(legacySchedId).paused === 1,
    r.location);
  r = await post('/schedules/' + legacySchedId + '/toggle', []);
  check('resume legacy schedule rejected, stays paused',
    /error=/.test(r.location)
    && db.prepare('SELECT paused FROM schedules WHERE id=?').get(legacySchedId).paused === 1,
    r.location);
  const streamsBeforeDup = db.prepare('SELECT COUNT(*) c FROM streams').get().c;
  r = await post('/schedules/' + legacySchedId + '/duplicate', []);
  check('duplicate legacy schedule rejected, no stream copy',
    /error=/.test(r.location)
    && db.prepare('SELECT COUNT(*) c FROM streams').get().c === streamsBeforeDup,
    r.location);
  r = await post('/streams/' + LEGACY + '/start', []);
  check('manual start of legacy stream rejected with playlist reason',
    /error=/.test(r.location)
    && decodeURIComponent(r.location).includes('Playlist sumber')
    && db.prepare('SELECT status FROM streams WHERE id=?').get(LEGACY).status !== 'running',
    r.location);

  console.log('\n[12] Rotation fields + wrong-type combos on stream create/edit');
  r = await post('/streams', [
    ['name', 'Rotasi Judul Salah'], ['playlist_id', PLV],
    ['platform', 'custom'], ['rtmp_url', 'rtmp://host.example/live'],
    ['stream_key', 'key-rot1'], ['rotation_title_playlist_id', PLV],
  ]);
  check('stream create rotation title = video playlist rejected',
    /error=/.test(r.location) && !streamByName('Rotasi Judul Salah'), r.location);
  r = await post('/streams', [
    ['name', 'Rotasi Thumb Salah'], ['playlist_id', PLV],
    ['platform', 'custom'], ['rtmp_url', 'rtmp://host.example/live'],
    ['stream_key', 'key-rot2'], ['rotation_thumbnail_playlist_id', TITLE],
  ]);
  check('stream create rotation thumbnail = title group rejected',
    /error=/.test(r.location) && !streamByName('Rotasi Thumb Salah'), r.location);
  r = await post('/streams', [
    ['name', 'Rotasi Junk'], ['playlist_id', PLV],
    ['platform', 'custom'], ['rtmp_url', 'rtmp://host.example/live'],
    ['stream_key', 'key-rot3'], ['rotation_title_playlist_id', 'abc'],
  ]);
  check('stream create rotation title junk id rejected, not ignored',
    /error=/.test(r.location) && !streamByName('Rotasi Junk'), r.location);
  r = await post('/streams', [
    ['name', 'Rotasi Valid'], ['playlist_id', PLV],
    ['platform', 'custom'], ['rtmp_url', 'rtmp://host.example/live'],
    ['stream_key', 'key-rot4'], ['rotation_title_playlist_id', TITLE],
    ['rotation_thumbnail_playlist_id', THUMB],
  ]);
  check('stream create with correct rotation groups accepted (not stored yet)',
    /notice=/.test(r.location) && !!streamByName('Rotasi Valid'), r.location);
  r = await post('/schedules', [
    ['name', 'Rotasi Thumb Jadwal Salah'], ['video_id', V1],
    ['stream_key', 'key-rot5'], ['schedule_type', 'once'],
    ['start_at', '2099-01-01T10:00'], ['rotation_thumbnail_playlist_id', TITLE],
  ]);
  check('schedule create rotation thumbnail = title group rejected',
    /error=/.test(r.location) && !streamByName('Rotasi Thumb Jadwal Salah'),
    r.location);
  const rotStream = streamByName('Rotasi Valid');
  const editBase = [
    ['playlist_id', PLV], ['platform', 'custom'],
    ['rtmp_url', 'rtmp://host.example/live'],
  ];
  r = await post('/streams/' + rotStream.id + '/edit',
    [['name', 'Rotasi Valid Diganti'], ...editBase,
     ['rotation_thumbnail_playlist_id', PLV]]);
  check('stream edit rotation thumbnail wrong type rejected, name unchanged',
    /error=/.test(r.location)
    && db.prepare('SELECT name FROM streams WHERE id=?').get(rotStream.id).name === 'Rotasi Valid',
    r.location);
  r = await post('/streams/' + rotStream.id + '/edit',
    [['name', 'Rotasi Valid Diganti'], ...editBase,
     ['rotation_title_playlist_id', THUMB]]);
  check('stream edit rotation title wrong type rejected, name unchanged',
    /error=/.test(r.location)
    && db.prepare('SELECT name FROM streams WHERE id=?').get(rotStream.id).name === 'Rotasi Valid',
    r.location);
  r = await post('/streams/' + rotStream.id + '/edit',
    [['name', 'Rotasi Valid Diganti'], ['playlist_id', TITLE],
     ['platform', 'custom'], ['rtmp_url', 'rtmp://host.example/live']]);
  check('stream edit source = title group rejected, combo unchanged',
    /error=/.test(r.location)
    && db.prepare('SELECT playlist_id FROM streams WHERE id=?').get(rotStream.id).playlist_id === PLV,
    r.location);
  r = await post('/streams/' + rotStream.id + '/edit',
    [['name', 'Rotasi Valid Diganti'], ...editBase,
     ['title_playlist_id', THUMB]]);
  check('stream edit title group = thumbnail group rejected',
    /error=/.test(r.location)
    && !db.prepare('SELECT title_playlist_id FROM streams WHERE id=?')
      .get(rotStream.id).title_playlist_id, r.location);
  r = await post('/streams/' + rotStream.id + '/edit',
    [['name', 'Rotasi Valid Diganti'], ...editBase,
     ['thumbnail_playlist_id', TITLE]]);
  check('stream edit thumbnail group = title group rejected',
    /error=/.test(r.location)
    && !db.prepare('SELECT thumbnail_playlist_id FROM streams WHERE id=?')
      .get(rotStream.id).thumbnail_playlist_id, r.location);
  r = await post('/streams/' + rotStream.id + '/edit',
    [['name', 'Rotasi Valid Diganti'], ...editBase,
     ['rotation_title_playlist_id', TITLE],
     ['rotation_thumbnail_playlist_id', THUMB]]);
  check('stream edit with correct rotation groups accepted',
    /notice=/.test(r.location)
    && db.prepare('SELECT name FROM streams WHERE id=?').get(rotStream.id).name
      === 'Rotasi Valid Diganti', r.location);

  console.log('\n[13] Junk playlist/rotation ids rejected on every path, nothing written');
  const allSchedCount = () => db.prepare('SELECT COUNT(*) c FROM schedules').get().c;
  const allStreamCount = () => db.prepare('SELECT COUNT(*) c FROM streams').get().c;
  const streamCreate = (name, extra) => post('/streams', [
    ['name', name], ['video_id', V1], ['platform', 'custom'],
    ['rtmp_url', 'rtmp://host.example/live'], ['stream_key', 'key-junk-' + name],
    ...extra,
  ]);
  // Stream create: every playlist/rotation field, every junk shape.
  const junkCreates = [
    ['Junk Title Abc', [['title_playlist_id', 'abc']]],
    ['Junk Playlist Xyz', [['playlist_id', 'xyz']]],
    ['Junk Thumb Decimal', [['thumbnail_playlist_id', '1.5']]],
    ['Junk Rot Negative', [['rotation_title_playlist_id', '-5']]],
    ['Junk RotThumb Zero', [['rotation_thumbnail_playlist_id', '0']]],
    ['Junk Title Repeated', [['title_playlist_id', TITLE], ['title_playlist_id', 'abc']]],
    ['Junk Playlist Repeated', [['playlist_id', PLV], ['playlist_id', PLV]]],
    ['Junk Title Object', [['title_playlist_id[x]', '1']]],
    ['Junk Video Abc', [['video_id', 'abc']]],
  ];
  for (const [name, extra] of junkCreates) {
    // video_id junk replaces the valid one instead of duplicating it
    const pairs = name === 'Junk Video Abc'
      ? [['name', name], ['playlist_id', PLV], ['platform', 'custom'],
         ['rtmp_url', 'rtmp://host.example/live'], ['stream_key', 'key-junk-v'],
         ['video_id', 'abc']]
      : null;
    r = pairs ? await post('/streams', pairs) : await streamCreate(name, extra);
    check('stream create ' + name + ' rejected, no stream stored',
      /error=/.test(r.location) && !streamByName(name), r.location);
  }
  // (These routes only parse urlencoded bodies, so array/object junk
  // arrives as repeated fields / field[x]=1, covered above; the
  // strict parser also rejects JSON array/boolean/decimal shapes if
  // a JSON parser is ever mounted here.)
  r = await streamCreate('Grup Terisi OK', [
    ['title_playlist_id', TITLE], ['thumbnail_playlist_id', THUMB],
  ]);
  check('stream create with valid playlist ids accepted',
    /notice=/.test(r.location) && !!streamByName('Grup Terisi OK')
    && streamByName('Grup Terisi OK').title_playlist_id === TITLE
    && streamByName('Grup Terisi OK').thumbnail_playlist_id === THUMB, r.location);
  // Empty stays allowed (deliberately no group).
  r = await streamCreate('Grup Kosong OK', [
    ['title_playlist_id', ''], ['thumbnail_playlist_id', ''],
    ['rotation_title_playlist_id', ''], ['rotation_thumbnail_playlist_id', '  '],
  ]);
  check('stream create with empty playlist fields accepted, groups null',
    /notice=/.test(r.location) && !!streamByName('Grup Kosong OK')
    && streamByName('Grup Kosong OK').title_playlist_id === null
    && streamByName('Grup Kosong OK').thumbnail_playlist_id === null, r.location);

  // Stream edit: junk must not erase the stored group (data loss).
  const grouped = streamByName('Grup Terisi OK');
  const groupedEdit = (extra) => post('/streams/' + grouped.id + '/edit', [
    ['name', 'Nama Diganti Junk'], ['video_id', V1], ['platform', 'custom'],
    ['rtmp_url', 'rtmp://host.example/live'], ...extra,
  ]);
  const groupedRow = () => db.prepare('SELECT * FROM streams WHERE id=?').get(grouped.id);
  for (const [label, extra] of [
    ['title abc', [['title_playlist_id', 'abc'], ['thumbnail_playlist_id', THUMB]]],
    ['playlist xyz', [['playlist_id', 'xyz'], ['title_playlist_id', TITLE]]],
    ['thumbnail repeated valid+junk',
      [['title_playlist_id', TITLE], ['thumbnail_playlist_id', THUMB],
       ['thumbnail_playlist_id', 'abc']]],
    ['rotation object', [['title_playlist_id', TITLE],
      ['rotation_title_playlist_id[x]', '1']]],
  ]) {
    r = await groupedEdit(extra);
    check('stream edit junk (' + label + ') rejected, stored groups + name intact',
      /error=/.test(r.location) && groupedRow().name === 'Grup Terisi OK'
      && groupedRow().title_playlist_id === TITLE
      && groupedRow().thumbnail_playlist_id === THUMB, r.location);
  }
  r = await groupedEdit([['title_playlist_id', ''], ['thumbnail_playlist_id', '']]);
  check('stream edit with empty groups still clears them deliberately',
    /notice=/.test(r.location) && groupedRow().title_playlist_id === null
    && groupedRow().thumbnail_playlist_id === null, r.location);

  // Schedule create, existing-stream branch: posted junk/wrong-type
  // fields reject even though they would not be applied.
  let schedBefore = allSchedCount();
  for (const [label, extra] of [
    ['title abc', [['title_playlist_id', 'abc']]],
    ['playlist xyz', [['playlist_id', 'xyz']]],
    ['rotation wrong type', [['rotation_title_playlist_id', PLV]]],
    ['rotation repeated valid+junk',
      [['rotation_title_playlist_id', TITLE], ['rotation_title_playlist_id', 'abc']]],
    ['thumbnail object', [['thumbnail_playlist_id[x]', '1']]],
  ]) {
    r = await post('/schedules', [
      ['stream_id', VALID], ['schedule_type', 'once'],
      ['start_at', '2099-02-01T10:00'], ...extra,
    ]);
    check('schedule create (existing stream) junk ' + label + ' rejected, no schedule',
      /error=/.test(r.location) && allSchedCount() === schedBefore, r.location);
  }
  // Schedule create, new-stream branch.
  const streamsBefore = allStreamCount();
  for (const [label, extra] of [
    ['title abc', [['title_playlist_id', 'abc']]],
    ['playlist xyz', [['playlist_id', 'xyz']]],
    ['thumbnail decimal', [['thumbnail_playlist_id', '1.5']]],
    ['rotation repeated valid+junk',
      [['rotation_thumbnail_playlist_id', THUMB],
       ['rotation_thumbnail_playlist_id', 'xyz']]],
  ]) {
    const name = 'Jadwal Junk ' + label;
    r = await post('/schedules', [
      ['name', name], ['video_id', V1], ['stream_key', 'key-sched-junk'],
      ['schedule_type', 'once'], ['start_at', '2099-02-02T10:00'], ...extra,
    ]);
    check('schedule create (new stream) junk ' + label + ' rejected, nothing stored',
      /error=/.test(r.location) && !streamByName(name)
      && allStreamCount() === streamsBefore && allSchedCount() === schedBefore,
      r.location);
  }
  r = await post('/schedules', [
    ['stream_id', 'abc'], ['name', 'Jadwal Stream Junk'], ['video_id', V1],
    ['stream_key', 'key-sched-junk2'], ['schedule_type', 'once'],
    ['start_at', '2099-02-03T10:00'],
  ]);
  check('schedule create junk stream_id rejected (no silent new stream)',
    /error=/.test(r.location) && !streamByName('Jadwal Stream Junk')
    && allStreamCount() === streamsBefore && allSchedCount() === schedBefore,
    r.location);

  // Schedule edit: rotation/playlist junk rejects, timing unchanged.
  const editSchedId = Number(db.prepare(`
    INSERT INTO schedules (stream_id, start_at, stop_at, status, schedule_type,
      daily_time_start, daily_time_stop, mode_duration, paused)
    VALUES (?, '2099-01-01T03:00:00.000Z', '2099-01-01T05:00:00.000Z',
      'cancelled', 'daily', '10:00', '12:00', 'fixed', 1)`).run(VALID).lastInsertRowid);
  const editTiming = [
    ['schedule_type', 'daily'], ['daily_time_start', '13:00'],
    ['daily_time_stop', '15:00'], ['mode_duration', 'fixed'],
  ];
  for (const [label, extra] of [
    ['rotation abc', [['rotation_title_playlist_id', 'abc']]],
    ['rotation wrong type', [['rotation_thumbnail_playlist_id', TITLE]]],
    ['title xyz', [['title_playlist_id', 'xyz']]],
    ['playlist repeated', [['playlist_id', PLV], ['playlist_id', 'abc']]],
  ]) {
    r = await post('/schedules/' + editSchedId + '/edit', [...editTiming, ...extra]);
    check('schedule edit junk ' + label + ' rejected, timing unchanged',
      /error=/.test(r.location)
      && db.prepare('SELECT daily_time_start FROM schedules WHERE id=?')
        .get(editSchedId).daily_time_start === '10:00', r.location);
  }
  r = await post('/schedules/' + editSchedId + '/edit',
    [...editTiming, ['rotation_title_playlist_id', TITLE],
     ['title_playlist_id', TITLE]]);
  check('schedule edit with valid posted groups accepted',
    /notice=/.test(r.location)
    && db.prepare('SELECT daily_time_start FROM schedules WHERE id=?')
      .get(editSchedId).daily_time_start === '13:00', r.location);

  // POST /streams/:id/schedule + start + duplicate + resume.
  schedBefore = allSchedCount();
  r = await post('/streams/' + VALID + '/schedule',
    [['start_at', '2099-03-01T10:00'], ['title_playlist_id', 'abc']]);
  check('POST /streams/:id/schedule junk title rejected, no schedule',
    /error=/.test(r.location) && allSchedCount() === schedBefore, r.location);
  r = await post('/streams/' + VALID + '/schedule',
    [['start_at', '2099-03-01T10:00'], ['rotation_title_playlist_id', PLV]]);
  check('POST /streams/:id/schedule wrong-type rotation rejected, no schedule',
    /error=/.test(r.location) && allSchedCount() === schedBefore, r.location);
  r = await post('/streams/' + VALID + '/schedule',
    [['start_at', '2099-03-01T10:00'], ['title_playlist_id', '']]);
  check('POST /streams/:id/schedule empty fields accepted',
    /notice=/.test(r.location) && allSchedCount() === schedBefore + 1, r.location);
  r = await post('/streams/' + VALID + '/start', [['title_playlist_id', 'abc']]);
  check('stream start with junk title field rejected, not running',
    /error=/.test(r.location)
    && decodeURIComponent(r.location).includes('tidak valid')
    && db.prepare('SELECT status FROM streams WHERE id=?').get(VALID).status !== 'running',
    r.location);

  const dupSchedId = Number(db.prepare(`
    INSERT INTO schedules (stream_id, start_at, stop_at, status, schedule_type, paused)
    VALUES (?, '2099-04-01T03:00:00.000Z', '2099-04-01T04:00:00.000Z',
      'pending', 'once', 0)`).run(VALID).lastInsertRowid);
  const dupStreamsBefore = allStreamCount();
  schedBefore = allSchedCount();
  r = await post('/schedules/' + dupSchedId + '/duplicate',
    [['rotation_title_playlist_id', 'abc']]);
  check('schedule duplicate junk rotation rejected, no copy',
    /error=/.test(r.location) && allStreamCount() === dupStreamsBefore
    && allSchedCount() === schedBefore, r.location);
  r = await post('/schedules/' + dupSchedId + '/duplicate',
    [['title_playlist_id', THUMB]]);
  check('schedule duplicate wrong-type title rejected, no copy',
    /error=/.test(r.location) && allStreamCount() === dupStreamsBefore
    && allSchedCount() === schedBefore, r.location);
  r = await post('/schedules/' + dupSchedId + '/duplicate',
    [['rotation_title_playlist_id', TITLE]]);
  check('schedule duplicate with valid posted group accepted (paused copy)',
    /notice=/.test(r.location) && allStreamCount() === dupStreamsBefore + 1
    && allSchedCount() === schedBefore + 1, r.location);

  const resumeSchedId = Number(db.prepare(`
    INSERT INTO schedules (stream_id, start_at, stop_at, status, schedule_type, paused)
    VALUES (?, '2098-01-01T03:00:00.000Z', '2098-01-01T04:00:00.000Z',
      'cancelled', 'once', 1)`).run(VALID).lastInsertRowid);
  r = await post('/schedules/' + resumeSchedId + '/toggle',
    [['rotation_thumbnail_playlist_id', 'xyz']]);
  check('schedule resume junk rotation rejected, stays paused',
    /error=/.test(r.location)
    && db.prepare('SELECT paused FROM schedules WHERE id=?').get(resumeSchedId).paused === 1,
    r.location);
  r = await post('/schedules/' + resumeSchedId + '/toggle',
    [['rotation_thumbnail_playlist_id', THUMB]]);
  check('schedule resume with valid posted group accepted',
    /notice=/.test(r.location)
    && db.prepare('SELECT paused FROM schedules WHERE id=?').get(resumeSchedId).paused === 0,
    r.location);

  console.log('\n[14] CSV CRLF inside quoted fields roundtrips verbatim');
  const crlfRows = [
    { title: 'Lagu CRLF', description: 'Baris satu\r\nBaris dua\r\nBaris tiga', tags: 'a' },
    { title: 'Campuran', description: 'LF saja\nlalu CRLF\r\nselesai', tags: '' },
  ];
  check('export->import preserves CRLF inside quoted description',
    eq(parseTitleCsv(formatTitleCsv(crlfRows)).rows, crlfRows),
    JSON.stringify(parseTitleCsv(formatTitleCsv(crlfRows)).rows));
  const rawCrlf = parseTitleCsv(
    '"Lagu","Satu\r\nDua","tag"\r\n"Lain","Desc","t"\r\n');
  check('row-ending CRLF still separates rows, quoted CRLF is content',
    rawCrlf.rows.length === 2
    && rawCrlf.rows[0].description === 'Satu\r\nDua'
    && rawCrlf.rows[1].title === 'Lain', JSON.stringify(rawCrlf.rows));
  const semiCrlf = parseTitleCsv(
    'Judul;Deskripsi;Tags\r\n"Lagu; CRLF";"Satu\r\nDua";tag\r\n');
  check('semicolon file quoted CRLF preserved',
    semiCrlf.rows.length === 1
    && semiCrlf.rows[0].description === 'Satu\r\nDua',
    JSON.stringify(semiCrlf.rows));
  const CRLF_GRP = mkPlaylist('Grup CRLF', 'title');
  r = await importCsv(CRLF_GRP, formatTitleCsv(crlfRows));
  check('HTTP import stores CRLF description verbatim',
    /notice=/.test(r.location) && eq(titleRows(CRLF_GRP), crlfRows),
    JSON.stringify(titleRows(CRLF_GRP)));

  console.log('\n[15] Import length limits measured after trim, like manual add/edit');
  const PAD = mkPlaylist('Grup Padding', 'title');
  const padTitle = 'P'.repeat(100);
  const padDesc = 'd'.repeat(5000);
  const padTags = 't'.repeat(500);
  r = await importCsv(PAD, 'Judul,Deskripsi,Tags\n"   ' + padTitle + '   ","  '
    + padDesc + '  "," ' + padTags + ' "');
  check('quoted padding past the limit accepted (trimmed first), stored trimmed',
    /notice=/.test(r.location) && titleRows(PAD).length === 1
    && titleRows(PAD)[0].title === padTitle
    && titleRows(PAD)[0].description === padDesc
    && titleRows(PAD)[0].tags === padTags,
    r.location + ' rows=' + JSON.stringify(titleRows(PAD).map((x) => [
      x.title.length, x.description.length, x.tags.length])));
  r = await importCsv(PAD, 'Judul,Deskripsi,Tags\n"  ' + 'Q'.repeat(101) + '  ",desc,tag');
  check('101 chars after trim still rejects the whole import',
    /error=/.test(r.location) && titleRows(PAD).length === 1, r.location);
}

main().then(() => finish(), (e) => { console.error('TEST CRASH:', e); failed++; finish(); });

function finish() {
  console.log('\nRESULT: ' + passed + ' passed, ' + failed + ' failed');
  for (const f of createdFiles) { try { fs.unlinkSync(f); } catch (_) {} }
  try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch (_) {}
  process.exit(failed ? 1 : 0);
}
