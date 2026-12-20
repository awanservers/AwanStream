// Round 22 regression tests (re-reviewer playlist/judul):
//   Mayor 1: Edit Stream unrelated save converted recurring
//     -> once, rewrote garbage stop to NULL/unbounded, and
//     shifted legacy seconds, because unchanged detection
//     compared exact epochs while prefill is minute-precision
//     and garbage start/stop prefill blank. Garbage-start
//     streams could not even save a name change.
//   Mayor 2: uncheck/update addressed schedules by id only,
//     deleting/updating every duplicate-id twin.
// Fix: prefill-representation unchanged detection (row left
// untouched), physical row identity + GET/POST prefill token,
// ambiguous duplicate-id schedule actions rejected honestly.
//
//   node scripts/test-round22-edit-schedule-identity.js
// ISOLATION: better-sqlite3 redirected to a temp DB; scenarios
// run as child processes (db handle is a singleton).

const os = require('os');
const fs = require('fs');
const path = require('path');
const net = require('net');
const Module = require('module');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'awanstream-r22-'));
const TMP_DB = path.join(TMP_DIR, 'test.db');
const SCENARIO = process.env.R22_SCENARIO || 'main';
process.env.SESSION_SECRET = 'test-secret-r22';
process.env.NODE_ENV = 'test';
process.env.TZ = 'Asia/Jakarta';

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
const j = (v) => JSON.stringify(v, (k, x) =>
  (typeof x === 'bigint' ? String(x) : x));
function seedDb() {
  const Database = require('better-sqlite3');
  return new Database('ignored-redirected-to-temp');
}

// ---------- identity unit: WITHOUT ROWID / id-unique / token ----------
function scenarioIdentity() {
  const db = seedDb();
  const {
    resolveRowIdentity, encodeRowToken, matchRowToken,
  } = require(path.join(ROOT, 'src', 'rowIdentity'));
  // WITHOUT ROWID composite PK
  db.exec('CREATE TABLE wr(a TEXT, b INTEGER, val TEXT, PRIMARY KEY(a,b)) WITHOUT ROWID');
  db.exec("INSERT INTO wr VALUES ('x',1,'one'),('x',2,'two')");
  const wrId = resolveRowIdentity(db, 'wr');
  const wrRows = db.prepare('SELECT ' + wrId.selectSql() + ', * FROM wr')
    .safeIntegers(true).all();
  check('without-rowid identity is pk', wrId && wrId.kind === 'pk');
  const token = encodeRowToken(wrId, wrRows[0]);
  check('token matches its physical row',
    matchRowToken(wrId, wrRows, token).row === wrRows[0]);
  db.exec("UPDATE wr SET val='changed' WHERE a='x' AND b=1");
  const wrRows2 = db.prepare('SELECT ' + wrId.selectSql() + ', * FROM wr')
    .safeIntegers(true).all();
  const changed = matchRowToken(wrId, wrRows2, token);
  check('token rejects row changed since GET',
    !changed.row && changed.changed === true);
  check('garbage token invalid',
    matchRowToken(wrId, wrRows2, 'v1.bukan-token').invalid === true);
  // All rowid aliases shadowed -> id-unique; duplicate id not unique
  db.exec('CREATE TABLE shadowed(rowid INTEGER, _rowid_ INTEGER, '
    + 'oid INTEGER, id INTEGER, val TEXT)');
  db.exec('INSERT INTO shadowed VALUES (1,1,1,103,\'jan\'),(2,2,2,103,\'mar\')');
  const shId = resolveRowIdentity(db, 'shadowed');
  const shRows = db.prepare('SELECT ' + shId.selectSql() + ', * FROM shadowed')
    .safeIntegers(true).all();
  check('shadowed rowid falls back to id-unique',
    shId && shId.kind === 'id-unique');
  check('duplicate id is not unique (mutation must refuse)',
    shId.isUnique(db, shRows[0]) === false);
  // NULL id + int64 id on a plain rowid table stay distinct
  db.exec('CREATE TABLE plain(id INTEGER, val TEXT)');
  db.prepare('INSERT INTO plain VALUES (NULL, ?)').run('null-id');
  db.prepare('INSERT INTO plain VALUES (?, ?)').run(9007199254740993n, 'int64');
  const plId = resolveRowIdentity(db, 'plain');
  const plRows = db.prepare('SELECT ' + plId.selectSql() + ', * FROM plain')
    .safeIntegers(true).all();
  check('null/int64 rows have distinct physical keys',
    plId.rowKey(plRows[0]) !== plId.rowKey(plRows[1])
    && plId.isUnique(db, plRows[0]) && plId.isUnique(db, plRows[1]));
  db.close();
}

// ---------- healthy scheduler tick ----------
function scenarioHealthy() {
  const fakeDb = seedDb();
  fakeDb.exec('CREATE TABLE schedules(id INTEGER, stream_id INTEGER, '
    + 'status TEXT, paused INTEGER, schedule_type TEXT, '
    + 'daily_time_start TEXT, daily_time_stop TEXT, mode_duration TEXT, '
    + 'duration_hours REAL, repeat_days TEXT, date_range_start TEXT, '
    + 'date_range_end TEXT, start_at TEXT, stop_at TEXT, last_error TEXT)');
  fakeDb.exec('CREATE TABLE streams(id INTEGER, video_id INTEGER, '
    + 'playlist_id INTEGER, audio_id INTEGER, status TEXT, '
    + 'rtmp_url TEXT, stream_key TEXT)');
  fakeDb.exec('CREATE TABLE videos(id INTEGER, filename TEXT, status TEXT)');
  fakeDb.exec('CREATE TABLE audio_tracks(id INTEGER, filename TEXT, status TEXT)');
  fakeDb.exec('CREATE TABLE playlists(id INTEGER, type TEXT)');
  fakeDb.exec("INSERT INTO streams VALUES (1,1,NULL,NULL,'idle','rtmp://x','k')");
  fakeDb.exec("INSERT INTO videos VALUES (1,'a.mp4','ready')");
  fakeDb.exec('INSERT INTO schedules(id,stream_id,status,paused,'
    + 'schedule_type,start_at,stop_at) VALUES '
    + "(1,1,'pending',0,'once','2026-12-20T12:00:00.000Z',"
    + "'2026-12-20T20:00:00.000Z')");
  const scheduler = require(path.join(ROOT, 'src', 'scheduler'));
  const started = [];
  const sm = {
    isRunning: () => false,
    startStream: (s) => started.push(s.id),
    stopStream: () => {},
  };
  const logs = [];
  const origErr = console.error;
  console.error = (...a) => logs.push(a.map(String).join(' '));
  try {
    scheduler.tick(fakeDb, sm, 'UTC', new Date('2026-12-20T12:30:00Z'));
  } finally { console.error = origErr; }
  check('healthy ISO schedule starts, no error logs',
    started.join(',') === '1' && logs.length === 0, logs.join(' | '));
  fakeDb.close();
}

// ---------- HTTP ----------
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port; srv.close(() => resolve(p));
    });
    srv.on('error', reject);
  });
}
async function scenarioHttp() {
  const port = await freePort();
  process.env.PORT = String(port);
  const base = 'http://127.0.0.1:' + port;
  require(path.join(ROOT, 'app.js'));
  const { db } = require(path.join(ROOT, 'src', 'db'));
  const bcrypt = require('bcryptjs');
  db.prepare('INSERT INTO users (username, password_hash) VALUES (?, ?)')
    .run('tester', bcrypt.hashSync('secret123', 4));
  const V = Number(db.prepare(
    "INSERT INTO videos (title, filename, status) VALUES ('Vid','v.mp4','ready')")
    .run().lastInsertRowid);
  const mkStream = (name, playlistId) => Number(db.prepare(
    'INSERT INTO streams (name, video_id, playlist_id, platform, rtmp_url, stream_key, status) '
    + "VALUES (?,?,?,'custom','rtmp://host.example/live','key-1111-2222','idle')")
    .run(name, V, playlistId || null).lastInsertRowid);
  // Legacy schedules table without PK: duplicate/NULL ids possible.
  db.exec('DROP TABLE schedules');
  db.exec('CREATE TABLE schedules(id INTEGER, stream_id INTEGER, '
    + 'start_at TEXT, stop_at TEXT, status TEXT, schedule_type TEXT, '
    + 'daily_time_start TEXT, daily_time_stop TEXT, mode_duration TEXT, '
    + 'duration_hours REAL, repeat_days TEXT, date_range_start TEXT, '
    + 'date_range_end TEXT, playlist_pattern TEXT, paused INTEGER, '
    + 'last_error TEXT, created_at TEXT)');
  const insSch = db.prepare('INSERT INTO schedules '
    + '(id,stream_id,start_at,stop_at,status,schedule_type,'
    + 'daily_time_start,daily_time_stop,mode_duration,paused) '
    + 'VALUES (?,?,?,?,?,?,?,?,?,0)');
  const rowsOf = (streamId) => db.prepare(
    'SELECT rowid AS _rid, * FROM schedules WHERE stream_id=? '
    + 'ORDER BY start_at').safeIntegers(true).all(streamId);

  const A = mkStream('Stream A'); // daily + garbage stop
  insSch.run(201, A, '2099-01-02T12:00:00Z', 'sampah', 'pending', 'daily', '19:00', null, 'fixed');
  const A2 = mkStream('Stream A2'); // same, saved without token
  insSch.run(202, A2, '2099-01-02T12:00:00Z', 'sampah', 'pending', 'daily', '19:00', null, 'fixed');
  const B = mkStream('Stream B'); // legacy seconds + fraction
  insSch.run(203, B, '2099-01-02T12:00:30.123Z', '2099-01-02T14:00:45.999Z', 'pending', 'daily', '19:00', '21:00', 'fixed');
  const C = mkStream('Stream C'); // garbage start + stop
  insSch.run(204, C, 'sampah', 'juga sampah', 'pending', 'once', null, null, 'fixed');
  const D = mkStream('Stream D'); // explicit change target + later row
  insSch.run(205, D, '2099-01-02T12:00:00Z', '2099-01-02T14:00:00Z', 'pending', 'daily', '19:00', '21:00', 'fixed');
  insSch.run(206, D, '2099-03-01T12:00:00Z', '2099-03-01T14:00:00Z', 'pending', 'once', null, null, 'fixed');
  const E = mkStream('Stream E'); // duplicate id 103 Jan/Mar
  insSch.run(103, E, '2099-01-10T12:00:00Z', '2099-01-10T14:00:00Z', 'pending', 'once', null, null, 'fixed');
  insSch.run(103, E, '2099-03-10T12:00:00Z', '2099-03-10T14:00:00Z', 'pending', 'once', null, null, 'fixed');
  const F = mkStream('Stream F'); // token stale between GET-POST
  insSch.run(207, F, '2099-01-02T12:00:00Z', '2099-01-02T14:00:00Z', 'pending', 'once', null, null, 'fixed');
  const G = mkStream('Stream G'); // NULL id + int64 id
  insSch.run(null, G, '2099-01-10T12:00:00Z', '2099-01-10T14:00:00Z', 'pending', 'once', null, null, 'fixed');
  db.prepare('INSERT INTO schedules (id,stream_id,start_at,stop_at,'
    + 'status,schedule_type,paused) VALUES (?,?,?,?,?,?,0)')
    .run(9007199254740993n, G, '2099-03-10T12:00:00Z',
      '2099-03-10T14:00:00Z', 'pending', 'once');
  // Playlist stream with daily + garbage stop
  const P = Number(db.prepare(
    "INSERT INTO playlists (name, type) VALUES ('PL','video')")
    .run().lastInsertRowid);
  db.prepare('INSERT INTO playlist_items (playlist_id, video_id, position) '
    + 'VALUES (?,?,0)').run(P, V);
  const H = mkStream('Stream H', P);
  insSch.run(208, H, '2099-01-02T12:00:00Z', 'sampah', 'pending', 'daily', '19:00', null, 'fixed');
  // Schedules-page duplicate id 104 (delete ambiguity) + edit-unchanged row
  const I = mkStream('Stream I');
  insSch.run(104, I, '2099-01-10T12:00:00Z', '2099-01-10T14:00:00Z', 'pending', 'once', null, null, 'fixed');
  insSch.run(104, I, '2099-03-10T12:00:00Z', '2099-03-10T14:00:00Z', 'pending', 'once', null, null, 'fixed');
  const J = mkStream('Stream J');
  insSch.run(209, J, '2099-01-02T12:00:30Z', 'sampah', 'pending', 'once', null, null, 'fixed');
  const K = mkStream('Stream K'); // offset start + space stop shapes
  insSch.run(210, K, '2099-01-02T19:00:30+07:00', '2099-01-02 14:00:45', 'pending', 'daily', '19:00', '21:00', 'fixed');
  const L = mkStream('Stream L'); // date-only start, no stop
  insSch.run(211, L, '2099-01-02', null, 'pending', 'once', null, null, 'fixed');
  const M = mkStream('Stream M'); // recurring schedules-edit unchanged
  insSch.run(212, M, '2099-01-02T12:00:30Z', '2099-01-02T14:00:45Z', 'pending', 'daily', '19:00', '21:00', 'fixed');

  const form = (pairs) => new URLSearchParams(pairs).toString();
  let csrfToken = '';
  const cookiesOf = (r) => r.headers.getSetCookie()
    .map((c) => c.split(';')[0]).join('; ');
  const loginPage = await fetch(base + '/login', { redirect: 'manual' });
  const loginHtml = await loginPage.text();
  csrfToken = (/name="_csrf" value="([^"]+)"/.exec(loginHtml) || [])[1] || '';
  const anon = cookiesOf(loginPage);
  const loginRes = await fetch(base + '/login', {
    method: 'POST', redirect: 'manual',
    headers: { cookie: anon, 'content-type': 'application/x-www-form-urlencoded' },
    body: form([['username', 'tester'], ['password', 'secret123'],
      ['_csrf', csrfToken]]),
  });
  await loginRes.text();
  const cookie = cookiesOf(loginRes) || anon;
  const home = await fetch(base + '/', { headers: { cookie }, redirect: 'manual' });
  const homeHtml = await home.text();
  csrfToken = (/name="csrf-token" content="([^"]+)"/.exec(homeHtml) || [])[1]
    || csrfToken;
  const get = async (p) => {
    const r = await fetch(base + p, { headers: { cookie }, redirect: 'manual' });
    return { status: r.status, text: await r.text() };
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
  const tokenFor = (html, streamId) => {
    const idx = html.indexOf('data-stream-id="' + streamId + '"');
    if (idx < 0) return '';
    const m = /data-stream-schedule-token="([^"]*)"/.exec(html.slice(idx, idx + 3000));
    return m ? m[1] : '';
  };
  const editBody = (name, extra) => [
    ['name', name], ['video_id', String(V)], ['platform', 'custom'],
    ['rtmp_url', 'rtmp://host.example/live'], ...extra];
  const nameOf = (id) => db.prepare(
    'SELECT name FROM streams WHERE id=?').get(id).name;

  const single = await get('/streams/single');
  check('single page renders with schedule tokens',
    single.status === 200 && tokenFor(single.text, A).startsWith('v1.'));
  check('garbage-start stream flagged scheduled + start-invalid',
    single.text.includes('data-stream-schedule-start-invalid="1"'));
  check('garbage-stop stream flagged stop-invalid',
    single.text.includes('data-stream-schedule-stop-invalid="1"'));
  const active = await get('/streams');
  check('active page renders', active.status === 200);

  // Mayor 1A: daily + garbage stop, rename with exact prefill + token
  let r = await post('/streams/' + A + '/edit', editBody('Stream A Baru', [
    ['schedule_enabled', '1'], ['start_at', '2099-01-02T19:00'],
    ['stop_at', ''], ['schedule_token', tokenFor(single.text, A)]]));
  let row = rowsOf(A)[0];
  check('daily garbage-stop rename keeps recurring + garbage stop',
    /notice=/.test(r.location) && nameOf(A) === 'Stream A Baru'
    && row.schedule_type === 'daily' && row.stop_at === 'sampah'
    && row.start_at === '2099-01-02T12:00:00Z',
    r.location + ' ' + j(row));
  // Mayor 1A without token (direct prefill repost)
  r = await post('/streams/' + A2 + '/edit', editBody('Stream A2 Baru', [
    ['schedule_enabled', '1'], ['start_at', '2099-01-02T19:00'],
    ['stop_at', '']]));
  row = rowsOf(A2)[0];
  check('daily garbage-stop rename without token also unchanged',
    /notice=/.test(r.location) && row.schedule_type === 'daily'
    && row.stop_at === 'sampah', r.location + ' ' + j(row));
  // Mayor 1B: legacy seconds/fraction preserved
  r = await post('/streams/' + B + '/edit', editBody('Stream B Baru', [
    ['schedule_enabled', '1'], ['start_at', '2099-01-02T19:00'],
    ['stop_at', '2099-01-02T21:00'],
    ['schedule_token', tokenFor(single.text, B)]]));
  row = rowsOf(B)[0];
  check('legacy seconds/fraction preserved on unrelated edit',
    /notice=/.test(r.location) && row.schedule_type === 'daily'
    && row.start_at === '2099-01-02T12:00:30.123Z'
    && row.stop_at === '2099-01-02T14:00:45.999Z',
    r.location + ' ' + j(row));
  // Garbage start: rename saves, schedule untouched
  r = await post('/streams/' + C + '/edit', editBody('Stream C Baru', [
    ['schedule_enabled', '1'], ['start_at', ''], ['stop_at', ''],
    ['schedule_token', tokenFor(single.text, C)]]));
  row = rowsOf(C)[0];
  check('garbage-start rename saves, schedule untouched',
    /notice=/.test(r.location) && nameOf(C) === 'Stream C Baru'
    && row.start_at === 'sampah' && row.stop_at === 'juga sampah',
    r.location + ' ' + j(row));
  // Explicit time change: only target row, becomes once
  r = await post('/streams/' + D + '/edit', editBody('Stream D', [
    ['schedule_enabled', '1'], ['start_at', '2099-01-02T20:00'],
    ['stop_at', '2099-01-02T22:00'],
    ['schedule_token', tokenFor(single.text, D)]]));
  const dRows = rowsOf(D);
  check('explicit change updates target to once, later row untouched',
    /notice=/.test(r.location) && dRows[0].schedule_type === 'once'
    && dRows[0].start_at === '2099-01-02T13:00:00.000Z'
    && dRows[1].start_at === '2099-03-01T12:00:00Z',
    r.location + ' ' + j(dRows));
  // Mayor 2: duplicate id 103 uncheck deletes Jan only (with token)
  r = await post('/streams/' + E + '/edit', editBody('Stream E', [
    ['schedule_token', tokenFor(single.text, E)]]));
  let eRows = rowsOf(E);
  check('uncheck duplicate id deletes prefilled Jan only',
    /notice=/.test(r.location) && eRows.length === 1
    && eRows[0].start_at === '2099-03-10T12:00:00Z',
    r.location + ' ' + j(eRows));
  // Recreate Jan twin; update via changed time without token
  insSch.run(103, E, '2099-01-10T12:00:00Z', '2099-01-10T14:00:00Z', 'pending', 'once', null, null, 'fixed');
  r = await post('/streams/' + E + '/edit', editBody('Stream E', [
    ['schedule_enabled', '1'], ['start_at', '2099-01-11T19:00'],
    ['stop_at', '2099-01-11T21:00']]));
  eRows = rowsOf(E);
  check('update duplicate id changes Jan only, Mar untouched',
    /notice=/.test(r.location) && eRows.length === 2
    && eRows[0].start_at === '2099-01-11T12:00:00.000Z'
    && eRows[1].start_at === '2099-03-10T12:00:00Z',
    r.location + ' ' + j(eRows));
  // NULL id target, int64 twin survives uncheck
  r = await post('/streams/' + G + '/edit', editBody('Stream G', [
    ['schedule_token', tokenFor(single.text, G)]]));
  const gRows = rowsOf(G);
  check('uncheck NULL-id row only, int64 row survives',
    /notice=/.test(r.location) && gRows.length === 1
    && gRows[0].id === 9007199254740993n,
    r.location + ' ' + j(gRows));
  // Token stale: row changed between GET and POST -> honest fail, no write
  const fToken = tokenFor(single.text, F);
  db.prepare("UPDATE schedules SET start_at='2099-02-02T12:00:00Z' "
    + 'WHERE stream_id=?').run(F);
  r = await post('/streams/' + F + '/edit', editBody('Stream F Baru', [
    ['schedule_enabled', '1'], ['start_at', '2099-01-02T19:00'],
    ['stop_at', '2099-01-02T21:00'], ['schedule_token', fToken]]));
  check('stale token fails honestly, stream + schedule untouched',
    /error=/.test(r.location) && nameOf(F) === 'Stream F'
    && rowsOf(F)[0].start_at === '2099-02-02T12:00:00Z', r.location);
  // Invalid token -> honest fail
  r = await post('/streams/' + F + '/edit', editBody('Stream F Baru', [
    ['schedule_enabled', '1'], ['start_at', '2099-02-02T19:00'],
    ['stop_at', '2099-02-02T21:00'], ['schedule_token', 'v1.junk']]));
  check('invalid token fails honestly, no write',
    /error=/.test(r.location) && nameOf(F) === 'Stream F', r.location);
  // Playlist stream: daily garbage stop rename unchanged
  const playlistPage = await get('/streams/playlist');
  r = await post('/streams/' + H + '/edit', [
    ['name', 'Stream H Baru'], ['video_id', String(V)],
    ['playlist_id', String(P)], ['playlist_mode', 'urut'],
    ['platform', 'custom'], ['rtmp_url', 'rtmp://host.example/live'],
    ['schedule_enabled', '1'], ['start_at', '2099-01-02T19:00'],
    ['stop_at', ''], ['schedule_token', tokenFor(playlistPage.text, H)]]);
  row = rowsOf(H)[0];
  check('playlist daily garbage-stop rename keeps schedule',
    /notice=/.test(r.location) && nameOf(H) === 'Stream H Baru'
    && row.schedule_type === 'daily' && row.stop_at === 'sampah',
    r.location + ' ' + j(row));
  // Offset/space legacy shapes: prefill repost keeps exact stored text
  r = await post('/streams/' + K + '/edit', editBody('Stream K Baru', [
    ['schedule_enabled', '1'], ['start_at', '2099-01-02T19:00'],
    ['stop_at', '2099-01-02T21:00'],
    ['schedule_token', tokenFor(single.text, K)]]));
  row = rowsOf(K)[0];
  check('offset/space shapes preserved on unrelated edit',
    /notice=/.test(r.location) && row.schedule_type === 'daily'
    && row.start_at === '2099-01-02T19:00:30+07:00'
    && row.stop_at === '2099-01-02 14:00:45',
    r.location + ' ' + j(row));
  // Date-only start prefill 07:00 WIB, blank stop = unchanged
  r = await post('/streams/' + L + '/edit', editBody('Stream L Baru', [
    ['schedule_enabled', '1'], ['start_at', '2099-01-02T07:00'],
    ['stop_at', ''], ['schedule_token', tokenFor(single.text, L)]]));
  row = rowsOf(L)[0];
  check('date-only start preserved on unrelated edit',
    /notice=/.test(r.location) && row.start_at === '2099-01-02'
    && row.stop_at === null, r.location + ' ' + j(row));
  // Schedules page: duplicate id delete without token ambiguous
  r = await post('/schedules/104/delete', []);
  check('schedules delete duplicate id without token rejected, both kept',
    /error=/.test(decodeURIComponent(r.location))
    && rowsOf(I).length === 2, r.location);
  const schedPage = await get('/schedules');
  check('schedules page renders tokens', schedPage.status === 200
    && schedPage.text.includes('name="schedule_token"'));
  const { resolveRowIdentity, encodeRowToken } = require(
    path.join(ROOT, 'src', 'rowIdentity'));
  const identity = resolveRowIdentity(db, 'schedules');
  const janRow = db.prepare('SELECT ' + identity.selectSql() + ', * '
    + 'FROM schedules WHERE stream_id=? ORDER BY start_at')
    .safeIntegers(true).all(I)[0];
  r = await post('/schedules/104/delete', [
    ['schedule_token', encodeRowToken(identity, janRow, { tz: 'Asia/Jakarta' })]]);
  const iRows = rowsOf(I);
  check('schedules delete with token removes Jan only',
    /notice=/.test(r.location) && iRows.length === 1
    && iRows[0].start_at === '2099-03-10T12:00:00Z',
    r.location + ' ' + j(iRows));
  // Schedules edit reposting prefill: seconds + garbage stop kept
  r = await post('/schedules/209/edit', [
    ['schedule_type', 'once'], ['start_at', '2099-01-02T19:00'],
    ['stop_at', '']]);
  row = rowsOf(J)[0];
  check('schedules edit unchanged prefill keeps seconds + garbage stop',
    /notice=/.test(r.location)
    && row.start_at === '2099-01-02T12:00:30Z'
    && row.stop_at === 'sampah',
    r.location + ' ' + j(row));
  // Schedules edit recurring prefill repost: occurrence seconds kept
  r = await post('/schedules/212/edit', [
    ['schedule_type', 'daily'], ['daily_time_start', '19:00'],
    ['mode_duration', 'fixed'], ['daily_time_stop', '21:00'],
    ['date_range_start', ''], ['date_range_end', '']]);
  row = rowsOf(M)[0];
  check('schedules edit recurring unchanged keeps occurrence seconds',
    /notice=/.test(r.location)
    && row.start_at === '2099-01-02T12:00:30Z'
    && row.stop_at === '2099-01-02T14:00:45Z',
    r.location + ' ' + j(row));
}

async function main() {
  const scenarios = {
    identity: scenarioIdentity,
    healthy: scenarioHealthy,
    http: scenarioHttp,
  };
  if (SCENARIO === 'main') {
    for (const name of Object.keys(scenarios)) {
      const res = spawnSync(process.execPath, [__filename], {
        env: { ...process.env, R22_SCENARIO: name },
        encoding: 'utf8',
        timeout: 120000,
      });
      for (const line of (res.stdout || '').split('\n')) {
        if (line.trim()) console.log('  [' + name + '] ' + line);
      }
      if (res.stderr) {
        console.log('  [' + name + ' stderr] ' + res.stderr.slice(0, 800));
      }
      check('child scenario ' + name + ' passes', res.status === 0,
        'exit=' + res.status);
    }
  } else {
    await scenarios[SCENARIO]();
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch (_) {}
  process.exit(failed ? 1 : 0);
}
main().catch((err) => {
  console.error(err && err.stack || err);
  process.exit(1);
});
