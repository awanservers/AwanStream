const multer = require('multer');
const path = require('path');
const fs = require('fs');
const upload = multer({ limits: { fileSize: 10 * 1024 * 1024 } });
const assetGuard = require('../assetGuard');

const imagesDir = path.join(__dirname, '..', '..', 'public', 'uploads', 'images');
if (!fs.existsSync(imagesDir)) {
  fs.mkdirSync(imagesDir, { recursive: true });
}
const imageStorage = multer.diskStorage({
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

const imageUpload = multer({
  storage: imageStorage,
  limits: { fileSize: 50 * 1024 * 1024 },
  // Extension allowlist only — never trust the client-supplied mimetype.
  fileFilter: (_req, file, cb) => {
    if (imageMimeForFilename(file.originalname)) {
      cb(null, true);
    } else {
      cb(new Error('Hanya file gambar (JPG, PNG, WEBP, GIF, SVG, BMP) yang diizinkan'));
    }
  },
});
const express = require('express');
const diskCheck = require('../diskCheck');
const mediaProbe = require('../mediaProbe');
const { db } = require('../db');
const { safeRedirectPath, refererPath } = require('../inputUtils');

const router = express.Router();

function getCurrentUserId(req) {
  return req && req.session && req.session.userId ? Number(req.session.userId) : null;
}

function canAccessPlaylist(playlist, req) {
  if (!playlist) return false;
  const uid = getCurrentUserId(req);
  if (playlist.user_id !== null && playlist.user_id !== undefined && uid !== null) {
    return Number(playlist.user_id) === uid;
  }
  return true;
}

// Fetch a playlist only if the current user may access it (ownership check
// shared by the title/thumbnail/export/file endpoints below).
function getAccessiblePlaylist(req, id) {
  const playlist = db.prepare('SELECT * FROM playlists WHERE id=?').get(Number(id));
  return playlist && canAccessPlaylist(playlist, req) ? playlist : null;
}

function parseOrderedIds(raw) {
  let arr = [];
  if (Array.isArray(raw)) {
    arr = raw;
  } else if (typeof raw === 'string' && raw.trim()) {
    arr = raw.split(',');
  } else if (raw !== undefined && raw !== null && raw !== '') {
    arr = [raw];
  }
  const seen = new Set();
  const out = [];
  for (const item of arr) {
    const n = Number(String(item).trim());
    if (Number.isInteger(n) && n > 0 && !seen.has(n)) {
      seen.add(n);
      out.push(n);
    }
  }
  return out;
}

function filterExistingIds(table, ids) {
  if (!ids || ids.length === 0) return [];
  // Only verified assets may enter a playlist: 'unverified' (probe queue
  // was full, re-probe pending) and 'error' rows are excluded even when
  // their ids are posted directly, not just hidden from the picker.
  const allowed = {
    videos: { table: 'videos', status: "status IN ('ready', 'uploaded')" },
    audio_tracks: { table: 'audio_tracks', status: "status = 'uploaded'" },
  };
  const cfg = allowed[table];
  if (!cfg) return [];
  const placeholders = ids.map(() => '?').join(',');
  const existingSet = new Set(
    db.prepare(`SELECT id FROM ${cfg.table} WHERE id IN (${placeholders}) AND ${cfg.status}`)
      .all(...ids).map(r => Number(r.id))
  );
  return ids.filter(id => existingSet.has(id));
}

router.get('/', (req, res) => {
  const typeFilter = req.query.type || 'video';
  const userId = getCurrentUserId(req);
  const userClause = userId !== null ? 'AND (user_id IS NULL OR user_id = ?)' : '';
  const userParams = userId !== null ? [userId] : [];

  // Counts for each playlist type
  const counts = {
    video: 0,
    muxing: 0,
    title: 0,
    thumbnail: 0,
  };

  try {
    counts.video = db.prepare(`SELECT COUNT(*) AS c FROM playlists WHERE type = 'video' ${userClause}`).get(...userParams).c;
    counts.muxing = db.prepare(`SELECT COUNT(*) AS c FROM playlists WHERE type = 'muxing' ${userClause}`).get(...userParams).c;
    counts.title = db.prepare(`SELECT COUNT(*) AS c FROM playlists WHERE type = 'title' ${userClause}`).get(...userParams).c;
    counts.thumbnail = db.prepare(`SELECT COUNT(*) AS c FROM playlists WHERE type = 'thumbnail' ${userClause}`).get(...userParams).c;
  } catch (_) {}

  const playlists = db.prepare(`
    SELECT p.*,
      (SELECT COUNT(*) FROM playlist_items pi WHERE pi.playlist_id = p.id) AS item_count,
      (SELECT COUNT(*) FROM playlist_items pi WHERE pi.playlist_id = p.id) AS video_count,
      (SELECT COUNT(*) FROM playlist_audio_items pai WHERE pai.playlist_id = p.id) AS audio_count,
      (SELECT COUNT(*) FROM playlist_title_items pti WHERE pti.playlist_id = p.id) AS title_count,
      (SELECT COUNT(*) FROM playlist_thumbnail_items pthi WHERE pthi.playlist_id = p.id) AS image_count,
      (SELECT COALESCE(SUM(v.duration_seconds), 0) FROM playlist_items pi2
        JOIN videos v ON v.id = pi2.video_id WHERE pi2.playlist_id = p.id) AS total_duration,
      (CASE WHEN EXISTS (
        SELECT 1 FROM streams s
        WHERE s.playlist_id = p.id
           OR s.title_playlist_id = p.id
           OR s.thumbnail_playlist_id = p.id
      ) THEN 1 ELSE 0 END) AS is_used,
      (SELECT COUNT(DISTINCT sc.id) FROM schedules sc
        JOIN streams s2 ON s2.id = sc.stream_id
        WHERE sc.status NOT IN ('done', 'cancelled')
          AND (s2.playlist_id = p.id OR s2.title_playlist_id = p.id
               OR s2.thumbnail_playlist_id = p.id)) AS used_schedule_count,
      (SELECT COUNT(*) FROM streams s3
        WHERE s3.status = 'running'
          AND (s3.playlist_id = p.id OR s3.title_playlist_id = p.id
               OR s3.thumbnail_playlist_id = p.id)) AS used_running_count
    FROM playlists p
    WHERE p.type = ? ${userId !== null ? 'AND (p.user_id IS NULL OR p.user_id = ?)' : ''}
    ORDER BY p.created_at DESC, p.id DESC
  `).all(typeFilter, ...userParams);

  let selectedGroup = null;
  let titleItems = [];
  let thumbnailItems = [];
  let imageFolders = [];
  let allImages = [];

  if (typeFilter === 'title' && req.query.group_id) {
    const grp = db.prepare("SELECT * FROM playlists WHERE id = ? AND type = ?").get(req.query.group_id, 'title');
    if (grp && canAccessPlaylist(grp, req)) {
      selectedGroup = grp;
      titleItems = db.prepare('SELECT * FROM playlist_title_items WHERE playlist_id = ? ORDER BY position ASC, id ASC').all(selectedGroup.id);
    }
  } else if (typeFilter === 'thumbnail' && req.query.group_id) {
    const grp = db.prepare("SELECT * FROM playlists WHERE id = ? AND type = ?").get(req.query.group_id, 'thumbnail');
    if (grp && canAccessPlaylist(grp, req)) {
      selectedGroup = grp;
      thumbnailItems = db.prepare(`
        SELECT pti.*, img.title AS image_title, img.filename, img.width, img.height, img.size_bytes
        FROM playlist_thumbnail_items pti
        JOIN images img ON img.id = pti.image_id
        WHERE pti.playlist_id = ?
        ORDER BY pti.position ASC, pti.id ASC
      `).all(selectedGroup.id).filter(item => item.filename && fs.existsSync(path.join(imagesDir, item.filename)));

      imageFolders = db.prepare("SELECT id, name FROM folders WHERE type = 'image' ORDER BY name ASC").all();
      allImages = db.prepare("SELECT id, title, filename FROM images WHERE COALESCE(status, 'uploaded') = 'uploaded' ORDER BY title ASC, id DESC").all()
        .filter(img => img.filename && fs.existsSync(path.join(imagesDir, img.filename)));
    }
  }

  // Fetch up to 4 thumbnails per playlist for collage
  const thumbsStmt = db.prepare(`
    SELECT v.id AS video_id, v.thumbnail FROM playlist_items pi
    JOIN videos v ON v.id = pi.video_id
    WHERE pi.playlist_id = ? AND v.thumbnail IS NOT NULL
    ORDER BY pi.position ASC LIMIT 4
  `);
  for (const p of playlists) {
    p.thumbs = thumbsStmt.all(p.id);
  }

  // Preview isi grup di baris daftar: 2 judul pertama / maks 4 thumbnail asli.
  if (typeFilter === 'title') {
    const stmt = db.prepare(
      'SELECT title FROM playlist_title_items WHERE playlist_id = ? ORDER BY position ASC, id ASC LIMIT 2'
    );
    for (const p of playlists) p.preview_titles = stmt.all(p.id).map((r) => r.title);
  } else if (typeFilter === 'thumbnail') {
    const stmt = db.prepare(`
      SELECT pti.id AS item_id, COALESCE(pti.custom_title, img.title) AS title
      FROM playlist_thumbnail_items pti
      JOIN images img ON img.id = pti.image_id
      WHERE pti.playlist_id = ?
      ORDER BY pti.position ASC, pti.id ASC LIMIT 4
    `);
    for (const p of playlists) p.preview_thumbs = stmt.all(p.id);
  }

  const videos = db.prepare(
    "SELECT id, title, filename, thumbnail, duration_seconds, size_bytes, folder_id, status, src_width, src_height, src_fps FROM videos WHERE status IN ('ready', 'uploaded') ORDER BY title ASC, id DESC"
  ).all();

  const folders = db.prepare(
    "SELECT id, name FROM folders WHERE type = 'video' ORDER BY name ASC"
  ).all();

  const audioTracks = db.prepare(
    "SELECT id, title, filename, duration_seconds, size_bytes, folder_id, status FROM audio_tracks WHERE status = 'uploaded' ORDER BY title ASC, id DESC"
  ).all();

  const audioFolders = db.prepare(
    "SELECT id, name FROM folders WHERE type = 'audio' ORDER BY name ASC"
  ).all();

  res.render('playlists', {
    playlists,
    videos,
    folders,
    audioTracks,
    audioFolders,
    typeFilter,
    selectedGroup,
    titleItems,
    thumbnailItems,
    imageFolders,
    allImages,
    counts,
    error: req.query.error || null,
    notice: req.query.notice || null,
  });
});

router.post('/', (req, res) => {
  const { name, loop_playlist, shuffle } = req.body;
  const type = req.body.type || 'video';
  const wantsJson = req.xhr || (req.headers.accept && req.headers.accept.includes('json'));
  if (!name || !name.trim()) {
    if (wantsJson) return res.status(400).json({ ok: false, error: 'Nama playlist wajib diisi' });
    return res.redirect('/playlists?type=' + encodeURIComponent(type) + '&error=Name+is+required');
  }

  const userId = getCurrentUserId(req);
  const videoIds = filterExistingIds('videos', parseOrderedIds(req.body.video_ids));
  const audioIds = filterExistingIds('audio_tracks', parseOrderedIds(req.body.audio_ids));

  if (type === 'muxing') {
    if (videoIds.length === 0 || audioIds.length === 0) {
      const errMsg = 'Pilih minimal 1 video visual dan 1 track audio untuk membuat Playlist Muxing.';
      if (wantsJson) return res.status(400).json({ ok: false, error: errMsg });
      return res.redirect('/playlists?type=muxing&error=' + encodeURIComponent(errMsg));
    }
  }

  const loopVal = loop_playlist !== undefined ? (loop_playlist ? 1 : 0) : 1;
  const shuffleVal = shuffle ? 1 : 0;

  const createTx = db.transaction(() => {
    const result = db.prepare(
      'INSERT INTO playlists (name, loop_playlist, shuffle, type, user_id) VALUES (?, ?, ?, ?, ?)'
    ).run(name.trim(), loopVal, shuffleVal, type, userId);
    const playlistId = Number(result.lastInsertRowid);

    if (videoIds.length > 0) {
      const insertVideo = db.prepare(
        'INSERT INTO playlist_items (playlist_id, video_id, position) VALUES (?, ?, ?)'
      );
      videoIds.forEach((vid, idx) => insertVideo.run(playlistId, vid, idx + 1));
    }

    if (type === 'muxing' && audioIds.length > 0) {
      const insertAudio = db.prepare(
        'INSERT INTO playlist_audio_items (playlist_id, audio_id, position) VALUES (?, ?, ?)'
      );
      audioIds.forEach((aid, idx) => insertAudio.run(playlistId, aid, idx + 1));
    }

    return playlistId;
  });

  const playlistId = createTx();

  if (wantsJson) {
    return res.json({ ok: true, id: playlistId, type, videoCount: videoIds.length, audioCount: audioIds.length });
  }

  if (type === 'title') {
    return res.redirect('/playlists?type=title&notice=' + encodeURIComponent('Grup judul "' + name.trim() + '" berhasil dibuat'));
  }
  if (type === 'thumbnail') {
    return res.redirect('/playlists?type=thumbnail&notice=' + encodeURIComponent('Grup thumbnail "' + name.trim() + '" berhasil dibuat'));
  }
  if (type === 'muxing') {
    return res.redirect('/playlists?type=muxing&notice=' + encodeURIComponent(`Playlist muxing "${name.trim()}" berhasil dibuat (${videoIds.length} video, ${audioIds.length} audio)`));
  }
  if (videoIds.length > 0) {
    return res.redirect('/playlists?type=' + encodeURIComponent(type) + '&notice=Playlist+created+with+' + videoIds.length + '+videos');
  }
  res.redirect('/playlists?type=' + encodeURIComponent(type) + '&notice=Playlist+created');
});

// Download Template
router.get('/titles/template', (req, res) => {
  const sample = [
    'Judul,Deskripsi,Tags',
    '"Gentle Acoustic Guitar 🌿 Peaceful Instrumental Music for Relaxation & Stress Relief","Musik santai untuk relaksasi dan melepas stres harian.","acoustic, guitar, relaxation"',
    '"Deep Sleep Music 🌙 Calming Ambient Melodies","Melodi lembut yang menenangkan untuk tidur nyenyak.","sleep, ambient, calm"'
  ].join('\r\n');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="template_judul.csv"');
  res.send(sample);
});

router.get('/:id', (req, res) => {
  const playlist = db.prepare('SELECT * FROM playlists WHERE id=?').get(req.params.id);
  if (!playlist || !canAccessPlaylist(playlist, req)) {
    return res.redirect('/playlists?error=Playlist+not+found');
  }
  const items = db.prepare(`
    SELECT pi.id AS item_id, pi.position, v.id AS video_id, v.title,
           v.duration_seconds, v.thumbnail, v.status
    FROM playlist_items pi JOIN videos v ON v.id = pi.video_id
    WHERE pi.playlist_id = ? ORDER BY pi.position ASC, pi.id ASC
  `).all(playlist.id);
  const videos = db.prepare("SELECT id, title FROM videos WHERE status='ready' ORDER BY title").all();
  res.render('playlist-detail', {
    playlist, items, videos,
    error: req.query.error || null,
    notice: req.query.notice || null,
  });
});

// JSON state endpoint for Manage / Edit modal.
router.get('/:id/state.json', (req, res) => {
  const playlist = db.prepare('SELECT * FROM playlists WHERE id=?').get(req.params.id);
  if (!playlist || !canAccessPlaylist(playlist, req)) {
    return res.status(404).json({ error: 'Playlist not found' });
  }
  const itemIds = db.prepare(
    'SELECT video_id FROM playlist_items WHERE playlist_id=? ORDER BY position ASC, id ASC'
  ).all(playlist.id).map(r => r.video_id);
  const audioIds = db.prepare(
    'SELECT audio_id FROM playlist_audio_items WHERE playlist_id=? ORDER BY position ASC, id ASC'
  ).all(playlist.id).map(r => r.audio_id);
  const videos = db.prepare(
    "SELECT id, title, filename, thumbnail, duration_seconds, size_bytes, folder_id, status FROM videos WHERE status IN ('ready', 'uploaded') ORDER BY title ASC, id DESC"
  ).all();
  const audioTracks = db.prepare(
    "SELECT id, title, filename, duration_seconds, size_bytes, folder_id, status FROM audio_tracks WHERE status = 'uploaded' ORDER BY title ASC, id DESC"
  ).all();
  res.json({ playlist, itemIds, audioIds, videos, audioTracks });
});

// Edit playlist (including full Muxing playlist update: name + ordered video_ids + ordered audio_ids)
function handleEditPlaylist(req, res) {
  const id = Number(req.params.id);
  const playlist = db.prepare('SELECT * FROM playlists WHERE id=?').get(id);
  const wantsJson = req.xhr || (req.headers.accept && req.headers.accept.includes('json'));
  if (!playlist || !canAccessPlaylist(playlist, req)) {
    if (wantsJson) return res.status(404).json({ ok: false, error: 'Playlist tidak ditemukan' });
    return res.redirect('/playlists?error=Playlist+not+found');
  }

  const type = playlist.type || req.body.type || 'video';
  const nextName = (req.body.name || playlist.name || '').trim();
  if (!nextName) {
    if (wantsJson) return res.status(400).json({ ok: false, error: 'Nama playlist wajib diisi' });
    return res.redirect(`/playlists?type=${encodeURIComponent(type)}&error=Name+is+required`);
  }

  const hasVideoIdsParam = req.body.video_ids !== undefined;
  const hasAudioIdsParam = req.body.audio_ids !== undefined;
  const videoIds = filterExistingIds('videos', parseOrderedIds(req.body.video_ids));
  const audioIds = filterExistingIds('audio_tracks', parseOrderedIds(req.body.audio_ids));

  if (type === 'muxing') {
    if (videoIds.length === 0 || audioIds.length === 0) {
      const errMsg = 'Pilih minimal 1 video visual dan 1 track audio untuk menyimpan Playlist Muxing.';
      if (wantsJson) return res.status(400).json({ ok: false, error: errMsg });
      return res.redirect(`/playlists?type=muxing&error=` + encodeURIComponent(errMsg));
    }
  }

  const loopVal = req.body.loop_playlist !== undefined
    ? (req.body.loop_playlist ? 1 : 0)
    : playlist.loop_playlist;
  const shuffleVal = req.body.shuffle !== undefined
    ? (req.body.shuffle ? 1 : 0)
    : playlist.shuffle;

  const updateTx = db.transaction(() => {
    db.prepare('UPDATE playlists SET name=?, loop_playlist=?, shuffle=? WHERE id=?')
      .run(nextName, loopVal, shuffleVal, id);

    if (type === 'muxing' || hasVideoIdsParam) {
      db.prepare('DELETE FROM playlist_items WHERE playlist_id=?').run(id);
      const insertVideo = db.prepare(
        'INSERT INTO playlist_items (playlist_id, video_id, position) VALUES (?, ?, ?)'
      );
      videoIds.forEach((vid, idx) => insertVideo.run(id, vid, idx + 1));
    }

    if (type === 'muxing' || hasAudioIdsParam) {
      db.prepare('DELETE FROM playlist_audio_items WHERE playlist_id=?').run(id);
      const insertAudio = db.prepare(
        'INSERT INTO playlist_audio_items (playlist_id, audio_id, position) VALUES (?, ?, ?)'
      );
      audioIds.forEach((aid, idx) => insertAudio.run(id, aid, idx + 1));
    }
  });

  updateTx();

  if (wantsJson) {
    return res.json({ ok: true, id, videoCount: videoIds.length, audioCount: audioIds.length });
  }
  return res.redirect(`/playlists?type=${encodeURIComponent(type)}&notice=` + encodeURIComponent(`Playlist "${nextName}" berhasil diperbarui`));
}

router.post('/:id/edit', express.json(), handleEditPlaylist);
router.post('/:id/muxing', express.json(), handleEditPlaylist);

// Sync playlist items with submitted list
router.post('/:id/sync', express.json(), (req, res) => {
  const id = Number(req.params.id);
  const playlist = db.prepare('SELECT * FROM playlists WHERE id=?').get(id);
  if (!playlist || !canAccessPlaylist(playlist, req)) {
    return res.status(404).json({ error: 'Playlist not found' });
  }
  const requested = filterExistingIds('videos', parseOrderedIds(req.body.video_ids));
  const current = db.prepare(
    'SELECT video_id FROM playlist_items WHERE playlist_id=? ORDER BY position ASC, id ASC'
  ).all(id).map(r => r.video_id);
  const currentSet = new Set(current);
  const requestedSet = new Set(requested);
  const toRemove = current.filter(v => !requestedSet.has(v));
  const toAdd = requested.filter(v => !currentSet.has(v));

  const syncTx = db.transaction(() => {
    db.prepare('DELETE FROM playlist_items WHERE playlist_id=?').run(id);
    const insertStmt = db.prepare(
      'INSERT INTO playlist_items (playlist_id, video_id, position) VALUES (?, ?, ?)'
    );
    requested.forEach((vid, idx) => insertStmt.run(id, vid, idx + 1));

    if (req.body.audio_ids !== undefined) {
      const requestedAudio = filterExistingIds('audio_tracks', parseOrderedIds(req.body.audio_ids));
      db.prepare('DELETE FROM playlist_audio_items WHERE playlist_id=?').run(id);
      const insertAudioStmt = db.prepare(
        'INSERT INTO playlist_audio_items (playlist_id, audio_id, position) VALUES (?, ?, ?)'
      );
      requestedAudio.forEach((aid, idx) => insertAudioStmt.run(id, aid, idx + 1));
    }
  });
  syncTx();

  res.json({ ok: true, added: toAdd.length, removed: toRemove.length });
});

router.post('/:id/add-video', (req, res) => {
  const playlist = db.prepare('SELECT * FROM playlists WHERE id=?').get(req.params.id);
  if (!playlist || !canAccessPlaylist(playlist, req)) {
    return res.redirect('/playlists?error=Playlist+not+found');
  }
  const { video_id } = req.body;
  if (!video_id) return res.redirect(`/playlists/${req.params.id}?error=Select+a+video`);
  const maxPos = db.prepare('SELECT MAX(position) AS m FROM playlist_items WHERE playlist_id=?')
    .get(req.params.id).m || 0;
  db.prepare('INSERT INTO playlist_items (playlist_id, video_id, position) VALUES (?, ?, ?)')
    .run(Number(req.params.id), Number(video_id), maxPos + 1);
  res.redirect(`/playlists/${req.params.id}?notice=Video+added`);
});

router.post('/:id/move-up/:itemId', (req, res) => {
  const playlistId = Number(req.params.id);
  const itemId = Number(req.params.itemId);
  const playlist = db.prepare('SELECT * FROM playlists WHERE id=?').get(playlistId);
  if (!playlist || !canAccessPlaylist(playlist, req)) {
    return res.redirect('/playlists?error=Playlist+not+found');
  }
  const items = db.prepare('SELECT id, position FROM playlist_items WHERE playlist_id=? ORDER BY position ASC, id ASC').all(playlistId);
  const idx = items.findIndex(i => i.id === itemId);
  if (idx > 0) {
    const swapTx = db.transaction(() => {
      const temp = items[idx - 1];
      items[idx - 1] = items[idx];
      items[idx] = temp;
      const upd = db.prepare('UPDATE playlist_items SET position=? WHERE id=?');
      items.forEach((it, i) => upd.run(i + 1, it.id));
    });
    swapTx();
  }
  res.redirect(`/playlists/${playlistId}`);
});

router.post('/:id/move-down/:itemId', (req, res) => {
  const playlistId = Number(req.params.id);
  const itemId = Number(req.params.itemId);
  const playlist = db.prepare('SELECT * FROM playlists WHERE id=?').get(playlistId);
  if (!playlist || !canAccessPlaylist(playlist, req)) {
    return res.redirect('/playlists?error=Playlist+not+found');
  }
  const items = db.prepare('SELECT id, position FROM playlist_items WHERE playlist_id=? ORDER BY position ASC, id ASC').all(playlistId);
  const idx = items.findIndex(i => i.id === itemId);
  if (idx >= 0 && idx < items.length - 1) {
    const swapTx = db.transaction(() => {
      const temp = items[idx + 1];
      items[idx + 1] = items[idx];
      items[idx] = temp;
      const upd = db.prepare('UPDATE playlist_items SET position=? WHERE id=?');
      items.forEach((it, i) => upd.run(i + 1, it.id));
    });
    swapTx();
  }
  res.redirect(`/playlists/${playlistId}`);
});

router.post('/:id/settings', (req, res) => {
  const id = Number(req.params.id);
  const playlist = db.prepare('SELECT * FROM playlists WHERE id=?').get(id);
  if (!playlist || !canAccessPlaylist(playlist, req)) {
    return res.redirect('/playlists?error=Playlist+not+found');
  }
  const { name, loop_playlist, shuffle, type } = req.body;
  const updates = { loop_playlist: loop_playlist ? 1 : 0, shuffle: shuffle ? 1 : 0 };
  if (name && name.trim()) updates.name = name.trim();
  if (type) updates.type = type;
  const sets = Object.keys(updates).map(k => `${k}=?`).join(', ');
  const vals = Object.values(updates);
  vals.push(id);
  db.prepare(`UPDATE playlists SET ${sets} WHERE id=?`).run(...vals);
  const back = refererPath(req, '/playlists');
  res.redirect(back.includes('?') ? back + '&notice=Settings+saved' : back + '?notice=Settings+saved');
});

router.post('/:id/remove-item/:itemId', (req, res) => {
  const playlist = db.prepare('SELECT * FROM playlists WHERE id=?').get(req.params.id);
  if (!playlist || !canAccessPlaylist(playlist, req)) {
    return res.redirect('/playlists?error=Playlist+not+found');
  }
  db.prepare('DELETE FROM playlist_items WHERE id=? AND playlist_id=?')
    .run(req.params.itemId, req.params.id);
  res.redirect(`/playlists/${req.params.id}?notice=Video+removed`);
});

router.post('/:id/delete', (req, res) => {
  const id = Number(req.params.id);
  const playlist = db.prepare('SELECT * FROM playlists WHERE id=?').get(id);
  if (!playlist || !canAccessPlaylist(playlist, req)) {
    if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
      return res.status(404).json({ ok: false, error: 'Playlist tidak ditemukan' });
    }
    return res.redirect('/playlists');
  }
  const type = playlist.type || 'video';

  const inUse = db.prepare(`
    SELECT COUNT(*) AS c FROM streams
    WHERE playlist_id = ? OR title_playlist_id = ? OR thumbnail_playlist_id = ?
  `).get(id, id, id);

  if (inUse && inUse.c > 0) {
    const errorMsg = 'Playlist "' + (playlist.name || '') + '" sedang digunakan dalam menu Live dan tidak dapat dihapus.';
    if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
      return res.status(400).json({ ok: false, error: errorMsg });
    }
    return res.redirect(`/playlists?type=${encodeURIComponent(type)}&error=` + encodeURIComponent(errorMsg));
  }

  const deleteTx = db.transaction((targetId) => {
    db.prepare('DELETE FROM playlist_items WHERE playlist_id=?').run(targetId);
    db.prepare('DELETE FROM playlist_title_items WHERE playlist_id=?').run(targetId);
    db.prepare('DELETE FROM playlist_thumbnail_items WHERE playlist_id=?').run(targetId);
    db.prepare('DELETE FROM playlist_audio_items WHERE playlist_id=?').run(targetId);
    db.prepare('DELETE FROM playlists WHERE id=?').run(targetId);
  });
  deleteTx(id);
  
  if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
    return res.json({ ok: true });
  }
  const back = safeRedirectPath(req.body.redirect, `/playlists?type=${encodeURIComponent(type)}`);
  res.redirect(back + (back.includes('?') ? '&' : '?') + 'notice=Playlist+deleted');
});


// ── Title Playlist Endpoints ──
router.post('/:id/titles', (req, res) => {
  const playlistId = Number(req.params.id);
  if (!getAccessiblePlaylist(req, playlistId)) {
    return res.redirect('/playlists?type=title&error=Playlist+not+found');
  }
  const { title, description, tags } = req.body;
  if (!title || !title.trim()) {
    return res.redirect('/playlists?type=title&group_id=' + playlistId + '&error=' + encodeURIComponent('Judul harus diisi'));
  }
  const posRow = db.prepare('SELECT COALESCE(MAX(position), 0) + 1 AS next_pos FROM playlist_title_items WHERE playlist_id=?').get(playlistId);
  const nextPos = posRow ? posRow.next_pos : 1;
  db.prepare(`
    INSERT INTO playlist_title_items (playlist_id, title, description, tags, position)
    VALUES (?, ?, ?, ?, ?)
  `).run(playlistId, title.trim().slice(0, 100), (description || '').trim().slice(0, 5000), (tags || '').trim().slice(0, 500), nextPos);

  res.redirect('/playlists?type=title&group_id=' + playlistId + '&notice=' + encodeURIComponent('Judul berhasil ditambahkan'));
});

router.post('/:id/titles/:titleId/edit', (req, res) => {
  const playlistId = Number(req.params.id);
  if (!getAccessiblePlaylist(req, playlistId)) {
    return res.redirect('/playlists?type=title&error=Playlist+not+found');
  }
  const titleId = Number(req.params.titleId);
  const { title, description, tags } = req.body;
  if (!title || !title.trim()) {
    return res.redirect('/playlists?type=title&group_id=' + playlistId + '&error=' + encodeURIComponent('Judul harus diisi'));
  }
  db.prepare(`
    UPDATE playlist_title_items
    SET title=?, description=?, tags=?
    WHERE id=? AND playlist_id=?
  `).run(title.trim().slice(0, 100), (description || '').trim().slice(0, 5000), (tags || '').trim().slice(0, 500), titleId, playlistId);

  res.redirect('/playlists?type=title&group_id=' + playlistId + '&notice=' + encodeURIComponent('Judul berhasil diperbarui'));
});

router.post('/:id/titles/:titleId/delete', (req, res) => {
  const playlistId = Number(req.params.id);
  const titleId = Number(req.params.titleId);
  if (!getAccessiblePlaylist(req, playlistId)) {
    if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
      return res.status(404).json({ ok: false, error: 'Playlist tidak ditemukan' });
    }
    return res.redirect('/playlists?type=title&error=Playlist+not+found');
  }
  db.prepare('DELETE FROM playlist_title_items WHERE id=? AND playlist_id=?').run(titleId, playlistId);
  if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
    return res.json({ ok: true });
  }
  res.redirect('/playlists?type=title&group_id=' + playlistId + '&notice=' + encodeURIComponent('Judul berhasil dihapus'));
});

// Bulk Delete Titles
router.post('/:id/titles/bulk-delete', (req, res) => {
  const playlistId = Number(req.params.id);
  if (!getAccessiblePlaylist(req, playlistId)) {
    return res.redirect('/playlists?type=title&error=Playlist+not+found');
  }
  let itemIds = req.body.item_ids;
  if (!Array.isArray(itemIds)) itemIds = itemIds ? [itemIds] : [];
  const ids = itemIds.map(Number).filter(n => n > 0);
  if (ids.length > 0) {
    const placeholders = ids.map(() => '?').join(',');
    db.prepare(`DELETE FROM playlist_title_items WHERE playlist_id=? AND id IN (${placeholders})`).run(playlistId, ...ids);
  }
  res.redirect('/playlists?type=title&group_id=' + playlistId + '&notice=' + encodeURIComponent(ids.length + ' judul berhasil dihapus'));
});

// Import CSV/TXT
router.post('/:id/titles/import', (req, res) => {
  const playlistId = Number(req.params.id);
  if (!getAccessiblePlaylist(req, playlistId)) {
    return res.redirect('/playlists?type=title&error=Playlist+not+found');
  }
  upload.single('file')(req, res, (uploadErr) => {
  if (uploadErr) {
    return res.redirect('/playlists?type=title&group_id=' + playlistId + '&error=' + encodeURIComponent(uploadErr.message || 'Gagal mengupload file'));
  }
  let textData = '';
  if (req.file && req.file.buffer) {
    textData = req.file.buffer.toString('utf8');
  } else if (req.body.text_content) {
    textData = req.body.text_content;
  }

  if (!textData || !textData.trim()) {
    return res.redirect('/playlists?type=title&group_id=' + playlistId + '&error=' + encodeURIComponent('File atau teks input kosong'));
  }

  const lines = textData.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  let imported = 0;
  const posRow = db.prepare('SELECT COALESCE(MAX(position), 0) AS max_pos FROM playlist_title_items WHERE playlist_id=?').get(playlistId);
  let currentPos = posRow ? posRow.max_pos : 0;

  const insertStmt = db.prepare(`
    INSERT INTO playlist_title_items (playlist_id, title, description, tags, position)
    VALUES (?, ?, ?, ?, ?)
  `);

  const insertMany = db.transaction((rows) => {
    for (const row of rows) {
      currentPos++;
      insertStmt.run(playlistId, row.title, row.description || '', row.tags || '', currentPos);
      imported++;
    }
  });

  const parsedRows = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (i === 0 && (line.toLowerCase().startsWith('judul') || line.toLowerCase().startsWith('title'))) {
      continue;
    }
    const parts = line.match(/(".*?"|[^",\t]+)(?=\s*[,|\t]|\s*$)/g) || [line];
    const cleanParts = parts.map(p => p.replace(/^"|"$/g, '').trim());
    const t = cleanParts[0];
    if (!t) continue;
    const d = cleanParts[1] || '';
    const tg = cleanParts[2] || '';
    parsedRows.push({
      title: t.slice(0, 100),
      description: d.slice(0, 5000),
      tags: tg.slice(0, 500)
    });
  }

  if (parsedRows.length > 0) {
    insertMany(parsedRows);
  }

  res.redirect('/playlists?type=title&group_id=' + playlistId + '&notice=' + encodeURIComponent(imported + ' judul berhasil diimport'));
  });
});

// Export CSV
router.get('/:id/titles/export', (req, res) => {
  const playlistId = Number(req.params.id);
  const group = getAccessiblePlaylist(req, playlistId);
  if (!group) return res.status(404).send('Playlist tidak ditemukan');
  const items = db.prepare('SELECT title, description, tags FROM playlist_title_items WHERE playlist_id=? ORDER BY position ASC, id ASC').all(playlistId);

  const csvRows = ['Judul,Deskripsi,Tags'];
  const csvCell = (v) => {
    let t = String(v || '');
    if (/^[=+\-@\t\r]/.test(t)) t = "'" + t; // CSV formula injection guard
    return '"' + t.replace(/"/g, '""') + '"';
  };
  items.forEach(it => {
    const safeT = csvCell(it.title);
    const safeD = csvCell(it.description);
    const safeTg = csvCell(it.tags);
    csvRows.push(`${safeT},${safeD},${safeTg}`);
  });

  const fileName = (group ? group.name.replace(/[^a-zA-Z0-9_-]/g, '_') : 'playlist') + '_titles.csv';
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="' + fileName + '"');
  res.send(csvRows.join('\r\n'));
});




// ── Thumbnail Playlist Endpoints ──
router.post('/:id/thumbnails/pull-folder', (req, res) => {
  const playlistId = Number(req.params.id);
  if (!getAccessiblePlaylist(req, playlistId)) {
    return res.redirect('/playlists?type=thumbnail&error=Playlist+not+found');
  }
  const folder = assetGuard.resolveFolder(db, req.body.folder_id, 'image');
  if (folder.error || folder.folderId === null) {
    return res.redirect(`/playlists?type=thumbnail&group_id=${playlistId}&error=` + encodeURIComponent(folder.error || 'Pilih folder terlebih dahulu'));
  }
  const folderId = folder.folderId;
  const imgs = db.prepare("SELECT id, title, filename FROM images WHERE folder_id = ? AND COALESCE(status, 'uploaded') = 'uploaded' ORDER BY id ASC").all(folderId)
    .filter(img => img.filename && fs.existsSync(path.join(imagesDir, img.filename)));
  if (imgs.length === 0) {
    return res.redirect(`/playlists?type=thumbnail&group_id=${playlistId}&error=` + encodeURIComponent('Folder ini tidak memiliki file gambar di server'));
  }
  const posRow = db.prepare('SELECT COALESCE(MAX(position), 0) AS max_pos FROM playlist_thumbnail_items WHERE playlist_id=?').get(playlistId);
  let currentPos = posRow ? posRow.max_pos : 0;
  const insertStmt = db.prepare('INSERT INTO playlist_thumbnail_items (playlist_id, image_id, custom_title, position) VALUES (?, ?, ?, ?)');
  const insertMany = db.transaction((rows) => {
    for (const img of rows) {
      currentPos++;
      insertStmt.run(playlistId, img.id, img.title, currentPos);
    }
  });
  insertMany(imgs);
  res.redirect(`/playlists?type=thumbnail&group_id=${playlistId}&notice=` + encodeURIComponent(`${imgs.length} gambar berhasil ditarik dari folder`));
});

router.post('/:id/thumbnails/pull-file', (req, res) => {
  const playlistId = Number(req.params.id);
  if (!getAccessiblePlaylist(req, playlistId)) {
    return res.redirect('/playlists?type=thumbnail&error=Playlist+not+found');
  }
  const imageId = Number(req.body.image_id);
  if (!imageId) {
    return res.redirect(`/playlists?type=thumbnail&group_id=${playlistId}&error=` + encodeURIComponent('Pilih file gambar terlebih dahulu'));
  }
  const img = db.prepare("SELECT id, title, filename FROM images WHERE id = ? AND COALESCE(status, 'uploaded') = 'uploaded'").get(imageId);
  if (!img || !img.filename || !fs.existsSync(path.join(imagesDir, img.filename))) {
    return res.redirect(`/playlists?type=thumbnail&group_id=${playlistId}&error=` + encodeURIComponent('File gambar tidak ditemukan di server'));
  }
  const posRow = db.prepare('SELECT COALESCE(MAX(position), 0) + 1 AS next_pos FROM playlist_thumbnail_items WHERE playlist_id=?').get(playlistId);
  const nextPos = posRow ? posRow.next_pos : 1;
  db.prepare('INSERT INTO playlist_thumbnail_items (playlist_id, image_id, custom_title, position) VALUES (?, ?, ?, ?)').run(playlistId, img.id, img.title, nextPos);
  res.redirect(`/playlists?type=thumbnail&group_id=${playlistId}&notice=` + encodeURIComponent(`Gambar "${img.title}" berhasil ditambahkan`));
});

router.post('/:id/thumbnails/upload', (req, res) => {
  const playlistId = Number(req.params.id);
  if (!getAccessiblePlaylist(req, playlistId)) {
    return res.redirect('/playlists?type=thumbnail&error=Playlist+not+found');
  }
  const cl = Number(req.headers['content-length']) || 0;
  if (cl > 0) {
    try { diskCheck.ensureSpace(cl, 'Thumbnail upload'); }
    catch (e) {
      return res.redirect(`/playlists?type=thumbnail&group_id=${playlistId}&error=` + encodeURIComponent(e.message));
    }
  }
  imageUpload.single('file')(req, res, async (uploadErr) => {
  if (uploadErr) {
    return res.redirect(`/playlists?type=thumbnail&group_id=${playlistId}&error=` + encodeURIComponent(uploadErr.message || 'Gagal mengupload gambar'));
  }
  if (!req.file) {
    return res.redirect(`/playlists?type=thumbnail&group_id=${playlistId}&error=` + encodeURIComponent('Pilih file gambar untuk diupload'));
  }
  // Validate actual content: fake/mislabeled images are rejected.
  let validation;
  try {
    validation = await mediaProbe.validateContent(req.file.path, 'image', mediaProbe.INTERACTIVE);
  } catch (e) {
    try { fs.unlinkSync(req.file.path); } catch (_) {}
    return res.redirect(`/playlists?type=thumbnail&group_id=${playlistId}&error=` + encodeURIComponent(e.message));
  }
  if (!validation.ok) {
    try { fs.unlinkSync(req.file.path); } catch (_) {}
    return res.redirect(`/playlists?type=thumbnail&group_id=${playlistId}&error=` + encodeURIComponent(validation.error));
  }
  const title = assetGuard.nonEmptyTitle(req.body.title, path.parse(req.file.originalname).name, 'Gambar');
  const filename = req.file.filename;
  const size_bytes = req.file.size;
  const mime_type = imageMimeForFilename(req.file.filename);
  try {
    const insertTx = db.transaction(() => {
      const insertImage = db.prepare('INSERT INTO images (title, filename, size_bytes, width, height, mime_type, status) VALUES (?, ?, ?, ?, ?, ?, ?)').run(title, filename, size_bytes, validation.width, validation.height, mime_type, 'uploaded');
      const imageId = insertImage.lastInsertRowid;
      const posRow = db.prepare('SELECT COALESCE(MAX(position), 0) + 1 AS next_pos FROM playlist_thumbnail_items WHERE playlist_id=?').get(playlistId);
      const nextPos = posRow ? posRow.next_pos : 1;
      db.prepare('INSERT INTO playlist_thumbnail_items (playlist_id, image_id, custom_title, position) VALUES (?, ?, ?, ?)').run(playlistId, imageId, title, nextPos);
    });
    insertTx();
  } catch (e) {
    try { fs.unlinkSync(req.file.path); } catch (_) {}
    return res.redirect(`/playlists?type=thumbnail&group_id=${playlistId}&error=` + encodeURIComponent(e.message));
  }
  res.redirect(`/playlists?type=thumbnail&group_id=${playlistId}&notice=` + encodeURIComponent('Gambar berhasil diupload dan ditambahkan ke grup'));
  });
});

router.post('/:id/thumbnails/:itemId/delete', (req, res) => {
  const playlistId = Number(req.params.id);
  const itemId = Number(req.params.itemId);
  if (!getAccessiblePlaylist(req, playlistId)) {
    if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
      return res.status(404).json({ ok: false, error: 'Playlist tidak ditemukan' });
    }
    return res.redirect('/playlists?type=thumbnail&error=Playlist+not+found');
  }
  db.prepare('DELETE FROM playlist_thumbnail_items WHERE id=? AND playlist_id=?').run(itemId, playlistId);
  if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
    return res.json({ ok: true });
  }
  res.redirect(`/playlists?type=thumbnail&group_id=${playlistId}&notice=` + encodeURIComponent('Thumbnail berhasil dihapus dari grup'));
});

router.get('/thumbnail-item/:itemId/file', (req, res) => {
  const item = db.prepare('SELECT pti.*, img.filename FROM playlist_thumbnail_items pti LEFT JOIN images img ON img.id = pti.image_id WHERE pti.id=?').get(Number(req.params.itemId));
  if (!item || !item.filename) return res.status(404).send('File thumbnail tidak ditemukan');
  if (!getAccessiblePlaylist(req, item.playlist_id)) {
    return res.status(404).send('File thumbnail tidak ditemukan');
  }
  const safeFilename = path.basename(item.filename);
  const filePath = path.join(imagesDir, safeFilename);
  if (!fs.existsSync(filePath)) return res.status(404).send('File thumbnail tidak ada di server');
  // Content-Type from the extension allowlist only; SVG and unknown
  // extensions (e.g. a legacy .html upload) are forced to download.
  const mime = imageMimeForFilename(safeFilename);
  const dispositionName = safeFilename.replace(/["\r\n]/g, '_');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (!mime || mime === 'image/svg+xml') {
    res.setHeader('Content-Type', mime || 'application/octet-stream');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.setHeader('Content-Disposition', `attachment; filename="${dispositionName}"`);
  } else {
    res.setHeader('Content-Type', mime);
    res.setHeader('Content-Disposition', 'inline');
  }
  res.sendFile(filePath);
});

module.exports = router;
