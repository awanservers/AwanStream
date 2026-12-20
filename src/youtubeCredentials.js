'use strict';
// YouTube OAuth app credentials (Client ID / Client Secret /
// Redirect URI), entered from the panel (halaman YouTube) or, as a
// fallback, from .env (YOUTUBE_CLIENT_ID / YOUTUBE_CLIENT_SECRET /
// YOUTUBE_REDIRECT_URI).
//
// Panel credentials win over .env. The Client Secret is stored in
// the settings table ONLY encrypted (secretBox AES-256-GCM, same
// mechanism as stream keys / YouTube tokens) and is never sent back
// to the client, written to a log, or included in an audit line.
// Nothing is cached at boot: every read goes to the DB / env, so
// saving or deleting credentials in the panel takes effect in the
// same process without a restart.
const { db } = require('./db');
const { encryptSecret, decryptSecret, isEncrypted } = require('./secretBox');

const KEY_CLIENT_ID = 'youtube_oauth_client_id';
const KEY_CLIENT_SECRET = 'youtube_oauth_client_secret';
const KEY_REDIRECT_URI = 'youtube_oauth_redirect_uri';
const ALL_KEYS = [KEY_CLIENT_ID, KEY_CLIENT_SECRET, KEY_REDIRECT_URI];

const CLIENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.apps\.googleusercontent\.com$/;
const MAX_CLIENT_ID_LEN = 255;
const MAX_SECRET_LEN = 512;
const MAX_REDIRECT_LEN = 2048;

// Read one settings key. Returns { present, value, ambiguous }:
// duplicate rows with different values (legacy table without the
// primary key) are ambiguous — never guess which secret is real.
function readSetting(key) {
  let rows;
  try {
    rows = db.prepare('SELECT value FROM settings WHERE key = ?').all(key);
  } catch (_) {
    return { present: false, value: null, ambiguous: false, unreadable: true };
  }
  if (!rows.length) return { present: false, value: null, ambiguous: false };
  const values = rows.map((r) => r.value);
  const distinct = [...new Set(values.map((v) => (v == null ? null : String(v))))];
  if (distinct.length > 1) return { present: true, value: null, ambiguous: true };
  const value = values[0];
  return {
    present: true,
    value: typeof value === 'string' ? value : null,
    ambiguous: typeof value !== 'string' && value != null,
  };
}

// Panel credentials as stored. state:
//   'none'   — nothing stored in the panel
//   'ok'     — complete and the secret decrypts
//   'broken' — rows exist but incomplete / ambiguous / the secret
//              no longer decrypts (SESSION_SECRET/ENCRYPTION_KEY
//              changed). Broken panel credentials do NOT silently
//              fall back to .env: that would quietly switch the
//              OAuth client under already-linked channels. The UI
//              tells the admin to re-enter or delete them.
function readPanelCredentials() {
  const id = readSetting(KEY_CLIENT_ID);
  const secret = readSetting(KEY_CLIENT_SECRET);
  const redirect = readSetting(KEY_REDIRECT_URI);
  if (!id.present && !secret.present && !redirect.present) {
    return { state: 'none' };
  }
  const clientId = id.value ? id.value.trim() : '';
  const redirectUri = redirect.value ? redirect.value.trim() : '';
  // Panel secret wajib ciphertext secretBox. Plaintext di settings
  // (legacy / suntikan manual) BUKAN kredensial aktif normal:
  // status rusak jujur, admin isi ulang / hapus. decryptSecret
  // pass-through plaintext hanya untuk kolom token/key lama yang
  // dimigrasi migrateSecrets() — settings tidak termasuk migrasi
  // itu, jadi jangan warisi kelonggarannya di sini.
  const clientSecret = secret.value && isEncrypted(secret.value)
    ? decryptSecret(secret.value) : null;
  if (id.ambiguous || secret.ambiguous || redirect.ambiguous
    || !clientId || !redirectUri || !clientSecret) {
    return { state: 'broken' };
  }
  return { state: 'ok', clientId, clientSecret, redirectUri };
}

function readEnvCredentials() {
  const clientId = (process.env.YOUTUBE_CLIENT_ID || '').trim();
  const clientSecret = (process.env.YOUTUBE_CLIENT_SECRET || '').trim();
  const redirectUri = (process.env.YOUTUBE_REDIRECT_URI || '').trim();
  if (!clientId || !clientSecret || !redirectUri) return null;
  return { clientId, clientSecret, redirectUri };
}

/**
 * Effective credentials right now: panel first, .env fallback.
 * Returns { clientId, clientSecret, redirectUri, source } or null.
 * Server-side only — clientSecret must never reach a response/log.
 */
function getEffectiveCredentials() {
  const panel = readPanelCredentials();
  if (panel.state === 'ok') {
    return {
      clientId: panel.clientId,
      clientSecret: panel.clientSecret,
      redirectUri: panel.redirectUri,
      source: 'panel',
    };
  }
  if (panel.state === 'broken') return null;
  const env = readEnvCredentials();
  if (env) return { ...env, source: 'env' };
  return null;
}

function maskClientId(clientId) {
  if (!clientId) return null;
  const suffix = '.apps.googleusercontent.com';
  if (clientId.endsWith(suffix) && clientId.length > suffix.length) {
    const local = clientId.slice(0, -suffix.length);
    const head = local.slice(0, 4);
    const tail = local.length > 6 ? local.slice(-2) : '';
    return head + '••••' + tail + suffix;
  }
  return clientId.slice(0, 2) + '••••' + clientId.slice(-2);
}

/**
 * Safe status for the panel UI. Never contains the secret; the
 * Client ID is masked. source: 'panel' | 'env' | 'panel-broken' |
 * null (belum diset).
 */
function getCredentialsStatus() {
  const panel = readPanelCredentials();
  const env = readEnvCredentials();
  const effective = panel.state === 'ok'
    ? { ...panel, source: 'panel' }
    : panel.state === 'broken'
      ? null
      : env
        ? { ...env, source: 'env' }
        : null;
  return {
    source: panel.state === 'broken'
      ? 'panel-broken'
      : effective
        ? effective.source
        : null,
    configured: !!effective,
    panelSet: panel.state === 'ok',
    panelBroken: panel.state === 'broken',
    envSet: !!env,
    clientIdMasked: effective ? maskClientId(effective.clientId) : null,
    redirectUri: effective ? effective.redirectUri : null,
  };
}

/**
 * Validate panel form input. Returns { value } with trimmed fields
 * or { error } with a clear Indonesian message. Error messages
 * never echo the submitted secret (or any submitted value).
 */
function validateCredentialsInput(input) {
  const raw = input || {};
  for (const field of ['clientId', 'clientSecret', 'redirectUri']) {
    if (raw[field] !== undefined && raw[field] !== null
      && typeof raw[field] !== 'string') {
      return { error: 'Form kredensial tidak valid. Isi Client ID, Client Secret, dan Redirect URI sebagai teks biasa.' };
    }
  }
  const clientId = (raw.clientId || '').trim();
  const clientSecret = (raw.clientSecret || '').trim();
  const redirectUri = (raw.redirectUri || '').trim();

  if (!clientId) return { error: 'Client ID wajib diisi.' };
  if (clientId.length > MAX_CLIENT_ID_LEN || !CLIENT_ID_RE.test(clientId)) {
    return {
      error: 'Format Client ID tidak wajar. Client ID OAuth Google berakhiran '
        + '.apps.googleusercontent.com — salin persis dari Google Cloud Console.',
    };
  }
  if (!clientSecret) return { error: 'Client Secret wajib diisi.' };
  if (clientSecret.startsWith('enc:')) {
    // secretBox.encryptSecret pass-through nilai berprefix enc:v1:
    // (dianggap sudah terenkripsi). Secret kiriman admin berprefix
    // itu akan tersimpan persis sebagai plaintext di DB. Tolak di
    // sini; pesan tidak menggemakan nilai yang dikirim.
    return {
      error: 'Client Secret tidak wajar (berawalan enc:). '
        + 'Salin Client Secret persis dari Google Cloud Console, '
        + 'bukan nilai terenkripsi dari database.',
    };
  }
  if (clientSecret.length > MAX_SECRET_LEN || /\s/.test(clientSecret)) {
    return {
      error: 'Client Secret tidak wajar (terlalu panjang atau mengandung spasi). '
        + 'Salin persis dari Google Cloud Console.',
    };
  }
  if (!redirectUri) return { error: 'Redirect URI wajib diisi.' };
  if (redirectUri.length > MAX_REDIRECT_LEN) {
    return { error: 'Redirect URI terlalu panjang.' };
  }
  let url;
  try {
    url = new URL(redirectUri);
  } catch (_) {
    return { error: 'Redirect URI bukan URL yang valid. Contoh: https://panel-anda.example/youtube/callback' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { error: 'Redirect URI harus diawali http:// atau https://.' };
  }
  if (!url.hostname || url.username || url.password) {
    return { error: 'Redirect URI tidak valid: host wajib ada dan tidak boleh berisi username/password.' };
  }
  // URL parser menormalisasi /youtube/./callback menjadi
  // /youtube/callback dan membuang '?' kosong; nilai mentah yang
  // disimpan/didaftarkan ke Google harus persis, jadi tolak bentuk
  // mentah yang tidak persis itu juga.
  if (/\/\.{1,2}(\/|$)/.test(redirectUri) || /%2e/i.test(redirectUri)) {
    return {
      error: 'Path Redirect URI harus persis /youtube/callback '
        + '(tanpa segmen . atau ..).',
    };
  }
  if (url.pathname !== '/youtube/callback') {
    return {
      error: 'Path Redirect URI harus persis /youtube/callback '
        + '(tanpa slash tambahan di akhir).',
    };
  }
  if (url.search || url.hash || redirectUri.includes('?')
    || redirectUri.includes('#')) {
    return { error: 'Redirect URI tidak boleh berisi query (?) atau fragment (#).' };
  }
  return { value: { clientId, clientSecret, redirectUri } };
}

// Fingerprint efektif untuk membandingkan kredensial sebelum/sesudah
// perubahan (di memori saja, tidak pernah dilog/dikirim).
function effectiveFingerprint() {
  const eff = getEffectiveCredentials();
  return eff
    ? [eff.clientId, eff.clientSecret, eff.redirectUri].join('\n')
    : null;
}

/**
 * Tandai validasi semua channel basi. Validasi kemarin dilakukan di
 * bawah kredensial OAuth lama; sesudah Client ID/Secret diganti atau
 * kredensial dihapus, label TERVERIFIKASI/connected tidak boleh
 * hidup dari cache TTL 10 menit. last_validated_at=NULL membuat
 * validationIsStale() benar untuk semua state, jadi halaman YouTube
 * memvalidasi ulang dan halaman lain berhenti melabeli terverifikasi
 * sampai itu terjadi.
 *
 * Dipanggil DI DALAM transaksi simpan/hapus: bila UPDATE diabaikan
 * diam-diam (trigger RAISE(IGNORE)) verifikasi di sini throw dan
 * seluruh transaksi rollback — kredensial lama utuh, bukan berubah
 * dengan cache validasi lama yang masih segar. Tabel/kolom yang
 * tidak ada (skema eksotis tanpa youtube_accounts) dilewati: tidak
 * ada channel yang bisa terlabeli, dan getStatus/isValidated tetap
 * mewajibkan isConfigured().
 */
function invalidateChannelValidation() {
  let obj = null;
  try {
    obj = db.prepare("SELECT type FROM sqlite_master WHERE name = 'youtube_accounts' COLLATE NOCASE AND type != 'trigger'").get() || null;
  } catch (_) { return; }
  if (!obj || obj.type !== 'table') return;
  let cols;
  try {
    cols = db.prepare('PRAGMA table_xinfo("youtube_accounts")').all();
  } catch (_) { return; }
  const col = (name) => cols.find((c) => String(c.name).toLowerCase() === name);
  const stateCol = col('validation_state');
  const atCol = col('last_validated_at');
  if (!stateCol || !atCol || atCol.hidden === 2 || atCol.hidden === 3) return;
  db.prepare('UPDATE youtube_accounts SET last_validated_at = NULL').run();
  const fresh = db.prepare(
    'SELECT COUNT(*) AS c FROM youtube_accounts WHERE last_validated_at IS NOT NULL'
  ).get().c;
  if (fresh > 0) {
    const err = new Error('Perubahan kredensial YouTube tidak terverifikasi '
      + '(validasi channel lama tidak bisa ditandai basi). '
      + 'Periksa skema/trigger tabel youtube_accounts, lalu coba lagi.');
    err.code = 'YOUTUBE_CREDENTIALS_UNVERIFIED';
    throw err;
  }
}

/**
 * Store panel credentials, secret encrypted. Throws with a clear
 * message (never containing the secret) when encryption is not
 * possible or the write cannot be verified.
 */
function savePanelCredentials(input) {
  const checked = validateCredentialsInput(input);
  if (checked.error) {
    const err = new Error(checked.error);
    err.code = 'YOUTUBE_CREDENTIALS_INVALID';
    throw err;
  }
  const { clientId, clientSecret, redirectUri } = checked.value;
  const encrypted = encryptSecret(clientSecret);
  if (!isEncrypted(encrypted) || encrypted === clientSecret) {
    // secretBox passes plaintext through when no SESSION_SECRET /
    // ENCRYPTION_KEY is set. Refuse: the secret must never land in
    // the DB as plaintext.
    throw new Error(
      'Client Secret tidak bisa disimpan terenkripsi karena SESSION_SECRET '
      + 'belum diset di server. Set SESSION_SECRET di .env lalu restart, '
      + 'kemudian isi form ini lagi.');
  }
  const beforeFingerprint = effectiveFingerprint();
  try {
    db.transaction(() => {
      const del = db.prepare('DELETE FROM settings WHERE key = ?');
      const ins = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)');
      for (const key of ALL_KEYS) del.run(key);
      ins.run(KEY_CLIENT_ID, clientId);
      ins.run(KEY_CLIENT_SECRET, encrypted);
      ins.run(KEY_REDIRECT_URI, redirectUri);
      // Verify INSIDE the transaction (a RAISE(IGNORE) trigger makes
      // writes a silent no-op): what reads back must decrypt to
      // exactly what was submitted. Throwing here rolls back, so a
      // failed save leaves the previous credentials untouched
      // instead of destroying them before verification.
      const after = readPanelCredentials();
      if (after.state !== 'ok'
        || after.clientId !== clientId
        || after.clientSecret !== clientSecret
        || after.redirectUri !== redirectUri) {
        const err = new Error('Kredensial YouTube tidak terverifikasi tersimpan. '
          + 'Periksa skema/trigger tabel settings di database, lalu coba lagi.');
        err.code = 'YOUTUBE_CREDENTIALS_UNVERIFIED';
        throw err;
      }
      if (effectiveFingerprint() !== beforeFingerprint) {
        invalidateChannelValidation();
      }
    })();
  } catch (e) {
    if (e && e.code === 'YOUTUBE_CREDENTIALS_UNVERIFIED') throw e;
    throw new Error('Kredensial YouTube gagal disimpan ke database. '
      + 'Periksa log server, lalu coba lagi.');
  }
  return getCredentialsStatus();
}

/**
 * Remove panel credentials; effective credentials fall back to
 * .env (or unset). Returns { existed, status }.
 */
function deletePanelCredentials() {
  const before = readPanelCredentials();
  const beforeFingerprint = effectiveFingerprint();
  try {
    db.transaction(() => {
      const del = db.prepare('DELETE FROM settings WHERE key = ?');
      for (const key of ALL_KEYS) del.run(key);
      // Verify inside the transaction: a silent no-op delete rolls
      // back instead of reporting success, and a failed delete
      // leaves the old credentials (and validation cache) intact.
      const after = readPanelCredentials();
      if (after.state !== 'none') {
        const err = new Error('Kredensial YouTube dari panel tidak terverifikasi terhapus. '
          + 'Periksa skema/trigger tabel settings di database, lalu coba lagi.');
        err.code = 'YOUTUBE_CREDENTIALS_UNVERIFIED';
        throw err;
      }
      if (effectiveFingerprint() !== beforeFingerprint) {
        invalidateChannelValidation();
      }
    })();
  } catch (e) {
    if (e && e.code === 'YOUTUBE_CREDENTIALS_UNVERIFIED') throw e;
    throw new Error('Kredensial YouTube dari panel gagal dihapus. '
      + 'Periksa log server, lalu coba lagi.');
  }
  return { existed: before.state !== 'none', status: getCredentialsStatus() };
}

module.exports = {
  getEffectiveCredentials,
  getCredentialsStatus,
  validateCredentialsInput,
  savePanelCredentials,
  deletePanelCredentials,
  maskClientId,
  // Exposed for regression tests (DB key names, never values).
  _keys: { KEY_CLIENT_ID, KEY_CLIENT_SECRET, KEY_REDIRECT_URI },
};
