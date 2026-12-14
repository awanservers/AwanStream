'use strict';
// Encryption at rest for secrets stored in SQLite (RTMP stream keys,
// YouTube OAuth tokens, AI API key). AES-256-GCM with a key derived
// from ENCRYPTION_KEY when set, otherwise SESSION_SECRET, via scrypt
// with a fixed application salt (the secret itself is the entropy).
//
// Stored format: enc:v1:<iv b64>:<authTag b64>:<ciphertext b64>
// Values without the prefix are legacy plaintext: decryptSecret passes
// them through so old installs keep working, and migrateSecrets()
// (called at boot) rewrites them encrypted.
//
// If SESSION_SECRET/ENCRYPTION_KEY changes, old ciphertext cannot be
// decrypted: decryptSecret returns null and logs a clear error instead
// of crashing, so the operator knows to re-enter the secret.
const crypto = require('crypto');

const PREFIX = 'enc:v1:';
let cachedKey = null;
let cachedKeySource = null;

function deriveKey() {
  const source = process.env.ENCRYPTION_KEY || process.env.SESSION_SECRET || '';
  if (!source) return null;
  if (cachedKey && cachedKeySource === source) return cachedKey;
  cachedKey = crypto.scryptSync(source, 'awanstream-secret-box-v1', 32);
  cachedKeySource = source;
  return cachedKey;
}

function isEncrypted(value) {
  return typeof value === 'string' && value.startsWith(PREFIX);
}

function encryptSecret(plain) {
  if (plain == null || plain === '') return plain;
  const value = String(plain);
  if (isEncrypted(value)) return value; // already encrypted, never double-wrap
  const key = deriveKey();
  if (!key) return value; // no secret configured (dev); production enforces SESSION_SECRET
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return PREFIX + [iv, tag, ct].map((b) => b.toString('base64')).join(':');
}

function decryptSecret(stored) {
  if (stored == null || stored === '') return stored;
  const value = String(stored);
  if (!isEncrypted(value)) return value; // legacy plaintext
  const key = deriveKey();
  if (!key) {
    console.error('[secretBox] Secret terenkripsi ditemukan tapi SESSION_SECRET/ENCRYPTION_KEY kosong.');
    return null;
  }
  try {
    const [iv, tag, ct] = value.slice(PREFIX.length).split(':').map((s) => Buffer.from(s, 'base64'));
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
  } catch (_) {
    console.error('[secretBox] Gagal mendekripsi secret — SESSION_SECRET/ENCRYPTION_KEY mungkin berubah. Masukkan ulang secret tersebut di panel.');
    return null;
  }
}

// One-time transparent migration: encrypt legacy plaintext rows.
// Idempotent; safe to run on every boot.
function migrateSecrets(db) {
  if (!deriveKey()) return;
  const jobs = [
    ['streams', 'id', 'stream_key'],
    ['youtube_accounts', 'id', 'access_token'],
    ['youtube_accounts', 'id', 'refresh_token'],
  ];
  for (const [table, idCol, col] of jobs) {
    try {
      const rows = db.prepare(`SELECT ${idCol} AS id, ${col} AS v FROM ${table}`).all();
      const upd = db.prepare(`UPDATE ${table} SET ${col}=? WHERE ${idCol}=?`);
      for (const row of rows) {
        if (row.v && !isEncrypted(row.v)) upd.run(encryptSecret(row.v), row.id);
      }
    } catch (_) { /* table may not exist on very old DBs */ }
  }
  try {
    const row = db.prepare("SELECT value FROM settings WHERE key='ai_api_key'").get();
    if (row && row.value && !isEncrypted(row.value)) {
      db.prepare("UPDATE settings SET value=? WHERE key='ai_api_key'").run(encryptSecret(row.value));
    }
  } catch (_) { /* settings table optional */ }
}

module.exports = { encryptSecret, decryptSecret, isEncrypted, migrateSecrets };
