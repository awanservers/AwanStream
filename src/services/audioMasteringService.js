const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const defaultAudioManager = require('../audioManager');
const defaultAiService = require('../aiService');
const { terminateProcess } = require('../processUtils');

const masteringJobs = new Map();
const STDERR_TAIL_BYTES = 64 * 1024;

// Axios errors embed the request URL/headers, which can carry the AI API
// key. Never log or return the raw error object/message.
function redactErrorMessage(err) {
  const msg = err && err.message ? String(err.message) : String(err || 'Unknown error');
  return msg
    .replace(/([?&](?:key|api_key|apikey|access_token)=)[^&\s"']+/gi, '$1[REDACTED]')
    .replace(/(Authorization:\s*Bearer\s+)[^\s"']+/gi, '$1[REDACTED]')
    .replace(/(x-goog-api-key:\s*)[^\s"']+/gi, '$1[REDACTED]');
}
let jobCounter = 0;

/**
 * Build FFmpeg audio filter chain array for Smoke Mood Mastering Studio.
 */
function buildMasteringFilterChain(params = {}) {
  const bass = parseFloat(params.bass) || 0;
  const treble = parseFloat(params.treble) || 0;
  const compress = params.compress !== undefined ? parseFloat(params.compress) || 1 : 1;
  const width = params.width !== undefined ? (Number.isFinite(parseFloat(params.width)) ? parseFloat(params.width) : 100) : 100;
  const gain = parseFloat(params.gain) || 0;

  const filters = [];
  if (bass !== 0) {
    filters.push(`lowshelf=f=150:g=${bass}`);
  }
  if (treble !== 0) {
    filters.push(`highshelf=f=8000:g=${treble}`);
  }
  if (compress > 1) {
    const linearThreshold = Math.pow(10, -24 / 20).toFixed(5);
    filters.push(`acompressor=threshold=${linearThreshold}:ratio=${compress}:attack=3:release=250`);
  }
  if (width !== 100) {
    filters.push(`extrastereo=m=${width / 100}`);
  }
  if (gain !== 0) {
    filters.push(`volume=${gain}dB`);
  }
  return filters;
}

function createAudioMasteringService(deps = {}) {
  const audioManager = deps.audioManager || defaultAudioManager;
  const aiService = deps.aiService || defaultAiService;
  const audioDir = deps.audioDir || audioManager.audioDir;
  const logger = deps.logger || console;
  let isShuttingDown = false;

  function canAccessJob(job, userId) {
    if (!job) return false;
    if (job.userId != null && userId != null && Number(job.userId) !== Number(userId)) {
      return false;
    }
    return true;
  }

  function exportMastered(options = {}) {
    if (isShuttingDown) {
      return Promise.resolve({ ok: false, status: 503, error: 'Service is shutting down' });
    }
    const {
      filePath,
      originalname = 'audio.mp3',
      bass = 0,
      treble = 0,
      compress = 1,
      width = 100,
      gain = 0,
      folderId = null,
      userId = null,
      onSpawn = null,
    } = options;

    if (!filePath) {
      return Promise.resolve({ ok: false, status: 400, error: 'Tidak ada file audio yang diunggah.' });
    }

    const filters = buildMasteringFilterChain({ bass, treble, compress, width, gain });
    const ext = path.extname(originalname).toLowerCase() || '.mp3';
    const originalBase = path.basename(originalname, ext);
    const cleanBase = originalBase.replace(/[^a-zA-Z0-9._-]/g, '_');
    const outputFilename = `${cleanBase}_mastered_${Date.now()}${ext}`;
    const outputPath = path.join(audioDir, outputFilename);

    const args = ['-y', '-i', filePath];
    if (filters.length > 0) {
      args.push('-af', filters.join(','));
    }

    if (ext === '.wav') {
      // Keep uncompressed WAV format
    } else if (ext === '.flac') {
      // Keep FLAC
    } else {
      args.push('-c:a', 'libmp3lame', '-b:a', '320k');
    }
    args.push(outputPath);

    const jobId = options.jobId || `master_${Date.now()}_${++jobCounter}`;
    const jobState = {
      id: jobId,
      type: 'export',
      userId: userId != null ? Number(userId) : null,
      filePath,
      outputPath,
      status: 'processing',
      cancelled: false,
      process: null,
      startedAt: Date.now(),
    };
    masteringJobs.set(jobId, jobState);

    return new Promise((resolve) => {
      const ffmpeg = spawn('ffmpeg', args);
      jobState.process = ffmpeg;
      if (typeof onSpawn === 'function') {
        try { onSpawn(ffmpeg, jobState); } catch (_) {}
      }

      let stderr = '';
      ffmpeg.stderr.on('data', (data) => {
        // Tail only — unbounded stderr from a corrupt/long file eats RAM.
        stderr = (stderr + data.toString()).slice(-STDERR_TAIL_BYTES);
      });

      ffmpeg.on('close', (code) => {
        masteringJobs.delete(jobId);

        // Delete the temporary uploaded file
        try {
          if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
        } catch (_) {}

        if (jobState.cancelled || code !== 0) {
          try {
            if (fs.existsSync(outputPath)) fs.unlinkSync(outputPath);
          } catch (_) {}
          if (jobState.cancelled) {
            return resolve({ ok: false, cancelled: true, status: 499, error: 'Proses mastering dibatalkan.' });
          }
          logger.error('[mastering] FFmpeg failed with exit code', code, stderr);
          return resolve({ ok: false, status: 500, error: 'Proses mastering gagal pada server.' });
        }

        try {
          const sizeBytes = fs.statSync(outputPath).size;
          const trackId = audioManager.register({
            title: `${originalBase} Mastered`,
            filename: outputFilename,
            size: sizeBytes,
            folderId: folderId ? Number(folderId) : null,
          });

          return resolve({
            ok: true,
            success: true,
            trackId,
            filename: outputFilename,
            title: `${originalBase} Mastered`,
          });
        } catch (err) {
          logger.error('[mastering] Database registration failed:', redactErrorMessage(err));
          return resolve({ ok: false, status: 500, error: 'Gagal meregistrasi hasil master ke database.' });
        }
      });

      ffmpeg.on('error', (err) => {
        masteringJobs.delete(jobId);
        try {
          if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
        } catch (_) {}
        try {
          if (fs.existsSync(outputPath)) fs.unlinkSync(outputPath);
        } catch (_) {}
        logger.error('[mastering] FFmpeg spawn error:', redactErrorMessage(err));
        resolve({ ok: false, status: 500, error: 'Proses mastering gagal pada server.' });
      });
    });
  }

  async function analyzeMastering(options = {}) {
    if (isShuttingDown) {
      return { ok: false, status: 503, error: 'Service is shutting down' };
    }
    const {
      filePath,
      originalname = 'audio.mp3',
      userId = null,
    } = options;

    if (!filePath) {
      return { ok: false, status: 400, error: 'Tidak ada file audio yang diunggah.' };
    }

    const jobId = options.jobId || `analyze_${Date.now()}_${++jobCounter}`;
    const jobState = {
      id: jobId,
      type: 'analyze',
      userId: userId != null ? Number(userId) : null,
      filePath,
      status: 'analyzing',
      cancelled: false,
      startedAt: Date.now(),
    };
    masteringJobs.set(jobId, jobState);

    try {
      const analysis = await aiService.analyzeMastering(filePath, originalname);
      return {
        ok: true,
        success: true,
        analysis,
      };
    } catch (err) {
      logger.error('[mastering] AI analysis failed:', redactErrorMessage(err));
      return {
        ok: false,
        status: 500,
        error: redactErrorMessage(err) || 'Gagal melakukan analisis AI.',
      };
    } finally {
      masteringJobs.delete(jobId);
      try {
        if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
      } catch (_) {}
    }
  }

  function cancelMasteringJob(jobId, opts = {}) {
    const job = masteringJobs.get(jobId);
    if (!job) return { ok: false, notFound: true };
    if (!canAccessJob(job, opts.userId)) {
      return { ok: false, forbidden: true };
    }
    job.cancelled = true;
    if (job.process) {
      // terminateProcess checks exitCode/signalCode before SIGKILL;
      // the old `!proc.killed` check was always false after SIGTERM.
      terminateProcess(job.process, { sigtermTimeout: 1000, sigkillTimeout: 1000 }).catch(() => {});
    }
    return { ok: true };
  }

  async function shutdown() {
    if (isShuttingDown) return;
    isShuttingDown = true;

    const entries = Array.from(masteringJobs.entries());
    await Promise.allSettled(entries.map(async ([jobId, job]) => {
      try {
        job.cancelled = true;
        if (job.process) {
          await terminateProcess(job.process, { sigtermTimeout: 2000, sigkillTimeout: 1000 });
        }
        if (job.filePath && fs.existsSync(job.filePath)) {
          try { fs.unlinkSync(job.filePath); } catch (_) {}
        }
        if (job.outputPath && fs.existsSync(job.outputPath)) {
          try { fs.unlinkSync(job.outputPath); } catch (_) {}
        }
      } catch (_) {
      } finally {
        masteringJobs.delete(jobId);
      }
    }));
  }

  return {
    masteringJobs,
    buildMasteringFilterChain,
    exportMastered,
    export: exportMastered,
    analyzeMastering,
    analyze: analyzeMastering,
    cancelMasteringJob,
    shutdown,
  };
}

const defaultService = createAudioMasteringService();

module.exports = {
  ...defaultService,
  createAudioMasteringService,
};

