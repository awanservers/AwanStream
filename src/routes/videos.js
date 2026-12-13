const express = require('express');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const { db } = require('../db');
const transcoder = require('../transcoder');
const downloader = require('../downloader');
const chunkUpload = require('../chunkUpload');
const youtubeManager = require('../youtubeManager');
const youtubeUploader = require('../youtubeUploader');
const diskCheck = require('../diskCheck');
const { safeRedirectPath } = require('../inputUtils');

const router = express.Router();
const uploadDir = path.join(__dirname, '..', '..', 'public', 'uploads');
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, uploadDir),
  filename: (_req, file, cb) => {
    const safe = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
    cb(null, `${Date.now()}_${safe}`);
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

router.get('/', (req, res) => {
  const folderId = req.query.folder ? Number(req.query.folder) : null;
  const page = Math.max(1, Number(req.query.page) || 1);
  const perPage = 20;
  const offset = (page - 1) * perPage;

  const folders = db.prepare(`
    SELECT f.*, (SELECT COUNT(*) FROM videos v WHERE v.folder_id = f.id AND v.loop_job_id IS NULL) AS video_count
    FROM folders f WHERE f.type = 'video' ORDER BY f.name ASC
  `).all();
  // Count videos without a folder.
  const unfolderedCount = db.prepare('SELECT COUNT(*) AS c FROM videos WHERE folder_id IS NULL AND loop_job_id IS NULL').get().c;

  const allVideosCount = db.prepare('SELECT COUNT(*) AS c FROM videos WHERE loop_job_id IS NULL').get().c;

  let videos;
  let totalCount;
  if (folderId) {
    totalCount = db.prepare('SELECT COUNT(*) AS c FROM videos WHERE folder_id=? AND loop_job_id IS NULL').get(folderId).c;
    videos = db.prepare(
      'SELECT * FROM videos WHERE folder_id=? AND loop_job_id IS NULL ORDER BY created_at DESC LIMIT ? OFFSET ?'
    ).all(folderId, perPage, offset);
  } else {
    // Di root (Beranda Video): hanya tampilkan video yang belum dimasukkan ke folder (unfiled)
    totalCount = db.prepare('SELECT COUNT(*) AS c FROM videos WHERE folder_id IS NULL AND loop_job_id IS NULL').get().c;
    videos = db.prepare(
      'SELECT * FROM videos WHERE folder_id IS NULL AND loop_job_id IS NULL ORDER BY created_at DESC LIMIT ? OFFSET ?'
    ).all(perPage, offset);
  }

  const currentFolder = folderId ? db.prepare('SELECT * FROM folders WHERE id=? AND type=?').get(folderId, 'video') : null;
  const totalPages = Math.max(1, Math.ceil(totalCount / perPage));

  // Annotate each video with its latest YouTube upload state (if any).
  // Active in-memory job overrides DB (for live progress).
  const activeJobs = youtubeUploader.listJobs();
  const activeByVideoId = new Map();
  activeJobs.forEach((j) => {
    if (j.status === 'pending' || j.status === 'uploading') {
      activeByVideoId.set(j.videoId, j);
    }
  });

  videos.forEach((v) => {
    const active = activeByVideoId.get(v.id);
    if (active) {
      v.youtube_status = active.status;
      v.youtube_percent = active.percent;
      v.youtube_job_id = active.jobId;
      v.youtube_video_id = null;
    } else {
      const last = youtubeUploader.getLatestUploadForVideo(v.id);
      if (last) {
        v.youtube_status = last.status;
        v.youtube_percent = last.percent;
        v.youtube_video_id = last.youtube_video_id;
        v.youtube_last_error = last.last_error;
        // Flag interrupted uploads so UI can show a Retry button.
        v.youtube_interrupted = last.status === 'error' &&
          last.last_error && /interrupted by server restart/i.test(last.last_error);
      }
    }
  });

  const youtubeConnected = !!youtubeManager.getAccount();

  // Annotate each video with stream-readiness assessment for UI badges.
  videos.forEach((v) => {
    if (v.status === 'ready') {
      v._readiness = { level: 'ready', reasons: ['stream-ready'] };
    } else if (v.status === 'uploaded') {
      v._readiness = transcoder.assessStreamReadiness(v);
    } else {
      v._readiness = null;
    }
  });

  let audioCount = 0; try { audioCount = db.prepare("SELECT COUNT(*) AS c FROM audio_tracks WHERE filename NOT LIKE 'cut_%'").get().c; } catch(_) {}
  let imageCount = 0; try { imageCount = db.prepare('SELECT COUNT(*) AS c FROM images').get().c; } catch(_) {}

  res.render('videos', {
    imageCount,
    audioCount,
    allVideosCount, videos, folders, currentFolder, unfolderedCount,
    folderFilter: req.query.folder || '',
    page, perPage, totalPages, totalCount,
    presets: transcoder.presets(),
    youtubeConnected,
    error: req.query.error || null,
    notice: req.query.notice || null,
  });
});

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
    if (!req.file) return res.redirect('/videos?error=No+file+uploaded');
    const rawTitle = (req.body.title || req.file.originalname).trim();
    const title = uniqueTitle(rawTitle);
    const folderId = req.body.folder_id ? Number(req.body.folder_id) : null;
    // Insert row immediately — don't block on ffprobe.
    const result = db.prepare(`INSERT INTO videos
      (title, filename, size_bytes, status, folder_id)
      VALUES (?, ?, ?, 'uploaded', ?)`)
      .run(title, req.file.filename, req.file.size, folderId);
    const videoId = result.lastInsertRowid;
    const uploadedPath = path.join(uploadDir, req.file.filename);
    // Probe + thumbnail in background after response is sent.
    setImmediate(() => {
      try {
        const info = transcoder.probeVideoInfo(uploadedPath);
        if (info.duration || info.width || info.height || info.fps || info.audioCodec !== undefined) {
          db.prepare(`UPDATE videos SET duration_seconds=?, src_width=?, src_height=?, src_fps=?, has_audio=?,
            gop_seconds=?, video_bitrate_kbps=? WHERE id=?`)
            .run(info.duration, info.width, info.height, info.fps,
              info.audioCodec ? 1 : 0, info.gopSeconds, info.videoBitrateKbps, videoId);
        }
        // Auto-ready: if codec is H.264 + AAC and GOP ≤ 2.5s, mark as ready
        // immediately so user can stream without Prepare.
        const isH264 = info.videoCodec === 'h264';
        const isAac = !info.audioCodec || info.audioCodec === 'aac';
        const gopOk = info.gopSeconds != null && info.gopSeconds <= 2.5;
        if (isH264 && isAac && gopOk) {
          db.prepare("UPDATE videos SET status='ready' WHERE id=? AND status='uploaded'")
            .run(videoId);
        }
      } catch (_) {}
      try {
        const thumb = transcoder.generateThumbnail(uploadedPath, videoId);
        if (thumb) db.prepare('UPDATE videos SET thumbnail=? WHERE id=?').run(thumb, videoId);
      } catch (_) {}
    });
    const back = folderId ? '/videos?folder=' + folderId + '&notice=Upload+complete.+Use+Prepare+to+make+it+stream-ready.' : '/videos?notice=Upload+complete.+Use+Prepare+to+make+it+stream-ready.';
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
  const { filename, fileSize } = req.body;
  if (!filename || !fileSize) {
    return res.status(400).json({ error: 'filename and fileSize required' });
  }
  if (!/\.(mp4|mkv|mov|flv|ts|webm)$/i.test(filename)) {
    return res.status(400).json({ error: 'Unsupported video format' });
  }
  // Disk check: chunks accumulate to fileSize, then merge briefly doubles it
  // until cleanup. Reserve 1.1× for safety.
  try { diskCheck.ensureSpace(Number(fileSize) * 1.1, 'Upload'); }
  catch (e) { return res.status(507).json({ error: e.message }); }
  const session = chunkUpload.initSession(filename, Number(fileSize));
  res.json(session);
});

// Get session status (for resume).
router.get('/chunked/:uploadId/status', (req, res) => {
  const session = chunkUpload.getSession(req.params.uploadId);
  if (!session) return res.status(404).json({ error: 'Session not found' });
  res.json(session);
});

// Upload a single chunk (raw binary body).
// Reads body up to CHUNK_SIZE + small slack to avoid memory bombs from
// malformed clients sending unbounded data.
router.put('/chunked/:uploadId/:chunkIndex', (req, res) => {
  const uploadId = req.params.uploadId;
  const chunkIndex = Number(req.params.chunkIndex);
  const MAX_BYTES = chunkUpload.CHUNK_SIZE + 64 * 1024; // 64 KB slack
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
  const uploadId = req.params.uploadId;
  const title = (req.body.title || '').trim();
  const folderId = req.body.folder_id ? Number(req.body.folder_id) : null;
  try {
    const { filename, filePath, fileSize } = chunkUpload.finalize(uploadId);
    const rawTitle = title || filename;
    const finalTitle = uniqueTitle(rawTitle);
    // Insert row immediately — probe in background.
    const result = db.prepare(`INSERT INTO videos
      (title, filename, size_bytes, status, folder_id)
      VALUES (?, ?, ?, 'uploaded', ?)`)
      .run(finalTitle, filename, fileSize, folderId);
    const videoId = result.lastInsertRowid;
    // Probe + thumbnail in background.
    setImmediate(() => {
      try {
        const info = transcoder.probeVideoInfo(filePath);
        if (info.duration || info.width || info.height || info.fps) {
          db.prepare(`UPDATE videos SET duration_seconds=?, src_width=?, src_height=?, src_fps=?, has_audio=?,
            gop_seconds=?, video_bitrate_kbps=? WHERE id=?`)
            .run(info.duration, info.width, info.height, info.fps,
              info.audioCodec ? 1 : 0, info.gopSeconds, info.videoBitrateKbps, videoId);
        }
        // Auto-ready: if codec is H.264 + AAC and GOP ≤ 2.5s, mark as ready.
        const isH264 = info.videoCodec === 'h264';
        const isAac = !info.audioCodec || info.audioCodec === 'aac';
        const gopOk = info.gopSeconds != null && info.gopSeconds <= 2.5;
        if (isH264 && isAac && gopOk) {
          db.prepare("UPDATE videos SET status='ready' WHERE id=? AND status='uploaded'")
            .run(videoId);
        }
      } catch (_) {}
      try {
        const thumb = transcoder.generateThumbnail(filePath, videoId);
        if (thumb) db.prepare('UPDATE videos SET thumbnail=? WHERE id=?').run(thumb, videoId);
      } catch (_) {}
    });
    res.json({ ok: true, videoId, title: finalTitle });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Cancel/abort chunked upload.
router.delete('/chunked/:uploadId', (req, res) => {
  chunkUpload.cleanup(req.params.uploadId);
  res.json({ ok: true });
});

router.get('/:id/progress', (req, res) => {
  const id = Number(req.params.id);
  const video = db.prepare('SELECT id, status, last_error, duration_seconds FROM videos WHERE id=?').get(id);
  if (!video) return res.status(404).json({ error: 'not_found' });
  const progress = transcoder.getProgress(id);
  res.json({
    status: video.status,
    last_error: video.last_error,
    duration: video.duration_seconds,
    running: Boolean(progress),
    percent: progress ? progress.percent : (video.status === 'ready' ? 100 : null),
    time: progress ? progress.time : null,
    speed: progress ? progress.speed : null,
    fps: progress ? progress.fps : null,
  });
});

// Unified status endpoint used by the transcode detail modal. Combines the
// per-job progress snapshot with a log tail so the modal only needs one poll
// per interval.
router.get('/:id/status', (req, res) => {
  const id = Number(req.params.id);
  const video = db.prepare(`SELECT id, title, status, last_error, duration_seconds,
    src_width, src_height, src_fps FROM videos WHERE id=?`).get(id);
  if (!video) return res.status(404).json({ error: 'not_found' });
  const progress = transcoder.getProgress(id);
  // Estimate remaining seconds when we have both duration and current time+speed.
  let eta = null;
  if (progress && progress.duration && progress.time && progress.speed) {
    const remainingVideo = Math.max(0, progress.duration - progress.time);
    eta = progress.speed > 0 ? remainingVideo / progress.speed : null;
  }
  res.json({
    id: video.id,
    title: video.title,
    status: video.status,
    last_error: video.last_error,
    duration: video.duration_seconds,
    src_width: video.src_width,
    src_height: video.src_height,
    src_fps: video.src_fps,
    running: Boolean(progress),
    percent: progress ? progress.percent : (video.status === 'ready' ? 100 : null),
    time: progress ? progress.time : null,
    speed: progress ? progress.speed : null,
    fps: progress ? progress.fps : null,
    eta_seconds: eta,
    log_tail: transcoder.tailLog(id, 60),
  });
});

// Import video from URL (Google Drive, Mega, MediaFire, direct link).
async function handleVideoUrlImport(req, res) {
  const { url, title, folder_id } = req.body;
  const backBase = folder_id ? '/videos?folder=' + encodeURIComponent(folder_id) : '/videos';
  const sep = backBase.includes('?') ? '&' : '?';
  if (!url || !url.trim()) {
    return res.redirect(backBase + sep + 'error=URL+is+required');
  }
  // Await start(): URL validation and filename resolution happen there,
  // and their errors must reach the user — not become an unhandled
  // rejection that takes the whole process down.
  try {
    await downloader.start(url.trim(), title, folder_id || null);
    res.redirect(backBase + sep + 'notice=Download+started+in+background');
  } catch (e) {
    res.redirect(backBase + sep + 'error=' + encodeURIComponent(e.message));
  }
}

router.post('/import-url', handleVideoUrlImport);
router.post('/url', handleVideoUrlImport);

// Download progress for import jobs.
router.get('/download/:jobId/progress', (req, res) => {
  const progress = downloader.getProgress(req.params.jobId);
  if (!progress) return res.json({ status: 'unknown', percent: null });
  res.json(progress);
});

router.post('/:id/prepare', (req, res) => {
  try {
    const preset = (req.body.preset || '1080p30').trim();
    const x264Preset = (req.body.x264_preset || 'medium').trim();
    // Estimate disk need: prepare writes a new file alongside the source,
    // then renames over it. Peak usage = source size + output size. Output
    // can be larger than source for low-bitrate sources up-encoded; use 1.5×
    // as a safe upper bound.
    const video = db.prepare('SELECT size_bytes FROM videos WHERE id=?').get(req.params.id);
    const srcSize = video ? Number(video.size_bytes) || 0 : 0;
    if (srcSize > 0) diskCheck.ensureSpace(Math.ceil(srcSize * 1.5), 'Prepare');
    transcoder.start(req.params.id, preset, x264Preset);
    res.redirect('/videos?notice=Transcoding+started+in+background');
  } catch (e) {
    res.redirect('/videos?error=' + encodeURIComponent(e.message));
  }
});

router.post('/:id/cancel-prepare', (req, res) => {
  transcoder.cancel(req.params.id);
  db.prepare(`UPDATE videos SET status='uploaded', last_error='cancelled by user'
    WHERE id=? AND status='transcoding'`).run(req.params.id);
  res.redirect('/videos?notice=Transcode+cancelled');
});

router.get('/:id/prepare-log', (req, res) => {
  res.type('text/plain').send(transcoder.tailLog(Number(req.params.id)));
});

router.post('/:id/delete', (req, res) => {
  const video = db.prepare('SELECT * FROM videos WHERE id=?').get(req.params.id);
  const back = safeRedirectPath(req.body.back, '/videos');
  if (!video) return res.redirect(back + (back.includes('?') ? '&' : '?') + 'error=Video+not+found');
  if (transcoder.isRunning(video.id)) transcoder.cancel(video.id);
  const inUse = db.prepare(`SELECT COUNT(*) AS c FROM streams
    WHERE video_id=? AND status='running'`).get(video.id).c;
  if (inUse > 0) {
    return res.redirect(back + (back.includes('?') ? '&' : '?') + 'error=Video+is+used+by+a+running+stream');
  }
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
  const { name } = req.body;
  const redirect = safeRedirectPath(req.body.redirect || req.query.redirect, '/videos');
  if (!name || !name.trim()) {
    if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
      return res.status(400).json({ ok: false, error: 'Folder name is required' });
    }
    return res.redirect(redirect + (redirect.includes('?') ? '&' : '?') + 'error=Folder+name+is+required');
  }
  const type = req.body.type || 'video';
  const info = db.prepare('INSERT INTO folders (name, type) VALUES (?, ?)').run(name.trim(), type);
  if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
    return res.json({ ok: true, id: info.lastInsertRowid, name: name.trim() });
  }
  res.redirect(redirect + (redirect.includes('?') ? '&' : '?') + 'notice=Folder+created');
});

router.post('/folders/:id/rename', (req, res) => {
  const { name } = req.body;
  const redirect = safeRedirectPath(req.body.redirect || req.query.redirect, '/videos');
  if (!name || !name.trim()) return res.redirect(redirect + (redirect.includes('?') ? '&' : '?') + 'error=Name+is+required');
  db.prepare('UPDATE folders SET name=? WHERE id=?').run(name.trim(), Number(req.params.id));
  const delim = redirect.includes('?') ? '&' : '?';
  res.redirect(redirect + delim + 'folder=' + req.params.id + '&notice=Folder+renamed');
});

router.post('/folders/:id/delete', (req, res) => {
  const folderId = Number(req.params.id);
  const redirect = safeRedirectPath(req.body.redirect || req.query.redirect, '/videos');
  // Move videos and audio back to unfiled (don't delete them).
  db.prepare('UPDATE videos SET folder_id=NULL WHERE folder_id=?').run(folderId);
  db.prepare('UPDATE audio_tracks SET folder_id=NULL WHERE folder_id=?').run(folderId);
  db.prepare('DELETE FROM folders WHERE id=?').run(folderId);
  res.redirect(redirect + (redirect.includes('?') ? '&' : '?') + 'notice=Folder+deleted');
});

// Bulk: prepare all 'uploaded' videos in a folder.
router.post('/folders/:id/prepare-all', (req, res) => {
  const folderId = Number(req.params.id);
  const preset = (req.body.preset || '1080p30').trim();
  const x264Preset = (req.body.x264_preset || 'medium').trim();
  const videos = db.prepare(
    "SELECT id, size_bytes FROM videos WHERE folder_id=? AND status='uploaded'"
  ).all(folderId);
  // Bulk prepare runs jobs sequentially via transcoder, but at peak we'll
  // have one source + one output on disk per concurrent job. Check total
  // size as a conservative upper bound (worst case: all jobs queue and the
  // first ones finish before later sources are processed).
  const totalSize = videos.reduce((s, v) => s + (Number(v.size_bytes) || 0), 0);
  try { diskCheck.ensureSpace(Math.ceil(totalSize * 1.5), 'Bulk Prepare'); }
  catch (e) {
    return res.redirect('/videos?folder=' + folderId +
      '&error=' + encodeURIComponent(e.message));
  }
  let started = 0;
  let skipped = 0;
  for (const v of videos) {
    try {
      transcoder.start(v.id, preset, x264Preset);
      started++;
    } catch (e) {
      // Skip if already running or other error.
      skipped++;
    }
  }
  const msg = `Started ${started} transcode job${started !== 1 ? 's' : ''}` +
    (skipped > 0 ? ` (${skipped} skipped)` : '');
  res.redirect('/videos?folder=' + folderId + '&notice=' + encodeURIComponent(msg));
});

// Bulk: delete all videos in a folder.
router.post('/folders/:id/delete-videos', (req, res) => {
  const folderId = Number(req.params.id);
  const videos = db.prepare('SELECT * FROM videos WHERE folder_id=?').all(folderId);
  let deleted = 0;
  let skipped = 0;
  for (const video of videos) {
    // Skip if currently transcoding or streaming.
    if (transcoder.isRunning(video.id)) { skipped++; continue; }
    const inUse = db.prepare(
      "SELECT COUNT(*) AS c FROM streams WHERE video_id=? AND status='running'"
    ).get(video.id).c;
    if (inUse > 0) { skipped++; continue; }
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
  const folderId = Number(req.params.id);
  const folder = db.prepare('SELECT * FROM folders WHERE id=? AND type=?').get(folderId, 'video');
  if (!folder) return res.redirect('/videos?error=Folder+not+found');
  const videos = db.prepare(
    "SELECT id FROM videos WHERE folder_id=? AND status='ready' ORDER BY created_at ASC"
  ).all(folderId);
  if (videos.length === 0) {
    return res.redirect('/videos?folder=' + folderId +
      '&error=No+ready+videos+in+this+folder.+Prepare+videos+first.');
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
  const rawFolder = req.body.folder_id;
  const folderId = (rawFolder && rawFolder !== '0' && rawFolder !== 'null' && String(rawFolder).trim() !== '') ? Number(rawFolder) : null;
  db.prepare('UPDATE videos SET folder_id=? WHERE id=?').run(folderId, videoId);
  if (req.xhr || (req.headers.accept && req.headers.accept.includes('application/json'))) {
    return res.json({ ok: true, videoId, folderId });
  }
  const back = safeRedirectPath(req.body.back, '/videos');
  res.redirect(back + (back.includes('?') ? '&' : '?') + 'notice=Video+moved');
});

// Combined edit endpoint: rename title + optionally move folder.
router.post('/:id/edit', (req, res) => {
  const videoId = Number(req.params.id);
  const video = db.prepare('SELECT * FROM videos WHERE id=?').get(videoId);
  if (!video) return res.redirect('/videos?error=Video+not+found');
  const newTitle = (req.body.title || '').trim();
  const folderId = req.body.folder_id ? Number(req.body.folder_id) : null;
  if (!newTitle) return res.redirect('/videos?error=Title+is+required');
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

router.post('/:id/regen-thumb', (req, res) => {
  const video = db.prepare('SELECT * FROM videos WHERE id=?').get(req.params.id);
  if (!video) return res.redirect('/videos?error=Video+not+found');
  const videoPath = path.join(uploadDir, video.filename);
  if (!fs.existsSync(videoPath)) return res.redirect('/videos?error=File+not+found');

  // Optional time (seconds) from body — user picked a specific frame.
  const atSecond = parseFloat(req.body.at_second);
  const opts = Number.isFinite(atSecond) && atSecond >= 0 ? { atSecond } : {};

  const thumb = transcoder.generateThumbnail(videoPath, video.id, opts);
  if (thumb) {
    db.prepare('UPDATE videos SET thumbnail=? WHERE id=?').run(thumb, video.id);
    // AJAX request? Return JSON so client can refresh preview without page reload.
    if (req.xhr || req.headers.accept === 'application/json') {
      return res.json({ ok: true, thumbnail: thumb, atSecond: opts.atSecond ?? null });
    }
    res.redirect('/videos?notice=Thumbnail+generated');
  } else {
    if (req.xhr || req.headers.accept === 'application/json') {
      return res.status(500).json({ ok: false, error: 'Failed to generate thumbnail' });
    }
    res.redirect('/videos?error=Failed+to+generate+thumbnail');
  }
});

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

router.get('/:id/metadata', (req, res) => {
  const video = db.prepare('SELECT * FROM videos WHERE id=?').get(req.params.id);
  if (!video) return res.status(404).json({ error: 'Video not found' });
  const filePath = path.join(uploadDir, video.filename);
  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ error: 'Video file missing on disk' });
  }

  const { spawnSync } = require('child_process');
  const r = spawnSync('ffprobe', [
    '-v', 'error',
    '-show_format',
    '-show_streams',
    '-of', 'json',
    filePath
  ], { encoding: 'utf8', timeout: 30000 });

  let probeData = null;
  if (r.status === 0) {
    try {
      probeData = JSON.parse(r.stdout);
    } catch (_) {}
  }

  let gopSeconds = null;
  try {
    gopSeconds = transcoder.measureGopSeconds(filePath);
    if (gopSeconds !== video.gop_seconds) {
      db.prepare('UPDATE videos SET gop_seconds=? WHERE id=?').run(gopSeconds, video.id);
      video.gop_seconds = gopSeconds; // update local object to reflect correct data in response
    }
  } catch (_) {
    gopSeconds = video.gop_seconds;
  }

  res.json({
    video,
    probe: probeData,
    gopSeconds
  });
});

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

module.exports = router;
