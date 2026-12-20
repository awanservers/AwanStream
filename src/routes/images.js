const express = require('express');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const mediaProbe = require('../mediaProbe');
const diskCheck = require('../diskCheck');
const { safeRedirectPath, parsePathId, guardNumericParams, parseIdList } = require('../inputUtils');
const { validatePostedFields } = require('../postedFields');
const assetGuard = require('../assetGuard');
const { scheduleReprobe, cancelReprobe, planBootReprobe } = require('../reprobe');
const { isSafeId } = require('../exactId');

const router = express.Router();
// Path ids digit-only: /images/1e3/delete must not delete image 1000.
guardNumericParams(router, ['id'], { back: '/images', label: 'Gambar' });
const imagesDir = path.join(__dirname, '..', '..', 'public', 'uploads', 'images');

// Ensure image upload directory exists
if (!fs.existsSync(imagesDir)) {
  fs.mkdirSync(imagesDir, { recursive: true });
}

// Multer storage configuration
const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, imagesDir),
  filename: (_req, file, cb) => {
    try { cb(null, assetGuard.reserveUniqueFilename(imagesDir, file.originalname)); }
    catch (e) { cb(e); }
  },
});


// MIME type is derived ONLY from the file extension allowlist — never from
// the client-supplied mimetype, which an attacker can set to text/html to
// get stored XSS when the file is later served inline.
const IMAGE_MIME_BY_EXT = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
};

function imageMimeForFilename(filename) {
  return IMAGE_MIME_BY_EXT[path.extname(String(filename || '')).toLowerCase()] || null;
}

const fileFilter = (_req, file, cb) => {
  if (imageMimeForFilename(file.originalname)) {
    cb(null, true);
  } else {
    cb(new Error('Hanya file gambar (JPG, PNG, WEBP, GIF, SVG, BMP) yang diizinkan'));
  }
};

// One limit for both paths: URL import may not accept a larger file
// than direct upload does.
const MAX_IMAGE_BYTES = 50 * 1024 * 1024; // 50MB max per image
const IMAGE_EXTS = Object.keys(IMAGE_MIME_BY_EXT);

const upload = multer({
  storage,
  fileFilter,
  limits: { fileSize: MAX_IMAGE_BYTES },
});



// Verify one stored image row. Queue-full keeps the download as
// 'unverified' (out of every picker, not served) and re-probes with
// backoff; a genuinely fake/mislabeled file ends 'error' + removed; a
// real file under a lying extension is renamed honestly and re-checked.
// Returns 'uploaded' | 'unverified' | 'error'.
async function verifyImageRow(id, attempt = 0, opts = {}) {
  const { db } = require('../db');
  const row = db.prepare('SELECT * FROM images WHERE id=?').get(id);
  if (!row) return 'error';
  // Stale re-probe guard: only unverified rows are (re-)verified. A timer
  // firing after the image already settled must not demote a healthy
  // 'uploaded' image to unverified (queue-full) or error+delete it.
  if (row.status === 'uploaded') return 'uploaded';
  if (row.status === 'error') return 'error';
  let filename = row.filename;
  let filePath = path.join(imagesDir, path.basename(filename));
  const stillUnverified = () => {
    const cur = db.prepare('SELECT status FROM images WHERE id=?').get(id);
    return !!cur && cur.status === 'unverified';
  };
  try {
    if (!fs.existsSync(filePath)) {
      db.prepare(`UPDATE images SET status='error', last_error=?
        WHERE id=? AND status='unverified'`)
        .run('File gambar tidak ditemukan di disk', id);
      return 'error';
    }
    let validation;
    try {
      validation = await mediaProbe.validateContent(filePath, 'image', opts);
    } catch (e) {
      if (!stillUnverified()) {
        const cur = db.prepare('SELECT status FROM images WHERE id=?').get(id);
        return cur && cur.status === 'uploaded' ? 'uploaded' : 'error';
      }
      db.prepare(`UPDATE images SET status='unverified', last_error=?
        WHERE id=? AND status='unverified'`)
        .run(`File belum terverifikasi: ${e.message}. Probe ulang otomatis.`, id);
      scheduleImageReprobe(id, attempt + 1);
      return 'unverified';
    }
    if (!stillUnverified()) {
      const cur = db.prepare('SELECT status FROM images WHERE id=?').get(id);
      return cur && cur.status === 'uploaded' ? 'uploaded' : 'error';
    }
    if (!validation.ok && validation.probe && validation.video) {
      const honestExt = mediaProbe.imageExtForCodec(validation.video.codec_name);
      if (honestExt && path.extname(filename).toLowerCase() !== honestExt) {
        const candidate = filename.replace(/\.[^.]+$/, '') + honestExt;
        if (!fs.existsSync(path.join(imagesDir, candidate))) {
          fs.renameSync(filePath, path.join(imagesDir, candidate));
          filename = candidate;
          filePath = path.join(imagesDir, candidate);
          db.prepare(`UPDATE images SET filename=?
            WHERE id=? AND status='unverified'`).run(filename, id);
          return verifyImageRow(id, attempt, opts);
        }
      }
    }
    if (!validation.ok) {
      const upd = db.prepare(`UPDATE images SET status='error', last_error=?
        WHERE id=? AND status='unverified'`).run(validation.error, id);
      if (upd.changes > 0) { try { fs.unlinkSync(filePath); } catch (_) {} }
      return 'error';
    }
    const upd = db.prepare(`UPDATE images
      SET width=?, height=?, mime_type=?, status='uploaded', last_error=NULL
      WHERE id=? AND status='unverified'`).run(
      validation.width, validation.height, imageMimeForFilename(filename), id);
    if (upd.changes === 0) {
      // Row deleted while verifying: remove the orphan. Row settled by
      // someone else meanwhile: its file is not ours to delete.
      const cur = db.prepare('SELECT status FROM images WHERE id=?').get(id);
      if (!cur) { try { fs.unlinkSync(filePath); } catch (_) {} }
      return cur && cur.status === 'uploaded' ? 'uploaded' : 'error';
    }
    return 'uploaded';
  } catch (e) {
    // Unexpected failure (rename/DB/fs race): an unverified image must
    // not sit stuck forever with no timer — record why and re-probe
    // with backoff, exactly like the queue-full path.
    try {
      if (stillUnverified()) {
        db.prepare(`UPDATE images SET last_error=?
          WHERE id=? AND status='unverified'`)
          .run(`Verifikasi gambar tertunda: ${e.message}. Probe ulang otomatis.`, id);
        scheduleImageReprobe(id, attempt + 1);
        return 'unverified';
      }
    } catch (_) {}
    const cur = db.prepare('SELECT status FROM images WHERE id=?').get(id);
    return cur && cur.status === 'uploaded' ? 'uploaded' : 'error';
  }
}

function scheduleImageReprobe(id, attempt = 0) {
  if (!isSafeId(id)) {
    console.error('[images] Reprobe gambar tidak dijadwalkan: id '
      + String(id) + ' bukan integer aman dan bisa menunjuk '
      + 'gambar lain.');
    return false;
  }
  return scheduleReprobe(`image:${Number(id)}`, attempt,
    (a) => verifyImageRow(Number(id), a));
}

function reconcileOnBoot() {
  try {
    const { db } = require('../db');
    const rows = db.prepare(
      "SELECT id, (SELECT COUNT(*) FROM images t2 "
      + "WHERE t2.id IS images.id) AS dupCount "
      + "FROM images WHERE status='unverified'",
    ).safeIntegers(true).all();
    const plan = planBootReprobe(rows);
    for (const skip of plan.skipped) {
      console.error('[images] Gambar unverified tidak di-reprobe '
        + 'saat boot: ' + skip.reason + '; perbaiki id gambar '
        + 'itu manual. Gambar dibiarkan unverified.');
    }
    for (const id of plan.ids) scheduleImageReprobe(id, 0);
  } catch (err) {
    console.error('[images] Penjadwalan reprobe gambar unverified '
      + 'saat boot gagal: '
      + (err && err.message ? err.message : String(err))
      + '. Gambar unverified bisa tetap tidak terverifikasi sampai '
      + 'diperiksa manual.');
  }
}

// ── GET /images ──
router.get('/', (req, res) => {
  const { db } = require('../db');
  const folderId = parsePathId(req.query.folder);
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const perPage = 25;
  const offset = (page - 1) * perPage;

  // Load folders of type 'image' with image counts
  const folders = db.prepare(`
    SELECT f.*, (SELECT COUNT(*) FROM images i WHERE i.folder_id = f.id) AS image_count
    FROM folders f WHERE f.type = 'image' ORDER BY f.name ASC
  `).all();

  const totalImageCount = db.prepare('SELECT COUNT(*) AS c FROM images').get().c;
  const unfolderedCount = db.prepare('SELECT COUNT(*) AS c FROM images WHERE folder_id IS NULL').get().c;

  let videoCount = 0;
  try { videoCount = db.prepare('SELECT COUNT(*) AS c FROM videos').get().c; } catch (_) {}
  let audioCount = 0;
  try { audioCount = db.prepare("SELECT COUNT(*) AS c FROM audio_tracks").get().c; } catch (_) {}

  // Badge pemakaian: berapa grup thumbnail yang memakai gambar ini.
  const usageSelect = `images.*,
    (SELECT COUNT(DISTINCT pti.playlist_id) FROM playlist_thumbnail_items pti
     WHERE pti.image_id = images.id) AS usage_thumbnail_count`;
  let images;
  let totalCount = 0;
  if (folderId) {
    totalCount = db.prepare('SELECT COUNT(*) AS c FROM images WHERE folder_id=?').get(folderId).c;
    images = db.prepare(
      `SELECT ${usageSelect} FROM images WHERE folder_id=? ORDER BY created_at DESC LIMIT ? OFFSET ?`
    ).all(folderId, perPage, offset);
  } else {
    // Beranda Images: unfiled images
    totalCount = db.prepare('SELECT COUNT(*) AS c FROM images WHERE folder_id IS NULL').get().c;
    images = db.prepare(
      `SELECT ${usageSelect} FROM images WHERE folder_id IS NULL ORDER BY created_at DESC LIMIT ? OFFSET ?`
    ).all(perPage, offset);
  }

  const currentFolder = folderId ? db.prepare("SELECT * FROM folders WHERE id=? AND type='image'").get(folderId) : null;
  const totalPages = Math.max(1, Math.ceil(totalCount / perPage));

  res.render('images', {
    title: 'Manajer Aset',
    activeNav: 'images',
    pageTitle: 'Manajer Aset',
    pageSubtitle: '',
    images,
    folders,
    currentFolder,
    folderFilter: folderId ? String(folderId) : '',
    totalCount,
    totalImageCount,
    unfolderedCount,
    videoCount,
    audioCount,
    page,
    totalPages,
    perPage,
    error: req.query.error || null,
    notice: req.query.notice || null,
  });
});

// ── POST /images/upload ──
router.post('/upload', (req, res) => {
  // Pre-check disk before letting multer drain the request body to disk
  // (same pattern as the video/audio upload routes).
  const cl = Number(req.headers['content-length']) || 0;
  if (cl > 0) {
    try { diskCheck.ensureSpace(cl, 'Image upload'); }
    catch (e) {
      if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
        return res.status(400).json({ ok: false, error: e.message });
      }
      return res.redirect('/images?error=' + encodeURIComponent(e.message));
    }
  }
  upload.array('files', 50)(req, res, async (err) => {
    if (err) {
      const msg = err.message || 'Gagal mengupload gambar';
      if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
        return res.status(400).json({ ok: false, error: msg });
      }
      return res.redirect('/images?error=' + encodeURIComponent(msg));
    }

    const files = req.files || [];
    if (!files || files.length === 0) {
      if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
        return res.status(400).json({ ok: false, error: 'Tidak ada file yang dipilih' });
      }
      return res.redirect('/images?error=Pilih+minimal+satu+gambar');
    }

    const { db } = require('../db');
    const postedUp = validatePostedFields(db, req.body || {}, { req, folderType: 'image' });
    if (postedUp.error) {
      for (const f of files) { try { fs.unlinkSync(f.path); } catch (_) {} }
      if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
        return res.status(400).json({ ok: false, error: postedUp.error });
      }
      return res.redirect('/images?error=' + encodeURIComponent(postedUp.error));
    }
    const rawFolder = (req.body.folder_id !== undefined && String(req.body.folder_id).trim() !== '')
      ? req.body.folder_id : req.query.folder;
    const folder = assetGuard.resolveFolder(db, rawFolder, 'image');
    if (folder.error) {
      for (const f of files) { try { fs.unlinkSync(f.path); } catch (_) {} }
      if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
        return res.status(400).json({ ok: false, error: folder.error });
      }
      return res.redirect('/images?error=' + encodeURIComponent(folder.error));
    }
    const validFolderId = folder.folderId;

    const insertStmt = db.prepare(`
      INSERT INTO images (title, filename, size_bytes, width, height, mime_type, folder_id)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);

    // Validate actual content (async, bounded probe queue): a fake or
    // mislabeled image is rejected and removed, never stored.
    let uploadedCount = 0;
    let unverifiedCount = 0;
    const rejected = [];
    for (const f of files) {
      let validation;
      try {
        validation = await mediaProbe.validateContent(f.path, 'image', mediaProbe.INTERACTIVE);
      } catch (e) {
        // Queue full: keep the file tracked as 'unverified' (never in a
        // picker, never served) and re-probe, instead of deleting it.
        try {
          const info = db.prepare(`
            INSERT INTO images (title, filename, size_bytes, width, height, mime_type, folder_id, status, last_error)
            VALUES (?, ?, ?, 0, 0, ?, ?, 'unverified', ?)
          `).run(assetGuard.nonEmptyTitle(path.parse(f.originalname).name, null, 'Gambar'),
            f.filename, f.size || 0,
            imageMimeForFilename(f.filename), validFolderId,
            `File belum terverifikasi: ${e.message}. Probe ulang otomatis.`);
          scheduleImageReprobe(Number(info.lastInsertRowid), 0);
          unverifiedCount++;
        } catch (insertErr) {
          rejected.push(`${f.originalname}: ${insertErr.message}`);
          try { fs.unlinkSync(f.path); } catch (_) {}
        }
        continue;
      }
      if (!validation.ok) {
        rejected.push(`${f.originalname}: ${validation.error}`);
        try { fs.unlinkSync(f.path); } catch (_) {}
        continue;
      }
      const title = assetGuard.nonEmptyTitle(path.parse(f.originalname).name, null, 'Gambar');
      try {
        insertStmt.run(title, f.filename, f.size || 0, validation.width, validation.height, imageMimeForFilename(f.filename), validFolderId);
        uploadedCount++;
      } catch (e) {
        rejected.push(`${f.originalname}: ${e.message}`);
        try { fs.unlinkSync(f.path); } catch (_) {}
      }
    }

    if (uploadedCount === 0 && unverifiedCount === 0) {
      const msg = rejected.length
        ? `Semua gambar ditolak. ${rejected[0]}`
        : 'Tidak ada gambar yang berhasil diupload';
      if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
        return res.status(400).json({ ok: false, error: msg, rejected });
      }
      return res.redirect('/images?error=' + encodeURIComponent(msg));
    }

    const redirectUrl = validFolderId ? `/images?folder=${validFolderId}` : '/images';
    if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
      return res.json({ ok: true, count: uploadedCount, unverified: unverifiedCount, rejected });
    }
    const noticeMsg = [
      uploadedCount ? `${uploadedCount} gambar berhasil diupload` : null,
      unverifiedCount ? `${unverifiedCount} gambar menunggu verifikasi (probe ulang otomatis)` : null,
      rejected.length ? `${rejected.length} ditolak (${rejected[0]})` : null,
    ].filter(Boolean).join(', ');
    res.redirect(redirectUrl + (redirectUrl.includes('?') ? '&' : '?') + 'notice=' + encodeURIComponent(noticeMsg));
  });
});

// ── POST /images/import-url ──
// Runs as a background job (same 50 MB cap as upload, overall + idle
// timeout, cancellable) so the request never hangs on a slow source.
router.post('/import-url', (req, res) => {
  const { url, title, folder_id } = req.body;
  const { db: dbFolder } = require('../db');
  const postedImport = validatePostedFields(dbFolder, req.body || {}, { req, folderType: 'image' });
  if (postedImport.error) {
    if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
      return res.status(400).json({ ok: false, error: postedImport.error });
    }
    return res.redirect('/images?error=' + encodeURIComponent(postedImport.error));
  }
  const folder = assetGuard.resolveFolder(dbFolder, folder_id, 'image');
  if (folder.error) {
    return res.redirect('/images?error=' + encodeURIComponent(folder.error));
  }
  const backBase = folder.folderId ? `/images?folder=${folder.folderId}` : '/images';
  const sep = backBase.includes('?') ? '&' : '?';
  const wantsJson = req.xhr || (req.headers.accept && req.headers.accept.includes('json'));
  const fail = (msg) => wantsJson
    ? res.status(400).json({ ok: false, error: msg })
    : res.redirect(backBase + sep + 'error=' + encodeURIComponent(msg));
  if (!url || !url.trim()) return fail('URL gambar harus diisi');
  try { diskCheck.ensureSpace(0, 'Image Import'); }
  catch (e) { return fail(e.message); }
  try {
    const { db } = require('../db');
    const downloader = require('../downloader');
    const { jobId } = downloader.startFileImport({
      url: url.trim(),
      targetDir: imagesDir,
      defaultExt: '.jpg',
      maxBytes: MAX_IMAGE_BYTES,
      allowedExts: IMAGE_EXTS,
      timeoutMs: 15 * 60 * 1000,
      idleTimeoutMs: 60 * 1000,
      kind: 'image',
      onComplete: async (dl) => {
        const mime = imageMimeForFilename(dl.destFilename);
        if (!mime) {
          throw new Error('Format gambar tidak didukung (JPG, PNG, WEBP, GIF, SVG, BMP)');
        }
        // Folder bisa dihapus selagi download berjalan: validasi ulang
        // sebelum INSERT, kalau tidak file jadi yatim. Throw di sini
        // membuat startFileImport membersihkan file hasil download.
        const folderNow = assetGuard.resolveFolder(db, folder.folderId, 'image');
        if (folderNow.error) throw new Error(folderNow.error);
        // Track the download in DB BEFORE validating: queue-full then
        // keeps it as 'unverified' + re-probe instead of deleting the
        // download or leaving an orphan file with no row.
        const info = db.prepare(`
          INSERT INTO images (title, filename, size_bytes, width, height, mime_type, folder_id, status)
          VALUES (?, ?, ?, 0, 0, ?, ?, 'unverified')
        `).run(assetGuard.nonEmptyTitle(title, dl.title, 'Gambar'), dl.destFilename, dl.size,
          mime, folderNow.folderId);
        const imageId = Number(info.lastInsertRowid);
        // Undo if a cancel lands while verification runs: verify may
        // have renamed the file honestly, so delete by the row's
        // current filename, not dl.destPath.
        const undo = () => {
          cancelReprobe(`image:${imageId}`);
          const row = db.prepare('SELECT filename FROM images WHERE id=?').get(imageId);
          db.prepare('DELETE FROM images WHERE id=?').run(imageId);
          if (row && row.filename) {
            try { fs.unlinkSync(path.join(imagesDir, path.basename(row.filename))); } catch (_) {}
          }
        };
        const result = await verifyImageRow(imageId, 0, mediaProbe.INTERACTIVE);
        if (result === 'error') {
          const row = db.prepare('SELECT last_error FROM images WHERE id=?').get(imageId);
          throw new Error((row && row.last_error) || 'Gambar tidak valid');
        }
        return undo;
      },
    });
    if (wantsJson) {
      return res.json({
        ok: true, jobId,
        progressUrl: '/images/import/' + jobId + '/progress',
        cancelUrl: '/images/import/' + jobId + '/cancel',
      });
    }
    res.redirect(backBase + sep + 'notice=' + encodeURIComponent('Import gambar dimulai di background'));
  } catch (e) {
    fail(e.message || 'Gagal mengunduh gambar');
  }
});

router.get('/import/:jobId/progress', (req, res) => {
  const downloader = require('../downloader');
  const progress = downloader.getProgress(req.params.jobId, 'image');
  if (!progress) return res.json({ status: 'unknown', percent: null });
  res.json(progress);
});

router.post('/import/:jobId/cancel', (req, res) => {
  const downloader = require('../downloader');
  res.json({ ok: downloader.cancel(req.params.jobId, 'image') });
});

// ── GET /images/:id/file ──
router.get('/:id/file', (req, res) => {
  const { db } = require('../db');
  const img = db.prepare('SELECT * FROM images WHERE id=?').get(Number(req.params.id));
  if (!img) return res.status(404).send('Gambar tidak ditemukan');
  if (img.status === 'unverified' || img.status === 'error') {
    return res.status(409).send('Gambar belum terverifikasi');
  }
  const safeFilename = path.basename(img.filename);
  const filePath = path.join(imagesDir, safeFilename);
  if (!fs.existsSync(filePath)) return res.status(404).send('File gambar tidak ada di server');

  // Never trust the stored/client mime_type: derive it from the extension
  // allowlist so a legacy row (e.g. evil.png saved as text/html) can no
  // longer be served as HTML on this origin.
  const mime = imageMimeForFilename(safeFilename);
  const dispositionName = safeFilename.replace(/["\r\n]/g, '_');

  if (mime === 'image/svg+xml') {
    res.setHeader('Content-Type', 'image/svg+xml');
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Disposition', `attachment; filename="${dispositionName}"`);
    return res.sendFile(filePath, { maxAge: '7d' });
  }

  if (!mime) {
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Disposition', `attachment; filename="${dispositionName}"`);
    return res.sendFile(filePath, { maxAge: '7d' });
  }

  res.setHeader('Content-Type', mime);
  res.setHeader('Content-Disposition', 'inline');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.sendFile(filePath, { maxAge: '7d' });
});

// ── POST /images/:id/delete ──
router.post('/:id/delete', (req, res) => {
  const { db } = require('../db');
  const imgId = Number(req.params.id);
  const redirectTo = safeRedirectPath(req.body.redirect || req.query.redirect, '/images');
  const postedDel = validatePostedFields(db, req.body || {}, { req, folderType: 'image' });
  if (postedDel.error) {
    if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
      return res.status(400).json({ ok: false, error: postedDel.error });
    }
    return res.redirect(redirectTo + (redirectTo.includes('?') ? '&' : '?') + 'error=' + encodeURIComponent(postedDel.error));
  }
  const img = db.prepare('SELECT * FROM images WHERE id=?').get(imgId);

  if (!img) {
    if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
      return res.status(404).json({ ok: false, error: 'Gambar tidak ditemukan' });
    }
    return res.redirect(redirectTo + (redirectTo.includes('?') ? '&' : '?') + 'error=Gambar+tidak+ditemukan');
  }

  // Lapor jujur: gagal hapus file/row = error, bukan sukses palsu.
  // Row dipertahankan kalau file gagal dihapus supaya bisa dicoba lagi.
  try {
    const filePath = path.join(imagesDir, path.basename(img.filename));
    try { fs.unlinkSync(filePath); }
    catch (e) { if (e.code !== 'ENOENT') throw e; }
    const info = db.prepare('DELETE FROM images WHERE id=?').run(imgId);
    if (info.changes === 0) throw new Error('Gambar tidak ditemukan');
    cancelReprobe(`image:${imgId}`);
  } catch (err) {
    console.error('Error deleting image:', err.message);
    if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
      return res.status(500).json({ ok: false, error: 'Gagal menghapus gambar: ' + err.message });
    }
    return res.redirect(redirectTo + (redirectTo.includes('?') ? '&' : '?') + 'error=' + encodeURIComponent('Gagal menghapus gambar: ' + err.message));
  }

  if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
    return res.json({ ok: true });
  }
  res.redirect(redirectTo + (redirectTo.includes('?') ? '&' : '?') + 'notice=Gambar+berhasil+dihapus');
});

// ── POST /images/:id/rename ──
router.post('/:id/rename', (req, res) => {
  const { db } = require('../db');
  const imgId = Number(req.params.id);
  const newTitle = (req.body.title || '').trim();
  const redirectTo = safeRedirectPath(req.body.redirect || req.query.redirect, '/images');
  const postedRename = validatePostedFields(db, req.body || {}, { req, folderType: 'image' });
  if (postedRename.error) {
    if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
      return res.status(400).json({ ok: false, error: postedRename.error });
    }
    return res.redirect(redirectTo + (redirectTo.includes('?') ? '&' : '?') + 'error=' + encodeURIComponent(postedRename.error));
  }

  if (!newTitle) {
    if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
      return res.status(400).json({ ok: false, error: 'Nama judul tidak boleh kosong' });
    }
    return res.redirect(redirectTo + (redirectTo.includes('?') ? '&' : '?') + 'error=Nama+judul+tidak+boleh+kosong');
  }

  const info = db.prepare('UPDATE images SET title=? WHERE id=?').run(newTitle, imgId);
  if (info.changes === 0) {
    if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
      return res.status(404).json({ ok: false, error: 'Gambar tidak ditemukan' });
    }
    return res.redirect(redirectTo + (redirectTo.includes('?') ? '&' : '?') + 'error=Gambar+tidak+ditemukan');
  }

  if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
    return res.json({ ok: true, title: newTitle });
  }
  res.redirect(redirectTo + (redirectTo.includes('?') ? '&' : '?') + 'notice=Nama+gambar+berhasil+diubah');
});

// ── POST /images/:id/move-folder ──
router.post('/:id/move-folder', express.json(), (req, res) => {
  const { db } = require('../db');
  const imgId = Number(req.params.id);
  const back = safeRedirectPath((req.body && (req.body.redirect || req.body.back)) || req.query.redirect || req.query.back, '/images');
  const wantsJson = req.xhr || (req.headers.accept && req.headers.accept.includes('json'));
  const postedMove = validatePostedFields(db, req.body || {}, { req, folderType: 'image' });
  if (postedMove.error) {
    if (wantsJson) return res.status(400).json({ ok: false, error: postedMove.error });
    return res.redirect(back + (back.includes('?') ? '&' : '?') + 'error=' + encodeURIComponent(postedMove.error));
  }
  const folder = assetGuard.resolveFolder(db, req.body ? req.body.folder_id : null, 'image');
  if (folder.error) {
    if (wantsJson) return res.status(400).json({ ok: false, error: folder.error });
    return res.redirect(back + (back.includes('?') ? '&' : '?') + 'error=' + encodeURIComponent(folder.error));
  }
  const folderId = folder.folderId;
  const info = db.prepare('UPDATE images SET folder_id=? WHERE id=?').run(folderId, imgId);
  if (info.changes === 0) {
    if (wantsJson) return res.status(404).json({ ok: false, error: 'Gambar tidak ditemukan' });
    return res.redirect(back + (back.includes('?') ? '&' : '?') + 'error=Gambar+tidak+ditemukan');
  }

  if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
    return res.json({ ok: true, id: imgId, folderId });
  }
  res.redirect(back + (back.includes('?') ? '&' : '?') + 'notice=Gambar+dipindahkan');
});

// ── POST /images/folders/create ──
router.post('/folders/create', (req, res) => {
  const { db } = require('../db');
  const postedCreate = validatePostedFields(db, req.body || {},
    { req, folderType: 'image' });
  if (postedCreate.error) {
    const redirect0 = safeRedirectPath(req.body.redirect || req.query.redirect, '/images');
    if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
      return res.status(400).json({ ok: false, error: postedCreate.error });
    }
    return res.redirect(redirect0 + (redirect0.includes('?') ? '&' : '?') + 'error=' + encodeURIComponent(postedCreate.error));
  }
  const name = (req.body.name || '').trim();
  const redirect = safeRedirectPath(req.body.redirect || req.query.redirect, '/images');
  if (!name) {
    if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
      return res.status(400).json({ ok: false, error: 'Nama folder harus diisi' });
    }
    return res.redirect(redirect + (redirect.includes('?') ? '&' : '?') + 'error=Nama+folder+harus+diisi');
  }
  if (req.body.type && String(req.body.type).trim() !== 'image') {
    if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
      return res.status(400).json({ ok: false, error: 'Tipe folder tidak valid' });
    }
    return res.redirect(redirect + (redirect.includes('?') ? '&' : '?') + 'error=Tipe+folder+tidak+valid');
  }
  const created = assetGuard.createFolder(db, name, 'image');
  if (created.error) {
    if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
      return res.status(400).json({ ok: false, error: created.error });
    }
    return res.redirect(redirect + (redirect.includes('?') ? '&' : '?') + 'error=' + encodeURIComponent(created.error));
  }
  if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
    return res.json({ ok: true, id: created.id, name: created.name });
  }
  res.redirect(redirect + (redirect.includes('?') ? '&' : '?') + 'notice=Folder+gambar+berhasil+dibuat');
});

// ── POST /images/folders/:id/delete ──
router.post('/folders/:id/delete', (req, res) => {
  const { db } = require('../db');
  const folderId = Number(req.params.id);
  const redirect = safeRedirectPath(req.body.redirect || req.query.redirect, '/images');
  const postedDel = validatePostedFields(db, req.body || {}, { req, folderType: 'image' });
  if (postedDel.error) {
    if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
      return res.status(400).json({ ok: false, error: postedDel.error });
    }
    return res.redirect(redirect + (redirect.includes('?') ? '&' : '?') + 'error=' + encodeURIComponent(postedDel.error));
  }
  const folder = db.prepare("SELECT id FROM folders WHERE id=? AND type='image'").get(folderId);
  if (!folder) {
    if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
      return res.status(404).json({ ok: false, error: 'Folder tidak ditemukan' });
    }
    return res.redirect(redirect + (redirect.includes('?') ? '&' : '?') + 'error=Folder+tidak+ditemukan');
  }
  // Unfile assets (don't delete files) — termasuk baris legacy salah
  // tipe (video/audio yang menunjuk folder image ini), jangan yatim.
  db.prepare('UPDATE videos SET folder_id=NULL WHERE folder_id=?').run(folderId);
  db.prepare('UPDATE audio_tracks SET folder_id=NULL WHERE folder_id=?').run(folderId);
  db.prepare('UPDATE images SET folder_id=NULL WHERE folder_id=?').run(folderId);
  db.prepare("DELETE FROM folders WHERE id=? AND type='image'").run(folderId);
  if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
    return res.json({ ok: true });
  }
  res.redirect(redirect + (redirect.includes('?') ? '&' : '?') + 'notice=Folder+gambar+berhasil+dihapus');
});

// ── POST /images/bulk-delete ──
router.post('/bulk-delete', (req, res) => {
  const { db } = require('../db');
  const redirectTo0 = safeRedirectPath(req.body.redirect, '/images');
  const wantsJson0 = req.xhr || (req.headers.accept && req.headers.accept.includes('json'));
  const failBulk = (msg) => wantsJson0
    ? res.status(400).json({ ok: false, error: msg })
    : res.redirect(redirectTo0 + (redirectTo0.includes('?') ? '&' : '?') + 'error=' + encodeURIComponent(msg));
  // Strict id list, rejected whole before any delete: map(Number)
  // turned '1e3' into image 1000 and filtered junk tokens silently.
  const posted = validatePostedFields(db, req.body, { req, folderType: 'image', allowGhostLists: ['ids'] });
  if (posted.error) return failBulk(posted.error);
  const parsed = parseIdList(req.body.ids);
  if (parsed.error) return failBulk('Daftar gambar tidak valid. Tidak ada gambar yang dihapus.');
  if (parsed.ids.length === 0) return failBulk('Pilih gambar yang mau dihapus terlebih dahulu');
  const ids = parsed.ids;

  let deletedCount = 0;
  let failedCount = 0;
  // Id dobel dihitung sekali; id basi (sudah terhapus) bukan kegagalan.
  for (const id of [...new Set(ids)]) {
    const img = db.prepare('SELECT filename FROM images WHERE id=?').get(id);
    if (!img) continue;
    try {
      const fp = path.join(imagesDir, path.basename(img.filename));
      try { fs.unlinkSync(fp); }
      catch (e) { if (e.code !== 'ENOENT') throw e; }
      const info = db.prepare('DELETE FROM images WHERE id=?').run(id);
      if (info.changes > 0) {
        cancelReprobe(`image:${id}`);
        deletedCount++;
      }
    } catch (_) {
      failedCount++;
    }
  }

  // All-ghost selection is an error, not a "0 deleted" success.
  if (deletedCount === 0 && failedCount === 0) {
    return failBulk('Gambar tidak ditemukan. Tidak ada gambar yang dihapus.');
  }
  if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
    return res.status(failedCount > 0 ? 207 : 200)
      .json({ ok: failedCount === 0, count: deletedCount, failed: failedCount });
  }
  const redirectTo = safeRedirectPath(req.body.redirect, '/images');
  const msg = `${deletedCount} gambar berhasil dihapus` +
    (failedCount > 0 ? `, ${failedCount} gagal` : '');
  const key = failedCount > 0 ? 'error' : 'notice';
  res.redirect(redirectTo + (redirectTo.includes('?') ? '&' : '?') + key + '=' + encodeURIComponent(msg));
});

router.verifyImageRow = verifyImageRow;
router.scheduleImageReprobe = scheduleImageReprobe;
router.reconcileOnBoot = reconcileOnBoot;
module.exports = router;
