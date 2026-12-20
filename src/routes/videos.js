const express = require('express');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const { db } = require('../db');
const videoProbe = require('../videoProbe');
const mediaProbe = require('../mediaProbe');
const downloader = require('../downloader');
const chunkUpload = require('../chunkUpload');
const youtubeManager = require('../youtubeManager');
const youtubeUploader = require('../youtubeUploader');
const diskCheck = require('../diskCheck');
const { safeRedirectPath, parsePathId, guardNumericParams } = require('../inputUtils');
const { displayId, normalizeRow } = require('../exactId');
const { annotateUsage } = require('../usageCounts');
const assetGuard = require('../assetGuard');
const { validatePostedFields } = require('../postedFields');

const router = express.Router();
// Path ids digit-only: /videos/1e3/delete must not delete video
// 1000 via Number()/SQLite affinity (chunkIndex is 0-based).
guardNumericParams(router, ['id', 'chunkIndex'], {
  back: '/videos', label: 'Video', allowZero: ['chunkIndex'],
});
// Express 4 does not catch async handler rejections: a DB throw
// would hang the request instead of reaching the 500 error handler.
const asyncHandler = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const uploadDir = path.join(__dirname, '..', '..', 'public', 'uploads');
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, uploadDir),
  filename: (_req, file, cb) => {
    try { cb(null, assetGuard.reserveUniqueFilename(uploadDir, file.originalname)); }
    catch (e) { cb(e); }
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 5 * 1024 * 1024 * 1024 }, // 5 GB
  fileFilter: (_req, file, cb) => {
    if (!/\.(mp4|mkv|mov|flv|ts|webm)$/i.test(file.originalname)) {
      return cb(new Error('Unsupported video format'));
    }
    cb(null, true);
  },
});

router.get('/', asyncHandler(async (req, res) => {
  // No YouTube validation here: the assets page must never block on a
  // per-channel API timeout. Modal shows last known validation state;
  // the upload action itself re-validates the chosen channel, and the
  // YouTube page / its explicit button refresh validation.
  const folderId = parsePathId(req.query.folder);
  const page = Math.max(1, Number(req.query.page) || 1);
  const perPage = 20;
  const offset = (page - 1) * perPage;

  const folders = db.prepare(`
    SELECT f.*, (SELECT COUNT(*) FROM videos v WHERE v.folder_id = f.id) AS video_count
    FROM folders f WHERE f.type = 'video' ORDER BY f.name ASC
  `).all();
  // Count videos without a folder.
  const unfolderedCount = db.prepare('SELECT COUNT(*) AS c FROM videos WHERE folder_id IS NULL').get().c;

  const allVideosCount = db.prepare('SELECT COUNT(*) AS c FROM videos').get().c;

  let videos;
  let totalCount;
  if (folderId) {
    totalCount = db.prepare('SELECT COUNT(*) AS c FROM videos WHERE folder_id=?').get(folderId).c;
    videos = db.prepare(
      'SELECT * FROM videos WHERE folder_id=? ORDER BY created_at DESC LIMIT ? OFFSET ?'
    ).safeIntegers(true).all(folderId, perPage, offset).map(normalizeRow);
  } else {
    // Di root (Beranda Video): hanya tampilkan video yang belum dimasukkan ke folder (unfiled)
    totalCount = db.prepare('SELECT COUNT(*) AS c FROM videos WHERE folder_id IS NULL').get().c;
    videos = db.prepare(
      'SELECT * FROM videos WHERE folder_id IS NULL ORDER BY created_at DESC LIMIT ? OFFSET ?'
    ).safeIntegers(true).all(perPage, offset).map(normalizeRow);
  }

  const currentFolder = folderId ? db.prepare('SELECT * FROM folders WHERE id=? AND type=?').get(folderId, 'video') : null;
  const totalPages = Math.max(1, Math.ceil(totalCount / perPage));

  // Annotate each video with its latest YouTube upload state (if any).
  // Active in-memory job overrides DB (for live progress).
  const activeJobs = youtubeUploader.listJobs();
  const activeByVideoId = new Map();
  activeJobs.forEach((j) => {
    if (j.status === 'pending' || j.status === 'uploading') {
      activeByVideoId.set(String(j.videoId), j);
    }
  });

  videos.forEach((v) => {
    const active = activeByVideoId.get(String(displayId(v.id)));
    if (active) {
      v.youtube_status = active.status;
      v.youtube_percent = active.percent;
      v.youtube_job_id = active.jobId;
      v.youtube_upload_id = active.uploadId;
      v.youtube_video_id = null;
    } else {
      const last = youtubeUploader.getLatestUploadForVideo(v.id);
      if (last) {
        v.youtube_status = last.status;
        v.youtube_percent = last.percent;
        v.youtube_upload_id = last.id;
        v.youtube_video_id = last.youtube_video_id;
        // last_error holds the failure for status='error' and the
        // applied-privacy/channel warning for status='done'; surface
        // both on the video row itself, not only in the modal.
        v.youtube_last_error = last.status === 'error' ? last.last_error : null;
        v.youtube_warning = last.status === 'done' ? last.last_error : null;
        // Interrupted with a stored resumable session -> "Lanjutkan"
        // resumes the same session instead of re-uploading from zero.
        v.youtube_resumable = last.status === 'error' && !!last.has_resumable_session;
        v.youtube_interrupted = last.status === 'error' && !v.youtube_resumable;
      }
    }
  });

  annotateUsage('video', videos);
  // Client ids exact (round 20 minor 2): an int64 video id
  // reaches the upload/resume buttons as a decimal string,
  // never a rounded Number naming another video.
  for (const v of videos) {
    v.id = displayId(v.id);
    if (v.folder_id != null) v.folder_id = displayId(v.folder_id);
  }
  const youtubeStatus = youtubeManager.getStatus();
  const youtubeConnected = youtubeStatus.connected;
  const youtubeAccounts = youtubeManager.getAccounts();
  let youtubeTemplates = [];
  try {
    youtubeTemplates = db.prepare('SELECT * FROM youtube_templates ORDER BY id DESC')
      .safeIntegers(true).all().map((t) => {
        normalizeRow(t);
        t.id = displayId(t.id);
        return t;
      });
  } catch (_) {}

  // Annotate each video with stream-readiness assessment for UI badges.
  videos.forEach((v) => {
    if (v.status === 'ready') {
      v._readiness = { level: 'ready', reasons: ['stream-ready'] };
    } else if (v.status === 'uploaded' || v.status === 'error' || v.status === 'unverified') {
      // Error rows carry their reason so the badge tooltip explains the
      // rejection (e.g. fake file) instead of a bare 'error'.
      v._readiness = videoProbe.assessStreamReadiness(v);
    } else {
      v._readiness = null;
    }
  });

  let audioCount = 0; try { audioCount = db.prepare("SELECT COUNT(*) AS c FROM audio_tracks").get().c; } catch(_) {}
  let imageCount = 0; try { imageCount = db.prepare('SELECT COUNT(*) AS c FROM images').get().c; } catch(_) {}

  res.render('videos', {
    imageCount,
    audioCount,
    allVideosCount, videos, folders, currentFolder, unfolderedCount,
    folderFilter: req.query.folder || '',
    page, perPage, totalPages, totalCount,
    youtubeConnected,
    youtubeAccounts,
    youtubeTemplates,
    error: req.query.error || null,
    notice: req.query.notice || null,
  });
}));


// Background content validation + probe + thumbnail for a freshly stored
// video lives in downloader.probeUploadedVideo (shared with URL import
// and queue-full re-probe): fake files -> error + removed, queue-full ->
// 'unverified' + automatic re-probe, never ready/picker before verified.
const probeUploadedVideo = downloader.probeUploadedVideo;

router.post('/upload', (req, res) => {
  // Pre-check disk before letting multer drain the request body to disk.
  // Trust content-length as a hint; final safety is multer's onError.
  const cl = Number(req.headers['content-length']) || 0;
  if (cl > 0) {
    try { diskCheck.ensureSpace(cl, 'Upload'); }
    catch (e) {
      return res.redirect('/videos?error=' + encodeURIComponent(e.message));
    }
  }
  upload.single('video')(req, res, (err) => {
    if (err) return res.redirect('/videos?error=' + encodeURIComponent(err.message));
    // Known-field check after multer (body is empty before it):
    // junk/ghost fields reject the upload and remove the file.
    const postedUp = validatePostedFields(db, req.body || {}, { req, folderType: 'video' });
    if (postedUp.error) {
      if (req.file) { try { fs.unlinkSync(path.join(uploadDir, req.file.filename)); } catch (_) {} }
      return res.redirect('/videos?error=' + encodeURIComponent(postedUp.error));
    }
    if (!req.file) return res.redirect('/videos?error=No+file+uploaded');
    const folder = assetGuard.resolveFolder(db, req.body.folder_id, 'video');
    if (folder.error) {
      try { fs.unlinkSync(path.join(uploadDir, req.file.filename)); } catch (_) {}
      return res.redirect('/videos?error=' + encodeURIComponent(folder.error));
    }
    const folderId = folder.folderId;
    const rawTitle = assetGuard.nonEmptyTitle(req.body.title, req.file.originalname);
    const title = uniqueTitle(rawTitle);
    // Insert row immediately — don't block on ffprobe.
    const result = db.prepare(`INSERT INTO videos
      (title, filename, size_bytes, status, folder_id)
      VALUES (?, ?, ?, 'unverified', ?)`)
      .run(title, req.file.filename, req.file.size, folderId);
    const videoId = result.lastInsertRowid;
    const uploadedPath = path.join(uploadDir, req.file.filename);
    probeUploadedVideo(videoId, uploadedPath);
    const back = folderId ? '/videos?folder=' + folderId + '&notice=Upload+selesai.+Video+dicek+otomatis%3A+yang+sesuai+langsung+ready.' : '/videos?notice=Upload+selesai.+Video+dicek+otomatis%3A+yang+sesuai+langsung+ready.';
    res.redirect(back);
  });
});

// Ensure the title is unique by appending " (2)", " (3)", ... if needed.
function uniqueTitle(base) {
  const exists = (t) => db.prepare('SELECT 1 FROM videos WHERE title=?').get(t);
  if (!exists(base)) return base;
  // Strip any existing " (N)" suffix so we don't append on top of one.
  const stripped = base.replace(/\s*\(\d+\)\s*$/, '');
  for (let i = 2; i < 1000; i++) {
    const candidate = `${stripped} (${i})`;
    if (!exists(candidate)) return candidate;
  }
  return `${stripped} (${Date.now()})`;
}

// --- Chunked upload API (JSON) ---

// Pre-flight disk check — used by the client to warn user BEFORE upload
// starts (before chunked/init is called). Avoids initializing a session
// that will fail at finalize time.
router.get('/disk-check', (req, res) => {
  const bytes = Number(req.query.bytes) || 0;
  const result = diskCheck.checkSpace(bytes);
  res.json(result);
});

// Initialize chunked upload session.
router.post('/chunked/init', express.json(), (req, res) => {
  const postedInit = validatePostedFields(db, req.body || {}, { req, folderType: 'video' });
  if (postedInit.error) return res.status(400).json({ error: postedInit.error });
  const { filename, fileSize } = req.body || {};
  if (!filename || !fileSize) {
    return res.status(400).json({ error: 'filename and fileSize required' });
  }
  if (typeof filename !== 'string' || !/\.(mp4|mkv|mov|flv|ts|webm)$/i.test(filename)) {
    return res.status(400).json({ error: 'Unsupported video format' });
  }
  // Integer only: a fractional fileSize must be a 400 here, not an
  // uncaught throw from initSession turning into a 500.
  if (typeof fileSize !== 'number' || !Number.isInteger(fileSize) || fileSize <= 0 || fileSize > 5 * 1024 * 1024 * 1024) {
    return res.status(400).json({ error: 'Ukuran file tidak valid atau melebihi batas 5 GB' });
  }
  // Disk check: chunks accumulate to fileSize, then merge briefly doubles it
  // until cleanup. Reserve 1.1× for safety.
  try { diskCheck.ensureSpace(Number(fileSize) * 1.1, 'Upload'); }
  catch (e) { return res.status(507).json({ error: e.message }); }
  try {
    const session = chunkUpload.initSession(filename, Number(fileSize));
    res.json(session);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Get session status (for resume).
router.get('/chunked/:uploadId/status', (req, res) => {
  const session = chunkUpload.getSession(req.params.uploadId);
  if (!session) return res.status(404).json({ error: 'Session not found' });
  res.json(session);
});

// Upload a single chunk (raw binary body).
// Reads body up to CHUNK_SIZE to avoid memory bombs from malformed
// clients sending unbounded data; saveChunk then validates the exact
// expected size for this index (last chunk may be smaller).
router.put('/chunked/:uploadId/:chunkIndex', (req, res) => {
  const postedChunk = validatePostedFields(db, {}, { req, folderType: 'video' });
  if (postedChunk.error) return res.status(400).json({ error: postedChunk.error });
  const uploadId = req.params.uploadId;
  const chunkIndex = Number(req.params.chunkIndex);
  const MAX_BYTES = chunkUpload.CHUNK_SIZE;
  const chunks = [];
  let total = 0;
  let aborted = false;

  req.on('data', (chunk) => {
    if (aborted) return;
    total += chunk.length;
    if (total > MAX_BYTES) {
      aborted = true;
      res.status(413).json({ error: 'Chunk too large' });
      req.destroy();
      return;
    }
    chunks.push(chunk);
  });
  req.on('end', () => {
    if (aborted) return;
    try {
      const data = Buffer.concat(chunks, total);
      const result = chunkUpload.saveChunk(uploadId, chunkIndex, data);
      res.json(result);
    } catch (e) {
      res.status(400).json({ error: e.message });
    }
  });
  req.on('error', (e) => {
    if (!aborted) res.status(500).json({ error: e.message });
  });
});

// Finalize: merge chunks, create video record.
router.post('/chunked/:uploadId/finalize', express.json(), (req, res) => {
  const postedFin = validatePostedFields(db, req.body || {}, { req, folderType: 'video' });
  if (postedFin.error) return res.status(400).json({ error: postedFin.error });
  const uploadId = req.params.uploadId;
  const title = (req.body.title || '').trim();
  const folder = assetGuard.resolveFolder(db, req.body.folder_id, 'video');
  if (folder.error) return res.status(400).json({ error: folder.error });
  const folderId = folder.folderId;
  let merged = null;
  try {
    merged = chunkUpload.finalize(uploadId);
    const { filename, filePath, fileSize } = merged;
    const rawTitle = assetGuard.nonEmptyTitle(title, filename);
    const finalTitle = uniqueTitle(rawTitle);
    // Insert row immediately — probe in background.
    const result = db.prepare(`INSERT INTO videos
      (title, filename, size_bytes, status, folder_id)
      VALUES (?, ?, ?, 'unverified', ?)`)
      .run(finalTitle, filename, fileSize, folderId);
    const videoId = result.lastInsertRowid;
    // Chunks are only discarded once the row exists. If anything above
    // failed, the complete chunk set survives and finalize can be
    // retried from the resume banner without re-uploading.
    chunkUpload.cleanup(uploadId);
    probeUploadedVideo(videoId, filePath);
    res.json({ ok: true, videoId, title: finalTitle });
  } catch (e) {
    // Remove the merged file so a failed finalize leaves no orphan;
    // chunks stay for resume (see above).
    if (merged) try { fs.unlinkSync(merged.filePath); } catch (_) {}
    res.status(400).json({ error: e.message });
  }
});

// Cancel/abort chunked upload.
router.delete('/chunked/:uploadId', (req, res) => {
  chunkUpload.cleanup(req.params.uploadId);
  res.json({ ok: true });
});

// Lightweight status endpoint (duration + readiness for UI polling).
router.get('/:id/status', (req, res) => {
  const id = Number(req.params.id);
  const video = db.prepare(`SELECT id, title, status, last_error, duration_seconds,
    src_width, src_height, src_fps, video_codec, audio_codec, gop_seconds
    FROM videos WHERE id=?`).get(id);
  if (!video) return res.status(404).json({ error: 'not_found' });
  res.json({
    id: video.id,
    title: video.title,
    status: video.status,
    last_error: video.last_error,
    duration: video.duration_seconds,
    src_width: video.src_width,
    src_height: video.src_height,
    src_fps: video.src_fps,
    readiness: video.status === 'ready'
      ? { level: 'ready', reasons: ['stream-ready'] }
      : videoProbe.assessStreamReadiness(video),
  });
});

// Import video from URL (Google Drive, direct link).
async function handleVideoUrlImport(req, res) {
  const { url, title, folder_id } = req.body;
  const postedImport = validatePostedFields(db, req.body || {}, { req, folderType: 'video' });
  if (postedImport.error) {
    if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
      return res.status(400).json({ ok: false, error: postedImport.error });
    }
    return res.redirect('/videos?error=' + encodeURIComponent(postedImport.error));
  }
  const folder = assetGuard.resolveFolder(db, folder_id, 'video');
  if (folder.error) {
    return res.redirect('/videos?error=' + encodeURIComponent(folder.error));
  }
  const folderId = folder.folderId;
  const backBase = folderId ? '/videos?folder=' + folderId : '/videos';
  const sep = backBase.includes('?') ? '&' : '?';
  const wantsJson = req.xhr || (req.headers.accept && req.headers.accept.includes('json'));
  if (!url || !url.trim()) {
    if (wantsJson) return res.status(400).json({ ok: false, error: 'URL is required' });
    return res.redirect(backBase + sep + 'error=URL+is+required');
  }
  // Await start(): URL validation and filename resolution happen there,
  // and their errors must reach the user — not become an unhandled
  // rejection that takes the whole process down.
  try {
    const { jobId } = await downloader.start(url.trim(), title, folderId);
    if (wantsJson) {
      return res.json({
        ok: true, jobId,
        progressUrl: '/videos/download/' + jobId + '/progress',
        cancelUrl: '/videos/download/' + jobId + '/cancel',
      });
    }
    res.redirect(backBase + sep + 'notice=Download+started+in+background');
  } catch (e) {
    if (wantsJson) return res.status(400).json({ ok: false, error: e.message });
    res.redirect(backBase + sep + 'error=' + encodeURIComponent(e.message));
  }
}

router.post('/import-url', handleVideoUrlImport);
router.post('/url', handleVideoUrlImport);

// Download progress for import jobs.
router.get('/download/:jobId/progress', (req, res) => {
  const progress = downloader.getProgress(req.params.jobId, 'video');
  if (!progress) return res.json({ status: 'unknown', percent: null });
  res.json(progress);
});

router.post('/download/:jobId/cancel', (req, res) => {
  res.json({ ok: downloader.cancel(req.params.jobId, 'video') });
});

router.post('/:id/delete', (req, res) => {
  const back = safeRedirectPath(req.body.back, '/videos');
  const postedDel = validatePostedFields(db, req.body || {}, { req, folderType: 'video' });
  if (postedDel.error) {
    return res.redirect(back + (back.includes('?') ? '&' : '?') + 'error=' + encodeURIComponent(postedDel.error));
  }
  const video = db.prepare('SELECT * FROM videos WHERE id=?').get(req.params.id);
  if (!video) return res.redirect(back + (back.includes('?') ? '&' : '?') + 'error=Video+not+found');
  const inUse = assetGuard.runningStreamCountForVideo(db, video.id);
  if (inUse > 0) {
    return res.redirect(back + (back.includes('?') ? '&' : '?') + 'error=Video+is+used+by+a+running+stream');
  }
  downloader.cancelVideoReprobe(video.id);
  db.prepare('DELETE FROM streams WHERE video_id=?').run(video.id);
  db.prepare('DELETE FROM playlist_items WHERE video_id=?').run(video.id);
  db.prepare('DELETE FROM videos WHERE id=?').run(video.id);
  const p = path.join(uploadDir, video.filename);
  if (fs.existsSync(p)) try { fs.unlinkSync(p); } catch (_) {}
  // Cleanup thumbnail too.
  if (video.thumbnail) {
    const thumbPath = path.join(uploadDir, 'thumbs', video.thumbnail);
    if (fs.existsSync(thumbPath)) try { fs.unlinkSync(thumbPath); } catch (_) {}
  }
  res.redirect(back + (back.includes('?') ? '&' : '?') + 'notice=Video+deleted');
});

// --- Folder management ---

router.post('/folders/create', (req, res) => {
  const redirect = safeRedirectPath(req.body.redirect || req.query.redirect, '/videos');
  const postedCreate = validatePostedFields(db, req.body || {},
    { req, folderType: 'video' });
  if (postedCreate.error) {
    if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
      return res.status(400).json({ ok: false, error: postedCreate.error });
    }
    return res.redirect(redirect + (redirect.includes('?') ? '&' : '?') + 'error=' + encodeURIComponent(postedCreate.error));
  }
  const created = assetGuard.createFolder(db, req.body.name, req.body.type || 'video');
  if (created.error) {
    if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
      return res.status(400).json({ ok: false, error: created.error });
    }
    return res.redirect(redirect + (redirect.includes('?') ? '&' : '?') + 'error=' + encodeURIComponent(created.error));
  }
  if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
    return res.json({ ok: true, id: created.id, name: created.name });
  }
  res.redirect(redirect + (redirect.includes('?') ? '&' : '?') + 'notice=Folder+created');
});

router.post('/folders/:id/rename', (req, res) => {
  const { name } = req.body;
  const redirect = safeRedirectPath(req.body.redirect || req.query.redirect, '/videos');
  const postedRename = validatePostedFields(db, req.body || {}, { req, folderType: 'video' });
  if (postedRename.error) {
    return res.redirect(redirect + (redirect.includes('?') ? '&' : '?') + 'error=' + encodeURIComponent(postedRename.error));
  }
  if (!name || !name.trim()) return res.redirect(redirect + (redirect.includes('?') ? '&' : '?') + 'error=Name+is+required');
  // Folder target must be a VIDEO folder: an audio/image folder id
  // posted here is "not found", never renamed across types.
  const folder = db.prepare("SELECT * FROM folders WHERE id=? AND type='video'").get(Number(req.params.id));
  if (!folder) return res.redirect(redirect + (redirect.includes('?') ? '&' : '?') + 'error=Folder+not+found');
  if (assetGuard.folderNameTaken(db, name, folder.type, folder.id)) {
    return res.redirect(redirect + (redirect.includes('?') ? '&' : '?') + 'error=' + encodeURIComponent('Folder dengan nama itu sudah ada'));
  }
  db.prepare("UPDATE folders SET name=? WHERE id=? AND type='video'").run(name.trim(), folder.id);
  const delim = redirect.includes('?') ? '&' : '?';
  res.redirect(redirect + delim + 'folder=' + req.params.id + '&notice=Folder+renamed');
});

router.post('/folders/:id/delete', (req, res) => {
  const folderId = Number(req.params.id);
  const redirect = safeRedirectPath(req.body.redirect || req.query.redirect, '/videos');
  const postedDel = validatePostedFields(db, req.body || {}, { req, folderType: 'video' });
  if (postedDel.error) {
    return res.redirect(redirect + (redirect.includes('?') ? '&' : '?') + 'error=' + encodeURIComponent(postedDel.error));
  }
  // Cleanup path for quarantined folders: a folder whose stored type
  // is outside the whitelist ('banana', 'unknown' from ambiguous
  // legacy contents, ''/NULL) is rejected by rename and by the
  // audio/image delete endpoints, so THIS endpoint also deletes it
  // (contents unfiled, never deleted). Known types stay strict: an
  // audio/image folder id posted here is still "not found", never
  // deleted across types — only its own endpoint deletes it.
  const folder = db.prepare(
    "SELECT id FROM folders WHERE id=? AND (type='video' OR type IS NULL OR type='' OR type NOT IN ('video','audio','image'))"
  ).get(folderId);
  if (!folder) {
    return res.redirect(redirect + (redirect.includes('?') ? '&' : '?') + 'error=Folder+not+found');
  }
  // Move assets back to unfiled (don't delete them).
  db.prepare('UPDATE videos SET folder_id=NULL WHERE folder_id=?').run(folderId);
  db.prepare('UPDATE audio_tracks SET folder_id=NULL WHERE folder_id=?').run(folderId);
  try { db.prepare('UPDATE images SET folder_id=NULL WHERE folder_id=?').run(folderId); } catch (_) {}
  db.prepare(
    "DELETE FROM folders WHERE id=? AND (type='video' OR type IS NULL OR type='' OR type NOT IN ('video','audio','image'))"
  ).run(folderId);
  res.redirect(redirect + (redirect.includes('?') ? '&' : '?') + 'notice=Folder+deleted');
});

// Bulk: delete all videos in a folder.
router.post('/folders/:id/delete-videos', (req, res) => {
  const postedDel = validatePostedFields(db, req.body || {}, { req, folderType: 'video' });
  if (postedDel.error) {
    return res.redirect('/videos?error=' + encodeURIComponent(postedDel.error));
  }
  const folderId = Number(req.params.id);
  const folder = db.prepare("SELECT id FROM folders WHERE id=? AND type='video'").get(folderId);
  if (!folder) return res.redirect('/videos?error=Folder+not+found');
  const videos = db.prepare('SELECT * FROM videos WHERE folder_id=?').all(folderId);
  let deleted = 0;
  let skipped = 0;
  for (const video of videos) {
    // Skip if currently streaming (langsung atau lewat playlist/muxing).
    const inUse = assetGuard.runningStreamCountForVideo(db, video.id);
    if (inUse > 0) { skipped++; continue; }
    downloader.cancelVideoReprobe(video.id);
    db.prepare('DELETE FROM streams WHERE video_id=?').run(video.id);
    db.prepare('DELETE FROM playlist_items WHERE video_id=?').run(video.id);
    db.prepare('DELETE FROM videos WHERE id=?').run(video.id);
    const p = path.join(uploadDir, video.filename);
    if (fs.existsSync(p)) try { fs.unlinkSync(p); } catch (_) {}
    // Cleanup thumbnail too.
    if (video.thumbnail) {
      const thumbPath = path.join(uploadDir, 'thumbs', video.thumbnail);
      if (fs.existsSync(thumbPath)) try { fs.unlinkSync(thumbPath); } catch (_) {}
    }
    deleted++;
  }
  const msg = `Deleted ${deleted} video${deleted !== 1 ? 's' : ''}` +
    (skipped > 0 ? ` (${skipped} skipped — in use)` : '');
  res.redirect('/videos?folder=' + folderId + '&notice=' + encodeURIComponent(msg));
});

// Convert folder to playlist — creates a new playlist with all 'ready' videos.
router.post('/folders/:id/create-playlist', (req, res) => {
  const postedCp = validatePostedFields(db, req.body || {}, { req, folderType: 'video' });
  if (postedCp.error) {
    return res.redirect('/videos?error=' + encodeURIComponent(postedCp.error));
  }
  const folderId = Number(req.params.id);
  const folder = db.prepare('SELECT * FROM folders WHERE id=? AND type=?').get(folderId, 'video');
  if (!folder) return res.redirect('/videos?error=Folder+not+found');
  const videos = db.prepare(
    "SELECT id FROM videos WHERE folder_id=? AND status='ready' ORDER BY created_at ASC"
  ).all(folderId);
  if (videos.length === 0) {
    return res.redirect('/videos?folder=' + folderId +
      '&error=Tidak+ada+video+ready+di+folder+ini.+Video+harus+H.264%2BAAC%2C+GOP+2+detik.');
  }
  // Create playlist with folder name.
  const result = db.prepare(
    'INSERT INTO playlists (name, loop_playlist, shuffle) VALUES (?, 1, 0)'
  ).run(folder.name);
  const playlistId = result.lastInsertRowid;
  // Add all ready videos.
  const insertItem = db.prepare(
    'INSERT INTO playlist_items (playlist_id, video_id, position) VALUES (?, ?, ?)'
  );
  videos.forEach((v, idx) => insertItem.run(playlistId, v.id, idx + 1));
  res.redirect('/playlists/' + playlistId +
    '?notice=Playlist+created+with+' + videos.length + '+videos');
});

router.post('/:id/move-folder', (req, res) => {
  const videoId = Number(req.params.id);
  const wantsJson = req.xhr || (req.headers.accept && req.headers.accept.includes('application/json'));
  const postedMove = validatePostedFields(db, req.body || {}, { req, folderType: 'video' });
  if (postedMove.error) {
    if (wantsJson) return res.status(400).json({ ok: false, error: postedMove.error });
    const backErr = safeRedirectPath(req.body.back, '/videos');
    return res.redirect(backErr + (backErr.includes('?') ? '&' : '?') + 'error=' + encodeURIComponent(postedMove.error));
  }
  const folder = assetGuard.resolveFolder(db, req.body.folder_id, 'video');
  if (folder.error) {
    if (wantsJson) return res.status(400).json({ ok: false, error: folder.error });
    const backErr = safeRedirectPath(req.body.back, '/videos');
    return res.redirect(backErr + (backErr.includes('?') ? '&' : '?') + 'error=' + encodeURIComponent(folder.error));
  }
  const folderId = folder.folderId;
  const info = db.prepare('UPDATE videos SET folder_id=? WHERE id=?').run(folderId, videoId);
  if (info.changes === 0) {
    if (wantsJson) return res.status(404).json({ ok: false, error: 'Video not found' });
    const backErr = safeRedirectPath(req.body.back, '/videos');
    return res.redirect(backErr + (backErr.includes('?') ? '&' : '?') + 'error=Video+not+found');
  }
  if (req.xhr || (req.headers.accept && req.headers.accept.includes('application/json'))) {
    return res.json({ ok: true, videoId, folderId });
  }
  const back = safeRedirectPath(req.body.back, '/videos');
  res.redirect(back + (back.includes('?') ? '&' : '?') + 'notice=Video+moved');
});

// Combined edit endpoint: rename title + optionally move folder.
router.post('/:id/edit', (req, res) => {
  const postedEdit = validatePostedFields(db, req.body || {}, { req, folderType: 'video' });
  if (postedEdit.error) {
    return res.redirect('/videos?error=' + encodeURIComponent(postedEdit.error));
  }
  const videoId = Number(req.params.id);
  const video = db.prepare('SELECT * FROM videos WHERE id=?').get(videoId);
  if (!video) return res.redirect('/videos?error=Video+not+found');
  const newTitle = (req.body.title || '').trim();
  if (!newTitle) return res.redirect('/videos?error=Title+is+required');
  const folder = assetGuard.resolveFolder(db, req.body.folder_id, 'video');
  if (folder.error) return res.redirect('/videos?error=' + encodeURIComponent(folder.error));
  const folderId = folder.folderId;
  // Check title uniqueness (only if changed).
  if (newTitle !== video.title) {
    const exists = db.prepare('SELECT 1 FROM videos WHERE title=? AND id<>?').get(newTitle, videoId);
    if (exists) return res.redirect('/videos?error=Title+already+exists');
  }
  db.prepare('UPDATE videos SET title=?, folder_id=? WHERE id=?')
    .run(newTitle, folderId, videoId);
  const back = safeRedirectPath(req.body.back, '/videos');
  res.redirect(back + (back.includes('?') ? '&' : '?') + 'notice=Video+updated');
});

router.post('/:id/regen-thumb', asyncHandler(async (req, res) => {
  const video = db.prepare('SELECT * FROM videos WHERE id=?').get(req.params.id);
  const wantsJson = req.xhr || req.headers.accept === 'application/json';
  if (!video) {
    return wantsJson
      ? res.status(404).json({ ok: false, error: 'Video not found' })
      : res.redirect('/videos?error=Video+not+found');
  }
  const videoPath = path.join(uploadDir, video.filename);
  if (!fs.existsSync(videoPath)) {
    return wantsJson
      ? res.status(404).json({ ok: false, error: 'File not found' })
      : res.redirect('/videos?error=File+not+found');
  }

  // Optional time (seconds) from body — user picked a specific frame.
  // Filled junk ('banana', '1e3', repeated) is an error, not a
  // silent fallback to the default frame.
  const postedThumb = validatePostedFields(db, req.body || {}, { req, folderType: 'video' });
  if (postedThumb.error) {
    return wantsJson
      ? res.status(400).json({ ok: false, error: postedThumb.error })
      : res.redirect('/videos?error=' + encodeURIComponent(postedThumb.error));
  }
  const rawAt = req.body.at_second;
  if (rawAt !== undefined && rawAt !== null && rawAt !== ''
      && !(typeof rawAt === 'number' && Number.isFinite(rawAt) && rawAt >= 0)
      && !(typeof rawAt === 'string' && /^(?:\d+(?:\.\d+)?|\.\d+)$/.test(rawAt.trim()))) {
    const msg = 'Waktu thumbnail tidak valid. Tidak ada yang diubah.';
    return wantsJson
      ? res.status(400).json({ ok: false, error: msg })
      : res.redirect('/videos?error=' + encodeURIComponent(msg));
  }
  const atSecond = parseFloat(rawAt);
  const opts = Number.isFinite(atSecond) && atSecond >= 0
    ? { atSecond, duration: video.duration_seconds, ...mediaProbe.INTERACTIVE }
    : { duration: video.duration_seconds, ...mediaProbe.INTERACTIVE };

  let thumb = null;
  try {
    thumb = await videoProbe.generateThumbnailAsync(videoPath, video.id, opts);
  } catch (e) {
    // Probe queue full: tell the user to retry, don't hang the request.
    return wantsJson
      ? res.status(503).json({ ok: false, error: e.message })
      : res.redirect('/videos?error=' + encodeURIComponent(e.message));
  }
  if (thumb) {
    db.prepare('UPDATE videos SET thumbnail=? WHERE id=?').run(thumb, video.id);
    if (wantsJson) {
      return res.json({ ok: true, thumbnail: thumb, atSecond: opts.atSecond ?? null });
    }
    return res.redirect('/videos?notice=Thumbnail+generated');
  }
  if (wantsJson) {
    return res.status(500).json({ ok: false, error: 'Failed to generate thumbnail' });
  }
  return res.redirect('/videos?error=Failed+to+generate+thumbnail');
}));

// -- Media serving (auth-protected) ---------------------------------------

// Sanitize title for use as a filename (ASCII only to avoid RFC 6266 issues).
function safeDownloadName(title, fallbackExt = 'mp4') {
  const clean = String(title || 'video')
    .replace(/[^\x20-\x7E]/g, '')        // strip non-ASCII
    .replace(/[\\/:*?"<>|]/g, '_')       // strip filesystem-unsafe chars
    .replace(/\s+/g, ' ')
    .trim();
  if (!/\.[a-z0-9]{2,5}$/i.test(clean)) return `${clean || 'video'}.${fallbackExt}`;
  return clean;
}

router.get('/:id/metadata', asyncHandler(async (req, res) => {
  const video = db.prepare('SELECT * FROM videos WHERE id=?').get(req.params.id);
  if (!video) return res.status(404).json({ error: 'Video not found' });
  const filePath = path.join(uploadDir, video.filename);
  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ error: 'Video file missing on disk' });
  }

  // Async through the bounded probe queue — never spawnSync in a request.
  let probeData = null;
  let gopSeconds = video.gop_seconds;
  try {
    const probe = await mediaProbe.probeMedia(filePath, mediaProbe.INTERACTIVE);
    if (probe.ok) {
      probeData = { streams: probe.streams, format: probe.format };
      const info = videoProbe.infoFromProbe(probe);
      gopSeconds = await videoProbe.measureGopSecondsAsync(filePath, mediaProbe.INTERACTIVE);
      db.prepare(`UPDATE videos SET video_codec=?, audio_codec=?, gop_seconds=?,
        duration_seconds=COALESCE(?, duration_seconds), has_audio=? WHERE id=?`)
        .run(info.videoCodec || video.video_codec,
             info.audioCodec || video.audio_codec,
             gopSeconds, info.duration, info.audioCodec ? 1 : 0, video.id);
      video.video_codec = info.videoCodec || video.video_codec;
      video.audio_codec = info.audioCodec || video.audio_codec;
      video.gop_seconds = gopSeconds;
      // A legacy short clip that is actually compliant becomes ready
      // once probed here (badge and stream picker agree afterwards).
      if (video.status === 'unverified') {
        // Metadata probe alone never verifies/promotes: the full
        // validation pipeline (re-probe) decides ready vs error.
        downloader.scheduleVideoReprobe(video.id, 0);
      } else if (video.status === 'uploaded'
        && videoProbe.isAutoReady({ ...info, gopSeconds })) {
        db.prepare("UPDATE videos SET status='ready' WHERE id=? AND status='uploaded'")
          .run(video.id);
        video.status = 'ready';
      }
    }
  } catch (e) {
    if (e && (e.code === 'QUEUE_FULL' || e.code === 'QUEUE_TIMEOUT')) {
      return res.status(503).json({ error: e.message });
    }
    /* other probe failures: return cached row only */
  }

  res.json({ video, probe: probeData, gopSeconds });
}));

// Stream a video file inline (for HTML5 <video> preview). Supports HTTP Range.
// res.sendFile handles 206 Partial Content automatically.
router.get('/:id/file', (req, res) => {
  const video = db.prepare('SELECT id, filename FROM videos WHERE id=?').get(req.params.id);
  if (!video) return res.status(404).send('Not found');
  const filePath = path.join(uploadDir, video.filename);
  if (!fs.existsSync(filePath)) return res.status(404).send('File missing');
  res.sendFile(filePath);
});

// Download a video with a friendly filename (from title).
router.get('/:id/download', (req, res) => {
  const video = db.prepare('SELECT id, title, filename FROM videos WHERE id=?').get(req.params.id);
  if (!video) return res.status(404).send('Not found');
  const filePath = path.join(uploadDir, video.filename);
  if (!fs.existsSync(filePath)) return res.status(404).send('File missing');
  const ext = path.extname(video.filename).replace('.', '') || 'mp4';
  const downloadName = safeDownloadName(video.title, ext);
  res.download(filePath, downloadName);
});

// Serve a thumbnail image.
router.get('/:id/thumb', (req, res) => {
  const video = db.prepare('SELECT thumbnail FROM videos WHERE id=?').get(req.params.id);
  if (!video || !video.thumbnail) return res.status(404).send('No thumbnail');
  const thumbPath = path.join(uploadDir, 'thumbs', video.thumbnail);
  if (!fs.existsSync(thumbPath)) return res.status(404).send('Thumbnail missing');
  // Short cache so regenerated thumbnails refresh within a minute.
  // Clients that need instant refresh can append ?v=<timestamp> as cache-buster.
  res.set('Cache-Control', 'private, max-age=60');
  res.sendFile(thumbPath);
});

// Download thumbnail with friendly filename (1280x720 JPEG).
router.get('/:id/thumb/download', (req, res) => {
  const video = db.prepare('SELECT title, thumbnail FROM videos WHERE id=?').get(req.params.id);
  if (!video || !video.thumbnail) return res.status(404).send('No thumbnail');
  const thumbPath = path.join(uploadDir, 'thumbs', video.thumbnail);
  if (!fs.existsSync(thumbPath)) return res.status(404).send('Thumbnail missing');
  const downloadName = safeDownloadName(video.title, 'jpg').replace(/\.[a-z0-9]+$/i, '.jpg');
  res.download(thumbPath, downloadName);
});

// Exported for regression tests (background validation pipeline).
router.probeUploadedVideo = probeUploadedVideo;
module.exports = router;
