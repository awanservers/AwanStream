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

const ACTIVE_RUN_STATUSES = ['creating', 'ready', 'live', 'completing', 'complete_failed'];

// Test seams (pola yang sama dengan youtubeManager._setGoogleForTest).
let deps = {
  sleepImpl: (ms) => new Promise((r) => setTimeout(r, ms)),
  pollIntervalMs: 5000,
  maxPollAttempts: 60, // 60 x 5 dtk = maks 5 menit menunggu ingestion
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
            img.mime_type AS image_mime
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
function thumbnailMime(item, filePath) {
  if (item && item.image_mime) return item.image_mime;
  const ext = path.extname(filePath || '').toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  return 'image/jpeg';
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
    }
    const thumbs = loadThumbnailItems(database, config.rotationThumbnailPlaylistId);
    if (!thumbs.length) {
      return { error: 'Grup thumbnail rotasi masih kosong. Isi minimal satu thumbnail dulu.' };
    }
    for (const item of thumbs) {
      if (!item.image_id || item.image_status === 'error'
        || item.image_status === 'unverified' || !thumbnailFile(item)) {
        return { error: 'Grup thumbnail rotasi berisi gambar yang hilang/belum terverifikasi. Perbaiki grup itu dulu.' };
      }
    }
  } else if (config.youtubeTitle && String(config.youtubeTitle).length > 100) {
    return { error: 'Judul YouTube maksimal 100 karakter.' };
  }
  const description = config.useAssetRotation
    ? config.defaultDescription : config.youtubeDescription;
  if (description && String(description).length > 5000) {
    return { error: 'Deskripsi maksimal 5000 karakter.' };
  }
  const tags = parseTags(config.useAssetRotation ? config.defaultTags : config.youtubeTags);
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
    privacy: sch.privacy || 'public',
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
    const filePath = thumbnailFile(thumbItem);
    if (!filePath) {
      throw new Error('File thumbnail rotasi terpilih tidak ditemukan di disk. Perbaiki grup thumbnail dulu.');
    }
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
      thumbnailMime: thumbnailMime(thumbItem, filePath),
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

function youtubeClientOrThrow(accountId) {
  const client = youtubeManager.getYoutubeClient(accountId);
  if (!client) {
    throw new Error('Channel YouTube yang dipilih tidak terhubung. ' + RELINK_MESSAGE);
  }
  return client;
}

// Bersihkan broadcast yang tidak jadi live: transition complete bila
// sudah testing/live, delete bila belum pernah live. Mengembalikan
// status akhir run ('complete' | 'deleted').
async function cleanupBroadcast(run, secrets) {
  if (!run.broadcast_id) return 'deleted';
  const yt = youtubeClientOrThrow(run.youtube_account_id);
  let lifeCycle = null;
  try {
    const resp = await callApi('Membaca status event YouTube',
      () => yt.liveBroadcasts.list({ part: ['status'], id: run.broadcast_id }),
      { secrets });
    const item = resp && resp.data && resp.data.items && resp.data.items[0];
    lifeCycle = item && item.status && item.status.lifeCycleStatus;
  } catch (_) { /* coba complete lalu delete di bawah */ }
  if (lifeCycle === 'live' || lifeCycle === 'testing') {
    await callApi('Menyelesaikan event YouTube',
      () => yt.liveBroadcasts.transition({
        part: ['status'], id: run.broadcast_id, broadcastStatus: 'complete',
      }), { secrets });
    return 'complete';
  }
  if (lifeCycle === 'complete') return 'complete';
  try {
    await callApi('Menghapus event YouTube yang belum live',
      () => yt.liveBroadcasts.delete({ id: run.broadcast_id }), { secrets });
  } catch (err) {
    // Broadcast mungkin sudah complete di sisi YouTube; coba complete
    // sebagai jalan terakhir sebelum menyatakan gagal.
    await callApi('Menyelesaikan event YouTube',
      () => yt.liveBroadcasts.transition({
        part: ['status'], id: run.broadcast_id, broadcastStatus: 'complete',
      }), { secrets });
    return 'complete';
  }
  return 'deleted';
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
    // Run aktif sisa proses lama (creating/completing/complete_failed
    // tanpa pekerjaan in-flight): catat sebagai gagal yatim lalu buat
    // run baru untuk occurrence yang masih due ini. Broadcast lama
    // yang sempat tercatat dibersihkan best-effort.
    try { await cleanupBroadcast(existing, []); } catch (_) {}
    updateRun(existing.id, {
      status: 'failed',
      last_error: 'Run event terputus (restart/proses berhenti) sebelum selesai; digantikan run baru.',
      completed_at: new Date().toISOString(),
    });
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
      const scheduledStart = new Date(Math.max(
        Number.isFinite(startMs) ? startMs : Date.now(), Date.now())).toISOString();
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
        const finalStatus = await cleanupBroadcast(fresh, secrets);
        updateRun(runId, {
          status: finalStatus, completed_at: new Date().toISOString(),
          last_error: 'Event dibatalkan sebelum RTMP jalan.',
        });
        const cancelled = new Error('Event YouTube dibatalkan sebelum live.');
        cancelled.code = 'YT_LIVE_CANCELLED';
        throw cancelled;
      }
      updateRun(runId, { status: 'ready', last_error: null });
      return { run: getRun(runId), ingestion: { address, key } };
    } catch (err) {
      const run = getRun(runId);
      if (run && !['complete', 'deleted'].includes(run.status)) {
        let cleanupNote = '';
        try {
          await cleanupBroadcast(run, secrets);
        } catch (cleanupErr) {
          cleanupNote = ' Pembersihan broadcast juga gagal: '
            + sanitize(cleanupErr.message, secrets)
            + ' (broadcast_id tercatat di run, periksa YouTube Studio).';
        }
        updateRun(runId, {
          status: 'failed',
          last_error: sanitize(err.message, secrets) + cleanupNote,
          completed_at: new Date().toISOString(),
        });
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
// transition testing -> live.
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
  for (const target of ['testing', 'live']) {
    try {
      await callApi('Transition event YouTube ke ' + target,
        () => yt.liveBroadcasts.transition({
          part: ['status'], id: run.broadcast_id, broadcastStatus: target,
        }), { secrets });
    } catch (err) {
      // Sudah di status itu / sudah live (retry sesudah crash):
      // buktikan dari API, bukan menebak.
      let lifeCycle = null;
      try {
        const resp = await callApi('Membaca status event YouTube',
          () => yt.liveBroadcasts.list({ part: ['status'], id: run.broadcast_id }),
          { secrets });
        const item = resp && resp.data && resp.data.items && resp.data.items[0];
        lifeCycle = item && item.status && item.status.lifeCycleStatus;
      } catch (_) {}
      if (lifeCycle === 'live') return markRunLive(run);
      if (target === 'testing' && lifeCycle === 'testing') continue;
      throw err;
    }
  }
  return markRunLive(run);
}

// Selesaikan run: live/testing -> transition complete; belum live ->
// delete. Idempotent; kegagalan dicatat 'complete_failed' supaya
// tick/reconcile bisa mencoba lagi, tidak menggantung tanpa catatan.
const inFlightCompletes = new Map(); // runId -> Promise
async function completeRun(runId) {
  if (inFlightCompletes.has(runId)) return inFlightCompletes.get(runId);
  const work = completeRunInner(runId);
  inFlightCompletes.set(runId, work);
  try {
    return await work;
  } finally {
    inFlightCompletes.delete(runId);
  }
}
async function completeRunInner(runId) {
  let run = getRun(runId);
  if (!run) return null;
  if (run.status === 'complete' || run.status === 'deleted' || run.status === 'failed') {
    return run;
  }
  if (run.status === 'creating') {
    updateRun(runId, { cancel_requested: 1, status: 'completing' });
    const inFlight = inFlightPrepares.get(runId);
    if (inFlight) {
      try { await inFlight; } catch (_) { /* prepare mencatat kegagalannya */ }
      run = getRun(runId);
      if (!run || ['complete', 'deleted', 'failed'].includes(run.status)) return run;
    }
  }
  const secrets = [decryptSecret(run.ingestion_key_enc)].filter(Boolean);
  try {
    const finalStatus = await cleanupBroadcast(run, secrets);
    updateRun(runId, {
      status: finalStatus, last_error: null,
      completed_at: new Date().toISOString(),
    });
  } catch (err) {
    updateRun(runId, {
      status: 'complete_failed',
      last_error: sanitize(err.message, secrets),
    });
    throw err;
  }
  return getRun(runId);
}

// RTMP gagal jalan / transition gagal sesudah event siap: bersihkan
// broadcast dan catat run failed (kursor tidak maju).
async function failRun(runId, cause) {
  const run = getRun(runId);
  if (!run || ['complete', 'deleted', 'failed'].includes(run.status)) return run;
  const secrets = [decryptSecret(run.ingestion_key_enc)].filter(Boolean);
  let note = '';
  try {
    await cleanupBroadcast(run, secrets);
  } catch (err) {
    note = ' Pembersihan broadcast gagal: ' + sanitize(err.message, secrets);
  }
  updateRun(runId, {
    status: 'failed',
    last_error: sanitize(cause && cause.message ? cause.message : String(cause), secrets) + note,
    completed_at: new Date().toISOString(),
  });
  return getRun(runId);
}

async function completeActiveRunForSchedule(scheduleId) {
  const run = activeRunForSchedule(scheduleId);
  if (!run) return null;
  return completeRun(run.id);
}

// Boot: run aktif apa pun adalah sisa proses lama (RTMP mati bersama
// proses), jadi broadcast-nya diselesaikan — tidak dibuat ulang,
// tidak ditinggal menggantung tanpa catatan.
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
      await completeRun(row.id);
    } catch (err) {
      console.error('[youtube-live] Run event #' + row.id
        + ' gagal diselesaikan saat boot: ' + err.message
        + ' Status complete_failed tercatat dan akan dicoba lagi.');
    }
  }
}

module.exports = {
  CATEGORY_IDS,
  RELINK_MESSAGE,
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
