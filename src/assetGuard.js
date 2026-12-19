'use strict';
// Guard bersama untuk aset (video/audio/image):
//  - folder_id harus menunjuk folder yang ada DAN tipenya sesuai aset,
//    kalau tidak aset "hilang" dari UI (root hanya menampilkan unfiled,
//    daftar folder hanya menampilkan tipe sendiri).
//  - video yang sedang dipakai stream berjalan — langsung (video_id)
//    maupun lewat playlist/muxing (playlist_items) — tidak boleh dihapus.
//  - nama file upload unik secara atomik: kandidat direservasi dengan
//    O_EXCL sebelum multer/downloader menulis, jadi upload massal dengan
//    nama sama di milidetik yang sama tidak saling menimpa.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const FOLDER_TYPES = ['video', 'audio', 'image'];

// Normalisasi folder_id mentah dari form/JSON.
// Kosong / 0 / 'null' = tanpa folder (unfiled). Selain itu harus digit
// saja (^\d+$): Number() saja menerima '1e3', '0x10', '+5', '5.0'.
// Return { folderId } atau { error }.
function parseFolderId(raw) {
  if (raw === null || raw === undefined) return { folderId: null };
  if (typeof raw !== 'string' && typeof raw !== 'number') {
    return { error: 'Folder tidak valid' };
  }
  const s = String(raw).trim();
  if (s === '' || s.toLowerCase() === 'null') return { folderId: null };
  if (!/^\d+$/.test(s)) return { error: 'Folder tidak valid' };
  const n = Number(s);
  if (!Number.isSafeInteger(n)) return { error: 'Folder tidak valid' };
  if (n === 0) return { folderId: null };
  return { folderId: n };
}

// parseFolderId + cek folder ada dan tipenya cocok dengan aset.
function resolveFolder(db, raw, type) {
  const parsed = parseFolderId(raw);
  if (parsed.error || parsed.folderId === null) return parsed;
  const folder = db.prepare('SELECT id FROM folders WHERE id=? AND type=?')
    .get(parsed.folderId, type);
  if (!folder) return { error: 'Folder tidak ditemukan atau tipe folder tidak sesuai' };
  return { folderId: folder.id };
}

function folderNameTaken(db, name, type, excludeId = null) {
  const row = db.prepare(
    'SELECT id FROM folders WHERE type=? AND name=? COLLATE NOCASE AND id IS NOT ?'
  ).get(type, String(name).trim(), excludeId);
  return !!row;
}

// Buat folder dengan tipe dari allowlist + nama tidak dobel per tipe.
// Return { id, name, type } atau { error }.
function createFolder(db, rawName, rawType) {
  const name = String(rawName || '').trim();
  if (!name) return { error: 'Nama folder harus diisi' };
  const type = rawType === null || rawType === undefined || String(rawType).trim() === ''
    ? 'video'
    : String(rawType).trim();
  if (!FOLDER_TYPES.includes(type)) return { error: 'Tipe folder tidak valid' };
  if (folderNameTaken(db, name, type)) {
    return { error: 'Folder dengan nama itu sudah ada' };
  }
  const info = db.prepare('INSERT INTO folders (name, type) VALUES (?, ?)').run(name, type);
  return { id: Number(info.lastInsertRowid), name, type };
}

// Stream berjalan yang memakai video ini, langsung atau lewat
// playlist_items (playlist video biasa maupun muxing sama-sama di sana).
function runningStreamCountForVideo(db, videoId) {
  return db.prepare(`
    SELECT COUNT(*) AS c FROM streams s
    WHERE s.status = 'running'
      AND (s.video_id = ?
        OR EXISTS (SELECT 1 FROM playlist_items pi
                   WHERE pi.playlist_id = s.playlist_id AND pi.video_id = ?))
  `).get(videoId, videoId).c;
}

// Judul tidak boleh kosong/whitespace: jatuh ke fallback, lalu label generik.
function nonEmptyTitle(title, fallback, generic = 'Tanpa judul') {
  const t = String(title || '').trim();
  if (t) return t;
  const f = String(fallback || '').trim();
  return f || generic;
}

// Reservasi nama file unik di dir secara atomik (O_EXCL) dan kembalikan
// namanya. File kosong hasil reservasi ditimpa penulis berikutnya
// (multer / stream download / merge chunk membuka dengan truncate).
// Suffix acak sebelum ekstensi: <ts>_<nama>_<rand>.<ext>
function reserveUniqueFilename(dir, originalname) {
  fs.mkdirSync(dir, { recursive: true });
  const safe = String(originalname || 'file').replace(/[^a-zA-Z0-9._-]/g, '_');
  // Ekstensi absurd (mis. nama tanpa titik asli ratusan char) dipotong
  // maks 16 char termasuk titik, kalau tidak openSync ENAMETOOLONG.
  const rawExt = path.extname(safe);
  const ext = rawExt.slice(0, 16);
  let base = rawExt ? safe.slice(0, -rawExt.length) : safe;
  if (!base || /^\.+$/.test(base)) base = 'file';
  if (base.length > 120) base = base.slice(0, 120);
  for (let attempt = 0; attempt < 100; attempt++) {
    const suffix = crypto.randomBytes(6).toString('hex');
    const candidate = `${Date.now()}_${base}_${suffix}${ext}`;
    try {
      const fd = fs.openSync(path.join(dir, candidate), 'wx');
      fs.closeSync(fd);
      return candidate;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
  }
  throw new Error('Gagal membuat nama file unik');
}

module.exports = {
  FOLDER_TYPES,
  parseFolderId,
  resolveFolder,
  folderNameTaken,
  createFolder,
  runningStreamCountForVideo,
  nonEmptyTitle,
  reserveUniqueFilename,
};
