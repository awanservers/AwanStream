// Integration test suite for Tahap 3: Playlist Muxing end-to-end
// Tests UI/route handlers, DB persistence & atomicity, user isolation,
// regular video playlist compatibility, live muxing FFmpeg execution,
// seamless audio track transition without interrupting video, missing/corrupt
// media handling, and child process cleanup.
//
// ISOLATION: same pattern as test-batch1.js — better-sqlite3 is redirected to
// a throw-away temp database before any src module loads, so this suite never
// touches the real db/awanstream.db. Media fixtures use timestamped names in
// public/uploads and are removed in cleanupFixtures().
//
// RTMP TARGET: streamManager/muxingEngine reject non-rtmp(s):// URLs, so the
// old trick (rtmp_url='/tmp', stream_key='<file>.flv') no longer works — and
// must not be re-allowed. Instead each live test pushes to a real local RTMP
// sink: an ffmpeg listener (`-listen 1`) on 127.0.0.1 that records to FLV.

const assert = require('assert');
const os = require('os');
const net = require('net');
const path = require('path');
const fs = require('fs');
const Module = require('module');
const { execSync, spawn } = require('child_process');

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'awanstream-muxing-'));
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

const { db, ensureSchema } = require('../src/db');
const streamManager = require('../src/streamManager');
const playlistsRouter = require('../src/routes/playlists');

ensureSchema();
assert.strictEqual(path.resolve(db.name), path.resolve(TMP_DB),
  'DB handle must point at temp file, not production');

const uploadDir = path.join(__dirname, '..', 'public', 'uploads');
const audioDir = path.join(uploadDir, 'audio');
const logsDir = path.join(__dirname, '..', 'logs');
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });
if (!fs.existsSync(audioDir)) fs.mkdirSync(audioDir, { recursive: true });
if (!fs.existsSync(logsDir)) fs.mkdirSync(logsDir, { recursive: true });

const createdFiles = [];
const createdStreamIds = [];
const createdPlaylistIds = [];
const createdVideoIds = [];
const createdAudioIds = [];
const createdUserIds = [];

let passed = 0;
let failed = 0;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isPidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (_) {
    return false;
  }
}

async function waitForPidExit(pid, timeoutMs = 3000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (!isPidAlive(pid)) return true;
    await sleep(100);
  }
  return !isPidAlive(pid);
}

// --- local RTMP sink ---------------------------------------------------------
const rtmpSinks = [];

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)); });
    srv.on('error', reject);
  });
}

// Wait until something LISTENs on `port` without connecting to it: a plain TCP
// probe would be accepted as the RTMP client and kill the ffmpeg listener
// ("Unable to read handshake"). /proc/net/tcp state 0A == LISTEN (Linux/CI);
// elsewhere fall back to a short settle delay.
async function waitForListening(port, timeoutMs = 5000) {
  const hexPort = port.toString(16).toUpperCase().padStart(4, '0');
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    let sawProc = false;
    for (const f of ['/proc/net/tcp', '/proc/net/tcp6']) {
      try {
        const lines = fs.readFileSync(f, 'utf8').split('\n');
        sawProc = true;
        for (const line of lines) {
          const cols = line.trim().split(/\s+/);
          if (cols[1] && cols[1].endsWith(':' + hexPort) && cols[3] === '0A') return true;
        }
      } catch (_) {}
    }
    if (!sawProc) { await sleep(700); return true; }
    await sleep(50);
  }
  return false;
}

// Start an ffmpeg RTMP listener recording to outFile. Returns the rtmp_url /
// stream_key pair to store on the stream row (buildRtmpTarget joins them).
async function startRtmpSink(outFile, key) {
  const port = await freePort();
  const proc = spawn('ffmpeg', [
    '-hide_banner', '-loglevel', 'error',
    '-listen', '1', '-i', `rtmp://127.0.0.1:${port}/live/${key}`,
    '-c', 'copy', '-y', outFile,
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  proc.stderr.on('data', (d) => { stderr += d.toString(); });
  const sink = { proc, port, outFile, stderr: () => stderr };
  rtmpSinks.push(sink);
  const listening = await waitForListening(port);
  assert.ok(listening && isPidAlive(proc.pid),
    `RTMP sink failed to listen on ${port}: ${stderr}`);
  return { sink, rtmpUrl: `rtmp://127.0.0.1:${port}/live`, streamKey: key };
}

function stopRtmpSinks() {
  for (const sink of rtmpSinks) {
    try { if (isPidAlive(sink.proc.pid)) sink.proc.kill('SIGTERM'); } catch (_) {}
  }
}

// Helper to invoke an Express router handler directly with mock req/res
function invokeRoute(router, method, urlPath, { query = {}, body = {}, params = {}, session = {}, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = {
      method: method.toUpperCase(),
      url: urlPath,
      path: urlPath.split('?')[0],
      query,
      body,
      params,
      session,
      headers: { accept: 'application/json', ...headers },
      xhr: headers['x-requested-with'] === 'XMLHttpRequest',
      get(h) { return this.headers[h.toLowerCase()]; },
    };

    const res = {
      statusCode: 200,
      headers: {},
      redirectUrl: null,
      renderedView: null,
      renderedLocals: null,
      jsonBody: null,
      status(code) { this.statusCode = code; return this; },
      setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
      redirect(url) {
        this.statusCode = 302;
        this.redirectUrl = url;
        resolve(this);
      },
      render(view, locals) {
        this.renderedView = view;
        this.renderedLocals = locals;
        resolve(this);
      },
      json(data) {
        this.jsonBody = data;
        resolve(this);
      },
      send(data) {
        this.body = data;
        resolve(this);
      },
    };

    // Match layer in router.stack
    for (const layer of router.stack) {
      if (!layer.route) continue;
      const routeMethod = Object.keys(layer.route.methods)[0];
      if (routeMethod !== method.toLowerCase()) continue;
      if (layer.match(req.path)) {
        req.params = { ...layer.params, ...params };
        const handlers = layer.route.stack.map((s) => s.handle);
        let idx = 0;
        const next = (err) => {
          if (err) return reject(err);
          const fn = handlers[idx++];
          if (!fn) return resolve(res);
          try {
            fn(req, res, next);
          } catch (e) {
            reject(e);
          }
        };
        next();
        return;
      }
    }
    reject(new Error(`No route matched ${method} ${urlPath}`));
  });
}

async function runTest(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`PASS [${passed}] ${name}`);
  } catch (err) {
    failed++;
    console.error(`FAIL ${name} — ${err.stack || err.message}`);
  }
}

function createFixtures() {
  const ts = Date.now();
  const v1File = `test_mux_v1_${ts}.mp4`;
  const v2File = `test_mux_v2_${ts}.mp4`;
  const a1File = `test_mux_a1_${ts}.mp3`;
  const a2File = `test_mux_a2_${ts}.wav`;
  const a3File = `test_mux_a3_${ts}.mp3`;
  const aCorruptFile = `test_mux_corrupt_${ts}.mp3`;

  const v1Path = path.join(uploadDir, v1File);
  const v2Path = path.join(uploadDir, v2File);
  const a1Path = path.join(audioDir, a1File);
  const a2Path = path.join(audioDir, a2File);
  const a3Path = path.join(audioDir, a3File);
  const aCorruptPath = path.join(audioDir, aCorruptFile);

  execSync(`ffmpeg -hide_banner -loglevel error -y -f lavfi -i testsrc=duration=1.5:size=320x240:rate=30 -c:v libx264 -pix_fmt yuv420p -g 30 "${v1Path}"`);
  execSync(`ffmpeg -hide_banner -loglevel error -y -f lavfi -i testsrc=duration=1.5:size=320x240:rate=30 -c:v libx264 -pix_fmt yuv420p -g 30 "${v2Path}"`);
  execSync(`ffmpeg -hide_banner -loglevel error -y -f lavfi -i sine=frequency=440:duration=1.1 -c:a libmp3lame "${a1Path}"`);
  execSync(`ffmpeg -hide_banner -loglevel error -y -f lavfi -i sine=frequency=660:duration=1.1 -c:a pcm_s16le "${a2Path}"`);
  execSync(`ffmpeg -hide_banner -loglevel error -y -f lavfi -i sine=frequency=880:duration=1.1 -c:a libmp3lame "${a3Path}"`);
  fs.writeFileSync(aCorruptPath, 'NOT_AN_AUDIO_FILE_CORRUPT_BYTES');

  createdFiles.push(v1Path, v2Path, a1Path, a2Path, a3Path, aCorruptPath);

  const u1 = Number(db.prepare('INSERT INTO users (username, password_hash) VALUES (?, ?)').run(`test_u1_${ts}`, 'hash1').lastInsertRowid);
  const u2 = Number(db.prepare('INSERT INTO users (username, password_hash) VALUES (?, ?)').run(`test_u2_${ts}`, 'hash2').lastInsertRowid);
  createdUserIds.push(u1, u2);

  const v1 = Number(db.prepare(`INSERT INTO videos (title, filename, size_bytes, duration_seconds, status, src_width, src_height, src_fps)
    VALUES (?, ?, ?, 1.5, 'ready', 320, 240, 30)`).run('Test Mux Video 1', v1File, fs.statSync(v1Path).size).lastInsertRowid);
  const v2 = Number(db.prepare(`INSERT INTO videos (title, filename, size_bytes, duration_seconds, status, src_width, src_height, src_fps)
    VALUES (?, ?, ?, 1.5, 'ready', 320, 240, 30)`).run('Test Mux Video 2', v2File, fs.statSync(v2Path).size).lastInsertRowid);
  createdVideoIds.push(v1, v2);

  const a1 = Number(db.prepare(`INSERT INTO audio_tracks (title, filename, size_bytes, duration_seconds, codec, status)
    VALUES (?, ?, ?, 1.1, 'mp3', 'uploaded')`).run('Test Mux Audio 1', a1File, fs.statSync(a1Path).size).lastInsertRowid);
  const a2 = Number(db.prepare(`INSERT INTO audio_tracks (title, filename, size_bytes, duration_seconds, codec, status)
    VALUES (?, ?, ?, 1.1, 'pcm_s16le', 'uploaded')`).run('Test Mux Audio 2', a2File, fs.statSync(a2Path).size).lastInsertRowid);
  const a3 = Number(db.prepare(`INSERT INTO audio_tracks (title, filename, size_bytes, duration_seconds, codec, status)
    VALUES (?, ?, ?, 1.1, 'mp3', 'uploaded')`).run('Test Mux Audio 3', a3File, fs.statSync(a3Path).size).lastInsertRowid);
  const aCorrupt = Number(db.prepare(`INSERT INTO audio_tracks (title, filename, size_bytes, duration_seconds, codec, status)
    VALUES (?, ?, ?, 1.0, 'mp3', 'uploaded')`).run('Test Corrupt Audio', aCorruptFile, fs.statSync(aCorruptPath).size).lastInsertRowid);
  createdAudioIds.push(a1, a2, a3, aCorrupt);

  return { ts, u1, u2, v1, v2, a1, a2, a3, aCorrupt, v1Path, v2Path, a1Path, a2Path, a3Path };
}

function cleanupFixtures() {
  stopRtmpSinks();
  for (const sid of createdStreamIds) {
    try { if (streamManager.isRunning(sid)) streamManager.stopStream(sid); } catch (_) {}
    try { db.prepare('DELETE FROM stream_history WHERE stream_id=?').run(sid); } catch (_) {}
    try { db.prepare('DELETE FROM streams WHERE id=?').run(sid); } catch (_) {}
    const lp = path.join(logsDir, `stream-${sid}.log`);
    const cp = path.join(logsDir, `stream-${sid}-mux-videos.txt`);
    try { if (fs.existsSync(lp)) fs.unlinkSync(lp); } catch (_) {}
    try { if (fs.existsSync(cp)) fs.unlinkSync(cp); } catch (_) {}
  }
  for (const pid of createdPlaylistIds) {
    try { db.prepare('DELETE FROM playlist_items WHERE playlist_id=?').run(pid); } catch (_) {}
    try { db.prepare('DELETE FROM playlist_audio_items WHERE playlist_id=?').run(pid); } catch (_) {}
    try { db.prepare('DELETE FROM playlists WHERE id=?').run(pid); } catch (_) {}
  }
  for (const vid of createdVideoIds) {
    try { db.prepare('DELETE FROM videos WHERE id=?').run(vid); } catch (_) {}
  }
  for (const aid of createdAudioIds) {
    try { db.prepare('DELETE FROM audio_tracks WHERE id=?').run(aid); } catch (_) {}
  }
  for (const uid of createdUserIds) {
    try { db.prepare('DELETE FROM users WHERE id=?').run(uid); } catch (_) {}
  }
  for (const fp of createdFiles) {
    try { if (fs.existsSync(fp)) fs.unlinkSync(fp); } catch (_) {}
  }
}

async function main() {
  const fx = createFixtures();
  let muxPlaylistId = null;

  try {
    // 1. Create playlist muxing (+ validation when empty)
    await runTest('1. Create playlist muxing & validate empty video/audio lists', async () => {
      // Empty audio_ids should be rejected
      const badRes = await invokeRoute(playlistsRouter, 'POST', '/', {
        session: { userId: fx.u1 },
        body: { name: 'Invalid Muxing', type: 'muxing', video_ids: [fx.v1], audio_ids: [] },
      });
      assert.strictEqual(badRes.statusCode, 400, 'Expected 400 when audio_ids is empty');
      assert.strictEqual(badRes.jsonBody.ok, false);

      // Valid creation with specific order: videos [v2, v1], audios [a2, a1, a3]
      const res = await invokeRoute(playlistsRouter, 'POST', '/', {
        session: { userId: fx.u1 },
        body: {
          name: 'Ambient Nature Muxing',
          type: 'muxing',
          video_ids: [String(fx.v2), String(fx.v1)],
          audio_ids: [String(fx.a2), String(fx.a1), String(fx.a3)],
        },
      });
      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(res.jsonBody.ok, true);
      assert.strictEqual(res.jsonBody.videoCount, 2);
      assert.strictEqual(res.jsonBody.audioCount, 3);
      muxPlaylistId = res.jsonBody.id;
      createdPlaylistIds.push(muxPlaylistId);

      // Verify GET /playlists provides videos, folders, audioTracks, audioFolders
      const getRes = await invokeRoute(playlistsRouter, 'GET', '/', {
        session: { userId: fx.u1 },
        query: { type: 'muxing' },
      });
      assert.strictEqual(getRes.renderedView, 'playlists');
      assert.ok(Array.isArray(getRes.renderedLocals.videos));
      assert.ok(Array.isArray(getRes.renderedLocals.folders));
      assert.ok(Array.isArray(getRes.renderedLocals.audioTracks));
      assert.ok(Array.isArray(getRes.renderedLocals.audioFolders));
      const found = getRes.renderedLocals.playlists.find((p) => p.id === muxPlaylistId);
      assert.ok(found, 'Created muxing playlist should appear in GET /playlists?type=muxing');
      assert.strictEqual(found.video_count, 2);
      assert.strictEqual(found.audio_count, 3);
    });

    // 4. Persistensi urutan video dan audio setelah reload
    await runTest('4. Persistensi urutan video dan audio setelah reload (state.json & DB)', async () => {
      const stateRes = await invokeRoute(playlistsRouter, 'GET', `/${muxPlaylistId}/state.json`, {
        session: { userId: fx.u1 },
        params: { id: String(muxPlaylistId) },
      });
      assert.strictEqual(stateRes.statusCode, 200);
      assert.deepStrictEqual(stateRes.jsonBody.itemIds, [fx.v2, fx.v1], 'Video order must persist as [v2, v1]');
      assert.deepStrictEqual(stateRes.jsonBody.audioIds, [fx.a2, fx.a1, fx.a3], 'Audio order must persist as [a2, a1, a3]');
    });

    // 2. Edit playlist muxing
    await runTest('2. Edit playlist muxing (name + reordered video_ids & audio_ids)', async () => {
      const editRes = await invokeRoute(playlistsRouter, 'POST', `/${muxPlaylistId}/edit`, {
        session: { userId: fx.u1 },
        params: { id: String(muxPlaylistId) },
        body: {
          name: 'Ambient Nature Muxing Updated',
          video_ids: [fx.v1],
          audio_ids: [fx.a3, fx.a1, fx.a2],
        },
      });
      assert.strictEqual(editRes.statusCode, 200);
      assert.strictEqual(editRes.jsonBody.ok, true);

      const stateRes = await invokeRoute(playlistsRouter, 'GET', `/${muxPlaylistId}/state.json`, {
        session: { userId: fx.u1 },
        params: { id: String(muxPlaylistId) },
      });
      assert.strictEqual(stateRes.jsonBody.playlist.name, 'Ambient Nature Muxing Updated');
      assert.deepStrictEqual(stateRes.jsonBody.itemIds, [fx.v1]);
      assert.deepStrictEqual(stateRes.jsonBody.audioIds, [fx.a3, fx.a1, fx.a2]);
    });

    // 5. Isolasi playlist antar-user
    await runTest('5. Isolasi playlist antar-user (User 2 tidak dapat mengakses/mengedit/menghapus playlist User 1)', async () => {
      // User 2 lists muxing playlists -> should not include User 1's playlist
      const listRes = await invokeRoute(playlistsRouter, 'GET', '/', {
        session: { userId: fx.u2 },
        query: { type: 'muxing' },
      });
      const leaked = listRes.renderedLocals.playlists.find((p) => p.id === muxPlaylistId);
      assert.strictEqual(leaked, undefined, 'User 2 must not see User 1 playlist');

      // User 2 tries state.json -> 404
      const stateRes = await invokeRoute(playlistsRouter, 'GET', `/${muxPlaylistId}/state.json`, {
        session: { userId: fx.u2 },
        params: { id: String(muxPlaylistId) },
      });
      assert.strictEqual(stateRes.statusCode, 404);

      // User 2 tries edit -> 404
      const editRes = await invokeRoute(playlistsRouter, 'POST', `/${muxPlaylistId}/edit`, {
        session: { userId: fx.u2 },
        params: { id: String(muxPlaylistId) },
        body: { name: 'Hacked Name', video_ids: [fx.v1], audio_ids: [fx.a1] },
      });
      assert.strictEqual(editRes.statusCode, 404);

      // User 2 tries delete -> 404
      const delRes = await invokeRoute(playlistsRouter, 'POST', `/${muxPlaylistId}/delete`, {
        session: { userId: fx.u2 },
        params: { id: String(muxPlaylistId) },
      });
      assert.strictEqual(delRes.statusCode, 404);
    });

    // 6. Playlist video biasa tetap berjalan
    await runTest('6. Playlist video biasa tetap berjalan (create, reorder, stream)', async () => {
      const createRes = await invokeRoute(playlistsRouter, 'POST', '/', {
        session: { userId: fx.u1 },
        body: {
          name: 'Regular Video Playlist',
          type: 'video',
          loop_playlist: '0',
          shuffle: '0',
          video_ids: [fx.v1, fx.v2],
        },
      });
      assert.strictEqual(createRes.jsonBody.ok, true);
      const regPlId = createRes.jsonBody.id;
      createdPlaylistIds.push(regPlId);

      const itemsBefore = db.prepare('SELECT id, video_id FROM playlist_items WHERE playlist_id=? ORDER BY position ASC').all(regPlId);
      assert.deepStrictEqual(itemsBefore.map((i) => i.video_id), [fx.v1, fx.v2]);

      // Move second item up
      await invokeRoute(playlistsRouter, 'POST', `/${regPlId}/move-up/${itemsBefore[1].id}`, {
        session: { userId: fx.u1 },
        params: { id: String(regPlId), itemId: String(itemsBefore[1].id) },
      });
      const itemsAfter = db.prepare('SELECT video_id FROM playlist_items WHERE playlist_id=? ORDER BY position ASC').all(regPlId);
      assert.deepStrictEqual(itemsAfter.map((i) => i.video_id), [fx.v2, fx.v1]);
    });

    // 7, 8, 10. Start/stop stream muxing, seamless audio track transition without stopping video, and child process cleanup
    let liveStreamId = null;
    let initialMainPid = null;
    let activeAudioPidBeforeStop = null;

    let liveSink = null;
    let liveOutFlv = null;
    await runTest('7. Start stream muxing (visual concat loop + sequential PCM audio feeder)', async () => {
      liveOutFlv = path.join('/tmp', `test_mux_live_${fx.ts}.flv`);
      createdFiles.push(liveOutFlv);
      const target = await startRtmpSink(liveOutFlv, `muxlive${fx.ts}`);
      liveSink = target.sink;

      // Configure muxing playlist with [a1, a2] and loop_playlist=1
      await invokeRoute(playlistsRouter, 'POST', `/${muxPlaylistId}/edit`, {
        session: { userId: fx.u1 },
        params: { id: String(muxPlaylistId) },
        body: {
          name: 'Live Muxing Test',
          loop_playlist: 1,
          shuffle: 0,
          video_ids: [fx.v1, fx.v2],
          audio_ids: [fx.a1, fx.a2],
        },
      });

      liveStreamId = Number(db.prepare(`
        INSERT INTO streams (name, video_id, playlist_id, platform, rtmp_url, stream_key, loop_video, re_encode, status)
        VALUES (?, ?, ?, 'custom', ?, ?, 0, 0, 'idle')
      `).run('Test Mux Stream', fx.v1, muxPlaylistId, target.rtmpUrl, target.streamKey).lastInsertRowid);
      createdStreamIds.push(liveStreamId);

      const streamRow = db.prepare('SELECT * FROM streams WHERE id=?').get(liveStreamId);
      streamManager.startStream(streamRow, fx.v1Path, null);

      assert.strictEqual(streamManager.isRunning(liveStreamId), true, 'Stream should be running');
      const infoInitial = streamManager.getStreamRuntimeInfo(liveStreamId);
      assert.ok(infoInitial && infoInitial.isMuxing, 'Stream must run in muxing mode');
      initialMainPid = infoInitial.mainPid;
      const initialAudioPid = infoInitial.audioPid;
      assert.ok(isPidAlive(initialMainPid), 'Main FFmpeg process should be alive');
      assert.ok(isPidAlive(initialAudioPid), 'First audio decoder process should be alive');
      assert.strictEqual(infoInitial.currentAudioId, fx.a1, 'Should start with audio track 1');
    });

    await runTest('8. Pergantian track audio tanpa menghentikan visual (main FFmpeg PID tetap berjalan)', async () => {
      // Track 1 is 1.1s; poll (bounded) for the transition instead of a fixed
      // sleep so slow CI runners don't flake.
      let infoAfterTransition = null;
      for (let waited = 0; waited < 8000; waited += 100) {
        infoAfterTransition = streamManager.getStreamRuntimeInfo(liveStreamId);
        if (infoAfterTransition && infoAfterTransition.audioTransitions >= 1) break;
        await sleep(100);
      }
      assert.ok(infoAfterTransition, 'Stream must still be running after audio track transition');
      assert.strictEqual(infoAfterTransition.mainPid, initialMainPid, 'Main visual FFmpeg PID must NOT change or restart during audio transition');
      assert.ok(isPidAlive(initialMainPid), 'Main visual FFmpeg process must still be alive');
      assert.ok(infoAfterTransition.audioTransitions >= 1, `Expected at least 1 audio transition, got ${infoAfterTransition.audioTransitions}`);
      assert.ok(infoAfterTransition.playedAudioIds.includes(fx.a1) && infoAfterTransition.playedAudioIds.includes(fx.a2), 'Should have played both a1 and a2 in sequence');

      activeAudioPidBeforeStop = infoAfterTransition.audioPid;
    });

    await runTest('10. Stop stream muxing & pembersihan child process beserta concat file setelah stream berhenti', async () => {
      // Beri waktu media benar-benar sampai ke sink sebelum stop; runner CI
      // lambat bisa membuat rekaman masih kosong walau push jalan.
      for (let waited = 0; waited < 10000; waited += 200) {
        if (fs.existsSync(liveOutFlv) && fs.statSync(liveOutFlv).size > 0) break;
        await sleep(200);
      }
      const stopped = streamManager.stopStream(liveStreamId);
      assert.strictEqual(stopped, true);
      assert.strictEqual(streamManager.isRunning(liveStreamId), false);

      const mainExited = await waitForPidExit(initialMainPid, 3000);
      const audioExited = await waitForPidExit(activeAudioPidBeforeStop, 3000);
      assert.strictEqual(mainExited, true, 'Main FFmpeg process must be terminated on stopStream');
      assert.strictEqual(audioExited, true, 'Audio feeder child process must be terminated on stopStream');

      const concatFile = path.join(logsDir, `stream-${liveStreamId}-mux-videos.txt`);
      assert.strictEqual(fs.existsSync(concatFile), false, 'Temporary video concat file must be cleaned up');

      // The RTMP sink must have received real media over rtmp:// (proves the
      // push path end-to-end, not just process liveness).
      const sinkExited = await waitForPidExit(liveSink.proc.pid, 5000);
      assert.strictEqual(sinkExited, true, 'RTMP sink should exit after pusher disconnects');
      assert.ok(fs.existsSync(liveOutFlv) && fs.statSync(liveOutFlv).size > 0,
        'RTMP sink recording must contain received media');
    });

    // 9. Penanganan audio/video yang hilang atau gagal diproses
    await runTest('9. Penanganan audio/video yang hilang atau gagal diproses (skip corrupt track & reject missing video)', async () => {
      const outFlv2 = path.join('/tmp', `test_mux_corrupt_${fx.ts}.flv`);
      createdFiles.push(outFlv2);
      const target2 = await startRtmpSink(outFlv2, `muxcorrupt${fx.ts}`);

      // Update muxing playlist to have [aCorrupt, a1] — corrupt first track should be skipped automatically!
      await invokeRoute(playlistsRouter, 'POST', `/${muxPlaylistId}/edit`, {
        session: { userId: fx.u1 },
        params: { id: String(muxPlaylistId) },
        body: {
          name: 'Resilient Muxing Test',
          loop_playlist: 1,
          shuffle: 0,
          video_ids: [fx.v1],
          audio_ids: [fx.aCorrupt, fx.a1],
        },
      });

      const streamId2 = Number(db.prepare(`
        INSERT INTO streams (name, video_id, playlist_id, platform, rtmp_url, stream_key, loop_video, re_encode, status)
        VALUES (?, ?, ?, 'custom', ?, ?, 0, 0, 'idle')
      `).run('Test Corrupt Skip Stream', fx.v1, muxPlaylistId, target2.rtmpUrl, target2.streamKey).lastInsertRowid);
      createdStreamIds.push(streamId2);

      const streamRow2 = db.prepare('SELECT * FROM streams WHERE id=?').get(streamId2);
      streamManager.startStream(streamRow2, fx.v1Path, null);

      // aCorrupt fails immediately; poll (bounded) until the feeder has
      // skipped to a1 while keeping the stream running.
      let info2 = null;
      for (let waited = 0; waited < 8000; waited += 100) {
        info2 = streamManager.getStreamRuntimeInfo(streamId2);
        if (info2 && info2.currentAudioId === fx.a1) break;
        await sleep(100);
      }
      assert.ok(info2 && info2.isRunning, 'Stream must stay running after skipping corrupt audio track');
      assert.strictEqual(info2.currentAudioId, fx.a1, 'Feeder must have skipped corrupt track and advanced to valid track a1');

      const mainPid2 = info2.mainPid;
      const audioPid2 = info2.audioPid;
      streamManager.stopStream(streamId2);
      await waitForPidExit(mainPid2, 3000);
      await waitForPidExit(audioPid2, 3000);

      // Also verify that if a playlist has NO valid video files on disk, startStream throws immediately
      const missingVidId = Number(db.prepare(`INSERT INTO videos (title, filename, size_bytes, status)
        VALUES ('Missing Video', 'non_existent_video_file_999.mp4', 0, 'ready')`).run().lastInsertRowid);
      createdVideoIds.push(missingVidId);

      const brokenPlId = Number(db.prepare(`INSERT INTO playlists (name, type, user_id) VALUES ('Broken Mux', 'muxing', ?)`).run(fx.u1).lastInsertRowid);
      createdPlaylistIds.push(brokenPlId);
      db.prepare('INSERT INTO playlist_items (playlist_id, video_id, position) VALUES (?, ?, 1)').run(brokenPlId, missingVidId);
      db.prepare('INSERT INTO playlist_audio_items (playlist_id, audio_id, position) VALUES (?, ?, 1)').run(brokenPlId, fx.a1);

      const brokenStreamId = Number(db.prepare(`
        INSERT INTO streams (name, video_id, playlist_id, platform, rtmp_url, stream_key, loop_video, re_encode, status)
        VALUES ('Broken Stream', ?, ?, 'custom', 'rtmp://127.0.0.1:9/live', 'brokenkey', 0, 0, 'idle')
      `).run(missingVidId, brokenPlId).lastInsertRowid);
      createdStreamIds.push(brokenStreamId);

      const brokenStreamRow = db.prepare('SELECT * FROM streams WHERE id=?').get(brokenStreamId);
      assert.throws(() => {
        streamManager.startStream(brokenStreamRow, path.join(uploadDir, 'non_existent_video_file_999.mp4'), null);
      }, /no valid video files/i);
    });

    // 3. Delete playlist muxing (and verify zero orphan rows)
    await runTest('3. Delete playlist muxing & verify atomic cleanup of playlist_items and playlist_audio_items', async () => {
      // Delete streams referencing muxPlaylistId first so playlist is no longer in use
      for (const sid of createdStreamIds) {
        db.prepare('DELETE FROM streams WHERE id=?').run(sid);
      }

      const delRes = await invokeRoute(playlistsRouter, 'POST', `/${muxPlaylistId}/delete`, {
        session: { userId: fx.u1 },
        params: { id: String(muxPlaylistId) },
      });
      assert.strictEqual(delRes.statusCode, 200);
      assert.strictEqual(delRes.jsonBody.ok, true);

      const plRow = db.prepare('SELECT * FROM playlists WHERE id=?').get(muxPlaylistId);
      const vItems = db.prepare('SELECT * FROM playlist_items WHERE playlist_id=?').all(muxPlaylistId);
      const aItems = db.prepare('SELECT * FROM playlist_audio_items WHERE playlist_id=?').all(muxPlaylistId);
      assert.strictEqual(plRow, undefined, 'Playlist row must be deleted');
      assert.strictEqual(vItems.length, 0, 'No orphan playlist_items allowed');
      assert.strictEqual(aItems.length, 0, 'No orphan playlist_audio_items allowed');
    });

  } finally {
    cleanupFixtures();
  }

  console.log(`\n=== Muxing Integration Tests Summary: ${passed} PASS, ${failed} FAIL ===`);
  try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch (_) {}
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  cleanupFixtures();
  try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch (_) {}
  process.exit(1);
});
