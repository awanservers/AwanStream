'use strict';
// Audio tracks manager — separate from videos.
// Handles async ffprobe for audio files, stores metadata, cleanup on
// delete, and EBU R128 loudness normalization (target -14 LUFS).
//
// Concurrency rules (QA 2026-12-18):
//  - Every loudness ffmpeg (upload analysis, manual analyze, normalize
//    pass 1/2, post-normalize re-measure) runs through ONE bounded queue:
//    at most 2 at a time, however many files were uploaded at once.
//  - One job per track: activeJobs doubles as the per-track lock, so
//    double-normalize / normalize+analyze on the same track is rejected
//    instead of racing on the same file.
//  - Normalize never overwrites the original in place: it writes a temp
//    .m4a, validates + re-measures it, and only then swaps it in (with
//    rollback). The stored filename always matches the real format.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { db } = require('./db');
const { terminateProcess } = require('./processUtils');
const assetGuard = require('./assetGuard');
const mediaProbe = require('./mediaProbe');
const { createQueue } = require('./jobQueue');
const { scheduleReprobe, cancelReprobe, planBootReprobe } = require('./reprobe');
const {
  parseExactId, isSafeId, normalizeRow, formatIdForLog,
} = require('./exactId');

// Round 20: duplicate/non-exact audio ids refuse + log once
// instead of resolving to a neighbouring/first row's file.
const loggedOnce = new Set();
function logOnce(key, message) {
  if (loggedOnce.has(key)) return;
  if (loggedOnce.size > 10000) loggedOnce.clear();
  loggedOnce.add(key);
  console.error(message);
}
function exactAudioRows(audioId, cols) {
  const id = parseExactId(audioId);
  if (id === null) {
    logOnce('audio-nonexact:' + formatIdForLog(audioId),
      '[audio] audio_id ' + formatIdForLog(audioId)
      + ' bukan integer eksak; file/baris audio tidak ditunjuk '
      + 'agar tidak mengambil track lain.');
    return null;
  }
  const rows = db.prepare('SELECT ' + cols
    + ' FROM audio_tracks WHERE id IS ?')
    .safeIntegers(true).all(id);
  if (rows.length > 1) {
    logOnce('audio-dup:' + id.toString() + ':' + rows.length,
      '[audio] audio_id ' + id.toString() + ' cocok dengan '
      + rows.length + ' baris audio_tracks; file/barisnya tidak '
      + 'dipilih agar tidak memutar/menghapus track lain. '
      + 'Perbaiki id duplikat itu manual.');
    return null;
  }
  return rows;
}

const audioDir = path.join(__dirname, '..', 'public', 'uploads', 'audio');
if (!fs.existsSync(audioDir)) fs.mkdirSync(audioDir, { recursive: true });

const logsDir = path.join(__dirname, '..', 'logs');
if (!fs.existsSync(logsDir)) fs.mkdirSync(logsDir, { recursive: true });

// Per-track job lock + progress. Key: audioId -> jobState object.
const activeJobs = new Map();
let isShuttingDown = false;

// At most 2 loudness ffmpeg processes at once (upload analysis included).
const loudnessQueue = createQueue({ name: 'analisis loudness', concurrency: 2, maxQueue: 100 });

function getActiveJob(id) {
  // Jobs are Number-keyed; an unsafe id has no job and must
  // not alias the job of the rounded id.
  if (!isSafeId(id)) return null;
  return activeJobs.get(Number(id)) || null;
}

// Acquire the per-track lock. Returns false when another job (upload
// analysis, analyze, normalize) already owns this track.
function acquireJob(id, jobState) {
  if (!isSafeId(id)) return false;
  const numId = Number(id);
  if (activeJobs.has(numId)) return false;
  activeJobs.set(numId, jobState);
  return true;
}

function releaseJob(id, jobState) {
  if (!isSafeId(id)) return;
  const numId = Number(id);
  // Only the owner releases; a stale finally must not drop a newer job.
  if (!jobState || activeJobs.get(numId) === jobState) activeJobs.delete(numId);
}

// Running stream using this track, directly or via a muxing playlist.
function runningStreamUsing(audioId) {
  const id = parseExactId(audioId);
  if (id === null) return null;
  return db.prepare(`
    SELECT s.id, s.name FROM streams s
    LEFT JOIN playlist_audio_items pai ON pai.playlist_id = s.playlist_id AND pai.audio_id = ?
    WHERE (s.audio_id = ? OR pai.audio_id IS NOT NULL) AND s.status = 'running'
    LIMIT 1
  `).get(id, id) || null;
}

/**
 * Assess how stream-ready an audio file is.
 * Levels: 'ready' | 'ok' | 'needs-normalize' | 'unknown' | 'error'.
 * Never invents values: unmeasured loudness / unknown codec say so.
 */
function assessStreamReadiness(track) {
  if (!track) return { level: 'unknown', reasons: ['data tidak tersedia'] };
  if (track.status === 'error') {
    return { level: 'error', reasons: [track.last_error || 'file error'] };
  }
  if (track.status === 'unverified') {
    return { level: 'unknown', reasons: [track.last_error || 'file belum terverifikasi, menunggu probe ulang'] };
  }

  const reasons = [];
  let level = 'ready';

  const measured = track.integrated_lufs !== null && track.integrated_lufs !== undefined
    && Number.isFinite(Number(track.integrated_lufs));
  const isLoudnessOk = !!track.normalized || (
    measured && track.integrated_lufs >= -16.0 && track.integrated_lufs <= -12.0
  );

  if (!isLoudnessOk) {
    level = 'needs-normalize';
    reasons.push(measured
      ? `Loudness ${Number(track.integrated_lufs).toFixed(1)} LUFS, belum standar -14 LUFS`
      : 'Loudness belum diukur/dinormalisasi ke standar -14 LUFS');
  } else if (measured) {
    reasons.push(`Loudness ok: ${Number(track.integrated_lufs).toFixed(1)} LUFS`);
  } else {
    reasons.push('Loudness sudah dinormalisasi (nilai akhir belum terukur)');
  }

  if (!track.codec) {
    if (level === 'ready') level = 'ok';
    reasons.push('Codec belum terdeteksi');
  } else if (track.codec.toLowerCase() !== 'aac') {
    if (level === 'ready') level = 'ok';
    reasons.push(`Codec "${track.codec.toUpperCase()}" (Disarankan AAC untuk live streaming tanpa transcode audio)`);
  } else {
    reasons.push('Codec AAC (standar streaming)');
  }

  return { level, reasons };
}

// Loudness normalization defaults — YouTube standard.
const LOUDNESS_TARGET = {
  I: -14,    // integrated loudness (LUFS)
  TP: -1.5,  // true peak limit (dBFS)
  LRA: 11,   // loudness range (LU)
};

const SUPPORTED_EXT = /\.(mp3|m4a|aac|wav|ogg|opus|flac|wma)$/i;

function isSupportedFilename(filename) {
  return SUPPORTED_EXT.test(filename);
}

function logNormalizeFailure(label, filePath, detail) {
  try {
    fs.appendFileSync(
      path.join(logsDir, 'audio-normalize.log'),
      `[${new Date().toISOString()}] ${label} for ${filePath}\n${detail}\n`);
  } catch (_) {}
}

// Shared progress-stdout parser for loudness ffmpeg runs.
function wireProgress(child, onProgress) {
  let buf = '';
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let idx;
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      const eq = line.indexOf('=');
      if (eq === -1) continue;
      if (line.slice(0, eq) === 'out_time_ms') {
        const ms = Number(line.slice(eq + 1));
        if (Number.isFinite(ms) && ms > 0 && onProgress) onProgress(ms / 1_000_000);
      }
    }
  });
}

/**
 * Pass 1: analyze loudness (loudnorm print_format=json).
 * Resolves measurements or null. Rejects QueueFullError when the
 * loudness queue is full so callers can say so honestly.
 */
// A hung loudness ffmpeg must not hold a queue slot forever. Budget
// scales with duration (loudnorm on a weak CPU can be slower than
// realtime) and is capped; unknown duration gets 30 minutes.
function loudnessTimeoutMs(opts = {}) {
  if (Number(opts.timeoutMs) > 0) return Number(opts.timeoutMs);
  const dur = Number(opts.durationSeconds);
  if (Number.isFinite(dur) && dur > 0) {
    return Math.min(4 * 60 * 60 * 1000, Math.max(180000, dur * 3000 + 120000));
  }
  return 30 * 60 * 1000;
}

// Wire timeout + abort into a loudness child. Returns state + cleanup;
// state.timedOut tells the close handler why the child died.
function wireLoudnessLimits(child, opts, signal) {
  const state = { timedOut: false };
  let killTimer = null;
  const kill = () => {
    try { child.kill('SIGTERM'); } catch (_) {}
    killTimer = setTimeout(() => { try { child.kill('SIGKILL'); } catch (_) {} }, 5000);
    if (killTimer.unref) killTimer.unref();
  };
  const timer = setTimeout(() => { state.timedOut = true; kill(); }, loudnessTimeoutMs(opts));
  if (timer.unref) timer.unref();
  const onAbort = () => kill();
  if (signal) {
    if (signal.aborted) kill();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  state.cleanup = () => {
    clearTimeout(timer);
    if (killTimer) clearTimeout(killTimer);
    if (signal) signal.removeEventListener('abort', onAbort);
  };
  return state;
}

function analyzeLoudness(filePath, onProgress, onSpawn, opts = {}) {
  if (isShuttingDown) return Promise.resolve(null);
  return loudnessQueue.run(
    (signal) => analyzeLoudnessImpl(filePath, onProgress, onSpawn, opts, signal),
    { signal: opts.signal || null, priority: opts.priority || 0 });
}

function analyzeLoudnessImpl(filePath, onProgress, onSpawn, opts = {}, signal = null) {
  return new Promise((resolve) => {
    const args = [
      '-hide_banner', '-nostats',
      '-progress', 'pipe:1',
      '-protocol_whitelist', 'file', '-i', filePath,
      '-vn', '-map', '0:a:0',
      '-af', `loudnorm=I=${LOUDNESS_TARGET.I}:TP=${LOUDNESS_TARGET.TP}:LRA=${LOUDNESS_TARGET.LRA}:print_format=json`,
      '-f', 'null', '-',
    ];
    const child = spawn('ffmpeg', args);
    if (onSpawn) onSpawn(child);
    const limits = wireLoudnessLimits(child, opts, signal);
    let stderr = '';
    child.stderr.on('data', (d) => { stderr = (stderr + d.toString()).slice(-65536); });
    wireProgress(child, onProgress);

    let settled = false;
    const done = (v) => { if (!settled) { settled = true; limits.cleanup(); resolve(v); } };
    child.on('close', (code) => {
      if (limits.timedOut) {
        logNormalizeFailure('analyzeLoudness timeout', filePath,
          `melewati batas ${Math.round(loudnessTimeoutMs(opts) / 1000)} detik`);
        return done(null);
      }
      if (code !== 0) {
        logNormalizeFailure(`analyzeLoudness failed (exit ${code})`, filePath,
          stderr.split('\n').slice(-30).join('\n'));
        return done(null);
      }
      const start = stderr.lastIndexOf('{');
      const end = stderr.lastIndexOf('}');
      if (start === -1 || end <= start) {
        logNormalizeFailure('analyzeLoudness JSON not found', filePath, stderr.slice(-500));
        return done(null);
      }
      try {
        const json = JSON.parse(stderr.slice(start, end + 1));
        const measured = {
          input_i: parseFloat(json.input_i),
          input_tp: parseFloat(json.input_tp),
          input_lra: parseFloat(json.input_lra),
          input_thresh: parseFloat(json.input_thresh),
          target_offset: parseFloat(json.target_offset),
        };
        // Silence measures -inf: loudnorm pass 2 would fail/garbage.
        if (!Object.values(measured).every(Number.isFinite)) {
          logNormalizeFailure('analyzeLoudness non-finite measurement (silent file?)',
            filePath, JSON.stringify(measured));
          return done(null);
        }
        done(measured);
      } catch (err) {
        logNormalizeFailure('analyzeLoudness JSON parse error', filePath, err.message);
        done(null);
      }
    });
    child.on('error', (err) => {
      logNormalizeFailure('analyzeLoudness spawn error', filePath, err.message);
      done(null);
    });
  });
}

// Sensible AAC bitrate: stereo up to 192k, mono up to 96k, multichannel
// up to 256k; never inflate far beyond a low-bitrate source.
function chooseBitrateKbps({ channels, sourceBitrateBps } = {}) {
  const ch = Number(channels) || 2;
  const cap = ch <= 1 ? 96 : ch === 2 ? 192 : 256;
  const floor = ch <= 1 ? 64 : 96;
  const srcKbps = Number(sourceBitrateBps) > 0 ? Number(sourceBitrateBps) / 1000 : null;
  if (!srcKbps) return cap;
  const rounded = Math.round(srcKbps / 16) * 16;
  return Math.min(cap, Math.max(floor, rounded));
}

/**
 * Pass 2: apply loudnorm into a TEMP .m4a (AAC). The original file is
 * not touched here at all; finalizeNormalizedFile() swaps the result in
 * after validation. Metadata (title/artist/…) and attached cover art are
 * carried over when present.
 * Resolves { ok, tmpPath, bitrateKbps, error }.
 */
async function applyLoudnessNormalization(filePath, measured, onProgress, onSpawn, opts = {}) {
  if (isShuttingDown) return { ok: false, error: 'Server shutting down' };
  if (!measured || !Object.values(measured).every(Number.isFinite)) {
    return { ok: false, error: 'Pengukuran loudness tidak valid' };
  }
  // Probe (own bounded queue) for channels/bitrate/cover-art. Failure
  // only loses the extras, never blocks normalization.
  let probe = opts.probe || null;
  if (!probe) {
    try {
      probe = await mediaProbe.probeMedia(filePath, { signal: opts.signal || null });
    } catch (_) { probe = null; }
  }
  return loudnessQueue.run(
    (signal) => applyLoudnessImpl(filePath, measured, onProgress, onSpawn, opts, probe, signal),
    { signal: opts.signal || null, priority: opts.priority || 0 });
}

function applyLoudnessImpl(filePath, measured, onProgress, onSpawn, opts, probe, signal = null) {
  return new Promise((resolve) => {
    const tmpPath = opts.outputPath
      || `${filePath}.norm-tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}.m4a`;
    if (opts.onTmpPath) { try { opts.onTmpPath(tmpPath); } catch (_) {} }

    const streams = (probe && probe.streams) || [];
    const audioStream = streams.find((s) => s.codec_type === 'audio');
    const coverStream = streams.find(
      (s) => s.codec_type === 'video' && mediaProbe.isAttachedPic(s));
    const bitrateKbps = chooseBitrateKbps({
      channels: (audioStream && audioStream.channels) || opts.channels,
      sourceBitrateBps: (audioStream && audioStream.bit_rate)
        || (probe && probe.format && probe.format.bit_rate) || opts.sourceBitrateBps,
    });

    const afStr = 'loudnorm=' + [
      `I=${LOUDNESS_TARGET.I}`,
      `TP=${LOUDNESS_TARGET.TP}`,
      `LRA=${LOUDNESS_TARGET.LRA}`,
      `measured_I=${measured.input_i}`,
      `measured_TP=${measured.input_tp}`,
      `measured_LRA=${measured.input_lra}`,
      `measured_thresh=${measured.input_thresh}`,
      `offset=${measured.target_offset}`,
      'print_format=summary',
    ].join(':') + ',alimiter=limit=-1.5dB:level=disabled';

    const args = [
      '-hide_banner', '-nostats', '-y',
      '-progress', 'pipe:1',
      '-protocol_whitelist', 'file', '-i', filePath,
      '-map', '0:a:0',
    ];
    if (coverStream) args.push('-map', `0:${coverStream.index}`);
    args.push(
      '-af', afStr,
      '-c:a', 'aac',
      '-b:a', `${bitrateKbps}k`,
      '-ar', '48000',
      '-map_metadata', '0',
    );
    if (coverStream) args.push('-c:v', 'copy', '-disposition:v:0', 'attached_pic');
    args.push('-movflags', '+faststart', tmpPath);

    const child = spawn('ffmpeg', args);
    if (onSpawn) onSpawn(child);
    const limits = wireLoudnessLimits(child, opts, signal);
    let stderr = '';
    child.stderr.on('data', (d) => { stderr = (stderr + d.toString()).slice(-65536); });
    wireProgress(child, onProgress);

    let settled = false;
    const done = (v) => { if (!settled) { settled = true; limits.cleanup(); resolve(v); } };
    const cleanupTmp = () => { try { fs.unlinkSync(tmpPath); } catch (_) {} };
    child.on('close', (code) => {
      if (limits.timedOut) {
        logNormalizeFailure('applyLoudness timeout', filePath,
          `melewati batas ${Math.round(loudnessTimeoutMs(opts) / 1000)} detik`);
        cleanupTmp();
        return done({
          ok: false,
          timeout: true,
          error: `Normalize melewati batas waktu ${Math.round(loudnessTimeoutMs(opts) / 60000)} menit, file asli tidak diubah`,
        });
      }
      if (code !== 0) {
        logNormalizeFailure(`applyLoudness failed (exit ${code})`, filePath,
          stderr.split('\n').slice(-30).join('\n'));
        cleanupTmp();
        return done({ ok: false, error: 'Loudness normalization failed (Pass 2)' });
      }
      done({ ok: true, tmpPath, bitrateKbps });
    });
    child.on('error', (err) => {
      logNormalizeFailure('applyLoudness spawn error', filePath, err.message);
      cleanupTmp();
      done({ ok: false, error: 'Loudness normalization failed (Pass 2)' });
    });
  });
}

// Pick the honest final filename: same basename, .m4a extension, never
// clobbering another track's file.
function normalizedFilename(oldPath) {
  const dir = path.dirname(oldPath);
  const base = path.basename(oldPath).replace(/\.[^.]+$/, '');
  let candidate = `${base}.m4a`;
  for (let i = 2; fs.existsSync(path.join(dir, candidate))
    && path.join(dir, candidate) !== oldPath; i++) {
    candidate = `${base}-normalized${i > 2 ? `-${i}` : ''}.m4a`;
  }
  return candidate;
}

/**
 * Swap a validated normalized temp file in for the original.
 * commit(newFilename) runs after the new file is in place but before the
 * original is deleted; if commit throws, everything rolls back and the
 * original is byte-identical to before. Returns the new file path.
 */
function finalizeNormalizedFile(tmpPath, oldPath, commit) {
  const dir = path.dirname(oldPath);
  const newFilename = normalizedFilename(oldPath);
  const newPath = path.join(dir, newFilename);

  if (newPath === oldPath) {
    const backupPath = `${oldPath}.norm-backup-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    fs.renameSync(oldPath, backupPath);
    try {
      fs.renameSync(tmpPath, newPath);
      if (commit) commit(newFilename);
    } catch (e) {
      try { fs.unlinkSync(newPath); } catch (_) {}
      try { fs.renameSync(backupPath, oldPath); } catch (_) {}
      throw e;
    }
    try { fs.unlinkSync(backupPath); } catch (_) {}
    return newPath;
  }

  fs.renameSync(tmpPath, newPath);
  try {
    if (commit) commit(newFilename);
  } catch (e) {
    try { fs.unlinkSync(newPath); } catch (_) {}
    throw e;
  }
  try { fs.unlinkSync(oldPath); } catch (_) {}
  return newPath;
}

/**
 * Full two-pass normalization of a file on disk (no DB). The original is
 * only replaced after the temp result validates and re-measures.
 * Resolves { ok, measured, measuredAfter, filePath, error }.
 */
async function normalize(filePath) {
  const measured = await analyzeLoudness(filePath);
  if (!measured) return { ok: false, error: 'Loudness analysis failed (pass 1)' };

  const applied = await applyLoudnessNormalization(filePath, measured);
  if (!applied.ok) return { ok: false, error: applied.error, measured };

  try {
    const check = await mediaProbe.validateContent(applied.tmpPath, 'audio');
    if (!check.ok || !check.audio || check.audio.codec_name !== 'aac') {
      try { fs.unlinkSync(applied.tmpPath); } catch (_) {}
      return { ok: false, error: 'Hasil normalize tidak valid, file asli tidak diubah', measured };
    }
    const measuredAfter = await analyzeLoudness(applied.tmpPath).catch(() => null);
    const newPath = finalizeNormalizedFile(applied.tmpPath, filePath, null);
    return { ok: true, measured, measuredAfter, filePath: newPath };
  } catch (e) {
    try { fs.unlinkSync(applied.tmpPath); } catch (_) {}
    return { ok: false, error: e.message, measured };
  }
}

// Async probe -> { duration, codec, bitrate, sampleRate, channels }.
async function probeAsync(filePath, existingProbe, opts = {}) {
  const out = { duration: null, codec: null, bitrate: null, sampleRate: null, channels: null };
  const probe = existingProbe && existingProbe.ok
    ? existingProbe
    : await mediaProbe.probeMedia(filePath, opts);
  if (!probe || !probe.ok) return out;
  const s = (probe.streams || []).find((st) => st.codec_type === 'audio');
  if (s) {
    out.codec = s.codec_name || null;
    out.sampleRate = s.sample_rate ? Number(s.sample_rate) : null;
    out.channels = s.channels || null;
    if (s.bit_rate) out.bitrate = Number(s.bit_rate);
  }
  out.duration = probe.duration;
  if (!out.bitrate && probe.format && probe.format.bit_rate) {
    out.bitrate = Number(probe.format.bit_rate);
  }
  return out;
}

function uniqueTitle(base) {
  const exists = (t) => db.prepare('SELECT 1 FROM audio_tracks WHERE title=?').get(t);
  if (!exists(base)) return base;
  const stripped = base.replace(/\s*\(\d+\)\s*$/, '');
  for (let i = 2; i < 1000; i++) {
    const candidate = `${stripped} (${i})`;
    if (!exists(candidate)) return candidate;
  }
  return `${stripped} (${Date.now()})`;
}

// Rename a stored file so its extension matches its real codec.
// Returns the (possibly unchanged) filename; updates nothing in DB.
function honestFilename(filename, codec) {
  const ext = mediaProbe.audioExtForCodec(codec);
  if (!ext || path.extname(filename).toLowerCase() === ext) return filename;
  const base = filename.replace(/\.[^.]+$/, '');
  let candidate = base + ext;
  for (let i = 2; fs.existsSync(path.join(audioDir, candidate)); i++) {
    candidate = `${base}-${i}${ext}`;
  }
  fs.renameSync(path.join(audioDir, filename), path.join(audioDir, candidate));
  return candidate;
}

/**
 * Register an uploaded/imported audio file: insert row as 'unverified',
 * validate the actual content, fix a lying extension, then analyze
 * loudness through the bounded queue (max 2 concurrent).
 * Fake/corrupt files end as status='error' with a clear reason and the
 * file removed. A full probe queue keeps the file 'unverified' — never
 * ready, never in a picker — and re-probes with backoff until checked.
 * Returns the track id.
 */
function register({ title, filename, size, folderId }) {
  const folder = assetGuard.resolveFolder(db, folderId, 'audio');
  if (folder.error) throw new Error(folder.error);
  const finalTitle = uniqueTitle(assetGuard.nonEmptyTitle(title, filename));
  const result = db.prepare(`INSERT INTO audio_tracks
    (title, filename, size_bytes, status, folder_id)
    VALUES (?, ?, ?, 'unverified', ?)`).run(finalTitle, filename, size || 0, folder.folderId);
  const id = Number(result.lastInsertRowid);
  setImmediate(() => { processRegisteredAudio(id, 0).catch(() => {}); });
  return id;
}

function scheduleAudioReprobe(id, attempt) {
  if (!isSafeId(id)) {
    console.error('[audio] Reprobe track tidak dijadwalkan: id '
      + String(id) + ' bukan integer aman dan bisa menunjuk '
      + 'track lain.');
    return false;
  }
  return scheduleReprobe(`audio:${Number(id)}`, attempt,
    (a) => processRegisteredAudio(Number(id), a));
}

// Validate + analyze one unverified track. Also the re-probe entry point
// (queue-full retry, boot reconcile). No-op when another job owns it.
async function processRegisteredAudio(id, attempt = 0) {
  const row = get(id);
  // Stale re-probe guard: only an unverified track may be (re-)probed.
  // A timer scheduled while unverified can fire after the track already
  // became healthy (manual analyze, an earlier probe); re-running then
  // used to demote it back to unverified on queue-full, or error+delete
  // it, for a file that was already verified.
  if (!row || row.status !== 'unverified') return;
  const jobState = {
    id, type: 'upload-analyze', percent: 0, cancelled: false, process: null,
    controller: new AbortController(), priorStatus: 'unverified',
  };
  if (!acquireJob(id, jobState)) {
    // Someone else owns it right now; check again later if it is still
    // unverified when they finish (their finally does not re-probe).
    if (row.status === 'unverified') scheduleAudioReprobe(id, attempt + 1);
    return;
  }
  // Still ours to mutate? Cancelled (delete/shutdown/user cancel) or a
  // fresh status that is no longer unverified/analyzing means another
  // actor settled the track — never demote/delete/promote it from here.
  const stillOwned = () => {
    if (jobState.cancelled) return false;
    const cur = get(id);
    return !!cur && (cur.status === 'unverified' || cur.status === 'analyzing');
  };
  const rescheduleIfUnverified = () => {
    if (isShuttingDown) return; // boot reconcile re-probes
    const cur = get(id);
    if (cur && cur.status === 'unverified') scheduleAudioReprobe(id, attempt + 1);
  };
  let currentFilename = row.filename;
  try {
    let filePath = path.join(audioDir, currentFilename);
    if (!fs.existsSync(filePath)) {
      db.prepare(`UPDATE audio_tracks SET status='error', last_error=?
        WHERE id=? AND status='unverified'`)
        .run('File audio tidak ditemukan di disk', id);
      return;
    }

    let validation;
    try {
      validation = await mediaProbe.validateContent(filePath, 'audio', {
        signal: jobState.controller.signal,
      });
    } catch (e) {
      // Queue full / cancelled while waiting: keep the file unverified
      // (out of every picker) and re-probe; never mark a healthy track
      // error and never delete the download for a transient queue state.
      // Cancelled or already-settled tracks are left exactly as they are.
      if (!stillOwned()) { rescheduleIfUnverified(); return; }
      db.prepare(`UPDATE audio_tracks SET status='unverified', last_error=?
        WHERE id=? AND status='unverified'`)
        .run(`File belum terverifikasi: ${e.message}. Probe ulang otomatis.`, id);
      scheduleAudioReprobe(id, attempt + 1);
      return;
    }
    if (!stillOwned()) { rescheduleIfUnverified(); return; }
    if (!validation.ok) {
      const upd = db.prepare(`UPDATE audio_tracks SET status='error', last_error=?
        WHERE id=? AND status='unverified'`).run(validation.error, id);
      if (upd.changes > 0) { try { fs.unlinkSync(filePath); } catch (_) {} }
      return;
    }

    const info = await probeAsync(filePath, validation.probe);
    if (!stillOwned()) { rescheduleIfUnverified(); return; }

    // Extension must match content (e.g. AAC bytes in a .mp3 name).
    try {
      const renamed = honestFilename(currentFilename, info.codec);
      if (renamed !== currentFilename) {
        currentFilename = renamed;
        filePath = path.join(audioDir, currentFilename);
        db.prepare(`UPDATE audio_tracks SET filename=?
          WHERE id=? AND status='unverified'`).run(currentFilename, id);
      }
    } catch (_) { /* keep original name if rename fails */ }

    const analyzing = db.prepare(`UPDATE audio_tracks SET
      duration_seconds=?, codec=?, bitrate=?, sample_rate=?, channels=?,
      status='analyzing', prior_status='unverified', normalized=0,
      status_log='[Uploaded] Metadata probed successfully.'
      WHERE id=? AND status='unverified'`).run(
      info.duration, info.codec, info.bitrate, info.sampleRate, info.channels, id);
    if (analyzing.changes === 0) { rescheduleIfUnverified(); return; }

    let measured = null;
    let queueError = null;
    try {
      measured = await analyzeLoudness(
        filePath,
        (time) => {
          if (info.duration) {
            jobState.percent = Math.min(99, Math.round((time / info.duration) * 100));
          }
        },
        (child) => {
          jobState.process = child;
          if (jobState.cancelled) { try { child.kill('SIGTERM'); } catch (_) {} }
        },
        { signal: jobState.controller.signal, durationSeconds: info.duration },
      );
    } catch (e) {
      queueError = e;
    }

    if (measured) {
      const isAlreadyAac = info.codec && info.codec.toLowerCase() === 'aac';
      const isAlready48k = info.sampleRate === 48000;
      const isLoudnessOk = Math.abs(measured.input_i - LOUDNESS_TARGET.I) <= 1.5;
      const isPeakOk = measured.input_tp <= -1.0;
      const autoReady = isAlreadyAac && isAlready48k && isLoudnessOk && isPeakOk;

      db.prepare(`UPDATE audio_tracks SET
        integrated_lufs=?, true_peak_db=?, loudness_range=?, normalized=?,
        status='uploaded', prior_status=NULL, last_error=NULL,
        status_log = status_log || ?
        WHERE id=? AND status='analyzing'`).run(
        measured.input_i, measured.input_tp, measured.input_lra,
        autoReady ? 1 : 0,
        `\n[Analysis] Loudness: ${measured.input_i.toFixed(1)} LUFS (target: -14.0), True Peak: ${measured.input_tp.toFixed(1)} dBFS, LRA: ${measured.input_lra.toFixed(1)} LU. ${autoReady ? 'File matches streaming standards, auto-ready!' : 'Normalisation recommended to match AAC + -14 LUFS standard.'}`,
        id);
    } else if (jobState.cancelled) {
      // Cancel must not settle the track into the picker: back to
      // 'unverified' and re-probe (same as cancel during validation).
      db.prepare(`UPDATE audio_tracks SET
        status='unverified', prior_status=NULL,
        last_error='Analisis loudness dibatalkan. Probe ulang otomatis.',
        status_log = status_log || ?
        WHERE id=? AND status='analyzing'`).run(
        '\n[Analysis Cancelled] Loudness analysis cancelled by user.', id);
      rescheduleIfUnverified();
    } else {
      db.prepare(`UPDATE audio_tracks SET
        status='uploaded', prior_status=NULL, last_error=?,
        status_log = status_log || ?
        WHERE id=? AND status='analyzing'`).run(
        queueError ? `Analisis loudness ditunda: ${queueError.message}`
          : 'Loudness analysis failed',
        queueError ? '\n[Analysis Deferred] Antrean analisis penuh. Gunakan Analyze untuk mencoba lagi.'
          : '\n[Analysis Failed] Loudness analysis failed. You can retry manually.',
        id);
    }
  } catch (e) {
    // Unexpected failure: only a still-unverified/analyzing, uncancelled
    // track may be marked error; a settled healthy track stays healthy.
    try {
      if (stillOwned()) {
        db.prepare(`UPDATE audio_tracks SET status='error', last_error=?
          WHERE id=? AND status IN ('unverified', 'analyzing')`)
          .run(e.message, id);
      } else {
        rescheduleIfUnverified();
      }
    } catch (_) {}
  } finally {
    releaseJob(id, jobState);
  }
}

function getFilePath(audioId) {
  // Exact int64 (round 20 minor 3): Number() rounded
  // 9007199254740993 onto the neighbouring track's file.
  const rows = exactAudioRows(audioId, 'filename');
  const row = rows && rows[0];
  if (!row) return null;
  const p = path.join(audioDir, row.filename);
  return fs.existsSync(p) ? p : null;
}

/**
 * Delete an audio track. Refused while a normalize owns the track (cancel
 * it first) or a running stream uses it — deleting mid-normalize used to
 * race the file swap.
 */
function remove(audioId) {
  const exact = parseExactId(audioId);
  if (exact === null) return { ok: false, error: 'Track not found' };
  const rows = exactAudioRows(exact, '*');
  if (!rows) {
    return { ok: false, error: 'Track ambigu (id duplikat). '
      + 'Perbaiki data audio manual.' };
  }
  const track = rows[0] ? normalizeRow(rows[0]) : null;
  if (!track) return { ok: false, error: 'Track not found' };
  // Job locks are Number-keyed; an unsafe id has no job and
  // must not alias a neighbour's. DB writes bind the exact id.
  const id = isSafeId(exact) ? Number(exact) : null;

  const job = id === null ? null : getActiveJob(id);
  if (job && (job.type === 'normalize' || job.type === 'normalize-queued')) {
    return { ok: false, error: 'Audio sedang dinormalisasi. Batalkan normalize dulu, lalu hapus.' };
  }

  const inUse = runningStreamUsing(exact);
  if (inUse) {
    return { ok: false, error: `Used by running stream "${inUse.name}". Stop it first.` };
  }

  if (job) cancel(id);
  cancelReprobe(`audio:${exact.toString()}`);

  const removeTx = db.transaction((targetId) => {
    db.prepare('UPDATE streams SET audio_id=NULL WHERE audio_id=?').run(targetId);
    db.prepare('DELETE FROM playlist_audio_items WHERE audio_id=?').run(targetId);
    db.prepare('DELETE FROM audio_tracks WHERE id=?').run(targetId);
  });
  removeTx(exact);

  try { fs.unlinkSync(path.join(audioDir, track.filename)); } catch (_) {}
  return { ok: true };
}

function list() {
  return db.prepare('SELECT * FROM audio_tracks ORDER BY created_at DESC').all();
}

function listReady() {
  return db.prepare(`
    SELECT id, title, duration_seconds, codec, channels, size_bytes
    FROM audio_tracks
    WHERE status='uploaded'
    ORDER BY title ASC
  `).all();
}

function get(audioId) {
  const rows = exactAudioRows(audioId, '*');
  if (!rows || !rows[0]) return undefined;
  return normalizeRow(rows[0]);
}

function cancel(id) {
  const job = getActiveJob(id);
  if (!job) return false;
  job.cancelled = true;
  if (job.controller) { try { job.controller.abort(); } catch (_) {} }
  if (job.process) {
    terminateProcess(job.process, { sigtermTimeout: 1000, sigkillTimeout: 1000 }).catch(() => {});
  }
  return true;
}

// Normalize (running or bulk-queued) touching any audio this stream
// would play: direct overlay or any muxing-playlist track. Starting a
// stream mid-normalize races the file swap, so callers must refuse /
// defer. Returns { audioId, title } or null.
function normalizeActiveForStream(stream) {
  if (!stream) return null;
  const ids = new Set();
  // Only safe ids can own a Number-keyed job; an unsafe
  // audio_id must not alias another track's normalize job.
  if (stream.audio_id && isSafeId(stream.audio_id)) {
    ids.add(Number(stream.audio_id));
  }
  if (stream.playlist_id && parseExactId(stream.playlist_id) !== null) {
    try {
      const rows = db.prepare(
        'SELECT audio_id FROM playlist_audio_items WHERE playlist_id IS ?',
      ).safeIntegers(true).all(parseExactId(stream.playlist_id));
      for (const r of rows) {
        if (isSafeId(r.audio_id)) ids.add(Number(r.audio_id));
      }
    } catch (_) {}
  }
  for (const audioId of ids) {
    const job = getActiveJob(audioId);
    if (job && (job.type === 'normalize' || job.type === 'normalize-queued')) {
      const track = get(audioId);
      return { audioId, title: track ? track.title : String(audioId) };
    }
  }
  return null;
}

function reconcileOnBoot() {
  try {
    // A crash mid-analyze/normalize must restore the pre-job status
    // (persisted in prior_status at job start), never promote an
    // 'error'/'unverified' track to 'uploaded'. Legacy rows without a
    // prior_status settle 'unverified' and re-probe below instead of
    // being guessed healthy. last_error is preserved (an 'error'
    // track keeps its original reason).
    db.prepare(`UPDATE audio_tracks SET
      status=CASE WHEN prior_status IN ('uploaded', 'error', 'unverified')
        THEN prior_status ELSE 'unverified' END,
      prior_status=NULL,
      last_error=COALESCE(last_error, 'Proses terputus karena server restart. Coba lagi.')
      WHERE status IN ('normalizing', 'analyzing')`).run();
    // Round 17: verify (RAISE(IGNORE) = silent no-op); a track
    // stuck in normalizing/analyzing looks busy forever.
    const left = db.prepare(`SELECT COUNT(*) AS c FROM audio_tracks
      WHERE status IN ('normalizing', 'analyzing')`).get().c;
    if (left > 0) {
      console.error('[audio] Pemulihan status audio saat boot tidak '
        + 'tuntas: ' + left + ' track masih berstatus '
        + 'normalizing/analyzing sesudah UPDATE (mungkin diabaikan '
        + 'trigger RAISE(IGNORE)) padahal tidak ada proses yang jalan.');
    }
  } catch (err) {
    console.error('[audio] Pemulihan status audio saat boot gagal: '
      + (err && err.message ? err.message : String(err)));
  }
  // Tracks left unverified by a restart (queue-full / crash mid-probe)
  // get re-probed instead of sitting outside the picker forever.
  try {
    const rows = db.prepare(
      "SELECT id, (SELECT COUNT(*) FROM audio_tracks t2 "
      + "WHERE t2.id IS audio_tracks.id) AS dupCount "
      + "FROM audio_tracks WHERE status='unverified'",
    ).safeIntegers(true).all();
    const plan = planBootReprobe(rows);
    for (const skip of plan.skipped) {
      console.error('[audio] Track unverified tidak di-reprobe '
        + 'saat boot: ' + skip.reason + '; perbaiki id track '
        + 'itu manual. Track dibiarkan unverified.');
    }
    for (const id of plan.ids) scheduleAudioReprobe(id, 0);
  } catch (err) {
    console.error('[audio] Penjadwalan reprobe track unverified saat '
      + 'boot gagal: ' + (err && err.message ? err.message : String(err))
      + '. Track unverified bisa tetap di luar picker sampai '
      + 'diperiksa manual.');
  }
}

async function shutdown() {
  if (isShuttingDown) return;
  isShuttingDown = true;

  const entries = Array.from(activeJobs.entries());
  await Promise.allSettled(entries.map(async ([id, job]) => {
    try {
      job.cancelled = true;
      if (job.controller) { try { job.controller.abort(); } catch (_) {} }
      if (job.process) {
        await terminateProcess(job.process, { sigtermTimeout: 2000, sigkillTimeout: 1000 });
      }
      if (job.tmpPath) {
        try { fs.unlinkSync(job.tmpPath); } catch (_) {}
      }
      try {
        // An unverified track stays unverified across shutdown so the
        // next boot re-probes it — including a job that flipped it to
        // 'analyzing'/'normalizing' before validation finished
        // (priorStatus, incl. 'error' — never promoted to 'uploaded').
        // Only transient statuses are touched; a settled uploaded/error
        // row is never overwritten.
        const restore = ['uploaded', 'error', 'unverified'].includes(job.priorStatus)
          ? job.priorStatus : 'unverified';
        db.prepare(`UPDATE audio_tracks
          SET status=CASE WHEN status='unverified' THEN 'unverified' ELSE ? END,
              prior_status=NULL,
              last_error=?
          WHERE id=? AND status IN ('unverified', 'analyzing', 'normalizing')`)
          .run(restore, restore === 'error' && job.priorError
            ? job.priorError : 'job cancelled: server shutdown', id);
      } catch (_) {}
    } catch (_) {
    } finally {
      releaseJob(id, job);
    }
  }));
}

module.exports = {
  audioDir,
  isSupportedFilename,
  probeAsync,
  register,
  getFilePath,
  remove,
  list,
  listReady,
  get,
  reconcileOnBoot,
  normalize,
  analyzeLoudness,
  applyLoudnessNormalization,
  finalizeNormalizedFile,
  normalizedFilename,
  chooseBitrateKbps,
  LOUDNESS_TARGET,
  loudnessQueue,
  activeJobs,
  getActiveJob,
  acquireJob,
  releaseJob,
  runningStreamUsing,
  normalizeActiveForStream,
  processRegisteredAudio,
  scheduleAudioReprobe,
  loudnessTimeoutMs,
  cancel,
  assessStreamReadiness,
  shutdown,
};
