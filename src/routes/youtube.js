const { audit } = require('../audit');
const express = require('express');
const crypto = require('crypto');
const youtubeManager = require('../youtubeManager');
const youtubeUploader = require('../youtubeUploader');
const { db } = require('../db');

const router = express.Router();

router.get('/', (req, res) => {
  const configured = youtubeManager.isConfigured();
  const status = youtubeManager.getStatus();
  const accounts = youtubeManager.getAccounts();
  let templates = [];
  try {
    templates = db.prepare('SELECT * FROM youtube_templates ORDER BY id DESC').all();
  } catch (_) {
    templates = [];
  }

  res.render('youtube', {
    title: 'YouTube API',
    activeNav: 'youtube',
    activePath: 'youtube',
    configured,
    status,
    accounts,
    templates,
    error: req.query.error || null,
    notice: req.query.notice || null,
  });
});

// Step 1 of OAuth: redirect to Google consent screen.
router.get('/connect', (req, res) => {
  if (!youtubeManager.isConfigured()) {
    return res.redirect('/youtube?error=' + encodeURIComponent(
      'YouTube credentials belum diset di .env. Silakan set YOUTUBE_CLIENT_ID dan YOUTUBE_CLIENT_SECRET.'
    ));
  }
  try {
    const state = crypto.randomBytes(32).toString('hex');
    req.session.youtubeOauthState = state;
    const url = youtubeManager.getAuthUrl(state);
    res.redirect(url);
  } catch (e) {
    res.redirect('/youtube?error=' + encodeURIComponent(e.message));
  }
});

// Step 2 of OAuth: callback from Google with the auth code.
router.get('/callback', async (req, res) => {
  const { code, error: oauthError, error_description, state } = req.query;

  // Verify OAuth state (anti account-linking CSRF). One-time use:
  // clear it whatever happens next.
  const expectedState = req.session ? req.session.youtubeOauthState : null;
  if (req.session) delete req.session.youtubeOauthState;
  const stateOk = !!expectedState && !!state
    && String(state).length === String(expectedState).length
    && crypto.timingSafeEqual(Buffer.from(String(state)), Buffer.from(String(expectedState)));
  if (!stateOk) {
    return res.redirect('/youtube?error=' + encodeURIComponent(
      'OAuth state tidak cocok. Mulai ulang koneksi YouTube dari halaman ini.'
    ));
  }

  if (oauthError) {
    return res.redirect('/youtube?error=' + encodeURIComponent(
      `OAuth declined: ${oauthError}${error_description ? ' — ' + error_description : ''}`
    ));
  }
  if (!code) {
    return res.redirect('/youtube?error=' + encodeURIComponent('Tidak ada authorization code yang diterima'));
  }

  try {
    const { channelTitle } = await youtubeManager.exchangeCodeAndStore(String(code));
    const label = channelTitle ? ` sebagai "${channelTitle}"` : '';
    res.redirect('/youtube?notice=' + encodeURIComponent('Berhasil terhubung ke YouTube' + label));
  } catch (e) {
    res.redirect('/youtube?error=' + encodeURIComponent(
      'OAuth exchange gagal: ' + (e.message || 'unknown error')
    ));
  }
});

router.post('/disconnect/:id?', async (req, res) => {
  audit(req, 'youtube.disconnect', 'id=' + (req.params.id || 'all'));
  try {
    const targetId = req.params.id || req.body.id || null;
    const result = await youtubeManager.disconnect(targetId);
    const note = result.alreadyDisconnected
      ? 'Sudah terputus'
      : (result.revokeError
          ? 'Koneksi lokal diputus (peringatan token: ' + result.revokeError + ')'
          : 'Koneksi channel YouTube berhasil diputuskan');
    res.redirect('/youtube?notice=' + encodeURIComponent(note));
  } catch (e) {
    res.redirect('/youtube?error=' + encodeURIComponent(e.message));
  }
});

// Template management
router.post('/templates', (req, res) => {
  try {
    const { title, description, tags, category_id, privacy, is_ai_content } = req.body;
    if (!title || !title.trim()) {
      return res.redirect('/youtube?error=' + encodeURIComponent('Judul template wajib diisi'));
    }
    db.prepare(`INSERT INTO youtube_templates (title, description, tags, category_id, privacy, is_ai_content)
      VALUES (?, ?, ?, ?, ?, ?)`).run(
      title.trim(),
      description || null,
      tags || null,
      category_id || '10',
      privacy || 'public',
      is_ai_content === '1' ? 1 : 0
    );
    res.redirect('/youtube?notice=' + encodeURIComponent('Template YouTube berhasil disimpan'));
  } catch (e) {
    res.redirect('/youtube?error=' + encodeURIComponent(e.message));
  }
});

router.post('/templates/:id/delete', (req, res) => {
  try {
    db.prepare('DELETE FROM youtube_templates WHERE id=?').run(req.params.id);
    res.redirect('/youtube?notice=' + encodeURIComponent('Template berhasil dihapus'));
  } catch (e) {
    res.redirect('/youtube?error=' + encodeURIComponent(e.message));
  }
});

// -- Upload routes --------------------------------------------------------

router.post('/upload/:videoId', (req, res) => {
  const videoId = Number(req.params.videoId);
  const { title, privacy, category_id } = req.body;

  try {
    const result = youtubeUploader.start(videoId, {
      title,
      privacy,
      categoryId: category_id,
    });
    if (req.xhr || (req.headers.accept || '').includes('application/json')) {
      return res.json({ ok: true, jobId: result.jobId, uploadId: result.uploadId });
    }
    res.redirect('/videos?notice=' + encodeURIComponent(
      `YouTube upload started — check progress in video row (job ${result.jobId})`
    ));
  } catch (e) {
    if (req.xhr || (req.headers.accept || '').includes('application/json')) {
      return res.status(400).json({ ok: false, error: e.message });
    }
    res.redirect('/videos?error=' + encodeURIComponent(e.message));
  }
});

router.get('/upload/:jobId/progress', (req, res) => {
  const p = youtubeUploader.getProgress(req.params.jobId);
  if (!p) return res.status(404).json({ ok: false, error: 'Job not found or expired' });
  res.json({ ok: true, ...p });
});

router.post('/upload/:jobId/cancel', (req, res) => {
  const ok = youtubeUploader.cancel(req.params.jobId);
  if (req.xhr || (req.headers.accept || '').includes('application/json')) {
    return res.json({ ok });
  }
  return res.redirect('/videos?' + (ok ? 'notice=Upload+cancelled' : 'error=Job+not+found+or+already+finished'));
});

router.get('/uploads/active', (req, res) => {
  res.json({ jobs: youtubeUploader.listJobs() });
});

module.exports = router;
