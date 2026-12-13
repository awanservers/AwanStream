const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { db: defaultDb } = require('../db');
const defaultAudioManager = require('../audioManager');
const defaultNormalizerService = require('./audioNormalizerService');
const { terminateProcess } = require('../processUtils');

const silenceJobs = new Map();

/**
 * Parse time formats: decimal seconds (e.g. "124.5") or HH:MM:SS or MM:SS
 */
function parseTimeToSeconds(tStr) {
  if (typeof tStr === 'number') return tStr;
  if (!tStr) return 0;
  tStr = String(tStr).trim();
  if (!tStr) return 0;

  if (/^\d+(\.\d+)?$/.test(tStr)) {
    return parseFloat(tStr);
  }

  const parts = tStr.split(':');
  let sec = 0;
  if (parts.length === 2) {
    // MM:SS
    const m = parseInt(parts[0], 10);
    const s = parseFloat(parts[1]);
    if (isNaN(m) || isNaN(s)) return null;
    sec = m * 60 + s;
  } else if (parts.length === 3) {
    // HH:MM:SS
    const h = parseInt(parts[0], 10);
    const m = parseInt(parts[1], 10);
    const s = parseFloat(parts[2]);
    if (isNaN(h) || isNaN(m) || isNaN(s)) return null;
    sec = h * 3600 + m * 60 + s;
  } else {
    return null;
  }
  return sec;
}

/**
 * Parse FFmpeg silencedetect stderr output into non-silent segments.
 */
function parseSilenceStderr(stderr, totalDuration = 0) {
  const lines = String(stderr || '').split('\n');
  const silences = [];
  let lastStart = null;

  for (const line of lines) {
    const startMatch = line.match(/silence_start:\s+([\d.]+)/);
    if (startMatch) {
      lastStart = parseFloat(startMatch[1]);
    }
    const endMatch = line.match(/silence_end:\s+([\d.]+)\s+\|\s+silence_duration:\s+([\d.]+)/);
    if (endMatch && lastStart !== null) {
      const end = parseFloat(endMatch[1]);
      const duration = parseFloat(endMatch[2]);
      silences.push({ start: lastStart, end, duration });
      lastStart = null;
    }
  }

  const segments = [];
  let currentStart = 0;

  for (const sil of silences) {
    if (sil.start > currentStart + 0.5) {
      segments.push({
        start: currentStart,
        end: sil.start,
        duration: sil.start - currentStart,
      });
    }
    currentStart = sil.end;
  }

  if (totalDuration > currentStart + 0.5) {
    segments.push({
      start: currentStart,
      end: totalDuration,
      duration: totalDuration - currentStart,
    });
  }

  return { silences, segments };
}

function createAudioCutService(deps = {}) {
  const db = deps.db || defaultDb;
  const audioManager = deps.audioManager || defaultAudioManager;
  const normalizerService = deps.normalizerService || defaultNormalizerService;
  const audioDir = deps.audioDir || audioManager.audioDir;
  let isShuttingDown = false;
  const cutProcesses = new Set();
  const STDERR_TAIL_BYTES = 64 * 1024;
  const FFMPEG_TIMEOUT_MS = 10 * 60 * 1000;

  // Async ffmpeg runner: spawnSync froze the whole event loop (dashboard,
  // SSE, stream control) for the entire cut. Keeps only the stderr tail
  // (server-side log material) and kills the process after the timeout.
  function runFfmpeg(args) {
    return new Promise((resolve) => {
      let child;
      try {
        child = spawn('ffmpeg', args);
      } catch (err) {
        return resolve({ status: -1, stderr: '', error: err });
      }
      cutProcesses.add(child);
      let stderr = '';
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        terminateProcess(child, { sigtermTimeout: 5000, sigkillTimeout: 2000 }).catch(() => {});
      }, FFMPEG_TIMEOUT_MS);
      if (typeof timer.unref === 'function') timer.unref();
      child.stderr.on('data', (data) => {
        stderr = (stderr + data.toString()).slice(-STDERR_TAIL_BYTES);
      });
      child.on('error', (err) => {
        clearTimeout(timer);
        cutProcesses.delete(child);
        resolve({ status: -1, stderr, error: err, timedOut });
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        cutProcesses.delete(child);
        resolve({ status: timedOut ? -1 : code, stderr, timedOut });
      });
    });
  }

  // Client-facing cut error: never leak raw ffmpeg stderr or absolute
  // server paths. The tail goes to the server log only.
  function cutFailure(label, result) {
    console.error(`[audio-cut] ${label} failed (status ${result.status}${result.timedOut ? ', timeout' : ''}):`, result.stderr || (result.error && result.error.message) || '');
    return { ok: false, error: result.timedOut ? 'FFmpeg cut timed out' : 'FFmpeg cut failed' };
  }

  function detectSilence(audioId, opts = {}) {
    if (isShuttingDown) return Promise.resolve({ ok: false, error: 'Service is shutting down' });
    const id = Number(audioId);
    const track = audioManager.get(id);
    if (!track) {
      return Promise.resolve({ ok: false, status: 404, error: 'Track not found' });
    }

    const filePath = audioManager.getFilePath(id);
    if (!filePath || !fs.existsSync(filePath)) {
      return Promise.resolve({ ok: false, status: 404, error: 'Audio file missing from disk' });
    }

    return new Promise((resolve) => {
      try {
        const args = [
          '-hide_banner',
          '-i', filePath,
          '-af', 'silencedetect=noise=-40dB:d=1.0',
          '-f', 'null', '-',
        ];

        const child = spawn('ffmpeg', args);
        const jobEntry = {
          id,
          userId: opts.userId != null ? Number(opts.userId) : null,
          process: child,
          startedAt: Date.now(),
        };
        silenceJobs.set(id, jobEntry);

        // Keep only silence_start/silence_end lines, parsed incrementally:
        // buffering all ffmpeg stderr for a multi-hour track grows RAM
        // without bound, and a plain tail cap would drop early segments.
        const silenceLines = [];
        let pending = '';
        child.stderr.on('data', (data) => {
          pending += data.toString();
          const lines = pending.split('\n');
          pending = lines.pop();
          for (const line of lines) {
            if (line.includes('silence_start:') || line.includes('silence_end:')) {
              silenceLines.push(line);
            }
          }
        });

        child.on('close', () => {
          silenceJobs.delete(id);
          if (pending.includes('silence_start:') || pending.includes('silence_end:')) {
            silenceLines.push(pending);
          }
          const totalDuration = track.duration_seconds || 0;
          const { segments } = parseSilenceStderr(silenceLines.join('\n'), totalDuration);
          resolve({ ok: true, segments });
        });

        child.on('error', (err) => {
          silenceJobs.delete(id);
          resolve({ ok: false, status: 500, error: err.message });
        });
      } catch (err) {
        silenceJobs.delete(id);
        resolve({ ok: false, status: 500, error: err.message });
      }
    });
  }

  async function automaticCut({ audioId, startTime, endTime, title, folderId }) {
    if (isShuttingDown) return { ok: false, error: 'Service is shutting down' };
    const id = Number(audioId);
    const track = audioManager.get(id);

    if (!track) return { ok: false, error: 'Track not found' };
    if (!title || !String(title).trim()) return { ok: false, error: 'Title is required' };

    const startSec = parseTimeToSeconds(startTime);
    let endSec = parseTimeToSeconds(endTime);

    if (startSec === null || endSec === null || startSec < 0 || endSec <= startSec) {
      return { ok: false, error: 'Invalid start or end time format' };
    }

    // Clamp to the track duration (manualCut rejects instead; automatic
    // segments come from silence detection and may overshoot slightly).
    if (track.duration_seconds && endSec > track.duration_seconds) {
      endSec = track.duration_seconds;
    }
    if (endSec <= startSec) {
      return { ok: false, error: 'Start time exceeds track duration' };
    }

    const inputPath = audioManager.getFilePath(id);
    if (!inputPath || !fs.existsSync(inputPath)) {
      return { ok: false, error: 'Source file missing on disk' };
    }

    const ext = path.extname(track.filename);
    const outputFilename = `cut_${Date.now()}_${Math.random().toString(36).substring(2, 8)}${ext}`;
    const outputPath = path.join(audioDir, outputFilename);

    // Try lossless copy first
    let args = [
      '-y',
      '-ss', String(startSec),
      '-to', String(endSec),
      '-i', inputPath,
      '-c', 'copy',
      outputPath,
    ];

    let result = await runFfmpeg(args);
    if (result.status !== 0) {
      // Fallback: transcode instead of copy if copy fails
      args = [
        '-y',
        '-ss', String(startSec),
        '-to', String(endSec),
        '-i', inputPath,
        outputPath,
      ];
      result = await runFfmpeg(args);
      if (result.status !== 0) {
        try { if (fs.existsSync(outputPath)) fs.unlinkSync(outputPath); } catch (_) {}
        return cutFailure('automaticCut', result);
      }
    }

    let sizeBytes = 0;
    try {
      sizeBytes = fs.statSync(outputPath).size;
    } catch (_) {}

    const trimmedTitle = String(title).trim();
    const newId = audioManager.register({
      title: trimmedTitle,
      filename: outputFilename,
      size: sizeBytes,
      folderId: folderId ? Number(folderId) : null,
    });

    return { ok: true, id: newId, title: trimmedTitle, filename: outputFilename };
  }

  async function manualCut({ audioId, startTime, endTime, userId }) {
    if (isShuttingDown) return { ok: false, error: 'Service is shutting down' };
    const id = Number(audioId);
    const track = audioManager.get(id);

    if (!track) return { ok: false, error: 'Track not found' };

    const startSec = parseTimeToSeconds(startTime);
    const endSec = parseTimeToSeconds(endTime);

    if (startSec === null || endSec === null || startSec < 0 || endSec <= startSec) {
      return { ok: false, error: 'Invalid start or end time format' };
    }

    if (track.duration_seconds && endSec > track.duration_seconds) {
      return { ok: false, error: `End time exceeds track duration of ${Math.round(track.duration_seconds)}s` };
    }

    const filePath = audioManager.getFilePath(id);
    if (!filePath || !fs.existsSync(filePath)) {
      return { ok: false, error: 'Source file missing on disk' };
    }

    // Determine unique title for the manual cut segment
    let suffix = 1;
    let cutTitle = `${track.title} manual cut ${suffix}`;
    while (true) {
      const existing = db.prepare('SELECT 1 FROM audio_tracks WHERE title = ?').get(cutTitle);
      if (!existing) break;
      suffix++;
      cutTitle = `${track.title} manual cut ${suffix}`;
    }

    const ext = path.extname(track.filename);
    const cutFilename = `cut_manual_${Date.now()}_${Math.random().toString(36).substring(2, 8)}${ext}`;
    const cutPath = path.join(audioDir, cutFilename);

    // 1. Cut the segment out to the new file
    let cutArgs = [
      '-y',
      '-ss', String(startSec),
      '-to', String(endSec),
      '-i', filePath,
      '-c', 'copy',
      cutPath,
    ];
    let cutResult = await runFfmpeg(cutArgs);
    if (cutResult.status !== 0) {
      cutArgs = [
        '-y',
        '-ss', String(startSec),
        '-to', String(endSec),
        '-i', filePath,
        cutPath,
      ];
      cutResult = await runFfmpeg(cutArgs);
      if (cutResult.status !== 0) {
        try { if (fs.existsSync(cutPath)) fs.unlinkSync(cutPath); } catch (_) {}
        return cutFailure('manualCut segment', cutResult);
      }
    }

    // 2. Generate the remainder file for the original track (excluding the cut segment)
    const tempFilename = `temp_cut_${Date.now()}_${Math.random().toString(36).substring(2, 8)}${ext}`;
    const tempPath = path.join(audioDir, tempFilename);

    let remainderArgs = [];
    if (startSec > 0 && endSec < track.duration_seconds) {
      const filter = `[0:a]atrim=0:${startSec},asetpts=PTS-STARTPTS[a1];[0:a]atrim=${endSec}:${track.duration_seconds},asetpts=PTS-STARTPTS[a2];[a1][a2]concat=n=2:v=0:a=1[outa]`;
      remainderArgs = ['-y', '-i', filePath, '-filter_complex', filter, '-map', '[outa]', tempPath];
    } else if (startSec === 0) {
      remainderArgs = ['-y', '-ss', String(endSec), '-i', filePath, tempPath];
    } else {
      remainderArgs = ['-y', '-to', String(startSec), '-i', filePath, tempPath];
    }

    const remainderResult = await runFfmpeg(remainderArgs);
    if (remainderResult.status !== 0) {
      try { fs.unlinkSync(cutPath); } catch (_) {}
      try { if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath); } catch (_) {}
      cutFailure('manualCut remainder', remainderResult);
      return { ok: false, error: 'Failed to modify original track audio' + (remainderResult.timedOut ? ' (timeout)' : '') };
    }

    // 3. Swap the files on disk for the original track
    try {
      fs.unlinkSync(filePath);
      fs.renameSync(tempPath, filePath);
    } catch (err) {
      try { fs.unlinkSync(cutPath); } catch (_) {}
      try { fs.unlinkSync(tempPath); } catch (_) {}
      return { ok: false, error: 'Failed to replace original file: ' + err.message };
    }

    // 4. Register the new cut segment track
    let sizeBytes = 0;
    try { sizeBytes = fs.statSync(cutPath).size; } catch (_) {}
    const newId = audioManager.register({
      title: cutTitle,
      filename: cutFilename,
      size: sizeBytes,
      folderId: track.folder_id,
    });

    // 5. Re-probe the updated original file and update its database metadata
    const info = audioManager.probe(filePath);
    const stat = fs.statSync(filePath);

    db.prepare(`UPDATE audio_tracks SET
      size_bytes=?,
      duration_seconds=?,
      codec=?,
      bitrate=?,
      sample_rate=?,
      channels=?,
      normalized=0,
      status='uploaded',
      last_error=NULL,
      status_log='[Manual Cut] Original file updated.'
      WHERE id=?`).run(
      stat.size,
      info.duration,
      info.codec,
      info.bitrate,
      info.sampleRate,
      info.channels,
      track.id
    );

    // Trigger analysis for the modified original track in background
    const updatedTrack = audioManager.get(id);
    if (updatedTrack) {
      normalizerService.startAnalysis(id, updatedTrack, filePath, { userId });
    }

    return { ok: true, id: newId, title: cutTitle, filename: cutFilename };
  }

  async function shutdown() {
    if (isShuttingDown) return;
    isShuttingDown = true;

    const cutProcs = Array.from(cutProcesses);
    await Promise.allSettled(cutProcs.map((proc) =>
      terminateProcess(proc, { sigtermTimeout: 2000, sigkillTimeout: 1000 }).catch(() => {})));
    cutProcesses.clear();

    const entries = Array.from(silenceJobs.entries());
    await Promise.allSettled(entries.map(async ([id, job]) => {
      try {
        if (job.process) {
          await terminateProcess(job.process, { sigtermTimeout: 2000, sigkillTimeout: 1000 });
        }
      } catch (_) {
      } finally {
        silenceJobs.delete(id);
      }
    }));
  }

  return {
    silenceJobs,
    parseTimeToSeconds,
    parseSilenceStderr,
    detectSilence,
    automaticCut,
    manualCut,
    shutdown,
  };
}

const defaultService = createAudioCutService();

module.exports = {
  ...defaultService,
  createAudioCutService,
};

