// Batch 1 regression tests: stream-key leakage + scheduler form submission.
//
//   node scripts/test-batch1.js
//
// ISOLATION: this script NEVER touches production data. `better-sqlite3` is
// redirected to a throw-away temp database and the express-session store is
// swapped for an in-memory store before app.js is loaded. A guard asserts the
// live DB handle really points at the temp file. The temp dir is removed on exit.

const os = require('os');
const fs = require('fs');
const path = require('path');
const net = require('net');
const Module = require('module');

const ROOT = path.join(__dirname, '..');
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'awanstream-batch1-'));
const TMP_DB = path.join(TMP_DIR, 'test.db');

// ---- redirect storage away from production ---------------------------------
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

const RAW_KEY = 'zk93-QWER-7788-MNBV-5521';       // running stream
const IDLE_KEY = 'idle-KEYX-4455-ZZZZ-8080-AAAA';  // idle (saved) stream
const MASKED_RUNNING = '••••••••5521';
const LEAK_FRAGMENTS = [RAW_KEY, RAW_KEY.toLowerCase(), 'zk93', 'QWER-7788', '7788-MNBV',
  IDLE_KEY, IDLE_KEY.toLowerCase(), 'idle-KEYX', 'KEYX-4455', 'ZZZZ-8080'];

function leaks(text) { return LEAK_FRAGMENTS.filter((f) => text.includes(f)); }

async function main() {
  const port = await freePort();
  process.env.PORT = String(port);
  process.env.SESSION_SECRET = 'batch1-test-secret';
  process.env.NODE_ENV = 'test';
  const base = 'http://127.0.0.1:' + port;

  // Load the real app (real routes, real views, real SSE endpoint).
  require(path.join(ROOT, 'app.js'));
  const { db } = require(path.join(ROOT, 'src', 'db'));
  const bcrypt = require('bcryptjs');
  const { decryptSecret } = require(path.join(ROOT, 'src', 'secretBox'));

  console.log('\n[0] Isolation guard');
  check('DB handle points at temp file, not production',
    path.resolve(db.name) === path.resolve(TMP_DB), db.name);
  check('production DB path is not in use',
    !path.resolve(db.name).includes(path.join('AwanStream', 'db')), db.name);

  // ---- seed (temp DB only) ---------------------------------------------------
  db.prepare('INSERT INTO users (username, password_hash) VALUES (?, ?)')
    .run('tester', bcrypt.hashSync('secret123', 4));
  const V = Number(db.prepare("INSERT INTO videos (title, filename, status, duration_seconds) VALUES ('Vid One','v1.mp4','ready',60)").run().lastInsertRowid);
  const PLV = Number(db.prepare("INSERT INTO playlists (name, type) VALUES ('PL Video','video')").run().lastInsertRowid);
  db.prepare('INSERT INTO playlist_items (playlist_id, video_id, position) VALUES (?,?,1)').run(PLV, V);
  const T1 = Number(db.prepare("INSERT INTO playlists (name, type) VALUES ('Titles A','title')").run().lastInsertRowid);
  const T2 = Number(db.prepare("INSERT INTO playlists (name, type) VALUES ('Titles B','title')").run().lastInsertRowid);
  const TH = Number(db.prepare("INSERT INTO playlists (name, type) VALUES ('Thumbs A','thumbnail')").run().lastInsertRowid);
  const runningId = Number(db.prepare(`INSERT INTO streams (name, video_id, platform, rtmp_url, stream_key, loop_video, status, started_at)
    VALUES ('Running One', ?, 'youtube', 'rtmp://x.rtmp.youtube.com/live2', ?, 1, 'running', CURRENT_TIMESTAMP)`).run(V, RAW_KEY).lastInsertRowid);
  const idleId = Number(db.prepare(`INSERT INTO streams (name, video_id, platform, rtmp_url, stream_key, loop_video, status)
    VALUES ('Idle Saved', ?, 'youtube', 'rtmp://x.rtmp.youtube.com/live2', ?, 1, 'idle')`).run(V, IDLE_KEY).lastInsertRowid);
  const seedSchedId = Number(db.prepare(`INSERT INTO schedules (stream_id, start_at, status, schedule_type)
    VALUES (?, '2099-01-01T00:00:00.000Z', 'pending', 'once')`).run(idleId).lastInsertRowid);

  // ---- http helpers ------------------------------------------------------------
  const form = (pairs) => new URLSearchParams(pairs).toString();
  let csrfToken = '';
  const cookiesOf = (r) => r.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  async function login() {
    // CSRF: token is bound to the session, so fetch the form first and
    // carry both its cookie and its hidden _csrf field into the POST.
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
    // Login regenerates the session, which rotates the CSRF token; read
    // the fresh one from the dashboard meta tag for later POSTs.
    const home = await fetch(base + '/', { headers: { cookie }, redirect: 'manual' });
    const homeHtml = await home.text();
    csrfToken = (/name="csrf-token" content="([^"]+)"/.exec(homeHtml) || [])[1] || csrfToken;
    return cookie;
  }
  const get = async (p, cookie) => {
    const r = await fetch(base + p, { headers: { cookie }, redirect: 'manual' });
    return { status: r.status, text: await r.text() };
  };
  const post = async (p, pairs, cookie) => {
    const r = await fetch(base + p, {
      method: 'POST', redirect: 'manual',
      headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: form([...pairs, ['_csrf', csrfToken]]),
    });
    await r.text();
    return { status: r.status, location: r.headers.get('location') || '' };
  };
  async function readSse(cookie, maxMs) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), maxMs);
    let text = '';
    let status = 0;
    try {
      const r = await fetch(base + '/api/events', { headers: { cookie }, signal: ac.signal });
      status = r.status;
      const reader = r.body.getReader();
      const dec = new TextDecoder();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        text += dec.decode(value, { stream: true });
        if (text.split('\n\n').filter((x) => x.startsWith('data:')).length >= 2) break;
      }
    } catch (e) { if (e.name !== 'AbortError') throw e; }
    clearTimeout(timer);
    ac.abort();
    return { status, text };
  }

  const cookie = await login();
  check('login works (session cookie issued)', /connect\.sid=/.test(cookie), cookie);

  // ============================ TASK 1 ==========================================
  console.log('\n[1] SSE /api/events does not contain stream_key');
  const sse = await readSse(cookie, 8000);
  const events = sse.text.split('\n\n').filter((x) => x.startsWith('data:'));
  check('SSE responds 200 and emits events', sse.status === 200 && events.length >= 1, 'status=' + sse.status);
  check('SSE payload has no raw stream key fragments', leaks(sse.text).length === 0, leaks(sse.text).join(','));
  check('SSE payload has no "stream_key" field name', !/stream_key/i.test(sse.text));
  const ALLOWED = ['cpuPercent', 'cpuCount', 'loadAvg', 'totalMem', 'usedMem', 'memPercent', 'uptime', 'disk', 'net', 'bandwidth'];
  let keysOk = true; let badKey = '';
  for (const ev of events) {
    const obj = JSON.parse(ev.slice(5).trim());
    for (const k of Object.keys(obj)) if (!ALLOWED.includes(k)) { keysOk = false; badKey = k; }
  }
  check('SSE payload fields are a subset of the allowlist', keysOk, badKey);
  check('SSE payload carries no stream rows', !events.some((ev) => /"streams"|"video_id"|"rtmp_url"/.test(ev)));

  console.log('\n[2] Pages never render the raw stream key');
  const pageList = ['/streams', '/streams/single', '/streams/playlist', '/schedules', '/'];
  for (const p of pageList) {
    const r = await get(p, cookie);
    check('GET ' + p + ' -> 200', r.status === 200, 'status=' + r.status);
    check('GET ' + p + ' HTML has no raw stream key', leaks(r.text).length === 0, leaks(r.text).join(','));
    if (p === '/streams') {
      check('/streams shows masked key', r.text.includes(MASKED_RUNNING));
      check('/streams live-key title attr is masked',
        r.text.includes('title="' + MASKED_RUNNING + '"'));
      check('/streams card data-key attr is masked/lowercased only',
        /data-key="••••••••5521"/.test(r.text));
      check('/streams saved-stream option exposes only data-key-masked',
        /data-key-masked="••••••••AAAA"/.test(r.text) && !/data-key="[^"]*idle/i.test(r.text));
      check('/streams has reuse_stream_id hidden input', /name="reuse_stream_id"/.test(r.text));
    }
    if (p === '/schedules') {
      check('/schedules shows masked key', r.text.includes('••••••••AAAA'));
    }
  }

  console.log('\n[3] Source-level guard: views never read a raw stream_key');
  for (const f of ['views/streams.ejs', 'views/schedules.ejs']) {
    const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
    const bad = [...src.matchAll(/\b(?:s|sc)\.stream_key\b(?!_masked)/g)].map((m) => m[0]);
    check(f + ' has no raw stream_key reference', bad.length === 0, bad.join(','));
  }
  const clientJs = fs.readFileSync(path.join(ROOT, 'public/js/streams.js'), 'utf8');
  check('streams.js saved-stream loader no longer reads the raw key (opt.dataset.key)',
    !/opt\.dataset\.key\b/.test(clientJs) && /opt\.dataset\.keyMasked/.test(clientJs));

  console.log('\n[4] Backend still has the real key (FFmpeg needs it)');
  const rowAfter = db.prepare('SELECT stream_key FROM streams WHERE id=?').get(runningId);
  check('DB row keeps the raw stream_key', decryptSecret(rowAfter.stream_key) === RAW_KEY);
  const sm = require(path.join(ROOT, 'src', 'streamManager'));
  check('streamManager public API intact (unchanged export list)',
    Object.keys(sm).sort().join(',') === ['advancePlaylist', 'assertValidRtmpUrl', 'getRetryInfo', 'getStreamRuntimeInfo', 'isRunning', 'reconcileOnBoot', 'shutdown', 'startStream', 'stopStream', 'tailLog'].join(',')
    && Object.values(sm).every((f) => typeof f === 'function'), Object.keys(sm).join(','));
  const full = db.prepare('SELECT * FROM streams WHERE id=?').get(runningId);
  check('SELECT * (as used by start/stop routes) still yields raw key', decryptSecret(full.stream_key) === RAW_KEY);

  console.log('\n[5] "Muat Dari Stream Tersimpan" works without exposing the key');
  const countStreams = () => db.prepare('SELECT COUNT(*) c FROM streams').get().c;
  const countSched = () => db.prepare('SELECT COUNT(*) c FROM schedules').get().c;
  let before = countStreams();
  let r = await post('/streams', [['name', 'Reuse Test'], ['video_id', V], ['platform', 'youtube'],
    ['rtmp_url', 'rtmp://x.rtmp.youtube.com/live2'], ['stream_key', ''], ['reuse_stream_id', idleId]], cookie);
  const reused = db.prepare("SELECT stream_key FROM streams WHERE name='Reuse Test'").get();
  check('POST /streams with reuse_stream_id succeeds', r.status === 302 && !/error=/.test(r.location), r.location);
  check('reused stream got the saved key server-side', reused && decryptSecret(reused.stream_key) === IDLE_KEY);
  r = await post('/streams', [['name', 'No Key'], ['video_id', V], ['platform', 'youtube'],
    ['rtmp_url', 'rtmp://x.rtmp.youtube.com/live2'], ['stream_key', '']], cookie);
  check('POST /streams without key and without reuse is rejected', /error=All\+fields\+are\+required/.test(r.location), r.location);
  r = await post('/streams', [['name', 'Array Key'], ['video_id', V], ['platform', 'youtube'],
    ['rtmp_url', 'rtmp://x.rtmp.youtube.com/live2'], ['stream_key', 'ak-first-1234'], ['stream_key', 'ak-second']], cookie);
  const arr = db.prepare("SELECT stream_key FROM streams WHERE name='Array Key'").get();
  check('POST /streams with array stream_key does not crash', r.status === 302 && arr && decryptSecret(arr.stream_key) === 'ak-first-1234', r.location);
  check('reuse of non-existent stream id is ignored safely',
    (await post('/streams', [['name', 'Ghost'], ['video_id', V], ['platform', 'youtube'],
      ['rtmp_url', 'rtmp://x'], ['stream_key', ''], ['reuse_stream_id', 99999]], cookie)).location.includes('error='));
  void before;

  // ============================ TASK 2 ==========================================
  console.log('\n[6] Scheduler form has no duplicate active input names');
  function formNames(html) {
    const start = html.indexOf('id="form-schedule-new"');
    const end = html.indexOf('</form>', start);
    const region = html.slice(start, end);
    const names = {};
    for (const m of region.matchAll(/<(input|select|textarea)\b([^>]*)>/gi)) {
      const nm = /\bname="([^"]*)"/.exec(m[2]);
      if (!nm) continue;
      const type = (/\btype="([^"]*)"/.exec(m[2]) || [])[1] || m[1];
      if (type === 'radio') { names[nm[1] + '#radio'] = 1; continue; }
      names[nm[1]] = (names[nm[1]] || 0) + 1;
    }
    return names;
  }
  const dupes = (names) => Object.entries(names).filter(([, c]) => c > 1).map(([n, c]) => n + 'x' + c);
  let sched = await get('/schedules', cookie);
  let names = formNames(sched.text);
  check('form region found and has inputs', Object.keys(names).length > 20, String(Object.keys(names).length));
  check('no duplicate active names (YouTube not connected)', dupes(names).length === 0, dupes(names).join(','));
  for (const n of ['channel_name', 'youtube_channel_name', 'category', 'youtube_category', 'title_playlist_id',
    'rotation_title_playlist_id', 'thumbnail_playlist_id', 'rotation_thumbnail_playlist_id']) {
    check('control kept: ' + n, names[n] === 1, String(names[n]));
  }
  db.prepare("INSERT INTO youtube_accounts (channel_id, channel_title, refresh_token) VALUES ('UCtest','Test Channel','rt')").run();
  sched = await get('/schedules', cookie);
  names = formNames(sched.text);
  check('no duplicate active names (YouTube connected, channel dropdown rendered)', dupes(names).length === 0, dupes(names).join(','));
  check('channel dropdown hidden input present once', names.youtube_channel_name === 1);
  db.prepare('DELETE FROM youtube_accounts').run();

  console.log('\n[7] POST /schedules: normal creation still works');
  const base1 = (extra = []) => [['name', 'Sched Normal'], ['source_type', 'video'], ['video_id', V],
    ['stream_key', 'nk-1111-2222-3333-4444'], ['platform', 'youtube'], ['rtmp_url', 'rtmp://x.rtmp.youtube.com/live2'],
    ['loop_video', '1'], ['schedule_type', 'once'], ['start_at', '2099-01-01T10:00'], ['stop_at', '2099-01-01T12:00'],
    ['channel_name', 'Chan'], ['category', 'Music'], ...extra];
  let s0 = countStreams(); let c0 = countSched();
  r = await post('/schedules', base1(), cookie);
  check('once schedule -> redirect with notice', r.status === 302 && /\/schedules\?notice=/.test(r.location), r.location);
  check('exactly +1 stream and +1 schedule', countStreams() === s0 + 1 && countSched() === c0 + 1);
  let row = db.prepare("SELECT * FROM streams WHERE name='Sched Normal'").get();
  check('stream row fields stored', row && decryptSecret(row.stream_key) === 'nk-1111-2222-3333-4444' && row.channel_name === 'Chan' && row.category === 'Music' && row.video_id === V);
  let sc = db.prepare('SELECT * FROM schedules WHERE stream_id=?').get(row.id);
  check('schedule row stored (pending, once, UTC ISO)', sc && sc.status === 'pending' && sc.schedule_type === 'once' && /Z$/.test(sc.start_at), sc && sc.start_at);

  // A garbage date bound is rejected explicitly (it used to be silently
  // dropped to null, making the schedule start earlier than intended).
  s0 = countStreams(); c0 = countSched();
  r = await post('/schedules', [['name', 'Sched Daily Bad Date'], ['video_id', V], ['stream_key', 'dk-bad'],
    ['schedule_type', 'daily'], ['daily_time_start', '06:00'], ['daily_time_stop', '07:00'],
    ['date_range_start', 'garbage'], ['date_range_end', '2099-12-31']], cookie);
  check('invalid date_range_start rejected, nothing written',
    /error=/.test(r.location) && countStreams() === s0 && countSched() === c0, r.location);

  // repeat_days junk/out-of-range tokens reject the whole post
  // (round 5): '1,2,x,9' used to be silently stored as '1,2'.
  s0 = countStreams(); c0 = countSched();
  r = await post('/schedules', [['name', 'Sched Daily Junk Days'], ['video_id', V], ['stream_key', 'dk-junk'],
    ['schedule_type', 'daily'], ['daily_time_start', '06:00'], ['daily_time_stop', '07:00'],
    ['repeat_days', '1,2,x,9'], ['date_range_end', '2099-12-31']], cookie);
  check('repeat_days junk token rejected, nothing written',
    /error=/.test(r.location) && countStreams() === s0 && countSched() === c0, r.location);
  s0 = countStreams(); c0 = countSched();
  r = await post('/schedules', [['name', 'Sched Daily'], ['video_id', V], ['stream_key', 'dk-0001-0002-0003'],
    ['schedule_type', 'daily'], ['daily_time_start', '06:00'], ['daily_time_stop', '07:00'],
    ['repeat_days', '1,2'], ['date_range_end', '2099-12-31']], cookie);
  row = db.prepare("SELECT * FROM streams WHERE name='Sched Daily'").get();
  sc = row && db.prepare('SELECT * FROM schedules WHERE stream_id=?').get(row.id);
  check('daily schedule created', r.status === 302 && /notice=/.test(r.location) && sc && sc.schedule_type === 'daily', r.location);
  check('repeat_days valid stored exactly', sc && sc.repeat_days === '1,2', sc && sc.repeat_days);
  check('empty date_range_start -> null, valid end kept', sc && sc.date_range_start === null && sc.date_range_end === '2099-12-31');

  s0 = countStreams(); c0 = countSched();
  // Window ends before the seeded pending once (2099-01-01, manual stop) on
  // the same stream, so it does not overlap; an overlapping window on the
  // same stream/key is rejected (see test-scheduler-major.js).
  r = await post('/schedules', [['name', 'Sched Existing'], ['stream_id', idleId], ['schedule_type', 'once'], ['start_at', '2098-12-01T10:00'], ['stop_at', '2098-12-01T12:00']], cookie);
  check('existing stream_id: only a schedule is added', r.status === 302 && /notice=/.test(r.location) && countStreams() === s0 && countSched() === c0 + 1, r.location);
  s0 = countStreams(); c0 = countSched();
  r = await post('/schedules', [['name', 'Ghost'], ['stream_id', 99999], ['schedule_type', 'once'], ['start_at', '2099-02-01T10:00']], cookie);
  check('unknown stream_id rejected, nothing written', /error=/.test(r.location) && countStreams() === s0 && countSched() === c0, r.location);

  console.log('\n[8] POST /schedules: array / object input is normalised, never reaches SQLite raw');
  // Plain text fields still collapse to the first scalar, but id
  // fields (video/playlist/title/thumbnail/rotation) and enum
  // fields (platform, playlist_mode, ...) are strict: a repeated
  // or junk value is rejected, never first-wins or silently
  // dropped (that drop erased stored groups on stream edit while
  // reporting success).
  s0 = countStreams(); c0 = countSched();
  r = await post('/schedules', [['name', 'Sched Arrays'], ['source_type', 'video'], ['video_id', V],
    ['stream_key', 'ak-1'], ['stream_key', 'ak-2'], ['platform', 'youtube'],
    ['schedule_type', 'once'], ['start_at', '2099-03-01T10:00'],
    ['channel_name', 'First'], ['channel_name', 'Second'], ['category', 'Gaming'], ['category', 'Music'],
    ['title_playlist_id', T1], ['thumbnail_playlist_id', TH],
    ['audio_volume', '0.5']], cookie);
  row = db.prepare("SELECT * FROM streams WHERE name='Sched Arrays'").get();
  check('duplicated (array) fields -> no 500, schedule created', r.status === 302 && /notice=/.test(r.location) && row, r.location);
  check('array -> first non-empty scalar (channel, category, key, platform)',
    row && row.channel_name === 'First' && row.category === 'Gaming' && decryptSecret(row.stream_key) === 'ak-1' && row.platform === 'youtube');
  check('playlist ids normalised to integers',
    row && Number.isInteger(row.title_playlist_id) && row.title_playlist_id === T1 && row.thumbnail_playlist_id === TH && row.video_id === V);
  check('audio_volume normalised', row && row.audio_volume === 0.5 || row.audio_volume === '0.5');
  // Repeated numeric/time fields are strict like ids/enums/booleans
  // (round 5): first-wins would silently store a value the user may
  // not have chosen.
  s0 = countStreams(); c0 = countSched();
  r = await post('/schedules', [['name', 'Sched Volume Berulang'], ['video_id', V],
    ['stream_key', 'ak-vol'], ['schedule_type', 'once'],
    ['start_at', '2099-03-01T10:00'],
    ['audio_volume', '0.5'], ['audio_volume', '9']], cookie);
  check('repeated audio_volume rejected, first does not win',
    /error=/.test(r.location) && countStreams() === s0 && countSched() === c0,
    r.location);
  r = await post('/schedules', [['name', 'Sched Start Berulang'], ['video_id', V],
    ['stream_key', 'ak-start'], ['schedule_type', 'once'],
    ['start_at', '2099-03-01T10:00'], ['start_at', '2099-04-01T10:00']], cookie);
  check('repeated start_at rejected, first does not win',
    /error=/.test(r.location) && countStreams() === s0 && countSched() === c0,
    r.location);
  s0 = countStreams(); c0 = countSched();
  r = await post('/schedules', [['name', 'Sched Platform Berulang'], ['video_id', V],
    ['stream_key', 'ak-3'], ['platform', 'youtube'], ['platform', 'custom'],
    ['schedule_type', 'once'], ['start_at', '2099-03-02T10:00']], cookie);
  check('repeated platform (enum) rejected, first does not win',
    /error=/.test(r.location) && countStreams() === s0 && countSched() === c0,
    r.location);
  s0 = countStreams(); c0 = countSched();
  r = await post('/schedules', [['name[x]', 'obj'], ['video_id[a]', '1'], ['stream_key[]', 'k1'], ['stream_key[]', 'k2'],
    ['schedule_type', 'once'], ['start_at', '2099-03-01T10:00']], cookie);
  check('object-shaped video_id is rejected cleanly (no 500)', r.status === 302 && /error=/.test(r.location) && countStreams() === s0 && countSched() === c0, r.location);
  s0 = countStreams(); c0 = countSched();
  r = await post('/schedules', [['name', 'Sched Junk Ids'], ['video_id', V], ['stream_key', 'jk-1111-2222'],
    ['schedule_type', 'once'], ['start_at', '2099-03-01T10:00'], ['title_playlist_id', 'abc'], ['thumbnail_playlist_id', '-5'], ['audio_id', '1e3']], cookie);
  row = db.prepare("SELECT * FROM streams WHERE name='Sched Junk Ids'").get();
  check('non-numeric / negative playlist ids rejected, nothing written (not dropped to null)',
    r.status === 302 && /error=/.test(r.location) && !row && countStreams() === s0 && countSched() === c0, r.location);
  r = await post('/schedules', [['name', 'Sched Repeated Ids'], ['video_id', V], ['stream_key', 'jk-3333-4444'],
    ['schedule_type', 'once'], ['start_at', '2099-03-01T10:00'],
    ['title_playlist_id', T1], ['title_playlist_id', '']], cookie);
  check('repeated title_playlist_id (valid + empty) rejected, nothing written',
    r.status === 302 && /error=/.test(r.location)
    && !db.prepare("SELECT 1 FROM streams WHERE name='Sched Repeated Ids'").get()
    && countStreams() === s0 && countSched() === c0, r.location);
  s0 = countStreams(); c0 = countSched();
  r = await post('/schedules', base1([['title_playlist_id', 99999]]).map((p) => p[0] === 'name' ? ['name', 'Bad Title PL'] : p), cookie);
  check('unknown title playlist rejected, nothing written', /error=/.test(r.location) && countStreams() === s0 && countSched() === c0, r.location);
  r = await post('/schedules', base1([['title_playlist_id', PLV]]).map((p) => p[0] === 'name' ? ['name', 'Wrong Type PL'] : p), cookie);
  check('playlist of wrong type for title rejected', /error=/.test(r.location) && countStreams() === s0 && countSched() === c0, r.location);

  console.log('\n[9] Field precedence between accordion and YouTube-event sections');
  r = await post('/schedules', [['name', 'Rot ON'], ['video_id', V], ['auto_youtube_event', '1'], ['use_asset_rotation', '1'],
    ['schedule_type', 'once'], ['start_at', '2099-05-01T10:00'], ['title_playlist_id', T1], ['rotation_title_playlist_id', T2],
    ['youtube_channel_name', 'YT Chan'], ['channel_name', ''], ['youtube_category', 'Education'], ['category', 'Music']], cookie);
  row = db.prepare("SELECT * FROM streams WHERE name='Rot ON'").get();
  // Auto YouTube-event creation was removed: the flag is rejected with a
  // clear error and nothing is written (manual RTMP key is the only path).
  check('auto_youtube_event rejected cleanly, nothing written',
    /error=/.test(r.location) && !row, r.location);
  r = await post('/schedules', [['name', 'Rot OFF'], ['video_id', V], ['stream_key', 'ro-1111-2222'],
    ['schedule_type', 'once'], ['start_at', '2099-05-01T10:00'], ['title_playlist_id', T1], ['rotation_title_playlist_id', T2],
    ['youtube_channel_name', 'YT Chan'], ['channel_name', ''], ['youtube_category', 'Education'], ['category', 'Music']], cookie);
  row = db.prepare("SELECT * FROM streams WHERE name='Rot OFF'").get();
  check('YouTube event OFF: accordion values win, hidden YouTube values ignored',
    row && row.title_playlist_id === T1 && row.channel_name === null && row.category === 'Music', JSON.stringify(row));

  console.log('\n[10] Transaction: failing schedule insert leaves no orphan stream');
  r = await post('/schedules', [['name', 'Invalid Once'], ['video_id', V], ['stream_key', 'io-1111-2222'], ['schedule_type', 'once']], cookie);
  s0 = countStreams(); c0 = countSched();
  check('validation failure (missing start_at) -> error redirect', /error=/.test(r.location), r.location);
  check('validation failure leaves no orphan stream row (was a bug before)',
    !db.prepare("SELECT 1 FROM streams WHERE name='Invalid Once'").get());

  db.exec("CREATE TRIGGER t_force_sched_fail BEFORE INSERT ON schedules BEGIN SELECT RAISE(ABORT, 'forced failure'); END;");
  const plBefore = db.prepare('SELECT shuffle, loop_playlist FROM playlists WHERE id=?').get(PLV);
  r = await post('/schedules', [['name', 'Rollback Me'], ['source_type', 'playlist'], ['playlist_id', PLV], ['playlist_mode', 'acak'],
    ['stream_key', 'rb-1111-2222-3333'], ['schedule_type', 'once'], ['start_at', '2099-06-01T10:00']], cookie);
  check('forced schedule INSERT failure -> error redirect (no 500)', r.status === 302 && /error=/.test(r.location), r.location);
  check('stream INSERT rolled back (no orphan)', countStreams() === s0 && !db.prepare("SELECT 1 FROM streams WHERE name='Rollback Me'").get());
  check('schedule count unchanged', countSched() === c0);
  const plAfter = db.prepare('SELECT shuffle, loop_playlist FROM playlists WHERE id=?').get(PLV);
  check('playlist shuffle/loop UPDATE rolled back too', plAfter.shuffle === plBefore.shuffle && plAfter.loop_playlist === plBefore.loop_playlist, JSON.stringify(plAfter));
  r = await post('/schedules/' + seedSchedId + '/duplicate', [], cookie);
  check('duplicate under forced failure: rolled back, no orphan copy',
    /error=/.test(r.location) && countStreams() === s0 && countSched() === c0, r.location);
  db.exec('DROP TRIGGER t_force_sched_fail');

  r = await post('/schedules/' + seedSchedId + '/duplicate', [], cookie);
  check('duplicate works again after trigger removed (+1 stream, +1 schedule)',
    /notice=/.test(r.location) && countStreams() === s0 + 1 && countSched() === c0 + 1, r.location);
  r = await post('/schedules', [['name', 'After Rollback'], ['video_id', V], ['stream_key', 'ar-1111-2222'], ['schedule_type', 'once'], ['start_at', '2099-07-01T10:00']], cookie);
  check('normal creation still succeeds after rollback test', /notice=/.test(r.location), r.location);

  console.log('\n[11] Orphan scan on the temp DB');
  const orphans = db.prepare('SELECT COUNT(*) c FROM streams s WHERE NOT EXISTS (SELECT 1 FROM schedules sc WHERE sc.stream_id=s.id) AND s.name LIKE ?').get('Sched%').c
    + db.prepare("SELECT COUNT(*) c FROM streams WHERE name IN ('Rollback Me','Invalid Once','Bad Title PL','Wrong Type PL')").get().c;
  check('no orphan streams from scheduler-created sessions', orphans === 0, String(orphans));
}

main().then(() => finish(), (e) => { console.error('TEST CRASH:', e); failed++; finish(); });

function finish() {
  console.log('\nRESULT: ' + passed + ' passed, ' + failed + ' failed');
  try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch (_) {}
  process.exit(failed ? 1 : 0);
}
