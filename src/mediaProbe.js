'use strict';
// Async media probing + content validation.
//
// Everything here spawns ffprobe/ffmpeg asynchronously through one bounded
// queue (2 concurrent, 500 waiting) so a bulk upload can neither freeze the
// event loop (the old spawnSync probes did, up to 30s each) nor spawn an
// unbounded number of processes.
//
// validateContent() checks what a file actually IS, not what its extension
// claims: a text file renamed .mp4, a JPEG renamed .mp4, or a video renamed
// .mp3 must be rejected/marked error instead of entering the library.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { createQueue } = require('./jobQueue');

const probeQueue = createQueue({ name: 'probe', concurrency: 2, maxQueue: 500 });

const MAX_STDOUT = 16 * 1024 * 1024;

// Run a process without blocking the event loop. Resolves
// { status, stdout, stderr } (status null on spawn error/timeout).
function runProcess(cmd, args, { timeout = 30000, signal = null } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      return resolve({ status: null, stdout: '', stderr: String(e && e.message || e) });
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch (_) {}
    }, timeout);
    if (timer.unref) timer.unref();
    const onAbort = () => { try { child.kill('SIGKILL'); } catch (_) {} };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    const clearAbort = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    child.stdout.on('data', (c) => {
      if (stdout.length < MAX_STDOUT) stdout += c.toString('utf8');
    });
    child.stderr.on('data', (c) => {
      stderr = (stderr + c.toString('utf8')).slice(-8192);
    });
    child.on('error', (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearAbort();
      resolve({ status: null, stdout, stderr: stderr || String(e && e.message || e) });
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearAbort();
      resolve({ status: code, stdout, stderr });
    });
  });
}

// Raw ffprobe (all streams + format). NOT queued — callers that already
// hold a queue slot use this; everyone else uses probeMedia().
async function probeMediaRaw(filePath, signal) {
  const r = await runProcess('ffprobe', [
    '-v', 'error', '-protocol_whitelist', 'file',
    '-show_streams', '-show_format', '-of', 'json', filePath,
  ], { timeout: 30000, signal });
  if (r.status !== 0) {
    return { ok: false, error: 'ffprobe gagal membaca file', streams: [], format: null };
  }
  try {
    const j = JSON.parse(r.stdout);
    const streams = Array.isArray(j.streams) ? j.streams : [];
    const format = j.format || null;
    const duration = format && format.duration ? parseFloat(format.duration) : null;
    return {
      ok: true,
      streams,
      format,
      formatName: format ? (format.format_name || null) : null,
      duration: Number.isFinite(duration) && duration > 0 ? duration : null,
      tags: (format && format.tags) || {},
    };
  } catch (_) {
    return { ok: false, error: 'ffprobe mengembalikan data tidak valid', streams: [], format: null };
  }
}

// Queue priorities: interactive request work (stream start, thumbnail
// regen, metadata, image upload) must not wait behind a bulk-upload
// backlog of background probes; thumbnails are the most deferrable.
const PRIORITY = { interactive: 10, background: 0, thumbnail: -10 };
// Interactive callers also get a timeout so a saturated queue answers
// "coba lagi" instead of hanging the HTTP request.
const INTERACTIVE_TIMEOUT_MS = 30000;
const INTERACTIVE = { priority: PRIORITY.interactive, timeoutMs: INTERACTIVE_TIMEOUT_MS };
const BACKGROUND = { priority: PRIORITY.background };

function probeMedia(filePath, opts = {}) {
  return probeQueue.run((signal) => probeMediaRaw(filePath, signal), opts);
}

function isAttachedPic(stream) {
  return !!(stream && stream.disposition && stream.disposition.attached_pic === 1);
}

// Codecs that are still images, not moving video. A .jpg renamed to .mp4
// probes as a single mjpeg "video" stream — that is a fake video.
const IMAGE_CODECS = new Set([
  'mjpeg', 'jpeg', 'png', 'bmp', 'gif', 'webp', 'tiff', 'svg',
  'jpeg2000', 'jpegls', 'avif', 'heic', 'heif',
]);

// Audio codecs accepted in the audio library (matches the upload
// extension allowlist mp3/m4a/aac/wav/ogg/opus/flac/wma).
function isSupportedAudioCodec(codec) {
  if (!codec) return false;
  const c = String(codec).toLowerCase();
  return c === 'mp3' || c === 'aac' || c === 'alac' || c === 'opus'
    || c === 'vorbis' || c === 'flac' || c.startsWith('wmav')
    || c.startsWith('pcm_') || c === 'adpcm_ima_wav';
}

// Honest extension for an audio codec (used after import/normalize so the
// filename never lies about the content).
function audioExtForCodec(codec) {
  const c = String(codec || '').toLowerCase();
  if (c === 'mp3') return '.mp3';
  if (c === 'aac' || c === 'alac') return '.m4a';
  if (c === 'opus') return '.opus';
  if (c === 'vorbis') return '.ogg';
  if (c === 'flac') return '.flac';
  if (c.startsWith('wmav')) return '.wma';
  if (c.startsWith('pcm_') || c.startsWith('adpcm_')) return '.wav';
  return null;
}

// Expected ffprobe codec(s) per image extension. Extension and content
// must agree: a PNG renamed .jpg is rejected, not silently kept.
const IMAGE_CODECS_BY_EXT = {
  '.jpg': ['mjpeg'],
  '.jpeg': ['mjpeg'],
  '.png': ['png'],
  '.webp': ['webp'],
  '.gif': ['gif'],
  '.bmp': ['bmp'],
  // '.svg' handled by text sniffing below (ffprobe support is spotty).
};

function imageExtForCodec(codec) {
  const c = String(codec || '').toLowerCase();
  if (c === 'mjpeg' || c === 'jpeg') return '.jpg';
  if (c === 'png') return '.png';
  if (c === 'webp') return '.webp';
  if (c === 'gif') return '.gif';
  if (c === 'bmp') return '.bmp';
  return null;
}

async function sniffSvg(filePath) {
  let head = '';
  try {
    const fh = await fs.promises.open(filePath, 'r');
    try {
      const buf = Buffer.alloc(65536);
      const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
      head = buf.toString('utf8', 0, bytesRead);
    } finally {
      await fh.close();
    }
  } catch (_) {
    return false;
  }
  // Must actually be an SVG document, not an HTML page renamed .svg.
  return /<svg[\s>]/i.test(head) && !/<!doctype\s+html|<html[\s>]/i.test(head);
}

/**
 * Validate file content for kind 'video' | 'audio' | 'image'.
 * Resolves { ok, error, probe, video, audio, width, height } where
 * video/audio are the primary streams (attached cover art excluded).
 * Rejects with QueueFullError when the probe queue is full — callers must
 * distinguish that (retry later) from a genuinely invalid file.
 */
async function validateContent(filePath, kind, opts = {}) {
  const ext = path.extname(String(filePath || '')).toLowerCase();

  if (kind === 'image' && ext === '.svg') {
    const ok = await sniffSvg(filePath);
    return {
      ok,
      error: ok ? null : 'File bukan SVG yang valid (isi file tidak cocok dengan ekstensi .svg)',
      probe: null, video: null, audio: null, width: 0, height: 0,
    };
  }

  const probe = await probeMedia(filePath, opts);
  // Keep the detected streams on failure so importers can rename a
  // mislabeled-but-real file to its honest extension and re-validate.
  const fail = (error, detected = {}) => ({
    ok: false, error, probe,
    video: detected.video || null, audio: detected.audio || null,
    width: 0, height: 0,
  });
  if (!probe.ok || probe.streams.length === 0) {
    const label = kind === 'video' ? 'video' : kind === 'audio' ? 'audio' : 'gambar';
    return fail(`File bukan ${label} yang valid (isi file tidak bisa dibaca sebagai ${label}, mungkin file palsu/rusak)`);
  }

  const videoStreams = probe.streams.filter(
    (s) => s.codec_type === 'video' && !isAttachedPic(s));
  const audioStreams = probe.streams.filter((s) => s.codec_type === 'audio');
  const video = videoStreams[0] || null;
  const audio = audioStreams[0] || null;
  const detected = { video, audio };

  if (kind === 'video') {
    if (!video) return fail('File bukan video yang valid (tidak ada stream video, mungkin file audio/gambar yang diganti ekstensinya)', detected);
    if (IMAGE_CODECS.has(String(video.codec_name || '').toLowerCase())) {
      return fail(`File bukan video yang valid (isinya gambar ${String(video.codec_name).toUpperCase()}, bukan video bergerak)`, detected);
    }
    if (!(video.width > 0 && video.height > 0)) {
      return fail('File bukan video yang valid (resolusi video tidak terdeteksi)', detected);
    }
    if (!probe.duration) {
      return fail('File bukan video yang valid (durasi tidak terdeteksi, file mungkin rusak/terpotong)', detected);
    }
    return { ok: true, error: null, probe, video, audio, width: video.width, height: video.height };
  }

  if (kind === 'audio') {
    if (!audio) return fail('File bukan audio yang valid (tidak ada stream audio, mungkin file lain yang diganti ekstensinya)', detected);
    if (video && !IMAGE_CODECS.has(String(video.codec_name || '').toLowerCase())) {
      return fail('File bukan audio yang valid (isinya video, bukan audio)', detected);
    }
    if (!isSupportedAudioCodec(audio.codec_name)) {
      return fail(`Format audio "${audio.codec_name}" tidak didukung (gunakan MP3/M4A/AAC/WAV/OGG/OPUS/FLAC/WMA)`, detected);
    }
    if (!probe.duration) {
      return fail('File bukan audio yang valid (durasi tidak terdeteksi, file mungkin rusak/terpotong)', detected);
    }
    return { ok: true, error: null, probe, video: null, audio, width: 0, height: 0 };
  }

  if (kind === 'image') {
    const expected = IMAGE_CODECS_BY_EXT[ext];
    if (!expected) return fail(`Format gambar "${ext || '(tanpa ekstensi)'}" tidak didukung (JPG, PNG, WEBP, GIF, SVG, BMP)`, detected);
    if (!video || !expected.includes(String(video.codec_name || '').toLowerCase())) {
      const actual = video ? String(video.codec_name).toUpperCase() : 'tidak terdeteksi';
      return fail(`File bukan gambar ${ext.replace('.', '').toUpperCase()} yang valid (isi file: ${actual})`, detected);
    }
    if (!(video.width > 0 && video.height > 0)) {
      return fail('File bukan gambar yang valid (dimensi tidak terdeteksi)', detected);
    }
    return { ok: true, error: null, probe, video, audio: null, width: video.width, height: video.height };
  }

  return fail(`Jenis file tidak dikenal: ${kind}`, detected);
}

module.exports = {
  probeQueue,
  PRIORITY,
  INTERACTIVE,
  BACKGROUND,
  INTERACTIVE_TIMEOUT_MS,
  runProcess,
  probeMedia,
  probeMediaRaw,
  validateContent,
  isAttachedPic,
  isSupportedAudioCodec,
  audioExtForCodec,
  imageExtForCodec,
  IMAGE_CODECS,
};
