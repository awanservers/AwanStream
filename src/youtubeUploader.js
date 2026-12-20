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
const { YOUTUBE_CATEGORY_IDS } = require('./postedFields');
const path = require('path');
const { db } = require('./db');
const { encryptSecret, decryptSecret } = require('./secretBox');
const youtubeManager = require('./youtubeManager');
const { resolveRowIdentity } = require('./rowIdentity');
const {
  parseExactId, displayId, normalizeRow, formatIdForLog,
} = require('./exactId');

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

// Round 20: duplicate-id lookups refuse + log once per state
// (status lookups poll, so an unguarded log would spam).
const loggedOnce = new Set();
function logOnce(key, message) {
  if (loggedOnce.has(key)) return;
  if (loggedOnce.size > 10000) loggedOnce.clear();
  loggedOnce.add(key);
  console.error(message);
}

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

// --- per-request timeouts -------------------------------------------------
// Every fetch (create session, chunk PUT, offset query) gets its own
// timeout combined with the user's cancel signal: a hung connection
// must surface as a retryable interruption (then resume from the
// confirmed offset), never hang the job forever. Chunk timeout scales
// with chunk size assuming a very slow uplink (~64 KiB/s) plus slack,
// so a legitimately slow 8 MiB chunk is not killed.
const SESSION_REQUEST_TIMEOUT_MS = 30 * 1000;
function timeoutForChunkBytes(length) {
  if (deps.requestTimeoutMs) return deps.requestTimeoutMs;
  return Math.min(10 * 60 * 1000, Math.max(30 * 1000, 30 * 1000 + (length / (64 * 1024)) * 1000));
}
function sessionTimeoutMs() {
  return deps.requestTimeoutMs || SESSION_REQUEST_TIMEOUT_MS;
}
async function fetchWithTimeout(entry, url, options, timeoutMs, consume) {
  const cancelSignal = entry && entry.abortController ? entry.abortController.signal : null;
  if (cancelSignal && cancelSignal.aborted) throw abortError();
  const controller = new AbortController();
  let timedOut = false;
  let rejectRace;
  const racePromise = new Promise((_, reject) => { rejectRace = reject; });
  racePromise.catch(() => {});
  const timeoutError = () => {
    const e = new Error('Request ke YouTube timeout sesudah ' + Math.round(timeoutMs / 1000) +
      ' detik. Coba lanjutkan upload dari panel bila sesi resumable tersedia.');
    e.code = 'UPLOAD_TIMEOUT';
    e.retryable = true;
    return e;
  };
  const timer = setTimeout(() => {
    timedOut = true;
    try { controller.abort(); } catch (_) {}
    rejectRace(timeoutError());
  }, timeoutMs);
  // No unref: this timer is the only thing bounding a hung
  // request/body; it is cleared as soon as the race settles.
  const onCancel = () => {
    try { controller.abort(); } catch (_) {}
    rejectRace(abortError());
  };
  if (cancelSignal) cancelSignal.addEventListener('abort', onCancel, { once: true });
  try {
    // Headers AND body are consumed inside the same timeout/cancel
    // window: a response whose body stalls after headers must time
    // out / cancel exactly like a hung connection, never leave the
    // job in 'uploading' forever. The race also bounds a body read
    // that ignores the abort signal. Redirects are never followed
    // automatically (see assertNotRedirect): a session URI must not
    // bounce the Authorization header / file bytes off the allowlist.
    const work = (async () => {
      const resp = await fetchImpl()(url, {
        ...options,
        redirect: 'manual',
        signal: controller.signal,
      });
      return consume ? consume(resp) : resp;
    })();
    work.catch(() => { /* losing side of the race: no unhandled rejection */ });
    return await Promise.race([work, racePromise]);
  } catch (err) {
    if (cancelSignal && cancelSignal.aborted) throw abortError();
    if (timedOut) throw timeoutError();
    throw err;
  } finally {
    clearTimeout(timer);
    if (cancelSignal) cancelSignal.removeEventListener('abort', onCancel);
  }
}

// A redirect from a session URI (or the session-create endpoint) is
// never followed: fetch runs with redirect:'manual' and any 3xx
// other than a bare 308 Resume Incomplete (no Location) is rejected,
// so bytes/token can never be bounced outside the googleapis
// allowlist. The Location value itself is never logged or surfaced.
function assertNotRedirect(status, location) {
  if (status === 301 || status === 302 || status === 303 || status === 307
      || (status === 308 && location)) {
    const e = new Error('YouTube mengembalikan redirect (' + status + ') yang tidak diikuti ' +
      'demi keamanan sesi upload. Upload dihentikan; coba lanjutkan dari panel atau mulai upload baru.');
    e.code = 'YOUTUBE_REDIRECT_REJECTED';
    e.status = status;
    throw e;
  }
}
function headerOf(resp, name) {
  return resp.headers && typeof resp.headers.get === 'function'
    ? resp.headers.get(name) : null;
}
// Consume a response fully (status + needed headers + body text)
// inside fetchWithTimeout's window.
async function consumeResponse(resp) {
  const location = headerOf(resp, 'location');
  assertNotRedirect(resp.status, location);
  return {
    status: resp.status,
    location,
    range: headerOf(resp, 'range'),
    bodyText: await readBody(resp),
  };
}
function tokenOpts(entry, extra = {}) {
  return {
    ...extra,
    signal: entry.abortController.signal,
    timeoutMs: deps.requestTimeoutMs || undefined,
  };
}

// --- session URI allowlist ------------------------------------------------
// The session URI is a capability URL we PUT bytes + Authorization to.
// Only ever accept https on a googleapis.com host (real resumable
// sessions live on www.googleapis.com / upload.googleapis.com), no
// embedded credentials, no odd port — a stored/returned URI pointing
// elsewhere must never receive the token or the file.
function isAllowedSessionUri(uri) {
  if (!uri || typeof uri !== 'string') return false;
  let u;
  try { u = new URL(uri); } catch (_) { return false; }
  if (u.protocol !== 'https:') return false;
  if (u.username || u.password) return false;
  if (u.port && u.port !== '443') return false;
  const host = u.hostname.toLowerCase();
  return host === 'googleapis.com' || host.endsWith('.googleapis.com');
}
function assertAllowedSessionUri(uri) {
  if (!isAllowedSessionUri(uri)) {
    const e = new Error('Session URI resumable tidak valid (bukan https googleapis.com); ' +
      'upload tidak dilanjutkan ke alamat itu. Mulai upload baru.');
    e.code = 'YOUTUBE_SESSION_INVALID';
    throw e;
  }
}

// Transient failures (429/5xx, network, timeout) retry with the same
// backoff as chunk interruptions. Quota/auth/forbidden/expired-session
// are never retried here; 401 is handled once by the caller's refresh.
function isTransientError(err) {
  if (!err || err.name === 'AbortError') return false;
  if (err.retryable) return true;
  // An explicit non-retryable YouTube API error wins over its status:
  // quota / upload-limit / auth can arrive as 429 or 5xx, and retrying
  // those in create-session or offset-query only burns quota / hammers
  // a dead token. (A bare 429 rate-limit and generic 5xx carry
  // retryable=true from mapApiError and still retry, bounded above.)
  if (err.retryable === false && err.code
      && String(err.code).startsWith('YOUTUBE_')) return false;
  if (err.status) return err.status === 429 || err.status >= 500;
  if (err.code && String(err.code).startsWith('YOUTUBE_')) return false;
  return true; // network-level failure (fetch TypeError, socket, DNS)
}
async function withTransientRetry(entry, label, fn) {
  let failures = 0;
  for (;;) {
    if (entry.abortController.signal.aborted) throw abortError();
    try {
      return await fn();
    } catch (err) {
      if (err && err.name === 'AbortError') throw err;
      if (entry.abortController.signal.aborted) throw abortError();
      if (!isTransientError(err)) throw err;
      failures += 1;
      if (failures > maxConsecutiveFailures()) throw err;
      safeLog(entry.logStream,
        `=== ${label} gagal sementara (${err && err.message}); ` +
        `retry ${failures}/${maxConsecutiveFailures()} sesudah backoff\n`);
      await sleep(Math.min(1000 * 2 ** (failures - 1), 30000), entry.abortController.signal);
    }
  }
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
  // Retry policy (docs must say exactly this): a bare 429 (and 5xx)
  // is transient and retries with bounded backoff; quota reasons are
  // NEVER retried whatever the status (retrying only burns quota),
  // and rateLimitExceeded/userRateLimitExceeded on 403 is not
  // retried either — only a 429 rate-limit response is. Auth /
  // forbidden / upload-limit likewise fail immediately (401 is
  // handled once by the caller's forced refresh).
  const neverRetryReason = reason === 'quotaExceeded' || reason === 'dailyLimitExceeded'
    || reason === 'uploadLimitExceeded' || reason === 'authError' || reason === 'unauthorized';
  err.retryable = !neverRetryReason
    && (status === 429 || status === 500 || status === 502 || status === 503 || status === 504);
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
    const templateId = parseExactId(opts.templateId);
    const templateRows = templateId === null ? []
      : db.prepare('SELECT * FROM youtube_templates WHERE id IS ?')
        .safeIntegers(true).all(templateId).map(normalizeRow);
    if (templateRows.length > 1) {
      // Privacy/description must never come from whichever
      // duplicate copy .get() returned first.
      console.error('[youtubeUploader] Upload ditolak: template_id '
        + templateId.toString() + ' cocok dengan '
        + templateRows.length + ' baris youtube_templates; '
        + 'perbaiki id duplikat itu manual agar privasi/deskripsi '
        + 'template lain tidak terpakai.');
      throw new Error('Template YouTube yang dipilih ambigu '
        + '(id duplikat). Perbaiki data template manual.');
    }
    template = templateRows[0] || null;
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
  if (!YOUTUBE_CATEGORY_IDS.has(categoryId)) {
    throw new Error('Kategori YouTube tidak valid: ' + categoryId);
  }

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
    if (!acc) {
      const exact = parseExactId(opts.accountId);
      const n = exact === null ? 0 : Number(db.prepare(
        'SELECT COUNT(*) AS c FROM youtube_accounts WHERE id IS ?')
        .safeIntegers(true).get(exact).c);
      if (n > 1) {
        throw new Error('Channel YouTube yang dipilih ambigu '
          + '(id duplikat). Perbaiki data koneksi manual.');
      }
      throw new Error('Channel YouTube yang dipilih tidak ditemukan.');
    }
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
    if (String(j.jobState.videoId) === String(displayId(videoId)) &&
        (j.jobState.status === 'pending' || j.jobState.status === 'uploading')) {
      throw new Error('Upload YouTube untuk video ini sudah berjalan.');
    }
  }
}

function launchJob({
  uploadId, video, filePath, totalBytes, meta, sessionUri, resumedFrom,
  identity = null, identityRow = null,
}) {
  const jobId = genJobId();
  const logStream = createLogStream(displayId(uploadId));
  const jobState = {
    jobId,
    // Display/JSON form: Number when safe, decimal string
    // when int64 — never a lossy Number (round 19).
    uploadId: displayId(uploadId),
    videoId: displayId(video.id),
    accountId: displayId(meta.accountId),
    channelId: meta.channelId,
    channelTitle: meta.channelTitle || null,
    title: meta.title,
    description: meta.description,
    tags: meta.tags,
    privacy: meta.privacy,
    categoryId: meta.categoryId,
    isAiContent: meta.isAiContent,
    templateId: meta.templateId ? displayId(meta.templateId) : null,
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
    // Exact row addressing for every status/progress UPDATE:
    // physical identity when the caller read the row with
    // one, else the exact BigInt id (id IS ?). A text/real/
    // duplicate id can therefore never update another row.
    uploadIdentity: identity && identityRow
      && identity.hasValues(identityRow) ? identity : null,
    uploadIdentityRow: identityRow,
    uploadIdExact: parseExactId(uploadId),
    accountIdExact: parseExactId(meta.accountId),
  };
  jobs.set(jobId, entry);
  safeLog(logStream,
    `\n=== ${new Date().toISOString()} ${sessionUri ? 'resuming' : 'starting'} upload job=${jobId} ` +
    `uploadId=${formatIdForLog(uploadId)} video=${formatIdForLog(video.id)} channel=${meta.channelTitle || meta.channelId} ` +
    `privacy=${meta.privacy} category=${meta.categoryId} ai=${meta.isAiContent ? 1 : 0} ` +
    `title="${meta.title}" bytes=${totalBytes}\n`);
  performUpload(entry).catch((err) => {
    safeLog(logStream, `\n=== unexpected error: ${err && err.message}\n`);
  });
  return { jobId, uploadId: jobState.uploadId };
}

// UPDATE exactly this job's upload row (see launchJob).
function updateUploadRow(entry, setSql, params = []) {
  if (entry.uploadIdentity) {
    return db.prepare('UPDATE youtube_uploads SET ' + setSql
      + ' WHERE ' + entry.uploadIdentity.whereSql())
      .run(...params, ...entry.uploadIdentity.values(entry.uploadIdentityRow));
  }
  return db.prepare('UPDATE youtube_uploads SET ' + setSql
    + ' WHERE id IS ?').run(...params, entry.uploadIdExact);
}

/**
 * Start a YouTube upload to the explicitly selected channel.
 * opts: { accountId, templateId, title, description, tags, privacy,
 *         categoryId, isAiContent } — undefined fields fall back to
 * the chosen template, then defaults. Privacy is sent exactly as chosen.
 */
function start(videoId, opts = {}) {
  const id = parseExactId(videoId);
  if (id === null) {
    console.error('[youtubeUploader] Upload ditolak: video_id '
      + formatIdForLog(videoId) + ' bukan integer eksak, jadi '
      + 'video yang dimaksud tidak bisa ditunjuk tanpa risiko '
      + 'mengupload video lain.');
    throw new Error('Video tidak ditemukan.');
  }
  const videoRows = db.prepare('SELECT * FROM videos WHERE id IS ?')
    .safeIntegers(true).all(id);
  if (videoRows.length !== 1) {
    if (videoRows.length > 1) {
      console.error('[youtubeUploader] Upload ditolak: video_id '
        + id.toString() + ' cocok dengan ' + videoRows.length
        + ' baris videos; perbaiki id duplikat itu manual agar '
        + 'tidak salah mengupload video lain.');
    }
    throw new Error('Video tidak ditemukan.');
  }
  const video = normalizeRow(videoRows[0]);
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
    .safeIntegers(true)
    .run(id, parseExactId(account.id), account.channel_id, resolved.title,
      resolved.description,
      resolved.tags.join(','), resolved.isAiContent ? 1 : 0,
      resolved.template ? parseExactId(resolved.template.id) : null,
      resolved.privacy, resolved.categoryId, totalBytes);

  return launchJob({
    uploadId: info.lastInsertRowid,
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
async function resumeRow(row, identity = null) {
  if (!row.resumable_session_enc) {
    throw new Error('Upload ini tidak punya sesi resumable tersimpan; mulai upload baru.');
  }
  if (row.status === 'done' || row.status === 'cancelled') {
    throw new Error('Upload ini sudah ' + row.status + ' dan tidak bisa dilanjutkan.');
  }
  const videoId = parseExactId(row.video_id);
  const videoRows = videoId === null ? []
    : db.prepare('SELECT * FROM videos WHERE id IS ?')
      .safeIntegers(true).all(videoId).map(normalizeRow);
  if (videoRows.length > 1) {
    // The stored session belongs to one specific file; a
    // duplicate video id must not resume with another copy's
    // file (round 20).
    console.error('[youtubeUploader] Resume upload id='
      + formatIdForLog(row.id) + ' ditolak: video_id '
      + videoId.toString() + ' cocok dengan ' + videoRows.length
      + ' baris videos; sesi upload dipertahankan dan tidak ada '
      + 'video lain yang diupload. Perbaiki id duplikat itu manual.');
    throw new Error('Video upload ini ambigu (id duplikat). '
      + 'Sesi upload dipertahankan.');
  }
  const video = videoRows[0] || null;
  if (!video) {
    console.error('[youtubeUploader] Resume upload id='
      + formatIdForLog(row.id) + ' gagal: video_id '
      + formatIdForLog(row.video_id) + ' bukan integer eksak '
      + 'atau videonya tidak ada; sesi upload dipertahankan '
      + 'dan tidak ada video lain yang diupload.');
    throw new Error('Video tidak ditemukan.');
  }
  const filePath = path.join(uploadDir, video.filename);
  if (!fs.existsSync(filePath)) throw new Error('File video tidak ada di disk.');
  const totalBytes = fs.statSync(filePath).size;
  if (totalBytes !== Number(row.total_bytes)) {
    throw new Error('File video berubah sejak upload dimulai; mulai upload baru agar tidak korup.');
  }
  const account = youtubeManager.getAccount(row.account_id);
  if (!account) {
    console.error('[youtubeUploader] Resume upload id='
      + formatIdForLog(row.id) + ' gagal: account_id '
      + formatIdForLog(row.account_id) + ' bukan integer eksak, '
      + 'ambigu (id duplikat), atau channel-nya sudah '
      + 'diputuskan; sesi upload dipertahankan.');
    throw new Error('Channel tujuan upload ini sudah diputuskan; mulai upload baru.');
  }
  const sessionUri = decryptSecret(row.resumable_session_enc);
  assertAllowedSessionUri(sessionUri);
  // Re-validate the account for real before resuming (explicit user
  // action / boot reconcile): a revoked token must surface now, not
  // as a mysterious mid-upload failure. Session row is kept on failure.
  const validation = await youtubeManager.validateAccount(account.id);
  if (!validation.ok) {
    throw new Error('Channel tujuan belum terverifikasi terhubung' +
      (validation.error ? ' (' + validation.error + ')' : '') +
      '; sesi upload dipertahankan, periksa halaman YouTube lalu coba lagi.');
  }
  assertNoActiveJob(video.id);
  if (identity && identity.hasValues(row)) {
    db.prepare("UPDATE youtube_uploads SET status='pending', "
      + 'last_error=NULL WHERE ' + identity.whereSql())
      .run(...identity.values(row));
  } else {
    db.prepare(`UPDATE youtube_uploads SET status='pending', last_error=NULL WHERE id IS ?`)
      .run(parseExactId(row.id));
  }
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
    sessionUri,
    resumedFrom: Number(row.bytes_sent) || 0,
    identity,
    identityRow: row,
  });
}

async function resume(uploadId) {
  // Round 19: a Number conversion turned id 9007199254740993
  // into ...992 and resumed (or errored) the wrong row while
  // the real one hung in 'uploading' forever. Parse exactly;
  // an id that cannot be named exactly is refused + logged.
  const id = parseExactId(uploadId);
  if (id === null) {
    console.error('[youtubeUploader] Resume ditolak: upload id '
      + formatIdForLog(uploadId) + ' bukan integer eksak '
      + '(sudah kehilangan presisi atau bukan angka), jadi '
      + 'baris yang dimaksud tidak bisa ditunjuk tanpa risiko '
      + 'melanjutkan upload lain.');
    throw new Error('Riwayat upload tidak ditemukan.');
  }
  const identity = resolveRowIdentity(db, 'youtube_uploads');
  const rows = db.prepare(
    'SELECT ' + (identity ? identity.selectSql() + ', ' : '')
    + '* FROM youtube_uploads WHERE id IS ?')
    .safeIntegers(true).all(id);
  if (!rows.length) throw new Error('Riwayat upload tidak ditemukan.');
  if (rows.length > 1) {
    console.error('[youtubeUploader] Resume ditolak: upload id '
      + id.toString() + ' cocok dengan ' + rows.length
      + ' baris youtube_uploads; perbaiki id duplikat itu '
      + 'manual agar tidak melanjutkan upload yang salah.');
    throw new Error('Riwayat upload tidak ditemukan.');
  }
  return resumeRow(normalizeRow(rows[0]), identity);
}

function persistProgress(entry) {
  try {
    updateUploadRow(entry, 'bytes_sent=?, percent=?',
      [entry.jobState.bytesSent, entry.jobState.percent]);
  } catch (_) {}
}

function setConfirmedOffset(entry, offset) {
  const { jobState } = entry;
  jobState.bytesSent = Math.min(offset, jobState.totalBytes);
  jobState.percent = jobState.totalBytes
    ? Math.min(100, Math.floor((jobState.bytesSent / jobState.totalBytes) * 100))
    : 0;
  persistProgress(entry);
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
  const resp = await fetchWithTimeout(entry, SESSION_ENDPOINT, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + entry.accessToken,
      'Content-Type': 'application/json; charset=UTF-8',
      'X-Upload-Content-Length': String(jobState.totalBytes),
      'X-Upload-Content-Type': mime,
    },
    body: JSON.stringify(metadata),
  }, sessionTimeoutMs(), consumeResponse);
  if (resp.status !== 200) {
    throw mapApiError(resp.status, resp.bodyText);
  }
  const location = resp.location;
  if (!location) throw new Error('YouTube tidak mengembalikan session URI resumable.');
  assertAllowedSessionUri(location);
  entry.sessionUri = location;
  try {
    updateUploadRow(entry, 'resumable_session_enc=?',
      [encryptSecret(location)]);
  } catch (_) {}
  safeLog(entry.logStream, `=== resumable session created (URI not logged)\n`);
}

/** Query session state: returns {done, video} or {offset}. */
async function querySessionOnce(entry) {
  const { jobState } = entry;
  assertAllowedSessionUri(entry.sessionUri);
  const resp = await fetchWithTimeout(entry, entry.sessionUri, {
    method: 'PUT',
    headers: {
      Authorization: 'Bearer ' + entry.accessToken,
      'Content-Length': '0',
      'Content-Range': `bytes */${jobState.totalBytes}`,
    },
  }, sessionTimeoutMs(), consumeResponse);
  if (resp.status === 200 || resp.status === 201) {
    return { done: true, video: JSON.parse(resp.bodyText || '{}') };
  }
  if (resp.status === 308) {
    const offset = parseRangeHeader(resp.range);
    return { done: false, offset: offset === null ? 0 : offset };
  }
  throw mapApiError(resp.status, resp.bodyText);
}

async function querySession(entry) {
  // Offset query is idempotent: transient 429/5xx/network/timeout
  // retries with backoff instead of killing the upload.
  return withTransientRetry(entry, 'query offset sesi', () => querySessionOnce(entry));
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
  assertAllowedSessionUri(entry.sessionUri);
  const resp = await fetchWithTimeout(entry, entry.sessionUri, {
    method: 'PUT',
    headers: {
      Authorization: 'Bearer ' + entry.accessToken,
      'Content-Type': mime,
      'Content-Length': String(length),
      'Content-Range': `bytes ${offset}-${offset + length - 1}/${jobState.totalBytes}`,
    },
    body: buffer,
  }, timeoutForChunkBytes(length), consumeResponse);
  if (resp.status === 200 || resp.status === 201) {
    return { done: true, video: JSON.parse(resp.bodyText || '{}') };
  }
  if (resp.status === 308) {
    const next = parseRangeHeader(resp.range);
    // No Range on a 308 means YouTube confirmed nothing new; ask the
    // session for the authoritative offset instead of guessing.
    if (next === null) return querySession(entry);
    return { done: false, offset: next };
  }
  throw mapApiError(resp.status, resp.bodyText);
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
  updateUploadRow(entry, `status='done', youtube_video_id=?, percent=100,
    bytes_sent=total_bytes, last_error=?, resumable_session_enc=NULL,
    finished_at=CURRENT_TIMESTAMP`, [ytId, jobState.warning]);
  safeLog(entry.logStream,
    `\n=== ${new Date().toISOString()} upload done youtube_id=${ytId} privacy=${appliedPrivacy || jobState.privacy}` +
    (jobState.warning ? ` warning="${jobState.warning}"` : '') + '\n');
}

async function performUpload(entry) {
  const { jobState } = entry;
  jobState.status = 'uploading';
  try {
    updateUploadRow(entry, `status='uploading'`);
  } catch (_) {}

  let failures = 0;
  // High-water mark: the furthest offset YouTube has ever confirmed
  // in this session. The failure counter resets ONLY when a newly
  // confirmed offset exceeds it. An offset that regresses and later
  // climbs back to the same peak is zero net progress; resetting
  // there let an oscillating offset (8 -> 4 -> 8 -> 4 ...) loop
  // forever with hundreds of PUTs and no net progress.
  let highWaterOffset = 0;
  let refreshedOnce = false;
  try {
    entry.accessToken = await youtubeManager.getAccessToken(entry.accountIdExact, tokenOpts(entry));
    let offset = 0;
    // A cached access token can be revoked while the refresh token is
    // still good: on a first 401, force one refresh and retry the
    // (byte-free) session step. Quota/other errors are not retried.
    const initialStep = async (fn) => {
      try { return await fn(); } catch (err) {
        if (!err || err.status !== 401) throw err;
        entry.accessToken = await youtubeManager.getAccessToken(
          entry.accountIdExact, tokenOpts(entry, { forceRefresh: true }));
        refreshedOnce = true;
        return fn();
      }
    };
    if (!entry.sessionUri) {
      // Transient create failures retry with backoff (a lost response
      // may orphan an empty session at Google, which simply expires);
      // quota/auth still fail immediately, 401 refreshes once above.
      await initialStep(() => withTransientRetry(entry, 'buat sesi resumable', () => createSession(entry)));
    } else {
      // Resuming a stored session: ask YouTube what it already has.
      const state = await initialStep(() => querySession(entry));
      if (state.done) { finishDone(entry, state.video); return; }
      offset = state.offset;
      highWaterOffset = offset;
      setConfirmedOffset(entry, offset);
      safeLog(entry.logStream, `=== resumed session at confirmed offset ${offset}/${jobState.totalBytes}\n`);
    }

    while (offset < jobState.totalBytes) {
      if (entry.abortController.signal.aborted) throw abortError();
      try {
        const result = await putChunk(entry, offset);
        if (result.done) { finishDone(entry, result.video); return; }
        if (result.offset > highWaterOffset) {
          highWaterOffset = result.offset;
          failures = 0;
        } else {
          // 308 at/below the high-water mark (stall OR regression
          // that merely climbs back to the old peak) is a failure:
          // it must not reset the counter or loop forever.
          failures += 1;
          if (failures > maxConsecutiveFailures()) {
            throw new Error('Upload tidak maju: YouTube tidak mengonfirmasi byte baru melewati offset tertinggi sebelumnya. Sesi tersimpan; coba lanjutkan nanti.');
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
        // Do not decide death yet: a slow-but-legit chunk can time
        // out after YouTube already kept its bytes. Query the
        // authoritative offset first; only if it exceeds the
        // session high-water mark is that net progress and the
        // consecutive-failure counter resets — otherwise repeated
        // timeouts with steady progress would kill a healthy upload,
        // while an offset oscillating back to its old peak (zero
        // net progress) must keep counting toward the limit.
        const offsetBeforeChunk = offset;
        failures += 1;
        await sleep(Math.min(1000 * 2 ** (Math.min(failures, maxConsecutiveFailures() + 1) - 1), 30000),
          entry.abortController.signal);
        if (status === 401 && !refreshedOnce) {
          refreshedOnce = true;
          entry.accessToken = await youtubeManager.getAccessToken(entry.accountIdExact, tokenOpts(entry, { forceRefresh: true }));
        }
        // Authoritative resume point after any interruption.
        const state = await querySession(entry);
        if (state.done) { finishDone(entry, state.video); return; }
        offset = state.offset;
        setConfirmedOffset(entry, offset);
        if (offset > highWaterOffset) {
          highWaterOffset = offset;
          failures = 0;
        }
        safeLog(entry.logStream,
          `=== chunk at offset ${offsetBeforeChunk} interrupted (${err && err.message}); ` +
          `resume confirmed offset ${offset}/${jobState.totalBytes}` +
          (failures === 0
            ? ' (offset melewati puncak sebelumnya, counter kegagalan direset)\n'
            : `; retry ${failures}/${maxConsecutiveFailures()}\n`));
        if (failures > maxConsecutiveFailures()) throw err;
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
      if (entry.sessionUri && entry.accessToken && isAllowedSessionUri(entry.sessionUri)) {
        try {
          await fetchImpl()(entry.sessionUri, {
            method: 'DELETE',
            redirect: 'manual',
            headers: { Authorization: 'Bearer ' + entry.accessToken },
            signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout
              ? AbortSignal.timeout(10000) : undefined,
          });
        } catch (_) { /* local cancel already recorded */ }
      }
      try {
        updateUploadRow(entry, `status='cancelled', last_error='Dibatalkan user',
          resumable_session_enc=NULL, finished_at=CURRENT_TIMESTAMP`);
      } catch (_) {}
      safeLog(entry.logStream, `\n=== ${new Date().toISOString()} upload cancelled\n`);
    } else {
      jobState.status = 'error';
      jobState.error = (err && err.message) || String(err);
      const sessionExpired = err && err.code === 'YOUTUBE_SESSION_EXPIRED';
      try {
        updateUploadRow(entry, `status='error', last_error=?,
          resumable_session_enc=${sessionExpired ? 'NULL' : 'resumable_session_enc'},
          finished_at=CURRENT_TIMESTAMP`, [jobState.error]);
      } catch (_) {}
      safeLog(entry.logStream, `\n=== ${new Date().toISOString()} upload error: ${jobState.error}\n`);
      if (err && err.code === 'YOUTUBE_AUTH_ERROR') {
        // Reflect the dead token in the panel instead of "connected".
        youtubeManager.validateAccount(entry.accountIdExact).catch(() => {});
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
  // JSON-safe exact ids: unsafe int64 becomes a decimal
  // string, never a lossy Number or a BigInt.
  for (const key of Object.keys(rest)) {
    if (typeof rest[key] === 'bigint' || Buffer.isBuffer(rest[key])) {
      rest[key] = displayId(rest[key]);
    }
  }
  return { ...rest, has_resumable_session: !!resumable_session_enc };
}

function getLatestUploadForVideo(videoId) {
  // Chronologically latest row wins. Prioritising an old 'done' hid a
  // newer failed-but-resumable upload (no "Lanjutkan" button, error
  // invisible) behind stale success history.
  // Round 20: a tie at the maximum id (duplicate rows) or a row
  // whose id is not an exact integer makes "latest" unprovable —
  // return null + log once instead of the first copy as truth.
  const id = parseExactId(videoId);
  if (id === null) return null;
  const rows = db.prepare(
    'SELECT * FROM youtube_uploads WHERE video_id IS ?')
    .safeIntegers(true).all(id);
  if (!rows.length) return null;
  let maxId = null;
  let winners = [];
  let unorderable = 0;
  for (const row of rows) {
    const exact = parseExactId(row.id);
    if (exact === null) { unorderable++; continue; }
    if (maxId === null || exact > maxId) {
      maxId = exact; winners = [row];
    } else if (exact === maxId) winners.push(row);
  }
  if (unorderable > 0 || winners.length !== 1) {
    logOnce('latest-upload-ambig:' + id.toString() + ':'
      + rows.length + ':' + unorderable + ':' + winners.length,
      '[youtubeUploader] Upload terbaru video_id ' + id.toString()
      + ' tidak bisa ditentukan: ' + rows.length + ' baris upload, '
      + unorderable + ' dengan id bukan integer eksak, '
      + winners.length + ' baris berbagi id terbesar; status '
      + 'upload video itu tidak ditampilkan agar tidak menebak '
      + 'baris lain. Perbaiki id duplikat/rusak itu manual.');
    return null;
  }
  return sanitizeRow(winners[0]);
}

function getUpload(uploadId) {
  const id = parseExactId(uploadId);
  if (id === null) return null;
  const rows = db.prepare(
    'SELECT * FROM youtube_uploads WHERE id IS ?')
    .safeIntegers(true).all(id);
  if (rows.length > 1) {
    logOnce('dup-upload:' + id.toString() + ':' + rows.length,
      '[youtubeUploader] upload id ' + id.toString() + ' cocok '
      + 'dengan ' + rows.length + ' baris youtube_uploads; '
      + 'statusnya tidak ditampilkan agar tidak menebak baris '
      + 'lain. Perbaiki id duplikat itu manual.');
    return null;
  }
  return sanitizeRow(rows[0] || null);
}

/**
 * On boot, uploads that were mid-flight resume their stored session
 * (querying YouTube for the confirmed offset first). Rows without a
 * session cannot resume and are marked error honestly.
 */
function reconcileOnBoot({ autoResume = true } = {}) {
  let rows = [];
  // Round 18: mark ONE physical row (rowid/PK identity).
  // UPDATE WHERE id=? also errored a healthy upload sharing a
  // duplicate id, never matched a NULL id, and a lossy int64
  // id matched nothing. safeIntegers keeps the logged id exact.
  const identity = resolveRowIdentity(db, 'youtube_uploads');
  try {
    rows = db.prepare(
      'SELECT ' + (identity ? identity.selectSql() + ', ' : '')
      + `* FROM youtube_uploads WHERE status IN ('pending', 'uploading')`
    ).safeIntegers(true).all();
  } catch (err) {
    console.error('[youtubeUploader] Pemeriksaan upload terputus saat '
      + 'boot gagal: ' + (err && err.message ? err.message : String(err))
      + '. Upload yang terputus bisa tetap terlihat berjalan.');
    return;
  }
  // Round 17: verify each status UPDATE landed (RAISE(IGNORE)
  // trigger = silent no-op, upload looks running forever).
  const markError = (row, message) => {
    if (!identity || !identity.isUnique(db, row)) {
      console.error('[youtubeUploader] Upload terputus id='
        + String(row.id) + ' tidak ditandai error: baris tidak bisa '
        + 'ditunjuk satu per satu dengan aman (tabel youtube_uploads '
        + 'tidak punya rowid/primary key yang bisa dipakai atau '
        + 'id-nya tidak unik), jadi statusnya dibiarkan apa adanya '
        + 'sampai skema diperbaiki manual.');
      return;
    }
    try {
      db.prepare("UPDATE youtube_uploads SET status='error', last_error=? WHERE "
        + identity.whereSql())
        .run(message, ...identity.values(row));
      const left = db.prepare('SELECT COUNT(*) AS c FROM youtube_uploads '
        + 'WHERE ' + identity.whereSql()
        + " AND status IN ('pending', 'uploading')")
        .get(...identity.values(row)).c;
      if (left > 0) {
        console.error('[youtubeUploader] Penandaan error upload id='
          + String(row.id) + ' tidak tuntas: statusnya masih '
          + 'pending/uploading sesudah UPDATE (UPDATE mungkin '
          + 'diabaikan trigger RAISE(IGNORE); penyebab pastinya '
          + 'tidak terbukti dari sini) padahal tidak ada upload '
          + 'berjalan.');
      }
    } catch (err) {
      console.error('[youtubeUploader] Penandaan error upload id='
        + String(row.id) + ' gagal: '
        + (err && err.message ? err.message : String(err)));
    }
  };
  for (const row of rows) {
    if (autoResume && row.resumable_session_enc) {
      resumeRow(row, identity).catch((err) => {
        markError(row,
          'Upload terputus restart dan gagal dilanjutkan: ' + err.message);
      });
      continue;
    }
    markError(row,
      'Upload terputus restart server sebelum sesi resumable terbentuk. Mulai upload baru.');
  }
}

function tailLog(uploadId, lines = 100) {
  const id = parseExactId(uploadId);
  if (id === null) return '';
  const logPath = path.join(logsDir, `youtube-upload-${id.toString()}.log`);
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
  getUpload,
  reconcileOnBoot,
  tailLog,
  _setDepsForTest,
  _mapApiError: mapApiError,
  _parseRangeHeader: parseRangeHeader,
  _resolveOptions: resolveOptions,
  _isAllowedSessionUri: isAllowedSessionUri,
  _timeoutForChunkBytes: timeoutForChunkBytes,
  _isTransientError: isTransientError,
};
