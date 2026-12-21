const { audit } = require('../audit');
const express = require('express');
const crypto = require('crypto');
const youtubeManager = require('../youtubeManager');
const youtubeUploader = require('../youtubeUploader');
const multer = require('multer');
const { db } = require('../db');
const { guardNumericParams, parseOptionalId } = require('../inputUtils');
const { validatePostedFields } = require('../postedFields');

// The upload modal historically sent FormData (multipart) while the app
// only parsed urlencoded bodies, so title/privacy/category silently
// vanished. The client now sends urlencoded, and this parser also
// accepts multipart field-only posts so a stale cached page still works.
const parseFields = multer({ limits: { fields: 32, fieldSize: 64 * 1024 } }).none();
function parseFieldsIfMultipart(req, res, next) {
  const ct = String(req.headers['content-type'] || '');
  if (!ct.startsWith('multipart/form-data')) return next();
  return parseFields(req, res, next);
}

const router = express.Router();
// Path ids digit-only: /youtube/validate/1e3 must not target
// account 1000 (jobId stays a string id, unguarded).
guardNumericParams(router, ['id', 'videoId', 'uploadId'], {
  // Handlers below bind ids exactly (BigInt/string), so an
  // int64 decimal-string id is canonical, never rounded.
  exact: ['id', 'videoId', 'uploadId'],
  back: (req) => (req.path.includes('/upload') ? '/videos' : '/youtube'),
  label: (name) => (name === 'videoId' ? 'Video'
    : name === 'uploadId' ? 'Upload' : 'Channel YouTube'),
});
// Express 4 does not catch async handler rejections: a DB throw
// would hang the request instead of reaching the 500 error handler.
const asyncHandler = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

router.get('/', asyncHandler(async (req, res) => {
  // "Connected" must be validated against the API, not just a DB row.
  // Stale-only (TTL applies to valid/invalid/unknown alike) and
  // parallel; forced re-validation is the explicit button below.
  try { await youtubeManager.refreshValidationIfStale(); } catch (_) {}
  const configured = youtubeManager.isConfigured();
  const status = youtubeManager.getStatus();
  const accounts = youtubeManager.getAccounts();
  let templates = [];
  try {
    const { displayId, normalizeRow } = require('../exactId');
    templates = db.prepare('SELECT * FROM youtube_templates ORDER BY id DESC')
      .safeIntegers(true).all().map((t) => {
        normalizeRow(t);
        t.id = displayId(t.id);
        return t;
      });
  } catch (_) {
    templates = [];
  }

  // Credential status for the panel form: source + masked Client ID
  // + redirect URI only — the secret never reaches the view.
  const credentials = youtubeManager.getCredentialsStatus();
  // Default redirect URI from the origin the admin is actually
  // using right now, so the value registered in Google Cloud
  // matches this panel address.
  const host = req.get('host');
  const defaultRedirectUri = host
    ? req.protocol + '://' + host + '/youtube/callback'
    : '/youtube/callback';
  // URL Branding Google Auth Platform dari origin yang sama persis
  // dengan redirect URI di atas (req.protocol menghormati
  // X-Forwarded-Proto hanya dari proxy tepercaya, sama seperti
  // redirect URI; host hanya ditampilkan ke admin yang login dan
  // di-escape EJS, tidak dipakai untuk redirect/keputusan keamanan).
  const panelOrigin = host ? req.protocol + '://' + host : '';
  // Authorized domain = hostname tanpa port (domain yang harus
  // diverifikasi kepemilikannya di Search Console).
  const panelDomain = host
    ? host.replace(/:\d+$/, '').replace(/^\[(.*)\]$/, '$1')
    : '';

  res.render('youtube', {
    title: 'YouTube API',
    activeNav: 'youtube',
    activePath: 'youtube',
    configured,
    credentials,
    defaultRedirectUri,
    panelOrigin,
    panelDomain,
    status,
    accounts,
    templates,
    error: req.query.error || null,
    notice: req.query.notice || null,
  });
}));

// Save OAuth app credentials from the panel form. Admin-only via
// requireAuth on the router mount + global CSRF middleware, like
// every other mutating form. The secret is stored encrypted and
// never echoed back (not in the redirect, audit log, or HTML).
router.post('/credentials', (req, res) => {
  const posted = validatePostedFields(db, req.body || {}, { req });
  if (posted.error) {
    return res.redirect('/youtube?error=' + encodeURIComponent(posted.error));
  }
  try {
    youtubeManager.savePanelCredentials({
      clientId: req.body ? req.body.client_id : undefined,
      clientSecret: req.body ? req.body.client_secret : undefined,
      redirectUri: req.body ? req.body.redirect_uri : undefined,
    });
  } catch (e) {
    return res.redirect('/youtube?error=' + encodeURIComponent(e.message));
  }
  audit(req, 'youtube.credentials.save', 'source=panel');
  return res.redirect('/youtube?notice=' + encodeURIComponent(
    'Kredensial OAuth YouTube tersimpan dari panel dan langsung berlaku '
    + 'tanpa restart. Sekarang klik Login dengan YouTube.'));
});

// Delete panel credentials: falls back to .env, or unset. Linked
// channel tokens are NOT touched.
router.post('/credentials/delete', (req, res) => {
  const posted = validatePostedFields(db, req.body || {}, { req });
  if (posted.error) {
    return res.redirect('/youtube?error=' + encodeURIComponent(posted.error));
  }
  let result;
  try {
    result = youtubeManager.deletePanelCredentials();
  } catch (e) {
    return res.redirect('/youtube?error=' + encodeURIComponent(e.message));
  }
  audit(req, 'youtube.credentials.delete', 'source=panel');
  const note = !result.existed
    ? 'Tidak ada kredensial panel yang tersimpan.'
    : result.status.source === 'env'
      ? 'Kredensial panel dihapus. Panel sekarang memakai kredensial dari .env.'
      : 'Kredensial panel dihapus. Kredensial OAuth YouTube sekarang belum diset.';
  return res.redirect('/youtube?notice=' + encodeURIComponent(note));
});

// Step 1 of OAuth: redirect to Google consent screen.
router.get('/connect', (req, res) => {
  if (!youtubeManager.isConfigured()) {
    return res.redirect('/youtube?error=' + encodeURIComponent(
      'Kredensial OAuth YouTube belum diset. Isi form kredensial di halaman ini dulu, lalu klik Login dengan YouTube.'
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
router.get('/callback', asyncHandler(async (req, res) => {
  const { code, error: oauthError, error_description, state } = req.query;

  // Verify OAuth state (anti account-linking CSRF). One-time use:
  // clear it whatever happens next.
  const expectedState = req.session ? req.session.youtubeOauthState : null;
  if (req.session) delete req.session.youtubeOauthState;
  // Compare BYTE lengths: a multibyte state with the same character
  // count as the expected hex state has more bytes, and
  // timingSafeEqual throws on unequal buffer lengths (crashing the
  // callback instead of rejecting the state).
  const stateBuf = state ? Buffer.from(String(state)) : null;
  const expectedBuf = expectedState ? Buffer.from(String(expectedState)) : null;
  const stateOk = !!stateBuf && !!expectedBuf
    && stateBuf.length === expectedBuf.length
    && crypto.timingSafeEqual(stateBuf, expectedBuf);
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
}));

// Explicit forced re-validation (ignores TTL) for one channel.
router.post('/validate/:id', async (req, res) => {
  const postedValidate = validatePostedFields(db, req.body || {}, { req });
  if (postedValidate.error) {
    return res.redirect('/youtube?error=' + encodeURIComponent(postedValidate.error));
  }
  audit(req, 'youtube.validate', 'id=' + req.params.id);
  try {
    const v = await youtubeManager.validateAccount(req.params.id);
    if (v.ok) {
      return res.redirect('/youtube?notice=' + encodeURIComponent('Channel terverifikasi terhubung'));
    }
    return res.redirect('/youtube?error=' + encodeURIComponent(
      'Validasi channel gagal (' + v.state + ')' + (v.error ? ': ' + v.error : '')));
  } catch (e) {
    return res.redirect('/youtube?error=' + encodeURIComponent(e.message));
  }
});

router.post('/disconnect/:id?', async (req, res) => {
  let targetId = req.params.id || null;
  // A body id is validated even when the path already names the
  // channel: id=banana (or a different id) posted alongside used to
  // be ignored while the disconnect reported success. A ghost id
  // that matches the path stays idempotent ("Sudah terputus").
  if (req.body && req.body.id !== undefined && req.body.id !== '') {
    const parsed = parseOptionalId(req.body.id, { exact: true });
    if (parsed.error || !parsed.id) {
      return res.redirect('/youtube?error=' + encodeURIComponent(
        'Channel YouTube tidak valid: harus berupa id angka'));
    }
    if (targetId && String(targetId) !== String(parsed.id)) {
      return res.redirect('/youtube?error=' + encodeURIComponent(
        'Channel YouTube tidak cocok antara alamat dan form. Tidak ada yang diputuskan.'));
    }
    targetId = parsed.id;
  }
  const posted = validatePostedFields(db, req.body || {}, { req, skip: ['id'], allowGhostId: true, exactIdFields: ['account_id', 'template_id'] });
  if (posted.error) {
    return res.redirect('/youtube?error=' + encodeURIComponent(posted.error));
  }
  audit(req, 'youtube.disconnect', 'id=' + (targetId || 'all'));
  try {
    // With an id: revoke + remove exactly that channel. Without: revoke
    // every channel's own token; a channel whose revoke fails keeps its
    // row so the token stays revocable from this panel.
    const result = await youtubeManager.disconnect(targetId);
    let note;
    if (result.alreadyDisconnected) {
      note = 'Sudah terputus';
    } else if (result.failed && result.failed.length) {
      note = 'Sebagian channel belum terputus (revoke token gagal, koneksi dipertahankan agar bisa dicoba lagi): ' +
        result.failed.map((f) => '#' + f.id + ' ' + f.error).join('; ') +
        (result.disconnectedIds.length ? '. Channel lain berhasil diputuskan.' : '');
    } else {
      note = result.disconnectedIds.length > 1
        ? result.disconnectedIds.length + ' channel YouTube berhasil diputuskan'
        : 'Koneksi channel YouTube berhasil diputuskan';
    }
    res.redirect('/youtube?notice=' + encodeURIComponent(note));
  } catch (e) {
    res.redirect('/youtube?error=' + encodeURIComponent(e.message));
  }
});

// Template management
router.post('/templates', (req, res) => {
  const postedTpl = validatePostedFields(db, req.body || {}, { req });
  if (postedTpl.error) {
    return res.redirect('/youtube?error=' + encodeURIComponent(postedTpl.error));
  }
  try {
    const { title, description, tags, privacy } = req.body;
    if (!title || !title.trim()) {
      return res.redirect('/youtube?error=' + encodeURIComponent('Nama template wajib diisi'));
    }
    if (privacy && !['private', 'unlisted', 'public'].includes(privacy)) {
      return res.redirect('/youtube?error=' + encodeURIComponent('Privasi template tidak valid'));
    }
    // category_id / is_ai_content were strict-validated above
    // (whitelist + boolean); store the parsed values, never a
    // re-interpretation ('true' used to be stored as 0).
    db.prepare(`INSERT INTO youtube_templates (title, description, tags, category_id, privacy, is_ai_content)
      VALUES (?, ?, ?, ?, ?, ?)`).run(
      title.trim(),
      description || null,
      tags || null,
      postedTpl.numbers.category_id || '10',
      privacy || 'public',
      postedTpl.booleans.is_ai_content === 1 ? 1 : 0
    );
    res.redirect('/youtube?notice=' + encodeURIComponent('Template YouTube berhasil disimpan'));
  } catch (e) {
    res.redirect('/youtube?error=' + encodeURIComponent(e.message));
  }
});

router.post('/templates/:id/delete', (req, res) => {
  const postedTplDel = validatePostedFields(db, req.body || {}, { req });
  if (postedTplDel.error) {
    return res.redirect('/youtube?error=' + encodeURIComponent(postedTplDel.error));
  }
  try {
    const tplCount = db.prepare(
      'SELECT COUNT(*) AS c FROM youtube_templates WHERE id IS CAST(? AS INTEGER)')
      .get(req.params.id).c;
    if (tplCount > 1) {
      console.error('[youtube] Hapus template ditolak: id '
        + req.params.id + ' cocok dengan ' + tplCount
        + ' baris youtube_templates; perbaiki id duplikat itu manual.');
      return res.redirect('/youtube?error=' + encodeURIComponent(
        'Template ambigu (id duplikat). Perbaiki data template manual.'));
    }
    const deleted = db.prepare(
      'DELETE FROM youtube_templates WHERE id IS CAST(? AS INTEGER)')
      .run(req.params.id);
    if (deleted.changes === 0) {
      return res.redirect('/youtube?error=' + encodeURIComponent('Template tidak ditemukan'));
    }
    res.redirect('/youtube?notice=' + encodeURIComponent('Template berhasil dihapus'));
  } catch (e) {
    res.redirect('/youtube?error=' + encodeURIComponent(e.message));
  }
});

// -- Upload routes --------------------------------------------------------

router.post('/upload/:videoId', parseFieldsIfMultipart, async (req, res) => {
  const videoId = req.params.videoId;
  const body = req.body || {};
  audit(req, 'youtube.upload', 'videoId=' + videoId + ' accountId=' + (body.account_id || '-'));
  const wantsJson = req.xhr || (req.headers.accept || '').includes('application/json');
  try {
    const postedUpload = validatePostedFields(db, body,
      { req, exactIdFields: ['account_id', 'template_id'],
        exactBareId: true });
    if (postedUpload.error) throw new Error(postedUpload.error);
    for (const field of ['account_id', 'template_id']) {
      if (body[field] !== undefined && body[field] !== ''
          && parseOptionalId(body[field], { exact: true }).error) {
        throw new Error('Pilihan channel/template tidak valid: harus berupa id angka');
      }
    }
    // Validate the chosen channel (or the only channel) if its last
    // validation is stale, so upload never trusts a bare DB row.
    let candidateId = body.account_id || null;
    if (!candidateId) {
      const accounts = youtubeManager.getAccounts();
      if (accounts.length === 1) candidateId = accounts[0].id;
    }
    if (candidateId) {
      const v = await youtubeManager.validateAccount(candidateId, { ifStale: true });
      if (!v.ok) {
        throw new Error('Channel YouTube belum terverifikasi terhubung' +
          (v.error ? ' (' + v.error + ')' : '') + '. Periksa halaman YouTube.');
      }
    }
    // Undefined = "not supplied" (template/default applies); a supplied
    // empty string is the user's explicit choice and is kept.
    const opt = (v) => (v === undefined ? undefined : v);
    const result = youtubeUploader.start(videoId, {
      accountId: opt(body.account_id),
      templateId: opt(body.template_id),
      title: opt(body.title),
      description: opt(body.description),
      tags: opt(body.tags),
      privacy: opt(body.privacy),
      categoryId: body.category_id !== undefined
        ? postedUpload.numbers.category_id : undefined,
      // Checkbox semantics: marker present (strict boolean, junk
      // rejected above) => unchecked means explicit "bukan konten
      // AI"; no marker => template/default decides. The stored
      // value is the validator-parsed boolean: 'true' means 1.
      isAiContent: postedUpload.booleans.is_ai_content_present === 1
        ? postedUpload.booleans.is_ai_content === 1
        : (body.is_ai_content !== undefined
          ? postedUpload.booleans.is_ai_content === 1 : undefined),
    });
    if (wantsJson) {
      return res.json({ ok: true, jobId: result.jobId, uploadId: result.uploadId });
    }
    res.redirect('/videos?notice=' + encodeURIComponent(
      'Upload YouTube dimulai — pantau progres di baris video'
    ));
  } catch (e) {
    if (wantsJson) {
      return res.status(400).json({ ok: false, error: e.message });
    }
    res.redirect('/videos?error=' + encodeURIComponent(e.message));
  }
});

router.post('/uploads/:uploadId/resume', async (req, res) => {
  const wantsJson = req.xhr || (req.headers.accept || '').includes('application/json');
  const postedResume = validatePostedFields(db, req.body || {}, { req });
  if (postedResume.error) {
    if (wantsJson) return res.status(400).json({ ok: false, error: postedResume.error });
    return res.redirect('/videos?error=' + encodeURIComponent(postedResume.error));
  }
  audit(req, 'youtube.resume', 'uploadId=' + req.params.uploadId);
  try {
    // resume() re-validates the target account before continuing.
    const result = await youtubeUploader.resume(req.params.uploadId);
    if (wantsJson) return res.json({ ok: true, jobId: result.jobId, uploadId: result.uploadId });
    res.redirect('/videos?notice=' + encodeURIComponent('Upload YouTube dilanjutkan dari sesi sebelumnya'));
  } catch (e) {
    if (wantsJson) return res.status(400).json({ ok: false, error: e.message });
    res.redirect('/videos?error=' + encodeURIComponent(e.message));
  }
});

router.get('/upload/:jobId/progress', (req, res) => {
  const p = youtubeUploader.getProgress(req.params.jobId);
  if (!p) return res.status(404).json({ ok: false, error: 'Job not found or expired' });
  res.json({ ok: true, ...p });
});

router.post('/upload/:jobId/cancel', (req, res) => {
  audit(req, 'youtube.cancel', 'jobId=' + req.params.jobId);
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
