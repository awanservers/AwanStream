// Unified URL downloader. Detects source (Google Drive, Mega, MediaFire, direct)
// and downloads to public/uploads/. In-memory jobs Map with progress polling.
const fs = require('fs');
const path = require('path');
const { db } = require('./db');
const videoProbe = require('./videoProbe');
const diskCheck = require('./diskCheck');
const { parseImportUrl, safeGet } = require('./urlGuard');

const uploadDir = path.join(__dirname, '..', 'public', 'uploads');
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });

// jobId -> { progress }
const jobs = new Map();

const VIDEO_EXTS = ['.mp4', '.mkv', '.mov', '.webm', '.avi', '.ts', '.m4v', '.mpg', '.mpeg', '.wmv', '.flv', '.3gp'];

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

// ─── Source detection ───────────────────────────────────────────────────────

function detectSource(rawUrl) {
  // Match on the parsed hostname, not a substring of the URL.
  const host = parseImportUrl(rawUrl).hostname.toLowerCase();
  if (host === 'drive.google.com' || host === 'docs.google.com') return 'gdrive';
  if (host === 'mega.nz' || host === 'mega.co.nz') return 'mega';
  if (host === 'mediafire.com' || host === 'www.mediafire.com') return 'mediafire';
  return 'direct';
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

async function fetchGDriveFilename(fileId) {
  try {
    const r = await safeGet(`https://drive.google.com/file/d/${fileId}/view`, {
      timeout: 15000,
      maxContentLength: 5 * 1024 * 1024,
      headers: { 'User-Agent': 'Mozilla/5.0' },
    });
    const m = String(r.data).match(/<meta\s+property="og:title"\s+content="([^"]+)"/i)
           || String(r.data).match(/"title":"([^"]+)"/);
    return m ? m[1].replace(/\s*-\s*Google Drive$/, '').trim() : null;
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

async function downloadGDrive(fileId, destPath, onProgress) {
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
      timeout: 30000, headers, responseType: 'stream',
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
  } catch (_) {}

  for (const url of urls) {
    try {
      const r = await safeGet(url, { responseType: 'stream', headers });
      const ct = r.headers['content-type'] || '';
      if (ct.includes('text/html')) { r.data.destroy(); continue; }
      const total = parseInt(r.headers['content-length'] || '0', 10);
      await streamToFile(r.data, destPath, total, onProgress);
      return;
    } catch (err) {
      if (/disk|terlalu besar/i.test(err.message)) throw err;
    }
  }
  throw new Error('Google Drive download failed. File mungkin private atau terlalu besar.');
}

// ─── Mega ───────────────────────────────────────────────────────────────────

async function downloadMega(url, destPath, onProgress) {
  const { File } = await import('megajs');
  const file = File.fromURL(url);
  await file.loadAttributes();
  const total = file.size || 0;
  if (total > maxDownloadBytes()) {
    throw new Error('Import dibatalkan: file lebih besar dari sisa disk yang aman.');
  }
  const stream = file.download();
  await streamToFile(stream, destPath, total, onProgress);
}

// ─── MediaFire ──────────────────────────────────────────────────────────────

function extractMediaFireKey(url) {
  const m = url.match(/mediafire\.com\/(?:file|download|\?)\/([a-zA-Z0-9]+)/);
  return m ? m[1] : null;
}

async function downloadMediaFire(fileKey, destPath, onProgress) {
  const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';
  const pageUrl = `https://www.mediafire.com/file/${fileKey}`;
  const page = await safeGet(pageUrl, { timeout: 30000, headers: { 'User-Agent': UA }, maxContentLength: 5 * 1024 * 1024 });
  const html = String(page.data);
  const dm = html.match(/href="(https:\/\/download[^"]+mediafire\.com[^"]+)"/i)
          || html.match(/id="downloadButton"[^>]*href="([^"]+)"/i);
  if (!dm) throw new Error('MediaFire: download link not found. File mungkin private atau dihapus.');
  const dlUrl = dm[1].replace(/&amp;/g, '&');
  const dlHost = parseImportUrl(dlUrl).hostname.toLowerCase();
  if (dlHost !== 'mediafire.com' && !dlHost.endsWith('.mediafire.com')) {
    throw new Error('MediaFire: download link tidak valid.');
  }
  const r = await safeGet(dlUrl, { responseType: 'stream', headers: { 'User-Agent': UA } });
  const total = parseInt(r.headers['content-length'] || '0', 10);
  await streamToFile(r.data, destPath, total, onProgress);
}

// ─── Direct URL ─────────────────────────────────────────────────────────────

async function downloadDirect(url, destPath, onProgress) {
  const r = await safeGet(url, { responseType: 'stream' });
  if ((r.headers['content-type'] || '').toLowerCase().includes('text/html')) {
    r.data.destroy();
    throw new Error('URL mengembalikan halaman HTML, bukan file video.');
  }
  const total = parseInt(r.headers['content-length'] || '0', 10);
  await streamToFile(r.data, destPath, total, onProgress);
}

// ─── Helpers ────────────────────────────────────────────────────────────────

function streamToFile(readable, destPath, totalBytes, onProgress) {
  const cap = maxDownloadBytes();
  if (totalBytes > 0 && totalBytes > cap) {
    if (typeof readable.destroy === 'function') readable.destroy();
    return Promise.reject(new Error(
      'Import dibatalkan: file lebih besar dari sisa disk yang aman. ' +
      'Ukuran file ~' + diskCheck.fmtBytes(totalBytes) +
      ', batas aman ' + diskCheck.fmtBytes(cap) + '.'
    ));
  }
  return new Promise((resolve, reject) => {
    const writer = fs.createWriteStream(destPath);
    let downloaded = 0;
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      if (typeof readable.destroy === 'function') readable.destroy();
      writer.destroy();
      reject(err);
    };
    readable.on('data', (chunk) => {
      downloaded += chunk.length;
      if (downloaded > cap) {
        fail(new Error(
          'Import dibatalkan: download melebihi sisa disk yang aman (' +
          diskCheck.fmtBytes(cap) + '). File parsial dihapus.'
        ));
        return;
      }
      if (onProgress) {
        const pct = totalBytes > 0 ? Math.min(100, Math.round((downloaded / totalBytes) * 100)) : null;
        onProgress({ downloaded, total: totalBytes, percent: pct });
      }
    });
    readable.pipe(writer);
    writer.on('finish', () => { if (!settled) { settled = true; resolve(); } });
    writer.on('error', fail);
    readable.on('error', fail);
  });
}

// Force a video extension: imported files are later served back to the
// browser, so an .html/.svg payload must never keep its extension.
function ensureVideoFilename(filename, fallbackBase) {
  const safe = String(filename || '').replace(/[^a-zA-Z0-9._-]/g, '_');
  const ext = path.extname(safe).toLowerCase();
  if (VIDEO_EXTS.includes(ext)) return safe;
  const base = ext ? safe.slice(0, -ext.length) : safe;
  return (base || fallbackBase) + '.mp4';
}

// ─── Public API ─────────────────────────────────────────────────────────────

function getProgress(jobId) {
  const j = jobs.get(jobId);
  return j ? j.progress : null;
}

function isRunning(jobId) { return jobs.has(jobId); }

async function start(rawUrl, title, folderId = null) {
  const url = parseImportUrl(rawUrl).toString();
  const source = detectSource(url);
  const jobId = `dl_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

  // Fail fast on a nearly-full disk before creating any state.
  maxDownloadBytes();

  // Determine filename. Validated before any DB row exists, so bad input
  // is reported to the caller instead of becoming a stuck download.
  let filename = null;
  if (source === 'gdrive') {
    const fid = extractGDriveFileId(url);
    if (!fid) throw new Error('Invalid Google Drive URL');
    filename = await fetchGDriveFilename(fid) || `gdrive_${fid}.mp4`;
  } else if (source === 'mega') {
    filename = `mega_${Date.now()}.mp4`; // will be updated after loadAttributes
  } else if (source === 'mediafire') {
    if (!extractMediaFireKey(url)) throw new Error('Invalid MediaFire URL');
    filename = `mediafire_${Date.now()}.mp4`;
  } else {
    const urlPath = new URL(url).pathname;
    const base = path.basename(decodeURIComponent(urlPath));
    const ext = path.extname(base).toLowerCase();
    if (ext && !VIDEO_EXTS.includes(ext)) {
      throw new Error(`Format file tidak didukung (${ext}). Gunakan link video langsung.`);
    }
    filename = base || `download_${Date.now()}.mp4`;
  }
  filename = ensureVideoFilename(filename, `download_${Date.now()}`);

  const destFilename = `${Date.now()}_${filename}`;
  const destPath = path.join(uploadDir, destFilename);

  const progress = { percent: null, downloaded: 0, total: 0, status: 'downloading', error: null };
  jobs.set(jobId, { progress });

  // Insert DB row immediately so user sees it in the list.
  const videoTitle = (title || filename).trim();
  const insert = db.prepare(`INSERT INTO videos (title, filename, size_bytes, status, folder_id)
    VALUES (?, ?, 0, 'downloading', ?)`)
    .run(videoTitle, destFilename, folderId ? Number(folderId) : null);
  const videoId = insert.lastInsertRowid;

  // Run download in background.
  (async () => {
    try {
      const onProgress = (p) => {
        progress.downloaded = p.downloaded;
        progress.total = p.total;
        progress.percent = p.percent;
      };

      if (source === 'gdrive') {
        await downloadGDrive(extractGDriveFileId(url), destPath, onProgress);
      } else if (source === 'mega') {
        await downloadMega(url, destPath, onProgress);
      } else if (source === 'mediafire') {
        const key = extractMediaFireKey(url);
        if (!key) throw new Error('Invalid MediaFire URL');
        await downloadMediaFire(key, destPath, onProgress);
      } else {
        await downloadDirect(url, destPath, onProgress);
      }

      // Verify the payload really is a video before calling it uploaded —
      // an HTML error page or truncated file must not enter the library.
      const stats = fs.statSync(destPath);
      const info = videoProbe.probeVideoInfo(destPath);
      if (!info.width || !info.duration) {
        throw new Error('File hasil download bukan video yang valid.');
      }
      // Same readiness check as upload: compliant files are ready as-is.
      const autoReady = info.videoCodec === 'h264' &&
        (!info.audioCodec || info.audioCodec === 'aac') &&
        info.gopSeconds != null && info.gopSeconds <= 2.5;
      db.prepare(`UPDATE videos
        SET size_bytes=?, status=?, duration_seconds=?,
            src_width=?, src_height=?, src_fps=?, has_audio=?,
            gop_seconds=?, video_bitrate_kbps=?, video_codec=?, audio_codec=?
        WHERE id=?`)
        .run(stats.size, autoReady ? 'ready' : 'uploaded', info.duration,
          info.width, info.height, info.fps,
          info.audioCodec ? 1 : 0, info.gopSeconds, info.videoBitrateKbps,
          info.videoCodec, info.audioCodec, videoId);
      try {
        const thumb = videoProbe.generateThumbnail(destPath, videoId);
        if (thumb) db.prepare('UPDATE videos SET thumbnail=? WHERE id=?').run(thumb, videoId);
      } catch (_) {}
      progress.status = 'done';
      progress.percent = 100;
    } catch (err) {
      progress.status = 'error';
      progress.error = err.message;
      db.prepare(`UPDATE videos SET status='error', last_error=? WHERE id=?`)
        .run(err.message, videoId);
      // Cleanup partial file.
      if (fs.existsSync(destPath)) try { fs.unlinkSync(destPath); } catch (_) {}
    } finally {
      // Keep job in map for 30s so client can read final status, then cleanup.
      setTimeout(() => jobs.delete(jobId), 30000);
    }
  })();

  return { jobId, videoId, source };
}

function reconcileOnBoot() {
  // Any video stuck in 'downloading' from a previous run is stale.
  db.prepare(`UPDATE videos SET status='error',
    last_error='download interrupted by server restart'
    WHERE status='downloading'`).run();
}

async function downloadFileToDir(rawUrl, targetDir, defaultExt = '.bin') {
  const url = parseImportUrl(rawUrl).toString();
  maxDownloadBytes();
  if (!fs.existsSync(targetDir)) fs.mkdirSync(targetDir, { recursive: true });
  const source = detectSource(url);
  let filename = null;
  if (source === 'gdrive') {
    const fid = extractGDriveFileId(url);
    if (!fid) throw new Error('Invalid Google Drive URL');
    filename = await fetchGDriveFilename(fid) || `gdrive_${fid}${defaultExt}`;
  } else if (source === 'mega') {
    filename = `mega_${Date.now()}${defaultExt}`;
  } else if (source === 'mediafire') {
    if (!extractMediaFireKey(url)) throw new Error('Invalid MediaFire URL');
    filename = `mediafire_${Date.now()}${defaultExt}`;
  } else {
    const urlPath = new URL(url).pathname;
    filename = path.basename(decodeURIComponent(urlPath)) || `download_${Date.now()}${defaultExt}`;
  }
  if (!path.extname(filename) && defaultExt) {
    filename += defaultExt;
  }
  const safe = filename.replace(/[^a-zA-Z0-9._-]/g, '_');
  const destFilename = `${Date.now()}_${safe}`;
  const destPath = path.join(targetDir, destFilename);

  try {
    if (source === 'gdrive') {
      await downloadGDrive(extractGDriveFileId(url), destPath);
    } else if (source === 'mega') {
      await downloadMega(url, destPath);
    } else if (source === 'mediafire') {
      const key = extractMediaFireKey(url);
      if (!key) throw new Error('Invalid MediaFire URL');
      await downloadMediaFire(key, destPath);
    } else {
      await downloadDirect(url, destPath);
    }
    const stats = fs.statSync(destPath);
    const title = path.parse(filename).name || filename;
    return { filename, destFilename, destPath, size: stats.size, title };
  } catch (err) {
    if (fs.existsSync(destPath)) try { fs.unlinkSync(destPath); } catch (_) {}
    throw err;
  }
}

module.exports = { start, downloadFileToDir, getProgress, isRunning, detectSource, reconcileOnBoot };
