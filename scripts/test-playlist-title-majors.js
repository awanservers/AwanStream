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
}

main().then(() => finish(), (e) => { console.error('TEST CRASH:', e); failed++; finish(); });

function finish() {
  console.log('\nRESULT: ' + passed + ' passed, ' + failed + ' failed');
  for (const f of createdFiles) { try { fs.unlinkSync(f); } catch (_) {} }
  try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch (_) {}
  process.exit(failed ? 1 : 0);
}
