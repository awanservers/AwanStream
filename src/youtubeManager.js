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

// OAuth2 scopes — minimum needed for upload & live streaming.
const SCOPES = [
  'https://www.googleapis.com/auth/youtube.upload',
  'https://www.googleapis.com/auth/youtube.readonly',
];

// How long a successful validation is trusted before re-checking.
const VALIDATION_TTL_MS = 10 * 60 * 1000;

// Test seam (same pattern as downloader._setDownloadFileToDirForTest):
// scripts/test-youtube-major.js injects a fake googleapis surface so no
// real account/token is ever needed.
let googleImpl = google;
function _setGoogleForTest(fake) {
  googleImpl = fake || google;
}

function buildOAuthClient() {
  const clientId = process.env.YOUTUBE_CLIENT_ID;
  const clientSecret = process.env.YOUTUBE_CLIENT_SECRET;
  const redirectUri = process.env.YOUTUBE_REDIRECT_URI;

  if (!clientId || !clientSecret || !redirectUri) {
    throw new Error(
      'YouTube OAuth credentials not configured. ' +
      'Set YOUTUBE_CLIENT_ID, YOUTUBE_CLIENT_SECRET, YOUTUBE_REDIRECT_URI in .env. ' +
      'See docs/youtube-setup.md for details.'
    );
  }

  return new googleImpl.auth.OAuth2(clientId, clientSecret, redirectUri);
}

function isConfigured() {
  return !!(
    process.env.YOUTUBE_CLIENT_ID &&
    process.env.YOUTUBE_CLIENT_SECRET &&
    process.env.YOUTUBE_REDIRECT_URI
  );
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
      const t = setTimeout(() => reject(new Error('validasi YouTube timeout')), 8000);
      if (t.unref) t.unref();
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
    subscriberCount: Number(stats.subscriberCount || 0),
    videoCount: Number(stats.videoCount || 0),
    viewCount: Number(stats.viewCount || 0),
  };
}

async function revokeQuietly(oauth2, token) {
  if (!token) return;
  try { await oauth2.revokeToken(token); } catch (_) { /* best effort */ }
}

/**
 * Exchange authorization code for tokens, fetch the channel, and only
 * then persist. If the channel cannot be fetched/identified, NO row is
 * written (no ghost account) and the just-issued token is revoked so
 * it does not live on outside the panel's control.
 */
async function exchangeCodeAndStore(code) {
  const oauth2 = buildOAuthClient();
  const { tokens } = await oauth2.getToken(code);
  if (!tokens || !tokens.access_token) {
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
  const existing = db.prepare('SELECT * FROM youtube_accounts WHERE channel_id=?').get(f.channelId);

  if (!tokens.refresh_token && !(existing && existing.refresh_token)) {
    await revokeQuietly(oauth2, tokens.access_token);
    throw new Error(
      'Google tidak memberikan refresh token, jadi koneksi tidak bisa dipertahankan. ' +
      'Putuskan akses AwanStream di myaccount.google.com/permissions lalu hubungkan ulang.'
    );
  }

  const scope = Array.isArray(tokens.scope) ? tokens.scope.join(' ') : (tokens.scope || SCOPES.join(' '));
  if (existing) {
    db.prepare(`UPDATE youtube_accounts SET
      channel_title=?, access_token=?,
      refresh_token=COALESCE(?, refresh_token),
      token_type=?, scope=?, expiry_date=?, thumbnail_url=?, subscriber_count=?,
      video_count=?, view_count=?, custom_url=?,
      validation_state='valid', last_validated_at=CURRENT_TIMESTAMP, validation_error=NULL,
      updated_at=CURRENT_TIMESTAMP
      WHERE id=?`).run(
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
      existing.id
    );
    return { accountId: existing.id, channelId: f.channelId, channelTitle: f.channelTitle };
  }

  const info = db.prepare(`INSERT INTO youtube_accounts
    (channel_id, channel_title, access_token, refresh_token, token_type, scope, expiry_date,
     thumbnail_url, subscriber_count, video_count, view_count, custom_url,
     validation_state, last_validated_at, validation_error)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'valid', CURRENT_TIMESTAMP, NULL)`).run(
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
    f.customUrl
  );
  return { accountId: Number(info.lastInsertRowid), channelId: f.channelId, channelTitle: f.channelTitle };
}

/** All connected-channel rows, safe fields only (never tokens). */
function getAccounts() {
  try {
    return db.prepare(`SELECT id, channel_id, channel_title, token_type, scope, expiry_date,
      thumbnail_url, subscriber_count, video_count, view_count, custom_url,
      validation_state, last_validated_at, validation_error, created_at, updated_at
      FROM youtube_accounts ORDER BY id DESC`).all();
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
    const n = Number(id);
    if (!Number.isInteger(n) || n <= 0) return null;
    return db.prepare('SELECT * FROM youtube_accounts WHERE id=?').get(n) || null;
  }
  return db.prepare('SELECT * FROM youtube_accounts ORDER BY id DESC LIMIT 1').get() || null;
}

function isRowUsable(acc) {
  return !!(acc && acc.channel_id && acc.refresh_token && decryptSecret(acc.refresh_token));
}

function isValidated(acc) {
  // Valid AND fresh: a validation from long ago is not current proof.
  return isRowUsable(acc) && acc.validation_state === 'valid' && !validationIsStale(acc);
}

function validationIsStale(acc) {
  if (!acc) return false;
  if (acc.validation_state !== 'valid') return true;
  if (!acc.last_validated_at) return true;
  const t = Date.parse(String(acc.last_validated_at).replace(' ', 'T') + 'Z');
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
        db.prepare(`UPDATE youtube_accounts SET
          access_token=COALESCE(?, access_token),
          refresh_token=COALESCE(?, refresh_token),
          expiry_date = COALESCE(?, expiry_date),
          scope = COALESCE(?, scope),
          updated_at = CURRENT_TIMESTAMP
          WHERE id = ?`).run(
          encryptSecret(newTokens.access_token) || null,
          encryptSecret(newTokens.refresh_token) || null,
          newTokens.expiry_date || null,
          Array.isArray(newTokens.scope) ? newTokens.scope.join(' ') : (newTokens.scope || null),
          acc.id
        );
      } catch (_) { /* non-critical */ }
    });
  }

  return oauth2;
}

/** Current access token for one account (refreshing if needed). Never log it. */
async function getAccessToken(id, { forceRefresh = false } = {}) {
  const auth = getAuthedClient(id);
  if (!auth) throw new Error('Channel YouTube yang dipilih tidak terhubung.');
  if (forceRefresh && typeof auth.refreshAccessToken === 'function') {
    const refreshed = await auth.refreshAccessToken();
    const creds = (refreshed && refreshed.credentials) || refreshed || {};
    if (creds.access_token) {
      try {
        db.prepare(`UPDATE youtube_accounts SET access_token=?,
          expiry_date=COALESCE(?, expiry_date), updated_at=CURRENT_TIMESTAMP WHERE id=?`)
          .run(encryptSecret(creds.access_token), creds.expiry_date || null, Number(id));
      } catch (_) {}
      return creds.access_token;
    }
  }
  const result = await auth.getAccessToken();
  const token = typeof result === 'string' ? result : (result && result.token);
  if (!token) throw new Error('Gagal mendapatkan access token YouTube. Hubungkan ulang channel.');
  return token;
}

function markValidation(id, state, errorLabel) {
  try {
    db.prepare(`UPDATE youtube_accounts SET validation_state=?, validation_error=?,
      last_validated_at=CURRENT_TIMESTAMP, updated_at=CURRENT_TIMESTAMP WHERE id=?`)
      .run(state, errorLabel || null, id);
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
  if (!isRowUsable(acc)) {
    markValidation(acc.id, 'invalid', 'Koneksi tidak lengkap (channel/token hilang)');
    return { ok: false, state: 'invalid', error: 'Koneksi tidak lengkap' };
  }
  if (ifStale && !validationIsStale(acc)) {
    return { ok: true, state: 'valid', account: acc };
  }
  if (!isConfigured()) {
    return { ok: false, state: acc.validation_state || 'unknown', error: 'OAuth belum dikonfigurasi' };
  }
  let channel;
  try {
    const auth = getAuthedClient(acc.id);
    channel = await fetchOwnChannel(auth);
  } catch (err) {
    const state = isTokenDeadError(err) ? 'invalid' : 'unknown';
    markValidation(acc.id, state, apiErrorLabel(err));
    return { ok: false, state, error: apiErrorLabel(err) };
  }
  if (!channel || !channel.id) {
    markValidation(acc.id, 'invalid', 'Channel tidak ditemukan untuk token ini');
    return { ok: false, state: 'invalid', error: 'Channel tidak ditemukan untuk token ini' };
  }
  if (channel.id !== acc.channel_id) {
    markValidation(acc.id, 'invalid', 'Token milik channel lain');
    return { ok: false, state: 'invalid', error: 'Token milik channel lain' };
  }
  const f = channelFields(channel);
  try {
    db.prepare(`UPDATE youtube_accounts SET channel_title=?, thumbnail_url=?,
      subscriber_count=?, video_count=?, view_count=?, custom_url=?,
      validation_state='valid', validation_error=NULL,
      last_validated_at=CURRENT_TIMESTAMP, updated_at=CURRENT_TIMESTAMP WHERE id=?`).run(
      f.channelTitle, f.thumbnailUrl, f.subscriberCount, f.videoCount, f.viewCount, f.customUrl, acc.id
    );
  } catch (_) {}
  return { ok: true, state: 'valid', account: getAccount(acc.id) };
}

/** Re-validate every account whose validation is stale (best effort). */
async function refreshValidationIfStale() {
  if (!isConfigured()) return;
  const rows = db.prepare('SELECT * FROM youtube_accounts').all();
  for (const acc of rows) {
    if (validationIsStale(acc)) {
      try { await validateAccount(acc.id); } catch (_) { /* state already recorded */ }
    }
  }
}

/**
 * Status summary. `connected` is true only when at least one account
 * is validated against the API — never merely because a row exists.
 */
function getStatus() {
  const accounts = getAccounts();
  const valid = accounts.find((a) => a.validation_state === 'valid' && a.channel_id && !validationIsStale(a)) || null;
  if (!valid) {
    return {
      connected: false,
      configured: isConfigured(),
      needsValidation: accounts.length > 0,
      accounts,
    };
  }
  return {
    connected: true,
    configured: true,
    accountId: valid.id,
    channelId: valid.channel_id,
    channelTitle: valid.channel_title,
    connectedAt: valid.created_at,
    accounts,
  };
}

async function disconnectOne(acc) {
  const refresh = acc.refresh_token ? decryptSecret(acc.refresh_token) : null;
  if (refresh) {
    const oauth2 = buildOAuthClient();
    oauth2.setCredentials({ refresh_token: refresh });
    try {
      await oauth2.revokeToken(refresh);
    } catch (err) {
      if (!isTokenDeadError(err)) {
        // Keep the row: the refresh token may still be alive, and the
        // panel must remain able to retry revoking exactly this token.
        markValidation(acc.id, 'unknown', 'Revoke gagal: ' + apiErrorLabel(err));
        return { id: acc.id, ok: false, error: apiErrorLabel(err) };
      }
      // Token already dead/revoked — local removal is safe.
    }
  }
  db.prepare('DELETE FROM youtube_accounts WHERE id=?').run(acc.id);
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
    const acc = getAccount(id);
    if (!acc) return { ok: true, alreadyDisconnected: true, disconnectedIds: [], failed: [] };
    const r = await disconnectOne(acc);
    return {
      ok: r.ok,
      disconnectedIds: r.ok ? [r.id] : [],
      failed: r.ok ? [] : [{ id: r.id, error: r.error }],
      revokeError: r.ok ? null : r.error,
    };
  }
  const rows = db.prepare('SELECT * FROM youtube_accounts ORDER BY id ASC').all();
  if (rows.length === 0) return { ok: true, alreadyDisconnected: true, disconnectedIds: [], failed: [] };
  const disconnectedIds = [];
  const failed = [];
  for (const acc of rows) {
    const r = await disconnectOne(acc);
    if (r.ok) disconnectedIds.push(r.id);
    else failed.push({ id: r.id, error: r.error });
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
  } catch (_) {}
}

module.exports = {
  SCOPES,
  VALIDATION_TTL_MS,
  isConfigured,
  getAuthUrl,
  exchangeCodeAndStore,
  getAccounts,
  getAccount,
  getAuthedClient,
  getAccessToken,
  validateAccount,
  refreshValidationIfStale,
  isValidated,
  validationIsStale,
  getStatus,
  disconnect,
  reconcileOnBoot,
  _setGoogleForTest,
  _apiErrorLabel: apiErrorLabel,
};
