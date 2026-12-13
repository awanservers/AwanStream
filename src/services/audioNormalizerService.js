const fs = require('fs');
const { db: defaultDb } = require('../db');
const defaultAudioManager = require('../audioManager');
const { terminateProcess } = require('../processUtils');

const normJobs = new Map();
const analyzeJobs = new Map();

function logTime() {
  return `[${new Date().toLocaleTimeString('en-US', { hour12: false })}]`;
}

function createAudioNormalizerService(deps = {}) {
  const db = deps.db || defaultDb;
  const audioManager = deps.audioManager || defaultAudioManager;
  const logger = deps.logger || console;
  let isShuttingDown = false;
  // Bulk normalization queue: at most 2 ffmpeg jobs at once, otherwise a
  // bulk select spawns one ffmpeg per track and saturates CPU/RAM.
  const BULK_CONCURRENCY = 2;
  const bulkQueue = [];
  let bulkRunning = 0;

  function pumpBulkQueue() {
    while (!isShuttingDown && bulkRunning < BULK_CONCURRENCY && bulkQueue.length > 0) {
      const item = bulkQueue.shift();
      if (item.cancelled) continue;
      bulkRunning++;
      Promise.resolve()
        .then(() => startNormalization(item.id, item.track, item.filePath, item.opts))
        .catch(() => {})
        .finally(() => {
          bulkRunning--;
          pumpBulkQueue();
        });
    }
  }

  function canAccessJob(job, userId) {
    if (!job) return false;
    if (job.userId != null && userId != null && Number(job.userId) !== Number(userId)) {
      return false;
    }
    return true;
  }

  function startNormalization(id, track, filePath, opts = {}) {
    if (isShuttingDown) return Promise.resolve({ ok: false, error: 'Service is shutting down' });
    const numId = Number(id);
    const userId = opts.userId != null ? Number(opts.userId) : null;

    // Update status to normalizing, clear error, write starting log synchronously
    db.prepare(`UPDATE audio_tracks SET status='normalizing', status_log=?, last_error=NULL WHERE id=?`)
      .run(`${logTime()} Starting manual loudness normalization...\n`, numId);

    const jobState = {
      id: numId,
      type: 'normalize',
      stage: 'pass1',
      percent: 0,
      cancelled: false,
      process: null,
      userId,
      startedAt: Date.now(),
    };

    normJobs.set(numId, jobState);
    audioManager.activeJobs.set(numId, jobState);

    return new Promise((resolve) => {
      setImmediate(async () => {
        const appendLog = (msg) => {
          db.prepare(`UPDATE audio_tracks SET status_log = COALESCE(status_log, '') || ? WHERE id=?`)
            .run(`${logTime()} ${msg}\n`, numId);
        };

        try {
          if (jobState.cancelled) {
            db.prepare(`UPDATE audio_tracks SET status='uploaded', status_log = COALESCE(status_log, '') || ? WHERE id=?`)
              .run(`${logTime()} Normalization cancelled by user.\n`, numId);
            return resolve({ ok: false, cancelled: true });
          }

          appendLog('Running loudness analysis pass (Pass 1 of 2)...');

          const measured = await audioManager.analyzeLoudness(
            filePath,
            (time) => {
              if (track.duration_seconds) {
                const pct = Math.min(49, Math.round((time / track.duration_seconds) * 50));
                jobState.percent = pct;
              }
            },
            (child) => {
              jobState.process = child;
              if (jobState.cancelled) {
                try { child.kill('SIGTERM'); } catch (_) {}
              }
              if (typeof opts.onPass1Spawn === 'function') {
                try { opts.onPass1Spawn(child, jobState); } catch (_) {}
              }
            }
          );

          if (!measured || jobState.cancelled) {
            const activeJob = audioManager.getActiveJob(numId) || jobState;
            if (activeJob && activeJob.cancelled) {
              db.prepare(`UPDATE audio_tracks SET status='uploaded', status_log = COALESCE(status_log, '') || ? WHERE id=?`)
                .run(`${logTime()} Normalization cancelled by user.\n`, numId);
              return resolve({ ok: false, cancelled: true });
            }
            const errMsg = 'Loudness analysis failed (Pass 1)';
            db.prepare(`UPDATE audio_tracks SET status='error', last_error=?, normalized=0, status_log = COALESCE(status_log, '') || ? WHERE id=?`)
              .run(errMsg, `${logTime()} Error: ${errMsg}. Check logs/audio-normalize.log for details.\n`, numId);
            return resolve({ ok: false, error: errMsg });
          }

          appendLog(`Loudness analyzed: Input = ${measured.input_i.toFixed(1)} LUFS, True Peak = ${measured.input_tp.toFixed(1)} dBFS, LRA = ${measured.input_lra.toFixed(1)} LU.`);
          appendLog('Applying loudness normalization and brick-wall limiting to -14 LUFS (Pass 2 of 2)...');

          jobState.stage = 'pass2';

          const ok = await audioManager.applyLoudnessNormalization(
            filePath,
            measured,
            (time) => {
              if (track.duration_seconds) {
                const pct = Math.min(99, Math.round(50 + (time / track.duration_seconds) * 50));
                jobState.percent = pct;
              }
            },
            (child) => {
              jobState.process = child;
              if (jobState.cancelled) {
                try { child.kill('SIGTERM'); } catch (_) {}
              }
              if (typeof opts.onPass2Spawn === 'function') {
                try { opts.onPass2Spawn(child, jobState); } catch (_) {}
              }
            }
          );

          if (!ok || jobState.cancelled) {
            const activeJob = audioManager.getActiveJob(numId) || jobState;
            if (activeJob && activeJob.cancelled) {
              db.prepare(`UPDATE audio_tracks SET status='uploaded', status_log = COALESCE(status_log, '') || ? WHERE id=?`)
                .run(`${logTime()} Normalization cancelled by user.\n`, numId);
              return resolve({ ok: false, cancelled: true });
            }
            const errMsg = 'Loudness normalization failed (Pass 2)';
            db.prepare(`UPDATE audio_tracks SET status='error', last_error=?, normalized=0, status_log = COALESCE(status_log, '') || ? WHERE id=?`)
              .run(errMsg, `${logTime()} Error: ${errMsg}. Check logs/audio-normalize.log for details.\n`, numId);
            return resolve({ ok: false, error: errMsg });
          }

          appendLog('Loudness normalization complete! File updated.');
          appendLog('Probing updated file metadata...');

          const stat = fs.statSync(filePath);
          const newInfo = audioManager.probe(filePath);

          db.prepare(`UPDATE audio_tracks SET
            size_bytes=?,
            codec=COALESCE(?, codec),
            bitrate=COALESCE(?, bitrate),
            sample_rate=COALESCE(?, sample_rate),
            integrated_lufs=?,
            true_peak_db=?,
            loudness_range=?,
            normalized=1,
            status='uploaded',
            last_error=NULL,
            status_log = COALESCE(status_log, '') || ?
            WHERE id=?`).run(
            stat.size,
            newInfo.codec, newInfo.bitrate, newInfo.sampleRate,
            audioManager.LOUDNESS_TARGET.I, // -14
            audioManager.LOUDNESS_TARGET.TP, // -1.5
            measured.input_lra,
            `${logTime()} Finished! Audio normalized successfully.\n`,
            numId,
          );
          return resolve({ ok: true, measured });
        } catch (e) {
          logger.error('[normalizer] Normalization crashed:', e);
          db.prepare(`UPDATE audio_tracks SET status='error', last_error=?, status_log = COALESCE(status_log, '') || ? WHERE id=?`)
            .run('Normalization crashed: ' + e.message, `${logTime()} Crash: ${e.message}\n`, numId);
          return resolve({ ok: false, error: e.message });
        } finally {
          normJobs.delete(numId);
          audioManager.activeJobs.delete(numId);
        }
      });
    });
  }

  function startAnalysis(id, track, filePath, opts = {}) {
    if (isShuttingDown) return Promise.resolve({ ok: false, error: 'Service is shutting down' });
    const numId = Number(id);
    const userId = opts.userId != null ? Number(opts.userId) : null;

    db.prepare(`UPDATE audio_tracks SET status='analyzing', status_log=?, last_error=NULL WHERE id=?`)
      .run(`${logTime()} Starting manual loudness analysis...\n`, numId);

    const jobState = {
      id: numId,
      type: 'analyze',
      percent: 0,
      cancelled: false,
      process: null,
      userId,
      startedAt: Date.now(),
    };

    analyzeJobs.set(numId, jobState);
    audioManager.activeJobs.set(numId, jobState);

    return new Promise((resolve) => {
      setImmediate(async () => {
        const appendLog = (msg) => {
          db.prepare(`UPDATE audio_tracks SET status_log = COALESCE(status_log, '') || ? WHERE id=?`)
            .run(`${logTime()} ${msg}\n`, numId);
        };

        try {
          if (jobState.cancelled) {
            db.prepare(`UPDATE audio_tracks SET status='uploaded', last_error=NULL, status_log = COALESCE(status_log, '') || ? WHERE id=?`)
              .run(`${logTime()} Analysis cancelled by user.\n`, numId);
            return resolve({ ok: false, cancelled: true });
          }

          appendLog('Analyzing loudness...');
          const measured = await audioManager.analyzeLoudness(
            filePath,
            (time) => {
              if (track.duration_seconds) {
                const pct = Math.min(99, Math.round((time / track.duration_seconds) * 100));
                jobState.percent = pct;
              }
            },
            (child) => {
              jobState.process = child;
              if (jobState.cancelled) {
                try { child.kill('SIGTERM'); } catch (_) {}
              }
              if (typeof opts.onSpawn === 'function') {
                try { opts.onSpawn(child, jobState); } catch (_) {}
              }
            }
          );

          if (!measured || jobState.cancelled) {
            const job = audioManager.activeJobs.get(numId) || jobState;
            const wasCancelled = Boolean(job && job.cancelled);
            db.prepare(`UPDATE audio_tracks SET status='uploaded', last_error=?, status_log = COALESCE(status_log, '') || ? WHERE id=?`)
              .run(
                wasCancelled ? null : 'Analysis failed',
                wasCancelled ? `${logTime()} Analysis cancelled by user.\n` : `${logTime()} Error: Loudness analysis failed. Check logs/audio-normalize.log for details.\n`,
                numId
              );
            return resolve({ ok: false, cancelled: wasCancelled, error: wasCancelled ? null : 'Analysis failed' });
          }

          const isAlreadyAac = track.codec && track.codec.toLowerCase() === 'aac';
          const isAlready48k = track.sample_rate === 48000;
          const isLoudnessOk = Math.abs(measured.input_i - audioManager.LOUDNESS_TARGET.I) <= 1.5;
          const isPeakOk = measured.input_tp <= -1.0;
          const autoReady = Boolean(isAlreadyAac && isAlready48k && isLoudnessOk && isPeakOk);

          db.prepare(`UPDATE audio_tracks SET
            integrated_lufs=?,
            true_peak_db=?,
            loudness_range=?,
            normalized=?,
            status='uploaded',
            last_error=NULL,
            status_log = COALESCE(status_log, '') || ?
            WHERE id=?`).run(
            measured.input_i,
            measured.input_tp,
            measured.input_lra,
            autoReady ? 1 : 0,
            `${logTime()} Analysis complete! LUFS: ${measured.input_i.toFixed(1)}, Peak: ${measured.input_tp.toFixed(1)}. ${autoReady ? 'File matches standards, marked as ready.' : 'Analysis finished.'}\n`,
            numId
          );
          return resolve({ ok: true, measured, autoReady });
        } catch (e) {
          logger.error('[normalizer] Analysis crashed:', e);
          db.prepare(`UPDATE audio_tracks SET status='uploaded', last_error=?, status_log = COALESCE(status_log, '') || ? WHERE id=?`)
            .run('Analysis crashed: ' + e.message, `${logTime()} Crash: ${e.message}\n`, numId);
          return resolve({ ok: false, error: e.message });
        } finally {
          analyzeJobs.delete(numId);
          audioManager.activeJobs.delete(numId);
        }
      });
    });
  }

  function bulkNormalize(idArray, opts = {}) {
    if (isShuttingDown) return 0;
    let count = 0;
    const seen = new Set();
    for (const rawId of idArray) {
      const id = Number(rawId);
      if (seen.has(id)) continue;
      seen.add(id);
      const track = audioManager.get(id);
      if (!track) continue;
      const filePath = audioManager.getFilePath(id);
      if (!filePath) continue;
      if (track.status === 'normalizing') continue;
      if (normJobs.has(id) || bulkQueue.some((q) => q.id === id && !q.cancelled)) continue;

      bulkQueue.push({ id, track, filePath, opts, cancelled: false });
      count++;
    }
    pumpBulkQueue();
    return count;
  }

  function cancelJob(id, opts = {}) {
    const numId = Number(id);
    // Drop a still-queued bulk job so it never starts after cancel.
    for (const item of bulkQueue) {
      if (item.id === numId) item.cancelled = true;
    }
    const job = normJobs.get(numId) || analyzeJobs.get(numId) || audioManager.getActiveJob(numId);
    if (job && !canAccessJob(job, opts.userId)) {
      return { ok: false, forbidden: true };
    }
    const cancelled = audioManager.cancel(numId);
    if (job) {
      job.cancelled = true;
      if (job.process) {
        // terminateProcess checks exitCode/signalCode before SIGKILL;
        // the old `!proc.killed` check was always false after SIGTERM.
        terminateProcess(job.process, { sigtermTimeout: 1000, sigkillTimeout: 1000 }).catch(() => {});
      }
    }
    return { ok: Boolean(cancelled || job) };
  }

  function getJobStatus(id) {
    const numId = Number(id);
    const track = audioManager.get(numId);
    if (!track) return null;
    const activeJob = normJobs.get(numId) || analyzeJobs.get(numId) || audioManager.getActiveJob(numId);
    return {
      ok: true,
      id: track.id,
      title: track.title,
      status: track.status,
      percent: activeJob ? activeJob.percent : null,
      normalized: track.normalized,
      last_error: track.last_error,
      log_tail: track.status_log,
    };
  }

  async function shutdown() {
    if (isShuttingDown) return;
    isShuttingDown = true;
    bulkQueue.length = 0;

    const allJobs = [
      ...Array.from(normJobs.entries()),
      ...Array.from(analyzeJobs.entries()),
    ];
    await Promise.allSettled(allJobs.map(async ([id, job]) => {
      try {
        job.cancelled = true;
        if (job.process) {
          await terminateProcess(job.process, { sigtermTimeout: 2000, sigkillTimeout: 1000 });
        }
        try {
          db.prepare("UPDATE audio_tracks SET status='uploaded', last_error='job cancelled: server shutdown' WHERE id=?").run(id);
        } catch (_) {}
      } catch (_) {
      } finally {
        normJobs.delete(id);
        analyzeJobs.delete(id);
        audioManager.activeJobs.delete(id);
      }
    }));
  }

  return {
    normJobs,
    analyzeJobs,
    startNormalization,
    startAnalysis,
    bulkNormalize,
    cancelJob,
    getJobStatus,
    shutdown,
  };
}

const defaultService = createAudioNormalizerService();

module.exports = {
  ...defaultService,
  createAudioNormalizerService,
};

