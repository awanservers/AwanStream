const express = require('express');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const { spawnSync } = require('child_process');
const diskCheck = require('../diskCheck');
const { safeRedirectPath } = require('../inputUtils');

const router = express.Router();
const imagesDir = path.join(__dirname, '..', '..', 'public', 'uploads', 'images');

// Ensure image upload directory exists
if (!fs.existsSync(imagesDir)) {
  fs.mkdirSync(imagesDir, { recursive: true });
}

// Multer storage configuration
const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, imagesDir),
  filename: (_req, file, cb) => {
    const safe = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
    cb(null, `${Date.now()}_${safe}`);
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

const upload = multer({
  storage,
  fileFilter,
  limits: { fileSize: 50 * 1024 * 1024 }, // 50MB max per image
});

// Helper: probe image width and height using ffprobe
function probeImageDimensions(filePath) {
  try {
    const res = spawnSync('ffprobe', [
      '-v', 'error',
      '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height',
      '-of', 'csv=s=x:p=0',
      filePath
    ], { timeout: 4000 });
    if (res.status === 0 && res.stdout) {
      const parts = res.stdout.toString().trim().split('x');
      if (parts.length === 2) {
        return {
          width: parseInt(parts[0], 10) || 0,
          height: parseInt(parts[1], 10) || 0,
        };
      }
    }
  } catch (_) {}
  return { width: 0, height: 0 };
}

// ── GET /images ──
router.get('/', (req, res) => {
  const { db } = require('../db');
  const folderId = req.query.folder ? Number(req.query.folder) : null;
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
  try { videoCount = db.prepare('SELECT COUNT(*) AS c FROM videos WHERE loop_job_id IS NULL').get().c; } catch (_) {}
  let audioCount = 0;
  try { audioCount = db.prepare("SELECT COUNT(*) AS c FROM audio_tracks WHERE filename NOT LIKE 'cut_%'").get().c; } catch (_) {}

  let images;
  let totalCount = 0;
  if (folderId) {
    totalCount = db.prepare('SELECT COUNT(*) AS c FROM images WHERE folder_id=?').get(folderId).c;
    images = db.prepare(
      'SELECT * FROM images WHERE folder_id=? ORDER BY created_at DESC LIMIT ? OFFSET ?'
    ).all(folderId, perPage, offset);
  } else {
    // Beranda Images: unfiled images
    totalCount = db.prepare('SELECT COUNT(*) AS c FROM images WHERE folder_id IS NULL').get().c;
    images = db.prepare(
      'SELECT * FROM images WHERE folder_id IS NULL ORDER BY created_at DESC LIMIT ? OFFSET ?'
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
  upload.array('files', 50)(req, res, (err) => {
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
    const folderId = req.body.folder_id ? Number(req.body.folder_id) : (req.query.folder ? Number(req.query.folder) : null);
    const validFolderId = folderId ? (db.prepare("SELECT id FROM folders WHERE id=? AND type='image'").get(folderId)?.id || null) : null;

    const insertStmt = db.prepare(`
      INSERT INTO images (title, filename, size_bytes, width, height, mime_type, folder_id)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);

    let uploadedCount = 0;
    for (const f of files) {
      const filePath = f.path;
      const sizeBytes = f.size || 0;
      const dimensions = probeImageDimensions(filePath);
      const title = path.parse(f.originalname).name;
      insertStmt.run(title, f.filename, sizeBytes, dimensions.width, dimensions.height, imageMimeForFilename(f.filename), validFolderId);
      uploadedCount++;
    }

    const redirectUrl = validFolderId ? `/images?folder=${validFolderId}` : '/images';
    if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
      return res.json({ ok: true, count: uploadedCount });
    }
    res.redirect(redirectUrl + (redirectUrl.includes('?') ? '&' : '?') + 'notice=' + encodeURIComponent(`${uploadedCount} gambar berhasil diupload`));
  });
});

// ── POST /images/import-url ──
router.post('/import-url', async (req, res) => {
  const { url, title, folder_id } = req.body;
  const backBase = folder_id ? `/images?folder=${encodeURIComponent(folder_id)}` : '/images';
  const sep = backBase.includes('?') ? '&' : '?';
  if (!url || !url.trim()) {
    return res.redirect(backBase + sep + 'error=URL+gambar+harus+diisi');
  }
  try { diskCheck.ensureSpace(0, 'Image Import'); }
  catch (e) { return res.redirect(backBase + sep + 'error=' + encodeURIComponent(e.message)); }
  try {
    const { db } = require('../db');
    const downloader = require('../downloader');
    const dl = await downloader.downloadFileToDir(url.trim(), imagesDir, '.jpg');
    const mime = imageMimeForFilename(dl.destFilename);
    if (!mime) {
      try { fs.unlinkSync(dl.destPath); } catch (_) {}
      throw new Error('Format gambar tidak didukung (JPG, PNG, WEBP, GIF, SVG, BMP)');
    }
    const dimensions = probeImageDimensions(dl.destPath);
    const validFolderId = folder_id ? (db.prepare("SELECT id FROM folders WHERE id=? AND type='image'").get(Number(folder_id))?.id || null) : null;
    db.prepare(`
      INSERT INTO images (title, filename, size_bytes, width, height, mime_type, folder_id)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run((title || dl.title || 'Gambar').trim(), dl.destFilename, dl.size, dimensions.width, dimensions.height, mime, validFolderId);
    res.redirect(backBase + sep + 'notice=' + encodeURIComponent('Gambar berhasil diunduh ke server'));
  } catch (e) {
    res.redirect(backBase + sep + 'error=' + encodeURIComponent(e.message || 'Gagal mengunduh gambar'));
  }
});

// ── GET /images/:id/file ──
router.get('/:id/file', (req, res) => {
  const { db } = require('../db');
  const img = db.prepare('SELECT * FROM images WHERE id=?').get(Number(req.params.id));
  if (!img) return res.status(404).send('Gambar tidak ditemukan');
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
  const img = db.prepare('SELECT * FROM images WHERE id=?').get(imgId);
  const redirectTo = safeRedirectPath(req.body.redirect || req.query.redirect, '/images');

  if (!img) {
    if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
      return res.status(404).json({ ok: false, error: 'Gambar tidak ditemukan' });
    }
    return res.redirect(redirectTo + (redirectTo.includes('?') ? '&' : '?') + 'error=Gambar+tidak+ditemukan');
  }

  try {
    const filePath = path.join(imagesDir, img.filename);
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
    db.prepare('DELETE FROM images WHERE id=?').run(imgId);
  } catch (err) {
    console.error('Error deleting image:', err);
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

  if (!newTitle) {
    if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
      return res.status(400).json({ ok: false, error: 'Nama judul tidak boleh kosong' });
    }
    return res.redirect(redirectTo + (redirectTo.includes('?') ? '&' : '?') + 'error=Nama+judul+tidak+boleh+kosong');
  }

  db.prepare('UPDATE images SET title=? WHERE id=?').run(newTitle, imgId);

  if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
    return res.json({ ok: true, title: newTitle });
  }
  res.redirect(redirectTo + (redirectTo.includes('?') ? '&' : '?') + 'notice=Nama+gambar+berhasil+diubah');
});

// ── POST /images/:id/move-folder ──
router.post('/:id/move-folder', express.json(), (req, res) => {
  const { db } = require('../db');
  const imgId = Number(req.params.id);
  const rawFolderId = req.body ? req.body.folder_id : null;
  const folderId = (rawFolderId !== null && rawFolderId !== undefined && String(rawFolderId).trim() !== '')
    ? Number(rawFolderId)
    : null;
  const back = safeRedirectPath((req.body && (req.body.redirect || req.body.back)) || req.query.redirect || req.query.back, '/images');

  try {
    db.prepare('UPDATE images SET folder_id=? WHERE id=?').run(folderId, imgId);
  } catch (err) {
    console.error('Failed to move image to folder:', err);
  }

  if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
    return res.json({ ok: true, id: imgId, folderId });
  }
  res.redirect(back + (back.includes('?') ? '&' : '?') + 'notice=Gambar+dipindahkan');
});

// ── POST /images/folders/create ──
router.post('/folders/create', (req, res) => {
  const { db } = require('../db');
  const name = (req.body.name || '').trim();
  const redirect = safeRedirectPath(req.body.redirect || req.query.redirect, '/images');
  if (!name) {
    if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
      return res.status(400).json({ ok: false, error: 'Nama folder harus diisi' });
    }
    return res.redirect(redirect + (redirect.includes('?') ? '&' : '?') + 'error=Nama+folder+harus+diisi');
  }
  const info = db.prepare("INSERT INTO folders (name, type) VALUES (?, 'image')").run(name);
  if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
    return res.json({ ok: true, id: info.lastInsertRowid, name });
  }
  res.redirect(redirect + (redirect.includes('?') ? '&' : '?') + 'notice=Folder+gambar+berhasil+dibuat');
});

// ── POST /images/folders/:id/delete ──
router.post('/folders/:id/delete', (req, res) => {
  const { db } = require('../db');
  const folderId = Number(req.params.id);
  const redirect = safeRedirectPath(req.body.redirect || req.query.redirect, '/images');
  try {
    // Unfile images (don't delete files)
    db.prepare('UPDATE images SET folder_id=NULL WHERE folder_id=?').run(folderId);
    db.prepare("DELETE FROM folders WHERE id=? AND type='image'").run(folderId);
  } catch (err) {
    console.error('Failed to delete image folder:', err);
  }
  if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
    return res.json({ ok: true });
  }
  res.redirect(redirect + (redirect.includes('?') ? '&' : '?') + 'notice=Folder+gambar+berhasil+dihapus');
});

// ── POST /images/bulk-delete ──
router.post('/bulk-delete', (req, res) => {
  const { db } = require('../db');
  let ids = [];
  if (Array.isArray(req.body.ids)) {
    ids = req.body.ids.map(Number).filter(n => Number.isInteger(n) && n > 0);
  } else if (typeof req.body.ids === 'string') {
    ids = req.body.ids.split(',').map(s => Number(s.trim())).filter(n => Number.isInteger(n) && n > 0);
  }

  let deletedCount = 0;
  for (const id of ids) {
    const img = db.prepare('SELECT filename FROM images WHERE id=?').get(id);
    if (img) {
      try {
        const fp = path.join(imagesDir, img.filename);
        if (fs.existsSync(fp)) fs.unlinkSync(fp);
      } catch (_) {}
      db.prepare('DELETE FROM images WHERE id=?').run(id);
      deletedCount++;
    }
  }

  if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
    return res.json({ ok: true, count: deletedCount });
  }
  const redirectTo = safeRedirectPath(req.body.redirect, '/images');
  res.redirect(redirectTo + (redirectTo.includes('?') ? '&' : '?') + 'notice=' + encodeURIComponent(`${deletedCount} gambar berhasil dihapus`));
});

module.exports = router;
