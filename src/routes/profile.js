// Profile page — read-only personal dashboard. Account management
// (edit username, change password, manage other users) lives at /users
// to keep a single source of truth.
const express = require('express');
const { db } = require('../db');
const youtubeManager = require('../youtubeManager');
const aiService = require('../aiService');
const { encryptSecret, decryptSecret } = require('../secretBox');
const { audit } = require('../audit');

const router = express.Router();

router.get('/', (req, res) => {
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

  // Linked YouTube account (if any).
  let youtube = { connected: false };
  try {
    const acc = youtubeManager.getAccount();
    if (acc) {
      youtube = {
        connected: true,
        channelTitle: acc.channel_title,
        channelId: acc.channel_id,
        connectedAt: acc.created_at,
      };
    }
  } catch (_) {}

  // Fetch AI Integration Settings
  const aiSettings = {};
  try {
    const settingsRows = db.prepare('SELECT key, value FROM settings').all();
    settingsRows.forEach(row => {
      aiSettings[row.key] = row.value;
    });
  } catch (_) {}
  // Never render the stored API key back to the browser; the form only
  // needs to know whether one is set (empty field = keep existing).
  aiSettings.ai_api_key_set = !!aiSettings.ai_api_key;
  delete aiSettings.ai_api_key;

  res.render('profile', {
    user,
    stats,
    youtube,
    aiSettings,
    error: req.query.error || null,
    notice: req.query.notice || null,
  });
});

// Save AI settings
router.post('/ai-settings', (req, res) => {
  audit(req, 'settings.ai-save');
  const { ai_provider, ai_base_url, ai_api_key, ai_model } = req.body;
  try {
    // https + public host only: requests to this URL carry the API key.
    const baseUrl = aiService.validateAiBaseUrl(
      ai_base_url || 'https://generativelanguage.googleapis.com'
    );
    const upsertSetting = db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)');
    upsertSetting.run('ai_provider', ai_provider || 'gemini');
    upsertSetting.run('ai_base_url', baseUrl);
    // Empty field = keep the stored key (it is never sent to the browser).
    if (ai_api_key && String(ai_api_key).trim()) {
      upsertSetting.run('ai_api_key', encryptSecret(String(ai_api_key).trim()));
    }
    upsertSetting.run('ai_model', ai_model || 'gemini-1.5-flash');
    res.redirect('/profile?notice=Pengaturan+AI+berhasil+disimpan');
  } catch (err) {
    console.error('Error saving AI settings:', aiService.redactErrorMessage(err));
    res.redirect('/profile?error=' + encodeURIComponent(
      'Gagal menyimpan pengaturan AI: ' + aiService.redactErrorMessage(err)
    ));
  }
});

// Test AI settings connection
router.post('/test-ai', async (req, res) => {
  const { ai_provider, ai_base_url, ai_api_key, ai_model } = req.body;
  try {
    // Empty field = test with the stored key (never sent to browser).
    let apiKey = ai_api_key && String(ai_api_key).trim();
    if (!apiKey) {
      const row = db.prepare("SELECT value FROM settings WHERE key='ai_api_key'").get();
      apiKey = row ? (decryptSecret(row.value) || '') : '';
    }
    await aiService.testConnection(ai_provider, ai_base_url, apiKey, ai_model);
    res.json({ ok: true });
  } catch (err) {
    console.error('Error testing AI settings:', aiService.redactErrorMessage(err));
    res.status(400).json({ ok: false, error: aiService.redactErrorMessage(err) || 'Koneksi gagal' });
  }
});

// Backward-compat: any old form/link posting to /profile or
// /profile/password is forwarded to the canonical /users/me handlers.
router.post('/', (req, res, next) => {
  req.url = '/me';
  res.redirect(307, '/users/me');
});
router.post('/password', (req, res) => {
  res.redirect(307, '/users/me/password');
});

module.exports = router;
