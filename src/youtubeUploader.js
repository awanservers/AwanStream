// YouTube uploader — real resumable upload protocol.
//
// This deliberately does NOT use googleapis videos.insert with a media
// body: that path sends uploadType=multipart in one shot, so a dropped
// connection restarts from byte zero. Instead we follow Google's
// resumable protocol (developers.google.com/youtube/data/guides/
// using_resumable_upload_protocol):
//   1. POST .../upload/youtube/v3/videos?uploadType=resumable with the
//      metadata JSON -> 200 + Location: <session URI>
//   2. PUT the file to the session URI in chunks (Content-Range);
//      308 + Range confirms how many bytes YouTube kept
//   3. On a network drop / 5xx, query the session with an empty PUT
//      (Content-Range: bytes */<total>) and resume from the confirmed
//      offset — never silently from zero
//   4. Final chunk -> 200/201 with the video resource
// The session URI is a capability URL: it is stored encrypted in
// youtube_uploads, never logged and never sent to the client, so an
// upload interrupted by a server restart can resume the same session
// (until YouTube expires it, which surfaces as an honest 404 error).
const fs = require('fs');
const path = require('path');
const { db } = require('./db');
const { encryptSecret, decryptSecret } = require('./secretBox');
const youtubeManager = require('./youtubeManager');

const uploadDir = path.join(__dirname, '..', 'public', 'uploads');
const logsDir = path.join(__dirname, '..', 'logs');
try { fs.mkdirSync(logsDir, { recursive: true }); } catch (_) { /* log writes degrade gracefully */ }

const SESSION_ENDPOINT =
  'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status&notifySubscribers=false';
// Chunk size must be a multiple of 256 KiB (last chunk excepted).
const DEFAULT_CHUNK_SIZE = 8 * 1024 * 1024;
const MAX_FILE_BYTES = 256 * 1024 * 1024 * 1024; // YouTube upload limit
const VALID_PRIVACY = new Set(['private', 'unlisted', 'public']);
const MIME_BY_EXT = {
  '.mp4': 'video/mp4', '.mkv': 'video/x-matroska', '.mov': 'video/quicktime',
  '.webm': 'video/webm', '.flv': 'video/x-flv', '.ts': 'video/mp2t',
  '.avi': 'video/x-msvideo', '.wmv': 'video/x-ms-wmv', '.mpeg': 'video/mpeg',
  '.mpg': 'video/mpeg', '.3gp': 'video/3gpp',
};

// jobId -> { jobState, abortController, logStream, sessionUri, accessToken, filePath }
const jobs = new Map();

// Test seams: fake fetch (stub YouTube), tiny chunks, instant sleep,
// failing log stream. Production defaults are the real thing.
let deps = {};
function _setDepsForTest(next) {
  deps = next || {};
}
function fetchImpl() { return deps.fetchImpl || globalThis.fetch; }
function chunkSize() { return deps.chunkSize || DEFAULT_CHUNK_SIZE; }
function maxConsecutiveFailures() { return deps.maxConsecutiveFailures || 5; }
function sleep(ms, signal) {
  if (deps.sleepImpl) return deps.sleepImpl(ms, signal);
  return new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    if (signal) {
      if (signal.aborted) { clearTimeout(t); reject(abortError()); return; }
      signal.addEventListener('abort', () => { clearTimeout(t); reject(abortError()); }, { once: true });
    }
  });
}
function abortError() {
  const e = new Error('Upload cancelled');
  e.name = 'AbortError';
  return e;
}

function genJobId() {
  return `yt_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

// --- log stream: an error here must never take the process down ---
function createLogStream(uploadId) {
  let stream;
  try {
    stream = deps.logStreamFactory
      ? deps.logStreamFactory(uploadId)
      : fs.createWriteStream(path.join(logsDir, `youtube-upload-${uploadId}.log`), { flags: 'a' });
  } catch (_) {
    stream = null;
  }
  if (stream && typeof stream.on === 'function') {
    stream.on('error', (err) => {
      console.error('[youtubeUploader] log stream error (upload continues):', err && err.message);
    });
  }
  return stream;
}
function safeLog(stream, line) {
  if (!stream) return;
  try { stream.write(line); } catch (_) { /* never crash on logging */ }
}
function safeEndLog(stream) {
  if (!stream) return;
  try { stream.end(); } catch (_) {}
}

// --- YouTube API error mapping (quota etc.), no auto-retry on quota ---
function parseApiError(status, bodyText) {
  let reason = null;
  let message = null;
  try {
    const parsed = JSON.parse(bodyText || '{}');
    const err = parsed.error || {};
    message = err.message || null;
    reason = (err.errors && err.errors[0] && err.errors[0].reason) || err.status || null;
  } catch (_) { /* non-JSON body */ }
  return { status, reason, message };
}

function mapApiError(status, bodyText) {
  const { reason, message } = parseApiError(status, bodyText);
  let text;
  let code = 'YOUTUBE_API_ERROR';
  if (reason === 'quotaExceeded' || reason === 'dailyLimitExceeded') {
    code = 'YOUTUBE_QUOTA_EXCEEDED';
    text = 'Kuota YouTube API harian untuk project ini habis. Upload tidak di-retry otomatis; ' +
      'coba lagi sesudah kuota reset (tengah malam waktu Pacific) atau cek kuota di Google Cloud Console.';
  } else if (reason === 'uploadLimitExceeded') {
    code = 'YOUTUBE_UPLOAD_LIMIT';
    text = 'Batas jumlah upload channel YouTube ini tercapai. Tunggu sampai batasnya reset, lalu coba lagi.';
  } else if (reason === 'rateLimitExceeded' || reason === 'userRateLimitExceeded') {
    code = 'YOUTUBE_RATE_LIMIT';
    text = 'YouTube membatasi laju request (rate limit). Tunggu beberapa menit lalu coba lagi.';
  } else if (status === 401 || reason === 'authError' || reason === 'unauthorized') {
    code = 'YOUTUBE_AUTH_ERROR';
    text = 'Token channel YouTube ditolak (mungkin dicabut/kedaluwarsa). Hubungkan ulang channel di halaman YouTube.';
  } else if (status === 403) {
    code = 'YOUTUBE_FORBIDDEN';
    text = 'YouTube menolak upload ini (403' + (reason ? ' ' + reason : '') + ')' +
      (message ? ': ' + message : '') + '. Periksa izin channel/project API.';
  } else if (status === 404) {
    code = 'YOUTUBE_SESSION_EXPIRED';
    text = 'Sesi upload resumable sudah kedaluwarsa di YouTube. Mulai upload baru dari awal.';
  } else {
    text = 'YouTube API error ' + status + (reason ? ' (' + reason + ')' : '') +
      (message ? ': ' + message : '');
  }
  const err = new Error(text);
  err.code = code;
  err.status = status;
  err.reason = reason;
  // Quota/auth/forbidden are never retried automatically: retrying a
  // quota error only burns more quota, retrying auth cannot succeed.
  err.retryable = status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
  return err;
}

function parseRangeHeader(value) {
  // "bytes=0-524287" -> next offset 524288. Absent -> null.
  if (!value) return null;
  const m = /bytes=0-(\d+)/.exec(String(value));
  return m ? Number(m[1]) + 1 : null;
}

// --- option resolution: explicit choice > template > default ---
function normalizeTags(tags) {
  const list = Array.isArray(tags)
    ? tags
    : (typeof tags === 'string' ? tags.split(',') : []);
  return list.map((t) => String(t).trim()).filter(Boolean).slice(0, 30);
}

function resolveOptions(video, opts) {
  let template = null;
  if (opts.templateId !== undefined && opts.templateId !== null && opts.templateId !== '') {
    template = db.prepare('SELECT * FROM youtube_templates WHERE id=?').get(Number(opts.templateId));
    if (!template) throw new Error('Template YouTube yang dipilih tidak ditemukan.');
  }
  const pick = (explicit, fromTemplate, fallback) =>
    explicit !== undefined ? explicit : (fromTemplate !== undefined && fromTemplate !== null ? fromTemplate : fallback);

  // Template `title` is the template's NAME, not a video title; the
  // video title stays the library title unless the user edits it.
  const title = String(pick(opts.title, undefined, video.title) || '').trim() || video.title;
  if (title.length > 100) throw new Error('Judul YouTube maksimal 100 karakter.');
  if (/[<>]/.test(title)) throw new Error('Judul YouTube tidak boleh mengandung < atau >.');

  const description = String(pick(opts.description, template && template.description, '') || '');
  if (Buffer.byteLength(description, 'utf8') > 5000) throw new Error('Deskripsi YouTube maksimal 5000 byte.');
  if (/[<>]/.test(description)) throw new Error('Deskripsi YouTube tidak boleh mengandung < atau >.');

  const tags = normalizeTags(pick(opts.tags, template && template.tags, []));
  if (tags.join(',').length > 500) throw new Error('Total tag YouTube maksimal 500 karakter.');

  // Privacy is honored exactly: an explicitly supplied value must be
  // valid, never silently downgraded/upgraded to another visibility.
  const privacy = pick(opts.privacy, template && template.privacy, 'unlisted');
  if (!VALID_PRIVACY.has(privacy)) {
    throw new Error('Privasi YouTube tidak valid: ' + String(privacy) + ' (pilih private, unlisted, atau public).');
  }

  const categoryId = String(pick(opts.categoryId, template && template.category_id, '10'));
  if (!/^\d{1,3}$/.test(categoryId)) throw new Error('Kategori YouTube tidak valid: ' + categoryId);

  const isAiContent = !!pick(
    opts.isAiContent,
    template ? !!template.is_ai_content : undefined,
    false
  );

  return { template, title, description, tags, privacy, categoryId, isAiContent };
}

function resolveAccount(opts) {
  if (opts.accountId !== undefined && opts.accountId !== null && opts.accountId !== '') {
    const acc = youtubeManager.getAccount(opts.accountId);
    if (!acc) throw new Error('Channel YouTube yang dipilih tidak ditemukan.');
    if (!youtubeManager.isValidated(acc)) {
      throw new Error(
        'Channel "' + (acc.channel_title || acc.channel_id || acc.id) +
        '" belum terverifikasi terhubung. Buka halaman YouTube untuk memvalidasi / hubungkan ulang.'
      );
    }
    return acc;
  }
  const valid = youtubeManager.getAccounts()
    .map((a) => youtubeManager.getAccount(a.id))
    .filter((a) => youtubeManager.isValidated(a));
  if (valid.length === 0) {
    throw new Error('Belum ada channel YouTube terverifikasi terhubung. Hubungkan dulu di halaman YouTube.');
  }
  if (valid.length > 1) {
    throw new Error('Ada beberapa channel terhubung — pilih channel tujuan upload terlebih dahulu.');
  }
  return valid[0];
}

function assertNoActiveJob(videoId) {
  for (const [, j] of jobs) {
    if (j.jobState.videoId === videoId &&
        (j.jobState.status === 'pending' || j.jobState.status === 'uploading')) {
      throw new Error('Upload YouTube untuk video ini sudah berjalan.');
    }
  }
}

function launchJob({ uploadId, video, filePath, totalBytes, meta, sessionUri, resumedFrom }) {
  const jobId = genJobId();
  const logStream = createLogStream(uploadId);
  const jobState = {
    jobId,
    uploadId,
    videoId: video.id,
    accountId: meta.accountId,
    channelId: meta.channelId,
    channelTitle: meta.channelTitle || null,
    title: meta.title,
    description: meta.description,
    tags: meta.tags,
    privacy: meta.privacy,
    categoryId: meta.categoryId,
    isAiContent: meta.isAiContent,
    templateId: meta.templateId || null,
    status: 'pending',
    bytesSent: resumedFrom || 0,
    totalBytes,
    percent: totalBytes ? Math.floor(((resumedFrom || 0) / totalBytes) * 100) : 0,
    youtubeVideoId: null,
    error: null,
    warning: null,
    startedAt: Date.now(),
    finishedAt: null,
  };
  const entry = {
    jobState,
    abortController: new AbortController(),
    logStream,
    sessionUri: sessionUri || null,
    accessToken: null,
    filePath,
  };
  jobs.set(jobId, entry);
  safeLog(logStream,
    `\n=== ${new Date().toISOString()} ${sessionUri ? 'resuming' : 'starting'} upload job=${jobId} ` +
    `uploadId=${uploadId} video=${video.id} channel=${meta.channelTitle || meta.channelId} ` +
    `privacy=${meta.privacy} category=${meta.categoryId} ai=${meta.isAiContent ? 1 : 0} ` +
    `title="${meta.title}" bytes=${totalBytes}\n`);
  performUpload(entry).catch((err) => {
    safeLog(logStream, `\n=== unexpected error: ${err && err.message}\n`);
  });
  return { jobId, uploadId };
}

/**
 * Start a YouTube upload to the explicitly selected channel.
 * opts: { accountId, templateId, title, description, tags, privacy,
 *         categoryId, isAiContent } — undefined fields fall back to
 * the chosen template, then defaults. Privacy is sent exactly as chosen.
 */
function start(videoId, opts = {}) {
  const id = Number(videoId);
  const video = db.prepare('SELECT * FROM videos WHERE id=?').get(id);
  if (!video) throw new Error('Video tidak ditemukan.');
  const filePath = path.join(uploadDir, video.filename);
  if (!fs.existsSync(filePath)) throw new Error('File video tidak ada di disk.');
  const totalBytes = fs.statSync(filePath).size;
  if (!totalBytes) throw new Error('File video kosong.');
  if (totalBytes > MAX_FILE_BYTES) throw new Error('File melebihi batas upload YouTube 256 GB.');

  assertNoActiveJob(id);
  const account = resolveAccount(opts);
  const resolved = resolveOptions(video, opts);

  const info = db.prepare(`INSERT INTO youtube_uploads
    (video_id, account_id, channel_id, title, description, tags, is_ai_content,
     template_id, privacy, category_id, status, total_bytes, started_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, CURRENT_TIMESTAMP)`)
    .run(id, account.id, account.channel_id, resolved.title, resolved.description,
      resolved.tags.join(','), resolved.isAiContent ? 1 : 0,
      resolved.template ? resolved.template.id : null,
      resolved.privacy, resolved.categoryId, totalBytes);

  return launchJob({
    uploadId: Number(info.lastInsertRowid),
    video,
    filePath,
    totalBytes,
    meta: {
      accountId: account.id,
      channelId: account.channel_id,
      channelTitle: account.channel_title,
      templateId: resolved.template ? resolved.template.id : null,
      ...resolved,
    },
    sessionUri: null,
    resumedFrom: 0,
  });
}

/** Resume an interrupted upload row via its stored resumable session. */
function resume(uploadId) {
  const row = db.prepare('SELECT * FROM youtube_uploads WHERE id=?').get(Number(uploadId));
  if (!row) throw new Error('Riwayat upload tidak ditemukan.');
  if (!row.resumable_session_enc) {
    throw new Error('Upload ini tidak punya sesi resumable tersimpan; mulai upload baru.');
  }
  if (row.status === 'done' || row.status === 'cancelled') {
    throw new Error('Upload ini sudah ' + row.status + ' dan tidak bisa dilanjutkan.');
  }
  const video = db.prepare('SELECT * FROM videos WHERE id=?').get(row.video_id);
  if (!video) throw new Error('Video tidak ditemukan.');
  const filePath = path.join(uploadDir, video.filename);
  if (!fs.existsSync(filePath)) throw new Error('File video tidak ada di disk.');
  const totalBytes = fs.statSync(filePath).size;
  if (totalBytes !== row.total_bytes) {
    throw new Error('File video berubah sejak upload dimulai; mulai upload baru agar tidak korup.');
  }
  const account = youtubeManager.getAccount(row.account_id);
  if (!account) throw new Error('Channel tujuan upload ini sudah diputuskan; mulai upload baru.');
  assertNoActiveJob(video.id);
  db.prepare(`UPDATE youtube_uploads SET status='pending', last_error=NULL WHERE id=?`).run(row.id);
  return launchJob({
    uploadId: row.id,
    video,
    filePath,
    totalBytes,
    meta: {
      accountId: account.id,
      channelId: row.channel_id || account.channel_id,
      channelTitle: account.channel_title,
      title: row.title || video.title,
      description: row.description || '',
      tags: normalizeTags(row.tags || ''),
      privacy: row.privacy || 'unlisted',
      categoryId: row.category_id || '10',
      isAiContent: !!row.is_ai_content,
      templateId: row.template_id || null,
    },
    sessionUri: decryptSecret(row.resumable_session_enc),
    resumedFrom: row.bytes_sent || 0,
  });
}

function persistProgress(jobState) {
  try {
    db.prepare('UPDATE youtube_uploads SET bytes_sent=?, percent=? WHERE id=?')
      .run(jobState.bytesSent, jobState.percent, jobState.uploadId);
  } catch (_) {}
}

function setConfirmedOffset(entry, offset) {
  const { jobState } = entry;
  jobState.bytesSent = Math.min(offset, jobState.totalBytes);
  jobState.percent = jobState.totalBytes
    ? Math.min(100, Math.floor((jobState.bytesSent / jobState.totalBytes) * 100))
    : 0;
  persistProgress(jobState);
}

async function readBody(resp) {
  try { return await resp.text(); } catch (_) { return ''; }
}

async function createSession(entry) {
  const { jobState } = entry;
  const mime = MIME_BY_EXT[path.extname(entry.filePath).toLowerCase()] || 'application/octet-stream';
  const metadata = {
    snippet: {
      title: jobState.title,
      description: jobState.description,
      categoryId: jobState.categoryId,
      tags: jobState.tags,
    },
    status: {
      // Exactly the user's choice — private stays private, public
      // publishes, unlisted stays unlisted.
      privacyStatus: jobState.privacy,
      selfDeclaredMadeForKids: false,
      // Deklarasi Konten AI (altered/synthetic content) per pilihan user/template.
      containsSyntheticMedia: !!jobState.isAiContent,
    },
  };
  const resp = await fetchImpl()(SESSION_ENDPOINT, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + entry.accessToken,
      'Content-Type': 'application/json; charset=UTF-8',
      'X-Upload-Content-Length': String(jobState.totalBytes),
      'X-Upload-Content-Type': mime,
    },
    body: JSON.stringify(metadata),
    signal: entry.abortController.signal,
  });
  if (resp.status !== 200) {
    throw mapApiError(resp.status, await readBody(resp));
  }
  const location = resp.headers && typeof resp.headers.get === 'function'
    ? resp.headers.get('location') : null;
  if (!location) throw new Error('YouTube tidak mengembalikan session URI resumable.');
  entry.sessionUri = location;
  try {
    db.prepare('UPDATE youtube_uploads SET resumable_session_enc=? WHERE id=?')
      .run(encryptSecret(location), jobState.uploadId);
  } catch (_) {}
  safeLog(entry.logStream, `=== resumable session created (URI not logged)\n`);
}

/** Query session state: returns {done, video} or {offset}. */
async function querySession(entry) {
  const { jobState } = entry;
  const resp = await fetchImpl()(entry.sessionUri, {
    method: 'PUT',
    headers: {
      Authorization: 'Bearer ' + entry.accessToken,
      'Content-Length': '0',
      'Content-Range': `bytes */${jobState.totalBytes}`,
    },
    signal: entry.abortController.signal,
  });
  if (resp.status === 200 || resp.status === 201) {
    return { done: true, video: JSON.parse((await readBody(resp)) || '{}') };
  }
  if (resp.status === 308) {
    const offset = parseRangeHeader(resp.headers.get('range'));
    return { done: false, offset: offset === null ? 0 : offset };
  }
  throw mapApiError(resp.status, await readBody(resp));
}

async function putChunk(entry, offset) {
  const { jobState } = entry;
  const length = Math.min(chunkSize(), jobState.totalBytes - offset);
  const buffer = Buffer.alloc(length);
  const fd = fs.openSync(entry.filePath, 'r');
  try {
    const read = fs.readSync(fd, buffer, 0, length, offset);
    if (read !== length) throw new Error('File video berubah/terpotong saat upload.');
  } finally {
    fs.closeSync(fd);
  }
  const mime = MIME_BY_EXT[path.extname(entry.filePath).toLowerCase()] || 'application/octet-stream';
  const resp = await fetchImpl()(entry.sessionUri, {
    method: 'PUT',
    headers: {
      Authorization: 'Bearer ' + entry.accessToken,
      'Content-Type': mime,
      'Content-Length': String(length),
      'Content-Range': `bytes ${offset}-${offset + length - 1}/${jobState.totalBytes}`,
    },
    body: buffer,
    signal: entry.abortController.signal,
  });
  if (resp.status === 200 || resp.status === 201) {
    return { done: true, video: JSON.parse((await readBody(resp)) || '{}') };
  }
  if (resp.status === 308) {
    const next = parseRangeHeader(resp.headers.get('range'));
    // No Range on a 308 means YouTube confirmed nothing new; ask the
    // session for the authoritative offset instead of guessing.
    if (next === null) return querySession(entry);
    return { done: false, offset: next };
  }
  throw mapApiError(resp.status, await readBody(resp));
}

function finishDone(entry, videoResource) {
  const { jobState } = entry;
  const ytId = videoResource && videoResource.id;
  if (!ytId) throw new Error('Upload selesai tapi YouTube tidak mengembalikan video ID.');
  const warnings = [];
  const appliedPrivacy = videoResource.status && videoResource.status.privacyStatus;
  if (appliedPrivacy && appliedPrivacy !== jobState.privacy) {
    warnings.push(
      'YouTube menerapkan privasi "' + appliedPrivacy + '", bukan "' + jobState.privacy +
      '" yang dipilih (mis. project API belum diaudit). Periksa di YouTube Studio.'
    );
  }
  const appliedChannel = videoResource.snippet && videoResource.snippet.channelId;
  if (appliedChannel && jobState.channelId && appliedChannel !== jobState.channelId) {
    warnings.push('Video terupload ke channel berbeda dari yang dipilih. Periksa di YouTube Studio.');
  }
  jobState.status = 'done';
  jobState.youtubeVideoId = ytId;
  jobState.bytesSent = jobState.totalBytes;
  jobState.percent = 100;
  jobState.warning = warnings.length ? warnings.join(' ') : null;
  jobState.finishedAt = Date.now();
  db.prepare(`UPDATE youtube_uploads SET status='done', youtube_video_id=?, percent=100,
    bytes_sent=total_bytes, last_error=?, resumable_session_enc=NULL,
    finished_at=CURRENT_TIMESTAMP WHERE id=?`)
    .run(ytId, jobState.warning, jobState.uploadId);
  safeLog(entry.logStream,
    `\n=== ${new Date().toISOString()} upload done youtube_id=${ytId} privacy=${appliedPrivacy || jobState.privacy}` +
    (jobState.warning ? ` warning="${jobState.warning}"` : '') + '\n');
}

async function performUpload(entry) {
  const { jobState } = entry;
  jobState.status = 'uploading';
  try {
    db.prepare(`UPDATE youtube_uploads SET status='uploading' WHERE id=?`).run(jobState.uploadId);
  } catch (_) {}

  let failures = 0;
  let refreshedOnce = false;
  try {
    entry.accessToken = await youtubeManager.getAccessToken(jobState.accountId);
    let offset = 0;
    // A cached access token can be revoked while the refresh token is
    // still good: on a first 401, force one refresh and retry the
    // (byte-free) session step. Quota/other errors are not retried.
    const initialStep = async (fn) => {
      try { return await fn(); } catch (err) {
        if (!err || err.status !== 401) throw err;
        entry.accessToken = await youtubeManager.getAccessToken(
          jobState.accountId, { forceRefresh: true });
        refreshedOnce = true;
        return fn();
      }
    };
    if (!entry.sessionUri) {
      await initialStep(() => createSession(entry));
    } else {
      // Resuming a stored session: ask YouTube what it already has.
      const state = await initialStep(() => querySession(entry));
      if (state.done) { finishDone(entry, state.video); return; }
      offset = state.offset;
      setConfirmedOffset(entry, offset);
      safeLog(entry.logStream, `=== resumed session at confirmed offset ${offset}/${jobState.totalBytes}\n`);
    }

    while (offset < jobState.totalBytes) {
      if (entry.abortController.signal.aborted) throw abortError();
      try {
        const result = await putChunk(entry, offset);
        if (result.done) { finishDone(entry, result.video); return; }
        if (result.offset > offset) {
          failures = 0;
        } else {
          // 308 without progress must not loop forever.
          failures += 1;
          if (failures > maxConsecutiveFailures()) {
            throw new Error('Upload tidak maju: YouTube tidak mengonfirmasi byte baru. Sesi tersimpan; coba lanjutkan nanti.');
          }
          await sleep(Math.min(1000 * 2 ** (failures - 1), 30000), entry.abortController.signal);
        }
        offset = result.offset;
        setConfirmedOffset(entry, offset);
      } catch (err) {
        if (err && err.name === 'AbortError') throw err;
        if (entry.abortController.signal.aborted) throw abortError();
        const status = err && err.status;
        // Non-retryable API errors (quota, auth, forbidden, expired
        // session) fail immediately with their mapped message.
        if (err && err.code && err.code.startsWith('YOUTUBE_') && !err.retryable && status !== 401) {
          throw err;
        }
        failures += 1;
        if (failures > maxConsecutiveFailures()) throw err;
        safeLog(entry.logStream,
          `=== chunk at offset ${offset} interrupted (${err && err.message}); ` +
          `retry ${failures}/${maxConsecutiveFailures()} after backoff, resuming from confirmed offset\n`);
        await sleep(Math.min(1000 * 2 ** (failures - 1), 30000), entry.abortController.signal);
        if (status === 401 && !refreshedOnce) {
          refreshedOnce = true;
          entry.accessToken = await youtubeManager.getAccessToken(jobState.accountId, { forceRefresh: true });
        }
        // Authoritative resume point after any interruption.
        const state = await querySession(entry);
        if (state.done) { finishDone(entry, state.video); return; }
        offset = state.offset;
        setConfirmedOffset(entry, offset);
        safeLog(entry.logStream, `=== resume confirmed offset ${offset}/${jobState.totalBytes}\n`);
      }
    }
    // Offset reached total without a final resource: query once more.
    const finalState = await querySession(entry);
    if (finalState.done) { finishDone(entry, finalState.video); return; }
    throw new Error('Upload mencapai akhir file tapi YouTube belum mengonfirmasi video.');
  } catch (err) {
    const isAbort = err && (err.name === 'AbortError' || entry.abortController.signal.aborted);
    jobState.finishedAt = Date.now();
    if (isAbort) {
      jobState.status = 'cancelled';
      jobState.error = 'Upload dibatalkan';
      // Best-effort: cancel the resumable session server-side too.
      if (entry.sessionUri && entry.accessToken) {
        try {
          await fetchImpl()(entry.sessionUri, {
            method: 'DELETE',
            headers: { Authorization: 'Bearer ' + entry.accessToken },
            signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout
              ? AbortSignal.timeout(10000) : undefined,
          });
        } catch (_) { /* local cancel already recorded */ }
      }
      try {
        db.prepare(`UPDATE youtube_uploads SET status='cancelled', last_error='Dibatalkan user',
          resumable_session_enc=NULL, finished_at=CURRENT_TIMESTAMP WHERE id=?`).run(jobState.uploadId);
      } catch (_) {}
      safeLog(entry.logStream, `\n=== ${new Date().toISOString()} upload cancelled\n`);
    } else {
      jobState.status = 'error';
      jobState.error = (err && err.message) || String(err);
      const sessionExpired = err && err.code === 'YOUTUBE_SESSION_EXPIRED';
      try {
        db.prepare(`UPDATE youtube_uploads SET status='error', last_error=?,
          resumable_session_enc=${sessionExpired ? 'NULL' : 'resumable_session_enc'},
          finished_at=CURRENT_TIMESTAMP WHERE id=?`).run(jobState.error, jobState.uploadId);
      } catch (_) {}
      safeLog(entry.logStream, `\n=== ${new Date().toISOString()} upload error: ${jobState.error}\n`);
      if (err && err.code === 'YOUTUBE_AUTH_ERROR') {
        // Reflect the dead token in the panel instead of "connected".
        youtubeManager.validateAccount(jobState.accountId).catch(() => {});
      }
    }
  } finally {
    safeEndLog(entry.logStream);
    const t = setTimeout(() => jobs.delete(jobState.jobId), 30000);
    if (t.unref) t.unref();
  }
}

function getProgress(jobId) {
  const entry = jobs.get(String(jobId));
  if (!entry) return null;
  return { ...entry.jobState };
}

function cancel(jobId) {
  const entry = jobs.get(String(jobId));
  if (!entry) return false;
  if (['done', 'error', 'cancelled'].includes(entry.jobState.status)) return false;
  try { entry.abortController.abort(); } catch (_) {}
  return true;
}

function listJobs() {
  return Array.from(jobs.values()).map((e) => ({ ...e.jobState }));
}

function sanitizeRow(row) {
  if (!row) return null;
  const { resumable_session_enc, ...rest } = row;
  return { ...rest, has_resumable_session: !!resumable_session_enc };
}

function getLatestUploadForVideo(videoId) {
  const id = Number(videoId);
  const done = db.prepare(`
    SELECT * FROM youtube_uploads
    WHERE video_id=? AND status='done' AND youtube_video_id IS NOT NULL
    ORDER BY id DESC LIMIT 1
  `).get(id);
  if (done) return sanitizeRow(done);
  return sanitizeRow(db.prepare(`
    SELECT * FROM youtube_uploads WHERE video_id=? ORDER BY id DESC LIMIT 1
  `).get(id) || null);
}

/**
 * On boot, uploads that were mid-flight resume their stored session
 * (querying YouTube for the confirmed offset first). Rows without a
 * session cannot resume and are marked error honestly.
 */
function reconcileOnBoot({ autoResume = true } = {}) {
  let rows = [];
  try {
    rows = db.prepare(
      `SELECT * FROM youtube_uploads WHERE status IN ('pending', 'uploading')`
    ).all();
  } catch (_) { return; }
  for (const row of rows) {
    if (autoResume && row.resumable_session_enc) {
      try {
        resume(row.id);
        continue;
      } catch (err) {
        try {
          db.prepare(`UPDATE youtube_uploads SET status='error', last_error=? WHERE id=?`)
            .run('Upload terputus restart dan gagal dilanjutkan: ' + err.message, row.id);
        } catch (_) {}
        continue;
      }
    }
    try {
      db.prepare(`UPDATE youtube_uploads SET status='error',
        last_error='Upload terputus restart server sebelum sesi resumable terbentuk. Mulai upload baru.'
        WHERE id=?`).run(row.id);
    } catch (_) {}
  }
}

function tailLog(uploadId, lines = 100) {
  const logPath = path.join(logsDir, `youtube-upload-${Number(uploadId)}.log`);
  if (!fs.existsSync(logPath)) return '';
  const data = fs.readFileSync(logPath, 'utf8').split('\n');
  return data.slice(-lines).join('\n');
}

module.exports = {
  start,
  resume,
  cancel,
  getProgress,
  listJobs,
  getLatestUploadForVideo,
  reconcileOnBoot,
  tailLog,
  _setDepsForTest,
  _mapApiError: mapApiError,
  _parseRangeHeader: parseRangeHeader,
  _resolveOptions: resolveOptions,
};
