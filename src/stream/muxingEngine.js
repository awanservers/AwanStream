const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const { decryptSecret } = require('../secretBox');
const { effectivePlaylistMode } = require('../playlistMode');

// Same scheme whitelist as streamManager.assertValidRtmpUrl — repeated
// here so the muxing path validates right before spawn even if the
// injected buildRtmpTarget ever changes.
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
}

function cleanupStreamEntry(entry) {
  if (!entry) return;
  entry.stopped = true;
  if (entry.finishTimer) {
    clearTimeout(entry.finishTimer);
    entry.finishTimer = null;
  }
  if (entry.nextTrackTimer) {
    clearTimeout(entry.nextTrackTimer);
    entry.nextTrackTimer = null;
  }
  if (entry.audioProcess) {
    const ap = entry.audioProcess;
    entry.audioProcess = null;
    try { if (ap.stdout) ap.stdout.unpipe(); } catch (_) {}
    try { ap.kill('SIGTERM'); } catch (_) {}
    const killTimer = setTimeout(() => {
      // exitCode/signalCode, not ap.killed: Node sets killed=true as soon as
      // SIGTERM is sent, so the old check never escalated to SIGKILL.
      try { if (ap.exitCode === null && ap.signalCode === null) ap.kill('SIGKILL'); } catch (_) {}
    }, 200);
    if (typeof killTimer.unref === 'function') killTimer.unref();
  }
  // End the main ffmpeg's PCM stdin. Without this it blocks forever reading
  // the starved pipe (feeder just killed, parent still holds the write end)
  // and never processes SIGTERM — Stop left an orphan pushing RTMP.
  // Non-muxing entries spawn with stdin 'ignore', so stdin is null there.
  try { if (entry.process && entry.process.stdin) entry.process.stdin.end(); } catch (_) {}
  if (entry.concatFilePath) {
    const cf = entry.concatFilePath;
    entry.concatFilePath = null;
    try { if (fs.existsSync(cf)) fs.unlinkSync(cf); } catch (_) {}
  }
}

function buildOrderedAudioQueue(items, shuffle, lastAudioId) {
  if (!items || items.length === 0) return [];
  const copy = items.slice();
  if (!shuffle || copy.length <= 1) return copy;
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = copy[i];
    copy[i] = copy[j];
    copy[j] = tmp;
  }
  if (lastAudioId && copy.length > 1 && copy[0].audio_id === lastAudioId) {
    const swapIdx = 1 + Math.floor(Math.random() * (copy.length - 1));
    const tmp = copy[0];
    copy[0] = copy[swapIdx];
    copy[swapIdx] = tmp;
  }
  return copy;
}

function createMuxingEngine({
  db,
  logsDir,
  uploadDir,
  getAudioManager,
  state,
  buildRtmpTarget,
  logRedactor,
  retryPolicy,
  healthMonitor,
  historyService,
}) {
  const { running, retryStopped } = state;
  const { redact, openStreamLog } = logRedactor;
  const { shouldRetry, scheduleRetry, clearStopped, resetRetryCount, beginManualStart, noteStableRun } = retryPolicy;
  const { updateActivity } = healthMonitor;
  const { saveHistory } = historyService;

  function startMuxingStream(stream, playlist, opts = {}) {
    const audioManager = getAudioManager();

    const rawVideos = db.prepare(`
      SELECT pi.video_id, pi.position, v.title, v.filename, v.status
      FROM playlist_items pi
      JOIN videos v ON v.id = pi.video_id
      WHERE pi.playlist_id = ?
      ORDER BY pi.position ASC, pi.id ASC
    `).all(playlist.id);

    if (rawVideos.length === 0) {
      throw new Error('Muxing playlist has no videos');
    }

    const validVideos = rawVideos
      .map((v) => ({ ...v, filePath: path.join(uploadDir, v.filename) }))
      .filter((v) => {
        try {
          return v.status !== 'unverified' && v.status !== 'error'
            && v.filename && fs.existsSync(v.filePath) && fs.statSync(v.filePath).size > 0;
        } catch (_) {
          return false;
        }
      });

    if (validVideos.length === 0) {
      throw new Error('Muxing playlist has no valid video files on disk');
    }

    const rawAudios = db.prepare(`
      SELECT pai.audio_id, pai.position, a.title, a.filename, a.status
      FROM playlist_audio_items pai
      JOIN audio_tracks a ON a.id = pai.audio_id
      WHERE pai.playlist_id = ?
      ORDER BY pai.position ASC, pai.id ASC
    `).all(playlist.id);

    if (rawAudios.length === 0) {
      throw new Error('Muxing playlist has no audio tracks');
    }

    const validAudios = rawAudios
      .map((a) => ({ ...a, filePath: audioManager.getFilePath(a.audio_id) }))
      .filter((a) => {
        try {
          return a.status !== 'unverified' && a.status !== 'error'
            && a.filePath && fs.existsSync(a.filePath) && fs.statSync(a.filePath).size > 0;
        } catch (_) {
          return false;
        }
      });

    if (validAudios.length === 0) {
      throw new Error('Muxing playlist has no valid audio tracks on disk');
    }

    assertValidRtmpUrl(stream.rtmp_url);
    const target = buildRtmpTarget(stream.rtmp_url, stream.stream_key);

    const firstVideo = validVideos[0];
    const args = [
      '-hide_banner',
      '-loglevel', 'info',
      '-stats_period', '10',
      '-stats',
      '-re',
    ];

    let concatFilePath = null;
    if (validVideos.length === 1) {
      args.push('-protocol_whitelist', 'file', '-stream_loop', '-1', '-i', firstVideo.filePath);
    } else {
      concatFilePath = path.join(logsDir, `stream-${stream.id}-mux-videos.txt`);
      const lines = ['ffconcat version 1.0'];
      for (const v of validVideos) {
        const escaped = v.filePath.replace(/'/g, "'\\''");
        lines.push(`file '${escaped}'`);
      }
      fs.writeFileSync(concatFilePath, lines.join('\n') + '\n', 'utf8');
      args.push('-protocol_whitelist', 'file', '-f', 'concat', '-safe', '0', '-stream_loop', '-1', '-i', concatFilePath);
    }

    // Input 1: Continuous s16le 44.1kHz stereo PCM stream fed sequentially by audio track decoders.
    args.push(
      '-f', 's16le',
      '-ar', '44100',
      '-ac', '2',
      '-protocol_whitelist', 'file,pipe',
      '-i', 'pipe:0',
      '-filter_complex', '[1:a]volume=1.0[aout]',
      '-map', '0:v:0',
      '-map', '[aout]'
    );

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
        '-ac', '2'
      );
    } else {
      args.push(
        '-c:v', 'copy',
        '-c:a', 'aac',
        '-b:a', '128k',
        '-ar', '44100'
      );
    }

    args.push(
      '-max_muxing_queue_size', '1024',
      '-f', 'flv',
      target
    );

    const { safeLog } = openStreamLog(stream.id, decryptSecret(stream.stream_key));

    const safeArgs = args.map((a) => redact(a, decryptSecret(stream.stream_key)));
    safeLog.write(`\n=== ${new Date().toISOString()} starting muxing ffmpeg (${validVideos.length} videos, ${validAudios.length} audios) ${safeArgs.join(' ')}\n`);

    let mainProc;
    try {
      mainProc = spawn('ffmpeg', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) {
      safeLog.write(`\n=== spawn failed: ${e.message}\n`);
      safeLog.end();
      throw e;
    }
    // Spawn succeeded: now it is safe to cancel a pending retry (fresh
    // manual start also resets the retry budget).
    if (opts.fromRetry || opts.fromAdvance) clearStopped(stream.id);
    else beginManualStart(stream.id);
    if (typeof opts.commitGeneration === 'function') opts.commitGeneration();
    db.prepare('UPDATE streams SET video_id=?, audio_id=? WHERE id=?')
      .run(firstVideo.video_id, validAudios[0].audio_id, stream.id);
    mainProc.stdin.on('error', () => { /* ignore EPIPE on shutdown */ });
    mainProc.stdout.on('data', (c) => {
      safeLog.write(c);
      updateActivity(stream.id);
    });
    mainProc.stderr.on('data', (c) => {
      safeLog.write(c);
      updateActivity(stream.id);
    });

    db.prepare(`UPDATE streams
      SET status='running', started_at=CURRENT_TIMESTAMP, stopped_at=NULL, last_error=NULL
      WHERE id=?`).run(stream.id);

    const entry = {
      process: mainProc,
      audioProcess: null,
      logStream: safeLog,
      lastActivity: Date.now(),
      startedAt: Date.now(),
      generation: opts.generation,
      isMuxing: true,
      stopped: false,
      completedNaturally: false,
      allAudioFailed: false,
      lastAudioError: null,
      currentAudioId: null,
      currentAudioIndex: -1,
      audioTransitions: 0,
      playedAudioIds: [],
      concatFilePath,
      finishTimer: null,
      nextTrackTimer: null,
    };
    running.set(stream.id, entry);

    // Per-stream mode wins; NULL columns inherit the playlist's settings.
    // First cycle must come from validAudios, not rawAudios: raw includes
    // unverified/error/missing tracks that validAudios already excluded,
    // so the first cycle used to play unchecked audio (later cycles
    // re-queried with the status filter and were clean).
    let audioQueue = buildOrderedAudioQueue(validAudios, effectivePlaylistMode(stream, playlist).shuffle, null);
    let queueIdx = -1;
    let consecutiveFailures = 0;

    function playNextAudioTrack() {
      if (entry.stopped || running.get(stream.id) !== entry) return;

      queueIdx++;
      if (queueIdx >= audioQueue.length) {
        const latestPl = db.prepare('SELECT loop_playlist, shuffle FROM playlists WHERE id=?').get(playlist.id);
        const latestStream = db.prepare('SELECT playlist_shuffle, playlist_loop FROM streams WHERE id=?').get(stream.id);
        const latestMode = effectivePlaylistMode(latestStream || stream, latestPl || playlist);
        const freshAudios = db.prepare(`
          SELECT pai.audio_id, pai.position, a.title, a.filename, a.status
          FROM playlist_audio_items pai
          JOIN audio_tracks a ON a.id = pai.audio_id
          WHERE pai.playlist_id = ? AND a.status NOT IN ('unverified', 'error')
          ORDER BY pai.position ASC, pai.id ASC
        `).all(playlist.id);

        if (latestPl && latestMode.loop && freshAudios.length > 0) {
          audioQueue = buildOrderedAudioQueue(freshAudios, latestMode.shuffle, entry.currentAudioId);
          queueIdx = 0;
        } else {
          safeLog.write(`\n=== ${new Date().toISOString()} muxing audio sequence completed ===\n`);
          entry.completedNaturally = true;
          try { mainProc.stdin.end(); } catch (_) {}
          entry.finishTimer = setTimeout(() => {
            try { mainProc.kill('SIGTERM'); } catch (_) {}
          }, 300);
          if (typeof entry.finishTimer.unref === 'function') entry.finishTimer.unref();
          return;
        }
      }

      const track = audioQueue[queueIdx];
      const trackPath = track ? audioManager.getFilePath(track.audio_id) : null;
      let fileValid = false;
      // Fresh status: a track demoted to unverified/error mid-cycle
      // (re-probe, delete race) must be skipped, not played from the
      // status captured when the queue was built.
      const freshTrack = track ? audioManager.get(track.audio_id) : null;
      if (trackPath && freshTrack
        && freshTrack.status !== 'unverified' && freshTrack.status !== 'error') {
        try {
          fileValid = fs.existsSync(trackPath) && fs.statSync(trackPath).size > 0;
        } catch (_) {
          fileValid = false;
        }
      }

      if (!fileValid) {
        safeLog.write(`\n=== ${new Date().toISOString()} muxing audio track missing/invalid (id=${track ? track.audio_id : '?'}), skipping ===\n`);
        consecutiveFailures++;
        if (consecutiveFailures >= audioQueue.length) {
          entry.allAudioFailed = true;
          entry.lastAudioError = 'All audio tracks in muxing playlist are missing or invalid';
          safeLog.write(`\n=== ${new Date().toISOString()} ${entry.lastAudioError} ===\n`);
          try { mainProc.stdin.end(); } catch (_) {}
          try { mainProc.kill('SIGTERM'); } catch (_) {}
          return;
        }
        playNextAudioTrack();
        return;
      }

      const isTransition = entry.currentAudioId !== null;
      entry.currentAudioId = track.audio_id;
      entry.currentAudioIndex = queueIdx;
      entry.playedAudioIds.push(track.audio_id);
      if (isTransition) {
        entry.audioTransitions++;
      }
      try {
        db.prepare('UPDATE streams SET audio_id=? WHERE id=?').run(track.audio_id, stream.id);
      } catch (_) {}

      safeLog.write(`\n=== ${new Date().toISOString()} muxing audio track [${queueIdx + 1}/${audioQueue.length}]: ${track.title || track.filename} (id=${track.audio_id}) ===\n`);

      const audioArgs = [
        '-hide_banner',
        '-loglevel', 'error',
        '-re',
        '-protocol_whitelist', 'file',
        '-i', trackPath,
        '-f', 's16le',
        '-ar', '44100',
        '-ac', '2',
        'pipe:1',
      ];
      const audioProc = spawn('ffmpeg', audioArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
      entry.audioProcess = audioProc;

      let bytesProduced = 0;
      audioProc.stdout.on('data', (chunk) => {
        bytesProduced += chunk.length;
        updateActivity(stream.id);
      });
      audioProc.stdout.pipe(mainProc.stdin, { end: false });
      audioProc.stderr.on('data', (c) => {
        safeLog.write(c);
      });

      let audioDone = false;
      const onAudioDone = (code, signal, spawnErr) => {
        if (audioDone) return;
        audioDone = true;
        if (entry.audioProcess === audioProc) {
          entry.audioProcess = null;
        }
        if (entry.stopped || running.get(stream.id) !== entry) return;
        if (spawnErr) code = code === null || code === undefined ? -1 : code;

        if (code !== 0 || bytesProduced === 0) {
          safeLog.write(`\n=== ${new Date().toISOString()} muxing audio track id=${track.audio_id} decode failed (code=${code}, signal=${signal}, bytes=${bytesProduced}), skipping ===\n`);
          consecutiveFailures++;
          if (consecutiveFailures >= audioQueue.length) {
            entry.allAudioFailed = true;
            entry.lastAudioError = 'All audio tracks in muxing playlist failed to decode';
            safeLog.write(`\n=== ${new Date().toISOString()} ${entry.lastAudioError} ===\n`);
            try { mainProc.stdin.end(); } catch (_) {}
            try { mainProc.kill('SIGTERM'); } catch (_) {}
            return;
          }
          playNextAudioTrack();
          return;
        }

        consecutiveFailures = 0;
        playNextAudioTrack();
      };
      audioProc.on('exit', (code, signal) => onAudioDone(code, signal, null));
      audioProc.on('error', (err) => {
        safeLog.write(`\n=== muxing audio spawn error: ${err.message}\n`);
        onAudioDone(null, null, err);
      });
    }

    let mainDone = false;
    const onMainDone = (code, signal, spawnErr) => {
      if (mainDone) return;
      mainDone = true;
      const isCurrent = running.get(stream.id) === entry;
      if (isCurrent) cleanupStreamEntry(entry);
      safeLog.write(`\n=== ${new Date().toISOString()} muxing ffmpeg exit code=${code} signal=${signal}${spawnErr ? ` spawnError=${spawnErr.message}` : ''}\n`);
      safeLog.end();
      if (!isCurrent) {
        // Stop -> start race: this process belongs to a superseded
        // session. Its exit must not touch the new session's DB row,
        // history, or retry state.
        return;
      }
      running.delete(stream.id);
      const info = db.prepare('SELECT status FROM streams WHERE id=?').get(stream.id);

      if (info && info.status === 'running') {
        if (entry.allAudioFailed) {
          const errMsg = entry.lastAudioError || 'All audio tracks in muxing playlist failed';
          db.prepare(`UPDATE streams
            SET status='error', stopped_at=CURRENT_TIMESTAMP, last_error=?
            WHERE id=?`).run(errMsg, stream.id);
          const fullStream = db.prepare('SELECT * FROM streams WHERE id=?').get(stream.id);
          if (fullStream) saveHistory(fullStream, 'error', errMsg);
          resetRetryCount(stream.id);
          return;
        }

        if (entry.completedNaturally) {
          db.prepare(`UPDATE streams
            SET status='idle', stopped_at=CURRENT_TIMESTAMP
            WHERE id=?`).run(stream.id);
          const fullStream = db.prepare('SELECT * FROM streams WHERE id=?').get(stream.id);
          if (fullStream) saveHistory(fullStream, 'completed', null);
          resetRetryCount(stream.id);
          return;
        }

        const failed = !!spawnErr || (code !== 0 && signal !== 'SIGTERM');
        if (failed) {
          noteStableRun(stream.id, entry.startedAt);
          if (!retryStopped.has(stream.id) && shouldRetry(stream.id)) {
            scheduleRetry(stream, firstVideo.filePath, spawnErr ? spawnErr.message : code);
          } else {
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
          db.prepare(`UPDATE streams
            SET status='idle', stopped_at=CURRENT_TIMESTAMP
            WHERE id=?`).run(stream.id);
          const fullStream = db.prepare('SELECT * FROM streams WHERE id=?').get(stream.id);
          if (fullStream) saveHistory(fullStream, 'completed', null);
          resetRetryCount(stream.id);
        }
      }
    };
    mainProc.on('exit', (code, signal) => onMainDone(code, signal, null));
    // Spawn failure (e.g. ffmpeg missing) fires 'error' and may never
    // fire 'exit'; without this the stream stayed 'running' forever.
    mainProc.on('error', (err) => onMainDone(null, null, err));

    playNextAudioTrack();
  }

  return {
    cleanupStreamEntry,
    buildOrderedAudioQueue,
    startMuxingStream,
  };
}

module.exports = {
  cleanupStreamEntry,
  buildOrderedAudioQueue,
  createMuxingEngine,
};

