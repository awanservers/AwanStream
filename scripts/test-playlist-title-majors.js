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
//   - reviewer round 3: validateIdList dropped junk tokens silently
//     (sync [null] emptied a playlist, [[id]] accepted), bulk-delete
//     filtered junk and lied about the count ('1e3' deleted id 1000),
//     ghost audio_id accepted on stream create/edit, pull-file
//     image_id via Number() ('1e3' added image 1000, arrays first-
//     wins), ghost reuse_stream_id ignored when a key was typed,
//     boolean shuffle/loop junk truthy-coerced ('banana'/'false' -> 1)
//   - reviewer round 4: path id '1e3' deleted/changed row id 1000
//     on every route family (Number()/SQLite affinity), known form
//     fields posted but not applied were swallowed (ghost video_id,
//     shuffle=banana on schedule create/edit/duplicate/resume and
//     stream create/edit), enum fields were scalar first-wins or
//     dropped (playlist_mode[x]=acak stored NULL, repeated type),
//     and ghost ids got success notices (title/thumbnail/item/
//     stream delete+edit of 99999)
//   - reviewer round 5: body ids bulk audio/images still map(Number)
//     ('1e3' deleted id 1000, all-ghost bulk = 0-success), playlist
//     refs/list fields swallowed on playlist POSTs and stream/
//     schedule deletes, thumbnails/upload field check ran before
//     multer (dead), repeat_days junk tokens dropped, numeric form
//     junk stored as defaults, move-edge silent no-op, audio cancel
//     ghost success, YouTube disconnect body id ignored
//   - reviewer round 6: mutating POSTs without the central validator
//     (audio/images/videos move/rename/edit/import/folders/chunked,
//     youtube validate/resume, users/profile/auth), playlist
//     ownership skipped when the caller passed no checker, ghost
//     ids/item_ids/id token-only, folder_id wrong type, known fields
//     in the POST query string, is_ai_content=true stored as 0 and
//     is_ai_content_present=banana forcing not-AI, category_id=999
//     and video_bitrate=999999M stored verbatim
//   - reviewer round 7: login/setup validator leaked row existence
//     to unauthenticated callers (full DB check before credentials;
//     covered by scripts/test-auth-oracle.js), folder_id real of any
//     type swallowed on no-folder endpoints (playlist non-thumbnail/
//     stream/schedule/youtube/user/history/profile), foreign `type`
//     on typed asset endpoints (type=video on audio rename,
//     ?type=video on audio/folders/create, body type=audio creating
//     an audio folder via videos/folders/create), and the enabled
//     but unconsumed smart_stop_viewers / unlist_replay_after /
//     use_youtube_api fields (junk swallowed, feature fake-active)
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
  console.log('\n[16] Id lists: junk tokens rejected whole, only [] empties');
  const PLJ = mkPlaylist('PL Junk Token', 'video');
  db.prepare('INSERT INTO playlist_items (playlist_id, video_id, position) VALUES (?,?,1)').run(PLJ, V1);
  db.prepare('INSERT INTO playlist_items (playlist_id, video_id, position) VALUES (?,?,2)').run(PLJ, V2);
  const junkLists = [
    ['[null]', [null]], ['[[id]] nested', [[V1]]], ['[true]', [true]],
    ['[false]', [false]], ['[{x:1}] object', [{ x: 1 }]],
    ["['1.5'] decimal text", ['1.5']], ['[1.5] decimal number', [1.5]],
    ['[-1] negative', [-1]], ['[0] zero', [0]], ["['1e3'] exponent", ['1e3']],
    ["[''] empty token", ['']], ['[id, null] mixed', [V1, null]],
    ['null whole field', null], ["'' empty string", ''],
    ["'1,,2' empty segment", '1,,2'], ["'1,' trailing comma", '1,'],
    ['true whole field', true], ['{x:1} whole field', { x: 1 }],
  ];
  for (const [label, value] of junkLists) {
    j = await postJson('/playlists/' + PLJ + '/sync', { video_ids: value });
    check('sync video_ids ' + label + ' rejected, items intact',
      j.status === 400 && eq(itemIds(PLJ), [V1, V2]), j.text);
  }
  j = await postJson('/playlists/' + PLM + '/sync',
    { video_ids: [V2, V3], audio_ids: [null] });
  check('sync muxing audio_ids [null] rejected, both sides intact',
    j.status === 400 && eq(itemIds(PLM), [V2, V3]) && eq(audioIds(PLM), [A2]), j.text);
  j = await postJson('/playlists/' + PLJ + '/edit',
    { name: 'PL Junk Token', video_ids: [null] });
  check('edit video_ids [null] rejected, items intact (no silent empty)',
    j.status === 400 && eq(itemIds(PLJ), [V1, V2]), j.text);
  j = await postJson('/playlists/' + PLJ + '/sync', { video_ids: [] });
  check('sync [] still empties deliberately (uncheck-all)',
    j.status === 200 && j.json.removed === 2 && eq(itemIds(PLJ), []), j.text);
  j = await postJson('/playlists/' + PLJ + '/edit',
    { name: 'PL Junk Token', video_ids: [V1, V2] });
  check('edit with valid ids restores items',
    j.status === 200 && eq(itemIds(PLJ), [V1, V2]), j.text);
  j = await postJson('/playlists/' + PLJ + '/edit',
    { name: 'PL Junk Token', video_ids: [] });
  check('edit [] empties video playlist deliberately',
    j.status === 200 && eq(itemIds(PLJ), []), j.text);
  await postJson('/playlists/' + PLJ + '/sync', { video_ids: [V1] });
  r = await post('/playlists', [['name', 'Create Token Kosong'], ['type', 'video'],
    ['video_ids', V1], ['video_ids', '']]);
  check('create with empty video_ids token rejected, nothing created',
    /error=/.test(r.location) && !plByName('Create Token Kosong'), r.location);
  r = await post('/playlists', [['name', 'Create Token Junk'], ['type', 'video'],
    ['video_ids', '1e3']]);
  check("create video_ids '1e3' rejected", /error=/.test(r.location)
    && !plByName('Create Token Junk'), r.location);
  // add-video: repeated/array and exponent forms are strict too.
  db.prepare("INSERT INTO videos (id, title, filename, status) VALUES (1000, 'Vid Seribu', 'v1000.mp4', 'ready')").run();
  const pljCount = () => itemIds(PLJ).length;
  r = await post('/playlists/' + PLJ + '/add-video',
    [['video_id', V2], ['video_id', V2]]);
  check('add-video repeated video_id rejected, nothing added',
    /error=/.test(r.location) && pljCount() === 1, r.location);
  r = await post('/playlists/' + PLJ + '/add-video', [['video_id', '1e3']]);
  check("add-video '1e3' rejected, video 1000 not added",
    /error=/.test(r.location) && !itemIds(PLJ).includes(1000), r.location);
  r = await post('/playlists/' + PLJ + '/add-video', [['video_id', V2]]);
  check('add-video single valid id still works',
    /notice=/.test(r.location) && eq(itemIds(PLJ), [V1, V2]), r.location);
  j = await postJson('/playlists/' + PLM + '/edit',
    { name: 'PL Muxing Renamed', video_ids: [V2, V3], audio_ids: [[A2]] });
  check('muxing edit nested audio_ids rejected, audio intact',
    j.status === 400 && eq(audioIds(PLM), [A2]), j.text);

  console.log('\n[17] Bulk-delete titles: strict list, honest count');
  const BULK = mkPlaylist('Grup Bulk', 'title');
  const insBulk = db.prepare(
    'INSERT INTO playlist_title_items (id, playlist_id, title, position) VALUES (?, ?, ?, ?)');
  insBulk.run(1000, BULK, 'Judul Seribu', 1);
  const bulkA = Number(db.prepare(
    'INSERT INTO playlist_title_items (playlist_id, title, position) VALUES (?, ?, 2)')
    .run(BULK, 'Judul Bulk A').lastInsertRowid);
  const bulkB = Number(db.prepare(
    'INSERT INTO playlist_title_items (playlist_id, title, position) VALUES (?, ?, 3)')
    .run(BULK, 'Judul Bulk B').lastInsertRowid);
  const bulkTitles = () => titleRows(BULK).map((x) => x.title);
  r = await post('/playlists/' + BULK + '/titles/bulk-delete',
    [['item_ids', bulkA], ['item_ids', 'abc'], ['item_ids', '1.5']]);
  check('bulk-delete [valid, abc, 1.5] rejected whole, nothing deleted',
    /error=/.test(r.location) && bulkTitles().length === 3, r.location);
  r = await post('/playlists/' + BULK + '/titles/bulk-delete',
    [['item_ids', '1e3']]);
  check("bulk-delete '1e3' rejected, title id 1000 intact",
    /error=/.test(r.location) && bulkTitles().includes('Judul Seribu'), r.location);
  r = await post('/playlists/' + BULK + '/titles/bulk-delete',
    [['item_ids[x]', '1']]);
  check('bulk-delete object item_ids[x]=1 is an error, not success 0',
    /error=/.test(r.location) && bulkTitles().length === 3, r.location);
  r = await post('/playlists/' + BULK + '/titles/bulk-delete', []);
  check('bulk-delete with no selection is an error, not success 0',
    /error=/.test(r.location) && bulkTitles().length === 3, r.location);
  r = await post('/playlists/' + BULK + '/titles/bulk-delete',
    [['item_ids', bulkA], ['item_ids', '99999']]);
  check('bulk-delete [valid, missing] counts actual deletions (1)',
    decodeURIComponent(r.location).includes('1 judul berhasil dihapus')
    && !bulkTitles().includes('Judul Bulk A') && bulkTitles().length === 2,
    r.location);
  r = await post('/playlists/' + BULK + '/titles/bulk-delete',
    [['item_ids', bulkB], ['item_ids', bulkB]]);
  check('bulk-delete duplicated id counts once',
    decodeURIComponent(r.location).includes('1 judul berhasil dihapus')
    && eq(bulkTitles(), ['Judul Seribu']), r.location);

  console.log('\n[18] Ghost/unverified audio_id rejected before any write');
  const A_UNVER = Number(db.prepare(
    "INSERT INTO audio_tracks (title, filename, status) VALUES ('Aud Unver', 'au.mp3', 'unverified')")
    .run().lastInsertRowid);
  const streamCreateAudio = (name, audioId) => post('/streams', [
    ['name', name], ['video_id', V1], ['audio_id', audioId],
    ['platform', 'custom'], ['rtmp_url', 'rtmp://host.example/live'],
    ['stream_key', 'key-audio-' + name],
  ]);
  r = await streamCreateAudio('Audio Hantu Create', 99999);
  check('stream create audio_id=99999 rejected, no stream stored',
    /error=/.test(r.location)
    && decodeURIComponent(r.location).includes('Audio overlay tidak ditemukan')
    && !streamByName('Audio Hantu Create'), r.location);
  r = await streamCreateAudio('Audio Unver Create', A_UNVER);
  check('stream create unverified audio rejected, no stream stored',
    /error=/.test(r.location) && !streamByName('Audio Unver Create'), r.location);
  r = await streamCreateAudio('Audio Valid Create', A1);
  const audioStream = streamByName('Audio Valid Create');
  check('stream create with valid audio accepted',
    /notice=/.test(r.location) && audioStream && audioStream.audio_id === A1,
    r.location);
  const audioEdit = (name, audioId) => post('/streams/' + audioStream.id + '/edit', [
    ['name', name], ['video_id', V1], ['audio_id', audioId],
    ['platform', 'custom'], ['rtmp_url', 'rtmp://host.example/live'],
  ]);
  r = await audioEdit('Audio Diganti Hantu', 99999);
  check('stream edit audio_id=99999 rejected, name+audio unchanged',
    /error=/.test(r.location)
    && db.prepare('SELECT name, audio_id FROM streams WHERE id=?').get(audioStream.id).name
      === 'Audio Valid Create'
    && db.prepare('SELECT audio_id FROM streams WHERE id=?').get(audioStream.id).audio_id === A1,
    r.location);
  r = await audioEdit('Audio Diganti Unver', A_UNVER);
  check('stream edit unverified audio rejected, audio unchanged',
    /error=/.test(r.location)
    && db.prepare('SELECT audio_id FROM streams WHERE id=?').get(audioStream.id).audio_id === A1,
    r.location);
  r = await audioEdit('Audio Dikosongkan', '');
  check('stream edit empty audio still clears deliberately',
    /notice=/.test(r.location)
    && db.prepare('SELECT audio_id FROM streams WHERE id=?').get(audioStream.id).audio_id === null,
    r.location);
  // Schedule paths: new-stream branch, existing-stream branch,
  // stored legacy ghost on create/edit/resume/duplicate/start.
  schedBefore = allSchedCount();
  r = await post('/schedules', [
    ['name', 'Jadwal Audio Hantu'], ['video_id', V1], ['audio_id', 99999],
    ['stream_key', 'key-sched-audio'], ['schedule_type', 'once'],
    ['start_at', '2099-05-01T10:00'],
  ]);
  check('schedule create (new stream) ghost audio rejected, nothing stored',
    /error=/.test(r.location) && !streamByName('Jadwal Audio Hantu')
    && allSchedCount() === schedBefore, r.location);
  r = await post('/schedules', [
    ['name', 'Jadwal Audio Unver'], ['video_id', V1], ['audio_id', A_UNVER],
    ['stream_key', 'key-sched-audio2'], ['schedule_type', 'once'],
    ['start_at', '2099-05-01T10:00'],
  ]);
  check('schedule create (new stream) unverified audio rejected',
    /error=/.test(r.location) && !streamByName('Jadwal Audio Unver')
    && allSchedCount() === schedBefore, r.location);
  r = await post('/schedules', [
    ['stream_id', VALID], ['audio_id', 99999], ['schedule_type', 'once'],
    ['start_at', '2099-05-02T10:00'],
  ]);
  check('schedule create (existing stream) posted ghost audio rejected',
    /error=/.test(r.location) && allSchedCount() === schedBefore, r.location);
  const GHOST = Number(db.prepare(`
    INSERT INTO streams (name, video_id, audio_id, platform, rtmp_url,
      stream_key, loop_video, re_encode, status)
    VALUES ('Stream Audio Hantu Legacy', ?, 99999, 'custom',
      'rtmp://host.example/live', 'key-ghost-audio', 0, 1, 'idle')`)
    .run(V1).lastInsertRowid);
  r = await post('/schedules', [
    ['stream_id', GHOST], ['schedule_type', 'once'],
    ['start_at', '2099-05-03T10:00'],
  ]);
  check('schedule create for legacy ghost-audio stream rejected',
    /error=/.test(r.location) && schedCount(GHOST) === 0, r.location);
  r = await post('/streams/' + GHOST + '/schedule',
    [['start_at', '2099-05-03T10:00']]);
  check('POST /streams/:id/schedule legacy ghost audio rejected',
    /error=/.test(r.location) && schedCount(GHOST) === 0, r.location);
  const ghostSchedId = Number(db.prepare(`
    INSERT INTO schedules (stream_id, start_at, stop_at, status, schedule_type,
      daily_time_start, daily_time_stop, mode_duration, paused)
    VALUES (?, '2099-01-01T03:00:00.000Z', '2099-01-01T05:00:00.000Z',
      'pending', 'daily', '10:00', '12:00', 'fixed', 0)`).run(GHOST).lastInsertRowid);
  r = await post('/schedules/' + ghostSchedId + '/edit', [
    ['schedule_type', 'daily'], ['daily_time_start', '13:00'],
    ['daily_time_stop', '15:00'], ['mode_duration', 'fixed'],
  ]);
  check('edit ghost-audio schedule rejected, timing unchanged',
    /error=/.test(r.location)
    && db.prepare('SELECT daily_time_start FROM schedules WHERE id=?')
      .get(ghostSchedId).daily_time_start === '10:00', r.location);
  r = await post('/schedules/' + ghostSchedId + '/toggle', []);
  check('pausing ghost-audio schedule still allowed',
    /notice=/.test(r.location)
    && db.prepare('SELECT paused FROM schedules WHERE id=?').get(ghostSchedId).paused === 1,
    r.location);
  r = await post('/schedules/' + ghostSchedId + '/toggle', []);
  check('resume ghost-audio schedule rejected, stays paused',
    /error=/.test(r.location)
    && db.prepare('SELECT paused FROM schedules WHERE id=?').get(ghostSchedId).paused === 1,
    r.location);
  const ghostStreamsBefore = allStreamCount();
  r = await post('/schedules/' + ghostSchedId + '/duplicate', []);
  check('duplicate ghost-audio schedule rejected, no copy',
    /error=/.test(r.location) && allStreamCount() === ghostStreamsBefore,
    r.location);
  r = await post('/streams/' + GHOST + '/start', []);
  check('manual start ghost-audio stream rejected, not running',
    /error=/.test(r.location)
    && decodeURIComponent(r.location).includes('Audio overlay')
    && db.prepare('SELECT status FROM streams WHERE id=?').get(GHOST).status !== 'running',
    r.location);
  r = await post('/schedules/' + ghostSchedId + '/delete', []);
  check('deleting ghost-audio schedule still allowed',
    /notice=/.test(r.location)
    && !db.prepare('SELECT id FROM schedules WHERE id=?').get(ghostSchedId),
    r.location);

  console.log('\n[19] Pull-file image_id strict + ghost reuse_stream_id');
  const imagesDir = path.join(ROOT, 'public', 'uploads', 'images');
  fs.mkdirSync(imagesDir, { recursive: true });
  const imgFile = 'test-pltitle-' + stamp + '-1000.jpg';
  const imgPath = path.join(imagesDir, imgFile);
  fs.writeFileSync(imgPath, 'fake-jpeg');
  createdFiles.push(imgPath);
  db.prepare("INSERT INTO images (id, title, filename, status) VALUES (1000, 'Img Seribu', ?, 'uploaded')")
    .run(imgFile);
  const thumbCount = () => db.prepare(
    'SELECT COUNT(*) c FROM playlist_thumbnail_items WHERE playlist_id=?')
    .get(THUMB).c;
  const thumbBefore = thumbCount();
  r = await post('/playlists/' + THUMB + '/thumbnails/pull-file',
    [['image_id', '1e3']]);
  check("pull-file image_id '1e3' rejected, image 1000 not added",
    /error=/.test(r.location)
    && decodeURIComponent(r.location).includes('tidak valid')
    && thumbCount() === thumbBefore, r.location);
  r = await post('/playlists/' + THUMB + '/thumbnails/pull-file',
    [['image_id', 1000], ['image_id', 1000]]);
  check('pull-file repeated image_id rejected, nothing added',
    /error=/.test(r.location) && thumbCount() === thumbBefore, r.location);
  r = await post('/playlists/' + THUMB + '/thumbnails/pull-file',
    [['image_id', '']]);
  check('pull-file empty image_id asks to pick a file',
    decodeURIComponent(r.location).includes('Pilih file gambar terlebih dahulu')
    && thumbCount() === thumbBefore, r.location);
  r = await post('/playlists/' + THUMB + '/thumbnails/pull-file',
    [['image_id', 99999]]);
  check('pull-file missing image reported as not found',
    decodeURIComponent(r.location).includes('tidak ditemukan di server')
    && thumbCount() === thumbBefore, r.location);
  r = await post('/playlists/' + THUMB + '/thumbnails/pull-file',
    [['image_id', 1000]]);
  check('pull-file valid image still added',
    /notice=/.test(r.location) && thumbCount() === thumbBefore + 1, r.location);
  r = await post('/streams', [
    ['name', 'Reuse Hantu Ada Key'], ['video_id', V1], ['platform', 'custom'],
    ['rtmp_url', 'rtmp://host.example/live'], ['stream_key', 'key-reuse-1'],
    ['reuse_stream_id', 99999],
  ]);
  check('ghost reuse_stream_id rejected even with stream_key filled',
    /error=/.test(r.location) && !streamByName('Reuse Hantu Ada Key'), r.location);
  r = await post('/streams', [
    ['name', 'Reuse Hantu Tanpa Key'], ['video_id', V1], ['platform', 'custom'],
    ['rtmp_url', 'rtmp://host.example/live'], ['reuse_stream_id', 99999],
  ]);
  check('ghost reuse_stream_id rejected without stream_key too',
    /error=/.test(r.location) && !streamByName('Reuse Hantu Tanpa Key'), r.location);
  r = await post('/streams', [
    ['name', 'Reuse Valid Ada Key'], ['video_id', V1], ['platform', 'custom'],
    ['rtmp_url', 'rtmp://host.example/live'], ['stream_key', 'key-reuse-2'],
    ['reuse_stream_id', VALID],
  ]);
  check('valid reuse_stream_id with own key accepted',
    /notice=/.test(r.location) && !!streamByName('Reuse Valid Ada Key'), r.location);
  r = await post('/streams', [
    ['name', 'Reuse Valid Tanpa Key'], ['video_id', V1], ['platform', 'custom'],
    ['rtmp_url', 'rtmp://host.example/live'], ['reuse_stream_id', VALID],
  ]);
  check('valid reuse_stream_id without key still copies saved key',
    /notice=/.test(r.location) && !!streamByName('Reuse Valid Tanpa Key'),
    r.location);

  console.log('\n[20] Boolean fields: whitelist 1/true/0/false/absent only');
  r = await post('/playlists', [['name', 'Bool Banana'], ['type', 'video'],
    ['shuffle', 'banana'], ['loop_playlist', 'false']]);
  check('playlist create shuffle=banana rejected, nothing created',
    /error=/.test(r.location) && !plByName('Bool Banana'), r.location);
  r = await post('/playlists', [['name', 'Bool False False'], ['type', 'video'],
    ['shuffle', 'false'], ['loop_playlist', 'false']]);
  const boolFF = plByName('Bool False False');
  check("playlist create shuffle=false&loop=false stores 0/0 (not truthy 1)",
    /notice=/.test(r.location) && boolFF
    && boolFF.shuffle === 0 && boolFF.loop_playlist === 0, r.location);
  r = await post('/playlists', [['name', 'Bool True Satu'], ['type', 'video'],
    ['shuffle', 'true'], ['loop_playlist', '1']]);
  const boolTS = plByName('Bool True Satu');
  check('playlist create shuffle=true&loop=1 stores 1/1',
    /notice=/.test(r.location) && boolTS
    && boolTS.shuffle === 1 && boolTS.loop_playlist === 1, r.location);
  r = await post('/playlists', [['name', 'Bool Absen'], ['type', 'video']]);
  const boolAbsent = plByName('Bool Absen');
  check('playlist create absent booleans keep defaults loop=1 shuffle=0',
    boolAbsent && boolAbsent.loop_playlist === 1 && boolAbsent.shuffle === 0,
    r.location);
  j = await postJson('/playlists/' + boolTS.id + '/edit',
    { name: 'Bool True Satu', shuffle: 'banana', loop_playlist: false });
  check('playlist edit shuffle=banana rejected, values unchanged',
    j.status === 400
    && db.prepare('SELECT shuffle, loop_playlist FROM playlists WHERE id=?')
      .get(boolTS.id).shuffle === 1, j.text);
  j = await postJson('/playlists/' + boolTS.id + '/edit',
    { name: 'Bool True Satu', shuffle: false, loop_playlist: '0' });
  const boolEdited = db.prepare(
    'SELECT shuffle, loop_playlist FROM playlists WHERE id=?').get(boolTS.id);
  check('playlist edit shuffle=false&loop=0 stores 0/0',
    j.status === 200 && boolEdited.shuffle === 0 && boolEdited.loop_playlist === 0,
    j.text);
  j = await postJson('/playlists/' + boolTS.id + '/edit',
    { name: 'Bool True Satu' });
  const boolKept = db.prepare(
    'SELECT shuffle, loop_playlist FROM playlists WHERE id=?').get(boolTS.id);
  check('playlist edit absent booleans keep stored values',
    j.status === 200 && boolKept.shuffle === 0 && boolKept.loop_playlist === 0,
    j.text);
  r = await post('/playlists/' + boolAbsent.id + '/settings',
    [['shuffle', 'banana'], ['loop_playlist', 'false']]);
  const boolSettings = db.prepare(
    'SELECT shuffle, loop_playlist FROM playlists WHERE id=?').get(boolAbsent.id);
  check('playlist settings shuffle=banana rejected, values unchanged',
    /error=/.test(r.location) && boolSettings.shuffle === 0
    && boolSettings.loop_playlist === 1, r.location);
  r = await post('/playlists/' + boolAbsent.id + '/settings', []);
  const boolSettingsOff = db.prepare(
    'SELECT shuffle, loop_playlist FROM playlists WHERE id=?').get(boolAbsent.id);
  check('playlist settings absent checkboxes still mean off',
    /notice=/.test(r.location) && boolSettingsOff.shuffle === 0
    && boolSettingsOff.loop_playlist === 0, r.location);
  r = await post('/playlists/' + boolAbsent.id + '/settings',
    [['shuffle', '1']]);
  const boolSettingsOn = db.prepare(
    'SELECT shuffle, loop_playlist FROM playlists WHERE id=?').get(boolAbsent.id);
  check('playlist settings shuffle=1 stored, loop stays off',
    /notice=/.test(r.location) && boolSettingsOn.shuffle === 1
    && boolSettingsOn.loop_playlist === 0, r.location);
  // Stream/schedule booleans of the same class.
  const streamBool = (name, extra) => post('/streams', [
    ['name', name], ['video_id', V1], ['platform', 'custom'],
    ['rtmp_url', 'rtmp://host.example/live'],
    ['stream_key', 'key-bool-' + name], ...extra,
  ]);
  r = await streamBool('Loop False Stream', [['loop_video', 'false']]);
  check("stream create loop_video=false stores 0",
    /notice=/.test(r.location)
    && streamByName('Loop False Stream').loop_video === 0, r.location);
  r = await streamBool('Loop Banana Stream', [['loop_video', 'banana']]);
  check('stream create loop_video=banana rejected, no stream',
    /error=/.test(r.location) && !streamByName('Loop Banana Stream'), r.location);
  r = await streamBool('ReEncode Banana Stream', [['re_encode', 'banana']]);
  check('stream create re_encode=banana rejected, no stream',
    /error=/.test(r.location) && !streamByName('ReEncode Banana Stream'),
    r.location);
  r = await streamBool('Schedule Banana Stream', [['schedule_enabled', 'banana']]);
  check('stream create schedule_enabled=banana rejected, no stream',
    /error=/.test(r.location) && !streamByName('Schedule Banana Stream'),
    r.location);
  r = await streamBool('StartNow Banana Stream', [['start_now', 'banana']]);
  check('stream create start_now=banana rejected, no stream',
    /error=/.test(r.location) && !streamByName('StartNow Banana Stream'),
    r.location);
  const loopStream = streamByName('Loop False Stream');
  r = await post('/streams/' + loopStream.id + '/edit', [
    ['name', 'Loop False Stream'], ['video_id', V1], ['platform', 'custom'],
    ['rtmp_url', 'rtmp://host.example/live'], ['loop_video', 'banana'],
  ]);
  check('stream edit loop_video=banana rejected, value unchanged',
    /error=/.test(r.location)
    && db.prepare('SELECT loop_video FROM streams WHERE id=?')
      .get(loopStream.id).loop_video === 0, r.location);
  schedBefore = allSchedCount();
  r = await post('/schedules', [
    ['name', 'Jadwal Loop False'], ['video_id', V1],
    ['stream_key', 'key-sched-loop'], ['loop_video', 'false'],
    ['schedule_type', 'once'], ['start_at', '2099-06-01T10:00'],
  ]);
  check("schedule create loop_video=false stores stream loop 0",
    /notice=/.test(r.location)
    && streamByName('Jadwal Loop False').loop_video === 0, r.location);
  r = await post('/schedules', [
    ['name', 'Jadwal Loop Banana'], ['video_id', V1],
    ['stream_key', 'key-sched-loop2'], ['loop_video', 'banana'],
    ['schedule_type', 'once'], ['start_at', '2099-06-02T10:00'],
  ]);
  check('schedule create loop_video=banana rejected, nothing stored',
    /error=/.test(r.location) && !streamByName('Jadwal Loop Banana')
    && allSchedCount() === schedBefore + 1, r.location);
  r = await post('/schedules', [
    ['name', 'Jadwal AutoYt Banana'], ['video_id', V1],
    ['stream_key', 'key-sched-yt'], ['auto_youtube_event', 'banana'],
    ['schedule_type', 'once'], ['start_at', '2099-06-03T10:00'],
  ]);
  check('schedule create auto_youtube_event=banana rejected, nothing stored',
    /error=/.test(r.location) && !streamByName('Jadwal AutoYt Banana')
    && allSchedCount() === schedBefore + 1, r.location);

  console.log('\n[21] Path id junk (1e3 etc) never touches row id 1000');
  // Real rows with id 1000 in every table a junk path could map to.
  db.prepare("INSERT INTO playlists (id, name, type) VALUES (1000, 'Grup Seribu', 'title')").run();
  db.prepare("INSERT INTO audio_tracks (id, title, filename, status) VALUES (1000, 'Aud Seribu', 'a1000.mp3', 'uploaded')").run();
  db.prepare(`INSERT INTO streams (id, name, video_id, platform, rtmp_url,
      stream_key, loop_video, re_encode, status)
    VALUES (1000, 'Stream Seribu', ?, 'custom', 'rtmp://host.example/live',
      'key-seribu', 0, 1, 'idle')`).run(V1);
  db.prepare(`INSERT INTO schedules (id, stream_id, start_at, stop_at, status,
      schedule_type, daily_time_start, daily_time_stop, mode_duration, paused)
    VALUES (1000, 1000, '2099-01-01T03:00:00.000Z', '2099-01-01T05:00:00.000Z',
      'cancelled', 'daily', '10:00', '12:00', 'fixed', 1)`).run();
  db.prepare('INSERT INTO playlist_items (id, playlist_id, video_id, position) VALUES (1000, ?, ?, 99)')
    .run(PLV, V3);
  db.prepare('INSERT INTO playlist_thumbnail_items (id, playlist_id, image_id, position) VALUES (1000, ?, ?, 99)')
    .run(THUMB, IMG);
  db.prepare("INSERT INTO stream_history (id, stream_name) VALUES (1000, 'Hist Seribu')").run();
  db.prepare("INSERT INTO youtube_templates (id, title) VALUES (1000, 'Template Seribu')").run();
  db.prepare("INSERT INTO youtube_accounts (id, channel_id, refresh_token) VALUES (1000, 'UC_SERIBU', 'tok')").run();
  db.prepare("INSERT INTO users (id, username, password_hash) VALUES (1000, 'user1000', 'x')").run();
  const junkPaths = [
    '/playlists/1e3/delete', '/playlists/1.5/delete', '/playlists/-5/delete',
    '/playlists/+5/delete', '/playlists/0x10/delete', '/playlists/%205/delete',
    '/playlists/5%20/delete', '/playlists/1e3/settings',
    '/playlists/' + BULK + '/titles/1e3/delete',
    '/playlists/' + THUMB + '/thumbnails/1e3/delete',
    '/playlists/' + PLV + '/remove-item/1e3',
    '/playlists/' + PLV + '/move-up/1e3',
    '/streams/1e3/delete', '/streams/1e3/stop', '/streams/1e3/schedule',
    '/streams/1e3/start', '/playlists/1e3/titles', '/playlists/1e3/add-video',
    '/schedules/1e3/delete', '/schedules/1e3/toggle',
    '/schedules/1e3/cancel', '/schedules/1e3/duplicate',
    '/videos/1e3/delete', '/audio/1e3/delete', '/images/1e3/delete',
    '/history/1e3/delete', '/youtube/templates/1e3/delete',
    '/youtube/validate/1e3', '/youtube/upload/1e3', '/users/1e3/delete',
  ];
  let junkAllError = true;
  for (const path of junkPaths) {
    const jr = await post(path, [['name', 'Diubah Junk'], ['title', 'Diubah Junk'],
      ['start_at', '2099-08-01T10:00']]);
    if (!/error=/.test(jr.location)) {
      junkAllError = false;
      console.log('    junk path not error: ' + path + ' -> ' + jr.status + ' ' + jr.location);
    }
  }
  check('every junk path id (1e3/1.5/-5/+5/0x10/spaces) is an error',
    junkAllError);
  r = await post('/playlists/' + BULK + '/titles/1e3/edit',
    [['title', 'Judul Diubah Junk']]);
  check('title edit via 1e3 rejected', /error=/.test(r.location), r.location);
  r = await post('/streams/1e3/edit', [
    ['name', 'Stream Diubah Junk'], ['video_id', V1], ['platform', 'custom'],
    ['rtmp_url', 'rtmp://host.example/live'],
  ]);
  check('stream edit via 1e3 rejected', /error=/.test(r.location), r.location);
  r = await post('/schedules/1e3/edit', [
    ['schedule_type', 'daily'], ['daily_time_start', '13:00'],
    ['daily_time_stop', '15:00'], ['mode_duration', 'fixed'],
  ]);
  check('schedule edit via 1e3 rejected', /error=/.test(r.location), r.location);
  r = await post('/youtube/disconnect', [['id', '1e3']]);
  check('youtube disconnect body id=1e3 rejected', /error=/.test(r.location), r.location);
  j = await postJson('/playlists/1e3/sync', { video_ids: [V1] });
  check('playlist sync via 1e3 is 404', j.status === 404, j.text);
  let g = await get('/playlists/1e3/state.json');
  check('playlist state.json via 1e3 is 404', g.status === 404, String(g.status));
  g = await get('/playlists/1e3/titles/export');
  check('title export via 1e3 is 404 (group 1000 not exported)',
    g.status === 404, String(g.status));
  g = await get('/streams/1e3/log');
  check('stream log via 1e3 is 404', g.status === 404, String(g.status));
  g = await get('/playlists?type=title&group_id=1e3');
  check('group_id=1e3 query does not select group 1000',
    g.status === 200 && !g.text.includes('/playlists/1000/titles/'),
    String(g.status));
  const row1000 = (table) => db.prepare('SELECT * FROM ' + table + ' WHERE id=1000').get();
  check('all id-1000 rows intact and unchanged after junk paths',
    row1000('playlists').name === 'Grup Seribu'
    && row1000('streams').name === 'Stream Seribu'
    && row1000('streams').status === 'idle'
    && row1000('schedules').paused === 1
    && row1000('schedules').daily_time_start === '10:00'
    && !!row1000('videos') && !!row1000('audio_tracks') && !!row1000('images')
    && !!row1000('playlist_items') && !!row1000('playlist_thumbnail_items')
    && !!row1000('stream_history') && !!row1000('youtube_templates')
    && !!row1000('youtube_accounts') && !!row1000('users')
    && titleRows(BULK).map((x) => x.title).includes('Judul Seribu'));
  // Valid ids still work: stop, resume, pause, delete.
  r = await post('/streams/1000/stop', []);
  check('stop valid stream id still works', /notice=/.test(r.location), r.location);
  r = await post('/schedules/1000/toggle', []);
  check('resume valid schedule id still works',
    /notice=/.test(r.location) && row1000('schedules').paused === 0, r.location);
  r = await post('/schedules/1000/toggle', [['shuffle', 'banana']]);
  check('pause with junk fields still allowed (safe action)',
    /notice=/.test(r.location) && row1000('schedules').paused === 1, r.location);
  const dispPl = mkPlaylist('PL Sekali Pakai', 'video');
  r = await post('/playlists/' + dispPl + '/delete', []);
  check('delete valid playlist id still works',
    /notice=/.test(r.location) && !db.prepare('SELECT id FROM playlists WHERE id=?').get(dispPl),
    r.location);

  console.log('\n[22] Posted junk/ghost fields are never swallowed');
  schedBefore = allSchedCount();
  const schedExistingJunk = [
    ['video_id ghost', [['video_id', 99999]]],
    ['shuffle banana', [['shuffle', 'banana']]],
    ['loop_playlist banana', [['loop_playlist', 'banana']]],
    ['loop_video banana', [['loop_video', 'banana']]],
    ['auto_youtube_event banana', [['auto_youtube_event', 'banana']]],
    ['reuse_stream_id ghost', [['reuse_stream_id', 99999]]],
    ['platform banana', [['platform', 'banana']]],
    ['privacy banana', [['privacy', 'banana']]],
    ['asset_rotation_mode banana', [['asset_rotation_mode', 'banana']]],
    ['youtube_category banana', [['youtube_category', 'banana']]],
    ['is_ai_content banana', [['is_ai_content', 'banana']]],
    ['playlist_mode banana', [['playlist_mode', 'banana']]],
    ['playlist_mode object', [['playlist_mode[x]', 'acak']]],
    ['playlist_mode repeated', [['playlist_mode', 'acak'], ['playlist_mode', 'banana']]],
    ['schedule_type object', [['schedule_type[x]', 'once']]],
  ];
  let day = 1;
  for (const [label, extra] of schedExistingJunk) {
    r = await post('/schedules', [
      ['stream_id', VALID], ['schedule_type', 'once'],
      ['start_at', '2099-09-' + String(day++).padStart(2, '0') + 'T10:00'],
      ...extra,
    ]);
    check('schedule create (existing) ' + label + ' rejected, nothing stored',
      /error=/.test(r.location) && allSchedCount() === schedBefore, r.location);
  }
  // Schedule edit/duplicate/resume with junk fields not applied.
  const junkSchedId = Number(db.prepare(`INSERT INTO schedules
      (stream_id, start_at, stop_at, status, schedule_type,
       daily_time_start, daily_time_stop, mode_duration, paused)
    VALUES (?, '2099-01-01T03:00:00.000Z', '2099-01-01T05:00:00.000Z',
      'cancelled', 'daily', '10:00', '12:00', 'fixed', 1)`).run(1000).lastInsertRowid);
  const junkEditTiming = [
    ['schedule_type', 'daily'], ['daily_time_start', '13:00'],
    ['daily_time_stop', '15:00'], ['mode_duration', 'fixed'],
  ];
  for (const [label, extra] of [
    ['audio_id ghost', [['audio_id', 99999]]],
    ['video_id ghost', [['video_id', 99999]]],
    ['loop_video banana', [['loop_video', 'banana']]],
    ['auto_youtube_event banana', [['auto_youtube_event', 'banana']]],
    ['shuffle banana', [['shuffle', 'banana']]],
    ['playlist_mode object', [['playlist_mode[x]', 'acak']]],
  ]) {
    r = await post('/schedules/' + junkSchedId + '/edit', [...junkEditTiming, ...extra]);
    check('schedule edit ' + label + ' rejected, timing unchanged',
      /error=/.test(r.location)
      && db.prepare('SELECT daily_time_start FROM schedules WHERE id=?')
        .get(junkSchedId).daily_time_start === '10:00', r.location);
  }
  const junkStreamsBeforeDup = allStreamCount();
  for (const [label, extra] of [
    ['audio_id ghost', [['audio_id', 99999]]],
    ['loop_video banana', [['loop_video', 'banana']]],
    ['shuffle banana', [['shuffle', 'banana']]],
  ]) {
    r = await post('/schedules/' + junkSchedId + '/duplicate', extra);
    check('schedule duplicate ' + label + ' rejected, no copy',
      /error=/.test(r.location) && allStreamCount() === junkStreamsBeforeDup,
      r.location);
  }
  for (const [label, extra] of [
    ['audio_id ghost', [['audio_id', 99999]]],
    ['loop_video banana', [['loop_video', 'banana']]],
  ]) {
    r = await post('/schedules/' + junkSchedId + '/toggle', extra);
    check('schedule resume ' + label + ' rejected, stays paused',
      /error=/.test(r.location)
      && db.prepare('SELECT paused FROM schedules WHERE id=?')
        .get(junkSchedId).paused === 1, r.location);
  }
  r = await post('/schedules/' + junkSchedId + '/toggle', []);
  check('schedule resume clean still works',
    /notice=/.test(r.location)
    && db.prepare('SELECT paused FROM schedules WHERE id=?')
      .get(junkSchedId).paused === 0, r.location);
  r = await post('/schedules/' + junkSchedId + '/toggle',
    [['audio_id', 99999], ['shuffle', 'banana']]);
  check('schedule pause with junk fields still allowed',
    /notice=/.test(r.location)
    && db.prepare('SELECT paused FROM schedules WHERE id=?')
      .get(junkSchedId).paused === 1, r.location);
  // Stream create/edit/start junk fields.
  for (const [label, extra] of [
    ['shuffle banana', [['shuffle', 'banana']]],
    ['loop_playlist banana', [['loop_playlist', 'banana']]],
    ['playlist_mode object', [['playlist_mode[x]', 'acak']]],
    ['playlist_mode repeated', [['playlist_mode', 'acak'], ['playlist_mode', 'banana']]],
    ['platform repeated', [['platform', 'custom'], ['platform', 'youtube']]],
    ['audio_mode banana', [['audio_mode', 'banana']]],
    ['privacy banana', [['privacy', 'banana']]],
    ['video_id ghost', [['video_id', 99999]]],
  ]) {
    const nm = 'Stream Junk ' + label;
    r = await post('/streams', [
      ['name', nm], ['video_id', V1], ['platform', 'custom'],
      ['rtmp_url', 'rtmp://host.example/live'],
      ['stream_key', 'key-junk-' + label], ...extra,
    ]);
    check('stream create ' + label + ' rejected, no stream',
      /error=/.test(r.location) && !streamByName(nm), r.location);
  }
  r = await post('/streams', [
    ['name', 'Stream Mode Kosong'], ['playlist_id', PLV],
    ['playlist_mode', ''], ['platform', 'custom'],
    ['rtmp_url', 'rtmp://host.example/live'], ['stream_key', 'key-mode-kosong'],
  ]);
  check('stream create empty playlist_mode keeps default (null mode)',
    /notice=/.test(r.location)
    && streamByName('Stream Mode Kosong').playlist_shuffle === null, r.location);
  for (const [label, extra] of [
    ['reuse_stream_id ghost', [['reuse_stream_id', 99999]]],
    ['start_now banana', [['start_now', 'banana']]],
    ['shuffle banana', [['shuffle', 'banana']]],
    ['loop_playlist banana', [['loop_playlist', 'banana']]],
    ['playlist_mode object', [['playlist_mode[x]', 'acak']]],
  ]) {
    r = await post('/streams/' + loopStream.id + '/edit', [
      ['name', 'Nama Diubah Junk'], ['video_id', V1], ['platform', 'custom'],
      ['rtmp_url', 'rtmp://host.example/live'], ...extra,
    ]);
    check('stream edit ' + label + ' rejected, name unchanged',
      /error=/.test(r.location)
      && db.prepare('SELECT name FROM streams WHERE id=?')
        .get(loopStream.id).name === 'Loop False Stream', r.location);
  }
  r = await post('/streams/' + loopStream.id + '/start', [['shuffle', 'banana']]);
  check('stream start shuffle=banana rejected, not running',
    /error=/.test(r.location)
    && db.prepare('SELECT status FROM streams WHERE id=?')
      .get(loopStream.id).status !== 'running', r.location);

  console.log('\n[23] Enum fields: one whitelist value exactly');
  const plBeforeEnum = plCount();
  r = await post('/playlists', [['name', 'Tipe Objek'], ['type[x]', 'title']]);
  check('playlist create type[x]=title rejected, not created as video',
    /error=/.test(r.location) && !plByName('Tipe Objek')
    && plCount() === plBeforeEnum, r.location);
  r = await post('/playlists',
    [['name', 'Tipe Berulang'], ['type', 'title'], ['type', 'video']]);
  check('playlist create repeated type rejected, first does not win',
    /error=/.test(r.location) && !plByName('Tipe Berulang'), r.location);
  r = await post('/playlists', [['name', 'Tipe Kosong'], ['type', '']]);
  check('playlist create empty type keeps video default',
    /notice=/.test(r.location) && plByName('Tipe Kosong').type === 'video',
    r.location);
  r = await post('/playlists/' + PLV + '/settings',
    [['type[x]', 'video'], ['loop_playlist', '1'], ['shuffle', '0']]);
  check('playlist settings type[x]=video rejected, not ignored',
    /error=/.test(r.location), r.location);
  r = await post('/playlists/' + PLV + '/settings',
    [['type', 'video'], ['type', 'title'], ['loop_playlist', '1'], ['shuffle', '0']]);
  check('playlist settings repeated type rejected', /error=/.test(r.location),
    r.location);
  r = await post('/playlists/' + PLV + '/settings',
    [['type', 'video'], ['loop_playlist', '1'], ['shuffle', '0']]);
  check('playlist settings same type repeated still works',
    /notice=/.test(r.location), r.location);
  j = await postJson('/playlists/' + PLV + '/edit',
    { name: 'PL Video', type: { x: 'video' } });
  check('playlist edit JSON type object rejected', j.status === 400, j.text);
  r = await post('/schedules/' + junkSchedId + '/edit',
    [...junkEditTiming.slice(0, 3), ['mode_duration', 'banana']]);
  check('schedule edit mode_duration=banana rejected',
    /error=/.test(r.location), r.location);

  console.log('\n[24] Ghost ids get errors, not success notices');
  r = await post('/playlists/' + BULK + '/titles/99999/edit',
    [['title', 'Judul Hantu']]);
  check('edit ghost title is an error', /error=/.test(r.location), r.location);
  r = await post('/playlists/' + BULK + '/titles/99999/delete', []);
  check('delete ghost title is an error', /error=/.test(r.location), r.location);
  r = await post('/playlists/' + THUMB + '/thumbnails/99999/delete', []);
  check('delete ghost thumbnail is an error', /error=/.test(r.location), r.location);
  r = await post('/playlists/' + PLV + '/remove-item/99999', []);
  check('remove ghost item is an error', /error=/.test(r.location), r.location);
  r = await post('/playlists/' + PLV + '/move-up/99999', []);
  check('move ghost item is an error', /error=/.test(r.location), r.location);
  r = await post('/playlists/' + BULK + '/titles/bulk-delete',
    [['item_ids', '99999']]);
  check('bulk-delete only ghost ids is an error',
    /error=/.test(r.location), r.location);
  r = await post('/streams/99999/delete', []);
  check('delete ghost stream is an error', /error=/.test(r.location), r.location);
  r = await post('/streams/99999/stop', []);
  check('stop ghost stream is an error', /error=/.test(r.location), r.location);
  g = await get('/streams/99999/log');
  check('log ghost stream is 404', g.status === 404, String(g.status));
  r = await post('/playlists/99999/delete', []);
  check('delete ghost playlist is an error', /error=/.test(r.location), r.location);
  r = await post('/schedules/99999/delete', []);
  check('delete ghost schedule is an error', /error=/.test(r.location), r.location);
  r = await post('/history/99999/delete', []);
  check('delete ghost history entry is an error', /error=/.test(r.location),
    r.location);
  r = await post('/youtube/templates/99999/delete', []);
  check('delete ghost template is an error', /error=/.test(r.location), r.location);
  r = await post('/videos/folders/99999/delete-videos', []);
  check('delete-videos ghost folder is an error', /error=/.test(r.location),
    r.location);

  console.log('\n[25] Round 5: bulk ids strict, id 1000 survives 1e3');
  const audio1000 = () => !!db.prepare('SELECT id FROM audio_tracks WHERE id=1000').get();
  const image1000 = () => !!db.prepare('SELECT id FROM images WHERE id=1000').get();
  check('fixtures audio/image 1000 exist', audio1000() && image1000());
  r = await post('/audio/bulk-delete', [['ids', '1e3']]);
  check("audio bulk-delete ids=1e3 rejected, audio 1000 intact",
    /error=/.test(r.location) && audio1000(), r.location);
  r = await post('/audio/bulk-delete', [['ids', A2], ['ids', 'banana']]);
  check('audio bulk-delete junk token rejects whole list, valid id intact',
    /error=/.test(r.location)
    && !!db.prepare('SELECT id FROM audio_tracks WHERE id=?').get(A2), r.location);
  r = await post('/audio/bulk-normalize', [['ids', '1e3']]);
  check("audio bulk-normalize ids=1e3 rejected, audio 1000 untouched",
    /error=/.test(r.location) && audio1000()
    && db.prepare('SELECT status FROM audio_tracks WHERE id=1000').get().status === 'uploaded',
    r.location);
  r = await post('/images/bulk-delete', [['ids', '1e3']]);
  check("images bulk-delete ids=1e3 rejected, image 1000 intact",
    /error=/.test(r.location) && image1000(), r.location);
  r = await post('/audio/bulk-delete', [['ids', '99999']]);
  check('audio bulk-delete all-ghost is error, not 0-success',
    /error=/.test(r.location), r.location);
  r = await post('/images/bulk-delete', [['ids', '99999']]);
  check('images bulk-delete all-ghost is error, not 0-success',
    /error=/.test(r.location), r.location);
  r = await post('/audio/bulk-normalize', [['ids', '99999']]);
  check('audio bulk-normalize all-ghost is error, not success notice',
    /error=/.test(r.location), r.location);
  r = await post('/audio/99999/cancel', []);
  check('audio cancel ghost track is error',
    /error=/.test(r.location), r.location);
  r = await post('/audio/' + A1 + '/cancel', []);
  check('audio cancel existing track without job stays idempotent notice',
    /notice=/.test(r.location), r.location);

  console.log('\n[26] Round 5: playlist refs + list fields on every playlist POST');
  const plNameBefore = db.prepare('SELECT name, shuffle FROM playlists WHERE id=?').get(PLV);
  r = await post('/playlists/' + PLV + '/settings',
    [['name', 'Nama Junk Ref'], ['title_playlist_id', '99999'],
     ['loop_playlist', '1'], ['shuffle', '0']]);
  check('settings + ghost title_playlist_id rejected, name unchanged',
    /error=/.test(r.location)
    && db.prepare('SELECT name FROM playlists WHERE id=?').get(PLV).name === plNameBefore.name,
    r.location);
  r = await post('/playlists/' + PLV + '/settings',
    [['video_ids', '1e3'], ['loop_playlist', '1'], ['shuffle', '0']]);
  check('settings + video_ids=1e3 rejected', /error=/.test(r.location), r.location);
  r = await post('/playlists/' + PLV + '/settings',
    [['video_ids', '99999'], ['loop_playlist', '1'], ['shuffle', '0']]);
  check('settings + ghost video_ids rejected', /error=/.test(r.location), r.location);
  r = await post('/playlists',
    [['name', 'Create Junk Ref'], ['type', 'video'], ['playlist_id', '99999']]);
  check('create + ghost playlist_id rejected, nothing created',
    /error=/.test(r.location) && !plByName('Create Junk Ref'), r.location);
  r = await post('/playlists',
    [['name', 'Create Junk Rotation'], ['type', 'title'],
     ['rotation_title_playlist_id', 'banana']]);
  check('create + junk rotation id rejected, nothing created',
    /error=/.test(r.location) && !plByName('Create Junk Rotation'), r.location);
  const delPl = mkPlaylist('Grup Hapus Junk', 'title');
  r = await post('/playlists/' + delPl + '/delete',
    [['rotation_thumbnail_playlist_id', 'banana']]);
  check('playlist delete + junk rotation rejected, playlist intact',
    /error=/.test(r.location) && !!plByName('Grup Hapus Junk'), r.location);
  r = await post('/playlists/' + delPl + '/delete', []);
  check('playlist delete clean still works',
    /notice=/.test(r.location) && !plByName('Grup Hapus Junk'), r.location);
  const titlesBeforeR5 = titleRows(TITLE).length;
  r = await post('/playlists/' + TITLE + '/titles',
    [['title', 'Judul Junk List'], ['item_ids', '1e3'], ['folder_id', '99999']]);
  check('add title + item_ids=1e3 & ghost folder_id rejected, no title',
    /error=/.test(r.location) && titleRows(TITLE).length === titlesBeforeR5,
    r.location);
  r = await post('/playlists/' + TITLE + '/titles',
    [['title', 'Judul Folder Hantu'], ['folder_id', '99999']]);
  check('add title + ghost folder_id alone rejected',
    /error=/.test(r.location) && titleRows(TITLE).length === titlesBeforeR5,
    r.location);
  r = await post('/playlists/' + PLV + '/add-video',
    [['video_id', V2], ['thumbnail_playlist_id', '99999']]);
  check('add-video + ghost thumbnail group rejected',
    /error=/.test(r.location), r.location);
  j = await postJson('/playlists/' + PLV + '/sync',
    { video_ids: [V1], title_playlist_id: 99999 });
  check('sync + ghost title group rejected', j.status === 400, j.text);
  j = await postJson('/playlists/' + PLV + '/edit',
    { name: 'PL Video', audio_ids: ['1e3'] });
  check('edit + audio_ids junk token rejected', j.status === 400, j.text);

  console.log('\n[27] Round 5: stream/schedule delete validates refs, stop/cancel stay safe');
  const delStreamId = Number(db.prepare(`INSERT INTO streams
    (name, video_id, platform, rtmp_url, stream_key)
    VALUES ('Stream Hapus Junk', ?, 'custom', 'rtmp://host.example/live', 'k')`)
    .run(V1).lastInsertRowid);
  r = await post('/streams/' + delStreamId + '/delete',
    [['rotation_title_playlist_id', 'banana']]);
  check('stream delete + junk rotation rejected, stream intact',
    /error=/.test(r.location)
    && !!db.prepare('SELECT id FROM streams WHERE id=?').get(delStreamId),
    r.location);
  r = await post('/streams/' + delStreamId + '/delete',
    [['video_ids', '1e3']]);
  check('stream delete + video_ids=1e3 rejected, stream intact',
    /error=/.test(r.location)
    && !!db.prepare('SELECT id FROM streams WHERE id=?').get(delStreamId),
    r.location);
  r = await post('/streams/' + delStreamId + '/stop',
    [['rotation_title_playlist_id', 'banana'], ['shuffle', 'banana']]);
  check('stream stop with junk fields still allowed (safe action)',
    /notice=/.test(r.location), r.location);
  r = await post('/streams/' + delStreamId + '/delete', []);
  check('stream delete clean still works',
    /notice=/.test(r.location)
    && !db.prepare('SELECT id FROM streams WHERE id=?').get(delStreamId),
    r.location);
  const delSchedStream = Number(db.prepare(`INSERT INTO streams
    (name, video_id, platform, rtmp_url, stream_key)
    VALUES ('Stream Jadwal Hapus', ?, 'custom', 'rtmp://host.example/live', 'k')`)
    .run(V1).lastInsertRowid);
  const delSchedId = Number(db.prepare(`INSERT INTO schedules
    (stream_id, start_at, stop_at, status, schedule_type, paused)
    VALUES (?, '2099-01-01T03:00:00.000Z', '2099-01-01T05:00:00.000Z',
            'cancelled', 'once', 1)`).run(delSchedStream).lastInsertRowid);
  r = await post('/schedules/' + delSchedId + '/delete',
    [['title_playlist_id', '99999']]);
  check('schedule delete + ghost title group rejected, schedule intact',
    /error=/.test(r.location)
    && !!db.prepare('SELECT id FROM schedules WHERE id=?').get(delSchedId),
    r.location);
  r = await post('/schedules/' + delSchedId + '/cancel',
    [['title_playlist_id', '99999'], ['shuffle', 'banana']]);
  check('schedule cancel with junk fields still allowed (safe action)',
    /notice=/.test(r.location), r.location);
  r = await post('/schedules/' + delSchedId + '/delete', []);
  check('schedule delete clean still works',
    /notice=/.test(r.location)
    && !db.prepare('SELECT id FROM schedules WHERE id=?').get(delSchedId),
    r.location);

  console.log('\n[28] Round 5: thumbnails/upload field check runs after multer');
  // Disk guard is not under test here; the /tmp worktree tmpfs is
  // smaller than its 1 GB buffer and would mask the field check.
  const diskCheck = require(path.join(ROOT, 'src', 'diskCheck'));
  const realEnsureSpace = diskCheck.ensureSpace;
  diskCheck.ensureSpace = () => {};
  const thumbItemsBefore = db.prepare(
    'SELECT COUNT(*) c FROM playlist_thumbnail_items WHERE playlist_id=?')
    .get(THUMB).c;
  const imagesBefore = db.prepare('SELECT COUNT(*) c FROM images').get().c;
  // Minimal valid 1x1 PNG.
  const png = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489'
    + '0000000a49444154789c6360000000020001e221bc330000000049454e44ae426082',
    'hex');
  const uploadThumb = async (extra) => {
    const fd = new FormData();
    fd.append('file', new Blob([png], { type: 'image/png' }), 'r5-thumb.png');
    for (const [k, v] of extra) fd.append(k, v);
    const resp = await fetch(base + '/playlists/' + THUMB + '/thumbnails/upload', {
      method: 'POST', redirect: 'manual',
      headers: { cookie, 'x-csrf-token': csrfToken }, body: fd,
    });
    await resp.text();
    return { status: resp.status, location: resp.headers.get('location') || '' };
  };
  r = await uploadThumb([['title_playlist_id', '99999']]);
  check('thumbnails/upload + ghost title group rejected, nothing stored',
    /error=/.test(r.location)
    && decodeURIComponent(r.location).includes('Grup judul')
    && db.prepare('SELECT COUNT(*) c FROM images').get().c === imagesBefore
    && db.prepare('SELECT COUNT(*) c FROM playlist_thumbnail_items WHERE playlist_id=?')
      .get(THUMB).c === thumbItemsBefore, r.location);
  r = await uploadThumb([['video_ids', '1e3']]);
  check('thumbnails/upload + video_ids=1e3 rejected, nothing stored',
    /error=/.test(r.location)
    && decodeURIComponent(r.location).includes('Daftar Video tidak valid')
    && db.prepare('SELECT COUNT(*) c FROM images').get().c === imagesBefore,
    r.location);
  r = await uploadThumb([]);
  check('thumbnails/upload clean still works',
    /notice=/.test(r.location)
    && db.prepare('SELECT COUNT(*) c FROM playlist_thumbnail_items WHERE playlist_id=?')
      .get(THUMB).c === thumbItemsBefore + 1, r.location);
  diskCheck.ensureSpace = realEnsureSpace;

  console.log('\n[29] Round 5: repeat_days + numeric form fields strict');
  const schedTiming = [
    ['schedule_type', 'days'], ['daily_time_start', '10:00'],
    ['mode_duration', 'fixed'], ['daily_time_stop', '12:00'],
  ];
  for (const [label, days] of [
    ['junk token', '1,banana,7'], ['out of range', '1,7'],
    ['repeated day', '1,1'], ['empty token', '1,,2'],
  ]) {
    r = await post('/schedules/' + junkSchedId + '/edit',
      [...schedTiming, ['repeat_days', days]]);
    check('schedule edit repeat_days ' + label + ' rejected',
      /error=/.test(r.location), r.location);
  }
  r = await post('/schedules/' + junkSchedId + '/edit',
    [...schedTiming, ['repeat_days', '1,3,5']]);
  check('schedule edit repeat_days valid stored exactly',
    /notice=/.test(r.location)
    && db.prepare('SELECT repeat_days FROM schedules WHERE id=?')
      .get(junkSchedId).repeat_days === '1,3,5', r.location);
  for (const [label, extra] of [
    ['audio_volume banana', [['audio_volume', 'banana']]],
    ['audio_volume out of range', [['audio_volume', '99']]],
    ['audio_volume exponent', [['audio_volume', '1e1']]],
    ['video_bitrate banana', [['video_bitrate', 'banana']]],
    ['keyframe_interval banana', [['keyframe_interval', 'banana']]],
    ['keyframe_interval out of range', [['keyframe_interval', '99']]],
    ['keyframe_interval decimal', [['keyframe_interval', '2.5']]],
    ['duration_hours banana', [['duration_hours', 'banana']]],
  ]) {
    const nm = 'Stream Numerik ' + label;
    r = await post('/streams', [
      ['name', nm], ['video_id', V1], ['platform', 'custom'],
      ['rtmp_url', 'rtmp://host.example/live'],
      ['stream_key', 'key-num-' + label], ...extra,
    ]);
    check('stream create ' + label + ' rejected, no stream',
      /error=/.test(r.location) && !streamByName(nm), r.location);
  }
  r = await post('/streams', [
    ['name', 'Stream Numerik Valid'], ['video_id', V1], ['platform', 'custom'],
    ['rtmp_url', 'rtmp://host.example/live'], ['stream_key', 'key-num-valid'],
    ['audio_volume', '0.5'], ['video_bitrate', '6000k'],
    ['keyframe_interval', '4'],
  ]);
  const numStream = streamByName('Stream Numerik Valid');
  check('stream create valid numerics stored exactly',
    /notice=/.test(r.location) && numStream
    && String(numStream.audio_volume) === '0.5'
    && numStream.video_bitrate === '6000k'
    && numStream.keyframe_interval === 4, r.location);
  r = await post('/streams/' + numStream.id + '/edit', [
    ['name', 'Stream Numerik Valid'], ['video_id', V1], ['platform', 'custom'],
    ['rtmp_url', 'rtmp://host.example/live'], ['audio_volume', 'banana'],
  ]);
  check('stream edit audio_volume=banana rejected, value unchanged',
    /error=/.test(r.location)
    && String(db.prepare('SELECT audio_volume FROM streams WHERE id=?')
      .get(numStream.id).audio_volume) === '0.5', r.location);
  r = await post('/schedules', [
    ['stream_id', numStream.id], ['schedule_type', 'daily'],
    ['daily_time_start', '08:00'], ['mode_duration', 'duration'],
    ['duration_hours', 'banana'],
  ]);
  check('schedule create duration_hours=banana rejected',
    /error=/.test(r.location), r.location);
  r = await post('/schedules', [
    ['name', 'Jadwal Volume Junk'], ['video_id', V1], ['platform', 'custom'],
    ['rtmp_url', 'rtmp://host.example/live'], ['stream_key', 'key-sched-vol'],
    ['audio_volume', 'banana'], ['schedule_type', 'daily'],
    ['daily_time_start', '09:00'], ['mode_duration', 'fixed'],
    ['daily_time_stop', '10:00'],
  ]);
  check('schedule create (new stream) audio_volume=banana rejected',
    /error=/.test(r.location) && !streamByName('Jadwal Volume Junk'),
    r.location);

  console.log('\n[30] Round 5: move edges + YouTube disconnect body id');
  const movePl = mkPlaylist('PL Move Edge', 'video');
  const insItem = db.prepare(
    'INSERT INTO playlist_items (playlist_id, video_id, position) VALUES (?, ?, ?)');
  const itemA = Number(insItem.run(movePl, V1, 1).lastInsertRowid);
  const itemB = Number(insItem.run(movePl, V2, 2).lastInsertRowid);
  r = await post('/playlists/' + movePl + '/move-up/' + itemA, []);
  check('move-up first item is explicit error, order unchanged',
    /error=/.test(r.location) && eq(itemIds(movePl), [V1, V2]), r.location);
  r = await post('/playlists/' + movePl + '/move-down/' + itemB, []);
  check('move-down last item is explicit error, order unchanged',
    /error=/.test(r.location) && eq(itemIds(movePl), [V1, V2]), r.location);
  r = await post('/playlists/' + movePl + '/move-down/' + itemA, []);
  check('move-down non-last still works',
    !/error=/.test(r.location) && eq(itemIds(movePl), [V2, V1]), r.location);
  r = await post('/youtube/disconnect/99999', [['id', 'banana']]);
  check('youtube disconnect param + body id=banana rejected',
    /error=/.test(r.location), r.location);
  r = await post('/youtube/disconnect/99999', [['id', '88888']]);
  check('youtube disconnect param/body id mismatch rejected',
    /error=/.test(r.location), r.location);
  r = await post('/youtube/disconnect/99999', [['id', '99999']]);
  check('youtube disconnect ghost id matching param stays idempotent',
    /notice=/.test(r.location), r.location);
  r = await post('/youtube/disconnect', [['id', 'banana']]);
  check('youtube disconnect body id=banana rejected',
    /error=/.test(r.location), r.location);

  console.log('\n[31] Round 6: every mutating POST validates known fields');
  const mkFolder = (name, type) => Number(db.prepare(
    'INSERT INTO folders (name, type) VALUES (?, ?)').run(name, type).lastInsertRowid);
  const FVID = mkFolder('Folder Video R6', 'video');
  const FAUD = mkFolder('Folder Audio R6', 'audio');
  const FIMG = mkFolder('Folder Gambar R6', 'image');
  const audioTitle = (id) => db.prepare('SELECT title, folder_id, status FROM audio_tracks WHERE id=?').get(id);
  const a2Before = audioTitle(A2);
  r = await post('/audio/' + A2 + '/move-folder',
    [['folder_id', FAUD], ['shuffle', 'banana']]);
  check('audio move-folder + shuffle=banana rejected, folder unchanged',
    /error=/.test(r.location) && audioTitle(A2).folder_id === a2Before.folder_id, r.location);
  r = await post('/audio/folders/create',
    [['name', 'Folder Hantu R6'], ['type', 'audio'], ['video_id', '99999']]);
  check('audio folders/create + ghost video_id rejected, no folder',
    /error=/.test(r.location)
    && !db.prepare("SELECT id FROM folders WHERE name='Folder Hantu R6'").get(), r.location);
  r = await post('/audio/folders/create',
    [['name', 'Folder Audio Sah R6'], ['type', 'audio']]);
  check('audio folders/create clean (type=audio skipped) still works',
    /notice=/.test(r.location)
    && !!db.prepare("SELECT id FROM folders WHERE name='Folder Audio Sah R6' AND type='audio'").get(), r.location);
  r = await post('/audio/import-url',
    [['url', 'https://example.com/a.mp3'], ['shuffle', 'banana']]);
  check('audio import-url + shuffle=banana rejected before job start',
    /error=/.test(r.location) && decodeURIComponent(r.location).includes('shuffle'), r.location);
  r = await post('/audio/' + A2 + '/rename',
    [['title', 'Nama Junk R6'], ['title_playlist_id', '99999']]);
  check('audio rename + ghost title group rejected, title unchanged',
    /error=/.test(r.location) && audioTitle(A2).title === a2Before.title, r.location);
  r = await post('/audio/' + A2 + '/edit',
    [['title', 'Nama Junk R6'], ['folder_id', FAUD], ['shuffle', 'banana']]);
  check('audio edit + shuffle=banana rejected, row unchanged',
    /error=/.test(r.location) && audioTitle(A2).title === a2Before.title
    && audioTitle(A2).folder_id === a2Before.folder_id, r.location);
  r = await post('/audio/' + A2 + '/normalize', [['shuffle', 'banana']]);
  check('audio normalize + shuffle=banana rejected, status unchanged',
    /error=/.test(r.location) && audioTitle(A2).status === a2Before.status, r.location);
  r = await post('/audio/' + A2 + '/analyze', [['video_id', '99999']]);
  check('audio analyze + ghost video_id rejected, status unchanged',
    /error=/.test(r.location) && audioTitle(A2).status === a2Before.status, r.location);

  const imgTitle = () => db.prepare('SELECT title, folder_id FROM images WHERE id=?').get(IMG);
  const imgBefore = imgTitle();
  r = await post('/images/import-url',
    [['url', 'https://example.com/a.jpg'], ['shuffle', 'banana']]);
  check('images import-url + shuffle=banana rejected before job start',
    /error=/.test(r.location), r.location);
  r = await post('/images/' + IMG + '/rename',
    [['title', 'Gambar Junk R6'], ['video_id', '99999']]);
  check('images rename + ghost video_id rejected, title unchanged',
    /error=/.test(r.location) && imgTitle().title === imgBefore.title, r.location);
  r = await post('/images/' + IMG + '/move-folder',
    [['folder_id', FIMG], ['shuffle', 'banana']]);
  check('images move-folder + shuffle=banana rejected, folder unchanged',
    /error=/.test(r.location) && imgTitle().folder_id === imgBefore.folder_id, r.location);
  r = await post('/images/folders/create',
    [['name', 'Folder Gambar Hantu R6'], ['type', 'image'], ['audio_id', '99999']]);
  check('images folders/create + ghost audio_id rejected, no folder',
    /error=/.test(r.location)
    && !db.prepare("SELECT id FROM folders WHERE name='Folder Gambar Hantu R6'").get(), r.location);

  const vidRow = () => db.prepare('SELECT title, folder_id FROM videos WHERE id=?').get(V2);
  const vidBefore = vidRow();
  diskCheck.ensureSpace = () => {};
  j = await postJson('/videos/chunked/init',
    { filename: 'r6.mp4', fileSize: 10, shuffle: 'banana' });
  check('videos chunked/init + shuffle=banana rejected 400',
    j.status === 400 && /shuffle/.test(j.text), j.text);
  j = await postJson('/videos/chunked/init', { filename: 'r6.mp4', fileSize: 10 });
  check('videos chunked/init clean still works',
    j.status === 200 && !!(j.json && (j.json.uploadId || j.json.id)), j.text);
  j = await postJson('/videos/chunked/tidak-ada/finalize',
    { title: 'R6', shuffle: 'banana' });
  check('videos chunked/finalize + shuffle=banana rejected before merge',
    j.status === 400 && /shuffle/.test(j.text), j.text);
  diskCheck.ensureSpace = realEnsureSpace;
  r = await post('/videos/import-url',
    [['url', 'https://example.com/a.mp4'], ['shuffle', 'banana']]);
  check('videos import-url + shuffle=banana rejected before job start',
    /error=/.test(r.location), r.location);
  r = await post('/videos/folders/create',
    [['name', 'Folder Video Hantu R6'], ['type', 'video'], ['video_id', '99999']]);
  check('videos folders/create + ghost video_id rejected, no folder',
    /error=/.test(r.location)
    && !db.prepare("SELECT id FROM folders WHERE name='Folder Video Hantu R6'").get(), r.location);
  r = await post('/videos/folders/' + FVID + '/rename',
    [['name', 'Folder Video Junk R6'], ['shuffle', 'banana']]);
  check('videos folders rename + shuffle=banana rejected, name unchanged',
    /error=/.test(r.location)
    && db.prepare('SELECT name FROM folders WHERE id=?').get(FVID).name === 'Folder Video R6', r.location);
  r = await post('/videos/' + V2 + '/move-folder',
    [['folder_id', FVID], ['shuffle', 'banana']]);
  check('videos move-folder + shuffle=banana rejected, folder unchanged',
    /error=/.test(r.location) && vidRow().folder_id === vidBefore.folder_id, r.location);
  r = await post('/videos/' + V2 + '/edit',
    [['title', 'Video Junk R6'], ['folder_id', FVID], ['video_id', '99999']]);
  check('videos edit + ghost video_id rejected, row unchanged',
    /error=/.test(r.location) && vidRow().title === vidBefore.title, r.location);

  r = await post('/youtube/validate/99999', [['shuffle', 'banana']]);
  check('youtube validate + shuffle=banana rejected by validator',
    /error=/.test(r.location) && decodeURIComponent(r.location).includes('shuffle'), r.location);
  r = await post('/youtube/uploads/99999/resume', [['shuffle', 'banana']]);
  check('youtube uploads resume + shuffle=banana rejected before resume',
    /error=/.test(r.location) && decodeURIComponent(r.location).includes('shuffle'), r.location);
  r = await post('/users/me', [['username', 'tester'], ['shuffle', 'banana']]);
  check('users/me + shuffle=banana rejected',
    /error=/.test(r.location), r.location);

  console.log('\n[32] Round 6: ownership, ghost ids/id, folder type, query fields');
  const otherUser = Number(db.prepare(
    'INSERT INTO users (username, password_hash) VALUES (?, ?)')
    .run('admin-lain', bcrypt.hashSync('secret123', 4)).lastInsertRowid);
  const ownedTitle = Number(db.prepare(
    "INSERT INTO playlists (name, type, user_id) VALUES ('Grup Admin Lain', 'title', ?)")
    .run(otherUser).lastInsertRowid);
  r = await post('/audio/bulk-delete',
    [['ids', A2], ['title_playlist_id', ownedTitle]]);
  check("audio bulk-delete + other admin's title group rejected, audio intact",
    /error=/.test(r.location) && !!audioTitle(A2), r.location);
  r = await post('/images/bulk-delete',
    [['ids', IMG], ['title_playlist_id', ownedTitle]]);
  check("images bulk-delete + other admin's title group rejected, image intact",
    /error=/.test(r.location) && !!imgTitle(), r.location);
  for (const [label, extra] of [
    ['ids ghost', [['ids', '99999']]],
    ['item_ids ghost', [['item_ids', '99999']]],
    ['id ghost', [['id', '99999']]],
  ]) {
    r = await post('/playlists/' + PLV + '/settings',
      [['loop_playlist', '1'], ['shuffle', '0'], ...extra]);
    check('playlist settings + ' + label + ' rejected', /error=/.test(r.location), r.location);
  }
  r = await post('/playlists/' + PLV + '/settings',
    [['loop_playlist', '1'], ['shuffle', '0'], ['ids', V1]]);
  check('playlist settings + real ids still allowed', /notice=/.test(r.location), r.location);
  r = await post('/audio/' + A2 + '/rename',
    [['title', a2Before.title], ['folder_id', FVID]]);
  check('audio rename + video folder (wrong type) rejected',
    /error=/.test(r.location) && decodeURIComponent(r.location).includes('bukan folder audio'), r.location);
  r = await post('/images/' + IMG + '/rename',
    [['title', imgBefore.title], ['folder_id', FAUD]]);
  check('images rename + audio folder (wrong type) rejected',
    /error=/.test(r.location) && decodeURIComponent(r.location).includes('bukan folder image'), r.location);
  r = await post('/videos/' + V2 + '/edit',
    [['title', vidBefore.title], ['folder_id', FIMG]]);
  check('videos edit + image folder (wrong type) rejected',
    /error=/.test(r.location) && decodeURIComponent(r.location).includes('bukan folder video'), r.location);
  r = await post('/audio/bulk-delete',
    [['ids', A2], ['folder_id', FVID]]);
  check('audio bulk-delete + video folder (wrong type) rejected, audio intact',
    /error=/.test(r.location) && !!audioTitle(A2), r.location);
  r = await post('/playlists/' + PLV + '/settings?shuffle=banana',
    [['loop_playlist', '1'], ['shuffle', '0']]);
  check('POST query shuffle=banana rejected', /error=/.test(r.location), r.location);
  r = await post('/playlists/' + PLV + '/settings?video_id=99999',
    [['loop_playlist', '1'], ['shuffle', '0']]);
  check('POST query ghost video_id rejected', /error=/.test(r.location), r.location);
  r = await post('/audio/' + A2 + '/rename?title_playlist_id=' + ownedTitle,
    [['title', a2Before.title]]);
  check("POST query other admin's title group rejected", /error=/.test(r.location), r.location);
  r = await post('/audio/bulk-delete?ids=99999', [['ids', A2]]);
  check('bulk-delete query ghost ids rejected (no ghost allowance in query), audio intact',
    /error=/.test(r.location) && !!audioTitle(A2), r.location);
  // Titles bulk-delete keeps its honest count for stale item_ids.
  const bulkTitleId = Number(db.prepare(
    'INSERT INTO playlist_title_items (playlist_id, title, position) VALUES (?, ?, 99)')
    .run(TITLE, 'Judul Bulk R6').lastInsertRowid);
  r = await post('/playlists/' + TITLE + '/titles/bulk-delete',
    [['item_ids', bulkTitleId], ['item_ids', '99999']]);
  check('titles bulk-delete mixed real+ghost deletes real, honest count',
    /notice=/.test(r.location) && decodeURIComponent(r.location).includes('1 judul')
    && !db.prepare('SELECT id FROM playlist_title_items WHERE id=?').get(bulkTitleId), r.location);

  console.log('\n[33] Round 6: YouTube AI boolean, category + bitrate ranges');
  const tplByName = (n) => db.prepare('SELECT * FROM youtube_templates WHERE title=?').get(n);
  r = await post('/youtube/templates',
    [['title', 'Tpl AI True R6'], ['category_id', '10'], ['privacy', 'public'],
     ['is_ai_content', 'true']]);
  check('template is_ai_content=true stored as 1',
    /notice=/.test(r.location) && tplByName('Tpl AI True R6')
    && tplByName('Tpl AI True R6').is_ai_content === 1, r.location);
  r = await post('/youtube/templates',
    [['title', 'Tpl AI False R6'], ['category_id', '27'], ['privacy', 'public'],
     ['is_ai_content', 'false']]);
  check('template is_ai_content=false stored as 0, category 27 stored',
    /notice=/.test(r.location) && tplByName('Tpl AI False R6')
    && tplByName('Tpl AI False R6').is_ai_content === 0
    && tplByName('Tpl AI False R6').category_id === '27', r.location);
  r = await post('/youtube/templates',
    [['title', 'Tpl AI Banana R6'], ['is_ai_content', 'banana']]);
  check('template is_ai_content=banana rejected, nothing stored',
    /error=/.test(r.location) && !tplByName('Tpl AI Banana R6'), r.location);
  r = await post('/youtube/templates',
    [['title', 'Tpl Kategori 999 R6'], ['category_id', '999']]);
  check('template category_id=999 rejected, nothing stored',
    /error=/.test(r.location) && !tplByName('Tpl Kategori 999 R6'), r.location);

  const ytUploader = require(path.join(ROOT, 'src', 'youtubeUploader'));
  const ytManager = require(path.join(ROOT, 'src', 'youtubeManager'));
  const realStart = ytUploader.start;
  const realValidate = ytManager.validateAccount;
  let capturedUpload = null;
  ytUploader.start = (videoId, opts) => {
    capturedUpload = opts;
    return { jobId: 'r6-job', uploadId: 1 };
  };
  ytManager.validateAccount = async () => ({ ok: true });
  const accR6 = Number(db.prepare(
    `INSERT INTO youtube_accounts (channel_id, channel_title, refresh_token,
       validation_state, last_validated_at)
     VALUES ('UCr6', 'Channel R6', 'x', 'valid', CURRENT_TIMESTAMP)`)
    .run().lastInsertRowid);
  r = await post('/youtube/upload/' + V1,
    [['account_id', accR6], ['is_ai_content_present', 'banana']]);
  check('upload is_ai_content_present=banana rejected, upload not started',
    /error=/.test(r.location) && capturedUpload === null, r.location);
  r = await post('/youtube/upload/' + V1,
    [['account_id', accR6], ['is_ai_content_present', '1']]);
  check('upload marker present + unchecked = explicit not-AI',
    /notice=/.test(r.location) && capturedUpload
    && capturedUpload.isAiContent === false, r.location);
  capturedUpload = null;
  r = await post('/youtube/upload/' + V1,
    [['account_id', accR6], ['is_ai_content', 'true']]);
  check('upload is_ai_content=true passed as true',
    /notice=/.test(r.location) && capturedUpload
    && capturedUpload.isAiContent === true, r.location);
  capturedUpload = null;
  r = await post('/youtube/upload/' + V1,
    [['account_id', accR6], ['category_id', '999']]);
  check('upload category_id=999 rejected, upload not started',
    /error=/.test(r.location) && capturedUpload === null, r.location);
  ytUploader.start = realStart;
  ytManager.validateAccount = realValidate;

  for (const [label, bitrate] of [
    ['999999M', '999999M'], ['51M', '51M'], ['99k', '99k'],
  ]) {
    const nm = 'Stream Bitrate ' + label;
    r = await post('/streams', [
      ['name', nm], ['video_id', V1], ['platform', 'custom'],
      ['rtmp_url', 'rtmp://host.example/live'],
      ['stream_key', 'key-bitrate-' + label], ['video_bitrate', bitrate],
    ]);
    check('stream create video_bitrate=' + label + ' rejected, no stream',
      /error=/.test(r.location) && !streamByName(nm), r.location);
  }
  r = await post('/streams', [
    ['name', 'Stream Bitrate 50M'], ['video_id', V1], ['platform', 'custom'],
    ['rtmp_url', 'rtmp://host.example/live'],
    ['stream_key', 'key-bitrate-50m'], ['video_bitrate', '50M'],
  ]);
  check('stream create video_bitrate=50M stored exactly',
    /notice=/.test(r.location) && streamByName('Stream Bitrate 50M')
    && streamByName('Stream Bitrate 50M').video_bitrate === '50M', r.location);

  console.log('\n[34] Round 6: multipart junk deletes file, safe actions stay safe');
  diskCheck.ensureSpace = () => {};
  const audioCountBefore = db.prepare('SELECT COUNT(*) c FROM audio_tracks').get().c;
  const fdAudio = new FormData();
  fdAudio.append('audio', new Blob([Buffer.from('ID3r6')], { type: 'audio/mpeg' }), 'r6-junk.mp3');
  fdAudio.append('shuffle', 'banana');
  const respAudio = await fetch(base + '/audio/upload', {
    method: 'POST', redirect: 'manual',
    headers: { cookie, 'x-csrf-token': csrfToken }, body: fdAudio,
  });
  await respAudio.text();
  check('audio multipart upload + shuffle=banana rejected, no row stored',
    /error=/.test(respAudio.headers.get('location') || '')
    && db.prepare('SELECT COUNT(*) c FROM audio_tracks').get().c === audioCountBefore,
    respAudio.headers.get('location') || '');
  diskCheck.ensureSpace = realEnsureSpace;
  r = await post('/audio/' + A2 + '/rename',
    [['title', a2Before.title], ['type', 'banana']]);
  check('audio rename + type=banana rejected', /error=/.test(r.location), r.location);
  r = await post('/audio/folders/create?type=banana',
    [['name', 'Folder Query Type R6'], ['type', 'audio']]);
  check('folders/create query type=banana rejected, no folder',
    /error=/.test(r.location)
    && !db.prepare("SELECT id FROM folders WHERE name='Folder Query Type R6'").get(), r.location);
  r = await post('/videos/' + V2 + '/regen-thumb?at_second=banana', []);
  check('regen-thumb query at_second=banana rejected',
    /error=/.test(r.location), r.location);
  r = await post('/streams/' + streamByName('Stream Bitrate 50M').id + '/stop',
    [['shuffle', 'banana'], ['video_id', '99999']]);
  check('stream stop with junk fields still allowed (safe action)',
    /notice=/.test(r.location), r.location);

  console.log('\n[35] Round 7: folder_id on no-folder endpoints, foreign type, smart stop');
  // A real folder of ANY type posted to an endpoint with no folder
  // must reject (folderType defaults to null), one per route family.
  const folderFamilies = [
    ['playlist settings', '/playlists/' + PLV + '/settings',
      [['loop_playlist', '1'], ['shuffle', '0'], ['folder_id', FVID]]],
    ['playlist create', '/playlists',
      [['name', 'PL Folder R7'], ['type', 'video'], ['folder_id', FAUD]]],
    ['playlist title add', '/playlists/' + TITLE + '/titles',
      [['title', 'Judul Folder R7'], ['folder_id', FIMG]]],
    ['stream create', '/streams',
      [['name', 'Stream Folder R7'], ['video_id', V1], ['platform', 'custom'],
       ['rtmp_url', 'rtmp://host.example/live'], ['stream_key', 'key-folder-r7'],
       ['folder_id', FVID]]],
    ['schedule create', '/schedules',
      [['name', 'Jadwal Folder R7'], ['video_id', V1],
       ['stream_key', 'key-sched-folder-r7'], ['schedule_type', 'once'],
       ['start_at', '2099-10-01T10:00'], ['folder_id', FAUD]]],
    ['youtube template create', '/youtube/templates',
      [['title', 'Tpl Folder R7'], ['folder_id', FVID]]],
    ['youtube validate', '/youtube/validate/99999', [['folder_id', FIMG]]],
    ['youtube disconnect', '/youtube/disconnect/99999',
      [['id', '99999'], ['folder_id', FVID]]],
    ['users me', '/users/me', [['username', 'tester'], ['folder_id', FVID]]],
    ['users create', '/users',
      [['username', 'folderr7'], ['password', 'secret123'],
       ['confirm_password', 'secret123'], ['folder_id', FAUD]]],
    ['history clear', '/history/clear', [['folder_id', FVID]]],
  ];
  const histBeforeR7 = db.prepare('SELECT COUNT(*) c FROM stream_history').get().c;
  for (const [label, path, pairs] of folderFamilies) {
    r = await post(path, pairs);
    check(label + ' + real folder_id rejected (no folder here)',
      /error=/.test(r.location)
      && decodeURIComponent(r.location).includes('Folder tidak berlaku'),
      r.location);
  }
  check('folder-family rejects stored nothing',
    !plByName('PL Folder R7') && !streamByName('Stream Folder R7')
    && !streamByName('Jadwal Folder R7')
    && !db.prepare("SELECT id FROM youtube_templates WHERE title='Tpl Folder R7'").get()
    && !db.prepare("SELECT id FROM users WHERE username='folderr7'").get()
    && db.prepare('SELECT COUNT(*) c FROM stream_history').get().c === histBeforeR7
    && !titleRows(TITLE).some((x) => x.title === 'Judul Folder R7'));
  // Query-string copy counts too; blank/0 stays "unfiled" and works.
  r = await post('/playlists/' + PLV + '/settings?folder_id=' + FVID,
    [['loop_playlist', '1'], ['shuffle', '0']]);
  check('playlist settings query folder_id (real) rejected',
    /error=/.test(r.location), r.location);
  r = await post('/playlists/' + PLV + '/settings',
    [['loop_playlist', '1'], ['shuffle', '0'], ['folder_id', '']]);
  check('playlist settings blank folder_id still allowed',
    /notice=/.test(r.location), r.location);
  r = await post('/playlists/' + PLV + '/settings',
    [['loop_playlist', '1'], ['shuffle', '0'], ['folder_id', '0']]);
  check('playlist settings folder_id=0 still allowed',
    /notice=/.test(r.location), r.location);
  // Disposable stream/schedule/history rows: delete/edit/duplicate/
  // resume with a real folder reject and leave the row intact.
  const dispStreamR7 = Number(db.prepare(`INSERT INTO streams
      (name, video_id, platform, rtmp_url, stream_key, loop_video, re_encode, status)
    VALUES ('Stream Sekali R7', ?, 'custom', 'rtmp://host.example/live',
      'key-sekali-r7', 0, 1, 'idle')`).run(V1).lastInsertRowid);
  r = await post('/streams/' + dispStreamR7 + '/delete', [['folder_id', FVID]]);
  check('stream delete + real folder_id rejected, stream intact',
    /error=/.test(r.location) && !!streamByName('Stream Sekali R7'), r.location);
  r = await post('/streams/' + dispStreamR7 + '/edit', [
    ['name', 'Stream Sekali R7'], ['video_id', V1], ['platform', 'custom'],
    ['rtmp_url', 'rtmp://host.example/live'], ['folder_id', FAUD],
  ]);
  check('stream edit + real folder_id rejected', /error=/.test(r.location), r.location);
  const schedR7 = Number(db.prepare(`INSERT INTO schedules
      (stream_id, start_at, stop_at, status, schedule_type,
       daily_time_start, daily_time_stop, mode_duration, paused)
    VALUES (?, '2099-01-01T03:00:00.000Z', '2099-01-01T05:00:00.000Z',
      'cancelled', 'daily', '10:00', '12:00', 'fixed', 1)`)
    .run(dispStreamR7).lastInsertRowid);
  const timingR7 = [['schedule_type', 'daily'], ['daily_time_start', '13:00'],
    ['daily_time_stop', '15:00'], ['mode_duration', 'fixed']];
  r = await post('/schedules/' + schedR7 + '/edit',
    [...timingR7, ['folder_id', FIMG]]);
  check('schedule edit + real folder_id rejected, timing unchanged',
    /error=/.test(r.location)
    && db.prepare('SELECT daily_time_start FROM schedules WHERE id=?')
      .get(schedR7).daily_time_start === '10:00', r.location);
  const streamsBeforeDupR7 = allStreamCount();
  r = await post('/schedules/' + schedR7 + '/duplicate', [['folder_id', FVID]]);
  check('schedule duplicate + real folder_id rejected, no copy',
    /error=/.test(r.location) && allStreamCount() === streamsBeforeDupR7,
    r.location);
  r = await post('/schedules/' + schedR7 + '/toggle', [['folder_id', FAUD]]);
  check('schedule resume + real folder_id rejected, stays paused',
    /error=/.test(r.location)
    && db.prepare('SELECT paused FROM schedules WHERE id=?').get(schedR7).paused === 1,
    r.location);
  r = await post('/schedules/' + schedR7 + '/delete', [['folder_id', FVID]]);
  check('schedule delete + real folder_id rejected, schedule intact',
    /error=/.test(r.location)
    && !!db.prepare('SELECT id FROM schedules WHERE id=?').get(schedR7),
    r.location);
  const histR7 = Number(db.prepare(
    "INSERT INTO stream_history (stream_name) VALUES ('Hist R7')")
    .run().lastInsertRowid);
  r = await post('/history/' + histR7 + '/delete', [['folder_id', FVID]]);
  check('history delete + real folder_id rejected, entry intact',
    /error=/.test(r.location)
    && !!db.prepare('SELECT id FROM stream_history WHERE id=?').get(histR7),
    r.location);
  r = await post('/profile?folder_id=' + FVID, [['username', 'tester']]);
  check('profile post query folder_id (real) rejected',
    /error=/.test(r.location), r.location);

  // Foreign `type` on a typed endpoint rejects; own type still works.
  r = await post('/audio/' + A2 + '/rename',
    [['title', a2Before.title], ['type', 'video']]);
  check('audio rename + type=video (foreign) rejected',
    /error=/.test(r.location)
    && decodeURIComponent(r.location).includes('harus audio'), r.location);
  r = await post('/audio/' + A2 + '/rename?type=video',
    [['title', a2Before.title]]);
  check('audio rename query type=video (foreign) rejected',
    /error=/.test(r.location), r.location);
  r = await post('/audio/' + A2 + '/rename',
    [['title', a2Before.title], ['type', 'audio']]);
  check('audio rename + type=audio (own) still allowed',
    /notice=/.test(r.location), r.location);
  r = await post('/videos/' + V2 + '/edit',
    [['title', vidBefore.title], ['type', 'audio']]);
  check('videos edit + type=audio (foreign) rejected',
    /error=/.test(r.location), r.location);
  r = await post('/images/' + IMG + '/rename',
    [['title', imgBefore.title], ['type', 'video']]);
  check('images rename + type=video (foreign) rejected',
    /error=/.test(r.location), r.location);
  for (const [label, path, pairs, folderName] of [
    ['audio folders/create query type=video', '/audio/folders/create?type=video',
      [['name', 'Folder Query Asing R7'], ['type', 'audio']], 'Folder Query Asing R7'],
    ['audio folders/create body type=video', '/audio/folders/create',
      [['name', 'Folder Body Asing R7'], ['type', 'video']], 'Folder Body Asing R7'],
    ['videos folders/create body type=audio', '/videos/folders/create',
      [['name', 'Folder Video Asing R7'], ['type', 'audio']], 'Folder Video Asing R7'],
    ['videos folders/create query type=audio', '/videos/folders/create?type=audio',
      [['name', 'Folder Video Query R7'], ['type', 'video']], 'Folder Video Query R7'],
    ['images folders/create body type=video', '/images/folders/create',
      [['name', 'Folder Gambar Asing R7'], ['type', 'video']], 'Folder Gambar Asing R7'],
  ]) {
    r = await post(path, pairs);
    check(label + ' rejected, no folder created',
      /error=/.test(r.location)
      && !db.prepare('SELECT id FROM folders WHERE name=?').get(folderName),
      r.location);
  }
  r = await post('/videos/folders/create',
    [['name', 'Folder Video Sah R7'], ['type', 'video']]);
  check('videos folders/create type=video still works',
    /notice=/.test(r.location)
    && !!db.prepare("SELECT id FROM folders WHERE name='Folder Video Sah R7' AND type='video'").get(),
    r.location);
  r = await post('/playlists/' + PLV + '/settings',
    [['loop_playlist', '1'], ['shuffle', '0'], ['type', 'audio']]);
  check('playlist settings + type=audio (not a playlist type) rejected',
    /error=/.test(r.location), r.location);
  r = await post('/playlists/' + PLV + '/settings',
    [['loop_playlist', '1'], ['shuffle', '0'], ['type', 'video']]);
  check('playlist settings + own type=video still allowed',
    /notice=/.test(r.location), r.location);

  // Smart Stop: junk and positive values reject on create/edit/
  // duplicate/resume; 0/absent works; pause stays a safe action.
  schedBefore = allSchedCount();
  for (const [label, extra] of [
    ['smart_stop_viewers=banana', [['smart_stop_viewers', 'banana']]],
    ['smart_stop_viewers=-1', [['smart_stop_viewers', '-1']]],
    ['smart_stop_viewers=1.5', [['smart_stop_viewers', '1.5']]],
    ['smart_stop_viewers=1e3', [['smart_stop_viewers', '1e3']]],
    ['smart_stop_viewers=100', [['smart_stop_viewers', '100']]],
    ['unlist_replay_after=1', [['unlist_replay_after', '1']]],
  ]) {
    const nm = 'Jadwal Smart ' + label;
    r = await post('/schedules', [
      ['name', nm], ['video_id', V1], ['stream_key', 'key-smart-' + label],
      ['schedule_type', 'once'], ['start_at', '2099-11-01T10:00'], ...extra,
    ]);
    check('schedule create ' + label + ' rejected, nothing stored',
      /error=/.test(r.location) && !streamByName(nm)
      && allSchedCount() === schedBefore, r.location);
  }
  r = await post('/schedules', [
    ['name', 'Jadwal Smart Nol'], ['video_id', V1],
    ['stream_key', 'key-smart-nol'], ['schedule_type', 'once'],
    ['start_at', '2099-11-02T10:00'], ['smart_stop_viewers', '0'],
    ['unlist_replay_after', '0'],
  ]);
  check('schedule create smart_stop_viewers=0 still works',
    /notice=/.test(r.location) && !!streamByName('Jadwal Smart Nol')
    && allSchedCount() === schedBefore + 1, r.location);
  for (const [label, extra] of [
    ['smart_stop_viewers=banana', [['smart_stop_viewers', 'banana']]],
    ['smart_stop_viewers=100', [['smart_stop_viewers', '100']]],
    ['unlist_replay_after=1', [['unlist_replay_after', '1']]],
  ]) {
    r = await post('/schedules/' + schedR7 + '/edit', [...timingR7, ...extra]);
    check('schedule edit ' + label + ' rejected, timing unchanged',
      /error=/.test(r.location)
      && db.prepare('SELECT daily_time_start FROM schedules WHERE id=?')
        .get(schedR7).daily_time_start === '10:00', r.location);
    const beforeDup = allStreamCount();
    r = await post('/schedules/' + schedR7 + '/duplicate', extra);
    check('schedule duplicate ' + label + ' rejected, no copy',
      /error=/.test(r.location) && allStreamCount() === beforeDup, r.location);
    r = await post('/schedules/' + schedR7 + '/toggle', extra);
    check('schedule resume ' + label + ' rejected, stays paused',
      /error=/.test(r.location)
      && db.prepare('SELECT paused FROM schedules WHERE id=?').get(schedR7).paused === 1,
      r.location);
  }
  r = await post('/schedules/' + schedR7 + '/edit?smart_stop_viewers=100',
    timingR7);
  check('schedule edit query smart_stop_viewers=100 rejected',
    /error=/.test(r.location), r.location);
  r = await post('/schedules/' + schedR7 + '/toggle',
    [['smart_stop_viewers', '0']]);
  check('schedule resume smart_stop_viewers=0 still works',
    /notice=/.test(r.location)
    && db.prepare('SELECT paused FROM schedules WHERE id=?').get(schedR7).paused === 0,
    r.location);
  r = await post('/schedules/' + schedR7 + '/toggle',
    [['smart_stop_viewers', 'banana']]);
  check('schedule pause with smart_stop junk still allowed (safe action)',
    /notice=/.test(r.location)
    && db.prepare('SELECT paused FROM schedules WHERE id=?').get(schedR7).paused === 1,
    r.location);
  // Audit find: use_youtube_api on streams was enabled but never
  // consumed; =1 now rejects honestly, =0/absent works.
  r = await post('/streams', [
    ['name', 'Stream YtApi R7'], ['video_id', V1], ['platform', 'custom'],
    ['rtmp_url', 'rtmp://host.example/live'], ['stream_key', 'key-ytapi-r7'],
    ['use_youtube_api', '1'],
  ]);
  check('stream create use_youtube_api=1 rejected (belum tersedia), no stream',
    /error=/.test(r.location) && !streamByName('Stream YtApi R7'), r.location);
  r = await post('/streams/' + dispStreamR7 + '/edit', [
    ['name', 'Stream Sekali R7'], ['video_id', V1], ['platform', 'custom'],
    ['rtmp_url', 'rtmp://host.example/live'], ['use_youtube_api', '1'],
  ]);
  check('stream edit use_youtube_api=1 rejected',
    /error=/.test(r.location), r.location);
  // UI honesty: smart stop / unlist / youtube-api render disabled
  // with a Belum Tersedia badge.
  g = await get('/schedules');
  check('schedules UI smart_stop_viewers disabled + Belum Tersedia',
    g.status === 200
    && /name="smart_stop_viewers"[^>]*disabled/.test(g.text)
    && /name="unlist_replay_after"[^>]*disabled/.test(g.text)
    && g.text.includes('Smart Stop')
    && g.text.includes('Belum Tersedia'), String(g.status));
  g = await get('/streams');
  check('streams UI use_youtube_api disabled + Belum Tersedia',
    g.status === 200
    && /name="use_youtube_api"[^>]*disabled/.test(g.text)
    && g.text.includes('Belum Tersedia'), String(g.status));

}



main().then(() => finish(), (e) => { console.error('TEST CRASH:', e); failed++; finish(); });

function finish() {
  console.log('\nRESULT: ' + passed + ' passed, ' + failed + ' failed');
  for (const f of createdFiles) { try { fs.unlinkSync(f); } catch (_) {} }
  try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch (_) {}
  process.exit(failed ? 1 : 0);
}
