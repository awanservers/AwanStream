'use strict';
// Manual loudness analyze/normalize jobs.
//
// Rules (QA 2026-12-18):
//  - Per-track lock (audioManager.activeJobs): double-normalize and
//    normalize+analyze on the same track are rejected, never raced.
//  - Normalize is rejected while a running stream uses the track.
//  - Normalize writes a temp .m4a, validates it, re-measures its actual
//    loudness, and only then swaps it in; the DB stores the measured
//    post-normalize values, never the assumed -14/-1.5 targets, and the
//    filename extension matches the real AAC content.
//  - All loudness ffmpeg goes through audioManager's bounded queue
//    (max 2 concurrent, shared with upload analysis).
const fs = require('fs');
const { db: defaultDb } = require('../db');
const defaultAudioManager = require('../audioManager');
const mediaProbe = require('../mediaProbe');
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
  // Bulk normalization queue: at most 2 jobs at once (the loudness queue
  // in audioManager enforces the same bound for the ffmpeg processes).
  const BULK_CONCURRENCY = 2;
  const bulkQueue = [];
  let bulkRunning = 0;

  // The settled status a job must return to when it ends without a
  // validated success (queue-full, cancel, skip, crash): the track's
  // pre-job status. An 'error' track stays 'error' — only a successful
  // analyze/normalize may promote it to 'uploaded' (picker). Unknown /
  // transient priors (legacy rows, missing reservation) settle as
  // 'unverified' + re-probe, never as a guessed 'uploaded'.
  function settledStatus(prior) {
    return ['uploaded', 'error', 'unverified'].includes(prior) ? prior : 'unverified';
  }
  function scheduleReprobeIfUnverified(id, status) {
    if (status === 'unverified' && audioManager.scheduleAudioReprobe) {
      audioManager.scheduleAudioReprobe(id, 0);
    }
  }

  function pumpBulkQueue() {
    while (!isShuttingDown && bulkRunning < BULK_CONCURRENCY && bulkQueue.length > 0) {
      const item = bulkQueue.shift();
      if (item.cancelled) continue;
      bulkRunning++;
      Promise.resolve()
        .then(() => {
          // Re-resolve at dequeue: the track/file captured at enqueue
          // time may be stale (renamed by an earlier normalize, deleted,
          // or now used by a running stream). Skip such tracks quietly
          // instead of feeding a dead path to validation and marking a
          // healthy track 'error'.
          const track = audioManager.get(item.id);
          const filePath = track ? audioManager.getFilePath(item.id) : null;
          const inUse = track ? audioManager.runningStreamUsing(item.id) : null;
          if (!track || !filePath || inUse || track.status === 'unverified') {
            audioManager.releaseJob(item.id, item.reservation);
            if (track && track.status === 'normalizing') {
              // Skip restores the pre-queue status: an error track must
              // not be promoted to 'uploaded' for being skipped.
              const restore = settledStatus(item.reservation.priorStatus);
              try {
                db.prepare(`UPDATE audio_tracks SET status=?, prior_status=NULL,
                  last_error=?,
                  status_log = COALESCE(status_log, '') || ?
                  WHERE id=? AND status='normalizing'`)
                  .run(restore, item.reservation.priorError || null,
                    `${logTime()} Normalize antre dilewati (${inUse ? 'dipakai stream berjalan' : 'file/track berubah'}).\n`, item.id);
              } catch (_) {}
              scheduleReprobeIfUnverified(item.id, restore);
            }
            return null;
          }
          return startNormalization(item.id, track, filePath, {
            ...item.opts, reservation: item.reservation,
          });
        })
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

  // Synchronous pre-check for routes: why can't this job start right now?
  function canStart(id, { normalize = false } = {}) {
    if (isShuttingDown) return { ok: false, error: 'Service is shutting down' };
    const active = audioManager.getActiveJob(id);
    if (active) {
      return {
        ok: false,
        error: active.type === 'normalize-queued'
          ? 'Audio ini sudah antre normalize. Tunggu sampai selesai atau batalkan antreannya.'
          : 'Audio ini sedang diproses (analyze/normalize). Tunggu sampai selesai.',
      };
    }
    // Analyze is blocked on unverified too, not just normalize: an
    // unverified file must finish its re-probe first. 'error' tracks
    // may retry analyze/normalize, but every transient end
    // (queue-full/cancel/skip/crash) restores 'error' — only a
    // validated success promotes them to 'uploaded'.
    const track = audioManager.get(id);
    if (track && track.status === 'unverified') {
      return {
        ok: false,
        error: `Audio belum terverifikasi. Tunggu probe ulang selesai, baru ${normalize ? 'normalize' : 'analyze'}.`,
      };
    }
    if (normalize) {
      const inUse = audioManager.runningStreamUsing(id);
      if (inUse) {
        return { ok: false, error: `Audio sedang dipakai stream "${inUse.name}" yang berjalan. Stop stream dulu, baru normalize.` };
      }
    }
    return { ok: true };
  }

  function appendLog(numId, msg) {
    db.prepare(`UPDATE audio_tracks SET status_log = COALESCE(status_log, '') || ? WHERE id=?`)
      .run(`${logTime()} ${msg}\n`, numId);
  }

  function startNormalization(id, track, filePath, opts = {}) {
    const numId = Number(id);
    // Re-resolve fresh row/path: callers may hold a stale capture (bulk
    // queue, double submit) whose filename an earlier normalize renamed.
    const freshTrack = audioManager.get(numId);
    if (freshTrack) {
      track = freshTrack;
      const freshPath = audioManager.getFilePath(numId);
      if (freshPath) filePath = freshPath;
    }
    const reservation = opts.reservation || null;
    const ownsReservation = reservation
      && audioManager.getActiveJob(numId) === reservation;
    if (!ownsReservation) {
      const pre = canStart(numId, { normalize: true });
      if (!pre.ok) return Promise.resolve({ ok: false, error: pre.error, conflict: true });
    } else if (audioManager.runningStreamUsing(numId)) {
      audioManager.releaseJob(numId, reservation);
      const restore = settledStatus(reservation.priorStatus);
      try {
        db.prepare(`UPDATE audio_tracks SET status=?, prior_status=NULL,
          last_error=?,
          status_log = COALESCE(status_log, '') || ?
          WHERE id=? AND status='normalizing'`)
          .run(restore, reservation.priorError || null,
            `${logTime()} Normalize antre dilewati (dipakai stream berjalan).\n`, numId);
      } catch (_) {}
      scheduleReprobeIfUnverified(numId, restore);
      return Promise.resolve({
        ok: false, conflict: true, skipped: true,
        error: 'Audio sedang dipakai stream yang berjalan. Normalize dilewati.',
      });
    }

    const jobState = ownsReservation ? reservation : {
      id: numId,
      type: 'normalize',
      stage: 'pass1',
      percent: 0,
      cancelled: false,
      process: null,
      tmpPath: null,
      controller: new AbortController(),
      userId: opts.userId != null ? Number(opts.userId) : null,
      startedAt: Date.now(),
      priorStatus: settledStatus(track ? track.status : null),
      priorError: track ? (track.last_error || null) : null,
    };
    if (ownsReservation) {
      jobState.type = 'normalize';
      jobState.stage = 'pass1';
      jobState.percent = 0;
      jobState.tmpPath = null;
      if (!jobState.controller) jobState.controller = new AbortController();
      if (opts.userId != null) jobState.userId = Number(opts.userId);
      jobState.startedAt = Date.now();
      // Reservation captured the pre-queue status at enqueue; the row
      // itself already reads 'normalizing' here. A reservation without
      // one settles 'unverified', never a guessed 'uploaded'.
      jobState.priorStatus = settledStatus(jobState.priorStatus);
      if (jobState.priorError == null) {
        jobState.priorError = track ? (track.last_error || null) : null;
      }
    } else if (!audioManager.acquireJob(numId, jobState)) {
      return Promise.resolve({
        ok: false, conflict: true,
        error: 'Audio ini sedang diproses (analyze/normalize). Tunggu sampai selesai.',
      });
    }
    normJobs.set(numId, jobState);
    // prior_status is persisted so a crash mid-job reconciles back to
    // the pre-job status on boot; last_error is kept (not nulled) so
    // restoring an 'error' track keeps its original reason.
    db.prepare(`UPDATE audio_tracks SET status='normalizing', prior_status=?, status_log=? WHERE id=?`)
      .run(jobState.priorStatus, `${logTime()} Starting manual loudness normalization...\n`, numId);

    const restore = jobState.priorStatus;
    // Transient end (queue-full/cancel/timeout): back to the pre-job
    // status, original error reason intact for an 'error' track.
    const restoreError = (transient) => (restore === 'error'
      ? (jobState.priorError || transient) : transient);
    const finishCancelled = () => {
      if (jobState.tmpPath) { try { fs.unlinkSync(jobState.tmpPath); } catch (_) {} }
      db.prepare(`UPDATE audio_tracks SET status=?, prior_status=NULL, last_error=?,
        status_log = COALESCE(status_log, '') || ?
        WHERE id=? AND status='normalizing'`)
        .run(restore, jobState.priorError || null,
          `${logTime()} Normalization cancelled by user. File asli tidak diubah.\n`, numId);
      scheduleReprobeIfUnverified(numId, restore);
      return { ok: false, cancelled: true };
    };
    // Queue-full / transient defer: original untouched, back to the
    // pre-job status (an 'error' track is never promoted for waiting).
    const defer = (msg, logMsg) => {
      db.prepare(`UPDATE audio_tracks SET status=?, prior_status=NULL, last_error=?,
        status_log = COALESCE(status_log, '') || COALESCE(?, '')
        WHERE id=? AND status='normalizing'`)
        .run(restore, restoreError(msg), logMsg || null, numId);
      scheduleReprobeIfUnverified(numId, restore);
    };

    return (async () => {
      try {
        // Reject fake/corrupt content clearly instead of feeding ffmpeg.
        let validation;
        try {
          validation = await mediaProbe.validateContent(filePath, 'audio', { signal: jobState.controller.signal });
        } catch (e) {
          if (jobState.cancelled) return finishCancelled();
          defer(`Normalize ditunda: ${e.message}`);
          return { ok: false, error: e.message };
        }
        if (!validation.ok) {
          db.prepare(`UPDATE audio_tracks SET status='error', prior_status=NULL, last_error=?, normalized=0, status_log = COALESCE(status_log, '') || ? WHERE id=?`)
            .run(validation.error, `${logTime()} Error: ${validation.error}\n`, numId);
          return { ok: false, error: validation.error };
        }
        if (jobState.cancelled) return finishCancelled();

        appendLog(numId, 'Running loudness analysis pass (Pass 1 of 2)...');
        let measured;
        try {
          measured = await audioManager.analyzeLoudness(
            filePath,
            (time) => {
              if (track.duration_seconds) {
                jobState.percent = Math.min(49, Math.round((time / track.duration_seconds) * 50));
              }
            },
            (child) => {
              jobState.process = child;
              if (jobState.cancelled) { try { child.kill('SIGTERM'); } catch (_) {} }
              if (typeof opts.onPass1Spawn === 'function') {
                try { opts.onPass1Spawn(child, jobState); } catch (_) {}
              }
            },
            { signal: jobState.controller.signal, durationSeconds: track.duration_seconds },
          );
        } catch (e) {
          if (jobState.cancelled) return finishCancelled();
          defer(`Normalize ditunda: ${e.message}`, `${logTime()} Ditunda: ${e.message}\n`);
          return { ok: false, error: e.message };
        }
        if (jobState.cancelled) return finishCancelled();
        if (!measured) {
          const errMsg = 'Loudness analysis failed (Pass 1)';
          db.prepare(`UPDATE audio_tracks SET status='error', prior_status=NULL, last_error=?, normalized=0, status_log = COALESCE(status_log, '') || ? WHERE id=?`)
            .run(errMsg, `${logTime()} Error: ${errMsg}. Check logs/audio-normalize.log for details.\n`, numId);
          return { ok: false, error: errMsg };
        }

        appendLog(numId, `Loudness analyzed: Input = ${measured.input_i.toFixed(1)} LUFS, True Peak = ${measured.input_tp.toFixed(1)} dBFS, LRA = ${measured.input_lra.toFixed(1)} LU.`);
        appendLog(numId, 'Applying loudness normalization to -14 LUFS (Pass 2 of 2, file sementara)...');
        jobState.stage = 'pass2';

        let applied;
        try {
          applied = await audioManager.applyLoudnessNormalization(
            filePath,
            measured,
            (time) => {
              if (track.duration_seconds) {
                jobState.percent = Math.min(94, Math.round(50 + (time / track.duration_seconds) * 45));
              }
            },
            (child) => {
              jobState.process = child;
              if (jobState.cancelled) { try { child.kill('SIGTERM'); } catch (_) {} }
              if (typeof opts.onPass2Spawn === 'function') {
                try { opts.onPass2Spawn(child, jobState); } catch (_) {}
              }
            },
            {
              probe: validation.probe,
              channels: track.channels,
              sourceBitrateBps: track.bitrate,
              signal: jobState.controller.signal,
              durationSeconds: track.duration_seconds,
              onTmpPath: (p) => { jobState.tmpPath = p; },
            },
          );
        } catch (e) {
          if (jobState.cancelled) return finishCancelled();
          defer(`Normalize ditunda: ${e.message}. File asli tidak diubah.`,
            `${logTime()} Ditunda: ${e.message}. File asli tidak diubah.\n`);
          return { ok: false, error: e.message };
        }
        if (jobState.cancelled) return finishCancelled();
        if (!applied.ok) {
          const errMsg = applied.error || 'Loudness normalization failed (Pass 2)';
          if (applied.timeout) {
            // Transient budget expiry: original intact, back to the
            // pre-job status so the user can retry (not a new 'error',
            // and an 'error' track is not promoted either).
            defer(errMsg, `${logTime()} Ditunda: ${errMsg}.\n`);
            return { ok: false, error: errMsg, deferred: true };
          }
          db.prepare(`UPDATE audio_tracks SET status='error', prior_status=NULL, last_error=?, normalized=0, status_log = COALESCE(status_log, '') || ? WHERE id=?`)
            .run(errMsg, `${logTime()} Error: ${errMsg}. File asli tidak diubah.\n`, numId);
          return { ok: false, error: errMsg };
        }
        jobState.tmpPath = applied.tmpPath;

        // Validate the temp result before it may replace the original.
        // A full probe queue here is transient: defer with the original
        // untouched, never mark a healthy track 'error' for it.
        let check;
        try {
          check = await mediaProbe.validateContent(applied.tmpPath, 'audio', {
            signal: jobState.controller.signal,
          });
        } catch (e) {
          try { fs.unlinkSync(applied.tmpPath); } catch (_) {}
          jobState.tmpPath = null;
          if (jobState.cancelled) return finishCancelled();
          defer(`Normalize ditunda: ${e.message}. File asli tidak diubah.`,
            `${logTime()} Ditunda: ${e.message}. File asli tidak diubah.\n`);
          return { ok: false, error: e.message, deferred: true };
        }
        const tmpInfo = check.ok ? await audioManager.probeAsync(applied.tmpPath, check.probe) : null;
        const durationSane = tmpInfo && tmpInfo.duration
          && (!track.duration_seconds
            || Math.abs(tmpInfo.duration - track.duration_seconds)
              <= Math.max(1.5, track.duration_seconds * 0.02));
        if (!check.ok || !check.audio || check.audio.codec_name !== 'aac' || !durationSane) {
          try { fs.unlinkSync(applied.tmpPath); } catch (_) {}
          const errMsg = 'Hasil normalize tidak valid, file asli tidak diubah';
          db.prepare(`UPDATE audio_tracks SET status='error', prior_status=NULL, last_error=?, normalized=0, status_log = COALESCE(status_log, '') || ? WHERE id=?`)
            .run(errMsg, `${logTime()} Error: ${errMsg}.\n`, numId);
          return { ok: false, error: errMsg };
        }
        if (jobState.cancelled) return finishCancelled();

        // Re-measure the RESULT: stored loudness is what the file
        // actually measures now, not the assumed target.
        jobState.stage = 'remeasure';
        jobState.percent = 97;
        appendLog(numId, 'Mengukur ulang loudness hasil normalize...');
        const measuredAfter = await audioManager.analyzeLoudness(
          applied.tmpPath,
          null,
          (child) => {
            jobState.process = child;
            if (jobState.cancelled) { try { child.kill('SIGTERM'); } catch (_) {} }
          },
          { signal: jobState.controller.signal, durationSeconds: track.duration_seconds },
        ).catch(() => null);
        if (jobState.cancelled) return finishCancelled();

        // Swap in + DB commit atomically-ish (rollback keeps original).
        const stat = fs.statSync(applied.tmpPath);
        const newPath = audioManager.finalizeNormalizedFile(applied.tmpPath, filePath, (newFilename) => {
          db.prepare(`UPDATE audio_tracks SET
            filename=?,
            size_bytes=?,
            duration_seconds=COALESCE(?, duration_seconds),
            codec=COALESCE(?, codec),
            bitrate=COALESCE(?, bitrate),
            sample_rate=COALESCE(?, sample_rate),
            channels=COALESCE(?, channels),
            integrated_lufs=?,
            true_peak_db=?,
            loudness_range=?,
            normalized=1,
            status='uploaded',
            prior_status=NULL,
            last_error=NULL,
            status_log = COALESCE(status_log, '') || ?
            WHERE id=?`).run(
            newFilename,
            stat.size,
            tmpInfo.duration, tmpInfo.codec, tmpInfo.bitrate,
            tmpInfo.sampleRate, tmpInfo.channels,
            measuredAfter ? measuredAfter.input_i : null,
            measuredAfter ? measuredAfter.input_tp : null,
            measuredAfter ? measuredAfter.input_lra : null,
            measuredAfter
              ? `${logTime()} Finished! Hasil terukur: ${measuredAfter.input_i.toFixed(1)} LUFS, True Peak ${measuredAfter.input_tp.toFixed(1)} dBFS, LRA ${measuredAfter.input_lra.toFixed(1)} LU. File: ${newFilename} (AAC ${applied.bitrateKbps}k).\n`
              : `${logTime()} Finished! File: ${newFilename} (AAC ${applied.bitrateKbps}k). Pengukuran ulang gagal, nilai loudness dikosongkan.\n`,
            numId,
          );
        });
        jobState.tmpPath = null;
        jobState.percent = 100;
        return { ok: true, measured, measuredAfter, filePath: newPath };
      } catch (e) {
        logger.error('[normalizer] Normalization crashed:', e);
        if (jobState.tmpPath) { try { fs.unlinkSync(jobState.tmpPath); } catch (_) {} }
        try {
          db.prepare(`UPDATE audio_tracks SET status='error', prior_status=NULL, last_error=?, status_log = COALESCE(status_log, '') || ? WHERE id=?`)
            .run('Normalization crashed: ' + e.message, `${logTime()} Crash: ${e.message}. File asli tidak diubah.\n`, numId);
        } catch (_) {}
        return { ok: false, error: e.message };
      } finally {
        normJobs.delete(numId);
        audioManager.releaseJob(numId, jobState);
      }
    })();
  }

  function startAnalysis(id, track, filePath, opts = {}) {
    const numId = Number(id);
    const freshTrack = audioManager.get(numId);
    if (freshTrack) {
      track = freshTrack;
      const freshPath = audioManager.getFilePath(numId);
      if (freshPath) filePath = freshPath;
    }
    const pre = canStart(numId, { normalize: false });
    if (!pre.ok) return Promise.resolve({ ok: false, error: pre.error, conflict: true });

    const jobState = {
      id: numId,
      type: 'analyze',
      percent: 0,
      cancelled: false,
      process: null,
      controller: new AbortController(),
      userId: opts.userId != null ? Number(opts.userId) : null,
      startedAt: Date.now(),
      // Never restore a job to a healthier status than the track had
      // when the job started: an 'error' track returns to 'error' on
      // queue-full/cancel/crash; only a measured success promotes it.
      priorStatus: settledStatus(track ? track.status : null),
      priorError: track ? (track.last_error || null) : null,
    };
    if (!audioManager.acquireJob(numId, jobState)) {
      return Promise.resolve({
        ok: false, conflict: true,
        error: 'Audio ini sedang diproses (analyze/normalize). Tunggu sampai selesai.',
      });
    }
    analyzeJobs.set(numId, jobState);
    // prior_status persisted for crash reconcile; last_error kept so
    // restoring 'error' keeps its original reason.
    db.prepare(`UPDATE audio_tracks SET status='analyzing', prior_status=?, status_log=? WHERE id=?`)
      .run(jobState.priorStatus, `${logTime()} Starting manual loudness analysis...\n`, numId);

    const restore = jobState.priorStatus;
    const restoreError = (transient) => (restore === 'error'
      ? (jobState.priorError || transient) : transient);
    // Transient end: back to the pre-job status, only while this job
    // still owns the row (a shutdown restore must not be overwritten).
    const settleTransient = (lastError, logMsg) => {
      db.prepare(`UPDATE audio_tracks SET status=?, prior_status=NULL, last_error=?,
        status_log = COALESCE(status_log, '') || COALESCE(?, '')
        WHERE id=? AND status='analyzing'`)
        .run(restore, lastError, logMsg || null, numId);
      scheduleReprobeIfUnverified(numId, restore);
    };

    return (async () => {
      try {
        let validation;
        try {
          validation = await mediaProbe.validateContent(filePath, 'audio', {
            signal: jobState.controller.signal,
          });
        } catch (e) {
          // Queue-full/cancel must not promote the track to 'uploaded'
          // (picker): unverified stays unverified + re-probe, error
          // stays error with its original reason.
          settleTransient(restore === 'unverified'
            ? `File belum terverifikasi: ${e.message}. Probe ulang otomatis.`
            : restoreError(`Analisis ditunda: ${e.message}`));
          return { ok: false, error: e.message, cancelled: !!jobState.cancelled };
        }
        if (!validation.ok) {
          db.prepare(`UPDATE audio_tracks SET status='error', prior_status=NULL, last_error=?, status_log = COALESCE(status_log, '') || ? WHERE id=?`)
            .run(validation.error, `${logTime()} Error: ${validation.error}\n`, numId);
          return { ok: false, error: validation.error };
        }
        if (jobState.cancelled) {
          settleTransient(jobState.priorError || null,
            `${logTime()} Analysis cancelled by user.\n`);
          return { ok: false, cancelled: true };
        }

        const info = await audioManager.probeAsync(filePath, validation.probe);
        appendLog(numId, 'Analyzing loudness...');
        let measured;
        try {
          measured = await audioManager.analyzeLoudness(
            filePath,
            (time) => {
              const dur = info.duration || track.duration_seconds;
              if (dur) jobState.percent = Math.min(99, Math.round((time / dur) * 100));
            },
            (child) => {
              jobState.process = child;
              if (jobState.cancelled) { try { child.kill('SIGTERM'); } catch (_) {} }
              if (typeof opts.onSpawn === 'function') {
                try { opts.onSpawn(child, jobState); } catch (_) {}
              }
            },
            { signal: jobState.controller.signal, durationSeconds: info.duration || track.duration_seconds },
          );
        } catch (e) {
          settleTransient(restoreError(`Analisis ditunda: ${e.message}`),
            `${logTime()} Ditunda: ${e.message}\n`);
          return { ok: false, error: e.message };
        }

        if (!measured || jobState.cancelled) {
          const wasCancelled = !!jobState.cancelled;
          settleTransient(
            wasCancelled ? (jobState.priorError || null) : 'Analysis failed',
            wasCancelled ? `${logTime()} Analysis cancelled by user.\n` : `${logTime()} Error: Loudness analysis failed. Check logs/audio-normalize.log for details.\n`,
          );
          return { ok: false, cancelled: wasCancelled, error: wasCancelled ? null : 'Analysis failed' };
        }

        // Fresh probe values, not the possibly-stale track row.
        const isAlreadyAac = info.codec && info.codec.toLowerCase() === 'aac';
        const isAlready48k = info.sampleRate === 48000;
        const isLoudnessOk = Math.abs(measured.input_i - audioManager.LOUDNESS_TARGET.I) <= 1.5;
        const isPeakOk = measured.input_tp <= -1.0;
        const autoReady = Boolean(isAlreadyAac && isAlready48k && isLoudnessOk && isPeakOk);

        db.prepare(`UPDATE audio_tracks SET
          duration_seconds=COALESCE(?, duration_seconds),
          codec=COALESCE(?, codec),
          bitrate=COALESCE(?, bitrate),
          sample_rate=COALESCE(?, sample_rate),
          channels=COALESCE(?, channels),
          integrated_lufs=?,
          true_peak_db=?,
          loudness_range=?,
          normalized=?,
          status='uploaded',
          prior_status=NULL,
          last_error=NULL,
          status_log = COALESCE(status_log, '') || ?
          WHERE id=?`).run(
          info.duration, info.codec, info.bitrate, info.sampleRate, info.channels,
          measured.input_i, measured.input_tp, measured.input_lra,
          autoReady ? 1 : 0,
          `${logTime()} Analysis complete! LUFS: ${measured.input_i.toFixed(1)}, Peak: ${measured.input_tp.toFixed(1)}. ${autoReady ? 'File matches standards, marked as ready.' : 'Analysis finished.'}\n`,
          numId,
        );
        return { ok: true, measured, autoReady };
      } catch (e) {
        logger.error('[normalizer] Analysis crashed:', e);
        try {
          settleTransient(restoreError('Analysis crashed: ' + e.message),
            `${logTime()} Crash: ${e.message}\n`);
        } catch (_) {}
        return { ok: false, error: e.message };
      } finally {
        analyzeJobs.delete(numId);
        audioManager.releaseJob(numId, jobState);
      }
    })();
  }

  function bulkNormalize(idArray, opts = {}) {
    if (isShuttingDown) return 0;
    let count = 0;
    const seen = new Set();
    for (const rawId of idArray) {
      const id = Number(rawId);
      if (!Number.isInteger(id) || seen.has(id)) continue;
      seen.add(id);
      const track = audioManager.get(id);
      if (!track) continue;
      if (!audioManager.getFilePath(id)) continue;
      // Skip locked / in-use / unverified tracks instead of queueing a
      // doomed job; dequeue re-resolves and re-checks as well.
      if (!canStart(id, { normalize: true }).ok) continue;
      if (bulkQueue.some((q) => q.id === id && !q.cancelled)) continue;
      // Reserve the per-track lock NOW, not at dequeue: a manual
      // normalize/analyze/delete/stream-start must see the queued job,
      // otherwise the manual job renames the file and the queued job
      // later validates a dead path and marks the healthy track error.
      const reservation = {
        id,
        type: 'normalize-queued',
        stage: 'queued',
        percent: 0,
        cancelled: false,
        process: null,
        tmpPath: null,
        controller: new AbortController(),
        userId: opts.userId != null ? Number(opts.userId) : null,
        startedAt: Date.now(),
        priorStatus: settledStatus(track.status),
        priorError: track.last_error || null,
      };
      if (!audioManager.acquireJob(id, reservation)) continue;
      try {
        // prior_status persisted at enqueue: a crash while queued
        // reconciles back to it on boot, never to 'uploaded'.
        db.prepare(`UPDATE audio_tracks SET status='normalizing', prior_status=?,
          status_log = COALESCE(status_log, '') || ? WHERE id=?`)
          .run(reservation.priorStatus, `${logTime()} Antre normalize (bulk)...\n`, id);
      } catch (_) {}
      bulkQueue.push({ id, opts, reservation, cancelled: false });
      count++;
    }
    pumpBulkQueue();
    return count;
  }

  function cancelJob(id, opts = {}) {
    const numId = Number(id);
    const bulkIdx = bulkQueue.findIndex((q) => q.id === numId && !q.cancelled);
    const bulkItem = bulkIdx !== -1 ? bulkQueue[bulkIdx] : null;
    const job = normJobs.get(numId) || analyzeJobs.get(numId)
      || audioManager.getActiveJob(numId);
    // Ownership check BEFORE mutating anything: a forbidden cancel must
    // not cancel the queued job on its way to being refused.
    const ownerJob = job || (bulkItem ? bulkItem.reservation : null);
    if (ownerJob && !canAccessJob(ownerJob, opts.userId)) {
      return { ok: false, forbidden: true };
    }
    let queuedCancelled = false;
    if (bulkItem) {
      bulkQueue.splice(bulkIdx, 1);
      bulkItem.cancelled = true;
      bulkItem.reservation.cancelled = true;
      if (bulkItem.reservation.controller) {
        try { bulkItem.reservation.controller.abort(); } catch (_) {}
      }
      audioManager.releaseJob(numId, bulkItem.reservation);
      // Bulk-cancel restores the pre-queue status: cancelling an
      // 'error' track's queued normalize must not promote it.
      const restore = settledStatus(bulkItem.reservation.priorStatus);
      try {
        db.prepare(`UPDATE audio_tracks SET status=?, prior_status=NULL, last_error=?,
          status_log = COALESCE(status_log, '') || ?
          WHERE id=? AND status='normalizing'`)
          .run(restore, bulkItem.reservation.priorError || null,
            `${logTime()} Antre normalize dibatalkan. File asli tidak diubah.\n`, numId);
      } catch (_) {}
      scheduleReprobeIfUnverified(numId, restore);
      queuedCancelled = true;
      pumpBulkQueue();
    }
    if (queuedCancelled && (!job || job === bulkItem.reservation)) {
      return { ok: true, queued: true };
    }
    const cancelled = audioManager.cancel(numId);
    if (job) {
      job.cancelled = true;
      if (job.controller) { try { job.controller.abort(); } catch (_) {} }
      if (job.process) {
        terminateProcess(job.process, { sigtermTimeout: 1000, sigkillTimeout: 1000 }).catch(() => {});
      }
    }
    return { ok: Boolean(cancelled || job || queuedCancelled) };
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
      queued: !!(activeJob && activeJob.type === 'normalize-queued'),
      normalized: track.normalized,
      last_error: track.last_error,
      log_tail: track.status_log,
    };
  }

  async function shutdown() {
    if (isShuttingDown) return;
    isShuttingDown = true;
    for (const item of bulkQueue.splice(0)) {
      item.cancelled = true;
      item.reservation.cancelled = true;
      if (item.reservation.controller) {
        try { item.reservation.controller.abort(); } catch (_) {}
      }
      audioManager.releaseJob(item.id, item.reservation);
      try {
        // Restore the pre-job status: an unverified/error track must
        // stay so across shutdown, never be promoted to 'uploaded'.
        const restore = settledStatus(item.reservation.priorStatus);
        db.prepare(`UPDATE audio_tracks SET status=?, prior_status=NULL,
          last_error=?
          WHERE id=? AND status='normalizing'`)
          .run(restore, restore === 'error' && item.reservation.priorError
            ? item.reservation.priorError : 'job cancelled: server shutdown', item.id);
      } catch (_) {}
    }

    const allJobs = [
      ...Array.from(normJobs.entries()),
      ...Array.from(analyzeJobs.entries()),
    ];
    await Promise.allSettled(allJobs.map(async ([id, job]) => {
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
          // Restore pre-job status (unverified stays unverified so the
          // next boot re-probes it; error stays error) and only while
          // this job still owns the row's transient status — a job
          // that already settled to uploaded/error must not be
          // overwritten.
          const restore = settledStatus(job.priorStatus);
          db.prepare(`UPDATE audio_tracks SET status=?, prior_status=NULL,
            last_error=?
            WHERE id=? AND status IN ('analyzing', 'normalizing')`)
            .run(restore, restore === 'error' && job.priorError
              ? job.priorError : 'job cancelled: server shutdown', id);
        } catch (_) {}
      } catch (_) {
      } finally {
        normJobs.delete(id);
        analyzeJobs.delete(id);
        audioManager.releaseJob(id, job);
      }
    }));
  }

  return {
    normJobs,
    analyzeJobs,
    bulkQueueLength: () => bulkQueue.length,
    canStart,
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
