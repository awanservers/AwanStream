'use strict';
// Regression suite for asset probe/normalize majors (QA 2026-12-18):
//  5. Fake files (extension lies) rejected / marked error via content probe
//  6. Probe/thumbnail async through a bounded queue, no event-loop freeze
//  7. Upload loudness analysis capped at 2 concurrent ffmpeg
//  9. Normalize: honest .m4a extension, sane bitrate, metadata/cover kept,
//     original never damaged on failure/rollback
// 10. Per-track lock: double-normalize / normalize+analyze rejected;
//     normalize while a running stream uses the track rejected
// Minor: short-clip readiness badge, post-normalize loudness re-measured
//
// ISOLATION: better-sqlite3 redirected to a temp DB (same pattern as
// test-stream-engine.js). Fixture files use a unique prefix in the real
// upload dirs and are removed afterwards. Requires ffmpeg/ffprobe.

const assert = require('assert');
const os = require('os');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const Module = require('module');
const { execFileSync } = require('child_process');

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'awanstream-assets-'));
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
ensureSchema();
assert.strictEqual(path.resolve(db.name), path.resolve(TMP_DB),
  'DB handle must point at temp file, not production');

const { createQueue } = require('../src/jobQueue');
const mediaProbe = require('../src/mediaProbe');
const videoProbe = require('../src/videoProbe');
const audioManager = require('../src/audioManager');
const normalizer = require('../src/services/audioNormalizerService');
const videosRouter = require('../src/routes/videos');
const imagesRouter = require('../src/routes/images');
const downloader = require('../src/downloader');
const scheduler = require('../src/scheduler');
const streamManager = require('../src/streamManager');
const streamsRouter = require('../src/routes/streams');
const { hasReprobe, cancelReprobe } = require('../src/reprobe');

const uploadDir = path.join(__dirname, '..', 'public', 'uploads');
const audioDir = audioManager.audioDir;
const thumbsDir = path.join(uploadDir, 'thumbs');
for (const d of [uploadDir, audioDir, thumbsDir]) fs.mkdirSync(d, { recursive: true });

const ts = Date.now();
const P = `test_assets_${ts}_`;
const createdFiles = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  PASS ${name}`);
  } catch (e) {
    failed++;
    console.log(`  FAIL ${name}: ${e.message}`);
  }
}

function ffmpeg(args) {
  execFileSync('ffmpeg', ['-v', 'error', '-y', ...args], { stdio: 'pipe' });
}
function fixture(name) {
  const p = path.join(TMP_DIR, name);
  createdFiles.push(p);
  return p;
}
function hash(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}
async function waitFor(fn, timeoutMs, label) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const v = fn();
    if (v) return v;
    await sleep(100);
  }
  throw new Error(`timeout waiting for ${label}`);
}

// ── Fixtures ────────────────────────────────────────────────────────────
const realMp4 = fixture('real.mp4');
ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=duration=2:size=320x240:rate=30',
  '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
  '-c:v', 'libx264', '-g', '60', '-c:a', 'aac', '-shortest', realMp4]);
const songMp3 = fixture('song.mp3');
ffmpeg(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=3',
  '-metadata', 'title=Judul Tes', '-metadata', 'artist=Artis Tes',
  '-c:a', 'libmp3lame', '-b:a', '128k', songMp3]);
const picPng = fixture('pic.png');
ffmpeg(['-f', 'lavfi', '-i', 'color=red:size=64x64', '-frames:v', '1', picPng]);
const picJpg = fixture('pic.jpg');
ffmpeg(['-f', 'lavfi', '-i', 'color=blue:size=64x64', '-frames:v', '1', picJpg]);
const coverMp3 = fixture('cover.mp3');
ffmpeg(['-i', songMp3, '-i', picJpg, '-map', '0:a', '-map', '1:v',
  '-c:a', 'copy', '-c:v', 'copy', '-disposition:v', 'attached_pic',
  '-metadata', 'title=Judul Tes', '-metadata', 'artist=Artis Tes', coverMp3]);

function copyFixture(src, destName, dir) {
  const dest = path.join(dir || TMP_DIR, destName);
  fs.copyFileSync(src, dest);
  createdFiles.push(dest);
  return dest;
}

async function main() {
  console.log('\n[queue] bounded concurrency');
  await test('queue caps concurrency and rejects when full', async () => {
    const q = createQueue({ name: 'tes', concurrency: 2, maxQueue: 2 });
    let running = 0;
    let maxRunning = 0;
    const job = () => q.run(async () => {
      running++;
      maxRunning = Math.max(maxRunning, running);
      await sleep(120);
      running--;
    });
    const jobs = [job(), job(), job(), job()];
    await assert.rejects(job(), (e) => e.code === 'QUEUE_FULL');
    await Promise.all(jobs);
    assert.strictEqual(maxRunning, 2);
    assert.strictEqual(q.stats().maxRunningSeen, 2);
  });

  console.log('\n[5] fake files rejected by content');
  const fakeMp4 = fixture('fake.mp4');
  fs.writeFileSync(fakeMp4, 'ini bukan video');
  const jpgAsMp4 = copyFixture(picJpg, 'jpg-as.mp4');
  const videoAsMp3 = copyFixture(realMp4, 'video-as.mp3');
  const pngAsJpg = copyFixture(picPng, 'png-as.jpg');
  const fakeSvg = fixture('fake.svg');
  fs.writeFileSync(fakeSvg, '<html><body>x</body></html>');
  const realSvg = fixture('real.svg');
  fs.writeFileSync(realSvg, '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>');

  await test('validateContent matrix', async () => {
    const cases = [
      [realMp4, 'video', true], [fakeMp4, 'video', false],
      [jpgAsMp4, 'video', false], [songMp3, 'audio', true],
      [videoAsMp3, 'audio', false], [fakeMp4, 'audio', false],
      [picPng, 'image', true], [picJpg, 'image', true],
      [pngAsJpg, 'image', false], [realSvg, 'image', true],
      [fakeSvg, 'image', false],
    ];
    for (const [file, kind, ok] of cases) {
      const v = await mediaProbe.validateContent(file, kind);
      assert.strictEqual(v.ok, ok, `${path.basename(file)} as ${kind}: ${v.error}`);
      if (!ok) assert.ok(v.error && v.error.length > 10, 'clear error reason');
    }
  });

  await test('fake video upload marked error, file removed', async () => {
    const filename = `${P}fake.mp4`;
    const filePath = path.join(uploadDir, filename);
    fs.writeFileSync(filePath, 'palsu');
    const id = Number(db.prepare(
      "INSERT INTO videos (title, filename, size_bytes, status) VALUES (?, ?, 5, 'unverified')",
    ).run(`${P}fake`, filename).lastInsertRowid);
    videosRouter.probeUploadedVideo(id, filePath);
    const row = await waitFor(() => {
      const r = db.prepare('SELECT * FROM videos WHERE id=?').get(id);
      return r.status === 'error' ? r : null;
    }, 10000, 'fake video error status');
    assert.ok(/bukan video yang valid/.test(row.last_error), row.last_error);
    assert.strictEqual(fs.existsSync(filePath), false, 'fake file removed');
    const readiness = videoProbe.assessStreamReadiness(row);
    assert.strictEqual(readiness.level, 'error');
    assert.ok(readiness.reasons[0].includes('bukan video'));
    db.prepare('DELETE FROM videos WHERE id=?').run(id);
  });

  await test('real short clip auto-ready + thumbnail (async)', async () => {
    const filename = `${P}short.mp4`;
    const filePath = copyFixture(realMp4, filename, uploadDir);
    const id = Number(db.prepare(
      "INSERT INTO videos (title, filename, size_bytes, status) VALUES (?, ?, 1, 'unverified')",
    ).run(`${P}short`, filename).lastInsertRowid);
    videosRouter.probeUploadedVideo(id, filePath);
    const row = await waitFor(() => {
      const r = db.prepare('SELECT * FROM videos WHERE id=?').get(id);
      return r.status === 'ready' && r.thumbnail ? r : null;
    }, 15000, 'short clip ready with thumbnail');
    assert.strictEqual(row.video_codec, 'h264');
    assert.ok(fs.existsSync(path.join(thumbsDir, row.thumbnail)));
    createdFiles.push(path.join(thumbsDir, row.thumbnail));
    db.prepare('DELETE FROM videos WHERE id=?').run(id);
  });

  await test('fake audio register -> error + file removed', async () => {
    const filename = `${P}fake.mp3`;
    const filePath = path.join(audioDir, filename);
    fs.writeFileSync(filePath, 'palsu');
    const id = audioManager.register({ title: `${P}fake`, filename, size: 5 });
    const row = await waitFor(() => {
      const r = audioManager.get(id);
      return r.status === 'error' ? r : null;
    }, 10000, 'fake audio error');
    assert.ok(/bukan audio yang valid/.test(row.last_error), row.last_error);
    assert.strictEqual(fs.existsSync(filePath), false);
    await waitFor(() => !audioManager.getActiveJob(id), 5000, 'lock released');
    db.prepare('DELETE FROM audio_tracks WHERE id=?').run(id);
  });

  await test('AAC bytes in .mp3 name renamed to honest .m4a', async () => {
    const aacFile = fixture('real.m4a');
    ffmpeg(['-f', 'lavfi', '-i', 'sine=frequency=330:duration=2',
      '-c:a', 'aac', '-ar', '48000', aacFile]);
    const filename = `${P}lying.mp3`;
    copyFixture(aacFile, filename, audioDir);
    const id = audioManager.register({ title: `${P}lying`, filename, size: 1 });
    const row = await waitFor(() => {
      const r = audioManager.get(id);
      return r.status === 'uploaded' && !audioManager.getActiveJob(id) ? r : null;
    }, 20000, 'lying-ext audio processed');
    assert.ok(row.filename.endsWith('.m4a'), row.filename);
    assert.ok(fs.existsSync(path.join(audioDir, row.filename)));
    createdFiles.push(path.join(audioDir, row.filename));
    db.prepare('DELETE FROM audio_tracks WHERE id=?').run(id);
  });

  console.log('\n[6] probe/thumbnail async, bounded');
  await test('parallel probes do not freeze event loop, max 2 concurrent', async () => {
    let ticks = 0;
    const timer = setInterval(() => { ticks++; }, 10);
    try {
      const infos = await Promise.all(
        Array.from({ length: 10 }, () => videoProbe.probeVideoInfoAsync(realMp4)));
      assert.ok(infos.every((i) => i.videoCodec === 'h264' && i.duration > 0));
    } finally {
      clearInterval(timer);
    }
    assert.ok(ticks >= 3, `event loop ticked during probes (${ticks})`);
    assert.ok(mediaProbe.probeQueue.stats().maxRunningSeen <= 2,
      `probe concurrency ${mediaProbe.probeQueue.stats().maxRunningSeen}`);
  });

  console.log('\n[7] upload loudness concurrency = 2');
  await test('4 simultaneous uploads: loudness ffmpeg max 2, all measured', async () => {
    const ids = [];
    for (let i = 0; i < 4; i++) {
      const filename = `${P}up${i}.mp3`;
      copyFixture(songMp3, filename, audioDir);
      ids.push(audioManager.register({ title: `${P}up${i}`, filename, size: 1 }));
    }
    for (const id of ids) {
      const row = await waitFor(() => {
        const r = audioManager.get(id);
        return r.status === 'uploaded' && !audioManager.getActiveJob(id) ? r : null;
      }, 30000, `upload ${id} analyzed`);
      assert.ok(Number.isFinite(row.integrated_lufs), 'loudness measured');
      createdFiles.push(path.join(audioDir, row.filename));
      db.prepare('DELETE FROM audio_tracks WHERE id=?').run(id);
    }
    assert.ok(audioManager.loudnessQueue.stats().maxRunningSeen <= 2,
      `loudness concurrency ${audioManager.loudnessQueue.stats().maxRunningSeen}`);
    assert.strictEqual(audioManager.loudnessQueue.stats().concurrency, 2);
  });

  console.log('\n[minor] readiness honesty');
  await test('short clip ready, 3s no-second-keyframe not-ready', async () => {
    const short = videoProbe.assessStreamReadiness({
      status: 'uploaded', duration_seconds: 2, gop_seconds: null,
      video_codec: 'h264', audio_codec: 'aac',
    });
    assert.strictEqual(short.level, 'ready');
    const threeSec = videoProbe.assessStreamReadiness({
      status: 'uploaded', duration_seconds: 3, gop_seconds: null,
      video_codec: 'h264', audio_codec: 'aac',
    });
    assert.strictEqual(threeSec.level, 'not-ready');
    assert.ok(videoProbe.isAutoReady({
      videoCodec: 'h264', audioCodec: 'aac', gopSeconds: null, duration: 2,
    }));
    assert.ok(!videoProbe.isAutoReady({
      videoCodec: 'h264', audioCodec: 'aac', gopSeconds: null, duration: 3,
    }));
  });

  await test('audio readiness never invents loudness/codec', async () => {
    const r = audioManager.assessStreamReadiness({
      status: 'uploaded', normalized: 1, integrated_lufs: null, codec: null,
    });
    assert.ok(!r.reasons.some((x) => x.includes('-14.0') || x === 'Codec AAC (standar streaming)'),
      r.reasons.join(';'));
    assert.ok(r.reasons.some((x) => x.includes('belum terukur')));
  });

  await test('bitrate choice sane per channels/source', async () => {
    assert.strictEqual(audioManager.chooseBitrateKbps({ channels: 2, sourceBitrateBps: 320000 }), 192);
    assert.strictEqual(audioManager.chooseBitrateKbps({ channels: 1, sourceBitrateBps: 128000 }), 96);
    assert.strictEqual(audioManager.chooseBitrateKbps({ channels: 2, sourceBitrateBps: 64000 }), 96);
    assert.strictEqual(audioManager.chooseBitrateKbps({ channels: 2 }), 192);
  });

  console.log('\n[9+10] normalize: lock, honest ext, metadata, re-measure');
  await test('normalize mp3+cover -> .m4a, metadata kept, measured values stored', async () => {
    const filename = `${P}norm.mp3`;
    const filePath = copyFixture(coverMp3, filename, audioDir);
    const id = Number(db.prepare(
      `INSERT INTO audio_tracks (title, filename, size_bytes, status, duration_seconds, codec, bitrate, sample_rate, channels)
       VALUES (?, ?, 1, 'uploaded', 3, 'mp3', 128000, 44100, 1)`,
    ).run(`${P}norm`, filename).lastInsertRowid);
    const track = audioManager.get(id);

    const first = normalizer.startNormalization(id, track, filePath, {});
    // Double-normalize and analyze during normalize must be rejected.
    const second = await normalizer.startNormalization(id, track, filePath, {});
    assert.strictEqual(second.ok, false);
    assert.ok(/sedang diproses/.test(second.error), second.error);
    const analyze = await normalizer.startAnalysis(id, track, filePath, {});
    assert.strictEqual(analyze.ok, false);
    assert.ok(/sedang diproses/.test(analyze.error), analyze.error);
    // Delete during normalize refused.
    assert.strictEqual(audioManager.remove(id).ok, false);

    const result = await first;
    assert.strictEqual(result.ok, true, result.error);
    const row = audioManager.get(id);
    assert.ok(row.filename.endsWith('.m4a'), row.filename);
    assert.strictEqual(fs.existsSync(filePath), false, 'old .mp3 gone');
    const newPath = path.join(audioDir, row.filename);
    createdFiles.push(newPath);
    assert.ok(fs.existsSync(newPath));
    assert.strictEqual(row.codec, 'aac');
    assert.strictEqual(row.normalized, 1);
    // Re-measured, not assumed: near -14 but stored from measurement.
    assert.ok(Number.isFinite(row.integrated_lufs));
    assert.ok(Math.abs(row.integrated_lufs - (-14)) <= 1.5, `LUFS ${row.integrated_lufs}`);
    assert.ok(Number.isFinite(row.true_peak_db) && row.true_peak_db <= -1.0);
    assert.ok(result.measuredAfter, 'remeasure happened');
    assert.ok(Math.abs(row.integrated_lufs - result.measuredAfter.input_i) < 0.01);
    // Mono source -> ~96k, not inflated.
    assert.ok(row.bitrate > 60000 && row.bitrate < 120000, `bitrate ${row.bitrate}`);

    const probe = await mediaProbe.probeMedia(newPath);
    assert.strictEqual(probe.tags.title, 'Judul Tes');
    assert.strictEqual(probe.tags.artist, 'Artis Tes');
    assert.ok(probe.streams.some((s) => mediaProbe.isAttachedPic(s)), 'cover art kept');

    // Lock released: a follow-up analyze may start.
    const after = await normalizer.startAnalysis(id, audioManager.get(id), newPath, {});
    assert.strictEqual(after.ok, true, after.error);
    db.prepare('DELETE FROM audio_tracks WHERE id=?').run(id);
  });

  await test('normalize rejected while running stream uses track', async () => {
    const filename = `${P}inuse.mp3`;
    const filePath = copyFixture(songMp3, filename, audioDir);
    const before = hash(filePath);
    const audioId = Number(db.prepare(
      "INSERT INTO audio_tracks (title, filename, size_bytes, status, duration_seconds, codec, channels) VALUES (?, ?, 1, 'uploaded', 3, 'mp3', 1)",
    ).run(`${P}inuse`, filename).lastInsertRowid);
    const videoId = Number(db.prepare(
      "INSERT INTO videos (title, filename, status) VALUES (?, ?, 'ready')",
    ).run(`${P}v`, `${P}v.mp4`).lastInsertRowid);
    const streamId = Number(db.prepare(
      `INSERT INTO streams (name, video_id, platform, rtmp_url, stream_key, status, audio_id)
       VALUES (?, ?, 'custom', 'rtmp://127.0.0.1:1/live', 'k', 'running', ?)`,
    ).run(`${P}s`, videoId, audioId).lastInsertRowid);

    const res = await normalizer.startNormalization(
      audioId, audioManager.get(audioId), filePath, {});
    assert.strictEqual(res.ok, false);
    assert.ok(/dipakai stream/.test(res.error), res.error);
    assert.strictEqual(normalizer.bulkNormalize([audioId], {}), 0, 'bulk skips in-use');
    assert.strictEqual(hash(filePath), before, 'file untouched');
    assert.strictEqual(audioManager.get(audioId).status, 'uploaded');

    db.prepare('DELETE FROM streams WHERE id=?').run(streamId);
    db.prepare('DELETE FROM videos WHERE id=?').run(videoId);
    db.prepare('DELETE FROM audio_tracks WHERE id=?').run(audioId);
  });

  await test('failed normalize leaves original byte-identical', async () => {
    const filename = `${P}broken.mp3`;
    const filePath = path.join(audioDir, filename);
    fs.writeFileSync(filePath, 'bukan audio sama sekali');
    createdFiles.push(filePath);
    const before = hash(filePath);
    const id = Number(db.prepare(
      "INSERT INTO audio_tracks (title, filename, size_bytes, status) VALUES (?, ?, 1, 'uploaded')",
    ).run(`${P}broken`, filename).lastInsertRowid);
    const res = await normalizer.startNormalization(id, audioManager.get(id), filePath, {});
    assert.strictEqual(res.ok, false);
    assert.ok(/bukan audio yang valid/.test(res.error), res.error);
    assert.strictEqual(hash(filePath), before);
    assert.strictEqual(audioManager.get(id).status, 'error');
    db.prepare('DELETE FROM audio_tracks WHERE id=?').run(id);
  });

  await test('finalize rollback: commit failure keeps original', async () => {
    const oldPath = fixture('rollback.mp3');
    fs.writeFileSync(oldPath, 'ORIGINAL');
    const tmpPath = fixture('rollback.mp3.norm-tmp.m4a');
    fs.writeFileSync(tmpPath, 'NEW');
    assert.throws(() => audioManager.finalizeNormalizedFile(tmpPath, oldPath, () => {
      throw new Error('db gagal');
    }));
    assert.strictEqual(fs.readFileSync(oldPath, 'utf8'), 'ORIGINAL');
    assert.strictEqual(fs.existsSync(path.join(TMP_DIR, 'rollback.m4a')), false);

    // Same-extension path (already .m4a) also rolls back.
    const oldM4a = fixture('same.m4a');
    fs.writeFileSync(oldM4a, 'ORIGINAL2');
    const tmp2 = fixture('same.m4a.norm-tmp.m4a');
    fs.writeFileSync(tmp2, 'NEW2');
    assert.throws(() => audioManager.finalizeNormalizedFile(tmp2, oldM4a, () => {
      throw new Error('db gagal');
    }));
    assert.strictEqual(fs.readFileSync(oldM4a, 'utf8'), 'ORIGINAL2');
  });


  console.log('\n[reviewer M4+M5] queue cancel / priority / timeout');
  await test('queue: priority jumps waiting, cancel drops waiting, timeout rejects', async () => {
    const q = createQueue({ name: 'tes2', concurrency: 1, maxQueue: 10 });
    const order = [];
    let release;
    const gate = new Promise((r) => { release = r; });
    const first = q.run(async () => { order.push('first'); await gate; });
    const low = q.run(async () => { order.push('low'); }, { priority: 0 });
    const high = q.run(async () => { order.push('high'); }, { priority: 10 });
    const ctrl = new AbortController();
    let cancelledRan = false;
    const cancelled = q.run(async () => { cancelledRan = true; }, { signal: ctrl.signal });
    const cancelledAssert = assert.rejects(cancelled, (e) => e.code === 'ABORTED');
    ctrl.abort();
    await cancelledAssert;
    await assert.rejects(
      q.run(async () => { order.push('timeout'); }, { timeoutMs: 30 }),
      (e) => e.code === 'QUEUE_TIMEOUT');
    release();
    await Promise.all([first, low, high]);
    assert.deepStrictEqual(order, ['first', 'high', 'low']);
    assert.strictEqual(cancelledRan, false, 'cancelled waiting job never ran');
  });

  await test('loudness ffmpeg timeout + waiting cancel never spawns', async () => {
    const timedOut = await audioManager.analyzeLoudness(songMp3, null, null, { timeoutMs: 1 });
    assert.strictEqual(timedOut, null, 'timeout resolves null, slot freed');
    assert.ok(audioManager.loudnessTimeoutMs({ durationSeconds: 3600 }) > 3600 * 1000);
    let release;
    const gate = new Promise((r) => { release = r; });
    const blockers = [0, 1].map(() => audioManager.loudnessQueue.run(() => gate));
    const ctrl = new AbortController();
    let spawned = false;
    const waiting = audioManager.analyzeLoudness(
      songMp3, null, () => { spawned = true; }, { signal: ctrl.signal });
    const waitingAssert = assert.rejects(waiting, (e) => e.code === 'ABORTED');
    ctrl.abort();
    await waitingAssert;
    assert.strictEqual(spawned, false);
    release();
    await Promise.all(blockers);
  });

  console.log('\n[reviewer M1] bulk reservation + re-resolve');
  await test('bulk-queued track: manual/delete rejected, cancel frees, healthy not error', async () => {
    const ids = [];
    for (let i = 0; i < 3; i++) {
      const filename = `${P}bulk${i}.mp3`;
      copyFixture(songMp3, filename, audioDir);
      ids.push(Number(db.prepare(
        "INSERT INTO audio_tracks (title, filename, size_bytes, status, duration_seconds, codec, channels) VALUES (?, ?, 1, 'uploaded', 3, 'mp3', 1)",
      ).run(`${P}bulk${i}`, filename).lastInsertRowid));
    }
    assert.strictEqual(normalizer.bulkNormalize(ids, { userId: 1 }), 3);
    const queuedId = ids[2];
    // Synchronous: first two dequeued, third holds a reservation.
    assert.strictEqual(audioManager.getActiveJob(queuedId).type, 'normalize-queued');
    assert.strictEqual(normalizer.bulkQueueLength(), 1);
    const manual = await normalizer.startNormalization(
      queuedId, audioManager.get(queuedId), audioManager.getFilePath(queuedId), {});
    assert.strictEqual(manual.ok, false);
    assert.ok(/antre normalize/.test(manual.error), manual.error);
    assert.strictEqual(audioManager.remove(queuedId).ok, false, 'delete refused while queued');
    // Forbidden cancel must not cancel on its way to being refused.
    assert.strictEqual(normalizer.cancelJob(queuedId, { userId: 2 }).forbidden, true);
    assert.strictEqual(normalizer.bulkQueueLength(), 1, 'still queued after forbidden cancel');
    assert.strictEqual(normalizer.cancelJob(queuedId, { userId: 1 }).ok, true);
    assert.strictEqual(audioManager.getActiveJob(queuedId), null, 'reservation released');
    assert.strictEqual(audioManager.get(queuedId).status, 'uploaded');
    // Wait for the two running bulk jobs, then manual normalize works.
    for (const id of ids.slice(0, 2)) {
      const row = await waitFor(() => {
        const r = audioManager.get(id);
        return r.status === 'uploaded' && !audioManager.getActiveJob(id) ? r : null;
      }, 30000, `bulk ${id} done`);
      assert.strictEqual(row.normalized, 1);
      createdFiles.push(path.join(audioDir, row.filename));
    }
    const res = await normalizer.startNormalization(
      queuedId, audioManager.get(queuedId), audioManager.getFilePath(queuedId), {});
    assert.strictEqual(res.ok, true, res.error);
    assert.strictEqual(audioManager.get(queuedId).status, 'uploaded');
    createdFiles.push(path.join(audioDir, audioManager.get(queuedId).filename));
    for (const id of ids) db.prepare('DELETE FROM audio_tracks WHERE id=?').run(id);
  });

  await test('normalize re-resolves stale captured path instead of erroring', async () => {
    const filename = `${P}stale.mp3`;
    const filePath = copyFixture(songMp3, filename, audioDir);
    const id = Number(db.prepare(
      "INSERT INTO audio_tracks (title, filename, size_bytes, status, duration_seconds, codec, channels) VALUES (?, ?, 1, 'uploaded', 3, 'mp3', 1)",
    ).run(`${P}stale`, filename).lastInsertRowid);
    const staleTrack = audioManager.get(id);
    const renamed = `${P}stale-renamed.mp3`;
    fs.renameSync(filePath, path.join(audioDir, renamed));
    createdFiles.push(path.join(audioDir, renamed));
    db.prepare('UPDATE audio_tracks SET filename=? WHERE id=?').run(renamed, id);
    const res = await normalizer.startNormalization(id, staleTrack, filePath, {});
    assert.strictEqual(res.ok, true, res.error);
    assert.strictEqual(audioManager.get(id).status, 'uploaded');
    createdFiles.push(path.join(audioDir, audioManager.get(id).filename));
    db.prepare('DELETE FROM audio_tracks WHERE id=?').run(id);
  });

  await test('normalize temp-validate queue-full defers, healthy track not error', async () => {
    const filename = `${P}tempfull.mp3`;
    const filePath = copyFixture(songMp3, filename, audioDir);
    const before = hash(filePath);
    const id = Number(db.prepare(
      "INSERT INTO audio_tracks (title, filename, size_bytes, status, duration_seconds, codec, channels) VALUES (?, ?, 1, 'uploaded', 3, 'mp3', 1)",
    ).run(`${P}tempfull`, filename).lastInsertRowid);
    let release;
    const gate = new Promise((r) => { release = r; });
    let blockers = [];
    const res = await normalizer.startNormalization(
      id, audioManager.get(id), filePath, {
        onPass2Spawn: () => {
          blockers = Array.from({ length: 502 },
            () => mediaProbe.probeQueue.run(() => gate));
        },
      });
    release();
    await Promise.all(blockers);
    assert.strictEqual(res.ok, false);
    assert.strictEqual(res.deferred, true, JSON.stringify(res));
    const row = audioManager.get(id);
    assert.strictEqual(row.status, 'uploaded', 'not error');
    assert.strictEqual(hash(filePath), before, 'original untouched');
    db.prepare('DELETE FROM audio_tracks WHERE id=?').run(id);
  });

  console.log('\n[reviewer M2] stream start vs active normalize');
  await test('manual start guard + scheduler defers while normalize active', async () => {
    const filename = `${P}guard.mp3`;
    copyFixture(songMp3, filename, audioDir);
    const audioId = Number(db.prepare(
      "INSERT INTO audio_tracks (title, filename, size_bytes, status) VALUES (?, ?, 1, 'uploaded')",
    ).run(`${P}guard`, filename).lastInsertRowid);
    const videoId = Number(db.prepare(
      "INSERT INTO videos (title, filename, status) VALUES (?, ?, 'ready')",
    ).run(`${P}gv`, `${P}gv.mp4`).lastInsertRowid);
    const streamId = Number(db.prepare(
      `INSERT INTO streams (name, video_id, platform, rtmp_url, stream_key, status, audio_id)
       VALUES (?, ?, 'custom', 'rtmp://127.0.0.1:1/live', 'k', 'idle', ?)`,
    ).run(`${P}gs`, videoId, audioId).lastInsertRowid);
    const fakeJob = { id: audioId, type: 'normalize-queued', percent: 0, cancelled: false };
    assert.strictEqual(audioManager.acquireJob(audioId, fakeJob), true);
    try {
      const stream = db.prepare('SELECT * FROM streams WHERE id=?').get(streamId);
      assert.throws(
        () => streamManager.startStream(stream, realMp4, audioManager.getFilePath(audioId)),
        /dinormalisasi/);
      const now = new Date();
      const schedId = Number(db.prepare(
        `INSERT INTO schedules (stream_id, start_at, stop_at, status, schedule_type, paused)
         VALUES (?, ?, ?, 'pending', 'once', 0)`,
      ).run(streamId,
        new Date(now.getTime() - 60000).toISOString(),
        new Date(now.getTime() + 3600000).toISOString()).lastInsertRowid);
      let started = 0;
      scheduler.tick(db, {
        isRunning: () => false,
        startStream: () => { started++; },
        stopStream: () => {},
      }, 'Asia/Jakarta', now);
      const sch = db.prepare('SELECT * FROM schedules WHERE id=?').get(schedId);
      assert.strictEqual(started, 0, 'scheduler did not start');
      assert.strictEqual(sch.status, 'pending', 'schedule deferred, not error');
      assert.ok(/Menunggu normalize/.test(sch.last_error), sch.last_error);
      db.prepare('DELETE FROM schedules WHERE id=?').run(schedId);
    } finally {
      audioManager.releaseJob(audioId, fakeJob);
    }
    db.prepare('DELETE FROM streams WHERE id=?').run(streamId);
    db.prepare('DELETE FROM videos WHERE id=?').run(videoId);
    db.prepare('DELETE FROM audio_tracks WHERE id=?').run(audioId);
  });

  console.log('\n[reviewer M3+M6] queue-full unverified + re-probe, download kept');
  await test('fake audio/video/image queue-full: unverified, no picker, re-probe errors', async () => {
    process.env.AWANSTREAM_REPROBE_DELAY_MS = '50';
    let release;
    const gate = new Promise((r) => { release = r; });
    const blockers = Array.from({ length: 502 },
      () => mediaProbe.probeQueue.run(() => gate));
    const imagesDir = path.join(uploadDir, 'images');
    fs.mkdirSync(imagesDir, { recursive: true });
    let audioId; let videoId; let imageId; let orphanId;
    const audioFile = path.join(audioDir, `${P}qfake.mp3`);
    const videoFile = path.join(uploadDir, `${P}qfake.mp4`);
    const imageFile = path.join(imagesDir, `${P}qfake.jpg`);
    const orphanFile = path.join(uploadDir, `${P}qorphan.mp4`);
    try {
      fs.writeFileSync(audioFile, 'palsu');
      audioId = audioManager.register({ title: `${P}qfake`, filename: `${P}qfake.mp3`, size: 5 });
      fs.writeFileSync(videoFile, 'palsu');
      videoId = Number(db.prepare(
        "INSERT INTO videos (title, filename, size_bytes, status) VALUES (?, ?, 5, 'unverified')",
      ).run(`${P}qfake`, `${P}qfake.mp4`).lastInsertRowid);
      downloader.probeUploadedVideo(videoId, videoFile);
      fs.writeFileSync(imageFile, 'palsu');
      imageId = Number(db.prepare(
        "INSERT INTO images (title, filename, size_bytes, status) VALUES (?, ?, 5, 'unverified')",
      ).run(`${P}qfake`, `${P}qfake.jpg`).lastInsertRowid);
      assert.strictEqual(await imagesRouter.verifyImageRow(imageId, 0), 'unverified');
      // Row deleted while its probe waits: file must not orphan.
      copyFixture(realMp4, `${P}qorphan.mp4`, uploadDir);
      orphanId = Number(db.prepare(
        "INSERT INTO videos (title, filename, size_bytes, status) VALUES (?, ?, 5, 'unverified')",
      ).run(`${P}qorphan`, `${P}qorphan.mp4`).lastInsertRowid);
      downloader.probeUploadedVideo(orphanId, orphanFile);
      await sleep(300);
      assert.strictEqual(audioManager.get(audioId).status, 'unverified');
      assert.strictEqual(
        db.prepare('SELECT status FROM videos WHERE id=?').get(videoId).status, 'unverified');
      assert.strictEqual(
        db.prepare('SELECT status FROM images WHERE id=?').get(imageId).status, 'unverified');
      // Downloads kept, but nothing unverified is ready / in a picker.
      assert.ok(fs.existsSync(audioFile) && fs.existsSync(videoFile) && fs.existsSync(imageFile),
        'queue-full keeps downloads');
      assert.ok(!audioManager.listReady().some((t) => t.id === audioId), 'audio picker excludes');
      assert.strictEqual(db.prepare(
        "SELECT COUNT(*) AS c FROM videos WHERE id=? AND status IN ('ready','uploaded')",
      ).get(videoId).c, 0, 'video picker excludes');
      db.prepare('DELETE FROM videos WHERE id=?').run(orphanId);
    } finally {
      release();
      await Promise.all(blockers);
    }
    // Re-probe after the queue drains: fakes become error + removed.
    await waitFor(() => audioManager.get(audioId).status === 'error', 15000, 'audio re-probe error');
    await waitFor(() => db.prepare('SELECT status FROM videos WHERE id=?').get(videoId).status === 'error',
      15000, 'video re-probe error');
    await waitFor(() => db.prepare('SELECT status FROM images WHERE id=?').get(imageId).status === 'error',
      15000, 'image re-probe error');
    await waitFor(() => !fs.existsSync(orphanFile), 15000, 'orphan file removed');
    assert.strictEqual(fs.existsSync(audioFile), false);
    assert.strictEqual(fs.existsSync(videoFile), false);
    assert.strictEqual(fs.existsSync(imageFile), false);
    delete process.env.AWANSTREAM_REPROBE_DELAY_MS;
    db.prepare('DELETE FROM audio_tracks WHERE id=?').run(audioId);
    db.prepare('DELETE FROM videos WHERE id=?').run(videoId);
    db.prepare('DELETE FROM images WHERE id=?').run(imageId);
  });


  console.log('\n[reviewer ronde2] muxing/analyze/re-probe/stream/image');
  await test('muxing first cycle skips unverified/error audio (validAudios queue)', async () => {
    const vName = `${P}mxv.mp4`;
    const vPath = copyFixture(realMp4, vName, uploadDir);
    const videoId = Number(db.prepare(
      "INSERT INTO videos (title, filename, status) VALUES (?, ?, 'ready')",
    ).run(`${P}mxv`, vName).lastInsertRowid);
    const mkAudio = (label, status) => {
      const name = `${P}${label}.mp3`;
      copyFixture(songMp3, name, audioDir);
      return Number(db.prepare(
        'INSERT INTO audio_tracks (title, filename, size_bytes, status) VALUES (?, ?, 1, ?)',
      ).run(`${P}${label}`, name, status).lastInsertRowid);
    };
    const unverifiedId = mkAudio('mxunv', 'unverified');
    const errorId = mkAudio('mxerr', 'error');
    const validId = mkAudio('mxok', 'uploaded');
    const playlistId = Number(db.prepare(
      "INSERT INTO playlists (name, loop_playlist, shuffle, type) VALUES (?, 0, 0, 'muxing')",
    ).run(`${P}mxpl`).lastInsertRowid);
    db.prepare('INSERT INTO playlist_items (playlist_id, video_id, position) VALUES (?, ?, 0)')
      .run(playlistId, videoId);
    [unverifiedId, errorId, validId].forEach((audioId, pos) => {
      db.prepare('INSERT INTO playlist_audio_items (playlist_id, audio_id, position) VALUES (?, ?, ?)')
        .run(playlistId, audioId, pos);
    });
    const streamId = Number(db.prepare(
      `INSERT INTO streams (name, video_id, playlist_id, platform, rtmp_url, stream_key, status, audio_id)
       VALUES (?, ?, ?, 'custom', 'rtmp://127.0.0.1:1/live', 'k', 'idle', ?)`,
    ).run(`${P}mxs`, videoId, playlistId, validId).lastInsertRowid);
    const stream = db.prepare('SELECT * FROM streams WHERE id=?').get(streamId);
    try {
      streamManager.startStream(stream, vPath, null);
      const info = streamManager.getStreamRuntimeInfo(streamId);
      assert.ok(info && info.isMuxing, 'muxing session running');
      assert.strictEqual(info.currentAudioId, validId,
        'first cycle must start at the valid track, not unverified/error');
      assert.deepStrictEqual(info.playedAudioIds, [validId]);
    } finally {
      streamManager.stopStream(streamId);
      await waitFor(() => !streamManager.isRunning(streamId), 5000, 'muxing stopped');
    }
    db.prepare('DELETE FROM streams WHERE id=?').run(streamId);
    db.prepare('DELETE FROM playlists WHERE id=?').run(playlistId);
    for (const id of [unverifiedId, errorId, validId]) {
      db.prepare('DELETE FROM audio_tracks WHERE id=?').run(id);
    }
    db.prepare('DELETE FROM videos WHERE id=?').run(videoId);
  });

  await test('analyze unverified blocked; shutdown restores unverified, not uploaded', async () => {
    const name = `${P}anunv.mp3`;
    const filePath = copyFixture(songMp3, name, audioDir);
    const id = Number(db.prepare(
      "INSERT INTO audio_tracks (title, filename, size_bytes, status) VALUES (?, ?, 1, 'unverified')",
    ).run(`${P}anunv`, name).lastInsertRowid);
    const pre = normalizer.canStart(id, { normalize: false });
    assert.strictEqual(pre.ok, false);
    assert.ok(/belum terverifikasi/.test(pre.error), pre.error);
    const res = await normalizer.startAnalysis(id, audioManager.get(id), filePath, {});
    assert.strictEqual(res.ok, false);
    assert.strictEqual(audioManager.get(id).status, 'unverified');
    assert.strictEqual(audioManager.getActiveJob(id), null);
    // Legacy in-flight job (started before the block existed) caught by
    // shutdown mid-'analyzing' must restore unverified, never uploaded.
    db.prepare("UPDATE audio_tracks SET status='analyzing' WHERE id=?").run(id);
    const svc = normalizer.createAudioNormalizerService();
    const fakeJob = {
      id, type: 'analyze', percent: 0, cancelled: false, process: null,
      controller: new AbortController(), priorStatus: 'unverified',
    };
    assert.strictEqual(audioManager.acquireJob(id, fakeJob), true);
    svc.analyzeJobs.set(id, fakeJob);
    await svc.shutdown();
    assert.strictEqual(audioManager.get(id).status, 'unverified',
      'shutdown must not promote unverified to uploaded');
    assert.ok(!audioManager.listReady().some((t) => t.id === id), 'picker excludes');
    db.prepare('DELETE FROM audio_tracks WHERE id=?').run(id);
  });

  await test('stale re-probe does not demote healthy track; cancel keeps unverified', async () => {
    // Healthy uploaded track whose file would fail validation: a stale
    // re-probe timer must be a no-op (no demotion, no error, no delete).
    const name = `${P}healthy.mp3`;
    const filePath = path.join(audioDir, name);
    fs.writeFileSync(filePath, 'palsu');
    createdFiles.push(filePath);
    const id = Number(db.prepare(
      "INSERT INTO audio_tracks (title, filename, size_bytes, status) VALUES (?, ?, 5, 'uploaded')",
    ).run(`${P}healthy`, name).lastInsertRowid);
    await audioManager.processRegisteredAudio(id, 3);
    assert.strictEqual(audioManager.get(id).status, 'uploaded');
    assert.ok(fs.existsSync(filePath), 'healthy file not deleted by stale re-probe');
    db.prepare('DELETE FROM audio_tracks WHERE id=?').run(id);

    // Cancel while validation waits in the probe queue: stays
    // unverified (not error/uploaded), file kept, re-probe rescheduled.
    process.env.AWANSTREAM_REPROBE_DELAY_MS = '60000';
    const name2 = `${P}cancelunv.mp3`;
    copyFixture(songMp3, name2, audioDir);
    const id2 = Number(db.prepare(
      "INSERT INTO audio_tracks (title, filename, size_bytes, status) VALUES (?, ?, 1, 'unverified')",
    ).run(`${P}cancelunv`, name2).lastInsertRowid);
    let release;
    const gate = new Promise((r) => { release = r; });
    const blockers = [0, 1].map(() => mediaProbe.probeQueue.run(() => gate));
    try {
      const probing = audioManager.processRegisteredAudio(id2, 0);
      await waitFor(() => audioManager.getActiveJob(id2), 5000, 'probe job acquired');
      await sleep(100);
      assert.strictEqual(audioManager.cancel(id2), true);
      release();
      await probing;
    } finally {
      release();
      await Promise.all(blockers);
    }
    assert.strictEqual(audioManager.get(id2).status, 'unverified');
    assert.ok(fs.existsSync(path.join(audioDir, name2)), 'file kept after cancel');
    assert.strictEqual(hasReprobe(`audio:${id2}`), true, 're-probe rescheduled');
    cancelReprobe(`audio:${id2}`);
    delete process.env.AWANSTREAM_REPROBE_DELAY_MS;
    db.prepare('DELETE FROM audio_tracks WHERE id=?').run(id2);
  });

  await test('stream re-validation after codec await checks fresh asset status', async () => {
    const vName = `${P}freshv.mp4`;
    copyFixture(realMp4, vName, uploadDir);
    const videoId = Number(db.prepare(
      "INSERT INTO videos (title, filename, status) VALUES (?, ?, 'ready')",
    ).run(`${P}freshv`, vName).lastInsertRowid);
    const aName = `${P}fresha.mp3`;
    copyFixture(songMp3, aName, audioDir);
    const audioId = Number(db.prepare(
      "INSERT INTO audio_tracks (title, filename, size_bytes, status) VALUES (?, ?, 1, 'uploaded')",
    ).run(`${P}fresha`, aName).lastInsertRowid);
    const streamId = Number(db.prepare(
      `INSERT INTO streams (name, video_id, platform, rtmp_url, stream_key, status, audio_id, re_encode)
       VALUES (?, ?, 'custom', 'rtmp://127.0.0.1:1/live', 'k', 'idle', ?, 0)`,
    ).run(`${P}freshs`, videoId, audioId).lastInsertRowid);

    async function validateWhileMutating(mutate) {
      let release;
      const gate = new Promise((r) => { release = r; });
      const blockers = [0, 1].map(() => mediaProbe.probeQueue.run(() => gate));
      try {
        const settled = streamsRouter.validateStreamForStart(streamId)
          .then(() => null, (e) => e);
        await sleep(150); // codec validation now waits behind the gate
        mutate();
        release();
        return await settled;
      } finally {
        release();
        await Promise.all(blockers);
      }
    }
    // Video demoted during the await.
    let err = await validateWhileMutating(() => {
      db.prepare("UPDATE videos SET status='unverified' WHERE id=?").run(videoId);
    });
    assert.ok(err && /belum terverifikasi/.test(err.message), err && err.message);
    // Audio demoted during the await.
    db.prepare("UPDATE videos SET status='ready' WHERE id=?").run(videoId);
    err = await validateWhileMutating(() => {
      db.prepare("UPDATE audio_tracks SET status='error' WHERE id=?").run(audioId);
    });
    assert.ok(err && /Audio overlay/.test(err.message), err && err.message);
    db.prepare('DELETE FROM streams WHERE id=?').run(streamId);
    db.prepare('DELETE FROM audio_tracks WHERE id=?').run(audioId);
    db.prepare('DELETE FROM videos WHERE id=?').run(videoId);
  });

  await test('image re-probe unexpected failure reschedules instead of sticking', async () => {
    const imagesDir = path.join(uploadDir, 'images');
    fs.mkdirSync(imagesDir, { recursive: true });
    const name = `${P}stuck.jpg`;
    copyFixture(picPng, name, imagesDir); // PNG bytes, lying .jpg name
    const id = Number(db.prepare(
      "INSERT INTO images (title, filename, size_bytes, status) VALUES (?, ?, 5, 'unverified')",
    ).run(`${P}stuck`, name).lastInsertRowid);
    process.env.AWANSTREAM_REPROBE_DELAY_MS = '60000';
    const origRename = fs.renameSync;
    fs.renameSync = () => { throw new Error('rename meledak (tes)'); };
    try {
      assert.strictEqual(await imagesRouter.verifyImageRow(id, 0), 'unverified');
    } finally {
      fs.renameSync = origRename;
    }
    const row = db.prepare('SELECT * FROM images WHERE id=?').get(id);
    assert.strictEqual(row.status, 'unverified');
    assert.ok(/tertunda/.test(row.last_error || ''), row.last_error);
    assert.strictEqual(hasReprobe(`image:${id}`), true, 're-probe rescheduled, not stuck');
    cancelReprobe(`image:${id}`);
    delete process.env.AWANSTREAM_REPROBE_DELAY_MS;
    db.prepare('DELETE FROM images WHERE id=?').run(id);
  });


  console.log('\n[reviewer ronde3] video uploaded / priorStatus error / scheduler audio error');
  await test('stale re-probe: uploaded video fake + queue-full not demoted/error/deleted', async () => {
    // Settled 'uploaded' video whose file would fail validation: a
    // stale re-probe timer must be a no-op, not error+delete.
    const fakeName = `${P}upfake.mp4`;
    const fakePath = path.join(uploadDir, fakeName);
    fs.writeFileSync(fakePath, 'palsu');
    createdFiles.push(fakePath);
    const fakeId = Number(db.prepare(
      "INSERT INTO videos (title, filename, size_bytes, status) VALUES (?, ?, 5, 'uploaded')",
    ).run(`${P}upfake`, fakeName).lastInsertRowid);
    await downloader.probeUploadedVideo(fakeId, fakePath, 3);
    let row = db.prepare('SELECT * FROM videos WHERE id=?').get(fakeId);
    assert.strictEqual(row.status, 'uploaded', 'fake uploaded not errored by stale re-probe');
    assert.ok(fs.existsSync(fakePath), 'uploaded file not deleted');
    assert.strictEqual(hasReprobe(`video:${fakeId}`), false, 'no re-probe scheduled');

    // Same under a full probe queue: must not demote to unverified.
    const realName = `${P}upfull.mp4`;
    const realPath = copyFixture(realMp4, realName, uploadDir);
    const realId = Number(db.prepare(
      "INSERT INTO videos (title, filename, size_bytes, status) VALUES (?, ?, 1, 'uploaded')",
    ).run(`${P}upfull`, realName).lastInsertRowid);
    let release;
    const gate = new Promise((r) => { release = r; });
    const blockers = Array.from({ length: 502 },
      () => mediaProbe.probeQueue.run(() => gate));
    try {
      await downloader.probeUploadedVideo(realId, realPath, 3);
    } finally {
      release();
      await Promise.all(blockers);
    }
    row = db.prepare('SELECT * FROM videos WHERE id=?').get(realId);
    assert.strictEqual(row.status, 'uploaded', 'queue-full does not demote uploaded');
    assert.ok(fs.existsSync(realPath), 'uploaded file kept under queue-full');
    assert.strictEqual(hasReprobe(`video:${realId}`), false, 'no re-probe scheduled');

    // In-flight: probe started while unverified, row settles uploaded
    // while validation waits — conditional updates must not error or
    // delete it when the (fake) validation finally lands.
    const raceName = `${P}uprace.mp4`;
    const racePath = path.join(uploadDir, raceName);
    fs.writeFileSync(racePath, 'palsu');
    createdFiles.push(racePath);
    const raceId = Number(db.prepare(
      "INSERT INTO videos (title, filename, size_bytes, status) VALUES (?, ?, 5, 'unverified')",
    ).run(`${P}uprace`, raceName).lastInsertRowid);
    let release2;
    const gate2 = new Promise((r) => { release2 = r; });
    const blockers2 = [0, 1].map(() => mediaProbe.probeQueue.run(() => gate2));
    try {
      const probing = downloader.probeUploadedVideo(raceId, racePath, 0);
      await sleep(150); // validation now waits behind the gate
      db.prepare("UPDATE videos SET status='uploaded' WHERE id=?").run(raceId);
      release2();
      await probing;
    } finally {
      release2();
      await Promise.all(blockers2);
    }
    row = db.prepare('SELECT * FROM videos WHERE id=?').get(raceId);
    assert.strictEqual(row.status, 'uploaded', 'settled mid-probe stays uploaded');
    assert.ok(fs.existsSync(racePath), 'settled mid-probe file kept');
    for (const id of [fakeId, realId, raceId]) {
      db.prepare('DELETE FROM videos WHERE id=?').run(id);
    }
  });

  await test('shutdown restores priorStatus error, never promotes to uploaded', async () => {
    const name = `${P}errprior.mp3`;
    copyFixture(songMp3, name, audioDir);
    const id = Number(db.prepare(
      "INSERT INTO audio_tracks (title, filename, size_bytes, status) VALUES (?, ?, 1, 'analyzing')",
    ).run(`${P}errprior`, name).lastInsertRowid);
    const svc = normalizer.createAudioNormalizerService();
    const fakeJob = {
      id, type: 'analyze', percent: 0, cancelled: false, process: null,
      controller: new AbortController(), priorStatus: 'error',
    };
    assert.strictEqual(audioManager.acquireJob(id, fakeJob), true);
    svc.analyzeJobs.set(id, fakeJob);
    await svc.shutdown();
    assert.strictEqual(audioManager.get(id).status, 'error',
      'error track stays error across shutdown');
    assert.ok(!audioManager.listReady().some((t) => t.id === id), 'picker excludes');
    db.prepare('DELETE FROM audio_tracks WHERE id=?').run(id);
  });

  await test('scheduler defers (pending) when audio overlay is error', async () => {
    const aName = `${P}schederr.mp3`;
    copyFixture(songMp3, aName, audioDir);
    const audioId = Number(db.prepare(
      "INSERT INTO audio_tracks (title, filename, size_bytes, status) VALUES (?, ?, 1, 'error')",
    ).run(`${P}schederr`, aName).lastInsertRowid);
    const videoId = Number(db.prepare(
      "INSERT INTO videos (title, filename, status) VALUES (?, ?, 'ready')",
    ).run(`${P}schedv`, `${P}schedv.mp4`).lastInsertRowid);
    const streamId = Number(db.prepare(
      `INSERT INTO streams (name, video_id, platform, rtmp_url, stream_key, status, audio_id)
       VALUES (?, ?, 'custom', 'rtmp://127.0.0.1:1/live', 'k', 'idle', ?)`,
    ).run(`${P}scheds`, videoId, audioId).lastInsertRowid);
    const now = new Date();
    const schedId = Number(db.prepare(
      `INSERT INTO schedules (stream_id, start_at, stop_at, status, schedule_type, paused)
       VALUES (?, ?, ?, 'pending', 'once', 0)`,
    ).run(streamId,
      new Date(now.getTime() - 60000).toISOString(),
      new Date(now.getTime() + 3600000).toISOString()).lastInsertRowid);
    let started = 0;
    scheduler.tick(db, {
      isRunning: () => false,
      startStream: () => { started++; },
      stopStream: () => {},
    }, 'Asia/Jakarta', now);
    const sch = db.prepare('SELECT * FROM schedules WHERE id=?').get(schedId);
    assert.strictEqual(started, 0, 'scheduler did not start with error audio');
    assert.strictEqual(sch.status, 'pending', 'schedule deferred, not error/started');
    assert.ok(/Audio overlay berstatus error/.test(sch.last_error), sch.last_error);
    db.prepare('DELETE FROM schedules WHERE id=?').run(schedId);
    db.prepare('DELETE FROM streams WHERE id=?').run(streamId);
    db.prepare('DELETE FROM videos WHERE id=?').run(videoId);
    db.prepare('DELETE FROM audio_tracks WHERE id=?').run(audioId);
  });


  console.log('\n[reviewer ronde4] error track never promoted by transient ends');
  const mkTrack = (label, status, lastError) => {
    const name = `${P}${label}.mp3`;
    copyFixture(songMp3, name, audioDir);
    return Number(db.prepare(
      `INSERT INTO audio_tracks (title, filename, size_bytes, status, last_error,
         duration_seconds, codec, channels)
       VALUES (?, ?, 1, ?, ?, 3, 'mp3', 1)`,
    ).run(`${P}${label}`, name, status, lastError || null).lastInsertRowid);
  };
  const ERR = 'Error lama (tes ronde4)';

  await test('error track: analyze/normalize probe queue-full stays error', async () => {
    const analyzeId = mkTrack('errqan', 'error', ERR);
    const normId = mkTrack('errqnorm', 'error', ERR);
    let release;
    const gate = new Promise((r) => { release = r; });
    const blockers = Array.from({ length: 502 },
      () => mediaProbe.probeQueue.run(() => gate));
    try {
      const a = await normalizer.startAnalysis(
        analyzeId, audioManager.get(analyzeId), audioManager.getFilePath(analyzeId), {});
      assert.strictEqual(a.ok, false);
      const n = await normalizer.startNormalization(
        normId, audioManager.get(normId), audioManager.getFilePath(normId), {});
      assert.strictEqual(n.ok, false);
    } finally {
      release();
      await Promise.all(blockers);
    }
    for (const id of [analyzeId, normId]) {
      const row = audioManager.get(id);
      assert.strictEqual(row.status, 'error', 'queue-full must not promote error');
      assert.strictEqual(row.last_error, ERR, 'original error reason kept');
      assert.ok(!audioManager.listReady().some((t) => t.id === id), 'picker excludes');
      db.prepare('DELETE FROM audio_tracks WHERE id=?').run(id);
    }
  });

  await test('error track: normalize loudness queue-full stays error', async () => {
    const id = mkTrack('errloudq', 'error', ERR);
    let release;
    const gate = new Promise((r) => { release = r; });
    const blockers = Array.from({ length: 102 },
      () => audioManager.loudnessQueue.run(() => gate));
    try {
      const res = await normalizer.startNormalization(
        id, audioManager.get(id), audioManager.getFilePath(id), {});
      assert.strictEqual(res.ok, false);
      assert.ok(/penuh/.test(res.error), res.error);
    } finally {
      release();
      await Promise.all(blockers);
    }
    const row = audioManager.get(id);
    assert.strictEqual(row.status, 'error');
    assert.strictEqual(row.last_error, ERR);
    db.prepare('DELETE FROM audio_tracks WHERE id=?').run(id);
  });

  await test('error track: cancel analyze/normalize stays error', async () => {
    const analyzeId = mkTrack('errcanan', 'error', ERR);
    const a = await normalizer.startAnalysis(
      analyzeId, audioManager.get(analyzeId), audioManager.getFilePath(analyzeId),
      { onSpawn: () => normalizer.cancelJob(analyzeId, {}) });
    assert.strictEqual(a.ok, false);
    assert.strictEqual(a.cancelled, true, JSON.stringify(a));
    assert.strictEqual(audioManager.get(analyzeId).status, 'error', 'cancel analyze');
    assert.strictEqual(audioManager.get(analyzeId).last_error, ERR);
    db.prepare('DELETE FROM audio_tracks WHERE id=?').run(analyzeId);

    const normId = mkTrack('errcannorm', 'error', ERR);
    const n = await normalizer.startNormalization(
      normId, audioManager.get(normId), audioManager.getFilePath(normId),
      { onPass1Spawn: () => normalizer.cancelJob(normId, {}) });
    assert.strictEqual(n.ok, false);
    assert.strictEqual(n.cancelled, true, JSON.stringify(n));
    assert.strictEqual(audioManager.get(normId).status, 'error', 'cancel normalize');
    assert.strictEqual(audioManager.get(normId).last_error, ERR);
    db.prepare('DELETE FROM audio_tracks WHERE id=?').run(normId);
  });

  await test('error track: bulk-cancel queued stays error', async () => {
    const ids = [mkTrack('errbulk0', 'uploaded'), mkTrack('errbulk1', 'uploaded'),
      mkTrack('errbulk2', 'error', ERR)];
    assert.strictEqual(normalizer.bulkNormalize(ids, { userId: 1 }), 3);
    const queuedId = ids[2];
    assert.strictEqual(audioManager.getActiveJob(queuedId).type, 'normalize-queued');
    assert.strictEqual(normalizer.cancelJob(queuedId, { userId: 1 }).ok, true);
    assert.strictEqual(audioManager.getActiveJob(queuedId), null);
    assert.strictEqual(audioManager.get(queuedId).status, 'error', 'bulk-cancel');
    assert.strictEqual(audioManager.get(queuedId).last_error, ERR);
    for (const id of ids.slice(0, 2)) {
      const row = await waitFor(() => {
        const r = audioManager.get(id);
        return r.status === 'uploaded' && !audioManager.getActiveJob(id) ? r : null;
      }, 30000, `bulk ${id} done`);
      createdFiles.push(path.join(audioDir, row.filename));
    }
    for (const id of ids) db.prepare('DELETE FROM audio_tracks WHERE id=?').run(id);
  });

  await test('error track: pump-skip (file gone) stays error', async () => {
    const ids = [mkTrack('errskip0', 'uploaded'), mkTrack('errskip1', 'uploaded'),
      mkTrack('errskip2', 'error', ERR)];
    assert.strictEqual(normalizer.bulkNormalize(ids, { userId: 1 }), 3);
    const queuedId = ids[2];
    assert.strictEqual(audioManager.getActiveJob(queuedId).type, 'normalize-queued');
    fs.unlinkSync(audioManager.getFilePath(queuedId));
    const row = await waitFor(() => {
      const r = audioManager.get(queuedId);
      return r.status === 'error' && !audioManager.getActiveJob(queuedId) ? r : null;
    }, 30000, 'pump-skip restores error');
    assert.strictEqual(row.last_error, ERR, 'pump-skip keeps original error');
    for (const id of ids.slice(0, 2)) {
      const done = await waitFor(() => {
        const r = audioManager.get(id);
        return r.status === 'uploaded' && !audioManager.getActiveJob(id) ? r : null;
      }, 30000, `bulk ${id} done`);
      createdFiles.push(path.join(audioDir, done.filename));
    }
    for (const id of ids) db.prepare('DELETE FROM audio_tracks WHERE id=?').run(id);
  });

  await test('upload loudness cancel: unverified + re-probe, not uploaded', async () => {
    process.env.AWANSTREAM_REPROBE_DELAY_MS = '60000';
    let release;
    const gate = new Promise((r) => { release = r; });
    const blockers = [0, 1].map(() => audioManager.loudnessQueue.run(() => gate));
    const name = `${P}uploudcancel.mp3`;
    copyFixture(songMp3, name, audioDir);
    let id;
    try {
      id = audioManager.register({ title: `${P}uploudcancel`, filename: name, size: 1 });
      await waitFor(() => audioManager.get(id).status === 'analyzing',
        10000, 'upload analyzing');
      assert.strictEqual(audioManager.cancel(id), true);
      await waitFor(() => audioManager.get(id).status === 'unverified'
        && !audioManager.getActiveJob(id), 10000, 'cancel restores unverified');
    } finally {
      release();
      await Promise.all(blockers);
    }
    assert.ok(!audioManager.listReady().some((t) => t.id === id), 'picker excludes');
    assert.strictEqual(hasReprobe(`audio:${id}`), true, 're-probe rescheduled');
    cancelReprobe(`audio:${id}`);
    delete process.env.AWANSTREAM_REPROBE_DELAY_MS;
    db.prepare('DELETE FROM audio_tracks WHERE id=?').run(id);
  });

  await test('reconcileOnBoot crash restores prior_status, legacy unverified', async () => {
    process.env.AWANSTREAM_REPROBE_DELAY_MS = '60000';
    const mkCrash = (label, status, prior, lastError) => {
      const name = `${P}${label}.mp3`;
      copyFixture(songMp3, name, audioDir);
      return Number(db.prepare(
        `INSERT INTO audio_tracks (title, filename, size_bytes, status, prior_status, last_error)
         VALUES (?, ?, 1, ?, ?, ?)`,
      ).run(`${P}${label}`, name, status, prior, lastError || null).lastInsertRowid);
    };
    const errId = mkCrash('crasherr', 'analyzing', 'error', ERR);
    const upId = mkCrash('crashup', 'normalizing', 'uploaded', null);
    const unvId = mkCrash('crashunv', 'analyzing', 'unverified', null);
    const legacyId = mkCrash('crashlegacy', 'normalizing', null, null);
    try {
      audioManager.reconcileOnBoot();
      assert.strictEqual(audioManager.get(errId).status, 'error', 'crash keeps error');
      assert.strictEqual(audioManager.get(errId).last_error, ERR, 'original reason kept');
      assert.strictEqual(audioManager.get(upId).status, 'uploaded', 'crash keeps uploaded');
      assert.strictEqual(audioManager.get(unvId).status, 'unverified');
      assert.strictEqual(audioManager.get(legacyId).status, 'unverified',
        'legacy unknown prior is re-probed, not guessed uploaded');
      assert.strictEqual(hasReprobe(`audio:${errId}`), false);
      assert.strictEqual(hasReprobe(`audio:${unvId}`), true);
      assert.strictEqual(hasReprobe(`audio:${legacyId}`), true);
      assert.ok(!audioManager.listReady().some((t) => t.id === errId), 'picker excludes');
    } finally {
      cancelReprobe(`audio:${unvId}`);
      cancelReprobe(`audio:${legacyId}`);
      delete process.env.AWANSTREAM_REPROBE_DELAY_MS;
      for (const id of [errId, upId, unvId, legacyId]) {
        db.prepare('DELETE FROM audio_tracks WHERE id=?').run(id);
      }
    }
  });

  await test('error track: successful analyze retry promotes to uploaded', async () => {
    const id = mkTrack('errretry', 'error', ERR);
    assert.strictEqual(normalizer.canStart(id, { normalize: false }).ok, true,
      'error track may retry (not blocked)');
    const res = await normalizer.startAnalysis(
      id, audioManager.get(id), audioManager.getFilePath(id), {});
    assert.strictEqual(res.ok, true, res.error);
    const row = audioManager.get(id);
    assert.strictEqual(row.status, 'uploaded', 'measured success promotes');
    assert.strictEqual(row.last_error, null);
    assert.strictEqual(row.prior_status, null);
    db.prepare('DELETE FROM audio_tracks WHERE id=?').run(id);
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  // Cleanup fixture files in shared upload dirs.
  for (const f of createdFiles) { try { fs.unlinkSync(f); } catch (_) {} }
  try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch (_) {}
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
