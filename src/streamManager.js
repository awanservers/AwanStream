// Manages FFmpeg child processes that push video files to RTMP endpoints.
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const { db } = require('./db');
const { createLogRedactor } = require('./stream/logRedactor');
const { createHistoryService } = require('./stream/historyService');
const { createRetryPolicy } = require('./stream/retryPolicy');
const { createHealthMonitor } = require('./stream/healthMonitor');
const { cleanupStreamEntry, createMuxingEngine } = require('./stream/muxingEngine');
const { terminateProcess } = require('./processUtils');
const { decryptSecret } = require('./secretBox');

const logsDir = path.join(__dirname, '..', 'logs');
const uploadDir = path.join(__dirname, '..', 'public', 'uploads');
if (!fs.existsSync(logsDir)) fs.mkdirSync(logsDir, { recursive: true });

// Shared single source of truth for stream runtime & retry state
const running = new Map();          // streamId -> { process, logStream, lastActivity, ... }
const retryCount = new Map();       // streamId -> number
const retryTimers = new Map();      // streamId -> Timeout
const retryStopped = new Set();     // streamIds where user explicitly stopped (no retry)
const advanceTimers = new Map();    // streamId -> Timeout for the next playlist video

const state = {
  running,
  retryCount,
  retryTimers,
  retryStopped,
  isShuttingDown: false,
};

// Only rtmp:// or rtmps:// targets may reach ffmpeg. Anything else
// (local path, file:, tcp:, http:) would make ffmpeg write to disk or
// connect to internal services. Checked at save time in the streams
// route and again here, right before spawn (defense in depth for rows
// saved before this validation existed).
function assertValidRtmpUrl(rtmpUrl) {
  let url;
  try {
    url = new URL(String(rtmpUrl || '').trim());
  } catch (_) {
    throw new Error('RTMP URL tidak valid. Gunakan rtmp:// atau rtmps://');
  }
  if ((url.protocol !== 'rtmp:' && url.protocol !== 'rtmps:') || !url.hostname) {
    throw new Error('RTMP URL harus rtmp:// atau rtmps:// dengan host yang valid.');
  }
  return url;
}

function buildRtmpTarget(rtmpUrl, key) {
  assertValidRtmpUrl(rtmpUrl);
  const trimmed = String(rtmpUrl).trim().replace(/\/+$/, '');
  const plainKey = decryptSecret(key);
  if (!plainKey) throw new Error('Stream key tidak bisa didekripsi (SESSION_SECRET berubah?). Masukkan ulang stream key.');
  return `${trimmed}/${plainKey}`;
}

const logRedactor = createLogRedactor({ db, logsDir });
const { redact, openStreamLog, tailLog } = logRedactor;

const historyService = createHistoryService({ db });
const { saveHistory } = historyService;

const retryPolicy = createRetryPolicy({
  db,
  logsDir,
  uploadDir,
  getAudioManager: () => require('./audioManager'),
  state,
  saveHistory,
  startStream: (...args) => startStream(...args),
});
const {
  shouldRetry,
  getRetryInfo,
  scheduleRetry,
  markStopped,
  clearStopped,
  resetRetryCount,
} = retryPolicy;

const healthMonitor = createHealthMonitor({
  db,
  logsDir,
  state,
  cleanupStreamEntry,
});
const {
  updateActivity,
  reconcileOnBoot,
} = healthMonitor;

const muxingEngine = createMuxingEngine({
  db,
  logsDir,
  uploadDir,
  getAudioManager: () => require('./audioManager'),
  state,
  buildRtmpTarget,
  logRedactor,
  retryPolicy,
  healthMonitor,
  historyService,
});
const { startMuxingStream } = muxingEngine;

function startStream(stream, videoPath, audioPath) {
  if (state.isShuttingDown) {
    throw new Error('StreamManager is shutting down');
  }
  if (running.has(stream.id)) {
    throw new Error('Stream already running');
  }
  if (stream.playlist_id) {
    const playlist = db.prepare('SELECT * FROM playlists WHERE id=?').get(stream.playlist_id);
    if (playlist && playlist.type === 'muxing') {
      return startMuxingStream(stream, playlist);
    }
  }
  if (!fs.existsSync(videoPath)) {
    throw new Error('Video file not found: ' + videoPath);
  }
  if (audioPath && !fs.existsSync(audioPath)) {
    throw new Error('Audio overlay file not found: ' + audioPath);
  }

  // Clear retry-stopped flag on fresh manual start.
  clearStopped(stream.id);

  const target = buildRtmpTarget(stream.rtmp_url, stream.stream_key);
  const args = [
    '-hide_banner',
    // `info` level supaya FFmpeg print stats periodically ke stderr (bitrate, speed, dll).
    // Dengan `warning`, FFmpeg diam saat streaming lancar → health check salah deteksi stale.
    '-loglevel', 'info',
    // Emit stats setiap 10 detik (default 0.5s terlalu verbose; ini cukup untuk health check).
    '-stats_period', '10',
    '-stats',
    '-re',
  ];
  if (stream.loop_video) args.push('-stream_loop', '-1');
  args.push('-protocol_whitelist', 'file', '-i', videoPath);

  // Audio overlay: add second input (looped independently) and mix with video's audio.
  const hasAudioOverlay = !!audioPath;
  if (hasAudioOverlay) {
    args.push('-protocol_whitelist', 'file', '-stream_loop', '-1', '-i', audioPath);
  }

  if (hasAudioOverlay) {
    // Mix video audio (input 0) with overlay audio (input 1).
    // Volume of overlay is configurable (default 0.3 = 30%).
    const vol = stream.audio_volume || '0.3';
    const mode = stream.audio_mode || 'mix';

    // Determine if video has audio. Prefer cached `videos.has_audio` column;
    // fall back to a one-time probe (cached back to DB) for older rows.
    let videoHasAudio = null;
    const vidRow = db.prepare('SELECT id, has_audio FROM videos WHERE id=?').get(stream.video_id);
    if (vidRow && vidRow.has_audio !== null && vidRow.has_audio !== undefined) {
      videoHasAudio = vidRow.has_audio === 1;
    } else {
      try {
        const videoProbe = require('./videoProbe');
        const info = videoProbe.probeVideoInfo(videoPath);
        videoHasAudio = !!info.audioCodec;
        // Cache result so subsequent starts skip the probe.
        if (vidRow) {
          db.prepare('UPDATE videos SET has_audio=? WHERE id=?')
            .run(videoHasAudio ? 1 : 0, vidRow.id);
        }
      } catch (_) {
        videoHasAudio = true; // safer default on probe failure
      }
    }

    if (videoHasAudio && mode === 'mix') {
      // Both video and overlay have audio → mix them.
      args.push(
        '-filter_complex',
        `[0:a]volume=1.0[va];[1:a]volume=${vol}[oa];[va][oa]amix=inputs=2:duration=first:dropout_transition=2[aout]`,
        '-map', '0:v:0',
        '-map', '[aout]',
      );
    } else {
      // Video has no audio or mode is 'replace' → use overlay audio directly at configured volume.
      args.push(
        '-filter_complex',
        `[1:a]volume=${vol}[aout]`,
        '-map', '0:v:0',
        '-map', '[aout]',
      );
    }
  } else {
    args.push(
      '-map', '0:v:0',
      '-map', '0:a:0?',
    );
  }

  if (stream.re_encode) {
    const kf = Math.max(1, Number(stream.keyframe_interval) || 2);
    const gop = kf * 60;
    const vb = stream.video_bitrate || '2500k';
    const m = /^(\d+)\s*([kKmM]?)$/.exec(vb);
    let bufsize = '5000k';
    if (m) {
      const n = Number(m[1]);
      const unit = m[2].toLowerCase() || 'k';
      bufsize = `${n * 2}${unit}`;
    }
    args.push(
      '-c:v', 'libx264',
      '-preset', stream.preset || 'veryfast',
      '-tune', 'zerolatency',
      '-profile:v', 'high',
      '-pix_fmt', 'yuv420p',
      '-b:v', vb,
      '-maxrate', vb,
      '-bufsize', bufsize,
      '-g', String(gop),
      '-keyint_min', String(gop),
      '-sc_threshold', '0',
      '-force_key_frames', `expr:gte(t,n_forced*${kf})`,
      '-c:a', 'aac',
      '-b:a', '128k',
      '-ar', '44100',
      '-ac', '2',
    );
  } else {
    args.push(
      '-c:v', 'copy',
      '-c:a', 'aac',
      '-b:a', '128k',
      '-ar', '44100',
    );
  }

  args.push(
    '-max_muxing_queue_size', '1024',
    '-f', 'flv',
    target,
  );

  const { safeLog } = openStreamLog(stream.id, decryptSecret(stream.stream_key));

  const safeArgs = args.map((a) => redact(a, decryptSecret(stream.stream_key)));
  safeLog.write(`\n=== ${new Date().toISOString()} starting ffmpeg ${safeArgs.join(' ')}\n`);

  const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
  proc.stdout.on('data', (c) => {
    safeLog.write(c);
    updateActivity(stream.id);
  });
  proc.stderr.on('data', (c) => {
    safeLog.write(c);
    updateActivity(stream.id);
  });

  db.prepare(`UPDATE streams
    SET status='running', started_at=CURRENT_TIMESTAMP, stopped_at=NULL, last_error=NULL
    WHERE id=?`).run(stream.id);

  const stdEntry = { process: proc, logStream: safeLog, lastActivity: Date.now() };
  running.set(stream.id, stdEntry);

  proc.on('exit', (code, signal) => {
    safeLog.write(`\n=== ${new Date().toISOString()} ffmpeg exit code=${code} signal=${signal}\n`);
    safeLog.end();
    if (running.get(stream.id) === stdEntry) {
      running.delete(stream.id);
    }
    const info = db.prepare('SELECT status FROM streams WHERE id=?').get(stream.id);

    // If the user stopped it we already set status to idle; only overwrite when still marked running.
    if (info && info.status === 'running') {
      const failed = code !== 0 && signal !== 'SIGTERM';
      if (failed) {
        // Check if we should auto-retry.
        if (!retryStopped.has(stream.id) && shouldRetry(stream.id)) {
          scheduleRetry(stream, videoPath, code);
        } else {
          // Max retries reached or user stopped — mark as error.
          const errMsg = `ffmpeg exited with code ${code}`;
          db.prepare(`UPDATE streams
            SET status='error', stopped_at=CURRENT_TIMESTAMP, last_error=?
            WHERE id=?`).run(errMsg, stream.id);
          const fullStream = db.prepare('SELECT * FROM streams WHERE id=?').get(stream.id);
          if (fullStream) saveHistory(fullStream, 'error', errMsg);
          resetRetryCount(stream.id);
        }
      } else {
        // Normal exit (video finished, non-loop). Check if playlist has next video.
        const advanced = advancePlaylist(stream);
        if (!advanced) {
          db.prepare(`UPDATE streams
            SET status='idle', stopped_at=CURRENT_TIMESTAMP
            WHERE id=?`).run(stream.id);
          const fullStream = db.prepare('SELECT * FROM streams WHERE id=?').get(stream.id);
          if (fullStream) saveHistory(fullStream, 'completed', null);
        }
        // Reset retry count on successful completion.
        resetRetryCount(stream.id);
      }
    }
  });

  proc.on('error', (err) => {
    safeLog.write(`\n=== spawn error: ${err.message}\n`);
  });
}

function stopStream(streamId) {
  const id = Number(streamId);
  const entry = running.get(id);
  // Mark as user-stopped so retry logic won't kick in.
  markStopped(id);
  // A playlist video may have just ended and scheduled the next one;
  // stopping in that window must cancel the pending start, otherwise
  // the stream resurrects ~1s after the user stopped it.
  const advanceTimer = advanceTimers.get(id);
  if (advanceTimer) {
    clearTimeout(advanceTimer);
    advanceTimers.delete(id);
  }
  // Read stream info before updating status (we need started_at for duration calc).
  const stream = db.prepare('SELECT * FROM streams WHERE id=?').get(id);
  db.prepare(`UPDATE streams
    SET status='idle', stopped_at=CURRENT_TIMESTAMP
    WHERE id=?`).run(id);
  if (stream) saveHistory(stream, 'completed', null);
  if (!entry) return false;
  cleanupStreamEntry(entry);
  running.delete(id);
  // terminateProcess escalates SIGTERM -> SIGKILL based on exitCode/signalCode.
  // The old hand-rolled timer checked !process.killed, which is always false
  // once SIGTERM has been sent, so a hung ffmpeg was never force-killed and
  // Stop left it pushing RTMP as an orphan.
  if (entry.process) {
    terminateProcess(entry.process, { sigtermTimeout: 1000, sigkillTimeout: 1000 }).catch(() => {});
  }
  return true;
}

function isRunning(streamId) {
  return running.has(Number(streamId));
}

function getStreamRuntimeInfo(streamId) {
  const entry = running.get(Number(streamId));
  if (!entry) return null;
  return {
    isRunning: true,
    isMuxing: !!entry.isMuxing,
    mainPid: entry.process ? entry.process.pid : null,
    audioPid: entry.audioProcess ? entry.audioProcess.pid : null,
    currentAudioId: entry.currentAudioId || null,
    currentAudioIndex: entry.currentAudioIndex ?? -1,
    audioTransitions: entry.audioTransitions || 0,
    playedAudioIds: Array.isArray(entry.playedAudioIds) ? entry.playedAudioIds.slice() : [],
  };
}

// Playlist advancement: when a video finishes (non-loop), check if the stream
// uses a playlist and start the next video automatically.
function advancePlaylist(stream) {
  if (state.isShuttingDown) return false;
  if (!stream.playlist_id) return false;

  const items = db.prepare(`
    SELECT pi.video_id, pi.position, v.filename
    FROM playlist_items pi JOIN videos v ON v.id = pi.video_id
    WHERE pi.playlist_id = ? ORDER BY pi.position ASC
  `).all(stream.playlist_id);

  if (items.length === 0) return false;

  const playlist = db.prepare('SELECT * FROM playlists WHERE id=?').get(stream.playlist_id);
  if (!playlist) return false;

  // Find current video position.
  const currentIdx = items.findIndex(i => i.video_id === stream.video_id);
  let nextIdx;

  if (playlist.shuffle) {
    // Shuffle mode: pick a random video that isn't the current one.
    if (items.length === 1) {
      nextIdx = 0;
    } else {
      do {
        nextIdx = Math.floor(Math.random() * items.length);
      } while (nextIdx === currentIdx);
    }
  } else {
    // Sequential mode.
    nextIdx = currentIdx + 1;
    if (nextIdx >= items.length) {
      if (playlist.loop_playlist) {
        nextIdx = 0; // wrap around
      } else {
        return false; // playlist finished
      }
    }
  }

  const nextItem = items[nextIdx];
  const videoPath = path.join(uploadDir, nextItem.filename);

  if (!fs.existsSync(videoPath)) return false;

  // Update stream's current video_id to the next one.
  db.prepare('UPDATE streams SET video_id=? WHERE id=?').run(nextItem.video_id, stream.id);

  // Small delay to avoid rapid restart loops on error.
  const existingTimer = advanceTimers.get(stream.id);
  if (existingTimer) clearTimeout(existingTimer);
  const timer = setTimeout(() => {
    advanceTimers.delete(stream.id);
    // Re-check at fire time: the user may have stopped or deleted the
    // stream during the delay. Starting anyway would resurrect a live
    // session they explicitly ended (or orphan one with no DB row).
    if (state.isShuttingDown || retryStopped.has(stream.id)) return;
    const freshStream = db.prepare('SELECT * FROM streams WHERE id=?').get(stream.id);
    if (!freshStream || freshStream.status !== 'running') return;
    if (freshStream.playlist_id !== stream.playlist_id) return;
    if (freshStream.video_id !== nextItem.video_id) return;
    try {
      // Resolve audio overlay path if configured.
      let audioPath = null;
      if (freshStream.audio_id) {
        const audioManager = require('./audioManager');
        audioPath = audioManager.getFilePath(freshStream.audio_id);
      }
      startStream(freshStream, videoPath, audioPath);
    } catch (e) {
      db.prepare(`UPDATE streams SET status='error', last_error=? WHERE id=?`)
        .run('Playlist advance failed: ' + e.message, stream.id);
    }
  }, 1000);
  advanceTimers.set(stream.id, timer);

  return true;
}

async function shutdown() {
  if (state.isShuttingDown) return;
  state.isShuttingDown = true;

  try {
    healthMonitor.stopHealthCheck();
  } catch (_) {}

  // Clear all retry timers
  for (const [streamId, timer] of retryTimers.entries()) {
    clearTimeout(timer);
    retryStopped.add(streamId);
  }
  retryTimers.clear();
  retryCount.clear();

  for (const timer of advanceTimers.values()) clearTimeout(timer);
  advanceTimers.clear();

  const entries = Array.from(running.entries());
  await Promise.allSettled(entries.map(async ([streamId, entry]) => {
    try {
      markStopped(streamId);
      try {
        const stream = db.prepare('SELECT * FROM streams WHERE id=?').get(streamId);
        db.prepare(`UPDATE streams SET status='idle', stopped_at=CURRENT_TIMESTAMP WHERE id=?`).run(streamId);
        if (stream) saveHistory(stream, 'completed', 'Server shutdown');
      } catch (_) {}

      const procs = [entry.process, entry.audioProcess].filter(Boolean);
      cleanupStreamEntry(entry);

      await Promise.all(procs.map(p => terminateProcess(p, { sigtermTimeout: 2000, sigkillTimeout: 1000 })));

      if (entry.logStream && !entry.logStream.destroyed) {
        try { entry.logStream.end(); } catch (_) {}
      }
    } catch (_) {
      // Continue even on individual stream cleanup failure
    } finally {
      running.delete(streamId);
    }
  }));
}

module.exports = {
  assertValidRtmpUrl,
  startStream,
  stopStream,
  isRunning,
  getRetryInfo,
  getStreamRuntimeInfo,
  advancePlaylist,
  reconcileOnBoot,
  tailLog,
  shutdown,
};
