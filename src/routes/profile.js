// Profile page — read-only personal dashboard. Account management
// (edit username, change password, manage other users) lives at /users
// to keep a single source of truth.
const express = require('express');
const { db } = require('../db');
const youtubeManager = require('../youtubeManager');
const { validatePostedFields } = require('../postedFields');

const router = express.Router();
// Express 4 does not catch async handler rejections: a DB throw
// would hang the request instead of reaching the 500 error handler.
const asyncHandler = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

router.get('/', asyncHandler(async (req, res) => {
  // No YouTube validation here either (see routes/videos.js): profile
  // shows last known state and must not block on API timeouts.
  const user = db.prepare(`SELECT id, username, created_at, last_login_at, last_login_ip
    FROM users WHERE id=?`).get(req.session.userId);
  if (!user) return res.redirect('/logout');

  // Activity stats — shared across all admins (single-tenant model).
  const stats = {
    videos: db.prepare('SELECT COUNT(*) AS n FROM videos').get().n,
    streamSessions: db.prepare('SELECT COUNT(*) AS n FROM stream_history').get().n,
    streamSeconds: db.prepare(
      'SELECT COALESCE(SUM(duration_seconds), 0) AS s FROM stream_history'
    ).get().s,
    runningStreams: db.prepare(
      "SELECT COUNT(*) AS n FROM streams WHERE status='running'"
    ).get().n,
    storageBytes: db.prepare(
      'SELECT COALESCE(SUM(size_bytes), 0) AS s FROM videos'
    ).get().s,
  };

  // Linked YouTube account: only a freshly validated channel counts as
  // connected; an unvalidated/invalid row is reported as such.
  let youtube = { connected: false, state: 'none' };
  try {
    const status = youtubeManager.getStatus();
    if (status.connected) {
      youtube = {
        connected: true,
        state: 'valid',
        channelTitle: status.channelTitle,
        channelId: status.channelId,
        connectedAt: status.connectedAt,
      };
    } else if (status.accounts && status.accounts.length) {
      const acc = status.accounts[0];
      youtube = {
        connected: false,
        state: (acc.validation_state === 'valid'
            && (youtubeManager.validationIsStale(acc) || acc.verified === false))
          ? 'unknown' : (acc.validation_state || 'unknown'),
        channelTitle: acc.channel_title,
        channelId: acc.channel_id,
        connectedAt: acc.created_at,
      };
    }
  } catch (_) {}

  res.render('profile', {
    user,
    stats,
    youtube,
    error: req.query.error || null,
    notice: req.query.notice || null,
  });
}));

// Backward-compat: any old form/link posting to /profile or
// /profile/password is forwarded to the canonical /users/me handlers.
router.post('/', (req, res, next) => {
  // Query-string known fields would be lost in the 307 hop; the
  // body itself is re-validated by /users/me.
  const postedProfile = validatePostedFields(db, {}, { req });
  if (postedProfile.error) {
    return res.redirect('/users?error=' + encodeURIComponent(postedProfile.error));
  }
  req.url = '/me';
  res.redirect(307, '/users/me');
});
router.post('/password', (req, res) => {
  const postedProfile = validatePostedFields(db, {}, { req });
  if (postedProfile.error) {
    return res.redirect('/users?error=' + encodeURIComponent(postedProfile.error));
  }
  res.redirect(307, '/users/me/password');
});

module.exports = router;
