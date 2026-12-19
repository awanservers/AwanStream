// Regression suite for stream-engine majors:
//  - stop -> start race (old ffmpeg exit must not write over new session,
//    incl. muxing), deferred start while old process terminates
//  - playlist advance timer vs manual start / edit during the window
//  - audio overlay replace / video without audio must terminate
//  - ffmpeg spawn failure must not stick at status='running'
//  - failed manual start must not cancel a pending retry
//  - retry budget resets on manual start and after a stable run
//  - shuffle respects loop_playlist=0
//  - log redaction across chunk boundaries, old keys in tailLog,
//    log stream errors must not crash the app
//
// ISOLATION: same pattern as test-muxing.js — better-sqlite3 redirected
// to a throw-away temp database before any src module loads. Live tests
// push to a real local RTMP sink (ffmpeg -listen) on 127.0.0.1.

const assert = require('assert');
const os = require('os');
const net = require('net');
const path = require('path');
const fs = require('fs');
const Module = require('module');
const { execSync, spawn } = require('child_process');

// Shorten the stable-run window so the retry-reset test is fast.
// Must be set before streamManager loads.
process.env.AWANSTREAM_RETRY_STABLE_MS = '1500';

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'awanstream-engine-'));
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
const { createLogRedactor, makeRedactingStream } = require('../src/stream/logRedactor');
const { createRetryPolicy } = require('../src/stream/retryPolicy');

ensureSchema();
assert.strictEqual(path.resolve(db.name), path.resolve(TMP_DB),
  'DB handle must point at temp file, not production');

const uploadDir = path.join(__dirname, '..', 'public', 'uploads');
const audioDir = path.join(uploadDir, 'audio');
const logsDir = path.join(__dirname, '..', 'logs');
for (const d of [uploadDir, audioDir, logsDir]) fs.mkdirSync(d, { recursive: true });

const createdFiles = [];
const createdStreamIds = [];
const sinks = [];
let passed = 0;
let failed = 0;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, timeoutMs, label) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const v = fn();
    if (v) return v;
    await sleep(100);
  }
  throw new Error(`timeout waiting for ${label}`);
}

function isPidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (_) { return false; }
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

// --- local RTMP sink (same approach as test-muxing.js) ----------------------
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)); });
    srv.on('error', reject);
  });
}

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

async function startRtmpSink(key) {
  const port = await freePort();
  const outFile = path.join(TMP_DIR, `sink-${key}.flv`);
  const proc = spawn('ffmpeg', [
    '-hide_banner', '-loglevel', 'error',
    '-listen', '1', '-i', `rtmp://127.0.0.1:${port}/live/${key}`,
    '-c', 'copy', '-y', outFile,
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  proc.stderr.on('data', (d) => { stderr += d.toString(); });
  sinks.push(proc);
  const listening = await waitForListening(port);
  assert.ok(listening && isPidAlive(proc.pid), `RTMP sink failed on ${port}: ${stderr}`);
  return { proc, rtmpUrl: `rtmp://127.0.0.1:${port}/live`, streamKey: key };
}

// --- fixtures ----------------------------------------------------------------
const ts = Date.now();
function makeVideoFile(name, { audio = true, seconds = 2 } = {}) {
  const filename = `test_engine_${name}_${ts}.mp4`;
  const filePath = path.join(uploadDir, filename);
  const audioArgs = audio
    ? `-f lavfi -i sine=frequency=440:duration=${seconds} -c:a aac -shortest`
    : '';
  execSync(`ffmpeg -hide_banner -loglevel error -y -f lavfi -i testsrc=duration=${seconds}:size=320x240:rate=30 ${audioArgs} -c:v libx264 -pix_fmt yuv420p -g 30 "${filePath}"`);
  createdFiles.push(filePath);
  return { filename, filePath };
}

function makeFakeFile(name) {
  const filename = `test_engine_${name}_${ts}.mp4`;
  const filePath = path.join(uploadDir, filename);
  fs.writeFileSync(filePath, 'not-a-real-video');
  createdFiles.push(filePath);
  return { filename, filePath };
}

function insertVideo(title, filename, hasAudio = 1) {
  return Number(db.prepare(
    "INSERT INTO videos (title, filename, status, has_audio) VALUES (?, ?, 'ready', ?)"
  ).run(title, filename, hasAudio).lastInsertRowid);
}

function insertStream(fields) {
  const row = {
    name: 'engine test', video_id: null, playlist_id: null, platform: 'custom',
    rtmp_url: 'rtmp://127.0.0.1:1/live', stream_key: 'testkey',
    loop_video: 0, re_encode: 0, status: 'idle',
    audio_id: null, audio_mode: 'mix', audio_volume: '0.3',
    ...fields,
  };
  const id = Number(db.prepare(`
    INSERT INTO streams (name, video_id, playlist_id, platform, rtmp_url, stream_key,
      loop_video, re_encode, status, audio_id, audio_mode, audio_volume)
    VALUES (@name, @video_id, @playlist_id, @platform, @rtmp_url, @stream_key,
      @loop_video, @re_encode, @status, @audio_id, @audio_mode, @audio_volume)
  `).run(row).lastInsertRowid);
  createdStreamIds.push(id);
  return db.prepare('SELECT * FROM streams WHERE id=?').get(id);
}

function streamRow(id) {
  return db.prepare('SELECT * FROM streams WHERE id=?').get(id);
}

async function main() {
  const vLoop = makeVideoFile('loop', { audio: true, seconds: 2 });
  const vNoAudio = makeVideoFile('noaudio', { audio: false, seconds: 2 });
  const vLong = makeVideoFile('long', { audio: true, seconds: 6 });
  const fake1 = makeFakeFile('fake1');
  const fake2 = makeFakeFile('fake2');
  const fake3 = makeFakeFile('fake3');

  const audioFilename = `test_engine_overlay_${ts}.mp3`;
  const audioPath = path.join(audioDir, audioFilename);
  execSync(`ffmpeg -hide_banner -loglevel error -y -f lavfi -i sine=frequency=660:duration=2 -c:a libmp3lame "${audioPath}"`);
  createdFiles.push(audioPath);
  const audioId = Number(db.prepare(
    "INSERT INTO audio_tracks (title, filename, status) VALUES ('overlay', ?, 'uploaded')"
  ).run(audioFilename).lastInsertRowid);

  const vLoopId = insertVideo('loop', vLoop.filename, 1);
  const vNoAudioId = insertVideo('noaudio', vNoAudio.filename, 0);
  const vLongId = insertVideo('long', vLong.filename, 1);
  const fake1Id = insertVideo('fake1', fake1.filename, 1);
  const fake2Id = insertVideo('fake2', fake2.filename, 1);
  const fake3Id = insertVideo('fake3', fake3.filename, 1);

  // --- unit: log redaction ---------------------------------------------------
  await runTest('log redaction holds secret split across chunks', async () => {
    let out = '';
    const fakeStream = {
      write(t) { out += t; },
      end() {},
      on() {},
    };
    const secret = 'supersecretkey123';
    const safe = makeRedactingStream(fakeStream, secret);
    safe.write(Buffer.from(`Opening 'rtmp://host/live/${secret.slice(0, 7)}`));
    assert.ok(!out.includes(secret.slice(0, 7)), 'secret prefix leaked before chunk completed');
    safe.write(Buffer.from(`${secret.slice(7)}' for writing\n`));
    safe.end();
    assert.ok(!out.includes(secret), `secret leaked: ${out}`);
    assert.ok(out.includes('***REDACTED***'), `marker missing: ${out}`);
    // write after end must not throw
    safe.write('late');
    safe.end();
  });

  await runTest('tailLog redacts old rotated key and current key', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'awanstream-log-'));
    const fakeDb = {
      prepare: () => ({ get: () => ({ stream_key: 'currentkey456' }) }),
    };
    const redactor = createLogRedactor({ db: fakeDb, logsDir: dir });
    fs.writeFileSync(path.join(dir, 'stream-7.log'),
      "Opening 'rtmp://a.rtmp.youtube.com/live2/oldkey789' for writing\n" +
      'target rtmp://host/live/currentkey456 done\n');
    const tail = redactor.tailLog(7);
    assert.ok(!tail.includes('oldkey789'), `old key leaked: ${tail}`);
    assert.ok(!tail.includes('currentkey456'), `current key leaked: ${tail}`);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await runTest('log stream error does not crash the app', async () => {
    // logsDir pointing at a regular file makes createWriteStream fail
    // asynchronously with ENOTDIR; unhandled that would throw.
    const fileAsDir = path.join(TMP_DIR, 'not-a-dir');
    fs.writeFileSync(fileAsDir, 'x');
    const redactor = createLogRedactor({ db, logsDir: fileAsDir });
    const { safeLog } = redactor.openStreamLog(999, 'k');
    safeLog.write('hello\n');
    await sleep(300);
    safeLog.write('more\n');
    safeLog.end();
    await sleep(100);
    // reaching here = process survived
  });

  await runTest('retryPolicy stable-run and manual-start reset', async () => {
    const state = {
      running: new Map(), retryCount: new Map(), retryTimers: new Map(),
      retryStopped: new Set(), generations: new Map(), isShuttingDown: false,
    };
    const stubDb = { prepare: () => ({ run() {}, get() { return null; } }) };
    const policy = createRetryPolicy({
      db: stubDb, logsDir: TMP_DIR, uploadDir, getAudioManager: () => ({}),
      state, saveHistory: () => {}, startStream: () => {}, stableRunMs: 1000,
    });
    state.retryCount.set(1, 4);
    assert.strictEqual(policy.noteStableRun(1, Date.now()), false, 'short run must not reset');
    assert.strictEqual(state.retryCount.get(1), 4);
    assert.strictEqual(policy.noteStableRun(1, Date.now() - 5000), true, 'stable run must reset');
    assert.strictEqual(state.retryCount.has(1), false);
    state.retryCount.set(2, 3);
    state.retryStopped.add(2);
    policy.beginManualStart(2);
    assert.strictEqual(state.retryCount.has(2), false);
    assert.strictEqual(state.retryStopped.has(2), false);
  });

  // --- spawn failure ---------------------------------------------------------
  await runTest('ffmpeg spawn failure does not stick running (single)', async () => {
    const stream = insertStream({ video_id: vLoopId, loop_video: 1 });
    const oldPath = process.env.PATH;
    process.env.PATH = '/nonexistent-dir-xyz';
    try {
      streamManager.startStream(stream, vLoop.filePath, null);
    } finally {
      process.env.PATH = oldPath;
    }
    await waitFor(() => !streamManager.isRunning(stream.id), 3000, 'spawn-failed entry removed');
    const row = streamRow(stream.id);
    const info = streamManager.getRetryInfo(stream.id);
    assert.ok(row.status === 'error' || info,
      `stuck: status=${row.status} retry=${JSON.stringify(info)}`);
    assert.ok(info && info.attempt === 1, 'first spawn failure should schedule retry 1');
    streamManager.stopStream(stream.id);
    assert.strictEqual(streamRow(stream.id).status, 'idle');
  });

  await runTest('ffmpeg spawn failure does not stick running (muxing)', async () => {
    const playlistId = Number(db.prepare(
      "INSERT INTO playlists (name, loop_playlist, shuffle, type) VALUES ('mux spawn', 1, 0, 'muxing')"
    ).run().lastInsertRowid);
    db.prepare('INSERT INTO playlist_items (playlist_id, video_id, position) VALUES (?, ?, 0)')
      .run(playlistId, vLoopId);
    db.prepare('INSERT INTO playlist_audio_items (playlist_id, audio_id, position) VALUES (?, ?, 0)')
      .run(playlistId, audioId);
    const stream = insertStream({ video_id: vLoopId, playlist_id: playlistId });
    const oldPath = process.env.PATH;
    process.env.PATH = '/nonexistent-dir-xyz';
    try {
      streamManager.startStream(stream, vLoop.filePath, null);
    } finally {
      process.env.PATH = oldPath;
    }
    await waitFor(() => !streamManager.isRunning(stream.id), 3000, 'muxing spawn-failed entry removed');
    const info = streamManager.getRetryInfo(stream.id);
    assert.ok(info && info.attempt === 1,
      `muxing spawn failure should schedule retry, got ${JSON.stringify(info)} status=${streamRow(stream.id).status}`);
    streamManager.stopStream(stream.id);
  });

  // --- stop -> start race ------------------------------------------------------
  await runTest('stop -> immediate start: old exit does not clobber new session', async () => {
    const sink1 = await startRtmpSink(`race1${ts}`);
    const sink2 = await startRtmpSink(`race2${ts}`);
    const stream = insertStream({
      video_id: vLoopId, loop_video: 1,
      rtmp_url: sink1.rtmpUrl, stream_key: sink1.streamKey,
    });
    streamManager.startStream(stream, vLoop.filePath, null);
    const pid1 = streamManager.getStreamRuntimeInfo(stream.id).mainPid;
    assert.ok(isPidAlive(pid1));
    await sleep(800); // let it actually push
    // Backdate started_at past the 10s history minimum so the stop
    // writes exactly one history row; the old exit must not add another.
    db.prepare("UPDATE streams SET started_at=datetime('now','-60 seconds') WHERE id=?")
      .run(stream.id);

    streamManager.stopStream(stream.id);
    // Immediate restart (synchronous, old exit cannot have fired yet),
    // pointing at the second sink as an edit-while-stopped would.
    db.prepare('UPDATE streams SET rtmp_url=?, stream_key=? WHERE id=?')
      .run(sink2.rtmpUrl, sink2.streamKey, stream.id);
    streamManager.startStream(streamRow(stream.id), vLoop.filePath, null);
    assert.strictEqual(streamManager.isRunning(stream.id), true, 'restart must be accepted');
    assert.strictEqual(streamRow(stream.id).status, 'running');

    const info2 = await waitFor(() => {
      const i = streamManager.getStreamRuntimeInfo(stream.id);
      return i && i.mainPid && i.mainPid !== pid1 ? i : null;
    }, 5000, 'second session pid');
    assert.ok(isPidAlive(info2.mainPid));
    // Give the old process exit + SIGKILL escalation window time to
    // (incorrectly) write over the new session.
    await sleep(2500);
    assert.strictEqual(streamManager.isRunning(stream.id), true, 'new session killed by old exit');
    assert.strictEqual(streamRow(stream.id).status, 'running');
    assert.ok(isPidAlive(info2.mainPid), 'new ffmpeg died');
    const history = db.prepare('SELECT COUNT(*) AS c FROM stream_history WHERE stream_id=?')
      .get(stream.id).c;
    assert.strictEqual(history, 1, `expected only the stop history row, got ${history}`);
    streamManager.stopStream(stream.id);
    await waitFor(() => !isPidAlive(info2.mainPid), 4000, 'second ffmpeg exits on stop');
  });

  await runTest('stop -> immediate start: muxing session survives old exit', async () => {
    const playlistId = Number(db.prepare(
      "INSERT INTO playlists (name, loop_playlist, shuffle, type) VALUES ('mux race', 1, 0, 'muxing')"
    ).run().lastInsertRowid);
    db.prepare('INSERT INTO playlist_items (playlist_id, video_id, position) VALUES (?, ?, 0)')
      .run(playlistId, vLoopId);
    db.prepare('INSERT INTO playlist_audio_items (playlist_id, audio_id, position) VALUES (?, ?, 0)')
      .run(playlistId, audioId);
    const sink1 = await startRtmpSink(`muxrace1${ts}`);
    const sink2 = await startRtmpSink(`muxrace2${ts}`);
    const stream = insertStream({
      video_id: vLoopId, playlist_id: playlistId,
      rtmp_url: sink1.rtmpUrl, stream_key: sink1.streamKey,
    });
    streamManager.startStream(stream, vLoop.filePath, null);
    const pid1 = streamManager.getStreamRuntimeInfo(stream.id).mainPid;
    await sleep(800);
    streamManager.stopStream(stream.id);
    db.prepare('UPDATE streams SET rtmp_url=?, stream_key=? WHERE id=?')
      .run(sink2.rtmpUrl, sink2.streamKey, stream.id);
    streamManager.startStream(streamRow(stream.id), vLoop.filePath, null);
    const info2 = await waitFor(() => {
      const i = streamManager.getStreamRuntimeInfo(stream.id);
      return i && i.isMuxing && i.mainPid && i.mainPid !== pid1 ? i : null;
    }, 5000, 'muxing second session');
    await sleep(2500);
    assert.strictEqual(streamManager.isRunning(stream.id), true);
    assert.strictEqual(streamRow(stream.id).status, 'running');
    assert.ok(isPidAlive(info2.mainPid));
    assert.strictEqual(streamManager.getStreamRuntimeInfo(stream.id).currentAudioId, audioId);
    streamManager.stopStream(stream.id);
    await waitFor(() => !isPidAlive(info2.mainPid), 4000, 'muxing ffmpeg exits on stop');
  });

  // --- advance timer vs manual start / edit ------------------------------------
  function makePlaylistStream({ shuffle = 0, loop = 0, sink = null } = {}) {
    const playlistId = Number(db.prepare(
      "INSERT INTO playlists (name, loop_playlist, shuffle, type) VALUES ('pl', ?, ?, 'video')"
    ).run(loop, shuffle).lastInsertRowid);
    [fake1Id, fake2Id].forEach((vid, pos) => {
      db.prepare('INSERT INTO playlist_items (playlist_id, video_id, position) VALUES (?, ?, ?)')
        .run(playlistId, vid, pos);
    });
    return insertStream({
      video_id: fake1Id, playlist_id: playlistId, status: 'running',
      ...(sink ? { rtmp_url: sink.rtmpUrl, stream_key: sink.streamKey } : {}),
    });
  }

  await runTest('advance timer vs manual start: manual session not stamped error', async () => {
    const sink = await startRtmpSink(`advmanual${ts}`);
    const playlistId = Number(db.prepare(
      "INSERT INTO playlists (name, loop_playlist, shuffle, type) VALUES ('pl manual', 0, 0, 'video')"
    ).run().lastInsertRowid);
    [vLoopId, vLongId].forEach((vid, pos) => {
      db.prepare('INSERT INTO playlist_items (playlist_id, video_id, position) VALUES (?, ?, ?)')
        .run(playlistId, vid, pos);
    });
    const stream = insertStream({
      video_id: vLoopId, playlist_id: playlistId, status: 'running',
      rtmp_url: sink.rtmpUrl, stream_key: sink.streamKey,
    });
    assert.strictEqual(streamManager.advancePlaylist(stream), true);
    // Manual start during the 1s advance window (next video already set).
    streamManager.startStream(streamRow(stream.id), vLong.filePath, null);
    const pid = streamManager.getStreamRuntimeInfo(stream.id).mainPid;
    await sleep(1800); // advance timer fires in here
    assert.strictEqual(streamManager.isRunning(stream.id), true, 'manual session died');
    assert.strictEqual(streamManager.getStreamRuntimeInfo(stream.id).mainPid, pid);
    assert.strictEqual(streamRow(stream.id).status, 'running');
    streamManager.stopStream(stream.id);
  });

  await runTest('advance timer vs edit: edited config starts, not stuck running', async () => {
    const stream = makePlaylistStream();
    assert.strictEqual(streamManager.advancePlaylist(stream), true);
    // Edit during the window: different video, playlist removed.
    db.prepare('UPDATE streams SET video_id=?, playlist_id=NULL WHERE id=?')
      .run(fake3Id, stream.id);
    await sleep(1600);
    const row = streamRow(stream.id);
    const info = streamManager.getRetryInfo(stream.id);
    assert.ok(streamManager.isRunning(stream.id) || info || row.status === 'error',
      `stuck running with nothing playing: status=${row.status}`);
    assert.ok(row.last_error && /retry|advance/i.test(row.last_error),
      `expected edited start attempt, last_error=${row.last_error}`);
    streamManager.stopStream(stream.id);
  });

  // --- shuffle loop=0 ------------------------------------------------------------
  await runTest('shuffle with loop off finishes after every video played', async () => {
    const stream = makePlaylistStream({ shuffle: 1, loop: 0 });
    assert.strictEqual(streamManager.advancePlaylist(stream), true, 'first advance');
    await sleep(1400); // timer starts fake2, ffmpeg fails, retry pending
    const fresh = streamRow(stream.id);
    assert.strictEqual(fresh.video_id, fake2Id);
    assert.strictEqual(streamManager.advancePlaylist(fresh), false,
      'shuffle loop=0 must finish once all videos played');
    streamManager.stopStream(stream.id);
  });

  await runTest('shuffle with loop on keeps advancing', async () => {
    const stream = makePlaylistStream({ shuffle: 1, loop: 1 });
    assert.strictEqual(streamManager.advancePlaylist(stream), true);
    await sleep(1400);
    const fresh = streamRow(stream.id);
    assert.strictEqual(streamManager.advancePlaylist(fresh), true,
      'shuffle loop=1 must start a new cycle');
    streamManager.stopStream(stream.id); // cancels pending advance + retry
    await sleep(1300);
    assert.strictEqual(streamManager.isRunning(stream.id), false, 'stopped stream resurrected');
  });

  // --- audio overlay replace terminates -------------------------------------------
  await runTest('audio overlay replace on video without audio terminates', async () => {
    const sink = await startRtmpSink(`overlay${ts}`);
    const stream = insertStream({
      video_id: vNoAudioId, loop_video: 0,
      rtmp_url: sink.rtmpUrl, stream_key: sink.streamKey,
      audio_id: audioId, audio_mode: 'replace',
    });
    streamManager.startStream(stream, vNoAudio.filePath, audioPath);
    await waitFor(() => streamRow(stream.id).status === 'idle', 9000,
      'overlay stream finishes at video end');
    assert.strictEqual(streamManager.isRunning(stream.id), false);
  });

  // --- retry behaviour --------------------------------------------------------------
  await runTest('failed manual start does not cancel pending retry', async () => {
    const stream = insertStream({ video_id: fake1Id });
    streamManager.startStream(stream, fake1.filePath, null);
    await waitFor(() => streamManager.getRetryInfo(stream.id), 4000, 'retry scheduled');
    assert.strictEqual(streamRow(stream.id).status, 'running');
    // Manual start attempts that fail validation:
    assert.throws(() => streamManager.startStream(
      { ...streamRow(stream.id), rtmp_url: 'not-a-url' }, fake1.filePath, null));
    assert.throws(() => streamManager.startStream(
      streamRow(stream.id), path.join(uploadDir, 'missing-xyz.mp4'), null));
    const info = streamManager.getRetryInfo(stream.id);
    assert.ok(info && info.attempt === 1, 'pending retry was cancelled by failed start');
    streamManager.stopStream(stream.id);
    assert.strictEqual(streamManager.getRetryInfo(stream.id), null);
  });

  await runTest('manual start resets retry budget', async () => {
    const stream = insertStream({ video_id: fake1Id });
    streamManager.startStream(stream, fake1.filePath, null);
    await waitFor(() => streamManager.getRetryInfo(stream.id), 4000, 'retry 1 scheduled');
    streamManager.startStream(streamRow(stream.id), fake1.filePath, null);
    assert.strictEqual(streamManager.getRetryInfo(stream.id), null,
      'manual start must reset retry count');
    await waitFor(() => {
      const r = streamRow(stream.id);
      return r.last_error && /retry 1\/5/.test(r.last_error);
    }, 4000, 'next failure is retry 1 again, not 2');
    streamManager.stopStream(stream.id);
  });

  await runTest('stable run resets retry budget before next crash', async () => {
    const stream = insertStream({ video_id: fake1Id, loop_video: 1 });
    streamManager.startStream(stream, fake1.filePath, null);
    await waitFor(() => streamManager.getRetryInfo(stream.id), 4000, 'retry 1 scheduled');
    // Fix the setup while the retry is pending: retry re-reads the row,
    // so it will start the real looping video against a live sink.
    const sink = await startRtmpSink(`stable${ts}`);
    db.prepare('UPDATE streams SET video_id=?, rtmp_url=?, stream_key=? WHERE id=?')
      .run(vLoopId, sink.rtmpUrl, sink.streamKey, stream.id);
    const info = await waitFor(() => {
      const i = streamManager.getStreamRuntimeInfo(stream.id);
      return i && i.mainPid ? i : null;
    }, 8000, 'retry session running');
    await sleep(2200); // > AWANSTREAM_RETRY_STABLE_MS (1500)
    process.kill(info.mainPid, 'SIGKILL'); // simulate crash after stable run
    await waitFor(() => {
      const r = streamRow(stream.id);
      return r.last_error && /retry 1\/5/.test(r.last_error);
    }, 4000, 'crash after stable run restarts budget at retry 1');
    streamManager.stopStream(stream.id);
  });
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    for (const id of createdStreamIds) {
      try { streamManager.stopStream(id); } catch (_) {}
      for (const suffix of ['.log', '.log.old', '-mux-videos.txt']) {
        try { fs.unlinkSync(path.join(logsDir, `stream-${id}${suffix}`)); } catch (_) {}
      }
    }
    for (const proc of sinks) {
      try { if (isPidAlive(proc.pid)) proc.kill('SIGTERM'); } catch (_) {}
    }
    await sleep(300);
    for (const f of createdFiles) {
      try { fs.unlinkSync(f); } catch (_) {}
    }
    try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch (_) {}
    console.log(`\n=== Stream Engine Tests: ${passed} PASS, ${failed} FAIL ===`);
    process.exit(failed > 0 || process.exitCode ? 1 : 0);
  });
