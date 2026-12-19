// Stream routes/UI regression tests:
//   - playlist Loop checkbox broken both ways (create ignored it, edit
//     stored loop_video=1 and locked ffmpeg on the first video)
//   - playlist_mode mutated the shared playlist row (and did so before
//     later validation could reject the request)
//   - credentials inside the RTMP URL (user:pass@host, ?token=) were
//     accepted and rendered back into HTML / logs
//   - playlist type was not validated on stream create/edit
//
//   node scripts/test-stream-routes.js
//
// ISOLATION: same pattern as test-batch1.js — better-sqlite3 is redirected
// to a throw-away temp database before app.js loads.

const os = require('os');
const fs = require('fs');
const path = require('path');
const net = require('net');
const Module = require('module');

const ROOT = path.join(__dirname, '..');
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'awanstream-routes-'));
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
  // ---- unit: shared RTMP helper -------------------------------------------
  console.log('\n[0] rtmpUrl helper');
  const { assertValidRtmpUrl, sanitizeRtmpUrl, redactRtmpCredentials } = require(path.join(ROOT, 'src', 'rtmpUrl'));
  const rejects = (u) => { try { assertValidRtmpUrl(u); return false; } catch (_) { return true; } };
  check('plain rtmp URL accepted', !rejects('rtmp://x.rtmp.youtube.com/live2'));
  check('user:pass@host rejected', rejects('rtmp://user:s3cret@host.example/live'));
  check('user@host rejected', rejects('rtmps://user@host.example/live'));
  check('?token= rejected', rejects('rtmp://host.example/live?token=abc123'));
  check('fragment rejected', rejects('rtmp://host.example/live#frag'));
  check('non-rtmp scheme rejected', rejects('https://host.example/live'));
  check('sanitize strips credentials+query',
    sanitizeRtmpUrl('rtmp://user:s3cret@host.example/live?token=abc') === 'rtmp://host.example/live');
  check('redact strips credentials from log text',
    !redactRtmpCredentials('Opening rtmp://user:s3cret@host/live?token=abc for writing').includes('s3cret')
    && !redactRtmpCredentials('Opening rtmp://user:s3cret@host/live?token=abc').includes('abc'));

  const port = await freePort();
  process.env.PORT = String(port);
  process.env.SESSION_SECRET = 'test-secret-stream-routes';
  process.env.NODE_ENV = 'test';
  const base = 'http://127.0.0.1:' + port;

  require(path.join(ROOT, 'app.js'));
  const { db } = require(path.join(ROOT, 'src', 'db'));
  const bcrypt = require('bcryptjs');
  check('DB handle points at temp file', path.resolve(db.name) === path.resolve(TMP_DB), db.name);
  check('streams has playlist_shuffle/playlist_loop columns',
    db.prepare('PRAGMA table_info(streams)').all().some((c) => c.name === 'playlist_shuffle')
    && db.prepare('PRAGMA table_info(streams)').all().some((c) => c.name === 'playlist_loop'));

  db.prepare('INSERT INTO users (username, password_hash) VALUES (?, ?)')
    .run('tester', bcrypt.hashSync('secret123', 4));
  const V = Number(db.prepare("INSERT INTO videos (title, filename, status) VALUES ('Vid One','v1.mp4','ready')").run().lastInsertRowid);
  const PL = Number(db.prepare("INSERT INTO playlists (name, type, shuffle, loop_playlist) VALUES ('PL Video','video',0,1)").run().lastInsertRowid);
  db.prepare('INSERT INTO playlist_items (playlist_id, video_id, position) VALUES (?,?,1)').run(PL, V);
  const TITLE_PL = Number(db.prepare("INSERT INTO playlists (name, type) VALUES ('Titles','title')").run().lastInsertRowid);
  const THUMB_PL = Number(db.prepare("INSERT INTO playlists (name, type) VALUES ('Thumbs','thumbnail')").run().lastInsertRowid);
  const plRow = () => db.prepare('SELECT shuffle, loop_playlist FROM playlists WHERE id=?').get(PL);
  const streamByName = (n) => db.prepare('SELECT * FROM streams WHERE name=?').get(n);
  const countStreams = () => db.prepare('SELECT COUNT(*) c FROM streams').get().c;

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
  const cookie = await login();
  const plCreate = (name, extra = []) => [
    ['name', name], ['playlist_id', PL], ['platform', 'custom'],
    ['rtmp_url', 'rtmp://host.example/live'], ['stream_key', 'key-1111-2222'], ...extra,
  ];

  console.log('\n[1] Create playlist stream: mode is per-stream, loop_video forced 0');
  let r = await post('/streams', plCreate('PL Acak', [['playlist_mode', 'acak'], ['loop_video', '1']]), cookie);
  check('create acak -> notice', /notice=/.test(r.location), r.location);
  let s = streamByName('PL Acak');
  check('loop_video stored 0 despite posted 1', s && s.loop_video === 0, s && String(s.loop_video));
  check('mode stored on stream (shuffle=1, loop=1)', s && s.playlist_shuffle === 1 && s.playlist_loop === 1,
    s && (s.playlist_shuffle + '/' + s.playlist_loop));
  check('shared playlist unchanged', plRow().shuffle === 0 && plRow().loop_playlist === 1, JSON.stringify(plRow()));

  r = await post('/streams', plCreate('PL Tanpa Loop', [['playlist_mode', 'tanpa_loop']]), cookie);
  s = streamByName('PL Tanpa Loop');
  check('second stream tanpa_loop (shuffle=0, loop=0)', s && s.playlist_shuffle === 0 && s.playlist_loop === 0);
  check('first stream mode untouched', streamByName('PL Acak').playlist_shuffle === 1);
  check('shared playlist still unchanged', plRow().shuffle === 0 && plRow().loop_playlist === 1);

  console.log('\n[2] Rejected create mutates nothing (validation before write)');
  const before = countStreams();
  r = await post('/streams', plCreate('PL Bad Schedule', [
    ['playlist_mode', 'acak'], ['schedule_enabled', '1'],
  ]), cookie);
  check('invalid schedule -> error', /error=/.test(r.location), r.location);
  check('no stream row written', countStreams() === before && !streamByName('PL Bad Schedule'));
  check('playlist not mutated by rejected request', plRow().shuffle === 0 && plRow().loop_playlist === 1);

  console.log('\n[3] RTMP credentials rejected on create/edit/schedule');
  r = await post('/streams', [
    ['name', 'PL Cred'], ['playlist_id', PL], ['platform', 'custom'],
    ['rtmp_url', 'rtmp://user:s3cret@host.example/live'], ['stream_key', 'key-1111-2222'],
  ], cookie);
  check('create user:pass@ rejected', /error=/.test(r.location) && !streamByName('PL Cred'), r.location);
  check('error does not echo the password', !decodeURIComponent(r.location).includes('s3cret'));
  r = await post('/streams', [
    ['name', 'PL Token'], ['playlist_id', PL], ['platform', 'custom'],
    ['rtmp_url', 'rtmp://host.example/live?token=abc123'], ['stream_key', 'key-1111-2222'],
  ], cookie);
  check('create ?token= rejected', /error=/.test(r.location) && !streamByName('PL Token'), r.location);

  const acakId = streamByName('PL Acak').id;
  r = await post('/streams/' + acakId + '/edit', [
    ['name', 'PL Acak'], ['playlist_id', PL], ['platform', 'custom'],
    ['rtmp_url', 'rtmp://user:s3cret@host.example/live'],
  ], cookie);
  check('edit user:pass@ rejected, row unchanged',
    /error=/.test(r.location) && streamByName('PL Acak').rtmp_url === 'rtmp://host.example/live', r.location);

  const schedBefore = db.prepare('SELECT COUNT(*) c FROM schedules').get().c;
  r = await post('/schedules', [
    ['name', 'Sched Cred'], ['playlist_id', PL], ['playlist_mode', 'acak'],
    ['platform', 'custom'], ['rtmp_url', 'rtmp://host.example/live?token=abc123'],
    ['stream_key', 'key-3333'], ['schedule_type', 'once'], ['start_at', '2099-01-01T10:00'],
  ], cookie);
  check('schedule create ?token= rejected, nothing written',
    /error=/.test(r.location) && !streamByName('Sched Cred')
    && db.prepare('SELECT COUNT(*) c FROM schedules').get().c === schedBefore, r.location);

  console.log('\n[4] Schedule create stores mode per-stream too');
  r = await post('/schedules', [
    ['name', 'Sched Acak'], ['playlist_id', PL], ['playlist_mode', 'acak'],
    ['platform', 'custom'], ['rtmp_url', 'rtmp://host.example/live'],
    ['stream_key', 'key-4444'], ['schedule_type', 'once'], ['start_at', '2099-01-01T10:00'],
  ], cookie);
  s = streamByName('Sched Acak');
  check('schedule stream created with mode columns',
    /notice=/.test(r.location) && s && s.playlist_shuffle === 1 && s.playlist_loop === 1 && s.loop_video === 0, r.location);
  check('shared playlist unchanged by schedule', plRow().shuffle === 0 && plRow().loop_playlist === 1);

  console.log('\n[5] Playlist type validation on create/edit');
  r = await post('/streams', [
    ['name', 'Wrong Source'], ['playlist_id', TITLE_PL], ['platform', 'custom'],
    ['rtmp_url', 'rtmp://host.example/live'], ['stream_key', 'key-5555'],
  ], cookie);
  check('title playlist as source rejected', /error=/.test(r.location) && !streamByName('Wrong Source'), r.location);
  r = await post('/streams', plCreate('Wrong Title', [['title_playlist_id', PL]]), cookie);
  check('video playlist as title playlist rejected', /error=/.test(r.location) && !streamByName('Wrong Title'), r.location);
  r = await post('/streams', plCreate('Wrong Thumb', [['thumbnail_playlist_id', TITLE_PL]]), cookie);
  check('title playlist as thumbnail playlist rejected', /error=/.test(r.location) && !streamByName('Wrong Thumb'), r.location);
  r = await post('/streams', plCreate('Right Types', [
    ['title_playlist_id', TITLE_PL], ['thumbnail_playlist_id', THUMB_PL], ['playlist_mode', 'urut'],
  ]), cookie);
  check('correct title/thumbnail types accepted', /notice=/.test(r.location) && !!streamByName('Right Types'), r.location);

  console.log('\n[6] Edit playlist stream: loop_video never stored 1, mode updates');
  r = await post('/streams/' + acakId + '/edit', [
    ['name', 'PL Acak Edited'], ['playlist_id', PL], ['platform', 'custom'],
    ['rtmp_url', 'rtmp://host.example/live'], ['loop_video', '1'], ['playlist_mode', 'tanpa_loop'],
  ], cookie);
  s = streamByName('PL Acak Edited');
  check('edit -> notice', /notice=/.test(r.location), r.location);
  check('loop_video stays 0 after edit with checkbox posted', s && s.loop_video === 0);
  check('mode updated per-stream (0/0)', s && s.playlist_shuffle === 0 && s.playlist_loop === 0);
  check('shared playlist unchanged by edit', plRow().shuffle === 0 && plRow().loop_playlist === 1);

  r = await post('/streams/' + acakId + '/edit', [
    ['name', 'Should Not Stick'], ['playlist_id', PL], ['platform', 'custom'],
    ['rtmp_url', 'rtmp://host.example/live'], ['schedule_enabled', '1'],
  ], cookie);
  check('edit with invalid schedule rejected before UPDATE',
    /error=/.test(r.location) && !!streamByName('PL Acak Edited') && !streamByName('Should Not Stick'), r.location);

  console.log('\n[7] Legacy credential URL never rendered to HTML or log');
  const legacyId = Number(db.prepare(`INSERT INTO streams
    (name, video_id, playlist_id, platform, rtmp_url, stream_key, loop_video, status)
    VALUES ('Legacy Cred', ?, ?, 'custom', 'rtmp://user:s3cret@host.example/live?token=abc123', 'key-legacy', 0, 'idle')`)
    .run(V, PL).lastInsertRowid);
  for (const p of ['/streams/playlist', '/streams', '/schedules']) {
    const page = await get(p, cookie);
    check('GET ' + p + ' has no URL password/token',
      page.status === 200 && !page.text.includes('s3cret') && !page.text.includes('abc123'),
      'status=' + page.status);
  }
  const plPage = await get('/streams/playlist', cookie);
  check('data-stream-rtmp-url sanitized', plPage.text.includes('data-stream-rtmp-url="rtmp://host.example/live"'));
  check('edit form offers playlist_mode select, no loop_video checkbox',
    plPage.text.includes('name="playlist_mode"') && !plPage.text.includes('name="loop_video"'));

  const logPath = path.join(ROOT, 'logs', 'stream-' + legacyId + '.log');
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  fs.writeFileSync(logPath, 'Opening rtmp://user:s3cret@host.example/live?token=abc123/key-legacy for writing\n');
  try {
    const log = await get('/streams/' + legacyId + '/log', cookie);
    check('log endpoint redacts URL credentials + key',
      log.status === 200 && !log.text.includes('s3cret') && !log.text.includes('abc123') && !log.text.includes('key-legacy'),
      log.text.slice(0, 120));
  } finally {
    try { fs.unlinkSync(logPath); } catch (_) {}
  }
}

main().then(() => finish(), (e) => { console.error('TEST CRASH:', e); failed++; finish(); });

function finish() {
  console.log('\nRESULT: ' + passed + ' passed, ' + failed + ' failed');
  try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch (_) {}
  process.exit(failed ? 1 : 0);
}
