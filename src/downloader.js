// Unified URL downloader. Detects source (Google Drive, Mega, MediaFire, direct)
// and downloads to public/uploads/. In-memory jobs Map with progress polling.
//
// Every import is bounded three ways so a request/job can never hang or
// fill the disk without limit:
//   - size cap: min(caller cap = same limit as direct upload, safe disk
//     space minus what parallel imports have already reserved)
//   - overall timeout + idle timeout (no bytes received)
//   - AbortSignal, wired to cancel(jobId) for the UI cancel button
const fs = require('fs');
const path = require('path');
const { db } = require('./db');
const videoProbe = require('./videoProbe');
const mediaProbe = require('./mediaProbe');
const diskCheck = require('./diskCheck');
const { parseImportUrl, safeGet } = require('./urlGuard');
const assetGuard = require('./assetGuard');
const { scheduleReprobe, cancelReprobe } = require('./reprobe');

const uploadDir = path.join(__dirname, '..', 'public', 'uploads');
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });

// jobId -> { progress, controller }
const jobs = new Map();
// Test seam: route-level regression tests replace the download
// implementation (SSRF guard blocks local test servers). Null in prod.
let downloadFileToDirImpl = null;

const VIDEO_EXTS = ['.mp4', '.mkv', '.mov', '.webm', '.avi', '.ts', '.m4v', '.mpg', '.mpeg', '.wmv', '.flv', '.3gp'];
// Same per-file limit as the video upload route (multer + chunked init).
const MAX_VIDEO_IMPORT_BYTES = 5 * 1024 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 2 * 60 * 60 * 1000;
const DEFAULT_IDLE_TIMEOUT_MS = 120 * 1000;
const JOB_RETENTION_MS = 10 * 60 * 1000;

// Largest download we may accept right now: free space minus the same
// safety buffer diskCheck keeps for the DB/logs/OS.
function maxDownloadBytes() {
  const stats = diskCheck.getStats();
  if (!stats) return Infinity;
  const buffer = Math.max(diskCheck.ABSOLUTE_MIN_FREE,
    Math.ceil(stats.total * diskCheck.MIN_FREE_PERCENT / 100));
  const cap = stats.free - buffer;
  if (cap <= 0) {
    throw new Error('Import dibatalkan: disk hampir penuh. Hapus video lama atau tambah storage.');
  }
  return cap;
}

// ─── Aggregate disk reservation ─────────────────────────────────────────────
// Parallel imports must not each assume the whole safe disk space is
// theirs. Every import reserves its cap up front; a new import's cap is
// what remains after the still-undownloaded part of every other
// reservation. Bytes already written are excluded from "remaining"
// because they already reduced the free space maxDownloadBytes() sees —
// counting them again would double-charge running imports. When the
// real total becomes known (Content-Length / Mega size) the reservation
// shrinks to it, freeing the rest for other imports.
const reservations = new Map(); // token -> { cap, downloaded }

function reservedRemainingBytes(exceptToken) {
  let sum = 0;
  for (const [token, entry] of reservations) {
    if (token === exceptToken || !Number.isFinite(entry.cap)) continue;
    sum += Math.max(0, entry.cap - entry.downloaded);
  }
  return sum;
}

// Effective cap for one import: the caller's upload-equivalent limit,
// never more than the disk can safely hold on top of the reservations
// parallel imports already hold.
function effectiveCap(maxBytes, exceptToken) {
  const diskCap = maxDownloadBytes();
  const callerCap = Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : Infinity;
  const available = Number.isFinite(diskCap)
    ? diskCap - reservedRemainingBytes(exceptToken)
    : Infinity;
  const cap = Math.min(callerCap, available);
  if (cap <= 0) {
    throw new Error(
      'Import dibatalkan: disk hampir penuh atau ruang aman sudah ' +
      'direservasi import lain yang sedang berjalan. Tunggu import ' +
      'lain selesai atau hapus file lama.');
  }
  return cap;
}

// Reserve this import's cap against the aggregate. Owner must release()
// when the import ends (done, failed, or cancelled).
function createReservation(maxBytes) {
  const entry = { cap: effectiveCap(maxBytes), downloaded: 0 };
  const token = {};
  reservations.set(token, entry);
  return {
    get cap() { return entry.cap; },
    setTotal(totalBytes) {
      if (totalBytes > 0 && totalBytes < entry.cap) entry.cap = totalBytes;
    },
    setDownloaded(bytes) {
      if (bytes > entry.downloaded) entry.downloaded = bytes;
    },
    // A retry (Google Drive fallback URL) rewrites the dest file from
    // zero; without this the stale downloaded count would free
    // reservation space the retry is about to write again.
    resetDownloaded() { entry.downloaded = 0; },
    get downloaded() { return entry.downloaded; },
    release() { reservations.delete(token); },
  };
}

function capError(totalBytes, cap) {
  return new Error(
    'Import dibatalkan: file melebihi batas ukuran import (' +
    diskCheck.fmtBytes(cap) + ')' +
    (totalBytes > 0 ? ', ukuran file ~' + diskCheck.fmtBytes(totalBytes) : '') +
    '. File parsial dihapus.'
  );
}

// ─── Abort / timeout plumbing ───────────────────────────────────────────────

function abortReason(signal) {
  if (signal && signal.reason instanceof Error) return signal.reason;
  return new Error('Import dibatalkan.');
}

function throwIfAborted(signal) {
  if (signal && signal.aborted) throw abortReason(signal);
}

// Race a promise that has no AbortSignal support (megajs loadAttributes)
// against the signal so the job still ends on timeout/cancel.
function withAbort(promise, signal) {
  if (!signal) return promise;
  throwIfAborted(signal);
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(abortReason(signal)), { once: true });
    }),
  ]);
}

function resolveIdleTimeoutMs(opts = {}) {
  return Number.isFinite(opts.idleTimeoutMs) && opts.idleTimeoutMs > 0
    ? opts.idleTimeoutMs : DEFAULT_IDLE_TIMEOUT_MS;
}

// Idle bound for the pre-stream phase (connect, headers, Mega
// loadAttributes, MediaFire page): a source that goes silent before
// any byte moves must fail on the idle timeout, not only on the
// overall timeout hours later. For HTTP requests this is passed as
// the axios timeout, which is a socket-inactivity timeout, so a
// steadily streaming body is not cut off by it.
function withIdleTimeout(promise, signal, idleTimeoutMs) {
  const ms = Number.isFinite(idleTimeoutMs) && idleTimeoutMs > 0
    ? idleTimeoutMs : DEFAULT_IDLE_TIMEOUT_MS;
  let timer = null;
  const idle = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(
      'Import timeout: tidak ada data diterima selama ' +
      Math.round(ms / 1000) + ' detik. File parsial dihapus.')), ms);
    if (timer.unref) timer.unref();
  });
  return Promise.race([withAbort(promise, signal), idle])
    .finally(() => { if (timer) clearTimeout(timer); });
}

// Errors after which trying another URL for the same file is pointless
// or harmful: cap/timeout/cancel, and a full disk (ENOSPC) — retrying
// would just download into the same full disk again.
function isFatalDownloadError(err) {
  if (!err) return false;
  if (err.code === 'ENOSPC' || err.code === 'EDQUOT') return true;
  return /batas ukuran|disk|timeout|dibatalkan|ENOSPC|no space left/i
    .test(err.message || '');
}

// Controller that aborts on overall timeout or when the parent signal
// (job cancel) aborts. Caller must call cleanup() when done.
function linkedController({ signal, timeoutMs } = {}) {
  const controller = new AbortController();
  let timer = null;
  const onParentAbort = () => controller.abort(abortReason(signal));
  if (signal) {
    if (signal.aborted) controller.abort(abortReason(signal));
    else signal.addEventListener('abort', onParentAbort, { once: true });
  }
  if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    timer = setTimeout(() => {
      controller.abort(new Error(
        'Import timeout: melebihi batas waktu ' + Math.round(timeoutMs / 60000) +
        ' menit. File parsial dihapus.'));
    }, timeoutMs);
    if (timer.unref) timer.unref();
  }
  return {
    controller,
    signal: controller.signal,
    cleanup() {
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onParentAbort);
    },
  };
}

function createJob(kind) {
  const jobId = `dl_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const progress = {
    percent: null, downloaded: 0, total: 0,
    status: 'downloading', error: null, kind: kind || 'file',
  };
  const controller = new AbortController();
  jobs.set(jobId, { progress, controller });
  return { jobId, progress, controller };
}

function finishJob(jobId) {
  // Keep the final status readable for a while (UI polling / error
  // message), then drop it. unref: never keep the process alive.
  const timer = setTimeout(() => jobs.delete(jobId), JOB_RETENTION_MS);
  if (timer.unref) timer.unref();
}

// Progress/cancel are kind-scoped: a job id minted for audio must not
// be readable/cancellable through the image or video endpoints.
function getProgress(jobId, kind) {
  const j = jobs.get(jobId);
  if (!j || (kind && j.progress.kind !== kind)) return null;
  return j.progress;
}

function isRunning(jobId) {
  const j = jobs.get(jobId);
  return !!(j && j.progress.status === 'downloading');
}

// Cancel a running import job. Returns false when there is nothing to
// cancel (unknown job or already finished).
function cancel(jobId, kind) {
  const j = jobs.get(jobId);
  if (!j || (kind && j.progress.kind !== kind)) return false;
  if (j.progress.status !== 'downloading') return false;
  j.controller.abort(new Error('Import dibatalkan oleh pengguna.'));
  return true;
}

// ─── Filename helpers ───────────────────────────────────────────────────────

function decodeHtmlEntities(text) {
  return String(text || '')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#(\d+);/g, (_, n) => {
      const code = Number(n);
      return code > 0 && code < 0x110000 ? String.fromCodePoint(code) : '';
    });
}

// Original filename from a Content-Disposition header, if present.
// Handles filename="..." and the RFC 5987 filename*=UTF-8''... form.
function parseContentDispositionFilename(header) {
  if (!header) return null;
  const value = String(header);
  let m = value.match(/filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/i);
  if (m) {
    try { return decodeURIComponent(m[1].trim().replace(/^"|"$/g, '')); } catch (_) {}
  }
  m = value.match(/filename\s*=\s*"([^"]+)"/i) || value.match(/filename\s*=\s*([^;]+)/i);
  if (m) return decodeHtmlEntities(m[1].trim());
  return null;
}

// Original filename from a MediaFire file page. The download response's
// Content-Disposition wins when both exist (see downloadMediaFire).
function parseMediaFireFilename(html) {
  const text = String(html || '');
  const patterns = [
    /class="[^"]*\bfilename\b[^"]*"[^>]*>([^<]+)</i,
    /data-filename="([^"]+)"/i,
    /<meta\s+property="og:title"\s+content="([^"]+)"/i,
    /<title>([^<]+)<\/title>/i,
  ];
  for (const re of patterns) {
    const m = text.match(re);
    if (!m) continue;
    let name = decodeHtmlEntities(m[1]).trim();
    // Page titles look like "song.flac" or "song.flac - MediaFire".
    name = name.replace(/\s*[-|]\s*MediaFire\s*$/i, '').trim();
    if (name && /\.[a-z0-9]{2,5}$/i.test(name)) return name;
  }
  return null;
}

// Truncate a filename to at most maxChars, preserving the extension.
// Original names from Mega/MediaFire/Content-Disposition can exceed
// the 255-byte filesystem limit once the unique prefix is added;
// without this the rename after a full download dies ENAMETOOLONG.
function truncateFilename(filename, maxChars = 200) {
  const name = String(filename || '');
  if (name.length <= maxChars) return name;
  const ext = path.extname(name);
  if (ext && ext.length <= 10 && ext.length < maxChars) {
    return name.slice(0, maxChars - ext.length) + ext;
  }
  return name.slice(0, maxChars);
}

// Strip any directory part and characters that are unsafe on disk,
// keeping the original base name + extension (truncated to a length
// that still fits after the unique dest prefix).
function sanitizeFilename(filename) {
  const base = path.basename(String(filename || '').replace(/\\/g, '/'));
  const safe = base.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '') || 'download';
  return truncateFilename(safe, 180);
}

function assertAllowedExt(filename, allowedExts) {
  if (!allowedExts || !allowedExts.length) return;
  const ext = path.extname(String(filename || '')).toLowerCase();
  if (ext && !allowedExts.includes(ext)) {
    throw new Error(
      `Format file tidak didukung (${ext}). Format yang diizinkan: ` +
      allowedExts.map((e) => e.replace('.', '').toUpperCase()).join(', ') + '.');
  }
}

function unlinkQuiet(filePath) {
  if (filePath) try { fs.unlinkSync(filePath); } catch (_) {}
}

// Rename a downloaded placeholder file to the original filename the
// source reported (Mega/MediaFire/Content-Disposition), keeping the
// unique prefix. Returns the new dest filename/path.
function renameToDiscovered(targetDir, destPath, discoveredFilename, defaultExt) {
  let filename = path.basename(String(discoveredFilename).trim().replace(/\\/g, '/'));
  if (!path.extname(filename) && defaultExt) filename += defaultExt;
  filename = truncateFilename(filename);
  const destFilename = assetGuard.reserveUniqueFilename(targetDir, filename);
  const newPath = path.join(targetDir, destFilename);
  try {
    fs.renameSync(destPath, newPath);
  } catch (err) {
    unlinkQuiet(newPath);
    throw err;
  }
  return { filename, destFilename, destPath: newPath };
}

// ─── Source detection ───────────────────────────────────────────────────────

function detectSource(rawUrl) {
  // Match on the parsed hostname, not a substring of the URL.
  const host = parseImportUrl(rawUrl).hostname.toLowerCase();
  if (host === 'drive.google.com' || host === 'docs.google.com') return 'gdrive';
  if (host === 'mega.nz' || host === 'mega.co.nz') return 'mega';
  if (host === 'mediafire.com' || host === 'www.mediafire.com') return 'mediafire';
  return 'direct';
}

// Validate everything that can be known before any bytes move, so bad
// input fails the request immediately instead of becoming a dead job.
function validateImportTarget(url, source, allowedExts) {
  if (source === 'gdrive' && !extractGDriveFileId(url)) {
    throw new Error('Invalid Google Drive URL');
  }
  if (source === 'mediafire' && !extractMediaFireKey(url)) {
    throw new Error('Invalid MediaFire URL');
  }
  if (source === 'direct' && allowedExts && allowedExts.length) {
    const base = path.basename(decodeURIComponent(new URL(url).pathname));
    assertAllowedExt(base, allowedExts);
  }
}

// ─── Google Drive ───────────────────────────────────────────────────────────

function extractGDriveFileId(url) {
  let m = url.match(/\/file\/d\/([^/]+)/);
  if (m) return m[1];
  m = url.match(/[?&]id=([^&]+)/);
  if (m) return m[1];
  m = url.match(/\/d\/([^/]+)/);
  if (m) return m[1];
  if (/^[a-zA-Z0-9_-]{25,}$/.test(url.trim())) return url.trim();
  return null;
}

async function fetchGDriveFilename(fileId, signal, idleTimeoutMs) {
  try {
    const r = await safeGet(`https://drive.google.com/file/d/${fileId}/view`, {
      timeout: Math.min(15000, resolveIdleTimeoutMs({ idleTimeoutMs })),
      signal,
      maxContentLength: 5 * 1024 * 1024,
      headers: { 'User-Agent': 'Mozilla/5.0' },
    });
    const m = String(r.data).match(/<meta\s+property="og:title"\s+content="([^"]+)"/i)
           || String(r.data).match(/"title":"([^"]+)"/);
    return m ? decodeHtmlEntities(m[1]).replace(/\s*-\s*Google Drive$/, '').trim() : null;
  } catch (_) { return null; }
}

// Read at most `cap` bytes of a stream as text, then destroy it. Used for
// the Drive confirmation page without buffering a whole video in memory.
function readStreamCapped(readable, cap) {
  return new Promise((resolve) => {
    let buf = '';
    let size = 0;
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(buf); } };
    readable.on('data', (chunk) => {
      size += chunk.length;
      if (size <= cap) buf += chunk.toString('utf8');
      if (size > cap) { readable.destroy(); finish(); }
    });
    readable.on('end', finish);
    readable.on('error', finish);
    readable.on('close', finish);
  });
}

async function downloadGDrive(fileId, destPath, onProgress, opts = {}) {
  const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';
  const headers = { 'User-Agent': UA };

  // Try direct download first.
  const urls = [
    `https://drive.usercontent.google.com/download?id=${fileId}&export=download&confirm=t`,
    `https://drive.google.com/uc?export=download&id=${fileId}&confirm=t`,
  ];

  // Attempt initial request to get cookies / confirmation.
  try {
    const init = await safeGet(`https://drive.google.com/uc?export=download&id=${fileId}`, {
      timeout: resolveIdleTimeoutMs(opts), headers, responseType: 'stream', signal: opts.signal,
    });
    const cookies = (init.headers['set-cookie'] || []).map(c => c.split(';')[0]).join('; ');
    if ((init.headers['content-type'] || '').includes('text/html')) {
      const html = await readStreamCapped(init.data, 1024 * 1024);
      const cm = html.match(/confirm=([0-9A-Za-z_-]+)/);
      if (cm) urls.unshift(urls[0].replace('confirm=t', 'confirm=' + cm[1]));
    } else {
      init.data.destroy();
    }
    if (cookies) headers.Cookie = cookies;
  } catch (err) {
    // Cookie/confirmation pre-flight is best-effort; only a cancel or
    // overall timeout stops the actual download attempts below.
    throwIfAborted(opts.signal);
  }

  for (const url of urls) {
    throwIfAborted(opts.signal);
    try {
      const r = await safeGet(url, {
        responseType: 'stream', headers, signal: opts.signal,
        timeout: resolveIdleTimeoutMs(opts),
      });
      const ct = r.headers['content-type'] || '';
      if (ct.includes('text/html')) { r.data.destroy(); continue; }
      const total = parseInt(r.headers['content-length'] || '0', 10);
      await streamToFile(r.data, destPath, total, onProgress, opts);
      return { filename: parseContentDispositionFilename(r.headers['content-disposition']) };
    } catch (err) {
      // Cap/timeout/cancel must not fall through to the next URL and
      // download the same oversized file again.
      throwIfAborted(opts.signal);
      if (isFatalDownloadError(err)) throw err;
    }
  }
  throw new Error('Google Drive download failed. File mungkin private atau terlalu besar.');
}

// ─── Mega ───────────────────────────────────────────────────────────────────

async function downloadMega(url, destPath, onProgress, opts = {}) {
  const { File } = await import('megajs');
  const file = File.fromURL(url);
  await withIdleTimeout(file.loadAttributes(), opts.signal, resolveIdleTimeoutMs(opts));
  throwIfAborted(opts.signal);
  const total = file.size || 0;
  const cap = opts.reservation ? opts.reservation.cap : effectiveCap(opts.maxBytes);
  if (total > cap) throw capError(total, cap);
  const stream = file.download();
  await streamToFile(stream, destPath, total, onProgress, opts);
  // file.name is the original name (with its real extension) — the
  // caller renames the placeholder dest file to match.
  return { filename: file.name || null };
}

// ─── MediaFire ──────────────────────────────────────────────────────────────

function extractMediaFireKey(url) {
  const m = url.match(/mediafire\.com\/(?:file|download|\?)\/([a-zA-Z0-9]+)/);
  return m ? m[1] : null;
}

async function downloadMediaFire(fileKey, destPath, onProgress, opts = {}) {
  const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';
  const pageUrl = `https://www.mediafire.com/file/${fileKey}`;
  const page = await safeGet(pageUrl, {
    timeout: resolveIdleTimeoutMs(opts), headers: { 'User-Agent': UA },
    maxContentLength: 5 * 1024 * 1024, signal: opts.signal,
  });
  const html = String(page.data);
  const pageFilename = parseMediaFireFilename(html);
  const dm = html.match(/href="(https:\/\/download[^"]+mediafire\.com[^"]+)"/i)
          || html.match(/id="downloadButton"[^>]*href="([^"]+)"/i);
  if (!dm) throw new Error('MediaFire: download link not found. File mungkin private atau dihapus.');
  const dlUrl = dm[1].replace(/&amp;/g, '&');
  const dlHost = parseImportUrl(dlUrl).hostname.toLowerCase();
  if (dlHost !== 'mediafire.com' && !dlHost.endsWith('.mediafire.com')) {
    throw new Error('MediaFire: download link tidak valid.');
  }
  const r = await safeGet(dlUrl, {
    responseType: 'stream', headers: { 'User-Agent': UA }, signal: opts.signal,
    timeout: resolveIdleTimeoutMs(opts),
  });
  const total = parseInt(r.headers['content-length'] || '0', 10);
  await streamToFile(r.data, destPath, total, onProgress, opts);
  return {
    filename: parseContentDispositionFilename(r.headers['content-disposition']) || pageFilename,
  };
}

// ─── Direct URL ─────────────────────────────────────────────────────────────

async function downloadDirect(url, destPath, onProgress, opts = {}) {
  const r = await safeGet(url, {
    responseType: 'stream', signal: opts.signal,
    timeout: resolveIdleTimeoutMs(opts),
  });
  if ((r.headers['content-type'] || '').toLowerCase().includes('text/html')) {
    r.data.destroy();
    throw new Error('URL mengembalikan halaman HTML, bukan file yang bisa diimport.');
  }
  const total = parseInt(r.headers['content-length'] || '0', 10);
  await streamToFile(r.data, destPath, total, onProgress, opts);
  return { filename: parseContentDispositionFilename(r.headers['content-disposition']) };
}

async function downloadBySource(source, url, destPath, onProgress, opts) {
  if (source === 'gdrive') return downloadGDrive(extractGDriveFileId(url), destPath, onProgress, opts);
  if (source === 'mega') return downloadMega(url, destPath, onProgress, opts);
  if (source === 'mediafire') return downloadMediaFire(extractMediaFireKey(url), destPath, onProgress, opts);
  return downloadDirect(url, destPath, onProgress, opts);
}

// ─── Helpers ────────────────────────────────────────────────────────────────

function streamToFile(readable, destPath, totalBytes, onProgress, opts = {}) {
  // The reservation is the aggregate cap: either the job owner made one
  // before the pre-stream phase, or this stream makes (and releases)
  // its own. A known total shrinks it so parallel imports can use the
  // freed remainder.
  let reservation = opts.reservation || null;
  const ownReservation = !reservation;
  if (!reservation) {
    try {
      reservation = createReservation(opts.maxBytes);
    } catch (err) {
      if (typeof readable.destroy === 'function') readable.destroy();
      return Promise.reject(err);
    }
  }
  reservation.resetDownloaded();
  const cap = reservation.cap;
  if (totalBytes > 0 && totalBytes > cap) {
    if (typeof readable.destroy === 'function') readable.destroy();
    if (ownReservation) reservation.release();
    return Promise.reject(capError(totalBytes, cap));
  }
  if (totalBytes > 0) reservation.setTotal(totalBytes);
  const idleTimeoutMs = resolveIdleTimeoutMs(opts);
  return new Promise((resolve, reject) => {
    const writer = fs.createWriteStream(destPath);
    let downloaded = 0;
    let settled = false;
    let idleTimer = null;

    const cleanup = () => {
      if (idleTimer) clearTimeout(idleTimer);
      if (opts.signal) opts.signal.removeEventListener('abort', onAbort);
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (typeof readable.destroy === 'function') readable.destroy();
      // Reject only after the writer fd is closed and the partial file
      // is gone, so callers never race a still-open partial file.
      let rejected = false;
      const done = () => {
        if (rejected) return;
        rejected = true;
        try { fs.unlinkSync(destPath); } catch (_) {}
        if (ownReservation) reservation.release();
        reject(err);
      };
      writer.once('close', done);
      writer.destroy();
      const fallback = setTimeout(done, 1000);
      if (fallback.unref) fallback.unref();
    };
    const onAbort = () => fail(abortReason(opts.signal));
    const armIdleTimer = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        fail(new Error(
          'Import timeout: tidak ada data diterima selama ' +
          Math.round(idleTimeoutMs / 1000) + ' detik. File parsial dihapus.'));
      }, idleTimeoutMs);
      if (idleTimer.unref) idleTimer.unref();
    };

    if (opts.signal) {
      if (opts.signal.aborted) { fail(abortReason(opts.signal)); return; }
      opts.signal.addEventListener('abort', onAbort, { once: true });
    }
    armIdleTimer();
    readable.on('data', (chunk) => {
      downloaded += chunk.length;
      // reservation.cap, not the pre-shrink cap: once a known total
      // shrank the reservation, the freed space may already belong to
      // a parallel import, so writing past it would break the
      // aggregate bound.
      if (downloaded > reservation.cap) {
        fail(capError(downloaded, reservation.cap)); return;
      }
      reservation.setDownloaded(downloaded);
      armIdleTimer();
      if (onProgress) {
        const pct = totalBytes > 0 ? Math.min(100, Math.round((downloaded / totalBytes) * 100)) : null;
        onProgress({ downloaded, total: totalBytes, percent: pct });
      }
    });
    readable.pipe(writer);
    writer.on('finish', () => {
      if (settled) return;
      settled = true;
      cleanup();
      reservation.setDownloaded(downloaded);
      if (ownReservation) reservation.release();
      resolve();
    });
    writer.on('error', fail);
    readable.on('error', fail);
  });
}

// Force a video extension: imported files are later served back to the
// browser, so an .html/.svg payload must never keep its extension.
function ensureVideoFilename(filename, fallbackBase) {
  const safe = sanitizeFilename(filename);
  const ext = path.extname(safe).toLowerCase();
  if (VIDEO_EXTS.includes(ext)) return safe;
  const base = ext ? safe.slice(0, -ext.length) : safe;
  return (base || fallbackBase) + '.mp4';
}

// ─── Content validation pipeline (upload + import + re-probe) ──────────────
//
// One pipeline for every freshly stored video. A fake/corrupt file ends
// status='error' with the file removed. A full probe queue keeps the
// download, marks the row 'unverified' (never ready, never in a picker)
// and re-probes with backoff — queue-full must not delete a good
// download nor let a fake file pass as uploaded/ready.

function cancelVideoReprobe(videoId) {
  return cancelReprobe(`video:${videoId}`);
}

function scheduleVideoReprobe(videoId, attempt = 0, progress = null, filePath = null) {
  scheduleReprobe(`video:${videoId}`, attempt,
    (a) => probeUploadedVideo(videoId, filePath, a, progress));
}

async function probeUploadedVideo(videoId, filePath, attempt = 0, progress = null) {
  const row = db.prepare('SELECT * FROM videos WHERE id=?').get(videoId);
  // Stale re-probe guard: only unverified/downloading rows may be
  // probed. A timer scheduled while unverified must not re-probe (and
  // on queue-full demote, or on failure error+delete) a video that
  // already settled uploaded/ready, nor touch a terminal error row.
  if (row && row.status !== 'unverified' && row.status !== 'downloading') return;
  if (!row) {
    // Row deleted before/while probing: an explicitly passed file is
    // an orphan now, remove it instead of leaving it untracked.
    if (filePath) { try { fs.unlinkSync(filePath); } catch (_) {} }
    return;
  }
  let currentFilename = row.filename;
  const rowPath = path.join(uploadDir, currentFilename);
  let currentPath = fs.existsSync(rowPath) ? rowPath : (filePath || rowPath);
  const setProgress = (status, error) => {
    if (!progress) return;
    progress.status = status;
    if (error !== undefined) progress.error = error;
    if (status === 'done') progress.percent = 100;
  };
  const stillProbing = () => {
    const cur = db.prepare('SELECT status FROM videos WHERE id=?').get(videoId);
    return !!cur && (cur.status === 'unverified' || cur.status === 'downloading');
  };
  try {
    if (!fs.existsSync(currentPath)) {
      db.prepare(`UPDATE videos SET status='error', last_error=?
        WHERE id=? AND status IN ('unverified', 'downloading')`)
        .run('File video tidak ditemukan di disk', videoId);
      setProgress('error', 'File video tidak ditemukan di disk');
      return;
    }
    let validation;
    try {
      validation = await mediaProbe.validateContent(currentPath, 'video');
    } catch (e) {
      if (!stillProbing()) return;
      const size = fs.statSync(currentPath).size;
      db.prepare(`UPDATE videos SET status='unverified', size_bytes=?, last_error=?
        WHERE id=? AND status IN ('unverified', 'downloading')`)
        .run(size, `File belum terverifikasi: ${e.message}. Probe ulang otomatis.`, videoId);
      setProgress('unverified', e.message);
      scheduleVideoReprobe(videoId, attempt + 1, progress, currentPath);
      return;
    }
    if (!stillProbing()) return;
    if (!validation.ok) {
      const upd = db.prepare(`UPDATE videos SET status='error', last_error=?
        WHERE id=? AND status IN ('unverified', 'downloading')`)
        .run(validation.error, videoId);
      if (upd.changes > 0) { try { fs.unlinkSync(currentPath); } catch (_) {} }
      setProgress('error', validation.error);
      return;
    }
    let info;
    try {
      info = await videoProbe.probeVideoInfoAsync(currentPath, validation.probe);
    } catch (e) {
      if (!stillProbing()) return;
      const size = fs.statSync(currentPath).size;
      db.prepare(`UPDATE videos SET status='unverified', size_bytes=?, last_error=?
        WHERE id=? AND status IN ('unverified', 'downloading')`)
        .run(size, `Probe ditunda: ${e.message}. Probe ulang otomatis.`, videoId);
      setProgress('unverified', e.message);
      scheduleVideoReprobe(videoId, attempt + 1, progress, currentPath);
      return;
    }
    if (!stillProbing()) return;
    // Honest extension: rename when the container clearly disagrees
    // with the filename (e.g. Matroska bytes saved as .mp4).
    const containerExt = {
      matroska: '.mkv', webm: '.webm', flv: '.flv',
      mpegts: '.ts', avi: '.avi',
    }[String(validation.probe.formatName || '').split(',')[0]];
    if (containerExt && path.extname(currentFilename).toLowerCase() !== containerExt) {
      const candidate = currentFilename.replace(/\.[^.]+$/, '') + containerExt;
      if (!fs.existsSync(path.join(uploadDir, candidate))) {
        fs.renameSync(currentPath, path.join(uploadDir, candidate));
        currentFilename = candidate;
        currentPath = path.join(uploadDir, candidate);
      }
    }
    const stats = fs.statSync(currentPath);
    const autoReady = videoProbe.isAutoReady(info);
    const upd = db.prepare(`UPDATE videos
      SET filename=?, size_bytes=?, status=?, duration_seconds=?,
          src_width=?, src_height=?, src_fps=?, has_audio=?,
          gop_seconds=?, video_bitrate_kbps=?, video_codec=?, audio_codec=?,
          last_error=NULL
      WHERE id=? AND status IN ('unverified', 'downloading')`)
      .run(currentFilename, stats.size, autoReady ? 'ready' : 'uploaded', info.duration,
        info.width, info.height, info.fps,
        info.audioCodec ? 1 : 0, info.gopSeconds, info.videoBitrateKbps,
        info.videoCodec, info.audioCodec, videoId);
    if (upd.changes === 0) {
      // Row deleted while probing: do not leave an orphan file behind.
      // Row settled uploaded/ready/error meanwhile: its file is not ours to delete.
      const cur = db.prepare('SELECT status FROM videos WHERE id=?').get(videoId);
      if (!cur) { try { fs.unlinkSync(currentPath); } catch (_) {} }
      return;
    }
    setProgress('done', null);
    try {
      const thumb = await videoProbe.generateThumbnailAsync(
        currentPath, videoId, { duration: info.duration });
      if (thumb) db.prepare('UPDATE videos SET thumbnail=? WHERE id=?').run(thumb, videoId);
    } catch (_) { /* queue full: thumbnail optional */ }
  } catch (e) {
    // Unexpected failure after a possible rename: clean up the CURRENT
    // path (finalPath), not just the original destPath, so no orphan
    // file is left pointing at a row that names another filename.
    let marked = 0;
    try {
      marked = db.prepare(`UPDATE videos SET status='error', last_error=?
        WHERE id=? AND status IN ('unverified', 'downloading')`)
        .run(e.message, videoId).changes;
    } catch (_) {}
    if (marked > 0) { try { fs.unlinkSync(currentPath); } catch (_) {} }
    setProgress('error', e.message);
  }
}

// ─── Public API ─────────────────────────────────────────────────────────────

// ─── Public API: generic file import (audio / image) ───────────────────────

async function downloadFileToDir(rawUrl, targetDir, defaultExt = '.bin', options = {}) {
  const url = parseImportUrl(rawUrl).toString();
  const source = detectSource(url);
  validateImportTarget(url, source, options.allowedExts);
  // Reserve the aggregate cap before the pre-stream phase, so parallel
  // imports see each other's reservations from the start. Released in
  // the finally below; the finished file then counts against free
  // space directly.
  const reservation = createReservation(options.maxBytes);
  const linked = linkedController({
    signal: options.signal,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  });
  const opts = {
    signal: linked.signal,
    maxBytes: options.maxBytes,
    idleTimeoutMs: options.idleTimeoutMs,
    reservation,
  };

  let filename = null;
  let destPath = null;
  try {
    if (!fs.existsSync(targetDir)) fs.mkdirSync(targetDir, { recursive: true });
    if (source === 'gdrive') {
      const fid = extractGDriveFileId(url);
      filename = await fetchGDriveFilename(fid, linked.signal, options.idleTimeoutMs)
        || `gdrive_${fid}${defaultExt}`;
    } else if (source === 'mega') {
      filename = `mega_${Date.now()}${defaultExt}`; // real name known after loadAttributes
    } else if (source === 'mediafire') {
      filename = `mediafire_${Date.now()}${defaultExt}`; // real name from page/header
    } else {
      const urlPath = new URL(url).pathname;
      filename = path.basename(decodeURIComponent(urlPath)) || `download_${Date.now()}${defaultExt}`;
    }
    // A known-but-unsupported extension fails before downloading a byte.
    assertAllowedExt(filename, options.allowedExts);
    if (!path.extname(filename) && defaultExt) filename += defaultExt;
    filename = truncateFilename(filename);

    let destFilename = assetGuard.reserveUniqueFilename(targetDir, filename);
    destPath = path.join(targetDir, destFilename);

    throwIfAborted(linked.signal);
    const result = await downloadBySource(source, url, destPath, options.onProgress, opts);
    // Cancel can land after the last byte: honour it before renaming
    // or returning a file the caller would register as a finished
    // import. The catch below removes the downloaded file.
    throwIfAborted(linked.signal);

    // Mega/MediaFire (and Content-Disposition) report the original
    // name only during the download: adopt it, extension included,
    // instead of keeping the placeholder .mp3/.jpg name.
    if (result && result.filename && result.filename !== filename) {
      const renamed = renameToDiscovered(targetDir, destPath, result.filename, defaultExt);
      filename = renamed.filename;
      destFilename = renamed.destFilename;
      destPath = renamed.destPath;
      throwIfAborted(linked.signal);
    }
    assertAllowedExt(filename, options.allowedExts);

    const stats = fs.statSync(destPath);
    if (stats.size > reservation.cap) throw capError(stats.size, reservation.cap);
    throwIfAborted(linked.signal);
    const title = path.parse(filename).name || filename;
    return { filename, destFilename, destPath, size: stats.size, title };
  } catch (err) {
    unlinkQuiet(destPath);
    throwIfAborted(linked.signal);
    throw err;
  } finally {
    linked.cleanup();
    reservation.release();
  }
}

// Start an audio/image import as a background job so the HTTP request
// returns immediately. onComplete(dl) registers the asset and may
// return an undo function; if it throws, or a cancel lands while it
// runs, the undo runs and the downloaded file is removed so no orphan
// row/file remains and a cancel that returned true is never reported
// as 'done'. Validation errors throw synchronously to the caller.
// downloadImpl is a test seam for the cancel-race regression tests.
function startFileImport({ url: rawUrl, targetDir, defaultExt, maxBytes, allowedExts,
  timeoutMs, idleTimeoutMs, kind, onComplete, downloadImpl }) {
  const url = parseImportUrl(rawUrl).toString();
  const source = detectSource(url);
  validateImportTarget(url, source, allowedExts);
  effectiveCap(maxBytes);

  const { jobId, progress, controller } = createJob(kind || 'file');
  (async () => {
    let dl = null;
    let undo = null;
    try {
      dl = await (downloadImpl || downloadFileToDirImpl || downloadFileToDir)(url, targetDir, defaultExt, {
        maxBytes, allowedExts, timeoutMs, idleTimeoutMs,
        signal: controller.signal,
        onProgress: (p) => {
          progress.downloaded = p.downloaded;
          progress.total = p.total;
          progress.percent = p.percent;
        },
      });
      // Cancel after the download finished but before registration:
      // do not register, report cancelled (cancel() already told the
      // user it worked).
      throwIfAborted(controller.signal);
      if (onComplete) undo = await onComplete(dl);
      // Cancel while onComplete ran: undo the registration instead of
      // claiming 'done'. No await between this check and the status
      // write, so a cancel either lands before it (honoured here) or
      // after 'done' (cancel() then honestly returns false).
      throwIfAborted(controller.signal);
      progress.status = 'done';
      progress.percent = 100;
    } catch (err) {
      if (typeof undo === 'function') {
        try { await undo(); } catch (_) {}
      }
      if (dl) unlinkQuiet(dl.destPath);
      progress.status = controller.signal.aborted ? 'cancelled' : 'error';
      progress.error = err.message;
    } finally {
      finishJob(jobId);
    }
  })();
  return { jobId };
}

// ─── Public API: video import ───────────────────────────────────────────────

async function start(rawUrl, title, folderId = null) {
  const url = parseImportUrl(rawUrl).toString();
  const source = detectSource(url);
  validateImportTarget(url, source, VIDEO_EXTS);

  // Reserve the aggregate cap before any await/state: parallel imports
  // (video/audio/image) share one disk budget. Released when the job
  // ends, or below if setup fails before the job starts.
  const reservation = createReservation(MAX_VIDEO_IMPORT_BYTES);

  // Determine filename. Validated before any DB row exists, so bad input
  // is reported to the caller instead of becoming a stuck download.
  let filename = null;
  let destFilename = null;
  let destPath = null;
  let userTitle = '';
  try {
    if (source === 'gdrive') {
      const fid = extractGDriveFileId(url);
      filename = await fetchGDriveFilename(fid) || `gdrive_${fid}.mp4`;
    } else if (source === 'mega') {
      filename = `mega_${Date.now()}.mp4`; // real name known after loadAttributes
    } else if (source === 'mediafire') {
      filename = `mediafire_${Date.now()}.mp4`; // real name from page/header
    } else {
      const urlPath = new URL(url).pathname;
      filename = path.basename(decodeURIComponent(urlPath)) || `download_${Date.now()}.mp4`;
    }
    filename = ensureVideoFilename(filename, `download_${Date.now()}`);
    userTitle = (title || '').trim();
  } catch (err) {
    reservation.release();
    throw err;
  }

  try {
    // Nama unik direservasi atomik (O_EXCL): import paralel bernama
    // sama tidak saling menimpa.
    destFilename = assetGuard.reserveUniqueFilename(uploadDir, filename);
    destPath = path.join(uploadDir, destFilename);
  } catch (err) {
    reservation.release();
    throw err;
  }

  const { jobId, progress, controller } = createJob('video');
  let videoId;
  try {
    // Folder divalidasi ketat (ada + tipe video) sebelum INSERT;
    // kegagalan apa pun di sini membersihkan file reservasi dan job.
    const folder = assetGuard.resolveFolder(db, folderId, 'video');
    if (folder.error) throw new Error(folder.error);
    const insert = db.prepare(`INSERT INTO videos (title, filename, size_bytes, status, folder_id)
      VALUES (?, ?, 0, 'downloading', ?)`)
      .run(assetGuard.nonEmptyTitle(userTitle, filename), destFilename, folder.folderId);
    videoId = insert.lastInsertRowid;
  } catch (err) {
    unlinkQuiet(destPath);
    jobs.delete(jobId);
    reservation.release();
    throw err;
  }

  // Run download in background.
  (async () => {
    const linked = linkedController({
      signal: controller.signal,
      timeoutMs: 6 * 60 * 60 * 1000,
    });
    try {
      const result = await downloadBySource(source, url, destPath, (p) => {
        progress.downloaded = p.downloaded;
        progress.total = p.total;
        progress.percent = p.percent;
      }, {
        signal: linked.signal,
        maxBytes: MAX_VIDEO_IMPORT_BYTES,
        idleTimeoutMs: DEFAULT_IDLE_TIMEOUT_MS,
        reservation,
      });
      // Cancel after the last byte must be honoured before rename,
      // probe, and the final DB update — not reported as 'done'.
      throwIfAborted(linked.signal);

      // Adopt the original Mega/MediaFire filename + extension.
      if (result && result.filename) {
        const discoveredExt = path.extname(result.filename).toLowerCase();
        if (discoveredExt && !VIDEO_EXTS.includes(discoveredExt)) {
          throw new Error(`Format file tidak didukung (${discoveredExt}). Gunakan link video langsung.`);
        }
        const renamed = renameToDiscovered(uploadDir, destPath,
          ensureVideoFilename(result.filename, filename), '.mp4');
        filename = renamed.filename;
        destFilename = renamed.destFilename;
        destPath = renamed.destPath;
        throwIfAborted(linked.signal);
        db.prepare('UPDATE videos SET filename=?, title=? WHERE id=?')
          .run(destFilename, assetGuard.nonEmptyTitle(userTitle, filename), videoId);
      }

      const stats = fs.statSync(destPath);
      if (stats.size > reservation.cap) throw capError(stats.size, reservation.cap);
      throwIfAborted(linked.signal);
      // Verify the payload really is a video before calling it
      // uploaded/ready. Queue-full keeps the download as 'unverified'
      // and re-probes; only a genuinely invalid file is deleted.
      await probeUploadedVideo(videoId, destPath, 0, progress);
      // Cancel during the probe must be honoured, not reported done:
      // the catch below deletes row/file/thumbnail.
      throwIfAborted(linked.signal);
      const probedRow = db.prepare('SELECT status, last_error FROM videos WHERE id=?').get(videoId);
      if (!probedRow || probedRow.status === 'error') {
        throw new Error((probedRow && probedRow.last_error) ||
          'File hasil download bukan video yang valid.');
      }
    } catch (err) {
      progress.status = controller.signal.aborted ? 'cancelled' : 'error';
      progress.error = err.message;
      // No orphan error row / partial file: the job progress above is
      // where the failure is reported (UI polls it), the library only
      // ever contains real videos.
      unlinkQuiet(destPath);
      cancelVideoReprobe(videoId);
      try {
        const row = db.prepare('SELECT filename, thumbnail FROM videos WHERE id=?').get(videoId);
        if (row) {
          unlinkQuiet(path.join(uploadDir, path.basename(row.filename)));
          if (row.thumbnail) {
            unlinkQuiet(path.join(uploadDir, 'thumbs', path.basename(row.thumbnail)));
          }
        }
        db.prepare('DELETE FROM videos WHERE id=?').run(videoId);
      } catch (_) {}
    } finally {
      linked.cleanup();
      reservation.release();
      finishJob(jobId);
    }
  })();

  return { jobId, videoId, source };
}

// Audio/image imports download straight into their asset dir and only
// register a DB row on completion, so a restart mid-download leaves a
// partial file no row points at. At boot no import is running yet, so
// any regular file in those dirs that no row references is such an
// orphan (or a dead normalization temp) and is removed. The uploads
// root is swept the same way against `videos`: a crash between the
// rename to the discovered filename and the DB update (or between a
// chunked finalize merge / simple upload landing and its row insert)
// leaves a renamed file no row points at, which the downloading/error
// row cleanup above cannot see. Only regular files directly in the
// dir are touched — subdirs (thumbs/, chunks/, audio/, images/) and
// dotfiles stay. If the table cannot be read, the dir is left
// untouched — never guess-delete.
function reconcileAssetDir(dbHandle, dir, table) {
  let referenced;
  try {
    referenced = new Set(dbHandle.prepare(`SELECT filename FROM ${table}`).all()
      .map((r) => path.basename(String(r.filename || '')))
      .filter(Boolean));
  } catch (_) { return; }
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
  for (const entry of entries) {
    if (!entry.isFile() || entry.name.startsWith('.')) continue;
    if (!referenced.has(entry.name)) unlinkQuiet(path.join(dir, entry.name));
  }
}

// options ({ db, uploadDir, audioDir, imagesDir }) exist for tests, so
// reconcile regression tests run against a fake DB + temp dirs and
// never against the real database/library.
function reconcileOnBoot(options = {}) {
  const dbHandle = options.db || db;
  const videoDir = options.uploadDir || uploadDir;
  const audioDir = options.audioDir || path.join(videoDir, 'audio');
  const imagesDir = options.imagesDir || path.join(videoDir, 'images');
  // Imports interrupted by a restart (still 'downloading') and legacy
  // failed-import rows ('error' — only this module sets that status,
  // and its file was already deleted) are orphans: remove the row and
  // any partial file/thumbnail instead of leaving them in the library.
  let rows = [];
  try {
    rows = dbHandle.prepare(
      "SELECT id, filename, thumbnail FROM videos WHERE status IN ('downloading', 'error')"
    ).all();
  } catch (_) { rows = []; }
  for (const row of rows) {
    if (row.filename) unlinkQuiet(path.join(videoDir, path.basename(row.filename)));
    if (row.thumbnail) unlinkQuiet(path.join(videoDir, 'thumbs', path.basename(row.thumbnail)));
    try { dbHandle.prepare('DELETE FROM videos WHERE id=?').run(row.id); } catch (_) {}
  }
  // After the orphan rows above are gone, every remaining root file
  // must be referenced by a surviving videos row.
  reconcileAssetDir(dbHandle, videoDir, 'videos');
  reconcileAssetDir(dbHandle, audioDir, 'audio_tracks');
  reconcileAssetDir(dbHandle, imagesDir, 'images');
  // Unverified rows (queue-full / crash mid-probe) get re-probed.
  // Only against the real DB/dir: test-seam options must not schedule
  // probes of fake rows against the real library.
  if (dbHandle === db && videoDir === uploadDir) {
    try {
      const unverified = db.prepare(
        "SELECT id FROM videos WHERE status='unverified'",
      ).all();
      for (const r of unverified) scheduleVideoReprobe(Number(r.id), 0);
    } catch (_) {}
  }
}

module.exports = {
  start,
  startFileImport,
  downloadFileToDir,
  getProgress,
  isRunning,
  cancel,
  detectSource,
  reconcileOnBoot,
  probeUploadedVideo,
  scheduleVideoReprobe,
  cancelVideoReprobe,
  MAX_VIDEO_IMPORT_BYTES,
  // Exported for regression tests.
  streamToFile,
  parseContentDispositionFilename,
  parseMediaFireFilename,
  effectiveCap,
  createReservation,
  sanitizeFilename,
  truncateFilename,
  isFatalDownloadError,
  withIdleTimeout,
  resolveIdleTimeoutMs,
  _setDownloadFileToDirForTest: (fn) => { downloadFileToDirImpl = fn || null; },
};
