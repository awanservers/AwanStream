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
const { decryptSecret, encryptSecret } = require('./secretBox');
const { effectivePlaylistMode } = require('./playlistMode');
const { playlistRefError } = require('./playlistTypes');

const logsDir = path.join(__dirname, '..', 'logs');
const uploadDir = path.join(__dirname, '..', 'public', 'uploads');
if (!fs.existsSync(logsDir)) fs.mkdirSync(logsDir, { recursive: true });

// Shared single source of truth for stream runtime & retry state
const running = new Map();          // streamId -> { process, logStream, lastActivity, ... }
const retryCount = new Map();       // streamId -> number
const retryTimers = new Map();      // streamId -> Timeout
const retryStopped = new Set();     // streamIds where user explicitly stopped (no retry)
const advanceTimers = new Map();    // streamId -> Timeout for the next playlist video
const generations = new Map();      // streamId -> session generation (stop/start race guard)
const terminating = new Map();      // streamId -> Promise settling when the old ffmpeg is dead
const shufflePlayed = new Map();    // streamId -> Set of videoIds played in this shuffle cycle
// Fase 2: target RTMP ingestion event YouTube per stream yang sedang
// jalan karena jadwal event otomatis. Retry/advance membaca ulang
// baris streams (key manual), jadi override ini yang memastikan
// mereka tetap push ke ingestion event, bukan fallback key manual.
// Start manual biasa membersihkannya; stop juga.
const rtmpOverrides = new Map();    // streamId -> { url, key }

const state = {
  running,
  retryCount,
  retryTimers,
  retryStopped,
  generations,
  isShuttingDown: false,
};

function bumpGeneration(streamId) {
  const id = Number(streamId);
  const gen = (generations.get(id) || 0) + 1;
  generations.set(id, gen);
  return gen;
}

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
  if (!plainKey) {
    throw new Error(key
      ? 'Stream key tidak bisa didekripsi (SESSION_SECRET berubah?). Masukkan ulang stream key.'
      : 'Stream key kosong. Stream ini dibuat untuk event otomatis YouTube; jalankan lewat jadwalnya, atau isi stream key manual di Edit Stream.');
  }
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
  stableRunMs: process.env.AWANSTREAM_RETRY_STABLE_MS,
});
const {
  shouldRetry,
  getRetryInfo,
  scheduleRetry,
  markStopped,
  clearStopped,
  resetRetryCount,
  beginManualStart,
  noteStableRun,
} = retryPolicy;

const healthMonitor = createHealthMonitor({
  db,
  logsDir,
  state,
  cleanupStreamEntry,
  noteStableRun,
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

// Stop -> start race: the previous ffmpeg may still be terminating
// (SIGTERM sent, SIGKILL escalation pending). Starting a second push
// to the same RTMP key immediately would race it, and the old
// process's exit handler could then write over the new session.
// Instead park a placeholder entry (isRunning stays true, edit stays
// blocked) and spawn for real once the old process is dead. A stop in
// the meantime replaces the placeholder, which cancels the deferred
// start via the identity check.
function deferStartUntilTerminated(stream, videoPath, audioPath, opts) {
  const generation = bumpGeneration(stream.id);
  const placeholder = {
    process: null,
    logStream: null,
    lastActivity: Date.now(),
    startedAt: Date.now(),
    generation,
    pendingStart: true,
  };
  running.set(stream.id, placeholder);
  // This start supersedes the stop that is still terminating: clear
  // the stopped flag now (a stop during the wait re-marks it and also
  // replaces the placeholder, cancelling the deferred start).
  clearStopped(stream.id);
  db.prepare(`UPDATE streams
    SET status='running', started_at=CURRENT_TIMESTAMP, stopped_at=NULL, last_error=NULL
    WHERE id=?`).run(stream.id);
  const wait = terminating.get(stream.id) || Promise.resolve();
  wait.then(() => {
    if (running.get(stream.id) !== placeholder) return;
    running.delete(stream.id);
    if (state.isShuttingDown || retryStopped.has(stream.id)) return;
    const fresh = db.prepare('SELECT * FROM streams WHERE id=?').get(stream.id);
    if (!fresh || fresh.status !== 'running') return;
    // Re-resolve paths from the fresh row in case it was edited while
    // the old process was dying.
    let freshVideoPath = videoPath;
    const video = db.prepare('SELECT filename FROM videos WHERE id=?').get(fresh.video_id);
    if (video) freshVideoPath = path.join(uploadDir, video.filename);
    let freshAudioPath = null;
    if (fresh.audio_id) {
      try { freshAudioPath = require('./audioManager').getFilePath(fresh.audio_id); } catch (_) {}
    }
    try {
      startStream(fresh, freshVideoPath, freshAudioPath, { ...opts, afterTerminate: true });
    } catch (e) {
      if (!running.has(stream.id)) {
        db.prepare(`UPDATE streams
          SET status='error', stopped_at=CURRENT_TIMESTAMP, last_error=?
          WHERE id=?`).run('Start failed: ' + e.message, stream.id);
        const fullStream = db.prepare('SELECT * FROM streams WHERE id=?').get(stream.id);
        if (fullStream) saveHistory(fullStream, 'error', 'Start failed: ' + e.message);
      }
    }
  });
}

function startStream(stream, videoPath, audioPath, opts = {}) {
  if (state.isShuttingDown) {
    throw new Error('StreamManager is shutting down');
  }
  if (running.has(stream.id)) {
    throw new Error('Stream already running');
  }
  // Never start over an active/queued normalize: it swaps the audio
  // file (and filename) mid-flight. Covers manual start, scheduler,
  // retry, advance and the deferred start uniformly.
  try {
    const busy = require('./audioManager').normalizeActiveForStream(stream);
    if (busy) {
      throw new Error(`Audio "${busy.title}" sedang dinormalisasi/antre normalize. Tunggu selesai, baru start stream.`);
    }
  } catch (e) {
    if (/sedang dinormalisasi/.test(e.message)) throw e;
    /* audioManager unavailable: do not block streaming on the check */
  }
  // Validate everything that can fail BEFORE clearing retry state: a
  // failed manual start must not cancel a pending retry and leave the
  // stream stuck at status='running' with no process and no timer.
  // Legacy rows with a mismatched playlist combination (title group as
  // source, video playlist as title group, ...) must fail loudly here
  // instead of streaming the wrong thing; create/edit already reject
  // such combinations, this covers rows written before that validation
  // and the scheduler path, which bypasses the routes.
  const refError = playlistRefError(db, stream);
  if (refError) {
    throw new Error(refError + '. Perbaiki pilihan playlist stream ini dulu, baru start lagi.');
  }
  // Event otomatis: scheduler menyerahkan ingestion event sebagai
  // override; retry/advance mewarisinya dari map; start manual
  // biasa (tanpa override, bukan retry/advance) membersihkannya
  // supaya tidak pernah push ke ingestion event lama.
  let rtmpOverride = null;
  if (opts.rtmpOverride && opts.rtmpOverride.url && opts.rtmpOverride.key) {
    rtmpOverride = { url: opts.rtmpOverride.url, key: opts.rtmpOverride.key };
    rtmpOverrides.set(stream.id, rtmpOverride);
  } else if (opts.fromRetry || opts.fromAdvance || opts.afterTerminate) {
    rtmpOverride = rtmpOverrides.get(stream.id) || null;
  } else {
    rtmpOverrides.delete(stream.id);
  }
  if (rtmpOverride) {
    stream = {
      ...stream,
      rtmp_url: rtmpOverride.url,
      stream_key: encryptSecret(rtmpOverride.key),
    };
  }
  const target = buildRtmpTarget(stream.rtmp_url, stream.stream_key);
  if (stream.playlist_id) {
    const playlist = db.prepare('SELECT * FROM playlists WHERE id=?').get(stream.playlist_id);
    if (playlist && playlist.type === 'muxing') {
      if (!opts.afterTerminate && terminating.has(stream.id)) {
        return deferStartUntilTerminated(stream, videoPath, audioPath, opts);
      }
      const generation = (generations.get(stream.id) || 0) + 1;
      return startMuxingStream(stream, playlist, {
        ...opts,
        generation,
        commitGeneration: () => generations.set(stream.id, generation),
      });
    }
  }
  if (!fs.existsSync(videoPath)) {
    throw new Error('Video file not found: ' + videoPath);
  }
  if (audioPath && !fs.existsSync(audioPath)) {
    throw new Error('Audio overlay file not found: ' + audioPath);
  }
  if (!opts.afterTerminate && terminating.has(stream.id)) {
    return deferStartUntilTerminated(stream, videoPath, audioPath, opts);
  }
  if (!opts.fromRetry && !opts.fromAdvance) {
    // Fresh session: shuffle cycle starts over.
    shufflePlayed.delete(stream.id);
  }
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

    // Determine if video has audio from cached probe columns only.
    // startStream is synchronous; probing here used to spawnSync ffprobe
    // and freeze the server. Unknown (legacy row) degrades to
    // overlay-only for this start — a mix filter referencing a missing
    // [0:a] would kill ffmpeg outright — and an async probe caches
    // has_audio so the next start mixes correctly.
    let videoHasAudio = null;
    const vidRow = db.prepare('SELECT id, has_audio, audio_codec FROM videos WHERE id=?').get(stream.video_id);
    if (vidRow && vidRow.has_audio !== null && vidRow.has_audio !== undefined) {
      videoHasAudio = vidRow.has_audio === 1;
    } else if (vidRow && vidRow.audio_codec) {
      videoHasAudio = true;
    } else {
      videoHasAudio = false;
      if (vidRow) {
        const videoProbe = require('./videoProbe');
        videoProbe.probeVideoInfoAsync(videoPath)
          .then((info) => {
            db.prepare('UPDATE videos SET has_audio=?, audio_codec=COALESCE(?, audio_codec) WHERE id=?')
              .run(info.audioCodec ? 1 : 0, info.audioCodec, vidRow.id);
          })
          .catch(() => {});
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
      // The overlay input loops forever (-stream_loop -1), so without
      // -shortest ffmpeg would keep encoding audio long after the
      // (finite) video ended and the stream would never finish/advance.
      args.push(
        '-filter_complex',
        `[1:a]volume=${vol}[aout]`,
        '-map', '0:v:0',
        '-map', '[aout]',
        '-shortest',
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

  let proc;
  try {
    proc = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    safeLog.write(`\n=== spawn failed: ${e.message}\n`);
    safeLog.end();
    throw e;
  }
  // Spawn succeeded: now it is safe to cancel a pending retry (a fresh
  // manual start also resets the retry budget).
  if (opts.fromRetry || opts.fromAdvance) clearStopped(stream.id);
  else beginManualStart(stream.id);
  const generation = bumpGeneration(stream.id);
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

  const stdEntry = {
    process: proc,
    logStream: safeLog,
    lastActivity: Date.now(),
    startedAt: Date.now(),
    generation,
  };
  running.set(stream.id, stdEntry);

  let done = false;
  const onDone = (code, signal, spawnErr) => {
    if (done) return;
    done = true;
    safeLog.write(`\n=== ${new Date().toISOString()} ffmpeg exit code=${code} signal=${signal}${spawnErr ? ` spawnError=${spawnErr.message}` : ''}\n`);
    safeLog.end();
    if (running.get(stream.id) !== stdEntry) {
      // Stop -> start race: this process belongs to a superseded
      // session. Its exit must not touch the new session's DB row,
      // history, playlist advance, or retry state.
      return;
    }
    running.delete(stream.id);
    const info = db.prepare('SELECT status FROM streams WHERE id=?').get(stream.id);

    // If the user stopped it we already set status to idle; only overwrite when still marked running.
    if (info && info.status === 'running') {
      const failed = !!spawnErr || (code !== 0 && signal !== 'SIGTERM');
      if (failed) {
        noteStableRun(stream.id, stdEntry.startedAt);
        // Check if we should auto-retry.
        if (!retryStopped.has(stream.id) && shouldRetry(stream.id)) {
          scheduleRetry(stream, videoPath, spawnErr ? spawnErr.message : code);
        } else {
          // Max retries reached or user stopped — mark as error.
          const errMsg = spawnErr
            ? `ffmpeg gagal dijalankan: ${spawnErr.message}`
            : `ffmpeg exited with code ${code}`;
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
  };
  proc.on('exit', (code, signal) => onDone(code, signal, null));
  // Spawn failure (e.g. ffmpeg missing from PATH) fires 'error' and
  // may never fire 'exit'; without this the stream stayed 'running'
  // forever with a dead entry in the running map.
  proc.on('error', (err) => onDone(null, null, err));
}

function clearRtmpOverride(streamId) {
  rtmpOverrides.delete(Number(streamId));
}

function stopStream(streamId) {
  const id = Number(streamId);
  rtmpOverrides.delete(id);
  const entry = running.get(id);
  // Invalidate every timer/exit handler captured by the old session.
  bumpGeneration(id);
  shufflePlayed.delete(id);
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
  // Only a session that was actually running earns a history row;
  // a double-stop must not duplicate it.
  if (stream && stream.status === 'running') saveHistory(stream, 'completed', null);
  if (!entry) return false;
  cleanupStreamEntry(entry);
  running.delete(id);
  // terminateProcess escalates SIGTERM -> SIGKILL based on exitCode/signalCode.
  // The old hand-rolled timer checked !process.killed, which is always false
  // once SIGTERM has been sent, so a hung ffmpeg was never force-killed and
  // Stop left it pushing RTMP as an orphan. The promise is tracked so
  // an immediate re-start waits for this process to actually die
  // instead of racing it (see deferStartUntilTerminated).
  if (entry.process) {
    const wait = terminateProcess(entry.process, { sigtermTimeout: 1000, sigkillTimeout: 1000 })
      .catch(() => {});
    terminating.set(id, wait);
    wait.then(() => {
      if (terminating.get(id) === wait) terminating.delete(id);
    });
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
    pendingStart: !!entry.pendingStart,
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
    WHERE pi.playlist_id = ? AND v.status NOT IN ('unverified', 'error')
    ORDER BY pi.position ASC
  `).all(stream.playlist_id);

  if (items.length === 0) return false;

  const playlist = db.prepare('SELECT * FROM playlists WHERE id=?').get(stream.playlist_id);
  if (!playlist || (playlist.type !== 'video' && playlist.type !== 'muxing')) return false;

  // Per-stream mode wins; NULL columns inherit the playlist's settings.
  const modeRow = db.prepare('SELECT playlist_shuffle, playlist_loop FROM streams WHERE id=?').get(stream.id);
  const mode = effectivePlaylistMode(modeRow || stream, playlist);

  // Track which videos already played in this shuffle cycle so
  // shuffle + loop off can actually finish, and shuffle + loop on
  // plays every video once before repeating any.
  let played = shufflePlayed.get(stream.id);
  if (!played) {
    played = new Set();
    shufflePlayed.set(stream.id, played);
  }
  played.add(stream.video_id);

  // Find current video position.
  const currentIdx = items.findIndex(i => i.video_id === stream.video_id);
  let nextItem;

  if (mode.shuffle) {
    let candidates = items.filter(i => !played.has(i.video_id));
    if (candidates.length === 0) {
      if (!mode.loop) {
        shufflePlayed.delete(stream.id);
        return false; // every video played once, loop off: finished
      }
      played = new Set([stream.video_id]);
      shufflePlayed.set(stream.id, played);
      candidates = items.filter(i => i.video_id !== stream.video_id);
      if (candidates.length === 0) candidates = items; // single-item loop
    }
    nextItem = candidates[Math.floor(Math.random() * candidates.length)];
  } else {
    // Sequential mode.
    let nextIdx = currentIdx + 1;
    if (nextIdx >= items.length) {
      if (mode.loop) {
        nextIdx = 0; // wrap around
      } else {
        shufflePlayed.delete(stream.id);
        return false; // playlist finished
      }
    }
    nextItem = items[nextIdx];
  }

  const videoPath = path.join(uploadDir, nextItem.filename);

  if (!fs.existsSync(videoPath)) return false;

  // Update stream's current video_id to the next one.
  db.prepare('UPDATE streams SET video_id=? WHERE id=?').run(nextItem.video_id, stream.id);

  // Small delay to avoid rapid restart loops on error.
  const existingTimer = advanceTimers.get(stream.id);
  if (existingTimer) clearTimeout(existingTimer);
  const generation = generations.get(stream.id);
  const timer = setTimeout(() => {
    advanceTimers.delete(stream.id);
    // Re-check at fire time: the user may have stopped, deleted, or
    // manually restarted the stream during the delay. Starting anyway
    // would resurrect a session they explicitly ended, orphan one
    // with no DB row, or stamp 'error' over the manual session.
    if (state.isShuttingDown || retryStopped.has(stream.id)) return;
    if (generations.get(stream.id) !== generation) return;
    if (running.has(stream.id)) return;
    const freshStream = db.prepare('SELECT * FROM streams WHERE id=?').get(stream.id);
    if (!freshStream || freshStream.status !== 'running') return;
    try {
      // The stream may have been edited during the delay (edit is
      // allowed while no process is running). Honour the edited
      // configuration instead of silently giving up and leaving the
      // stream stuck at status='running' with nothing playing.
      let startVideoPath = videoPath;
      if (freshStream.playlist_id !== stream.playlist_id
          || freshStream.video_id !== nextItem.video_id) {
        const video = db.prepare('SELECT filename FROM videos WHERE id=?')
          .get(freshStream.video_id);
        if (!video) throw new Error('Video tidak ditemukan');
        startVideoPath = path.join(uploadDir, video.filename);
      }
      // Resolve audio overlay path if configured.
      let audioPath = null;
      if (freshStream.audio_id) {
        const audioManager = require('./audioManager');
        audioPath = audioManager.getFilePath(freshStream.audio_id);
      }
      startStream(freshStream, startVideoPath, audioPath, { fromAdvance: true });
    } catch (e) {
      if (!running.has(stream.id)) {
        db.prepare(`UPDATE streams
          SET status='error', stopped_at=CURRENT_TIMESTAMP, last_error=?
          WHERE id=?`)
          .run('Playlist advance failed: ' + e.message, stream.id);
      }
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
  shufflePlayed.clear();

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
  clearRtmpOverride,
  isRunning,
  getRetryInfo,
  getStreamRuntimeInfo,
  advancePlaylist,
  reconcileOnBoot,
  tailLog,
  shutdown,
};
