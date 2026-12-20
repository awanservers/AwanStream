'use strict';

// Fase 2: rotasi grup judul/thumbnail + event otomatis YouTube.
//
// Satu service untuk dua jalur metadata jadwal:
//   - rotasi aset: judul+thumbnail berikutnya dari grup terpilih
//     (sequential = kursor persisten per jadwal, random = hindari
//     pengulangan langsung), deskripsi/tags default mengisi yang
//     kosong di item judul;
//   - manual: judul/deskripsi/tags dari form (+ template pengisi
//     yang kosong).
// Keduanya membuat event yang sama lewat YouTube Live Streaming API:
// liveBroadcasts.insert -> liveStreams.insert -> bind ->
// videos.update (tags/kategori/deklarasi Konten AI hidup di resource
// video, bukan broadcast) -> thumbnails.set. RTMP panel diarahkan ke
// ingestion event itu; transition testing -> live sesudah ingestion
// aktif; complete/delete saat jadwal berhenti.
//
// Idempotensi: satu baris youtube_live_runs per occurrence jadwal
// (indeks unik parsial untuk run aktif). Retry/restart/tick dobel
// memakai run yang sama, tidak membuat event kedua. Kursor rotasi
// hanya maju dalam transaksi yang sama dengan penandaan run 'live',
// jadi event yang gagal tidak menghabiskan judul/thumbnail.
// Stream key ingestion adalah secret: tersimpan terenkripsi di run,
// hanya dikembalikan ke scheduler (server-side) untuk target RTMP,
// tidak pernah di-log atau dikirim ke client.

const fs = require('fs');
const path = require('path');
const { db } = require('./db');
const youtubeManager = require('./youtubeManager');
const { encryptSecret, decryptSecret } = require('./secretBox');

const imagesDir = path.join(__dirname, '..', 'public', 'uploads', 'images');

// Nama kategori di form jadwal -> categoryId YouTube (videoCategories).
const CATEGORY_IDS = {
  'People & Blogs': '22',
  Music: '10',
  Gaming: '20',
  Entertainment: '24',
  'Film & Animation': '1',
  'Autos & Vehicles': '2',
  'Pets & Animals': '15',
  Sports: '17',
  'Travel & Events': '19',
  'News & Politics': '25',
  'Howto & Style': '26',
  Education: '27',
  'Science & Technology': '28',
  'Nonprofits & Activism': '29',
};

const ACTIVE_RUN_STATUSES = ['creating', 'ready', 'live', 'completing',
  'complete_failed', 'cleanup_failed'];
// Run yang broadcast-nya belum terbukti bersih: tetap aktif supaya
// tick/reconcile mencobanya lagi (dengan backoff persisten di
// next_retry_at), dan event baru tidak dibuat di atasnya.
const RECOVERY_RUN_STATUSES = ['complete_failed', 'cleanup_failed'];
const TERMINAL_RUN_STATUSES = ['complete', 'deleted', 'failed'];

// scheduledStartTime harus di masa depan saat request tiba di API:
// tick berjalan saat/sesudah start_at, jadi occurrence yang sudah
// lewat/tepat sekarang digeser buffer ini dari sekarang. Occurrence
// masa depan yang lebih jauh dari buffer tetap memakai waktunya
// sendiri; makna occurrence/kursor tidak berubah.
const SCHEDULED_START_BUFFER_MS = 5 * 60 * 1000;
// thumbnails.set hanya menerima JPG/PNG/GIF maks 2 MB.
const THUMBNAIL_MAX_BYTES = 2 * 1024 * 1024;

// Test seams (pola yang sama dengan youtubeManager._setGoogleForTest).
let deps = {
  sleepImpl: (ms) => new Promise((r) => setTimeout(r, ms)),
  pollIntervalMs: 5000,
  maxPollAttempts: 60, // 60 x 5 dtk = maks 5 menit menunggu ingestion
  // Poll status broadcast sesudah transition: testStarting ->
  // testing dan liveStarting -> live biasanya beberapa detik s.d.
  // ~1 menit; backoff 2 dtk naik sampai 10 dtk, maks 18 poll
  // (~2,5 menit) per fase sebelum dinyatakan timeout.
  broadcastPollIntervalMs: 2000,
  maxBroadcastPollAttempts: 18,
  scheduledStartBufferMs: SCHEDULED_START_BUFFER_MS,
  // Backoff retry pembersihan broadcast: mulai 5 menit (kuota
  // 30 menit, kuota harian tidak pulih dalam hitungan detik),
  // dobel tiap gagal, maks 6 jam. Persisten di next_retry_at
  // supaya tick 15 detik tidak menggerus kuota.
  cleanupRetryBaseMs: 5 * 60 * 1000,
  quotaCleanupRetryBaseMs: 30 * 60 * 1000,
  cleanupRetryCapMs: 6 * 60 * 60 * 1000,
  apiTimeoutMs: 30000,
  retryDelayMs: 1000,
  random: Math.random,
};
function _setDepsForTest(overrides) {
  deps = { ...deps, ...(overrides || {}) };
}

function hasLiveScope(scope) {
  return youtubeManager.hasLiveScope(scope);
}

const RELINK_MESSAGE = 'Channel YouTube ini terhubung sebelum fitur '
  + 'event otomatis ada, jadi izin live (youtube.force-ssl) belum '
  + 'diberikan. Tautkan ulang channel ini di halaman YouTube '
  + '(Hubungkan lagi channel yang sama), lalu coba lagi.';

// ---------- error mapping / retry / timeout ----------

function apiReason(err) {
  const data = err && err.response && err.response.data;
  const apiErr = data && data.error;
  if (apiErr && Array.isArray(apiErr.errors) && apiErr.errors[0]) {
    return apiErr.errors[0].reason || '';
  }
  return '';
}
function apiStatus(err) {
  return (err && (err.code || (err.response && err.response.status))) || 0;
}
const QUOTA_REASONS = new Set(['quotaExceeded', 'dailyLimitExceeded']);
const RATE_REASONS = new Set(['rateLimitExceeded', 'userRateLimitExceeded']);

function sanitize(text, secrets) {
  let out = String(text || '');
  for (const secret of secrets || []) {
    if (secret) out = out.split(secret).join('[redacted]');
  }
  return out.slice(0, 500);
}

// Pesan user yang jelas; label API mentah tidak pernah membawa secret
// ingestion (key hanya ada di respons liveStreams.insert, bukan error),
// tapi tetap disaring terhadap secret yang diketahui pemanggil.
function mapApiError(err, label, secrets) {
  const reason = apiReason(err);
  let message;
  if (QUOTA_REASONS.has(reason)) {
    message = 'Kuota YouTube API habis untuk hari ini, jadi event '
      + 'otomatis tidak bisa dibuat. Coba lagi sesudah kuota reset '
      + '(tengah malam Pacific) atau naikkan kuota di Google Cloud.';
  } else if (RATE_REASONS.has(reason)) {
    message = 'YouTube membatasi laju permintaan (rate limit). '
      + 'Tunggu beberapa menit lalu coba lagi.';
  } else if (err && err.code === 'YT_LIVE_TIMEOUT') {
    message = label + ' timeout sesudah '
      + Math.round(deps.apiTimeoutMs / 1000)
      + ' detik; periksa koneksi lalu coba lagi.';
  } else if (apiStatus(err) === 401 || apiStatus(err) === 403) {
    message = 'YouTube menolak akses channel ini (' + (reason || apiStatus(err))
      + '). ' + RELINK_MESSAGE;
  } else {
    message = label + ' gagal: '
      + sanitize(youtubeManager._apiErrorLabel(err), secrets);
  }
  const mapped = new Error(sanitize(message, secrets));
  mapped.reason = reason;
  mapped.status = apiStatus(err);
  mapped.code = err && err.code;
  mapped.quota = QUOTA_REASONS.has(reason) || RATE_REASONS.has(reason);
  return mapped;
}

function isTransient(err) {
  if (!err || QUOTA_REASONS.has(apiReason(err)) || RATE_REASONS.has(apiReason(err))) {
    return false;
  }
  const status = apiStatus(err);
  if (status >= 500) return true;
  if (status === 429) return true;
  // Error jaringan tanpa respons HTTP.
  return !status && ['ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN',
    'ECONNREFUSED', 'EPIPE'].includes(err.code);
}

async function withTimeout(work, label) {
  let rejectRace;
  const race = new Promise((_, reject) => { rejectRace = reject; });
  race.catch(() => {});
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    const e = new Error(label + ' timeout');
    e.code = 'YT_LIVE_TIMEOUT';
    rejectRace(e);
  }, deps.apiTimeoutMs);
  try {
    const promise = Promise.resolve(work);
    promise.catch(() => { /* sisi kalah race */ });
    return await Promise.race([promise, race]);
  } catch (err) {
    if (timedOut && !(err && err.code === 'YT_LIVE_TIMEOUT')) {
      const e = new Error(label + ' timeout');
      e.code = 'YT_LIVE_TIMEOUT';
      throw e;
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// Semua panggilan API ber-timeout. Retry terbatas (maks 3 percobaan)
// hanya untuk error transien; kuota/rate-limit tidak pernah di-retry
// otomatis. Insert (non-idempotent) tidak di-retry sesudah timeout /
// error jaringan tanpa respons karena hasilnya tidak diketahui dan
// retry bisa membuat event dobel; respons 5xx dari server boleh
// di-retry karena server menjawab permintaan itu gagal.
async function callApi(label, fn, { idempotent = true, secrets = [] } = {}) {
  let lastErr = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      return await withTimeout(fn(), label);
    } catch (err) {
      lastErr = err;
      const unknownOutcome = (err && err.code === 'YT_LIVE_TIMEOUT')
        || (!apiStatus(err) && isTransient(err));
      const mayRetry = attempt < 3 && isTransient(err)
        && (idempotent || !unknownOutcome);
      if (!mayRetry) break;
      await deps.sleepImpl(deps.retryDelayMs * attempt);
    }
  }
  throw mapApiError(lastErr, label, secrets);
}

// ---------- channel ----------

// Pilihan channel eksplisit: id terposting selalu dipakai apa adanya;
// tanpa pilihan hanya boleh bila tepat satu channel terhubung (dan
// hasilnya tetap disimpan eksplisit oleh pemanggil). Lebih dari satu
// channel tanpa pilihan = error, tidak pernah fallback channel
// terakhir.
function resolveAccountId(activeDb, postedId) {
  if (postedId) return { accountId: postedId };
  const rows = (activeDb || db).prepare('SELECT id FROM youtube_accounts').all();
  if (rows.length === 1) return { accountId: rows[0].id };
  if (rows.length === 0) {
    return { error: 'Belum ada channel YouTube yang terhubung. '
      + 'Hubungkan channel dulu di halaman YouTube.' };
  }
  return { error: 'Ada lebih dari satu channel YouTube terhubung. '
    + 'Pilih channel tujuan event secara eksplisit.' };
}

// Channel harus tertaut, punya scope live, dan tervalidasi segar
// (channels.list mine=true sekarang, bukan cache) sebelum jadwal
// event disimpan/dijalankan.
async function validateChannelForLive(accountId) {
  const acc = youtubeManager.getAccount(accountId);
  if (!acc) {
    return { ok: false, error: 'Channel YouTube yang dipilih tidak ditemukan. Pilih channel yang terhubung.' };
  }
  if (!hasLiveScope(acc.scope)) {
    return { ok: false, error: RELINK_MESSAGE, needsRelink: true };
  }
  const result = await youtubeManager.validateAccount(accountId);
  if (!result.ok) {
    return {
      ok: false,
      error: 'Channel YouTube "' + (acc.channel_title || acc.channel_id)
        + '" gagal divalidasi segar (' + (result.error || result.state)
        + '). Periksa koneksi channel di halaman YouTube lalu coba lagi.',
    };
  }
  return { ok: true, account: result.account || acc };
}

// ---------- grup rotasi / metadata ----------

function loadTitleItems(activeDb, groupId) {
  return activeDb.prepare(
    'SELECT * FROM playlist_title_items WHERE playlist_id=? ORDER BY position ASC, id ASC')
    .all(groupId);
}
function loadThumbnailItems(activeDb, groupId) {
  return activeDb.prepare(
    `SELECT pti.*, img.filename AS image_filename, img.status AS image_status,
            img.mime_type AS image_mime, img.title AS image_title
     FROM playlist_thumbnail_items pti
     LEFT JOIN images img ON img.id = pti.image_id
     WHERE pti.playlist_id=? ORDER BY pti.position ASC, pti.id ASC`)
    .all(groupId);
}
function thumbnailFile(item) {
  if (!item || !item.image_filename) return null;
  const filePath = path.join(imagesDir, path.basename(item.image_filename));
  return fs.existsSync(filePath) ? filePath : null;
}
// Format thumbnail dari isi file (magic bytes), bukan ekstensi/mime
// tercatat: thumbnails.set hanya menerima JPG/PNG/GIF maks 2 MB,
// sedangkan library gambar panel menerima WEBP/SVG/BMP s.d. 50 MB.
function inspectThumbnail(item) {
  const filePath = thumbnailFile(item);
  if (!filePath) return null;
  let stat;
  let head;
  try {
    stat = fs.statSync(filePath);
    const fd = fs.openSync(filePath, 'r');
    try {
      head = Buffer.alloc(512);
      const read = fs.readSync(fd, head, 0, 512, 0);
      head = head.subarray(0, read);
    } finally {
      fs.closeSync(fd);
    }
  } catch (_) {
    return null;
  }
  let format = null;
  let mime = null;
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) {
    format = 'JPG'; mime = 'image/jpeg';
  } else if (head.length >= 8 && head.subarray(0, 8)
    .equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    format = 'PNG'; mime = 'image/png';
  } else if (head.subarray(0, 6).toString('ascii') === 'GIF87a'
    || head.subarray(0, 6).toString('ascii') === 'GIF89a') {
    format = 'GIF'; mime = 'image/gif';
  } else if (head.length >= 12 && head.subarray(0, 4).toString('ascii') === 'RIFF'
    && head.subarray(8, 12).toString('ascii') === 'WEBP') {
    format = 'WEBP';
  } else if (head.subarray(0, 2).toString('ascii') === 'BM') {
    format = 'BMP';
  } else if (/<svg[\s>]/i.test(head.toString('utf8'))) {
    format = 'SVG';
  } else {
    const ext = path.extname(filePath).replace('.', '').toUpperCase();
    format = ext || 'tidak dikenal';
  }
  return { filePath, size: stat.size, format, mime };
}
function thumbnailCompatibilityError(item) {
  const info = inspectThumbnail(item);
  if (!info) return null; // hilang ditangani pemanggil
  if (info.mime && info.size <= THUMBNAIL_MAX_BYTES) return null;
  const label = '"' + (item.image_title || item.image_filename || 'thumbnail')
    + '" (' + path.basename(item.image_filename || '') + ', ' + info.format
    + ', ' + (info.size / (1024 * 1024)).toFixed(2) + ' MB)';
  return 'Thumbnail rotasi ' + label + ' tidak kompatibel dengan YouTube: '
    + 'thumbnails.set hanya menerima JPG/PNG/GIF maks 2 MB. Ganti gambar '
    + 'itu di grup thumbnail (konversi ke JPG/PNG dan kecilkan di bawah '
    + '2 MB), lalu simpan lagi.';
}
function parseTags(raw) {
  if (Array.isArray(raw)) return raw.map((t) => String(t).trim()).filter(Boolean);
  return String(raw || '').split(',').map((t) => t.trim()).filter(Boolean);
}
function tagsLength(tags) {
  return tags.join(',').length;
}

function groupError(activeDb, groupId, type, label, accessiblePlaylist) {
  if (!groupId) return 'Pilih grup ' + label + ' untuk rotasi aset.';
  const row = activeDb.prepare('SELECT id, type, user_id FROM playlists WHERE id=?').get(groupId);
  if (!row || row.type !== type) {
    return 'Grup ' + label + ' tidak ditemukan atau bukan grup ' + label + '.';
  }
  if (accessiblePlaylist && !accessiblePlaylist(groupId)) {
    return 'Grup ' + label + ' tidak ditemukan atau bukan grup ' + label + '.';
  }
  return null;
}

// Validasi struktural konfigurasi event (tanpa panggilan API):
// channel ada + scope live, grup rotasi bertipe benar + tidak kosong
// + itemnya bisa dipakai, metadata dalam batas YouTube. Validasi
// segar channel adalah validateChannelForLive (async, terpisah).
function validateEventConfig(activeDb, config, opts = {}) {
  const database = activeDb || db;
  if (!config || !config.autoYoutubeEvent) return {};
  if (!config.youtubeAccountId) {
    return { error: 'Pilih channel YouTube tujuan event.' };
  }
  const acc = youtubeManager.getAccount(config.youtubeAccountId);
  if (!acc) {
    return { error: 'Channel YouTube yang dipilih tidak ditemukan. Pilih channel yang terhubung.' };
  }
  if (!hasLiveScope(acc.scope)) return { error: RELINK_MESSAGE, needsRelink: true };
  if (config.privacy && !['public', 'unlisted', 'private'].includes(config.privacy)) {
    return { error: 'Privasi tidak valid.' };
  }
  if (config.youtubeCategory && !CATEGORY_IDS[config.youtubeCategory]) {
    return { error: 'Kategori YouTube tidak valid.' };
  }
  if (config.useAssetRotation) {
    if (config.assetRotationMode
      && !['sequential', 'random'].includes(config.assetRotationMode)) {
      return { error: 'Mode rotasi aset tidak valid.' };
    }
    let err = groupError(database, config.rotationTitlePlaylistId, 'title',
      'judul', opts.accessiblePlaylist);
    if (err) return { error: err };
    err = groupError(database, config.rotationThumbnailPlaylistId, 'thumbnail',
      'thumbnail', opts.accessiblePlaylist);
    if (err) return { error: err };
    const titles = loadTitleItems(database, config.rotationTitlePlaylistId);
    if (!titles.length) {
      return { error: 'Grup judul rotasi masih kosong. Isi minimal satu judul dulu.' };
    }
    for (const item of titles) {
      if (!String(item.title || '').trim()) {
        return { error: 'Grup judul rotasi berisi judul kosong. Perbaiki grup itu dulu.' };
      }
      if (String(item.title).length > 100) {
        return { error: 'Judul rotasi "' + String(item.title).slice(0, 40)
          + '..." lebih dari 100 karakter (batas YouTube).' };
      }
      // Item legacy bisa membawa deskripsi/tags di atas batas
      // YouTube; tolak saat simpan/jalan, bukan gagal di API nanti.
      if (String(item.description || '').length > 5000) {
        return { error: 'Deskripsi judul rotasi "' + String(item.title).slice(0, 40)
          + '" lebih dari 5000 karakter (batas YouTube). Perbaiki grup judul dulu.' };
      }
      if (tagsLength(parseTags(item.tags)) > 500) {
        return { error: 'Tags judul rotasi "' + String(item.title).slice(0, 40)
          + '" lebih dari 500 karakter total (batas YouTube). Perbaiki grup judul dulu.' };
      }
    }
    const thumbs = loadThumbnailItems(database, config.rotationThumbnailPlaylistId);
    if (!thumbs.length) {
      return { error: 'Grup thumbnail rotasi masih kosong. Isi minimal satu thumbnail dulu.' };
    }
    // SEMUA thumbnail grup divalidasi (bukan hanya yang terpilih
    // berikutnya): item mana pun bisa terpilih pada occurrence
    // berikutnya, jadi grup tidak kompatibel ditolak di depan.
    for (const item of thumbs) {
      if (!item.image_id || item.image_status === 'error'
        || item.image_status === 'unverified' || !thumbnailFile(item)) {
        return { error: 'Grup thumbnail rotasi berisi gambar yang hilang/belum terverifikasi. Perbaiki grup itu dulu.' };
      }
      const thumbErr = thumbnailCompatibilityError(item);
      if (thumbErr) return { error: thumbErr };
    }
    if (String(config.defaultDescription || '').length > 5000) {
      return { error: 'Deskripsi default maksimal 5000 karakter.' };
    }
    if (tagsLength(parseTags(config.defaultTags)) > 500) {
      return { error: 'Tags default maksimal 500 karakter total.' };
    }
    return {};
  }
  if (config.youtubeTitle && String(config.youtubeTitle).length > 100) {
    return { error: 'Judul YouTube maksimal 100 karakter.' };
  }
  // Manual: batas diperiksa pada nilai efektif (form, atau template
  // pengisi yang kosong) termasuk kategori/privasi template.
  let template = null;
  if (config.youtubeTemplate) {
    try {
      template = database.prepare('SELECT * FROM youtube_templates WHERE id=?')
        .get(config.youtubeTemplate) || null;
    } catch (_) { template = null; }
  }
  if (template) {
    if (template.privacy
      && !['public', 'unlisted', 'private'].includes(template.privacy)) {
      return { error: 'Privasi template YouTube tidak valid. Perbaiki template itu dulu.' };
    }
    if (template.category_id
      && !Object.values(CATEGORY_IDS).includes(String(template.category_id))) {
      return { error: 'Kategori template YouTube tidak valid. Perbaiki template itu dulu.' };
    }
  }
  const description = String(config.youtubeDescription || '').trim()
    ? config.youtubeDescription : ((template && template.description) || '');
  if (String(description || '').length > 5000) {
    return { error: 'Deskripsi maksimal 5000 karakter.' };
  }
  const tags = parseTags(String(config.youtubeTags || '').trim()
    ? config.youtubeTags : ((template && template.tags) || ''));
  if (tagsLength(tags) > 500) return { error: 'Tags maksimal 500 karakter total.' };
  return {};
}

function configFromSchedule(sch) {
  return {
    autoYoutubeEvent: sch.auto_youtube_event ? 1 : 0,
    useAssetRotation: sch.use_asset_rotation ? 1 : 0,
    assetRotationMode: sch.asset_rotation_mode || 'sequential',
    youtubeAccountId: sch.youtube_account_id || null,
    rotationTitlePlaylistId: sch.rotation_title_playlist_id || null,
    rotationThumbnailPlaylistId: sch.rotation_thumbnail_playlist_id || null,
    defaultDescription: sch.default_description || '',
    defaultTags: sch.default_tags || '',
    youtubeTitle: sch.youtube_title || '',
    youtubeDescription: sch.youtube_description || '',
    youtubeTags: sch.youtube_tags || '',
    youtubeCategory: sch.youtube_category || '',
    // Kosong = ikut template (manual) / default public (rotasi);
    // jangan dipaksa 'public' di sini atau privasi template kalah.
    privacy: sch.privacy || '',
    isAiContent: sch.is_ai_content ? 1 : 0,
    youtubeTemplate: sch.youtube_template || null,
  };
}

function pickIndex(items, mode, cursor, lastItemId) {
  if (mode === 'random') {
    const candidates = items
      .map((item, index) => index)
      .filter((index) => items.length === 1 || items[index].id !== lastItemId);
    const pool = candidates.length ? candidates : items.map((_, i) => i);
    return pool[Math.min(pool.length - 1, Math.floor(deps.random() * pool.length))];
  }
  const cur = Number.isFinite(Number(cursor)) ? Math.trunc(Number(cursor)) : 0;
  return ((cur % items.length) + items.length) % items.length;
}

// Metadata occurrence berikutnya. TIDAK memajukan kursor: itu hanya
// terjadi saat run ditandai live (markRunLive), sesudah event
// benar-benar berhasil dibuat dan disiarkan.
function resolveEventMetadata(activeDb, sch, stream) {
  const database = activeDb || db;
  const config = configFromSchedule(sch);
  const check = validateEventConfig(database, config);
  if (check.error) throw new Error(check.error);

  if (config.useAssetRotation) {
    const titles = loadTitleItems(database, config.rotationTitlePlaylistId);
    const thumbs = loadThumbnailItems(database, config.rotationThumbnailPlaylistId);
    const titleIndex = pickIndex(titles, config.assetRotationMode,
      sch.rotation_title_cursor, sch.rotation_last_title_item_id);
    const thumbIndex = pickIndex(thumbs, config.assetRotationMode,
      sch.rotation_thumbnail_cursor, sch.rotation_last_thumbnail_item_id);
    const titleItem = titles[titleIndex];
    const thumbItem = thumbs[thumbIndex];
    const thumbInfo = inspectThumbnail(thumbItem);
    if (!thumbInfo) {
      throw new Error('File thumbnail rotasi terpilih tidak ditemukan di disk. Perbaiki grup thumbnail dulu.');
    }
    const filePath = thumbInfo.filePath;
    const description = String(titleItem.description || '').trim()
      ? titleItem.description : (config.defaultDescription || '');
    const tags = parseTags(String(titleItem.tags || '').trim()
      ? titleItem.tags : (config.defaultTags || ''));
    return {
      title: String(titleItem.title).trim(),
      description: description || '',
      tags,
      categoryId: CATEGORY_IDS[config.youtubeCategory] || '22',
      privacy: config.privacy || 'public',
      isAiContent: !!config.isAiContent,
      thumbnailPath: filePath,
      thumbnailMime: thumbInfo.mime,
      titleItemId: titleItem.id,
      thumbnailItemId: thumbItem.id,
      titleIndex,
      thumbnailIndex: thumbIndex,
      titleCount: titles.length,
      thumbnailCount: thumbs.length,
    };
  }

  // Manual: template hanya mengisi yang kosong; judul selalu dari
  // form (nama template bukan judul), fallback nama sesi.
  let template = null;
  if (config.youtubeTemplate) {
    template = database.prepare('SELECT * FROM youtube_templates WHERE id=?')
      .get(config.youtubeTemplate) || null;
  }
  const title = String(config.youtubeTitle || '').trim()
    || String((stream && stream.name) || '').trim();
  if (!title) throw new Error('Judul YouTube harus diisi untuk event otomatis.');
  if (title.length > 100) throw new Error('Judul YouTube maksimal 100 karakter.');
  const description = String(config.youtubeDescription || '').trim()
    ? config.youtubeDescription
    : ((template && template.description) || '');
  const tags = parseTags(String(config.youtubeTags || '').trim()
    ? config.youtubeTags : ((template && template.tags) || ''));
  const categoryId = CATEGORY_IDS[config.youtubeCategory]
    || (template && template.category_id) || '22';
  return {
    title,
    description: description || '',
    tags,
    categoryId: String(categoryId),
    privacy: config.privacy || (template && template.privacy) || 'public',
    isAiContent: !!config.isAiContent,
    thumbnailPath: null,
    thumbnailMime: null,
    titleItemId: null,
    thumbnailItemId: null,
    titleIndex: null,
    thumbnailIndex: null,
    titleCount: null,
    thumbnailCount: null,
  };
}

// ---------- run persistence ----------

function getRun(runId) {
  return db.prepare('SELECT * FROM youtube_live_runs WHERE id=?').get(runId) || null;
}
function activeRunForOccurrence(scheduleId, occurrenceStart) {
  return db.prepare(
    `SELECT * FROM youtube_live_runs
     WHERE schedule_id=? AND occurrence_start=?
       AND status IN (${ACTIVE_RUN_STATUSES.map(() => '?').join(',')})
     ORDER BY id DESC`)
    .get(scheduleId, occurrenceStart, ...ACTIVE_RUN_STATUSES) || null;
}
function activeRunForSchedule(scheduleId) {
  return db.prepare(
    `SELECT * FROM youtube_live_runs
     WHERE schedule_id=?
       AND status IN (${ACTIVE_RUN_STATUSES.map(() => '?').join(',')})
     ORDER BY id DESC`)
    .get(scheduleId, ...ACTIVE_RUN_STATUSES) || null;
}
function updateRun(runId, fields) {
  const names = Object.keys(fields);
  if (!names.length) return;
  db.prepare(`UPDATE youtube_live_runs SET ${names.map((n) => n + '=?').join(', ')},
    updated_at=CURRENT_TIMESTAMP WHERE id=?`)
    .run(...names.map((n) => fields[n]), runId);
}

const inFlightPrepares = new Map(); // runId -> Promise

// ---------- pemulihan pembersihan (cleanup_failed/complete_failed) ----------

function cleanupBackoffMs(attempts, quota) {
  const base = quota ? deps.quotaCleanupRetryBaseMs : deps.cleanupRetryBaseMs;
  return Math.min(deps.cleanupRetryCapMs,
    base * (2 ** Math.max(0, attempts - 1)));
}
function cleanupDue(run, nowMs) {
  if (!run.next_retry_at) return true;
  const at = Date.parse(run.next_retry_at);
  return !Number.isFinite(at) || at <= (nowMs || Date.now());
}
// Catat kegagalan pembersihan sebagai status pemulihan aktif,
// bukan 'failed' terminal: broadcast_id + last_error + jadwal retry
// berikutnya persisten, tick/reconcile mencobanya lagi sesudah
// backoff, dan prepareRun menolak membuat event baru di atasnya.
function markCleanupFailed(run, causeMessage, cleanupErr, secrets) {
  const attempts = (Number(run.cleanup_attempts) || 0) + 1;
  const nextRetryAt = new Date(Date.now()
    + cleanupBackoffMs(attempts, !!(cleanupErr && cleanupErr.quota))).toISOString();
  updateRun(run.id, {
    status: 'cleanup_failed',
    last_error: sanitize(causeMessage, secrets)
      + ' Pembersihan broadcast gagal: '
      + sanitize(cleanupErr && cleanupErr.message, secrets)
      + ' (broadcast_id tercatat di run; akan dicoba lagi sesudah '
      + nextRetryAt + ', periksa juga YouTube Studio).',
    cleanup_attempts: attempts,
    next_retry_at: nextRetryAt,
    completed_at: null,
  });
  return getRun(run.id);
}
function blockedByRecoveryError(run) {
  const err = new Error('Broadcast event sebelumnya (run #' + run.id
    + ') belum terbukti bersih (' + run.status
    + (run.next_retry_at ? ', retry berikutnya ' + run.next_retry_at : '')
    + '), jadi event baru tidak dibuat di atasnya. '
    + (run.last_error || ''));
  err.code = 'YT_LIVE_CLEANUP_PENDING';
  return err;
}

function youtubeClientOrThrow(accountId) {
  const client = youtubeManager.getYoutubeClient(accountId);
  if (!client) {
    throw new Error('Channel YouTube yang dipilih tidak terhubung. ' + RELINK_MESSAGE);
  }
  return client;
}

// Status broadcast dari API. found=false bila list kosong
// (broadcast sudah terhapus/tidak ada).
async function readBroadcastStatus(yt, run, secrets) {
  const resp = await callApi('Membaca status event YouTube',
    () => yt.liveBroadcasts.list({ part: ['status'], id: run.broadcast_id }),
    { secrets });
  const item = resp && resp.data && resp.data.items && resp.data.items[0];
  if (!item) return { found: false, status: null };
  return {
    found: true,
    status: (item.status && item.status.lifeCycleStatus) || null,
  };
}

// Poll status broadcast terbatas dengan backoff sampai masuk status
// yang diterima. Status di luar pending/accept = error jelas
// (complete/revoked/dll tidak ditebak); timeout juga error jelas
// dan pemanggil TIDAK boleh menandai live/memajukan kursor.
async function pollBroadcastStatus(yt, run, secrets, { pending, accept, label }) {
  for (let attempt = 0; attempt < deps.maxBroadcastPollAttempts; attempt++) {
    const { found, status } = await readBroadcastStatus(yt, run, secrets);
    if (found && accept.includes(status)) return status;
    if (!found || !pending.includes(status)) {
      throw new Error(label + ': status broadcast '
        + (found ? '"' + status + '"' : 'tidak ditemukan')
        + ' tidak terduga saat menunggu ' + accept.join('/'));
    }
    if (attempt < deps.maxBroadcastPollAttempts - 1) {
      await deps.sleepImpl(Math.min(
        deps.broadcastPollIntervalMs * (2 ** attempt),
        deps.broadcastPollIntervalMs * 5));
    }
  }
  const err = new Error(label + ': broadcast belum mencapai status '
    + accept.join('/') + ' sesudah ' + deps.maxBroadcastPollAttempts
    + ' kali pemeriksaan; event tidak dinyatakan live.');
  err.code = 'YT_LIVE_POLL_TIMEOUT';
  throw err;
}

// Bersihkan broadcast yang tidak jadi live: transition complete bila
// sudah testing/live, delete bila belum pernah live. testStarting/
// liveStarting ditunggu (poll terbatas) sampai testing/live lalu
// di-complete — delete pada status itu pasti ditolak API. Timeout
// poll melempar error supaya pemanggil mencatat cleanup_failed/
// complete_failed dan mencoba lagi, bukan jatuh ke delete.
// Mengembalikan status akhir run ('complete' | 'deleted').
async function cleanupBroadcast(run, secrets) {
  if (!run.broadcast_id) return 'deleted';
  const yt = youtubeClientOrThrow(run.youtube_account_id);
  let { found, status: lifeCycle } = await readBroadcastStatus(yt, run, secrets);
  if (!found) return 'deleted';
  if (lifeCycle === 'testStarting' || lifeCycle === 'liveStarting') {
    lifeCycle = await pollBroadcastStatus(yt, run, secrets, {
      pending: ['testStarting', 'liveStarting'],
      accept: ['testing', 'live', 'complete', 'created', 'ready', 'revoked'],
      label: 'Membersihkan event YouTube',
    });
  }
  if (lifeCycle === 'live' || lifeCycle === 'testing') {
    await callApi('Menyelesaikan event YouTube',
      () => yt.liveBroadcasts.transition({
        part: ['status'], id: run.broadcast_id, broadcastStatus: 'complete',
      }), { secrets });
    return 'complete';
  }
  if (lifeCycle === 'complete') return 'complete';
  if (lifeCycle === 'created' || lifeCycle === 'ready' || lifeCycle === 'revoked') {
    try {
      await callApi('Menghapus event YouTube yang belum live',
        () => yt.liveBroadcasts.delete({ id: run.broadcast_id }), { secrets });
      return 'deleted';
    } catch (err) {
      // Balapan status: broadcast ternyata sudah testing/live/
      // complete di sisi YouTube; buktikan dari API lalu selesaikan
      // sesuai status itu, selain itu lempar error aslinya.
      const again = await readBroadcastStatus(yt, run, secrets)
        .catch(() => ({ found: true, status: null }));
      if (!again.found) return 'deleted';
      if (again.status === 'complete') return 'complete';
      if (again.status === 'live' || again.status === 'testing') {
        await callApi('Menyelesaikan event YouTube',
          () => yt.liveBroadcasts.transition({
            part: ['status'], id: run.broadcast_id, broadcastStatus: 'complete',
          }), { secrets });
        return 'complete';
      }
      throw err;
    }
  }
  throw new Error('Membersihkan event YouTube: status broadcast "'
    + lifeCycle + '" tidak dikenal, pembersihan ditunda untuk dicoba lagi.');
}

// Buat event untuk satu occurrence. Idempotent per occurrence:
// run aktif yang sudah ada dipakai lagi (ready/live langsung
// dikembalikan, creating yang sedang jalan ditunggu). Kegagalan
// membersihkan broadcast setengah jadi, mencatat run 'failed', dan
// melempar error jelas — pemanggil TIDAK boleh fallback ke stream
// key manual.
async function prepareRun({ schedule, stream, occurrenceStart }) {
  const existing = activeRunForOccurrence(schedule.id, occurrenceStart);
  if (existing) {
    if (existing.status === 'ready' || existing.status === 'live') {
      return {
        run: existing,
        ingestion: {
          address: existing.ingestion_address,
          key: decryptSecret(existing.ingestion_key_enc),
        },
        reused: true,
      };
    }
    if (existing.status === 'creating' && inFlightPrepares.has(existing.id)) {
      return inFlightPrepares.get(existing.id);
    }
    // Run aktif sisa proses lama (creating/completing/cleanup_failed/
    // complete_failed tanpa pekerjaan in-flight): broadcast lamanya
    // WAJIB terbukti bersih dulu. Bila pembersihan gagal atau
    // backoff retry belum due, event baru TIDAK dibuat di atas
    // broadcast lama — jadwal gagal jelas dengan status pemulihan
    // persisten, bukan broadcast menggantung yang ditinggal.
    if (RECOVERY_RUN_STATUSES.includes(existing.status)
      && !cleanupDue(existing)) {
      throw blockedByRecoveryError(existing);
    }
    let finalStatus;
    try {
      finalStatus = await cleanupBroadcast(existing, []);
    } catch (cleanupErr) {
      throw blockedByRecoveryError(markCleanupFailed(existing,
        'Run event sebelumnya terputus/gagal sebelum selesai.',
        cleanupErr, []));
    }
    updateRun(existing.id, {
      status: RECOVERY_RUN_STATUSES.includes(existing.status)
        ? finalStatus : 'failed',
      last_error: 'Run event terputus (restart/proses berhenti) sebelum '
        + 'selesai; broadcast lama dibersihkan (' + finalStatus
        + ') lalu digantikan run baru.',
      next_retry_at: null,
      completed_at: new Date().toISOString(),
    });
  }
  // Run pemulihan occurrence lain pada jadwal yang sama juga
  // memblokir event baru sampai broadcast lamanya bersih.
  const recoveryRuns = db.prepare(
    `SELECT * FROM youtube_live_runs WHERE schedule_id=?
       AND status IN (${RECOVERY_RUN_STATUSES.map(() => '?').join(',')})
     ORDER BY id ASC`).all(schedule.id, ...RECOVERY_RUN_STATUSES);
  for (const recovery of recoveryRuns) {
    if (!cleanupDue(recovery)) throw blockedByRecoveryError(recovery);
    try {
      const settled = await completeRun(recovery.id);
      if (!settled || !['complete', 'deleted'].includes(settled.status)) {
        throw blockedByRecoveryError(getRun(recovery.id) || recovery);
      }
    } catch (err) {
      if (err && err.code === 'YT_LIVE_CLEANUP_PENDING') throw err;
      throw blockedByRecoveryError(getRun(recovery.id) || recovery);
    }
  }

  const config = configFromSchedule(schedule);
  const check = validateEventConfig(db, config);
  if (check.error) throw new Error(check.error);
  const channel = await validateChannelForLive(config.youtubeAccountId);
  if (!channel.ok) throw new Error(channel.error);
  const meta = resolveEventMetadata(db, schedule, stream);

  const info = db.prepare(`INSERT INTO youtube_live_runs
    (schedule_id, stream_id, youtube_account_id, occurrence_start, status,
     title, title_item_id, thumbnail_item_id, title_index, thumbnail_index,
     title_count, thumbnail_count)
    VALUES (?, ?, ?, ?, 'creating', ?, ?, ?, ?, ?, ?, ?)`).run(
    schedule.id, stream ? stream.id : schedule.stream_id,
    config.youtubeAccountId, occurrenceStart, meta.title,
    meta.titleItemId, meta.thumbnailItemId, meta.titleIndex,
    meta.thumbnailIndex, meta.titleCount, meta.thumbnailCount);
  const runId = Number(info.lastInsertRowid);

  const work = (async () => {
    const secrets = [];
    try {
      const yt = youtubeClientOrThrow(config.youtubeAccountId);
      const startMs = Date.parse(occurrenceStart);
      // Buffer masa depan: tick berjalan saat/sesudah start_at,
      // jadi scheduledStartTime = sekarang persis akan sudah lewat
      // saat request tiba dan ditolak invalidScheduledStartTime.
      const scheduledStart = new Date(Math.max(
        Number.isFinite(startMs) ? startMs : 0,
        Date.now() + deps.scheduledStartBufferMs)).toISOString();
      const snippet = {
        title: meta.title,
        description: meta.description || '',
        scheduledStartTime: scheduledStart,
      };
      const stopMs = schedule.stop_at ? Date.parse(schedule.stop_at) : NaN;
      if (Number.isFinite(stopMs) && stopMs > Date.parse(scheduledStart)) {
        snippet.scheduledEndTime = new Date(stopMs).toISOString();
      }
      const broadcastResp = await callApi('Membuat event YouTube',
        () => yt.liveBroadcasts.insert({
          part: ['snippet', 'status', 'contentDetails'],
          requestBody: {
            snippet,
            status: { privacyStatus: meta.privacy, selfDeclaredMadeForKids: false },
            contentDetails: { enableAutoStart: false, enableAutoStop: false },
          },
        }), { idempotent: false, secrets });
      const broadcastId = broadcastResp && broadcastResp.data && broadcastResp.data.id;
      if (!broadcastId) throw new Error('YouTube tidak mengembalikan id event.');
      updateRun(runId, { broadcast_id: broadcastId });

      const streamResp = await callApi('Membuat ingestion YouTube',
        () => yt.liveStreams.insert({
          part: ['snippet', 'cdn', 'status'],
          requestBody: {
            snippet: { title: meta.title },
            cdn: { ingestionType: 'rtmp', resolution: 'variable', frameRate: 'variable' },
          },
        }), { idempotent: false, secrets });
      const liveStream = streamResp && streamResp.data;
      const ingestionInfo = liveStream && liveStream.cdn && liveStream.cdn.ingestionInfo;
      const address = ingestionInfo
        && (ingestionInfo.rtmpsIngestionAddress || ingestionInfo.ingestionAddress);
      const key = ingestionInfo && ingestionInfo.streamName;
      if (!liveStream || !liveStream.id || !address || !key
        || !/^rtmps?:\/\/[^@\s]+$/.test(address)) {
        throw new Error('YouTube tidak mengembalikan ingestion RTMP yang valid.');
      }
      secrets.push(key);
      updateRun(runId, {
        live_stream_id: liveStream.id,
        ingestion_address: address,
        ingestion_key_enc: encryptSecret(key),
      });

      await callApi('Mengikat event ke ingestion YouTube',
        () => yt.liveBroadcasts.bind({
          part: ['id', 'snippet', 'contentDetails', 'status'],
          id: broadcastId,
          streamId: liveStream.id,
        }), { secrets });

      // Tags/kategori/deklarasi Konten AI: field resource video
      // (id video = id broadcast), bukan liveBroadcasts.insert.
      await callApi('Menerapkan metadata video YouTube',
        () => yt.videos.update({
          part: ['snippet', 'status'],
          requestBody: {
            id: broadcastId,
            snippet: {
              title: meta.title,
              description: meta.description || '',
              tags: meta.tags,
              categoryId: meta.categoryId,
            },
            status: {
              privacyStatus: meta.privacy,
              containsSyntheticMedia: meta.isAiContent,
            },
          },
        }), { secrets });

      if (meta.thumbnailPath) {
        await callApi('Mengunggah thumbnail YouTube',
          () => yt.thumbnails.set({
            videoId: broadcastId,
            media: {
              mimeType: meta.thumbnailMime || 'image/jpeg',
              body: fs.createReadStream(meta.thumbnailPath),
            },
          }), { secrets });
      }

      const fresh = getRun(runId);
      if (fresh.cancel_requested) {
        try {
          const finalStatus = await cleanupBroadcast(fresh, secrets);
          updateRun(runId, {
            status: finalStatus, completed_at: new Date().toISOString(),
            last_error: 'Event dibatalkan sebelum RTMP jalan.',
          });
        } catch (cleanupErr) {
          markCleanupFailed(fresh, 'Event dibatalkan sebelum RTMP jalan.',
            cleanupErr, secrets);
        }
        const cancelled = new Error('Event YouTube dibatalkan sebelum live.');
        cancelled.code = 'YT_LIVE_CANCELLED';
        throw cancelled;
      }
      updateRun(runId, { status: 'ready', last_error: null });
      return { run: getRun(runId), ingestion: { address, key } };
    } catch (err) {
      const run = getRun(runId);
      if (run && !TERMINAL_RUN_STATUSES.includes(run.status)
        && !RECOVERY_RUN_STATUSES.includes(run.status)) {
        if (run.broadcast_id) {
          try {
            await cleanupBroadcast(run, secrets);
            updateRun(runId, {
              status: 'failed',
              last_error: sanitize(err.message, secrets),
              completed_at: new Date().toISOString(),
            });
          } catch (cleanupErr) {
            // Broadcast belum bersih: status pemulihan aktif,
            // bukan failed terminal yang tidak pernah dicoba lagi.
            markCleanupFailed(run, err.message, cleanupErr, secrets);
          }
        } else {
          // Belum ada broadcast tercatat. Khusus timeout insert:
          // hasil di sisi YouTube tidak diketahui (known issue,
          // lihat CHANGELOG) — tidak di-retry supaya tidak dobel,
          // dan tidak dinyatakan bersih.
          const unknownNote = err && err.code === 'YT_LIVE_TIMEOUT'
            ? ' Hasil permintaan ke YouTube tidak diketahui dan '
              + 'broadcast_id belum tercatat; periksa YouTube Studio '
              + 'bila ada event yatim dari percobaan ini.'
            : '';
          updateRun(runId, {
            status: 'failed',
            last_error: sanitize(err.message, secrets) + unknownNote,
            completed_at: new Date().toISOString(),
          });
        }
      }
      throw err;
    } finally {
      inFlightPrepares.delete(runId);
    }
  })();
  inFlightPrepares.set(runId, work);
  return work;
}

function markRunLive(run) {
  const apply = db.transaction(() => {
    const fresh = getRun(run.id);
    if (!fresh || fresh.status === 'live') return fresh;
    updateRun(run.id, { status: 'live', last_error: null });
    // Kursor rotasi maju hanya di sini: event berhasil dibuat DAN
    // disiarkan. Transaksi yang sama dengan penandaan live, dan
    // rotation_applied mencegah maju dua kali.
    if (!fresh.rotation_applied && fresh.title_item_id) {
      const titleCount = fresh.title_count || 0;
      const thumbCount = fresh.thumbnail_count || 0;
      db.prepare(`UPDATE schedules SET
        rotation_title_cursor=?, rotation_thumbnail_cursor=?,
        rotation_last_title_item_id=?, rotation_last_thumbnail_item_id=?
        WHERE id=?`).run(
        titleCount ? ((fresh.title_index + 1) % titleCount) : 0,
        thumbCount ? ((fresh.thumbnail_index + 1) % thumbCount) : 0,
        fresh.title_item_id, fresh.thumbnail_item_id, fresh.schedule_id);
      updateRun(run.id, { rotation_applied: 1 });
    }
    return getRun(run.id);
  });
  return apply();
}

// Sesudah RTMP jalan: poll ingestion sampai aktif (terbatas), lalu
// transition testing -> live. API nyata tidak berpindah seketika:
// sesudah transition testing statusnya testStarting (beberapa detik
// s.d. ~1 menit) dan transition live dari testStarting ditolak;
// sesudah transition live statusnya liveStarting. Keduanya dipoll
// terbatas sampai testing/live terbukti dari liveBroadcasts.list.
// markRunLive (dan kursor rotasi) hanya sesudah status live
// terbukti, bukan saat transition diterima/liveStarting.
async function transitionToLive(runId) {
  const run = getRun(runId);
  if (!run) throw new Error('Run event YouTube tidak ditemukan.');
  if (run.status === 'live') return run;
  const secrets = [decryptSecret(run.ingestion_key_enc)].filter(Boolean);
  const yt = youtubeClientOrThrow(run.youtube_account_id);
  let active = false;
  for (let attempt = 0; attempt < deps.maxPollAttempts; attempt++) {
    const resp = await callApi('Memeriksa ingestion YouTube',
      () => yt.liveStreams.list({ part: ['status'], id: run.live_stream_id }),
      { secrets });
    const item = resp && resp.data && resp.data.items && resp.data.items[0];
    const streamStatus = item && item.status && item.status.streamStatus;
    if (streamStatus === 'active') { active = true; break; }
    if (attempt < deps.maxPollAttempts - 1) await deps.sleepImpl(deps.pollIntervalMs);
  }
  if (!active) {
    throw new Error('Ingestion YouTube tidak aktif sesudah '
      + Math.round((deps.maxPollAttempts * deps.pollIntervalMs) / 1000)
      + ' detik; event tidak disiarkan.');
  }

  async function transition(target) {
    try {
      await callApi('Transition event YouTube ke ' + target,
        () => yt.liveBroadcasts.transition({
          part: ['status'], id: run.broadcast_id, broadcastStatus: target,
        }), { secrets });
    } catch (err) {
      // Mungkin sudah di status itu / sedang menuju ke sana (retry
      // sesudah crash): buktikan dari API, bukan menebak. Selain
      // itu error aslinya yang dilempar.
      const { found, status } = await readBroadcastStatus(yt, run, secrets)
        .catch(() => ({ found: false, status: null }));
      const acceptable = target === 'testing'
        ? ['testing', 'testStarting', 'live', 'liveStarting']
        : ['live', 'liveStarting'];
      if (!found || !acceptable.includes(status)) throw err;
    }
  }

  // Status awal (retry sesudah crash bisa sudah testing/live).
  const initial = await readBroadcastStatus(yt, run, secrets);
  if (!initial.found) {
    throw new Error('Broadcast YouTube tidak ditemukan saat akan disiarkan.');
  }
  if (initial.status === 'live') return markRunLive(run);
  if (initial.status === 'liveStarting') {
    await pollBroadcastStatus(yt, run, secrets, {
      pending: ['liveStarting'], accept: ['live'],
      label: 'Transition event YouTube ke live',
    });
    return markRunLive(run);
  }
  if (initial.status === 'complete' || initial.status === 'revoked') {
    throw new Error('Broadcast YouTube sudah berstatus "' + initial.status
      + '", tidak bisa disiarkan.');
  }
  if (initial.status !== 'testing') {
    if (initial.status !== 'testStarting') await transition('testing');
    const reached = await pollBroadcastStatus(yt, run, secrets, {
      pending: ['testStarting'], accept: ['testing', 'live', 'liveStarting'],
      label: 'Transition event YouTube ke testing',
    });
    if (reached === 'live') return markRunLive(run);
    if (reached === 'liveStarting') {
      await pollBroadcastStatus(yt, run, secrets, {
        pending: ['liveStarting'], accept: ['live'],
        label: 'Transition event YouTube ke live',
      });
      return markRunLive(run);
    }
  }
  await transition('live');
  await pollBroadcastStatus(yt, run, secrets, {
    pending: ['liveStarting'], accept: ['live'],
    label: 'Transition event YouTube ke live',
  });
  return markRunLive(run);
}

// Selesaikan run: live/testing -> transition complete; belum live ->
// delete. Idempotent; kegagalan dicatat 'complete_failed' (atau
// tetap 'cleanup_failed' bila run itu memang sedang pemulihan)
// dengan backoff persisten supaya tick/reconcile mencoba lagi
// sesudah due — tidak tiap tick 15 detik, tidak menggantung tanpa
// catatan. opts.force untuk aksi eksplisit user (stop/pause/hapus
// jadwal) yang memang meminta penyelesaian sekarang juga.
const inFlightCompletes = new Map(); // runId -> Promise
async function completeRun(runId, opts = {}) {
  if (inFlightCompletes.has(runId)) return inFlightCompletes.get(runId);
  const work = completeRunInner(runId, opts);
  inFlightCompletes.set(runId, work);
  try {
    return await work;
  } finally {
    inFlightCompletes.delete(runId);
  }
}
async function completeRunInner(runId, opts = {}) {
  let run = getRun(runId);
  if (!run) return null;
  if (TERMINAL_RUN_STATUSES.includes(run.status)) return run;
  if (RECOVERY_RUN_STATUSES.includes(run.status)
    && !opts.force && !cleanupDue(run)) {
    return run; // backoff belum due: jangan gerus kuota
  }
  if (run.status === 'creating') {
    updateRun(runId, { cancel_requested: 1, status: 'completing' });
    const inFlight = inFlightPrepares.get(runId);
    if (inFlight) {
      try { await inFlight; } catch (_) { /* prepare mencatat kegagalannya */ }
      run = getRun(runId);
      if (!run || TERMINAL_RUN_STATUSES.includes(run.status)) return run;
      if (RECOVERY_RUN_STATUSES.includes(run.status)) {
        throw blockedByRecoveryError(run);
      }
    }
  }
  const wasCleanupFailed = run.status === 'cleanup_failed';
  const secrets = [decryptSecret(run.ingestion_key_enc)].filter(Boolean);
  try {
    const finalStatus = await cleanupBroadcast(run, secrets);
    updateRun(runId, {
      status: finalStatus,
      last_error: wasCleanupFailed
        ? sanitize(run.last_error, secrets)
          + ' Broadcast akhirnya dibersihkan (' + finalStatus + ').'
        : null,
      next_retry_at: null,
      completed_at: new Date().toISOString(),
    });
  } catch (err) {
    const attempts = (Number(run.cleanup_attempts) || 0) + 1;
    const nextRetryAt = new Date(Date.now()
      + cleanupBackoffMs(attempts, !!err.quota)).toISOString();
    updateRun(runId, {
      status: wasCleanupFailed ? 'cleanup_failed' : 'complete_failed',
      last_error: sanitize(err.message, secrets)
        + ' Akan dicoba lagi sesudah ' + nextRetryAt + '.',
      cleanup_attempts: attempts,
      next_retry_at: nextRetryAt,
      completed_at: null,
    });
    throw err;
  }
  return getRun(runId);
}

// RTMP gagal jalan / transition gagal sesudah event siap: bersihkan
// broadcast dan catat run failed (kursor tidak maju). Bila
// pembersihan gagal, run menjadi cleanup_failed aktif dengan
// backoff — bukan failed terminal di atas broadcast menggantung.
async function failRun(runId, cause) {
  const run = getRun(runId);
  if (!run || TERMINAL_RUN_STATUSES.includes(run.status)
    || RECOVERY_RUN_STATUSES.includes(run.status)) return run;
  const secrets = [decryptSecret(run.ingestion_key_enc)].filter(Boolean);
  const causeMessage = cause && cause.message ? cause.message : String(cause);
  try {
    await cleanupBroadcast(run, secrets);
  } catch (err) {
    return markCleanupFailed(run, causeMessage, err, secrets);
  }
  updateRun(runId, {
    status: 'failed',
    last_error: sanitize(causeMessage, secrets),
    next_retry_at: null,
    completed_at: new Date().toISOString(),
  });
  return getRun(runId);
}

async function completeActiveRunForSchedule(scheduleId) {
  const run = activeRunForSchedule(scheduleId);
  if (!run) return null;
  return completeRun(run.id, { force: true });
}

// Boot: run aktif apa pun adalah sisa proses lama (RTMP mati bersama
// proses), jadi broadcast-nya diselesaikan — tidak dibuat ulang,
// tidak ditinggal menggantung tanpa catatan. Run pemulihan yang
// backoff-nya belum due dilewati (tick mencobanya sesudah due).
async function reconcileOnBoot() {
  let rows = [];
  try {
    rows = db.prepare(
      `SELECT id FROM youtube_live_runs
       WHERE status IN (${ACTIVE_RUN_STATUSES.map(() => '?').join(',')})
       ORDER BY id ASC`).all(...ACTIVE_RUN_STATUSES);
  } catch (err) {
    console.error('[youtube-live] Rekonsiliasi run event gagal dibaca: '
      + (err && err.message ? err.message : String(err)));
    return;
  }
  for (const row of rows) {
    try {
      const settled = await completeRun(row.id);
      if (settled && RECOVERY_RUN_STATUSES.includes(settled.status)) {
        console.error('[youtube-live] Run event #' + row.id + ' masih '
          + settled.status + ' (backoff sampai '
          + (settled.next_retry_at || '-') + '); tick akan mencoba lagi.');
      }
    } catch (err) {
      console.error('[youtube-live] Run event #' + row.id
        + ' gagal diselesaikan saat boot: ' + err.message
        + ' Status pemulihan tercatat dan akan dicoba lagi sesudah backoff.');
    }
  }
}

module.exports = {
  CATEGORY_IDS,
  RELINK_MESSAGE,
  ACTIVE_RUN_STATUSES,
  RECOVERY_RUN_STATUSES,
  SCHEDULED_START_BUFFER_MS,
  THUMBNAIL_MAX_BYTES,
  inspectThumbnail,
  hasLiveScope,
  resolveAccountId,
  validateChannelForLive,
  validateEventConfig,
  configFromSchedule,
  resolveEventMetadata,
  prepareRun,
  transitionToLive,
  completeRun,
  failRun,
  completeActiveRunForSchedule,
  activeRunForSchedule,
  activeRunForOccurrence,
  getRun,
  reconcileOnBoot,
  _setDepsForTest,
};
