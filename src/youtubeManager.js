// YouTube account manager — OAuth2 flow + token storage.
const { google } = require('googleapis');
const { db } = require('./db');
const { encryptSecret, decryptSecret } = require('./secretBox');

// OAuth2 scopes — minimum needed for upload & live streaming.
const SCOPES = [
  'https://www.googleapis.com/auth/youtube.upload',
  'https://www.googleapis.com/auth/youtube.readonly',
];

/**
 * Build OAuth2 client from env credentials.
 */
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

  return new google.auth.OAuth2(clientId, clientSecret, redirectUri);
}

/**
 * Check if OAuth credentials are configured.
 */
function isConfigured() {
  return !!(
    process.env.YOUTUBE_CLIENT_ID &&
    process.env.YOUTUBE_CLIENT_SECRET &&
    process.env.YOUTUBE_REDIRECT_URI
  );
}

/**
 * Generate authorization URL for user to visit.
 */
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

/**
 * Exchange authorization code for tokens, fetch channel info, and persist to DB.
 */
async function exchangeCodeAndStore(code) {
  const oauth2 = buildOAuthClient();
  const { tokens } = await oauth2.getToken(code);
  oauth2.setCredentials(tokens);

  let channelId = null;
  let channelTitle = null;
  let thumbnailUrl = null;
  let subscriberCount = 0;
  let videoCount = 0;
  let viewCount = 0;
  let customUrl = null;

  try {
    const youtube = google.youtube({ version: 'v3', auth: oauth2 });
    const channelResp = await youtube.channels.list({
      part: ['id', 'snippet', 'statistics'],
      mine: true,
    });

    const channel = channelResp.data.items && channelResp.data.items[0];
    if (channel) {
      channelId = channel.id;
      if (channel.snippet) {
        channelTitle = channel.snippet.title;
        customUrl = channel.snippet.customUrl || null;
        if (channel.snippet.thumbnails) {
          thumbnailUrl = channel.snippet.thumbnails.medium
            ? channel.snippet.thumbnails.medium.url
            : (channel.snippet.thumbnails.default ? channel.snippet.thumbnails.default.url : null);
        }
      }
      if (channel.statistics) {
        subscriberCount = Number(channel.statistics.subscriberCount || 0);
        videoCount = Number(channel.statistics.videoCount || 0);
        viewCount = Number(channel.statistics.viewCount || 0);
      }
    }
  } catch (err) {
    console.error('Error fetching YouTube channel details:', err.message);
  }

  const existing = channelId ? db.prepare('SELECT id FROM youtube_accounts WHERE channel_id=?').get(channelId) : null;
  if (existing) {
    db.prepare(`UPDATE youtube_accounts SET
      channel_title=?, access_token=?, refresh_token=COALESCE(?, refresh_token),
      token_type=?, scope=?, expiry_date=?, thumbnail_url=?, subscriber_count=?,
      video_count=?, view_count=?, custom_url=?, updated_at=CURRENT_TIMESTAMP
      WHERE id=?`).run(
      channelTitle,
      encryptSecret(tokens.access_token) || null,
      encryptSecret(tokens.refresh_token) || null,
      tokens.token_type || 'Bearer',
      Array.isArray(tokens.scope) ? tokens.scope.join(' ') : (tokens.scope || SCOPES.join(' ')),
      tokens.expiry_date || null,
      thumbnailUrl,
      subscriberCount,
      videoCount,
      viewCount,
      customUrl,
      existing.id
    );
  } else {
    db.prepare(`INSERT INTO youtube_accounts
      (channel_id, channel_title, access_token, refresh_token, token_type, scope, expiry_date, thumbnail_url, subscriber_count, video_count, view_count, custom_url)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      channelId,
      channelTitle,
      encryptSecret(tokens.access_token) || null,
      encryptSecret(tokens.refresh_token) || null,
      tokens.token_type || 'Bearer',
      Array.isArray(tokens.scope) ? tokens.scope.join(' ') : (tokens.scope || SCOPES.join(' ')),
      tokens.expiry_date || null,
      thumbnailUrl,
      subscriberCount,
      videoCount,
      viewCount,
      customUrl
    );
  }

  return { channelId, channelTitle };
}

/**
 * Get all connected accounts.
 */
function getAccounts() {
  try {
    return db.prepare('SELECT id, channel_id, channel_title, token_type, scope, expiry_date, thumbnail_url, subscriber_count, video_count, view_count, custom_url, created_at, updated_at FROM youtube_accounts ORDER BY id DESC').all();
  } catch (e) {
    return [];
  }
}

/**
 * Get account by id, or latest.
 */
function getAccount(id) {
  if (id) {
    return db.prepare('SELECT * FROM youtube_accounts WHERE id=?').get(id) || null;
  }
  return db.prepare('SELECT * FROM youtube_accounts ORDER BY id DESC LIMIT 1').get() || null;
}

/**
 * Build authenticated client.
 */
function getAuthedClient(id) {
  const acc = getAccount(id);
  if (!acc || !acc.refresh_token) return null;

  const oauth2 = buildOAuthClient();
  oauth2.setCredentials({
    access_token: decryptSecret(acc.access_token),
    refresh_token: decryptSecret(acc.refresh_token),
    token_type: acc.token_type || 'Bearer',
    scope: acc.scope,
    expiry_date: acc.expiry_date,
  });

  oauth2.on('tokens', (newTokens) => {
    try {
      db.prepare(`UPDATE youtube_accounts SET
        access_token = COALESCE(?, access_token),
        refresh_token = COALESCE(?, refresh_token),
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

  return oauth2;
}

/**
 * Quick status check.
 */
function getStatus() {
  const accounts = getAccounts();
  const acc = accounts[0] || null;
  if (!acc) return { connected: false, configured: isConfigured(), accounts: [] };
  return {
    connected: true,
    configured: true,
    channelId: acc.channel_id,
    channelTitle: acc.channel_title,
    connectedAt: acc.created_at,
    accounts,
  };
}

/**
 * Disconnect an account (or all).
 */
async function disconnect(id) {
  const acc = getAccount(id);
  if (!acc) return { ok: true, alreadyDisconnected: true };

  let revokeError = null;
  if (acc.refresh_token) {
    try {
      const oauth2 = buildOAuthClient();
      oauth2.setCredentials({ refresh_token: decryptSecret(acc.refresh_token) });
      await oauth2.revokeToken(decryptSecret(acc.refresh_token));
    } catch (e) {
      revokeError = e.message;
    }
  }

  if (id) {
    db.prepare('DELETE FROM youtube_accounts WHERE id=?').run(id);
  } else {
    db.prepare('DELETE FROM youtube_accounts').run();
  }
  return { ok: true, revokeError };
}

function reconcileOnBoot() {}

module.exports = {
  SCOPES,
  isConfigured,
  getAuthUrl,
  exchangeCodeAndStore,
  getAccounts,
  getAccount,
  getAuthedClient,
  getStatus,
  disconnect,
  reconcileOnBoot,
};
