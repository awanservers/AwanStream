const express = require('express');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const audioManager = require('../audioManager');
const diskCheck = require('../diskCheck');
const aiService = require('../aiService');
const audioMasteringService = require('../services/audioMasteringService');
const audioCutService = require('../services/audioCutService');
const audioNormalizerService = require('../services/audioNormalizerService');
const { safeRedirectPath } = require('../inputUtils');

const router = express.Router();


// Axios errors embed the request URL/headers, which can carry the AI API
// key (?key=... for Gemini, Authorization: Bearer ... elsewhere). Never log
// or return the raw error object/message — redact key material first.
function redactErrorMessage(err) {
  const msg = err && err.message ? String(err.message) : String(err || 'Unknown error');
  return msg
    .replace(/([?&](?:key|api_key|apikey|access_token)=)[^&\s"']+/gi, '$1[REDACTED]')
    .replace(/(Authorization:\s*Bearer\s+)[^\s"']+/gi, '$1[REDACTED]')
    .replace(/(x-goog-api-key:\s*)[^\s"']+/gi, '$1[REDACTED]');
}

// Disk pre-check before multer drains an upload to disk (same pattern as
// POST /audio/upload). `multiplier` accounts for the output file a job
// writes next to the upload (mastering export ≈ upload + mastered copy).
function uploadWithDiskCheck(label, multiplier = 1) {
  return (req, res, next) => {
    const cl = Number(req.headers['content-length']) || 0;
    try { diskCheck.ensureSpace(Math.ceil(cl * multiplier), label); }
    catch (e) { return res.status(507).json({ error: e.message }); }
    upload.single('audioFile')(req, res, (err) => {
      if (err) return res.status(400).json({ error: err.message });
      next();
    });
  };
}

function getSessionUserId(req) {
  return req && req.session && req.session.userId ? Number(req.session.userId) : null;
}

// Multer storage for audio files — separate dir from videos.
const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, audioManager.audioDir),
  filename: (_req, file, cb) => {
    const safe = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
    cb(null, `${Date.now()}_${safe}`);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 2 * 1024 * 1024 * 1024 }, // 2 GB
  fileFilter: (_req, file, cb) => {
    if (!audioManager.isSupportedFilename(file.originalname)) {
      return cb(new Error('Unsupported audio format (use mp3/m4a/aac/wav/ogg/opus/flac/wma)'));
    }
    cb(null, true);
  },
});

router.get('/', (req, res) => {
  const { db } = require('../db');
  const folderId = req.query.folder ? Number(req.query.folder) : null;
  const page = Math.max(1, Number(req.query.page) || 1);
  const perPage = 24;
  const offset = (page - 1) * perPage;

  const folders = db.prepare(`
    SELECT f.*, (SELECT COUNT(*) FROM audio_tracks a WHERE a.folder_id = f.id AND a.filename NOT LIKE 'cut_%') AS audio_count
    FROM folders f WHERE f.type = 'audio' ORDER BY f.name ASC
  `).all();

  const unfolderedCount = db.prepare("SELECT COUNT(*) AS c FROM audio_tracks WHERE folder_id IS NULL AND filename NOT LIKE 'cut_%'").get().c;
  const totalAudioCount = db.prepare("SELECT COUNT(*) AS c FROM audio_tracks WHERE filename NOT LIKE 'cut_%'").get().c;
  let videoCount = 0; try { videoCount = db.prepare('SELECT COUNT(*) AS c FROM videos WHERE loop_job_id IS NULL').get().c; } catch(_) {}
  let imageCount = 0; try { imageCount = db.prepare('SELECT COUNT(*) AS c FROM images').get().c; } catch(_) {}

  let tracks;
  let totalCount;
  if (folderId) {
    totalCount = db.prepare("SELECT COUNT(*) AS c FROM audio_tracks WHERE folder_id=? AND filename NOT LIKE 'cut_%'").get(folderId).c;
    tracks = db.prepare("SELECT * FROM audio_tracks WHERE folder_id=? AND filename NOT LIKE 'cut_%' ORDER BY created_at DESC LIMIT ? OFFSET ?").all(folderId, perPage, offset);
  } else {
    // Beranda Audio: hanya tampilkan audio yang belum dimasukkan ke folder (unfiled)
    totalCount = db.prepare("SELECT COUNT(*) AS c FROM audio_tracks WHERE folder_id IS NULL AND filename NOT LIKE 'cut_%'").get().c;
    tracks = db.prepare("SELECT * FROM audio_tracks WHERE folder_id IS NULL AND filename NOT LIKE 'cut_%' ORDER BY created_at DESC LIMIT ? OFFSET ?").all(perPage, offset);
  }

  const currentFolder = folderId ? db.prepare("SELECT * FROM folders WHERE id=? AND type='audio'").get(folderId) : null;
  const totalPages = Math.max(1, Math.ceil(totalCount / perPage));

  tracks = tracks.map(t => {
    t._readiness = audioManager.assessStreamReadiness(t);
    return t;
  });

  res.render('audio', {
    imageCount,
    title: 'Manajer Aset',
    activeNav: 'audio',
    pageTitle: 'Manajer Aset',
    pageSubtitle: '',
    tracks,
    folders,
    currentFolder,
    unfolderedCount,
    folderFilter: req.query.folder || '',
    totalCount,
    totalAudioCount,
    videoCount,
    page, perPage, totalPages,
    error: req.query.error || null,
    notice: req.query.notice || null,
  });
});

// Endpoint move-folder untuk audio drag & drop
router.post('/:id/move-folder', (req, res) => {
  const audioId = Number(req.params.id);
  const rawFolder = req.body.folder_id;
  const folderId = (rawFolder && rawFolder !== '0' && rawFolder !== 'null' && String(rawFolder).trim() !== '') ? Number(rawFolder) : null;
  const { db } = require('../db');
  db.prepare('UPDATE audio_tracks SET folder_id=? WHERE id=?').run(folderId, audioId);
  if (req.xhr || (req.headers.accept && req.headers.accept.includes('application/json'))) {
    return res.json({ ok: true, audioId, folderId });
  }
  const back = safeRedirectPath(req.body.back, '/audio');
  res.redirect(back + (back.includes('?') ? '&' : '?') + 'notice=Audio+moved');
});

// Endpoint folder delete khusus audio
router.post('/folders/:id/delete', (req, res) => {
  const { db } = require('../db');
  const folderId = Number(req.params.id);
  const redirect = safeRedirectPath(req.body.redirect || req.query.redirect, '/audio');
  try {
    // Move audio files back to unfiled
    db.prepare('UPDATE audio_tracks SET folder_id=NULL WHERE folder_id=?').run(folderId);
    db.prepare("DELETE FROM folders WHERE id=? AND type='audio'").run(folderId);
  } catch (err) {
    console.error('Failed to delete audio folder:', err);
  }
  if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
    return res.json({ ok: true });
  }
  res.redirect(redirect + (redirect.includes('?') ? '&' : '?') + 'notice=Folder+audio+berhasil+dihapus');
});

router.post('/folders/create', (req, res) => {
  const { db } = require('../db');
  const name = (req.body.name || '').trim();
  const redirect = safeRedirectPath(req.body.redirect || req.query.redirect, '/audio');
  if (!name) {
    if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
      return res.status(400).json({ ok: false, error: 'Nama folder harus diisi' });
    }
    return res.redirect(redirect + (redirect.includes('?') ? '&' : '?') + 'error=Nama+folder+harus+diisi');
  }
  const info = db.prepare('INSERT INTO folders (name, type) VALUES (?, ?)').run(name, 'audio');
  if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
    return res.json({ ok: true, id: info.lastInsertRowid, name });
  }
  res.redirect(redirect + (redirect.includes('?') ? '&' : '?') + 'notice=Folder+audio+berhasil+dibuat');
});

// Import audio from URL (Google Drive, Mega, MediaFire, direct link).
router.post('/import-url', async (req, res) => {
  const { url, title, folder_id } = req.body;
  const backBase = folder_id ? '/audio?folder=' + encodeURIComponent(folder_id) : '/audio';
  const sep = backBase.includes('?') ? '&' : '?';
  if (!url || !url.trim()) {
    return res.redirect(backBase + sep + 'error=URL+audio+harus+diisi');
  }
  try { diskCheck.ensureSpace(0, 'Audio Import'); }
  catch (e) { return res.redirect(backBase + sep + 'error=' + encodeURIComponent(e.message)); }
  try {
    const downloader = require('../downloader');
    const dl = await downloader.downloadFileToDir(url.trim(), audioManager.audioDir, '.mp3');
    audioManager.register({
      title: (title || dl.title || dl.filename).trim(),
      filename: dl.destFilename,
      size: dl.size,
      folderId: folder_id ? Number(folder_id) : null,
    });
    res.redirect(backBase + sep + 'notice=' + encodeURIComponent('Audio berhasil diunduh ke server'));
  } catch (e) {
    res.redirect(backBase + sep + 'error=' + encodeURIComponent(e.message || 'Gagal mengunduh audio'));
  }
});

// GET /audio/mastering -> Renders the Smoke Mood Mastering Studio
router.get('/mastering', (req, res) => {
  const { db } = require('../db');

  // Load folders of type 'audio' so user can select target folder for export
  const folders = db.prepare(`
    SELECT * FROM folders 
    WHERE type = 'audio'
    ORDER BY name ASC
  `).all();

  res.render('audio-mastering', {
    title: 'Smoke Mood Mastering Studio',
    activeNav: 'audio-mastering',
    folders,
    error: req.query.error || null,
    notice: req.query.notice || null
  });
});

// POST /audio/mastering/export -> Process audio using FFmpeg and save to database
router.post('/mastering/export', uploadWithDiskCheck('Mastering export', 2), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'Tidak ada file audio yang diunggah.' });
  }

  const result = await audioMasteringService.exportMastered({
    filePath: req.file.path,
    originalname: req.file.originalname,
    bass: req.body.bass,
    treble: req.body.treble,
    compress: req.body.compress,
    width: req.body.width,
    gain: req.body.gain,
    folderId: req.body.folderId ? Number(req.body.folderId) : null,
    userId: getSessionUserId(req),
  });

  if (!result.ok) {
    return res.status(result.status || 500).json({ error: result.error });
  }

  return res.json({
    success: true,
    trackId: result.trackId,
    filename: result.filename,
    title: result.title,
  });
});

// POST /audio/mastering/analyze -> Temporarily upload and analyze audio using Gemini/AI
router.post('/mastering/analyze', uploadWithDiskCheck('Mastering analyze', 1), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'Tidak ada file audio yang diunggah.' });
  }

  const result = await audioMasteringService.analyzeMastering({
    filePath: req.file.path,
    originalname: req.file.originalname,
    userId: getSessionUserId(req),
  });

  if (!result.ok) {
    return res.status(result.status || 500).json({ error: result.error });
  }

  return res.json({
    success: true,
    analysis: result.analysis,
  });
});

// GET /audio/cut -> Renders the cutting UI page (list of cut results)
router.get('/cut', (req, res) => {
  const { db } = require('../db');
  const folderId = req.query.folder && req.query.folder !== 'unfiled' ? Number(req.query.folder) : null;
  const page = Math.max(1, Number(req.query.page) || 1);
  const perPage = 20;
  const offset = (page - 1) * perPage;

  // Load all folders and annotate with counts of cut audio
  const folders = db.prepare(`
    SELECT f.*, COUNT(a.id) as audio_count
    FROM folders f
    LEFT JOIN audio_tracks a ON a.folder_id = f.id AND a.filename LIKE 'cut_%'
    WHERE f.type = 'audio'
    GROUP BY f.id
    ORDER BY f.name ASC
  `).all();

  // Query count of cut audio tracks that don't have any folder
  const unfiledCount = db.prepare(`
    SELECT COUNT(*) as c FROM audio_tracks WHERE folder_id IS NULL AND filename LIKE 'cut_%'
  `).get().c;

  // Query tracks
  let tracksCountQuery = "SELECT COUNT(*) as c FROM audio_tracks WHERE filename LIKE 'cut_%'";
  let tracksQuery = "SELECT * FROM audio_tracks WHERE filename LIKE 'cut_%'";
  let queryParams = [];

  if (folderId) {
    tracksCountQuery += " AND folder_id = ?";
    tracksQuery += " AND folder_id = ?";
    queryParams.push(folderId);
  } else if (req.query.folder === 'unfiled') {
    tracksCountQuery += " AND folder_id IS NULL";
    tracksQuery += " AND folder_id IS NULL";
  }

  tracksQuery += " ORDER BY created_at DESC LIMIT ? OFFSET ?";
  
  const totalCount = db.prepare(tracksCountQuery).get(...queryParams).c;
  const totalPages = Math.ceil(totalCount / perPage);

  const queryParamsWithLimit = [...queryParams, perPage, offset];
  let tracks = db.prepare(tracksQuery).all(...queryParamsWithLimit);

  tracks = tracks.map(t => {
    t._readiness = audioManager.assessStreamReadiness(t);
    return t;
  });

  const currentFolder = folderId ? db.prepare('SELECT * FROM folders WHERE id=? AND type=?').get(folderId, 'audio') : null;

  res.render('audio-cut', {
    title: 'Cut Audio',
    activeNav: 'audio-cut',
    tracks,
    folders,
    currentFolder,
    folderFilter: req.query.folder || '',
    unfiledCount,
    page,
    perPage,
    totalPages,
    totalCount,
    error: req.query.error || null,
    notice: req.query.notice || null,
  });
});

// GET /audio/cut/new -> Renders the new cut creation page (form + silence detector)
router.get('/cut/new', (req, res) => {
  const { db } = require('../db');
  const folders = db.prepare(`
    SELECT f.*, COUNT(a.id) as audio_count
    FROM folders f
    LEFT JOIN audio_tracks a ON a.folder_id = f.id AND a.filename LIKE 'cut_%'
    WHERE f.type = 'audio'
    GROUP BY f.id
    ORDER BY f.name ASC
  `).all();
  const tracks = audioManager.list().map(t => {
    t._readiness = audioManager.assessStreamReadiness(t);
    return t;
  });
  res.render('audio-cut-new', {
    title: 'Cut Audio',
    activeNav: 'audio-cut',
    tracks,
    folders,
    error: req.query.error || null,
    notice: req.query.notice || null,
  });
});

// GET /audio/:id/detect-silence -> Runs FFmpeg silencedetect to detect silence periods
router.get('/:id/detect-silence', async (req, res) => {
  const result = await audioCutService.detectSilence(req.params.id, {
    userId: getSessionUserId(req),
  });
  if (!result.ok) {
    return res.status(result.status || 500).json({ ok: false, error: result.error });
  }
  res.json({ ok: true, segments: result.segments });
});

// POST /audio/cut -> Processes the cut operation and registers the result track
router.post('/cut', async (req, res) => {
  const { audioId, startTime, endTime, title, folderId } = req.body;

  const returnError = (msg) => {
    if (req.xhr || (req.headers.accept && req.headers.accept.indexOf('json') > -1)) {
      return res.status(400).json({ ok: false, error: msg });
    }
    return res.redirect('/audio/cut/new?error=' + encodeURIComponent(msg));
  };

  const result = await audioCutService.automaticCut({
    audioId,
    startTime,
    endTime,
    title,
    folderId,
    userId: getSessionUserId(req),
  });

  if (!result.ok) {
    return returnError(result.error);
  }

  if (req.xhr || (req.headers.accept && req.headers.accept.indexOf('json') > -1)) {
    return res.json({ ok: true, id: result.id, title: result.title });
  }

  res.redirect('/audio/cut?notice=' + encodeURIComponent(`Audio successfully cut: "${result.title}"`));
});

router.post('/manual-cut', async (req, res) => {
  const { audioId, startTime, endTime, redirect } = req.body;
  const redirectTo = safeRedirectPath(redirect, '/audio/cut');

  const returnError = (msg) => {
    if (req.xhr || (req.headers.accept && req.headers.accept.indexOf('json') > -1)) {
      return res.status(400).json({ ok: false, error: msg });
    }
    return res.redirect(redirectTo + (redirectTo.includes('?') ? '&' : '?') + 'error=' + encodeURIComponent(msg));
  };

  const result = await audioCutService.manualCut({
    audioId,
    startTime,
    endTime,
    userId: getSessionUserId(req),
  });

  if (!result.ok) {
    return returnError(result.error);
  }

  if (req.xhr || (req.headers.accept && req.headers.accept.indexOf('json') > -1)) {
    return res.json({ ok: true, id: result.id, title: result.title });
  }

  res.redirect(redirectTo + (redirectTo.includes('?') ? '&' : '?') + 'notice=' + encodeURIComponent(`Successfully cut "${result.title}" and updated original track.`));
});

router.post('/upload', (req, res) => {
  // Pre-check disk before letting multer drain to disk.
  const cl = Number(req.headers['content-length']) || 0;
  if (cl > 0) {
    try { diskCheck.ensureSpace(cl, 'Audio upload'); }
    catch (e) {
      return res.redirect('/audio?error=' + encodeURIComponent(e.message));
    }
  }
  upload.single('audio')(req, res, (err) => {
    if (err) return res.redirect('/audio?error=' + encodeURIComponent(err.message));
    if (!req.file) return res.redirect('/audio?error=No+file+uploaded');
    const title = (req.body.title || req.file.originalname).trim();
    try {
      audioManager.register({
        title,
        filename: req.file.filename,
        size: req.file.size,
      });
      res.redirect('/audio?notice=Audio+uploaded');
    } catch (e) {
      // Best-effort cleanup if register fails.
      try { fs.unlinkSync(path.join(audioManager.audioDir, req.file.filename)); } catch (_) {}
      res.redirect('/audio?error=' + encodeURIComponent(e.message));
    }
  });
});

router.post('/bulk-delete', (req, res) => {
  const ids = req.body.ids;
  const redirectTo = safeRedirectPath(req.body.redirect, '/audio/cut');
  
  let idArray = [];
  if (Array.isArray(ids)) {
    idArray = ids.map(Number);
  } else if (typeof ids === 'string') {
    idArray = ids.split(',').map(Number);
  }

  if (idArray.length === 0) {
    if (req.xhr || (req.headers.accept && req.headers.accept.indexOf('json') > -1)) {
      return res.status(400).json({ ok: false, error: 'No audio selected' });
    }
    return res.redirect(redirectTo + (redirectTo.includes('?') ? '&' : '?') + 'error=No+audio+selected');
  }

  let deletedCount = 0;
  for (const id of idArray) {
    const result = audioManager.remove(id);
    if (result.ok) deletedCount++;
  }

  if (req.xhr || (req.headers.accept && req.headers.accept.indexOf('json') > -1)) {
    return res.json({ ok: true, count: deletedCount });
  }

  res.redirect(redirectTo + (redirectTo.includes('?') ? '&' : '?') + 'notice=' + encodeURIComponent(`${deletedCount} audio deleted`));
});

router.post('/:id/delete', (req, res) => {
  const result = audioManager.remove(req.params.id);
  const redirectTo = safeRedirectPath(req.body.redirect, '/audio');
  if (req.xhr || (req.headers.accept && req.headers.accept.includes('json')) || req.is('json')) {
    if (!result.ok) return res.status(400).json({ ok: false, error: result.error });
    return res.json({ ok: true });
  }
  if (!result.ok) {
    return res.redirect(redirectTo + (redirectTo.includes('?') ? '&' : '?') + 'error=' + encodeURIComponent(result.error));
  }
  res.redirect(redirectTo + (redirectTo.includes('?') ? '&' : '?') + 'notice=Audio+deleted');
});

router.post('/:id/rename', (req, res) => {
  const id = Number(req.params.id);
  const newTitle = (req.body.title || '').trim();
  const redirectTo = safeRedirectPath(req.body.redirect, '/audio');
  if (!newTitle) return res.redirect(redirectTo + (redirectTo.includes('?') ? '&' : '?') + 'error=Title+required');
  const track = audioManager.get(id);
  if (!track) return res.redirect(redirectTo + (redirectTo.includes('?') ? '&' : '?') + 'error=Track+not+found');
  // Check for duplicate title (excluding current row).
  const { db } = require('../db');
  const dup = db.prepare('SELECT 1 FROM audio_tracks WHERE title=? AND id<>?').get(newTitle, id);
  if (dup) return res.redirect(redirectTo + (redirectTo.includes('?') ? '&' : '?') + 'error=Title+already+exists');
  db.prepare('UPDATE audio_tracks SET title=? WHERE id=?').run(newTitle, id);
  res.redirect(redirectTo + (redirectTo.includes('?') ? '&' : '?') + 'notice=Audio+renamed');
});

router.post('/:id/edit', (req, res) => {
  const id = Number(req.params.id);
  const newTitle = (req.body.title || '').trim();
  const folderId = req.body.folder_id ? Number(req.body.folder_id) : null;
  const redirectTo = safeRedirectPath(req.body.redirect, '/audio');

  if (!newTitle) return res.redirect(redirectTo + (redirectTo.includes('?') ? '&' : '?') + 'error=Title+required');
  const track = audioManager.get(id);
  if (!track) return res.redirect(redirectTo + (redirectTo.includes('?') ? '&' : '?') + 'error=Track+not+found');

  const { db } = require('../db');
  const dup = db.prepare('SELECT 1 FROM audio_tracks WHERE title=? AND id<>?').get(newTitle, id);
  if (dup) return res.redirect(redirectTo + (redirectTo.includes('?') ? '&' : '?') + 'error=Title+already+exists');

  db.prepare('UPDATE audio_tracks SET title=?, folder_id=? WHERE id=?').run(newTitle, folderId, id);
  res.redirect(redirectTo + (redirectTo.includes('?') ? '&' : '?') + 'notice=Audio+updated');
});

router.post('/:id/normalize', (req, res) => {
  const id = Number(req.params.id);
  const track = audioManager.get(id);
  const redirectTo = safeRedirectPath(req.body.redirect, '/audio');
  if (!track) return res.redirect(redirectTo + (redirectTo.includes('?') ? '&' : '?') + 'error=Track+not+found');
  const filePath = audioManager.getFilePath(id);
  if (!filePath) return res.redirect(redirectTo + (redirectTo.includes('?') ? '&' : '?') + 'error=File+missing+on+disk');

  audioNormalizerService.startNormalization(id, track, filePath, {
    userId: getSessionUserId(req),
  });
  res.redirect(redirectTo + (redirectTo.includes('?') ? '&' : '?') + 'notice=Normalization+started+in+background');
});

router.post('/bulk-normalize', (req, res) => {
  const ids = req.body.ids;
  const redirectTo = safeRedirectPath(req.body.redirect, '/audio/cut');
  
  let idArray = [];
  if (Array.isArray(ids)) {
    idArray = ids.map(Number);
  } else if (typeof ids === 'string') {
    idArray = ids.split(',').map(Number);
  }

  if (idArray.length === 0) {
    if (req.xhr || (req.headers.accept && req.headers.accept.indexOf('json') > -1)) {
      return res.status(400).json({ ok: false, error: 'No audio selected' });
    }
    return res.redirect(redirectTo + (redirectTo.includes('?') ? '&' : '?') + 'error=No+audio+selected');
  }

  const count = audioNormalizerService.bulkNormalize(idArray, {
    userId: getSessionUserId(req),
  });

  if (req.xhr || (req.headers.accept && req.headers.accept.indexOf('json') > -1)) {
    return res.json({ ok: true, count });
  }

  res.redirect(redirectTo + (redirectTo.includes('?') ? '&' : '?') + 'notice=' + encodeURIComponent(`Normalization started for ${count} audio tracks.`));
});

// POST /audio/:id/analyze -> Start background loudness analysis (without normalising/transcoding)
router.post('/:id/analyze', (req, res) => {
  const id = Number(req.params.id);
  const track = audioManager.get(id);
  const redirectTo = safeRedirectPath(req.body.redirect, '/audio');
  if (!track) return res.redirect(redirectTo + (redirectTo.includes('?') ? '&' : '?') + 'error=Track+not+found');
  const filePath = audioManager.getFilePath(id);
  if (!filePath) return res.redirect(redirectTo + (redirectTo.includes('?') ? '&' : '?') + 'error=File+missing+on+disk');

  audioNormalizerService.startAnalysis(id, track, filePath, {
    userId: getSessionUserId(req),
  });
  res.redirect(redirectTo + (redirectTo.includes('?') ? '&' : '?') + 'notice=Loudness+analysis+started');
});

// GET /audio/:id/status -> Polling endpoint for status & logs
router.get('/:id/status', (req, res) => {
  const status = audioNormalizerService.getJobStatus(req.params.id);
  if (!status) return res.status(404).json({ error: 'Track not found' });
  res.json(status);
});

// POST /audio/:id/cancel -> Cancel running normalization/analysis
router.post('/:id/cancel', (req, res) => {
  const id = Number(req.params.id);
  const track = audioManager.get(id);
  const wasAnalyzing = track && track.status === 'analyzing';

  audioNormalizerService.cancelJob(id, {
    userId: getSessionUserId(req),
  });

  if (wasAnalyzing) {
    res.redirect('/audio?notice=Loudness+analysis+cancelled');
  } else {
    res.redirect('/audio?notice=Normalization+cancelled');
  }
});

// GET /audio/:id/metadata -> Detail info endpoint
router.get('/:id/metadata', (req, res) => {
  const track = audioManager.get(req.params.id);
  if (!track) return res.status(404).json({ error: 'Track not found' });
  res.json({
    ok: true,
    track,
  });
});

// -- Media serving (auth-protected) ---------------------------------------

function safeDownloadName(title, fallbackExt = 'mp3') {
  const clean = String(title || 'audio')
    .replace(/[^\x20-\x7E]/g, '')
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
  if (!/\.[a-z0-9]{2,5}$/i.test(clean)) return `${clean || 'audio'}.${fallbackExt}`;
  return clean;
}

// Download an audio track with a friendly filename.
router.get('/:id/download', (req, res) => {
  const track = audioManager.get(req.params.id);
  if (!track) return res.status(404).send('Not found');
  const filePath = audioManager.getFilePath(req.params.id);
  if (!filePath) return res.status(404).send('File missing');
  const ext = path.extname(track.filename).replace('.', '') || 'mp3';
  const downloadName = safeDownloadName(track.title, ext);
  res.download(filePath, downloadName);
});

// POST /audio/:id/analyze-ai -> Run AI-based analysis on the track
router.post('/:id/analyze-ai', async (req, res) => {
  const { db } = require('../db');
  const track = audioManager.get(req.params.id);
  if (!track) return res.status(404).json({ ok: false, error: 'Track tidak ditemukan' });

  const filePath = audioManager.getFilePath(track.id);
  if (!filePath) return res.status(404).json({ ok: false, error: 'File audio fisik tidak ditemukan' });

  try {
    const analysis = await aiService.analyzeTrack(filePath, track.title);
    
    // Save to DB
    db.prepare('UPDATE audio_tracks SET ai_analysis=? WHERE id=?').run(JSON.stringify(analysis), track.id);
    
    res.json({ ok: true, analysis });
  } catch (err) {
    console.error('AI Analysis Error:', redactErrorMessage(err));
    res.status(500).json({ ok: false, error: redactErrorMessage(err) || 'Gagal menjalankan analisis AI' });
  }
});

module.exports = router;
