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
const {
  safeRedirectPath, refererPath, scalar, parseOptionalId, parseIdList,
  parseBooleanField, parsePathId, guardNumericParams,
} = require('../inputUtils');
const { validatePostedFields } = require('../postedFields');
const { parseTitleCsv, formatTitleCsv, BOM } = require('../titleCsv');

// The only playlist types that exist. Anything else posted to create is
// rejected, and a playlist's type never changes after creation: a title
// group silently becoming a video playlist (or vice versa) would strand
// its items and break every stream/schedule referencing it.
const PLAYLIST_TYPES = ['video', 'muxing', 'title', 'thumbnail'];

const router = express.Router();

// Path ids are digit-only: /playlists/1e3/delete must not delete
// playlist 1000 via Number()/SQLite affinity (same for titleId /
// itemId). Junk ids are "tidak ditemukan" before any handler runs.
guardNumericParams(router, ['id', 'titleId', 'itemId'], {
  back: '/playlists',
  label: (name) => (name === 'titleId' ? 'Judul'
    : name === 'itemId' ? 'Item playlist' : 'Playlist'),
});

// Known form fields posted to a playlist path (shuffle/loop
// booleans, type enum, video/audio/image id references, playlist/
// rotation group references, id lists, folder_id, numeric fields)
// are validated even where they are not applied, so junk/ghost
// values are never silently swallowed behind a success notice.
// Round 5: settings + title_playlist_id=99999, create +
// playlist_id=99999, delete + junk rotation id and add-title +
// item_ids=1e3/folder_id=99999 all used to succeed because only
// the boolean/enum/id subset was checked here.
function postedFieldError(body, skip, req, extra) {
  // A filled `type` must be THIS group's type (type=video posted
  // to a thumbnail group's pull-file used to be swallowed while
  // the item was added). No group / another admin's group: no
  // type context, so a filled `type` rejects without naming the
  // other group's type. Callers may override via extra.
  let expectedType = null;
  const groupId = req && req.params ? req.params.id : null;
  if (groupId !== null && groupId !== undefined) {
    const group = db.prepare('SELECT * FROM playlists WHERE id=?')
      .get(Number(groupId));
    if (group && canAccessPlaylist(group, req)) {
      expectedType = group.type || 'video';
    }
  }
  const checked = validatePostedFields(db, body || {}, {
    includeType: true,
    expectedType,
    skip,
    req,
    ...(extra || {}),
  });
  return checked.error ? checked : null;
}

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

// Strict ordered id list from a form/JSON field. Junk tokens (null,
// empty, nested array, boolean, object, decimal, negative, '1e3')
// and ids that do not exist (or are not verified assets yet) are an
// error, not silently dropped: silently dropping them is how a sync
// of [null] could empty a playlist while reporting success. Only an
// absent field or a whole empty array [] means an intentionally
// empty list (uncheck-all). Returns { ids } or { error }.
function validateIdList(raw, table, label) {
  const parsed = parseIdList(raw);
  if (parsed.error) {
    return { error: `Daftar ${label} tidak valid` };
  }
  const ids = parsed.ids;
  if (ids.length === 0) return { ids };
  // Only verified assets may enter a playlist: 'unverified' (probe queue
  // was full, re-probe pending) and 'error' rows are rejected even when
  // their ids are posted directly, not just hidden from the picker.
  const allowed = {
    videos: { table: 'videos', status: "status IN ('ready', 'uploaded')" },
    audio_tracks: { table: 'audio_tracks', status: "status = 'uploaded'" },
  };
  const cfg = allowed[table];
  const placeholders = ids.map(() => '?').join(',');
  const existingSet = new Set(
    db.prepare(`SELECT id FROM ${cfg.table} WHERE id IN (${placeholders}) AND ${cfg.status}`)
      .all(...ids).map(r => Number(r.id))
  );
  const missing = ids.filter(id => !existingSet.has(id));
  if (missing.length > 0) {
    return { error: `${label} tidak ditemukan atau belum terverifikasi (id: ${missing.join(', ')})` };
  }
  return { ids };
}

// Strict shuffle/loop parse shared by create/edit/settings. Absent
// keeps the caller's default (create: loop on, shuffle off; edit:
// stored value; settings checkbox form: off). A present value must
// be 1/true/0/false — junk like 'banana' (or the string 'false',
// which is truthy) must never be coerced to 1. Returns
// { loopVal, shuffleVal } or { error }.
function parseLoopShuffle(body, defaults) {
  const loop = parseBooleanField(body ? body.loop_playlist : undefined);
  const shuffle = parseBooleanField(body ? body.shuffle : undefined);
  if (loop.error || shuffle.error) {
    return { error: 'Pilihan Loop/Shuffle tidak valid: harus 1/true atau 0/false. Tidak ada yang disimpan.' };
  }
  return {
    loopVal: loop.value === undefined ? defaults.loop : loop.value,
    shuffleVal: shuffle.value === undefined ? defaults.shuffle : shuffle.value,
  };
}

// Fetch a playlist only if it is accessible AND of the expected type.
// Item endpoints (titles/thumbnails/videos) must not accept items into
// a playlist of another type just because its id was posted directly.
function getPlaylistOfType(req, id, types) {
  const playlist = getAccessiblePlaylist(req, id);
  // Legacy rows with type='' are video playlists (the pre-type
  // default), same normalization edit/settings/sync use.
  return playlist && types.includes(playlist.type || 'video') ? playlist : null;
}

// Duplicate-title key: same visible title in one group, regardless of
// letter case or repeated spaces, is a duplicate.
function titleKey(title) {
  return String(title || '').trim().replace(/\s+/g, ' ').toLowerCase();
}

function findDuplicateTitle(playlistId, title, excludeId) {
  const key = titleKey(title);
  if (!key) return null;
  const rows = db.prepare(
    'SELECT id, title FROM playlist_title_items WHERE playlist_id=?'
  ).all(playlistId);
  return rows.find(r => r.id !== excludeId && titleKey(r.title) === key) || null;
}

// Title field limits, shared by add/edit/import. Over-long input is
// rejected with a clear message, never silently truncated: truncating
// after the duplicate check let the same 101-character title in twice
// as two identical 100-character rows.
const TITLE_MAX = 100;
const DESCRIPTION_MAX = 5000;
const TAGS_MAX = 500;

function titleLengthError(title, description, tags) {
  if (title.length > TITLE_MAX) {
    return 'Judul maksimal ' + TITLE_MAX + ' karakter (sekarang ' + title.length
      + '). Pendekkan judulnya, tidak ada yang disimpan.';
  }
  if (description.length > DESCRIPTION_MAX) {
    return 'Deskripsi maksimal ' + DESCRIPTION_MAX + ' karakter (sekarang '
      + description.length + '). Pendekkan deskripsinya, tidak ada yang disimpan.';
  }
  if (tags.length > TAGS_MAX) {
    return 'Tags maksimal ' + TAGS_MAX + ' karakter (sekarang ' + tags.length
      + '). Pendekkan tags-nya, tidak ada yang disimpan.';
  }
  return null;
}

router.get('/', (req, res) => {
  const typeFilter = PLAYLIST_TYPES.includes(req.query.type) ? req.query.type : 'video';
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

  const groupId = parsePathId(req.query.group_id);
  if (typeFilter === 'title' && groupId) {
    const grp = db.prepare("SELECT * FROM playlists WHERE id = ? AND type = ?").get(groupId, 'title');
    if (grp && canAccessPlaylist(grp, req)) {
      selectedGroup = grp;
      titleItems = db.prepare('SELECT * FROM playlist_title_items WHERE playlist_id = ? ORDER BY position ASC, id ASC').all(selectedGroup.id);
    }
  } else if (typeFilter === 'thumbnail' && groupId) {
    const grp = db.prepare("SELECT * FROM playlists WHERE id = ? AND type = ?").get(groupId, 'thumbnail');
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
  const name = scalar(req.body.name);
  const wantsJson = req.xhr || (req.headers.accept && req.headers.accept.includes('json'));
  // Type is an enum: one whitelist value exactly. type[x]=title
  // (object) or a repeated type (array, valid-first) is an error,
  // never dropped to the 'video' default / first value.
  // Body `type` chooses the new group's type; a query-string
  // `type` is never applied, so it must at least agree with the
  // chosen type instead of riding along swallowed.
  const bodyType = typeof req.body.type === 'string'
    && PLAYLIST_TYPES.includes(req.body.type) ? req.body.type : 'video';
  const posted = validatePostedFields(db, req.body, {
    includeType: true,
    expectedType: bodyType,
    req,
  });
  const type = (posted.enums && posted.enums.type) || 'video';
  const fail = (errMsg, backType) => {
    if (wantsJson) return res.status(400).json({ ok: false, error: errMsg });
    return res.redirect('/playlists?type=' + encodeURIComponent(backType || type)
      + '&error=' + encodeURIComponent(errMsg));
  };
  if (posted.error) {
    return fail(posted.error.includes('Tipe playlist')
      ? 'Tipe playlist tidak valid. Tipe yang sah: video, muxing, title, thumbnail.'
      : posted.error, 'video');
  }
  if (!name) {
    return fail('Nama playlist wajib diisi');
  }

  const userId = getCurrentUserId(req);
  const videoCheck = validateIdList(req.body.video_ids, 'videos', 'Video');
  if (videoCheck.error) return fail(videoCheck.error);
  const audioCheck = validateIdList(req.body.audio_ids, 'audio_tracks', 'Audio');
  if (audioCheck.error) return fail(audioCheck.error);
  const videoIds = videoCheck.ids;
  const audioIds = audioCheck.ids;

  // Items must match the playlist type: titles/thumbnails are added
  // through their own endpoints, audio only belongs in muxing.
  if ((type === 'title' || type === 'thumbnail') && (videoIds.length > 0 || audioIds.length > 0)) {
    return fail(type === 'title'
      ? 'Grup judul tidak bisa diisi video/audio. Tambahkan judul lewat menu grup judul.'
      : 'Grup thumbnail tidak bisa diisi video/audio. Tambahkan gambar lewat menu grup thumbnail.');
  }
  if (type === 'video' && audioIds.length > 0) {
    return fail('Playlist video tidak bisa diisi track audio. Gunakan playlist muxing untuk video + audio.');
  }
  if (type === 'muxing' && (videoIds.length === 0 || audioIds.length === 0)) {
    return fail('Pilih minimal 1 video visual dan 1 track audio untuk membuat Playlist Muxing.');
  }

  const loopShuffle = parseLoopShuffle(req.body, { loop: 1, shuffle: 0 });
  if (loopShuffle.error) return fail(loopShuffle.error);
  const { loopVal, shuffleVal } = loopShuffle;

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
  res.send(BOM + sample);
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

  const type = playlist.type || 'video';
  const fail = (errMsg) => {
    if (wantsJson) return res.status(400).json({ ok: false, error: errMsg });
    return res.redirect(`/playlists?type=${encodeURIComponent(type)}&error=` + encodeURIComponent(errMsg));
  };
  // A stored type outside the whitelist (hand-edited/imported row)
  // rejects up front, same as sync: the item lists below are only
  // applied for video/muxing, so editing a 'banana' playlist used to
  // validate video_ids/audio_ids, apply neither, rename the row and
  // still report ok:true with empty contents. Nothing is mutated.
  // (Delete stays allowed so such a row can still be cleaned up.)
  if (!PLAYLIST_TYPES.includes(type)) {
    return fail(`Tipe playlist tidak dikenal (${type}), tidak bisa diedit`);
  }
  // Known fields (type enum, shuffle/loop, id references) strict:
  // type[x]=... or a repeated type must not be dropped/first-wins.
  const posted = validatePostedFields(db, req.body, {
    includeType: true,
    expectedType: type,
    req,
  });
  if (posted.error) return fail(posted.error);
  // Type is fixed at creation; an edit may repeat it, never change it.
  const postedType = posted.enums.type;
  if (postedType && postedType !== type) {
    return fail(`Tipe playlist tidak bisa diganti (sekarang: ${type}). Buat playlist baru bila perlu tipe lain.`);
  }
  const nextName = scalar(req.body.name) || playlist.name || '';
  if (!nextName) {
    return fail('Nama playlist wajib diisi');
  }

  const hasVideoIdsParam = req.body.video_ids !== undefined;
  const hasAudioIdsParam = req.body.audio_ids !== undefined;
  const videoCheck = validateIdList(req.body.video_ids, 'videos', 'Video');
  if (videoCheck.error) return fail(videoCheck.error);
  const audioCheck = validateIdList(req.body.audio_ids, 'audio_tracks', 'Audio');
  if (audioCheck.error) return fail(audioCheck.error);
  const videoIds = videoCheck.ids;
  const audioIds = audioCheck.ids;

  if ((type === 'title' || type === 'thumbnail') && (videoIds.length > 0 || audioIds.length > 0)) {
    return fail(type === 'title'
      ? 'Grup judul tidak bisa diisi video/audio. Tambahkan judul lewat menu grup judul.'
      : 'Grup thumbnail tidak bisa diisi video/audio. Tambahkan gambar lewat menu grup thumbnail.');
  }
  if (type === 'video' && audioIds.length > 0) {
    return fail('Playlist video tidak bisa diisi track audio. Gunakan playlist muxing untuk video + audio.');
  }
  if (type === 'muxing') {
    // An absent list keeps the current items (name-only edit); a list
    // that is present must not empty either side of the muxing pair.
    const currentVideos = db.prepare(
      'SELECT COUNT(*) AS c FROM playlist_items WHERE playlist_id=?').get(id).c;
    const currentAudios = db.prepare(
      'SELECT COUNT(*) AS c FROM playlist_audio_items WHERE playlist_id=?').get(id).c;
    const nextVideoCount = hasVideoIdsParam ? videoIds.length : currentVideos;
    const nextAudioCount = hasAudioIdsParam ? audioIds.length : currentAudios;
    if (nextVideoCount === 0 || nextAudioCount === 0) {
      return fail('Pilih minimal 1 video visual dan 1 track audio untuk menyimpan Playlist Muxing. Isi lama tidak diubah.');
    }
  }

  const loopShuffle = parseLoopShuffle(req.body, {
    loop: playlist.loop_playlist, shuffle: playlist.shuffle,
  });
  if (loopShuffle.error) return fail(loopShuffle.error);
  const { loopVal, shuffleVal } = loopShuffle;

  const updateTx = db.transaction(() => {
    const updated = db.prepare('UPDATE playlists SET name=?, loop_playlist=?, shuffle=? WHERE id=?')
      .run(nextName, loopVal, shuffleVal, id);
    if (updated.changes === 0) throw new Error('Playlist tidak ditemukan');

    // Only a submitted list replaces items; an absent list (name-only
    // edit) leaves the current items untouched.
    if (hasVideoIdsParam && (type === 'video' || type === 'muxing')) {
      db.prepare('DELETE FROM playlist_items WHERE playlist_id=?').run(id);
      const insertVideo = db.prepare(
        'INSERT INTO playlist_items (playlist_id, video_id, position) VALUES (?, ?, ?)'
      );
      videoIds.forEach((vid, idx) => insertVideo.run(id, vid, idx + 1));
    }

    if (hasAudioIdsParam && type === 'muxing') {
      db.prepare('DELETE FROM playlist_audio_items WHERE playlist_id=?').run(id);
      const insertAudio = db.prepare(
        'INSERT INTO playlist_audio_items (playlist_id, audio_id, position) VALUES (?, ?, ?)'
      );
      audioIds.forEach((aid, idx) => insertAudio.run(id, aid, idx + 1));
    }
  });

  try {
    updateTx();
  } catch (e) {
    return fail(e.message);
  }

  if (wantsJson) {
    const videoCount = db.prepare(
      'SELECT COUNT(*) AS c FROM playlist_items WHERE playlist_id=?').get(id).c;
    const audioCount = db.prepare(
      'SELECT COUNT(*) AS c FROM playlist_audio_items WHERE playlist_id=?').get(id).c;
    return res.json({ ok: true, id, videoCount, audioCount });
  }
  return res.redirect(`/playlists?type=${encodeURIComponent(type)}&notice=` + encodeURIComponent(`Playlist "${nextName}" berhasil diperbarui`));
}

router.post('/:id/edit', express.json(), handleEditPlaylist);
router.post('/:id/muxing', express.json(), handleEditPlaylist);

// Sync playlist items with submitted list. Every input is validated
// BEFORE any row is touched, and the replacement runs in one
// transaction, so a rejected sync leaves the old items fully intact.
// A muxing playlist can never be synced down to 0 video / 0 audio.
router.post('/:id/sync', express.json(), (req, res) => {
  const id = Number(req.params.id);
  const playlist = db.prepare('SELECT * FROM playlists WHERE id=?').get(id);
  if (!playlist || !canAccessPlaylist(playlist, req)) {
    return res.status(404).json({ ok: false, error: 'Playlist tidak ditemukan' });
  }
  const fail = (errMsg) => res.status(400).json({ ok: false, error: errMsg });
  const body = (req.body && typeof req.body === 'object' && !Array.isArray(req.body))
    ? req.body : null;
  if (!body) return fail('Data sync tidak valid');
  const type = playlist.type || 'video';
  const postedSync = validatePostedFields(db, body, {
    includeType: true,
    expectedType: type,
    req,
  });
  if (postedSync.error) return fail(postedSync.error);
  if (type !== 'video' && type !== 'muxing') {
    return fail(type === 'title'
      ? 'Grup judul tidak bisa di-sync dengan daftar video/audio'
      : type === 'thumbnail'
        ? 'Grup thumbnail tidak bisa di-sync dengan daftar video/audio'
        : `Tipe playlist tidak dikenal (${type}), tidak bisa di-sync`);
  }
  if (body.video_ids === undefined) {
    return fail('Daftar video_ids wajib dikirim untuk sync playlist');
  }
  if (type === 'muxing' && body.audio_ids === undefined) {
    return fail('Daftar audio_ids wajib dikirim untuk sync playlist muxing');
  }
  const videoCheck = validateIdList(body.video_ids, 'videos', 'Video');
  if (videoCheck.error) return fail(videoCheck.error + '. Isi playlist tidak diubah.');
  const audioCheck = validateIdList(body.audio_ids, 'audio_tracks', 'Audio');
  if (audioCheck.error) return fail(audioCheck.error + '. Isi playlist tidak diubah.');
  const requested = videoCheck.ids;
  const requestedAudio = audioCheck.ids;
  if (type === 'video' && requestedAudio.length > 0) {
    return fail('Playlist video tidak bisa diisi track audio. Gunakan playlist muxing untuk video + audio.');
  }
  if (type === 'muxing' && (requested.length === 0 || requestedAudio.length === 0)) {
    return fail('Playlist muxing harus berisi minimal 1 video visual dan 1 track audio. Isi lama tidak diubah.');
  }

  const current = db.prepare(
    'SELECT video_id FROM playlist_items WHERE playlist_id=? ORDER BY position ASC, id ASC'
  ).all(id).map(r => r.video_id);
  const currentSet = new Set(current);
  const requestedSet = new Set(requested);
  const toRemove = current.filter(v => !requestedSet.has(v));
  const toAdd = requested.filter(v => !currentSet.has(v));
  const currentAudio = db.prepare(
    'SELECT audio_id FROM playlist_audio_items WHERE playlist_id=? ORDER BY position ASC, id ASC'
  ).all(id).map(r => r.audio_id);

  const syncTx = db.transaction(() => {
    db.prepare('DELETE FROM playlist_items WHERE playlist_id=?').run(id);
    const insertStmt = db.prepare(
      'INSERT INTO playlist_items (playlist_id, video_id, position) VALUES (?, ?, ?)'
    );
    requested.forEach((vid, idx) => insertStmt.run(id, vid, idx + 1));

    if (type === 'muxing') {
      db.prepare('DELETE FROM playlist_audio_items WHERE playlist_id=?').run(id);
      const insertAudioStmt = db.prepare(
        'INSERT INTO playlist_audio_items (playlist_id, audio_id, position) VALUES (?, ?, ?)'
      );
      requestedAudio.forEach((aid, idx) => insertAudioStmt.run(id, aid, idx + 1));
    }
  });
  syncTx();

  res.json({
    ok: true,
    added: toAdd.length,
    removed: toRemove.length,
    videoCount: requested.length,
    audioCount: type === 'muxing' ? requestedAudio.length : currentAudio.length,
  });
});

router.post('/:id/add-video', (req, res) => {
  const fieldErr = postedFieldError(req.body, null, req);
  if (fieldErr) {
    return res.redirect('/playlists?error=' + encodeURIComponent(fieldErr.error));
  }
  const playlist = getPlaylistOfType(req, req.params.id, ['video', 'muxing']);
  if (!playlist) {
    return res.redirect('/playlists?error=' + encodeURIComponent(
      'Video hanya bisa ditambahkan ke playlist video/muxing'));
  }
  // One video only, strictly: a repeated/array video_id (even the
  // same id twice) or junk like '1e3' is rejected, never first-wins.
  const videoField = parseOptionalId(req.body.video_id);
  if (videoField.error || !videoField.id) {
    return res.redirect(`/playlists/${playlist.id}?error=` + encodeURIComponent(
      videoField.error
        ? 'Pilihan video tidak valid: harus berupa satu id angka'
        : 'Pilih satu video'));
  }
  const check = validateIdList([videoField.id], 'videos', 'Video');
  if (check.error) {
    return res.redirect(`/playlists/${playlist.id}?error=`
      + encodeURIComponent(check.error));
  }
  const maxPos = db.prepare('SELECT MAX(position) AS m FROM playlist_items WHERE playlist_id=?')
    .get(playlist.id).m || 0;
  db.prepare('INSERT INTO playlist_items (playlist_id, video_id, position) VALUES (?, ?, ?)')
    .run(playlist.id, check.ids[0], maxPos + 1);
  res.redirect(`/playlists/${playlist.id}?notice=Video+added`);
});

router.post('/:id/move-up/:itemId', (req, res) => {
  const fieldErr = postedFieldError(req.body, null, req);
  if (fieldErr) return res.redirect('/playlists?error=' + encodeURIComponent(fieldErr.error));
  const playlistId = Number(req.params.id);
  const itemId = Number(req.params.itemId);
  const playlist = getPlaylistOfType(req, playlistId, ['video', 'muxing']);
  if (!playlist) {
    return res.redirect('/playlists?error=Playlist+not+found');
  }
  const items = db.prepare('SELECT id, position FROM playlist_items WHERE playlist_id=? ORDER BY position ASC, id ASC').all(playlistId);
  const idx = items.findIndex(i => i.id === itemId);
  if (idx < 0) {
    return res.redirect(`/playlists/${playlistId}?error=` + encodeURIComponent('Item playlist tidak ditemukan'));
  }
  if (idx === 0) {
    return res.redirect(`/playlists/${playlistId}?error=` + encodeURIComponent(
      'Item sudah paling atas, tidak bisa dipindah lagi'));
  }
  {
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
  const fieldErr = postedFieldError(req.body, null, req);
  if (fieldErr) return res.redirect('/playlists?error=' + encodeURIComponent(fieldErr.error));
  const playlistId = Number(req.params.id);
  const itemId = Number(req.params.itemId);
  const playlist = getPlaylistOfType(req, playlistId, ['video', 'muxing']);
  if (!playlist) {
    return res.redirect('/playlists?error=Playlist+not+found');
  }
  const items = db.prepare('SELECT id, position FROM playlist_items WHERE playlist_id=? ORDER BY position ASC, id ASC').all(playlistId);
  const idx = items.findIndex(i => i.id === itemId);
  if (idx < 0) {
    return res.redirect(`/playlists/${playlistId}?error=` + encodeURIComponent('Item playlist tidak ditemukan'));
  }
  if (idx === items.length - 1) {
    return res.redirect(`/playlists/${playlistId}?error=` + encodeURIComponent(
      'Item sudah paling bawah, tidak bisa dipindah lagi'));
  }
  {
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
  const back0 = refererPath(req, '/playlists');
  const failSettings = (errMsg) => res.redirect(
    back0 + (back0.includes('?') ? '&' : '?') + 'error=' + encodeURIComponent(errMsg));
  const type = playlist.type || 'video';
  // Same unknown-stored-type rejection as edit/sync, before any
  // mutation: settings on a 'banana' playlist must not report
  // success for a group no list/dropdown will ever show.
  if (!PLAYLIST_TYPES.includes(type)) {
    return failSettings(`Tipe playlist tidak dikenal (${type}), tidak bisa diubah pengaturannya`);
  }
  const posted = validatePostedFields(db, req.body, {
    includeType: true,
    expectedType: type,
    req,
  });
  if (posted.error) return failSettings(posted.error);
  // Type is fixed at creation; settings may repeat it, never change
  // it. type[x]=video / repeated type is an enum error above, not
  // silently ignored behind a success notice.
  const postedType = posted.enums.type;
  if (postedType && postedType !== type) {
    return failSettings(`Tipe playlist tidak bisa diganti (sekarang: ${type}). Buat playlist baru bila perlu tipe lain.`);
  }
  const loopShuffle = parseLoopShuffle(req.body, { loop: 0, shuffle: 0 });
  if (loopShuffle.error) return failSettings(loopShuffle.error);
  const updates = { loop_playlist: loopShuffle.loopVal, shuffle: loopShuffle.shuffleVal };
  if (req.body.name !== undefined) {
    const nextName = scalar(req.body.name);
    if (!nextName) return failSettings('Nama playlist wajib diisi');
    updates.name = nextName;
  }
  const sets = Object.keys(updates).map(k => `${k}=?`).join(', ');
  const vals = Object.values(updates);
  vals.push(id);
  const updated = db.prepare(`UPDATE playlists SET ${sets} WHERE id=?`).run(...vals);
  if (updated.changes === 0) return failSettings('Playlist tidak ditemukan');
  const back = refererPath(req, '/playlists');
  res.redirect(back.includes('?') ? back + '&notice=Settings+saved' : back + '?notice=Settings+saved');
});

router.post('/:id/remove-item/:itemId', (req, res) => {
  const fieldErr = postedFieldError(req.body, null, req);
  if (fieldErr) return res.redirect('/playlists?error=' + encodeURIComponent(fieldErr.error));
  const playlist = getPlaylistOfType(req, req.params.id, ['video', 'muxing']);
  if (!playlist) {
    return res.redirect('/playlists?error=Playlist+not+found');
  }
  if (playlist.type === 'muxing') {
    const item = db.prepare('SELECT id FROM playlist_items WHERE id=? AND playlist_id=?')
      .get(req.params.itemId, playlist.id);
    const count = db.prepare('SELECT COUNT(*) AS c FROM playlist_items WHERE playlist_id=?')
      .get(playlist.id).c;
    if (item && count <= 1) {
      return res.redirect(`/playlists/${playlist.id}?error=` + encodeURIComponent(
        'Playlist muxing harus berisi minimal 1 video visual. Tambahkan video lain dulu sebelum menghapus ini.'));
    }
  }
  const removed = db.prepare('DELETE FROM playlist_items WHERE id=? AND playlist_id=?')
    .run(req.params.itemId, playlist.id);
  if (removed.changes === 0) {
    return res.redirect(`/playlists/${playlist.id}?error=` + encodeURIComponent('Item playlist tidak ditemukan'));
  }
  res.redirect(`/playlists/${playlist.id}?notice=Video+removed`);
});

router.post('/:id/delete', (req, res) => {
  const fieldErr = postedFieldError(req.body, null, req);
  if (fieldErr) {
    if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
      return res.status(400).json({ ok: false, error: fieldErr.error });
    }
    return res.redirect('/playlists?error=' + encodeURIComponent(fieldErr.error));
  }
  const id = Number(req.params.id);
  const playlist = db.prepare('SELECT * FROM playlists WHERE id=?').get(id);
  if (!playlist || !canAccessPlaylist(playlist, req)) {
    if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
      return res.status(404).json({ ok: false, error: 'Playlist tidak ditemukan' });
    }
    return res.redirect('/playlists?error=' + encodeURIComponent('Playlist tidak ditemukan'));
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
    const deleted = db.prepare('DELETE FROM playlists WHERE id=?').run(targetId);
    if (deleted.changes === 0) throw new Error('Playlist tidak ditemukan');
  });
  try {
    deleteTx(id);
  } catch (e) {
    if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
      return res.status(404).json({ ok: false, error: e.message });
    }
    return res.redirect(`/playlists?type=${encodeURIComponent(type)}&error=` + encodeURIComponent(e.message));
  }

  if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
    return res.json({ ok: true });
  }
  const back = safeRedirectPath(req.body.redirect, `/playlists?type=${encodeURIComponent(type)}`);
  res.redirect(back + (back.includes('?') ? '&' : '?') + 'notice=Playlist+deleted');
});


// ── Title Playlist Endpoints ──
router.post('/:id/titles', (req, res) => {
  const fieldErr = postedFieldError(req.body, null, req);
  if (fieldErr) return res.redirect('/playlists?type=title&error=' + encodeURIComponent(fieldErr.error));
  const playlistId = Number(req.params.id);
  if (!getPlaylistOfType(req, playlistId, ['title'])) {
    return res.redirect('/playlists?type=title&error=' + encodeURIComponent(
      'Judul hanya bisa ditambahkan ke grup judul'));
  }
  const title = scalar(req.body.title);
  const description = (typeof req.body.description === 'string' ? req.body.description : scalar(req.body.description)).trim();
  const tags = scalar(req.body.tags);
  if (!title) {
    return res.redirect('/playlists?type=title&group_id=' + playlistId + '&error=' + encodeURIComponent('Judul harus diisi'));
  }
  const lengthError = titleLengthError(title, description, tags);
  if (lengthError) {
    return res.redirect('/playlists?type=title&group_id=' + playlistId + '&error=' + encodeURIComponent(lengthError));
  }
  if (findDuplicateTitle(playlistId, title)) {
    return res.redirect('/playlists?type=title&group_id=' + playlistId + '&error=' + encodeURIComponent(
      'Judul "' + title + '" sudah ada di grup ini, tidak ditambahkan lagi'));
  }
  const posRow = db.prepare('SELECT COALESCE(MAX(position), 0) + 1 AS next_pos FROM playlist_title_items WHERE playlist_id=?').get(playlistId);
  const nextPos = posRow ? posRow.next_pos : 1;
  db.prepare(`
    INSERT INTO playlist_title_items (playlist_id, title, description, tags, position)
    VALUES (?, ?, ?, ?, ?)
  `).run(playlistId, title, description, tags, nextPos);

  res.redirect('/playlists?type=title&group_id=' + playlistId + '&notice=' + encodeURIComponent('Judul berhasil ditambahkan'));
});

router.post('/:id/titles/:titleId/edit', (req, res) => {
  const fieldErr = postedFieldError(req.body, null, req);
  if (fieldErr) return res.redirect('/playlists?type=title&error=' + encodeURIComponent(fieldErr.error));
  const playlistId = Number(req.params.id);
  if (!getPlaylistOfType(req, playlistId, ['title'])) {
    return res.redirect('/playlists?type=title&error=' + encodeURIComponent(
      'Judul hanya bisa diubah di grup judul'));
  }
  const titleId = Number(req.params.titleId);
  const title = scalar(req.body.title);
  const description = (typeof req.body.description === 'string' ? req.body.description : scalar(req.body.description)).trim();
  const tags = scalar(req.body.tags);
  if (!title) {
    return res.redirect('/playlists?type=title&group_id=' + playlistId + '&error=' + encodeURIComponent('Judul harus diisi'));
  }
  const lengthError = titleLengthError(title, description, tags);
  if (lengthError) {
    return res.redirect('/playlists?type=title&group_id=' + playlistId + '&error=' + encodeURIComponent(lengthError));
  }
  if (findDuplicateTitle(playlistId, title, titleId)) {
    return res.redirect('/playlists?type=title&group_id=' + playlistId + '&error=' + encodeURIComponent(
      'Judul "' + title + '" sudah ada di grup ini, perubahan tidak disimpan'));
  }
  const updated = db.prepare(`
    UPDATE playlist_title_items
    SET title=?, description=?, tags=?
    WHERE id=? AND playlist_id=?
  `).run(title, description, tags, titleId, playlistId);
  if (updated.changes === 0) {
    return res.redirect('/playlists?type=title&group_id=' + playlistId + '&error=' + encodeURIComponent('Judul tidak ditemukan'));
  }

  res.redirect('/playlists?type=title&group_id=' + playlistId + '&notice=' + encodeURIComponent('Judul berhasil diperbarui'));
});

router.post('/:id/titles/:titleId/delete', (req, res) => {
  const fieldErr = postedFieldError(req.body, null, req);
  if (fieldErr) {
    if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
      return res.status(400).json({ ok: false, error: fieldErr.error });
    }
    return res.redirect('/playlists?type=title&error=' + encodeURIComponent(fieldErr.error));
  }
  const playlistId = Number(req.params.id);
  const titleId = Number(req.params.titleId);
  if (!getPlaylistOfType(req, playlistId, ['title'])) {
    if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
      return res.status(404).json({ ok: false, error: 'Playlist tidak ditemukan' });
    }
    return res.redirect('/playlists?type=title&error=Playlist+not+found');
  }
  const deleted = db.prepare('DELETE FROM playlist_title_items WHERE id=? AND playlist_id=?').run(titleId, playlistId);
  if (deleted.changes === 0) {
    if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
      return res.status(404).json({ ok: false, error: 'Judul tidak ditemukan' });
    }
    return res.redirect('/playlists?type=title&group_id=' + playlistId + '&error=' + encodeURIComponent('Judul tidak ditemukan'));
  }
  if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
    return res.json({ ok: true });
  }
  res.redirect('/playlists?type=title&group_id=' + playlistId + '&notice=' + encodeURIComponent('Judul berhasil dihapus'));
});

// Bulk Delete Titles. The id list is parsed strictly and rejected
// whole before any delete: junk tokens ('abc', '1.5', '1e3', an
// object from item_ids[x]=1) used to be filtered silently, so the
// notice claimed more deletions than happened — and '1e3' really
// deleted title id 1000. The notice counts actual deleted rows.
router.post('/:id/titles/bulk-delete', (req, res) => {
  const fieldErr = postedFieldError(req.body, null, req,
    { allowGhostLists: ['item_ids'] });
  if (fieldErr) return res.redirect('/playlists?type=title&error=' + encodeURIComponent(fieldErr.error));
  const playlistId = Number(req.params.id);
  if (!getPlaylistOfType(req, playlistId, ['title'])) {
    return res.redirect('/playlists?type=title&error=Playlist+not+found');
  }
  const back = '/playlists?type=title&group_id=' + playlistId;
  const parsed = parseIdList(req.body.item_ids);
  if (parsed.error) {
    return res.redirect(back + '&error=' + encodeURIComponent(
      'Daftar judul tidak valid. Tidak ada judul yang dihapus.'));
  }
  if (parsed.ids.length === 0) {
    return res.redirect(back + '&error=' + encodeURIComponent(
      'Pilih judul yang mau dihapus terlebih dahulu'));
  }
  const placeholders = parsed.ids.map(() => '?').join(',');
  const result = db.prepare(
    `DELETE FROM playlist_title_items WHERE playlist_id=? AND id IN (${placeholders})`
  ).run(playlistId, ...parsed.ids);
  if (result.changes === 0) {
    return res.redirect(back + '&error=' + encodeURIComponent('Judul tidak ditemukan. Tidak ada judul yang dihapus.'));
  }
  res.redirect(back + '&notice=' + encodeURIComponent(result.changes + ' judul berhasil dihapus'));
});

// Import CSV/TXT. Parsing lives in src/titleCsv.js: quoted multiline
// descriptions stay one row, "" unescapes, semicolon (Excel ID) files
// parse, and only a real header row is skipped. Duplicates (against the
// group and within the file) and empty titles are skipped and reported,
// never silently doubled; over-long fields reject the whole import
// instead of being silently truncated.
router.post('/:id/titles/import', (req, res) => {
  const playlistId = Number(req.params.id);
  if (!getPlaylistOfType(req, playlistId, ['title'])) {
    return res.redirect('/playlists?type=title&error=' + encodeURIComponent(
      'Import judul hanya bisa ke grup judul'));
  }
  upload.single('file')(req, res, (uploadErr) => {
  if (uploadErr) {
    return res.redirect('/playlists?type=title&group_id=' + playlistId + '&error=' + encodeURIComponent(uploadErr.message || 'Gagal mengupload file'));
  }
  const importFieldErr = postedFieldError(req.body, null, req);
  if (importFieldErr) {
    return res.redirect('/playlists?type=title&group_id=' + playlistId + '&error=' + encodeURIComponent(importFieldErr.error));
  }
  let textData = '';
  if (req.file && req.file.buffer) {
    textData = req.file.buffer.toString('utf8');
  } else if (typeof req.body.text_content === 'string') {
    textData = req.body.text_content;
  }

  if (!textData || !textData.trim()) {
    return res.redirect('/playlists?type=title&group_id=' + playlistId + '&error=' + encodeURIComponent('File atau teks input kosong'));
  }

  let parsed;
  try {
    parsed = parseTitleCsv(textData);
  } catch (parseErr) {
    // Malformed quoting (unclosed quote, junk after a closing quote):
    // reject the whole import, never import a merged subset.
    return res.redirect('/playlists?type=title&group_id=' + playlistId + '&error=' + encodeURIComponent(
      parseErr.message + ' Tidak ada yang diimport.'));
  }
  const { skippedEmpty } = parsed;
  // Same field rules as manual add/edit, which trim title,
  // description and tags before measuring/storing: padding spaces
  // inside a quoted CSV cell must not count towards the length
  // limits (nor be stored) when the manual form would have trimmed
  // them away and accepted the row.
  const rows = parsed.rows.map(r => ({
    title: r.title.trim(),
    description: r.description.trim(),
    tags: r.tags.trim(),
  })).filter(r => r.title !== '');
  if (rows.length === 0) {
    return res.redirect('/playlists?type=title&group_id=' + playlistId + '&error=' + encodeURIComponent(
      'Tidak ada judul yang bisa diimport dari file/teks itu'));
  }
  const tooLong = rows.filter(r => r.title.length > TITLE_MAX
    || r.description.length > DESCRIPTION_MAX || r.tags.length > TAGS_MAX);
  if (tooLong.length > 0) {
    return res.redirect('/playlists?type=title&group_id=' + playlistId + '&error=' + encodeURIComponent(
      tooLong.length + ' baris melebihi batas (judul maks ' + TITLE_MAX
      + ', deskripsi maks ' + DESCRIPTION_MAX + ', tags maks ' + TAGS_MAX + ' karakter). '
      + 'Tidak ada yang diimport, perbaiki file lalu coba lagi.'));
  }

  const existingKeys = new Set(
    db.prepare('SELECT title FROM playlist_title_items WHERE playlist_id=?')
      .all(playlistId).map(r => titleKey(r.title)));
  const toInsert = [];
  let skippedDuplicate = 0;
  for (const row of rows) {
    const key = titleKey(row.title);
    if (existingKeys.has(key)) {
      skippedDuplicate++;
      continue;
    }
    existingKeys.add(key);
    toInsert.push(row);
  }

  const posRow = db.prepare('SELECT COALESCE(MAX(position), 0) AS max_pos FROM playlist_title_items WHERE playlist_id=?').get(playlistId);
  let currentPos = posRow ? posRow.max_pos : 0;
  const insertStmt = db.prepare(`
    INSERT INTO playlist_title_items (playlist_id, title, description, tags, position)
    VALUES (?, ?, ?, ?, ?)
  `);
  const insertMany = db.transaction((insertRows) => {
    for (const row of insertRows) {
      currentPos++;
      insertStmt.run(playlistId, row.title, row.description || '', row.tags || '', currentPos);
    }
  });
  if (toInsert.length > 0) insertMany(toInsert);

  let notice = toInsert.length + ' judul berhasil diimport';
  if (skippedDuplicate > 0) notice += ', ' + skippedDuplicate + ' duplikat dilewati';
  if (skippedEmpty > 0) notice += ', ' + skippedEmpty + ' baris tanpa judul dilewati';
  res.redirect('/playlists?type=title&group_id=' + playlistId + '&notice=' + encodeURIComponent(notice));
  });
});

// Export CSV (BOM so Excel reads UTF-8 titles correctly; the format
// roundtrips exactly through the importer above).
router.get('/:id/titles/export', (req, res) => {
  const playlistId = Number(req.params.id);
  const group = getPlaylistOfType(req, playlistId, ['title']);
  if (!group) return res.status(404).send('Grup judul tidak ditemukan');
  const items = db.prepare('SELECT title, description, tags FROM playlist_title_items WHERE playlist_id=? ORDER BY position ASC, id ASC').all(playlistId);
  const fileName = group.name.replace(/[^a-zA-Z0-9_-]/g, '_') + '_titles.csv';
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="' + fileName + '"');
  res.send(formatTitleCsv(items));
});



// ── Thumbnail Playlist Endpoints ──
router.post('/:id/thumbnails/pull-folder', (req, res) => {
  const fieldErr = postedFieldError(req.body, null, req,
    { folderType: 'image' });
  if (fieldErr) return res.redirect('/playlists?type=thumbnail&error=' + encodeURIComponent(fieldErr.error));
  const playlistId = Number(req.params.id);
  if (!getPlaylistOfType(req, playlistId, ['thumbnail'])) {
    return res.redirect('/playlists?type=thumbnail&error=' + encodeURIComponent(
      'Gambar hanya bisa ditambahkan ke grup thumbnail'));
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
  // image_id is validated below with the file-on-server check.
  const fieldErr = postedFieldError(req.body, ['image_id'], req,
    { folderType: 'image' });
  if (fieldErr) return res.redirect('/playlists?type=thumbnail&error=' + encodeURIComponent(fieldErr.error));
  const playlistId = Number(req.params.id);
  if (!getPlaylistOfType(req, playlistId, ['thumbnail'])) {
    return res.redirect('/playlists?type=thumbnail&error=' + encodeURIComponent(
      'Gambar hanya bisa ditambahkan ke grup thumbnail'));
  }
  // Strict id: '1e3' must not become image 1000, and a repeated/
  // array image_id must not silently take the first value.
  const imageField = parseOptionalId(req.body.image_id);
  if (imageField.error) {
    return res.redirect(`/playlists?type=thumbnail&group_id=${playlistId}&error=` + encodeURIComponent('Pilihan gambar tidak valid: harus berupa id angka. Tidak ada yang ditambahkan.'));
  }
  if (!imageField.id) {
    return res.redirect(`/playlists?type=thumbnail&group_id=${playlistId}&error=` + encodeURIComponent('Pilih file gambar terlebih dahulu'));
  }
  const img = db.prepare("SELECT id, title, filename FROM images WHERE id = ? AND COALESCE(status, 'uploaded') = 'uploaded'").get(imageField.id);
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
  if (!getPlaylistOfType(req, playlistId, ['thumbnail'])) {
    return res.redirect('/playlists?type=thumbnail&error=' + encodeURIComponent(
      'Gambar hanya bisa ditambahkan ke grup thumbnail'));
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
  // Field check AFTER multer: before it, req.body is still empty for
  // multipart posts, so junk/ghost fields rode along unchecked.
  const fieldErr = postedFieldError(req.body, null, req,
    { folderType: 'image' });
  if (fieldErr) {
    if (req.file) { try { fs.unlinkSync(req.file.path); } catch (_) {} }
    return res.redirect(`/playlists?type=thumbnail&group_id=${playlistId}&error=` + encodeURIComponent(fieldErr.error));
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
  const fieldErr = postedFieldError(req.body, null, req,
    { folderType: 'image' });
  if (fieldErr) {
    if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
      return res.status(400).json({ ok: false, error: fieldErr.error });
    }
    return res.redirect('/playlists?type=thumbnail&error=' + encodeURIComponent(fieldErr.error));
  }
  const playlistId = Number(req.params.id);
  const itemId = Number(req.params.itemId);
  if (!getPlaylistOfType(req, playlistId, ['thumbnail'])) {
    if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
      return res.status(404).json({ ok: false, error: 'Grup thumbnail tidak ditemukan' });
    }
    return res.redirect('/playlists?type=thumbnail&error=Playlist+not+found');
  }
  const deleted = db.prepare('DELETE FROM playlist_thumbnail_items WHERE id=? AND playlist_id=?').run(itemId, playlistId);
  if (deleted.changes === 0) {
    if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
      return res.status(404).json({ ok: false, error: 'Thumbnail tidak ditemukan' });
    }
    return res.redirect(`/playlists?type=thumbnail&group_id=${playlistId}&error=` + encodeURIComponent('Thumbnail tidak ditemukan'));
  }
  if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
    return res.json({ ok: true });
  }
  res.redirect(`/playlists?type=thumbnail&group_id=${playlistId}&notice=` + encodeURIComponent('Thumbnail berhasil dihapus dari grup'));
});

router.get('/thumbnail-item/:itemId/file', (req, res) => {
  const item = db.prepare('SELECT pti.*, img.filename FROM playlist_thumbnail_items pti LEFT JOIN images img ON img.id = pti.image_id WHERE pti.id=?').get(Number(req.params.itemId));
  if (!item || !item.filename) return res.status(404).send('File thumbnail tidak ditemukan');
  if (!getPlaylistOfType(req, item.playlist_id, ['thumbnail'])) {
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
