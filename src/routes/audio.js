const express = require('express');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const audioManager = require('../audioManager');
const diskCheck = require('../diskCheck');
const audioNormalizerService = require('../services/audioNormalizerService');
const { safeRedirectPath, parsePathId, guardNumericParams, parseIdList } = require('../inputUtils');
const { validatePostedFields } = require('../postedFields');
const { annotateUsage } = require('../usageCounts');
const assetGuard = require('../assetGuard');

const router = express.Router();
// Path ids digit-only: /audio/1e3/delete must not delete track 1000.
guardNumericParams(router, ['id'], { back: '/audio', label: 'Audio' });



function getSessionUserId(req) {
  return req && req.session && req.session.userId ? Number(req.session.userId) : null;
}

// Multer storage for audio files — separate dir from videos.
const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, audioManager.audioDir),
  filename: (_req, file, cb) => {
    try { cb(null, assetGuard.reserveUniqueFilename(audioManager.audioDir, file.originalname)); }
    catch (e) { cb(e); }
  },
});

// One limit for both paths: URL import may not accept a larger file
// than direct upload does.
const MAX_AUDIO_BYTES = 2 * 1024 * 1024 * 1024; // 2 GB
const AUDIO_EXTS = ['.mp3', '.m4a', '.aac', '.wav', '.ogg', '.opus', '.flac', '.wma'];

const upload = multer({
  storage,
  limits: { fileSize: MAX_AUDIO_BYTES },
  fileFilter: (_req, file, cb) => {
    if (!audioManager.isSupportedFilename(file.originalname)) {
      return cb(new Error('Unsupported audio format (use mp3/m4a/aac/wav/ogg/opus/flac/wma)'));
    }
    cb(null, true);
  },
});

router.get('/', (req, res) => {
  const { db } = require('../db');
  const folderId = parsePathId(req.query.folder);
  const page = Math.max(1, Number(req.query.page) || 1);
  const perPage = 24;
  const offset = (page - 1) * perPage;

  const folders = db.prepare(`
    SELECT f.*, (SELECT COUNT(*) FROM audio_tracks a WHERE a.folder_id = f.id) AS audio_count
    FROM folders f WHERE f.type = 'audio' ORDER BY f.name ASC
  `).all();

  const unfolderedCount = db.prepare("SELECT COUNT(*) AS c FROM audio_tracks WHERE folder_id IS NULL").get().c;
  const totalAudioCount = db.prepare("SELECT COUNT(*) AS c FROM audio_tracks").get().c;
  let videoCount = 0; try { videoCount = db.prepare('SELECT COUNT(*) AS c FROM videos').get().c; } catch(_) {}
  let imageCount = 0; try { imageCount = db.prepare('SELECT COUNT(*) AS c FROM images').get().c; } catch(_) {}

  let tracks;
  let totalCount;
  if (folderId) {
    totalCount = db.prepare("SELECT COUNT(*) AS c FROM audio_tracks WHERE folder_id=?").get(folderId).c;
    tracks = db.prepare("SELECT * FROM audio_tracks WHERE folder_id=? ORDER BY created_at DESC LIMIT ? OFFSET ?").all(folderId, perPage, offset);
  } else {
    // Beranda Audio: hanya tampilkan audio yang belum dimasukkan ke folder (unfiled)
    totalCount = db.prepare("SELECT COUNT(*) AS c FROM audio_tracks WHERE folder_id IS NULL").get().c;
    tracks = db.prepare("SELECT * FROM audio_tracks WHERE folder_id IS NULL ORDER BY created_at DESC LIMIT ? OFFSET ?").all(perPage, offset);
  }

  const currentFolder = folderId ? db.prepare("SELECT * FROM folders WHERE id=? AND type='audio'").get(folderId) : null;
  const totalPages = Math.max(1, Math.ceil(totalCount / perPage));

  tracks = tracks.map(t => {
    t._readiness = audioManager.assessStreamReadiness(t);
    return t;
  });
  annotateUsage('audio', tracks);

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
  const { db } = require('../db');
  const wantsJson = req.xhr || (req.headers.accept && req.headers.accept.includes('application/json'));
  const postedMove = validatePostedFields(db, req.body || {}, { req, folderType: 'audio' });
  if (postedMove.error) {
    if (wantsJson) return res.status(400).json({ ok: false, error: postedMove.error });
    const backErr = safeRedirectPath(req.body.back, '/audio');
    return res.redirect(backErr + (backErr.includes('?') ? '&' : '?') + 'error=' + encodeURIComponent(postedMove.error));
  }
  const folder = assetGuard.resolveFolder(db, req.body.folder_id, 'audio');
  if (folder.error) {
    if (wantsJson) return res.status(400).json({ ok: false, error: folder.error });
    const backErr = safeRedirectPath(req.body.back, '/audio');
    return res.redirect(backErr + (backErr.includes('?') ? '&' : '?') + 'error=' + encodeURIComponent(folder.error));
  }
  const folderId = folder.folderId;
  const info = db.prepare('UPDATE audio_tracks SET folder_id=? WHERE id=?').run(folderId, audioId);
  if (info.changes === 0) {
    if (wantsJson) return res.status(404).json({ ok: false, error: 'Track not found' });
    const backErr = safeRedirectPath(req.body.back, '/audio');
    return res.redirect(backErr + (backErr.includes('?') ? '&' : '?') + 'error=Track+not+found');
  }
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
  const postedDel = validatePostedFields(db, req.body || {}, { req, folderType: 'audio' });
  if (postedDel.error) {
    if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
      return res.status(400).json({ ok: false, error: postedDel.error });
    }
    return res.redirect(redirect + (redirect.includes('?') ? '&' : '?') + 'error=' + encodeURIComponent(postedDel.error));
  }
  const folder = db.prepare("SELECT id FROM folders WHERE id=? AND type='audio'").get(folderId);
  if (!folder) {
    if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
      return res.status(404).json({ ok: false, error: 'Folder tidak ditemukan' });
    }
    return res.redirect(redirect + (redirect.includes('?') ? '&' : '?') + 'error=Folder+tidak+ditemukan');
  }
  // Move assets back to unfiled — termasuk baris legacy salah tipe
  // (video/image yang menunjuk folder audio ini), jangan sampai yatim.
  db.prepare('UPDATE videos SET folder_id=NULL WHERE folder_id=?').run(folderId);
  db.prepare('UPDATE audio_tracks SET folder_id=NULL WHERE folder_id=?').run(folderId);
  db.prepare('UPDATE images SET folder_id=NULL WHERE folder_id=?').run(folderId);
  db.prepare("DELETE FROM folders WHERE id=? AND type='audio'").run(folderId);
  if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
    return res.json({ ok: true });
  }
  res.redirect(redirect + (redirect.includes('?') ? '&' : '?') + 'notice=Folder+audio+berhasil+dihapus');
});

router.post('/folders/create', (req, res) => {
  const { db } = require('../db');
  const postedCreate = validatePostedFields(db, req.body || {},
    { req, folderType: 'audio', skip: ['type'] });
  if (postedCreate.error) {
    const redirect0 = safeRedirectPath(req.body.redirect || req.query.redirect, '/audio');
    if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
      return res.status(400).json({ ok: false, error: postedCreate.error });
    }
    return res.redirect(redirect0 + (redirect0.includes('?') ? '&' : '?') + 'error=' + encodeURIComponent(postedCreate.error));
  }
  const name = (req.body.name || '').trim();
  const redirect = safeRedirectPath(req.body.redirect || req.query.redirect, '/audio');
  if (!name) {
    if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
      return res.status(400).json({ ok: false, error: 'Nama folder harus diisi' });
    }
    return res.redirect(redirect + (redirect.includes('?') ? '&' : '?') + 'error=Nama+folder+harus+diisi');
  }
  if (req.body.type && String(req.body.type).trim() !== 'audio') {
    if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
      return res.status(400).json({ ok: false, error: 'Tipe folder tidak valid' });
    }
    return res.redirect(redirect + (redirect.includes('?') ? '&' : '?') + 'error=Tipe+folder+tidak+valid');
  }
  const created = assetGuard.createFolder(db, name, 'audio');
  if (created.error) {
    if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
      return res.status(400).json({ ok: false, error: created.error });
    }
    return res.redirect(redirect + (redirect.includes('?') ? '&' : '?') + 'error=' + encodeURIComponent(created.error));
  }
  if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
    return res.json({ ok: true, id: created.id, name: created.name });
  }
  res.redirect(redirect + (redirect.includes('?') ? '&' : '?') + 'notice=Folder+audio+berhasil+dibuat');
});

// Import audio from URL (Google Drive, direct link).
// Runs as a background job (same 2 GB cap as upload, overall + idle
// timeout, cancellable) so the request never hangs on a slow source.
router.post('/import-url', (req, res) => {
  const { url, title, folder_id } = req.body;
  const { db } = require('../db');
  const postedImport = validatePostedFields(db, req.body || {}, { req, folderType: 'audio' });
  if (postedImport.error) {
    if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
      return res.status(400).json({ ok: false, error: postedImport.error });
    }
    return res.redirect('/audio?error=' + encodeURIComponent(postedImport.error));
  }
  const folder = assetGuard.resolveFolder(db, folder_id, 'audio');
  if (folder.error) {
    return res.redirect('/audio?error=' + encodeURIComponent(folder.error));
  }
  const backBase = folder.folderId ? '/audio?folder=' + folder.folderId : '/audio';
  const sep = backBase.includes('?') ? '&' : '?';
  const wantsJson = req.xhr || (req.headers.accept && req.headers.accept.includes('json'));
  const fail = (msg) => wantsJson
    ? res.status(400).json({ ok: false, error: msg })
    : res.redirect(backBase + sep + 'error=' + encodeURIComponent(msg));
  if (!url || !url.trim()) return fail('URL audio harus diisi');
  try { diskCheck.ensureSpace(0, 'Audio Import'); }
  catch (e) { return fail(e.message); }
  try {
    const downloader = require('../downloader');
    const { jobId } = downloader.startFileImport({
      url: url.trim(),
      targetDir: audioManager.audioDir,
      defaultExt: '.mp3',
      maxBytes: MAX_AUDIO_BYTES,
      allowedExts: AUDIO_EXTS,
      timeoutMs: 2 * 60 * 60 * 1000,
      idleTimeoutMs: 120 * 1000,
      kind: 'audio',
      onComplete: (dl) => {
        // Folder bisa dihapus selagi download berjalan: validasi ulang
        // sebelum register, kalau tidak file jadi yatim. Throw di sini
        // membuat startFileImport membersihkan file hasil download.
        const folderNow = assetGuard.resolveFolder(db, folder.folderId, 'audio');
        if (folderNow.error) throw new Error(folderNow.error);
        const id = audioManager.register({
          title: assetGuard.nonEmptyTitle(title, dl.title || dl.filename),
          filename: dl.destFilename,
          size: dl.size,
          folderId: folderNow.folderId,
        });
        // Undo if a cancel lands while registration runs. remove()
        // can refuse (track already used by a running stream); the
        // import file is deleted either way, so fall back to deleting
        // the row directly rather than leaving it pointing at a
        // missing file.
        return () => {
          const result = audioManager.remove(id);
          if (!result || !result.ok) {
            db.prepare('DELETE FROM playlist_audio_items WHERE audio_id=?').run(id);
            db.prepare('DELETE FROM audio_tracks WHERE id=?').run(id);
          }
        };
      },
    });
    if (wantsJson) {
      return res.json({
        ok: true, jobId,
        progressUrl: '/audio/import/' + jobId + '/progress',
        cancelUrl: '/audio/import/' + jobId + '/cancel',
      });
    }
    res.redirect(backBase + sep + 'notice=' + encodeURIComponent('Import audio dimulai di background'));
  } catch (e) {
    fail(e.message || 'Gagal mengunduh audio');
  }
});

router.get('/import/:jobId/progress', (req, res) => {
  const downloader = require('../downloader');
  const progress = downloader.getProgress(req.params.jobId, 'audio');
  if (!progress) return res.json({ status: 'unknown', percent: null });
  res.json(progress);
});

router.post('/import/:jobId/cancel', (req, res) => {
  const downloader = require('../downloader');
  res.json({ ok: downloader.cancel(req.params.jobId, 'audio') });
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
    const { db } = require('../db');
    const postedUp = validatePostedFields(db, req.body || {}, { req, folderType: 'audio' });
    if (postedUp.error) {
      if (req.file) { try { fs.unlinkSync(path.join(audioManager.audioDir, req.file.filename)); } catch (_) {} }
      return res.redirect('/audio?error=' + encodeURIComponent(postedUp.error));
    }
    if (!req.file) return res.redirect('/audio?error=No+file+uploaded');
    const folder = assetGuard.resolveFolder(db, req.body.folder_id, 'audio');
    if (folder.error) {
      try { fs.unlinkSync(path.join(audioManager.audioDir, req.file.filename)); } catch (_) {}
      return res.redirect('/audio?error=' + encodeURIComponent(folder.error));
    }
    const title = assetGuard.nonEmptyTitle(req.body.title, req.file.originalname);
    try {
      audioManager.register({
        title,
        filename: req.file.filename,
        size: req.file.size,
        folderId: folder.folderId,
      });
      const back = folder.folderId ? '/audio?folder=' + folder.folderId + '&notice=Audio+uploaded' : '/audio?notice=Audio+uploaded';
      res.redirect(back);
    } catch (e) {
      // Best-effort cleanup if register fails.
      try { fs.unlinkSync(path.join(audioManager.audioDir, req.file.filename)); } catch (_) {}
      res.redirect('/audio?error=' + encodeURIComponent(e.message));
    }
  });
});

router.post('/bulk-delete', (req, res) => {
  const redirectTo = safeRedirectPath(req.body.redirect, '/audio');
  const wantsJson = req.xhr || (req.headers.accept && req.headers.accept.indexOf('json') > -1);
  const fail = (msg) => wantsJson
    ? res.status(400).json({ ok: false, error: msg })
    : res.redirect(redirectTo + (redirectTo.includes('?') ? '&' : '?') + 'error=' + encodeURIComponent(msg));
  // Strict id list, rejected whole before any delete: map(Number)
  // turned '1e3' into track 1000 and dropped junk tokens silently.
  const posted = validatePostedFields(require('../db').db, req.body, { req, folderType: 'audio', allowGhostLists: ['ids'] });
  if (posted.error) return fail(posted.error);
  const parsed = parseIdList(req.body.ids);
  if (parsed.error) return fail('Daftar audio tidak valid. Tidak ada audio yang dihapus.');
  if (parsed.ids.length === 0) return fail('No audio selected');

  let deletedCount = 0;
  for (const id of parsed.ids) {
    const result = audioManager.remove(id);
    if (result.ok) deletedCount++;
  }
  // All-ghost selection is an error, not a "0 deleted" success.
  if (deletedCount === 0) return fail('Audio tidak ditemukan. Tidak ada audio yang dihapus.');

  if (wantsJson) {
    return res.json({ ok: true, count: deletedCount });
  }
  res.redirect(redirectTo + (redirectTo.includes('?') ? '&' : '?') + 'notice=' + encodeURIComponent(`${deletedCount} audio deleted`));
});

router.post('/:id/delete', (req, res) => {
  const redirectTo = safeRedirectPath(req.body.redirect, '/audio');
  const postedDel = validatePostedFields(require('../db').db, req.body || {}, { req, folderType: 'audio' });
  if (postedDel.error) {
    if (req.xhr || (req.headers.accept && req.headers.accept.includes('json')) || req.is('json')) {
      return res.status(400).json({ ok: false, error: postedDel.error });
    }
    return res.redirect(redirectTo + (redirectTo.includes('?') ? '&' : '?') + 'error=' + encodeURIComponent(postedDel.error));
  }
  const result = audioManager.remove(req.params.id);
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
  const postedRename = validatePostedFields(require('../db').db, req.body || {}, { req, folderType: 'audio' });
  if (postedRename.error) return res.redirect(redirectTo + (redirectTo.includes('?') ? '&' : '?') + 'error=' + encodeURIComponent(postedRename.error));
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
  const redirectTo = safeRedirectPath(req.body.redirect, '/audio');
  const postedEdit = validatePostedFields(require('../db').db, req.body || {}, { req, folderType: 'audio' });
  if (postedEdit.error) return res.redirect(redirectTo + (redirectTo.includes('?') ? '&' : '?') + 'error=' + encodeURIComponent(postedEdit.error));

  if (!newTitle) return res.redirect(redirectTo + (redirectTo.includes('?') ? '&' : '?') + 'error=Title+required');
  const { db: dbEdit } = require('../db');
  const folder = assetGuard.resolveFolder(dbEdit, req.body.folder_id, 'audio');
  if (folder.error) return res.redirect(redirectTo + (redirectTo.includes('?') ? '&' : '?') + 'error=' + encodeURIComponent(folder.error));
  const folderId = folder.folderId;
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
  const redirectTo = safeRedirectPath(req.body.redirect, '/audio');
  const postedNorm = validatePostedFields(require('../db').db, req.body || {}, { req, folderType: 'audio' });
  if (postedNorm.error) return res.redirect(redirectTo + (redirectTo.includes('?') ? '&' : '?') + 'error=' + encodeURIComponent(postedNorm.error));
  const track = audioManager.get(id);
  if (!track) return res.redirect(redirectTo + (redirectTo.includes('?') ? '&' : '?') + 'error=Track+not+found');
  const filePath = audioManager.getFilePath(id);
  if (!filePath) return res.redirect(redirectTo + (redirectTo.includes('?') ? '&' : '?') + 'error=File+missing+on+disk');

  const pre = audioNormalizerService.canStart(id, { normalize: true });
  if (!pre.ok) {
    return res.redirect(redirectTo + (redirectTo.includes('?') ? '&' : '?') + 'error=' + encodeURIComponent(pre.error));
  }
  audioNormalizerService.startNormalization(id, track, filePath, {
    userId: getSessionUserId(req),
  });
  res.redirect(redirectTo + (redirectTo.includes('?') ? '&' : '?') + 'notice=Normalization+started+in+background');
});

router.post('/bulk-normalize', (req, res) => {
  const redirectTo = safeRedirectPath(req.body.redirect, '/audio');
  const wantsJson = req.xhr || (req.headers.accept && req.headers.accept.indexOf('json') > -1);
  const fail = (msg) => wantsJson
    ? res.status(400).json({ ok: false, error: msg })
    : res.redirect(redirectTo + (redirectTo.includes('?') ? '&' : '?') + 'error=' + encodeURIComponent(msg));
  // Strict id list (see bulk-delete): '1e3' must not normalize 1000.
  const posted = validatePostedFields(require('../db').db, req.body, { req, folderType: 'audio', allowGhostLists: ['ids'] });
  if (posted.error) return fail(posted.error);
  const parsed = parseIdList(req.body.ids);
  if (parsed.error) return fail('Daftar audio tidak valid. Tidak ada audio yang dinormalisasi.');
  if (parsed.ids.length === 0) return fail('No audio selected');

  const count = audioNormalizerService.bulkNormalize(parsed.ids, {
    userId: getSessionUserId(req),
  });
  // Nothing started (all ghost / in use / processing) is an error,
  // not a success notice.
  if (count === 0) {
    return fail('Tidak ada audio yang dinormalisasi (tidak ditemukan, sedang diproses, atau dipakai stream).');
  }
  if (wantsJson) {
    return res.json({ ok: true, count });
  }
  res.redirect(redirectTo + (redirectTo.includes('?') ? '&' : '?') + 'notice=' + encodeURIComponent(`Normalization started for ${count} audio tracks (yang sedang diproses/dipakai stream dilewati).`));
});

// POST /audio/:id/analyze -> Start background loudness analysis (without normalising/transcoding)
router.post('/:id/analyze', (req, res) => {
  const id = Number(req.params.id);
  const redirectTo = safeRedirectPath(req.body.redirect, '/audio');
  const postedAnalyze = validatePostedFields(require('../db').db, req.body || {}, { req, folderType: 'audio' });
  if (postedAnalyze.error) return res.redirect(redirectTo + (redirectTo.includes('?') ? '&' : '?') + 'error=' + encodeURIComponent(postedAnalyze.error));
  const track = audioManager.get(id);
  if (!track) return res.redirect(redirectTo + (redirectTo.includes('?') ? '&' : '?') + 'error=Track+not+found');
  const filePath = audioManager.getFilePath(id);
  if (!filePath) return res.redirect(redirectTo + (redirectTo.includes('?') ? '&' : '?') + 'error=File+missing+on+disk');

  const pre = audioNormalizerService.canStart(id, { normalize: false });
  if (!pre.ok) {
    return res.redirect(redirectTo + (redirectTo.includes('?') ? '&' : '?') + 'error=' + encodeURIComponent(pre.error));
  }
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
  // Ghost track with no job: an error, not a "cancelled" success.
  // An existing track with no running job stays idempotent.
  if (!track && !audioNormalizerService.getJobStatus(id)) {
    if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
      return res.status(404).json({ ok: false, error: 'Audio tidak ditemukan' });
    }
    return res.redirect('/audio?error=' + encodeURIComponent('Audio tidak ditemukan'));
  }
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

module.exports = router;
