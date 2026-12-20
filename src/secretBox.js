'use strict';
// Encryption at rest for secrets stored in SQLite (RTMP stream keys,
// YouTube OAuth tokens). AES-256-GCM with a key derived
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
// Round 17: every UPDATE is verified by re-reading the column
// afterwards. A BEFORE UPDATE trigger RAISE(IGNORE) made the
// UPDATE a silent no-op and the plaintext secret survived at
// rest with no log at all. Failures are logged with table,
// column, count and row ids only — never the secret value.
function migrateSecrets(db) {
  const jobs = [
    ['streams', 'id', 'stream_key'],
    ['youtube_accounts', 'id', 'access_token'],
    ['youtube_accounts', 'id', 'refresh_token'],
  ];
  const hasKey = !!deriveKey();
  for (const [table, idCol, col] of jobs) {
    let rows;
    try {
      rows = db.prepare(`SELECT ${idCol} AS id, ${col} AS v FROM ${table}`).all();
    } catch (err) {
      // Table/column missing or not a plain table: say so instead
      // of silently assuming there is nothing to encrypt.
      console.error('[secretBox] Migrasi enkripsi ' + table + '.' + col
        + ' tidak bisa memeriksa baris (' + (err && err.message
          ? err.message : String(err)) + '); bila tabel itu menyimpan '
        + 'secret plaintext, secret itu tetap plaintext sampai skema '
        + 'diperbaiki manual.');
      continue;
    }
    const plaintext = rows.filter((r) => r.v && !isEncrypted(r.v));
    if (!plaintext.length) continue;
    if (!hasKey) {
      console.error('[secretBox] ' + plaintext.length + ' secret di '
        + table + '.' + col + ' masih plaintext dan tidak bisa '
        + 'dienkripsi karena SESSION_SECRET/ENCRYPTION_KEY kosong. '
        + 'Set secret itu lalu restart agar migrasi berjalan; selama '
        + 'itu secret tersimpan plaintext di database.');
      continue;
    }
    let failed = 0;
    const upd = (() => {
      try {
        return db.prepare(`UPDATE ${table} SET ${col}=? WHERE ${idCol}=?`);
      } catch (err) {
        console.error('[secretBox] Migrasi enkripsi ' + table + '.' + col
          + ' tidak bisa menyiapkan UPDATE (' + (err && err.message
            ? err.message : String(err)) + '); ' + plaintext.length
          + ' secret tetap plaintext sampai skema diperbaiki manual.');
        return null;
      }
    })();
    if (!upd) continue;
    for (const row of plaintext) {
      try {
        upd.run(encryptSecret(row.v), row.id);
      } catch (err) {
        failed++;
        console.error('[secretBox] Enkripsi secret ' + table + '.' + col
          + ' baris id=' + String(row.id) + ' gagal: '
          + (err && err.message ? err.message : String(err))
          + '. Secret baris itu tetap plaintext.');
      }
    }
    // Verify the final state, not the absence of an error:
    // RAISE(IGNORE) reports success with changes=0.
    try {
      const left = db.prepare(`SELECT ${idCol} AS id, ${col} AS v FROM ${table}`)
        .all().filter((r) => r.v && !isEncrypted(r.v));
      if (left.length) {
        const ids = left.slice(0, 10).map((r) => String(r.id)).join(', ');
        console.error('[secretBox] Migrasi enkripsi ' + table + '.' + col
          + ' TIDAK tuntas: ' + left.length + ' dari ' + plaintext.length
          + ' secret masih plaintext sesudah UPDATE (id: ' + ids
          + (left.length > 10 ? ', ...' : '')
          + '; UPDATE mungkin diabaikan trigger RAISE(IGNORE)'
          + (failed ? ' atau gagal di atas' : '')
          + '). Secret itu tersimpan plaintext di database (risiko '
          + 'plaintext at-rest) sampai trigger/skema diperbaiki manual '
          + 'lalu app direstart, atau secret dimasukkan ulang lewat '
          + 'panel.');
      }
    } catch (err) {
      console.error('[secretBox] Verifikasi migrasi enkripsi ' + table
        + '.' + col + ' gagal (' + (err && err.message
          ? err.message : String(err)) + '); tidak bisa dipastikan '
        + 'apakah secret di kolom itu sudah terenkripsi.');
    }
  }
}

module.exports = { encryptSecret, decryptSecret, isEncrypted, migrateSecrets };
