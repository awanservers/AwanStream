// YouTube account manager — OAuth2 flow + token storage + validation.
//
// Multi-channel model: every connected channel is its own row. Callers
// that act on a channel (upload, disconnect) must name the account id;
// nothing silently falls back to "the last connected channel" except
// the legacy no-id status summary, and even that only reports
// `connected` for an account whose token was validated against the
// YouTube API (channels.list mine=true, channel_id match). A bare DB
// row is never proof of a live connection.
const { google } = require('googleapis');
const { db } = require('./db');
const { encryptSecret, decryptSecret } = require('./secretBox');
const {
  parseExactId, displayId, normalizeRow, formatIdForLog,
} = require('./exactId');
const { resolveRowIdentity } = require('./rowIdentity');
const youtubeCredentials = require('./youtubeCredentials');
const { invalidateNotifications } = require('./notifications');

// OAuth2 scopes — minimum needed for upload & live streaming.
// youtube.force-ssl is required by the Live Streaming API
// (liveBroadcasts/liveStreams insert/bind/transition, thumbnails.set
// on a broadcast); upload+readonly alone cannot create a live event.
// Channels linked before fase 2 lack it and must re-link (the stored
// scope column is the detection source — see hasLiveScope).
const LIVE_SCOPE = 'https://www.googleapis.com/auth/youtube.force-ssl';
const SCOPES = [
  'https://www.googleapis.com/auth/youtube.upload',
  'https://www.googleapis.com/auth/youtube.readonly',
  LIVE_SCOPE,
];

function hasLiveScope(scope) {
  if (!scope) return false;
  const parts = Array.isArray(scope) ? scope : String(scope).split(/\s+/);
  return parts.includes(LIVE_SCOPE);
}

// How long a validation result is trusted before re-checking. The TTL
// applies to EVERY state (valid, invalid, unknown): a channel whose
// token is dead or whose validation just timed out must not be
// re-validated on every page load — that held unrelated pages hostage
// to one API timeout per channel, repeatedly. Forced re-validation
// happens only via explicit action (YouTube page button/upload/resume).
const VALIDATION_TTL_MS = 10 * 60 * 1000;

// Round 20: duplicate-id lookups refuse + log once per state
// instead of guessing a row (getAccount is called in loops, so
// an unguarded log would spam every page load).
const loggedOnce = new Set();
function logOnce(key, message) {
  if (loggedOnce.has(key)) return;
  if (loggedOnce.size > 10000) loggedOnce.clear();
  loggedOnce.add(key);
  console.error(message);
}

// Test seam (same pattern as downloader._setDownloadFileToDirForTest):
// scripts/test-youtube-major.js injects a fake googleapis surface so no
// real account/token is ever needed.
let googleImpl = google;
function _setGoogleForTest(fake) {
  googleImpl = fake || google;
}

function buildOAuthClient() {
  // Read the effective credentials fresh on every use (panel form
  // first, .env fallback — see src/youtubeCredentials.js) so saving
  // or deleting credentials in the panel applies immediately,
  // without a restart, to connect/callback/validation/upload/live.
  const creds = youtubeCredentials.getEffectiveCredentials();
  if (!creds) {
    throw new Error(
      'Kredensial OAuth YouTube belum diset. Isi form kredensial di '
      + 'halaman YouTube panel, atau set YOUTUBE_CLIENT_ID, '
      + 'YOUTUBE_CLIENT_SECRET, YOUTUBE_REDIRECT_URI di .env. '
      + 'Lihat docs/youtube-setup.md.'
    );
  }
  return new googleImpl.auth.OAuth2(
    creds.clientId, creds.clientSecret, creds.redirectUri);
}

function isConfigured() {
  return !!youtubeCredentials.getEffectiveCredentials();
}

function getAuthUrl(state) {
  const oauth2 = buildOAuthClient();
  return oauth2.generateAuthUrl({
    access_type: 'offline',
    scope: SCOPES,
    prompt: 'consent',
    include_granted_scopes: true,
    // Anti-CSRF: caller stores this random value in the session and
    // verifies it on callback before exchanging the code.
    state,
  });
}

// Extract a safe, token-free error label from a Google API error.
function apiErrorLabel(err) {
  if (!err) return 'unknown error';
  const data = err.response && err.response.data;
  const apiErr = data && data.error;
  if (apiErr) {
    const reason = apiErr.errors && apiErr.errors[0] && apiErr.errors[0].reason;
    const msg = typeof apiErr === 'string' ? apiErr : (apiErr.message || '');
    return [reason, msg].filter(Boolean).join(': ') || 'YouTube API error';
  }
  if (typeof err.message === 'string' && err.message) return err.message.slice(0, 300);
  return String(err).slice(0, 300);
}

function isTokenDeadError(err) {
  const label = apiErrorLabel(err).toLowerCase();
  const status = err && (err.code || (err.response && err.response.status));
  return /invalid_grant|invalid_token|token.*(revoked|expired)|unauthorized/.test(label)
    || status === 401;
}

// Penjaga koneksi: bedakan mati beneran dari gangguan sesaat.
// Mati = token dicabut/kedaluwarsa (invalid_grant/invalid_token),
// kredensial OAuth berubah sehingga token tidak lagi diterima
// (invalid_client/unauthorized_client — koneksi tidak akan jalan
// sampai kredensial diperbaiki / channel ditautkan ulang), atau
// 401. Sesaat = jaringan/timeout, 429, 5xx, kuota/rate-limit:
// TIDAK menandai mati dan tidak alarm; siklus berikut coba lagi.
// Default-nya sesaat: error tak dikenal tidak boleh jadi alarm palsu.
//
// Sengaja terpisah dari isTokenDeadError: untuk revoke/disconnect,
// invalid_client BUKAN bukti token mati (secret salah bisa gagal
// revoke padahal token masih hidup), jadi baris harus dipertahankan.
function classifyConnectionError(err) {
  const label = apiErrorLabel(err).toLowerCase();
  const status = Number(err && (err.code || (err.response && err.response.status))) || 0;
  if (/quota|rate_?limit|dailylimit|userratelimit/.test(label)) return 'transient';
  if (status === 429 || status >= 500) return 'transient';
  if (/invalid_grant|invalid_token|invalid_client|unauthorized_client|token.*(revoked|expired)/.test(label)) {
    return 'dead';
  }
  if (status === 401 || /unauthorized/.test(label)) return 'dead';
  return 'transient';
}

// Alasan ringkas persisten untuk UI/lonceng: kalimat buatan aplikasi,
// tidak pernah label mentah API (yang bisa menggemakan detail
// kredensial) dan tidak pernah secret.
function connectionDeadReason(err) {
  const label = apiErrorLabel(err).toLowerCase();
  if (/invalid_client|unauthorized_client/.test(label)) {
    return 'Kredensial OAuth berubah/tidak cocok — periksa kredensial, lalu tautkan ulang';
  }
  if (/invalid_grant/.test(label)) {
    return 'Token dicabut atau kedaluwarsa — tautkan ulang channel ini';
  }
  return 'Token ditolak Google — tautkan ulang channel ini';
}

// Every googleapis call outside the upload path gets a bounded
// timeout: googleapis has none of its own here, so a hung revoke /
// token exchange would otherwise hang disconnect (all channels!),
// the OAuth callback, or exchange cleanup forever.
const GOOGLE_CALL_TIMEOUT_MS = 30 * 1000;
let googleCallTimeoutMsForTest = null;
function _setGoogleCallTimeoutForTest(ms) {
  googleCallTimeoutMsForTest = ms || null;
}
async function withGoogleTimeout(work, label) {
  const limit = googleCallTimeoutMsForTest || GOOGLE_CALL_TIMEOUT_MS;
  let rejectRace;
  const racePromise = new Promise((_, reject) => { rejectRace = reject; });
  racePromise.catch(() => {});
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; rejectRace(new Error(label + ' timeout')); }, limit);
  // No unref: cleared when the race settles.
  try {
    const promise = Promise.resolve(work);
    promise.catch(() => { /* losing side of the race */ });
    return await Promise.race([promise, racePromise]);
  } catch (err) {
    if (timedOut) {
      const e = new Error(label + ' timeout sesudah ' + Math.round(limit / 1000) +
        ' detik; periksa koneksi lalu coba lagi.');
      e.code = 'YOUTUBE_GOOGLE_TIMEOUT';
      throw e;
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchOwnChannel(oauth2) {
  const youtube = googleImpl.youtube({ version: 'v3', auth: oauth2 });
  const call = youtube.channels.list({
    part: ['id', 'snippet', 'statistics'],
    mine: true,
  });
  // A hung validation must not hang the panel page that triggered it.
  const resp = await Promise.race([
    call,
    new Promise((_, reject) => {
      setTimeout(() => reject(new Error('validasi YouTube timeout')), 8000);
    }),
  ]);
  const channel = resp && resp.data && resp.data.items && resp.data.items[0];
  return channel || null;
}

function channelFields(channel) {
  const snippet = channel.snippet || {};
  const stats = channel.statistics || {};
  let thumbnailUrl = null;
  if (snippet.thumbnails) {
    thumbnailUrl = snippet.thumbnails.medium
      ? snippet.thumbnails.medium.url
      : (snippet.thumbnails.default ? snippet.thumbnails.default.url : null);
  }
  return {
    channelId: channel.id,
    channelTitle: snippet.title || null,
    customUrl: snippet.customUrl || null,
    thumbnailUrl,
    // hiddenSubscriberCount: the channel hides its subscriber count;
    // the API then reports 0, which is NOT a real zero. Keep the flag
    // so the UI can say "disembunyikan" instead of a misleading 0.
    hiddenSubscriberCount: stats.hiddenSubscriberCount === true
      || stats.hiddenSubscriberCount === 'true' || stats.hiddenSubscriberCount === 1,
    subscriberCount: Number(stats.subscriberCount || 0),
    videoCount: Number(stats.videoCount || 0),
    viewCount: Number(stats.viewCount || 0),
  };
}

// True when this exact token is already stored on some account row:
// then it is tracked (disconnect can revoke it), not an orphan, and a
// background cleanup must not revoke a live connection out from under
// the panel (e.g. the user retried connect and Google reissued the
// same refresh token before the background revoke fired).
function tokenIsStored(token) {
  try {
    const rows = db.prepare(
      'SELECT access_token, refresh_token FROM youtube_accounts').all();
    return rows.some((row) =>
      (row.refresh_token && decryptSecret(row.refresh_token) === token)
      || (row.access_token && decryptSecret(row.access_token) === token));
  } catch (_) {
    return false; // cannot prove it is tracked: revoke (security first)
  }
}

// Cleanup revoke for a just-issued token that will NOT be stored
// (exchange failed / getToken resolved after its timeout). The first
// attempt is awaited but timeout-bounded so the caller never hangs.
// If that attempt fails — immediately, or late after the timeout when
// the server finally answers with an error — retry in the background
// with bounded attempts/backoff instead of silently abandoning a live
// token with no row to revoke it from later. Honest limit: if the
// revoke request never settles at all, every bounded retry fails, or
// the process restarts before a background retry fires, the token can
// remain alive at Google; the user can still revoke it manually at
// myaccount.google.com/permissions. (Disconnect is different: a failed
// revoke there keeps the row, so the token stays revocable in-panel.)
const REVOKE_BACKGROUND_RETRIES = 3;
function scheduleBackgroundRevokeRetry(oauth2, token, attempt) {
  if (attempt > REVOKE_BACKGROUND_RETRIES) return;
  const delay = googleCallTimeoutMsForTest
    ? googleCallTimeoutMsForTest
    : Math.min(5000 * 3 ** (attempt - 1), 45000);
  // Deliberately ref'd (bounded attempts, finite delay): an unref'd
  // timer could be dropped when the process is otherwise idle, which
  // is exactly the abandoned-token outcome this retry exists to avoid.
  setTimeout(() => {
    revokeQuietly(oauth2, token, attempt).catch(() => {});
  }, delay);
}
async function revokeQuietly(oauth2, token, attempt = 0) {
  if (!token) return;
  if (tokenIsStored(token)) return;
  let promise;
  try {
    promise = Promise.resolve(oauth2.revokeToken(token));
  } catch (err) {
    if (!isTokenDeadError(err)) {
      scheduleBackgroundRevokeRetry(oauth2, token, attempt + 1);
    }
    return;
  }
  try {
    await withGoogleTimeout(promise, 'Pencabutan token YouTube');
  } catch (err) {
    if (err && err.code === 'YOUTUBE_GOOGLE_TIMEOUT') {
      // Outcome unknown yet: if the server later confirms the revoke,
      // done; if it later fails, the token is still alive and no row
      // tracks it — retry in the background then.
      promise.then(() => {}, (lateErr) => {
        if (!isTokenDeadError(lateErr)) {
          scheduleBackgroundRevokeRetry(oauth2, token, attempt + 1);
        }
      });
    } else if (!isTokenDeadError(err)) {
      scheduleBackgroundRevokeRetry(oauth2, token, attempt + 1);
    }
  }
}

/**
 * Exchange authorization code for tokens, fetch the channel, and only
 * then persist. If the channel cannot be fetched/identified, NO row is
 * written (no ghost account) and the just-issued token is revoked so
 * it does not live on outside the panel's control.
 */
async function exchangeCodeAndStore(code) {
  const oauth2 = buildOAuthClient();
  const getTokenPromise = Promise.resolve(oauth2.getToken(code));
  let tokens;
  try {
    ({ tokens } = await withGoogleTimeout(
      getTokenPromise, 'Penukaran kode OAuth YouTube'));
  } catch (err) {
    if (err && err.code === 'YOUTUBE_GOOGLE_TIMEOUT') {
      // The exchange is reported failed and no row is written, but
      // Google may still issue the token after our timeout. If the
      // promise eventually resolves, revoke that token in the
      // background instead of leaving a live refresh token that no
      // row tracks. (If it rejects, no token was issued to us.)
      getTokenPromise.then((late) => {
        const lateTokens = late && late.tokens;
        const lateToken = lateTokens
          && (lateTokens.refresh_token || lateTokens.access_token);
        if (lateToken) return revokeQuietly(oauth2, lateToken);
        return null;
      }, () => {});
    }
    throw err;
  }
  if (!tokens || !tokens.access_token) {
    if (tokens && tokens.refresh_token) {
      await revokeQuietly(oauth2, tokens.refresh_token);
    }
    throw new Error('Google tidak mengembalikan access token. Coba hubungkan ulang.');
  }
  oauth2.setCredentials(tokens);

  let channel = null;
  try {
    channel = await fetchOwnChannel(oauth2);
  } catch (err) {
    await revokeQuietly(oauth2, tokens.refresh_token || tokens.access_token);
    throw new Error(
      'Token diterima tapi channel YouTube gagal diambil (' + apiErrorLabel(err) +
      '). Koneksi tidak disimpan; coba hubungkan ulang.'
    );
  }
  if (!channel || !channel.id) {
    await revokeQuietly(oauth2, tokens.refresh_token || tokens.access_token);
    throw new Error(
      'Akun Google ini tidak punya channel YouTube yang bisa diidentifikasi. ' +
      'Koneksi tidak disimpan.'
    );
  }

  const f = channelFields(channel);
  let existing;
  let existingIdentity = null;
  try {
    existingIdentity = resolveRowIdentity(db, 'youtube_accounts');
    // channel_id is case-sensitive: a legacy COLLATE NOCASE
    // column must not match a case-variant channel, and
    // duplicate channel rows must not be guessed between —
    // the new token would land on the wrong account row.
    const existingRows = db.prepare(
      'SELECT ' + (existingIdentity ? existingIdentity.selectSql() + ', ' : '')
      + "* FROM youtube_accounts WHERE typeof(channel_id) = 'text' "
      + 'AND CAST(channel_id AS BLOB) = CAST(? AS BLOB)')
      .safeIntegers(true).all(f.channelId).map(normalizeRow);
    if (existingRows.length > 1) {
      await revokeQuietly(oauth2, tokens.refresh_token || tokens.access_token);
      console.error('[youtube] Koneksi ditolak: channel_id cocok '
        + 'dengan ' + existingRows.length + ' baris youtube_accounts; '
        + 'token baru dicabut dan tidak ada baris yang ditimpa. '
        + 'Perbaiki channel duplikat itu manual.');
      throw new Error('Channel ini cocok dengan beberapa baris '
        + 'koneksi tersimpan (duplikat). Perbaiki data koneksi '
        + 'manual, lalu hubungkan ulang.');
    }
    existing = existingRows[0] || null;
  } catch (err) {
    await revokeQuietly(oauth2, tokens.refresh_token || tokens.access_token);
    throw new Error('Koneksi YouTube gagal disimpan (' + apiErrorLabel(err) +
      '); token baru dicabut. Coba hubungkan ulang.');
  }

  const existingRefreshUsable = !!(existing && existing.refresh_token
    && decryptSecret(existing.refresh_token));
  if (!tokens.refresh_token && !existingRefreshUsable) {
    await revokeQuietly(oauth2, tokens.access_token);
    throw new Error(
      'Google tidak memberikan refresh token, jadi koneksi tidak bisa dipertahankan. ' +
      'Putuskan akses AwanStream di myaccount.google.com/permissions lalu hubungkan ulang.'
    );
  }

  const scope = Array.isArray(tokens.scope) ? tokens.scope.join(' ') : (tokens.scope || SCOPES.join(' '));
  try {
  if (existing) {
    db.prepare(`UPDATE youtube_accounts SET
      channel_title=?, access_token=?,
      refresh_token=COALESCE(?, refresh_token),
      token_type=?, scope=?, expiry_date=?, thumbnail_url=?, subscriber_count=?,
      video_count=?, view_count=?, custom_url=?, hidden_subscriber_count=?,
      validation_state='valid', last_validated_at=CURRENT_TIMESTAMP, validation_error=NULL,
      updated_at=CURRENT_TIMESTAMP
      WHERE ` + (existingIdentity && existingIdentity.hasValues(existing)
        ? existingIdentity.whereSql() : 'id IS ?')).run(
      f.channelTitle,
      encryptSecret(tokens.access_token) || null,
      encryptSecret(tokens.refresh_token) || null,
      tokens.token_type || 'Bearer',
      scope,
      tokens.expiry_date || null,
      f.thumbnailUrl,
      f.subscriberCount,
      f.videoCount,
      f.viewCount,
      f.customUrl,
      f.hiddenSubscriberCount ? 1 : 0,
      ...(existingIdentity && existingIdentity.hasValues(existing)
        ? existingIdentity.values(existing)
        : [parseExactId(existing.id)])
    );
    // Tautan ulang yang berhasil membersihkan status mati penjaga
    // (lonceng hilang) — channel baru saja terbukti hidup.
    markConnection(existing, 'ok', null);
    return { accountId: displayId(existing.id), channelId: f.channelId, channelTitle: f.channelTitle };
  }

  const info = db.prepare(`INSERT INTO youtube_accounts
    (channel_id, channel_title, access_token, refresh_token, token_type, scope, expiry_date,
     thumbnail_url, subscriber_count, video_count, view_count, custom_url, hidden_subscriber_count,
     validation_state, last_validated_at, validation_error)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'valid', CURRENT_TIMESTAMP, NULL)`)
    .safeIntegers(true).run(
    f.channelId,
    f.channelTitle,
    encryptSecret(tokens.access_token) || null,
    encryptSecret(tokens.refresh_token) || null,
    tokens.token_type || 'Bearer',
    scope,
    tokens.expiry_date || null,
    f.thumbnailUrl,
    f.subscriberCount,
    f.videoCount,
    f.viewCount,
    f.customUrl,
    f.hiddenSubscriberCount ? 1 : 0
  );
  markConnection(info.lastInsertRowid, 'ok', null);
  return { accountId: displayId(info.lastInsertRowid), channelId: f.channelId, channelTitle: f.channelTitle };
  } catch (err) {
    // The just-issued token must not live on outside the panel's
    // control when persisting it failed.
    await revokeQuietly(oauth2, tokens.refresh_token || tokens.access_token);
    throw new Error('Koneksi YouTube gagal disimpan (' + apiErrorLabel(err) +
      '); token baru dicabut. Coba hubungkan ulang.');
  }
}

/** All connected-channel rows, safe fields only (never tokens). */
function getAccounts() {
  try {
    const rows = db.prepare(`SELECT id, channel_id, channel_title, token_type, scope, expiry_date,
      thumbnail_url, subscriber_count, video_count, view_count, custom_url,
      hidden_subscriber_count,
      validation_state, last_validated_at, validation_error,
      connection_state, connection_checked_at, connection_error,
      created_at, updated_at,
      refresh_token
      FROM youtube_accounts ORDER BY id DESC`).safeIntegers(true).all();
    // `verified` is the single label/choice criterion everywhere
    // (badge, dot, analytics, upload dropdown): valid AND fresh AND
    // token still decryptable. The token itself is stripped here and
    // never leaves the server; only the boolean does.
    const configured = isConfigured();
    return rows.map((row) => {
      normalizeRow(row);
      const { refresh_token, ...safe } = row;
      for (const key of Object.keys(safe)) {
        if (typeof safe[key] === 'bigint'
          || Buffer.isBuffer(safe[key])) {
          safe[key] = displayId(safe[key]);
        }
      }
      return { ...safe, verified: isValidated(row, configured), liveReady: hasLiveScope(row.scope) };
    });
  } catch (e) {
    return [];
  }
}

/**
 * Account by id. With no id, returns the most recent row (legacy
 * summary callers only — upload/disconnect must pass an explicit id).
 * An explicit id that does not exist returns null, never another row.
 */
function getAccount(id) {
  if (id !== undefined && id !== null && id !== '') {
    // Round 19/20: exact int64 only, exactly one row. A Number
    // conversion turned account 9007199254740993 into ...992
    // (another channel's token); an unsafe/garbage id matches
    // nothing, and a duplicate id matches nothing either —
    // never guess which channel's token to use. Duplicates are
    // logged once so "not found" is never the whole story.
    const exact = parseExactId(id);
    if (exact === null || exact <= 0n) return null;
    const identity = resolveRowIdentity(db, 'youtube_accounts');
    const rows = db.prepare(
      'SELECT ' + (identity ? identity.selectSql() + ', ' : '')
      + '* FROM youtube_accounts WHERE id IS ?')
      .safeIntegers(true).all(exact);
    if (rows.length !== 1) {
      if (rows.length > 1) {
        logOnce('dup-account:' + exact.toString() + ':' + rows.length,
          '[youtube] account_id ' + exact.toString() + ' cocok '
          + 'dengan ' + rows.length + ' baris youtube_accounts; '
          + 'tidak ada channel yang dipilih agar token channel '
          + 'lain tidak terpakai. Perbaiki id duplikat itu manual.');
      }
      return null;
    }
    const row = normalizeRow(rows[0]);
    if (identity && identity.hasValues(row)) {
      // Hidden physical identity for token/validation UPDATEs:
      // WHERE id=? would rewrite every duplicate copy.
      const identityRow = {};
      for (const col of identity.cols) {
        identityRow[col.key] = row[col.key];
        delete row[col.key];
      }
      Object.defineProperty(row, '__awanIdentity', {
        value: { identity, identityRow }, enumerable: false,
      });
    }
    return row;
  }
  // Legacy no-id summary: most recent row, but a tie at the
  // maximum id is ambiguous, not "the first copy wins".
  const idRows = db.prepare('SELECT id FROM youtube_accounts')
    .safeIntegers(true).all();
  let maxId = null;
  let maxCount = 0;
  for (const r of idRows) {
    const exact = parseExactId(r.id);
    if (exact === null) continue;
    if (maxId === null || exact > maxId) {
      maxId = exact; maxCount = 1;
    } else if (exact === maxId) maxCount++;
  }
  if (maxId === null) return null;
  if (maxCount > 1) {
    logOnce('dup-account-latest:' + maxId.toString() + ':' + maxCount,
      '[youtube] account_id terbesar ' + maxId.toString()
      + ' cocok dengan ' + maxCount + ' baris youtube_accounts; '
      + 'ringkasan koneksi tidak menebak channel mana yang '
      + 'terbaru. Perbaiki id duplikat itu manual.');
    return null;
  }
  return getAccount(maxId);
}

// UPDATE exactly the account row getAccount resolved (physical
// identity), or — for a bare id — only when it provably matches
// one row. Returns changes, or null when ambiguous/missing.
function updateAccountRow(accOrId, setSql, params = []) {
  const acc = accOrId && typeof accOrId === 'object' ? accOrId : null;
  const hidden = acc && acc.__awanIdentity;
  if (hidden) {
    return db.prepare('UPDATE youtube_accounts SET ' + setSql
      + ' WHERE ' + hidden.identity.whereSql())
      .run(...params, ...hidden.identity.values(hidden.identityRow))
      .changes;
  }
  const exact = parseExactId(acc ? acc.id : accOrId);
  if (exact === null) return null;
  const matches = db.prepare(
    'SELECT COUNT(*) AS c FROM youtube_accounts WHERE id IS ?')
    .safeIntegers(true).get(exact).c;
  if (Number(matches) !== 1) {
    if (Number(matches) > 1) {
      logOnce('dup-account-update:' + exact.toString(),
        '[youtube] Update account_id ' + exact.toString()
        + ' dilewati: id itu cocok dengan ' + String(matches)
        + ' baris dan barisnya tidak bisa ditunjuk satu per '
        + 'satu dengan aman.');
    }
    return null;
  }
  return db.prepare('UPDATE youtube_accounts SET ' + setSql
    + ' WHERE id IS ?').run(...params, exact).changes;
}

function isRowUsable(acc) {
  return !!(acc && acc.channel_id && acc.refresh_token && decryptSecret(acc.refresh_token));
}

function isValidated(acc, configured) {
  // Valid AND fresh AND OAuth credentials still configured: a
  // validation from long ago — or from before the credentials were
  // deleted/replaced (save/delete also marks validation stale, see
  // youtubeCredentials.invalidateChannelValidation) — is not
  // current proof of a live connection.
  const cfg = configured === undefined ? isConfigured() : configured;
  // connection_state='dead' (penjaga koneksi) mengalahkan label
  // valid segar mana pun: satu sumber kebenaran untuk badge
  // halaman YouTube, lonceng, dropdown upload, dan analytics.
  return cfg && isRowUsable(acc) && acc.connection_state !== 'dead'
    && acc.validation_state === 'valid' && !validationIsStale(acc);
}

function validationIsStale(acc) {
  if (!acc) return false;
  // TTL by last_validated_at for every state, not only 'valid'.
  if (!acc.last_validated_at) return true;
  const raw = String(acc.last_validated_at);
  const t = Date.parse(raw.includes('T') ? raw : raw.replace(' ', 'T') + 'Z');
  return !Number.isFinite(t) || (Date.now() - t) > VALIDATION_TTL_MS;
}

/**
 * Build an authenticated OAuth2 client for one specific account.
 * Returns null when that account does not exist / has no usable token.
 */
function getAuthedClient(id) {
  const acc = getAccount(id);
  if (!isRowUsable(acc)) return null;

  const oauth2 = buildOAuthClient();
  oauth2.setCredentials({
    access_token: decryptSecret(acc.access_token) || undefined,
    refresh_token: decryptSecret(acc.refresh_token),
    token_type: acc.token_type || 'Bearer',
    scope: acc.scope,
    expiry_date: acc.expiry_date,
  });

  if (typeof oauth2.on === 'function') {
    oauth2.on('tokens', (newTokens) => {
      try {
        updateAccountRow(acc,
          'access_token=?, '
          + 'refresh_token=COALESCE(?, refresh_token), '
          + 'expiry_date = COALESCE(?, expiry_date), '
          + 'scope = COALESCE(?, scope), '
          + 'updated_at = CURRENT_TIMESTAMP',
          [encryptSecret(newTokens.access_token) || null,
            encryptSecret(newTokens.refresh_token) || null,
            newTokens.expiry_date || null,
            Array.isArray(newTokens.scope)
              ? newTokens.scope.join(' ')
              : (newTokens.scope || null)]);
      } catch (_) { /* non-critical */ }
    });
  }

  return oauth2;
}

/**
 * Authenticated YouTube Data API client for one account (live event
 * service). Returns null when the account has no usable token.
 */
function getYoutubeClient(id) {
  const auth = getAuthedClient(id);
  if (!auth) return null;
  return googleImpl.youtube({ version: 'v3', auth });
}

const ACCESS_TOKEN_TIMEOUT_MS = 30 * 1000;
let accessTokenTimeoutMsForTest = null;
function _setAccessTokenTimeoutForTest(ms) {
  accessTokenTimeoutMsForTest = ms || null;
}
// googleapis token calls have no timeout of their own here: a hung
// refresh must not hang the upload job (or the cancel button) forever.
async function raceTokenCall(work, { timeoutMs, signal } = {}) {
  const limit = timeoutMs || accessTokenTimeoutMsForTest
    || googleCallTimeoutMsForTest || ACCESS_TOKEN_TIMEOUT_MS;
  if (signal && signal.aborted) {
    const e = new Error('Upload cancelled'); e.name = 'AbortError'; throw e;
  }
  let rejectRace;
  const racePromise = new Promise((_, reject) => { rejectRace = reject; });
  racePromise.catch(() => {});
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; rejectRace(new Error('token timeout')); }, limit);
  // No unref: cleared when the race settles; unref would let a
  // process with no other handles exit before the timeout fires.
  const onCancel = () => {
    const e = new Error('Upload cancelled'); e.name = 'AbortError'; rejectRace(e);
  };
  if (signal) signal.addEventListener('abort', onCancel, { once: true });
  try {
    const promise = Promise.resolve(work);
    promise.catch(() => { /* losing side of the race */ });
    return await Promise.race([promise, racePromise]);
  } catch (err) {
    if (signal && signal.aborted) {
      const e = new Error('Upload cancelled'); e.name = 'AbortError'; throw e;
    }
    if (timedOut) {
      const e = new Error('Pengambilan access token YouTube timeout sesudah ' +
        Math.round(limit / 1000) + ' detik; periksa koneksi lalu coba lagi atau lanjutkan dari panel.');
      e.code = 'YOUTUBE_TOKEN_TIMEOUT';
      e.retryable = true;
      throw e;
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onCancel);
  }
}

/** Current access token for one account (refreshing if needed). Never log it. */
async function getAccessToken(id, { forceRefresh = false, timeoutMs, signal } = {}) {
  const auth = getAuthedClient(id);
  if (!auth) throw new Error('Channel YouTube yang dipilih tidak terhubung.');
  if (forceRefresh && typeof auth.refreshAccessToken === 'function') {
    const refreshed = await raceTokenCall(auth.refreshAccessToken(), { timeoutMs, signal });
    const creds = (refreshed && refreshed.credentials) || refreshed || {};
    if (creds.access_token) {
      try {
        updateAccountRow(id,
          'access_token=?, expiry_date=COALESCE(?, expiry_date), '
          + 'updated_at=CURRENT_TIMESTAMP',
          [encryptSecret(creds.access_token),
            creds.expiry_date || null]);
      } catch (_) {}
      return creds.access_token;
    }
  }
  const result = await raceTokenCall(auth.getAccessToken(), { timeoutMs, signal });
  const token = typeof result === 'string' ? result : (result && result.token);
  if (!token) throw new Error('Gagal mendapatkan access token YouTube. Hubungkan ulang channel.');
  return token;
}

function markValidation(id, state, errorLabel) {
  try {
    updateAccountRow(id,
      'validation_state=?, validation_error=?, '
      + 'last_validated_at=CURRENT_TIMESTAMP, '
      + 'updated_at=CURRENT_TIMESTAMP',
      [state, errorLabel || null]);
  } catch (_) {}
}

// Status koneksi persisten penjaga: hanya hasil DEFINITIF yang
// mengubahnya ('ok' terbukti hidup, 'dead' terbukti mati).
// Gangguan sesaat hanya memperbarui waktu cek terakhir — status
// dan alasan mati sebelumnya dipertahankan, channel sehat tidak
// jadi alarm. Cache lonceng dibatalkan supaya item mati
// muncul/hilang seketika, bukan sesudah cache 15 detik.
function markConnection(accOrId, state, reason) {
  try {
    updateAccountRow(accOrId,
      'connection_state=?, connection_error=?, '
      + 'connection_checked_at=CURRENT_TIMESTAMP',
      [state, reason || null]);
  } catch (_) {}
  invalidateNotifications();
}

function markConnectionCheckedTransient(accOrId) {
  try {
    updateAccountRow(accOrId,
      'connection_checked_at=CURRENT_TIMESTAMP', []);
  } catch (_) {}
}

/**
 * Validate one account against the real API: the token must resolve to
 * exactly the stored channel_id. Refreshes the stored channel
 * statistics (the only analytics numbers the panel may show) on success.
 * Network/quota failures yield 'unknown' (not a false "connected", and
 * not a false "revoked"); auth failures / channel mismatch yield
 * 'invalid'.
 */
async function validateAccount(id, { ifStale = false } = {}) {
  const acc = getAccount(id);
  if (!acc) return { ok: false, state: 'missing', error: 'Channel tidak ditemukan' };
  if (ifStale && !validationIsStale(acc)) {
    // Fresh cached result (any state) — no API call. Only a fresh
    // 'valid' counts as ok.
    const ok = isConfigured() && acc.connection_state !== 'dead'
      && acc.validation_state === 'valid' && isRowUsable(acc);
    return { ok, state: acc.validation_state || 'unknown', error: ok ? null : (acc.validation_error || null), account: acc, cached: true };
  }
  if (!isConfigured()) {
    // Kredensial belum diset: diam — jangan tandai apa pun, jangan
    // alarm. Status persisten lama dibiarkan apa adanya.
    return { ok: false, state: acc.validation_state || 'unknown', error: 'OAuth belum dikonfigurasi' };
  }
  if (!isRowUsable(acc)) {
    markValidation(acc, 'invalid', 'Koneksi tidak lengkap (channel/token hilang)');
    markConnection(acc, 'dead',
      'Koneksi tidak lengkap (channel/token hilang) — tautkan ulang channel ini');
    return { ok: false, state: 'invalid', error: 'Koneksi tidak lengkap' };
  }
  let channel;
  try {
    const auth = getAuthedClient(acc.id);
    channel = await fetchOwnChannel(auth);
  } catch (err) {
    // Mati beneran vs gangguan sesaat (classifyConnectionError):
    // sesaat = validation 'unknown' + waktu cek diperbarui, tapi
    // status koneksi persisten tidak berubah dan tidak ada alarm.
    if (classifyConnectionError(err) === 'dead') {
      markValidation(acc, 'invalid', apiErrorLabel(err));
      markConnection(acc, 'dead', connectionDeadReason(err));
      return { ok: false, state: 'invalid', error: apiErrorLabel(err) };
    }
    markValidation(acc, 'unknown', apiErrorLabel(err));
    markConnectionCheckedTransient(acc);
    return { ok: false, state: 'unknown', error: apiErrorLabel(err) };
  }
  if (!channel || !channel.id) {
    markValidation(acc, 'invalid', 'Channel tidak ditemukan untuk token ini');
    markConnection(acc, 'dead',
      'Channel tidak ditemukan untuk token ini — tautkan ulang channel ini');
    return { ok: false, state: 'invalid', error: 'Channel tidak ditemukan untuk token ini' };
  }
  if (channel.id !== acc.channel_id) {
    markValidation(acc, 'invalid', 'Token milik channel lain');
    markConnection(acc, 'dead',
      'Token milik channel lain — tautkan ulang channel ini');
    return { ok: false, state: 'invalid', error: 'Token milik channel lain' };
  }
  const f = channelFields(channel);
  try {
    updateAccountRow(acc,
      'channel_title=?, thumbnail_url=?, subscriber_count=?, '
      + 'video_count=?, view_count=?, custom_url=?, '
      + 'hidden_subscriber_count=?, '
      + "validation_state='valid', validation_error=NULL, "
      + 'last_validated_at=CURRENT_TIMESTAMP, '
      + 'updated_at=CURRENT_TIMESTAMP',
      [f.channelTitle, f.thumbnailUrl, f.subscriberCount,
        f.videoCount, f.viewCount, f.customUrl,
        f.hiddenSubscriberCount ? 1 : 0]);
  } catch (_) {}
  // Terbukti hidup: status mati penjaga bersih, lonceng hilang.
  markConnection(acc, 'ok', null);
  return { ok: true, state: 'valid', account: getAccount(acc.id) };
}

/**
 * Re-validate accounts whose validation is stale (TTL, any state).
 * { force: true } re-validates regardless of TTL — reserve that for
 * explicit user action on the YouTube page, never for unrelated pages
 * (assets/profile must not block on per-channel API timeouts).
 * Parallel so N stale channels cost one timeout, not N.
 */
async function refreshValidationIfStale({ force = false } = {}) {
  if (!isConfigured()) return;
  const rows = db.prepare('SELECT * FROM youtube_accounts')
    .safeIntegers(true).all().map(normalizeRow);
  const targets = rows.filter((acc) => force || validationIsStale(acc));
  await Promise.allSettled(targets.map((acc) => validateAccount(acc.id)));
}

// ---- Penjaga koneksi YouTube ----
// Celah yang ditutup: koneksi channel hanya divalidasi saat halaman
// YouTube dibuka / upload / jadwal live mulai, jadi token yang mati
// di tengah jalan tidak ketahuan sampai fitur berikutnya gagal.
// Penjaga mengecek semua channel tertaut di latar tiap 6 jam memakai
// validateAccount yang sama (satu panggilan channels.list per
// channel per siklus — seminimal mungkin, tanpa retry dalam siklus;
// gangguan sesaat dicoba lagi siklus berikut). Hasil definitif
// persisten di connection_state/checked_at/error; lonceng topbar dan
// halaman YouTube membaca sumber yang sama.
const CONNECTION_GUARD_INTERVAL_MS = 6 * 60 * 60 * 1000;
const CONNECTION_GUARD_BOOT_DELAY_MS = 60 * 1000;
let connectionGuardRunning = false;
let connectionGuardTimers = null;

/**
 * Satu siklus cek. Diam total (tanpa API call, tanpa log) bila
 * kredensial OAuth belum diset atau tidak ada channel tertaut.
 * Berurutan per channel (bukan paralel) supaya beban API/kuota
 * seminimal mungkin; tumpang tindih siklus dilewati.
 */
async function checkConnectionsNow() {
  if (connectionGuardRunning) return { skipped: true, checked: 0 };
  if (!isConfigured()) return { skipped: false, checked: 0, reason: 'not-configured' };
  let rows;
  try {
    rows = db.prepare(
      'SELECT id, channel_title, channel_id, connection_state '
      + 'FROM youtube_accounts ORDER BY id ASC')
      .safeIntegers(true).all().map(normalizeRow);
  } catch (err) {
    console.error('[youtube] Penjaga koneksi gagal membaca daftar channel: '
      + (err && err.message ? err.message : String(err)));
    return { skipped: false, checked: 0, reason: 'db-error' };
  }
  if (!rows.length) return { skipped: false, checked: 0, reason: 'no-channels' };
  connectionGuardRunning = true;
  let checked = 0;
  try {
    for (const row of rows) {
      const before = row.connection_state || null;
      try {
        await validateAccount(row.id);
      } catch (_) {
        // validateAccount sudah memetakan error API; kegagalan tak
        // terduga satu channel tidak menghentikan channel lain dan
        // tidak menandai apa pun (dianggap sesaat).
        continue;
      }
      checked++;
      const after = getAccount(row.id);
      const state = after ? (after.connection_state || null) : before;
      const name = row.channel_title || row.channel_id || 'YouTube';
      // Log hanya transisi, bukan tiap siklus: mati yang sama tidak
      // men-spam log tiap 6 jam, lonceng yang jadi pengingatnya.
      if (state === 'dead' && before !== 'dead') {
        console.error('[youtube] Koneksi channel "' + name + '" mati: '
          + ((after && after.connection_error) || 'perlu tautkan ulang')
          + ' (cek berkala; lihat lonceng notifikasi / halaman YouTube).');
      } else if (state === 'ok' && before === 'dead') {
        console.log('[youtube] Koneksi channel "' + name
          + '" hidup lagi (cek berkala).');
      }
    }
  } finally {
    connectionGuardRunning = false;
  }
  return { skipped: false, checked };
}

/**
 * Mulai penjaga: cek pertama sesudah jeda boot (tidak menghalangi
 * startup), lalu tiap interval. Kedua timer unref — penjaga tidak
 * pernah menahan proses keluar. Idempotent: start kedua mengembalikan
 * handle yang sama.
 */
function startConnectionGuard({
  initialDelayMs = CONNECTION_GUARD_BOOT_DELAY_MS,
  intervalMs = CONNECTION_GUARD_INTERVAL_MS,
} = {}) {
  if (connectionGuardTimers) return connectionGuardTimers;
  const run = () => {
    checkConnectionsNow().catch((err) => {
      console.error('[youtube] Penjaga koneksi gagal: '
        + (err && err.message ? err.message : String(err)));
    });
  };
  const initialTimer = setTimeout(run, initialDelayMs);
  const intervalTimer = setInterval(run, intervalMs);
  if (typeof initialTimer.unref === 'function') initialTimer.unref();
  if (typeof intervalTimer.unref === 'function') intervalTimer.unref();
  connectionGuardTimers = {
    initialTimer,
    intervalTimer,
    stop() {
      clearTimeout(initialTimer);
      clearInterval(intervalTimer);
      if (connectionGuardTimers === this) connectionGuardTimers = null;
    },
  };
  return connectionGuardTimers;
}

function stopConnectionGuard() {
  if (connectionGuardTimers) connectionGuardTimers.stop();
}

/**
 * Status summary. `connected` is true only when at least one account
 * is validated against the API — never merely because a row exists.
 */
function getStatus() {
  const accounts = getAccounts();
  const configured = isConfigured();
  // Full-row check: a fresh 'valid' whose token no longer decrypts
  // (secret rotated) is not a live connection either — and neither
  // is a fresh 'valid' left over after the OAuth credentials were
  // deleted: configured is reported as-is, never hardcoded true.
  const valid = configured
    ? accounts.find((a) => isValidated(getAccount(a.id), configured)) || null
    : null;
  if (!valid) {
    return {
      connected: false,
      configured,
      needsValidation: accounts.length > 0,
      accounts,
    };
  }
  return {
    connected: true,
    configured,
    accountId: displayId(valid.id),
    channelId: valid.channel_id,
    channelTitle: valid.channel_title,
    connectedAt: valid.created_at,
    accounts,
  };
}

async function tryRevoke(token) {
  let oauth2;
  try {
    oauth2 = buildOAuthClient();
  } catch (err) {
    return { ok: false, error: apiErrorLabel(err), dead: false };
  }
  oauth2.setCredentials({ refresh_token: token });
  try {
    await withGoogleTimeout(oauth2.revokeToken(token), 'Pencabutan token YouTube');
    return { ok: true };
  } catch (err) {
    return { ok: false, error: apiErrorLabel(err), dead: isTokenDeadError(err) };
  }
}

async function disconnectOne(acc, identity = null) {
  const deleteRow = () => {
    const hidden = acc.__awanIdentity;
    if (hidden) {
      db.prepare('DELETE FROM youtube_accounts WHERE '
        + hidden.identity.whereSql())
        .run(...hidden.identity.values(hidden.identityRow));
    } else if (identity && identity.hasValues(acc)) {
      db.prepare('DELETE FROM youtube_accounts WHERE '
        + identity.whereSql()).run(...identity.values(acc));
    } else {
      db.prepare('DELETE FROM youtube_accounts WHERE id IS ?')
        .run(parseExactId(acc.id) ?? acc.id);
    }
    // Baris mati yang terputus tidak boleh menggantung di lonceng.
    invalidateNotifications();
  };
  const storedRefresh = acc.refresh_token || null;
  const storedAccess = acc.access_token || null;
  const refresh = storedRefresh ? decryptSecret(storedRefresh) : null;
  const access = storedAccess ? decryptSecret(storedAccess) : null;
  const undecryptable = [];
  if (storedRefresh && !refresh) undecryptable.push('refresh token');
  if (storedAccess && !access) undecryptable.push('access token');

  if (refresh) {
    const r = await tryRevoke(refresh);
    if (!r.ok && !r.dead) {
      // Keep the row: the refresh token may still be alive, and the
      // panel must remain able to retry revoking exactly this token.
      markValidation(acc, 'unknown', 'Revoke gagal: ' + r.error);
      return { id: acc.id, ok: false, error: r.error };
    }
    deleteRow();
    return { id: acc.id, ok: true };
  }

  if (access) {
    // Only an access token is usable (no refresh stored, or the stored
    // refresh cannot be decrypted): revoke what we can.
    const r = await tryRevoke(access);
    if (storedRefresh) {
      // A refresh token is stored but undecryptable — it may still be
      // alive at Google, so this is NOT a successful disconnect.
      const msg = 'Refresh token tersimpan tidak bisa didekripsi (SESSION_SECRET/ENCRYPTION_KEY berubah?)' +
        '; access token ' + (r.ok || r.dead ? 'sudah dicabut' : 'juga gagal dicabut (' + r.error + ')') +
        '. Baris dipertahankan; pulihkan secret lama atau cabut akses manual di myaccount.google.com/permissions.';
      markValidation(acc, 'unknown', msg);
      return { id: acc.id, ok: false, error: msg };
    }
    if (!r.ok && !r.dead) {
      markValidation(acc, 'unknown', 'Revoke gagal: ' + r.error);
      return { id: acc.id, ok: false, error: r.error };
    }
    deleteRow();
    return { id: acc.id, ok: true };
  }

  if (undecryptable.length) {
    // Tokens are stored but none can be decrypted: deleting the row
    // would silently abandon possibly-live tokens and falsely report
    // success. Keep the row and say so.
    const msg = 'Token tersimpan (' + undecryptable.join(' + ') + ') tidak bisa didekripsi ' +
      '(SESSION_SECRET/ENCRYPTION_KEY berubah?); koneksi dipertahankan dan belum terputus. ' +
      'Pulihkan secret lama atau cabut akses manual di myaccount.google.com/permissions.';
    markValidation(acc, 'unknown', msg);
    return { id: acc.id, ok: false, error: msg };
  }

  // No token stored at all — nothing to revoke, local removal is safe.
  deleteRow();
  return { id: acc.id, ok: true };
}

/**
 * Disconnect one channel by id, or — with no id — every channel,
 * revoking each channel's own refresh token. A channel whose revoke
 * fails (network/5xx) keeps its row so revocation can be retried from
 * the panel; other channels are still disconnected.
 */
async function disconnect(id) {
  if (id !== undefined && id !== null && id !== '') {
    // Round 20: getAccount null covers three different states.
    // Only a provably absent id is "already disconnected"; a
    // duplicate id (token may still be alive) or an id that
    // cannot be named exactly is an honest failure, never a
    // false alreadyDisconnected.
    const exact = parseExactId(id);
    if (exact === null || exact <= 0n) {
      console.error('[youtube] Disconnect ditolak: account_id '
        + formatIdForLog(id) + ' bukan integer eksak, jadi '
        + 'channel yang dimaksud tidak bisa ditunjuk; tidak ada '
        + 'yang diputuskan.');
      const msg = 'Channel YouTube tidak valid: id bukan angka '
        + 'eksak. Tidak ada yang diputuskan.';
      return { ok: false, disconnectedIds: [],
        failed: [{ id: displayId(id), error: msg }],
        revokeError: msg };
    }
    const matches = db.prepare(
      'SELECT COUNT(*) AS c FROM youtube_accounts WHERE id IS ?')
      .safeIntegers(true).get(exact).c;
    if (Number(matches) === 0) {
      return { ok: true, alreadyDisconnected: true,
        disconnectedIds: [], failed: [] };
    }
    if (Number(matches) > 1) {
      console.error('[youtube] Disconnect ditolak: account_id '
        + exact.toString() + ' cocok dengan ' + String(matches)
        + ' baris youtube_accounts; token channel itu bisa '
        + 'masih hidup dan tidak ada yang dicabut/dihapus. '
        + 'Perbaiki id duplikat itu manual.');
      const msg = 'Channel ini cocok dengan ' + String(matches)
        + ' baris koneksi tersimpan (id duplikat), jadi belum '
        + 'terputus dan tokennya bisa masih hidup. Perbaiki '
        + 'data koneksi manual.';
      return { ok: false, disconnectedIds: [],
        failed: [{ id: displayId(exact), error: msg }],
        revokeError: msg };
    }
    const acc = getAccount(exact);
    if (!acc) {
      return { ok: true, alreadyDisconnected: true,
        disconnectedIds: [], failed: [] };
    }
    const r = await disconnectOne(acc);
    return {
      ok: r.ok,
      disconnectedIds: r.ok ? [displayId(r.id)] : [],
      failed: r.ok ? [] : [{ id: displayId(r.id), error: r.error }],
      revokeError: r.ok ? null : r.error,
    };
  }
  const identity = resolveRowIdentity(db, 'youtube_accounts');
  const rows = db.prepare(
    'SELECT ' + (identity ? identity.selectSql() + ', ' : '')
    + '* FROM youtube_accounts ORDER BY id ASC')
    .safeIntegers(true).all().map(normalizeRow);
  if (rows.length === 0) return { ok: true, alreadyDisconnected: true, disconnectedIds: [], failed: [] };
  // Parallel + per-revoke timeout: one hung revoke can neither
  // block the other channels nor hang disconnect-all forever.
  const results = await Promise.all(rows.map((acc) => disconnectOne(acc, identity)));
  const disconnectedIds = [];
  const failed = [];
  for (const r of results) {
    if (r.ok) disconnectedIds.push(displayId(r.id));
    else failed.push({ id: displayId(r.id), error: r.error });
  }
  return {
    ok: failed.length === 0,
    disconnectedIds,
    failed,
    revokeError: failed.length ? failed.map((f) => '#' + f.id + ': ' + f.error).join('; ') : null,
  };
}

function reconcileOnBoot() {
  // Ghost rows from before this fix (no channel_id) are kept listed as
  // invalid so the user can still revoke their token from the panel;
  // they never count as connected (see getStatus/isValidated).
  try {
    db.prepare(`UPDATE youtube_accounts SET validation_state='invalid',
      validation_error='Koneksi tidak lengkap (channel tidak teridentifikasi)'
      WHERE channel_id IS NULL OR channel_id=''`).run();
    // Round 17: verify (RAISE(IGNORE) = silent no-op).
    const left = db.prepare(`SELECT COUNT(*) AS c FROM youtube_accounts
      WHERE (channel_id IS NULL OR channel_id='')
        AND (validation_state IS NULL OR validation_state<>'invalid')`).get().c;
    if (left > 0) {
      console.error('[youtube] Penandaan akun hantu invalid saat boot '
        + 'tidak tuntas: ' + left + ' akun tanpa channel_id masih '
        + 'belum invalid sesudah UPDATE (mungkin diabaikan trigger '
        + 'RAISE(IGNORE)).');
    }
  } catch (err) {
    console.error('[youtube] Penandaan akun hantu invalid saat boot '
      + 'gagal: ' + (err && err.message ? err.message : String(err)));
  }
}

module.exports = {
  SCOPES,
  LIVE_SCOPE,
  hasLiveScope,
  getYoutubeClient,
  VALIDATION_TTL_MS,
  isConfigured,
  getCredentialsStatus: youtubeCredentials.getCredentialsStatus,
  savePanelCredentials: youtubeCredentials.savePanelCredentials,
  deletePanelCredentials: youtubeCredentials.deletePanelCredentials,
  getAuthUrl,
  exchangeCodeAndStore,
  getAccounts,
  getAccount,
  getAuthedClient,
  getAccessToken,
  validateAccount,
  refreshValidationIfStale,
  checkConnectionsNow,
  startConnectionGuard,
  stopConnectionGuard,
  CONNECTION_GUARD_INTERVAL_MS,
  CONNECTION_GUARD_BOOT_DELAY_MS,
  isValidated,
  validationIsStale,
  getStatus,
  disconnect,
  reconcileOnBoot,
  _setGoogleForTest,
  _setAccessTokenTimeoutForTest,
  _setGoogleCallTimeoutForTest,
  _apiErrorLabel: apiErrorLabel,
  _classifyConnectionError: classifyConnectionError,
};
