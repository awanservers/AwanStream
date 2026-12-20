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
const { unusedIdentityKey } = require('./rowIdentity');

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
// Round 18: the UPDATE must address ONE physical row. The old
// WHERE id=? overwrote every row sharing a duplicate id with
// the last row's secret (keyA/keyC destroyed silently), never
// matched a NULL id, and a lossy Number id (int64 max read as
// 9223372036854776000) matched nothing while the log blamed a
// trigger. Rows are now addressed by rowid (an unshadowed
// rowid/_rowid_/oid alias, BigInt via safeIntegers) or, on a
// WITHOUT ROWID table, by its primary key; when neither can
// identify a row uniquely the row is skipped and logged
// instead of guessed. Verification is per row: the decrypted
// value afterwards must equal that row's own original
// plaintext exactly. Failure logs distinguish SQL errors,
// changes=0 with the old value still present, a vanished row,
// and a value that changed to something else — a trigger is
// named only as a possibility, never as proven fact.

const quoteIdent = (name) => '"' + String(name).replace(/"/g, '""') + '"';

function formatIdValue(value) {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'string') {
    const shown = value.length > 40 ? value.slice(0, 40) + '...' : value;
    return JSON.stringify(shown);
  }
  if (Buffer.isBuffer(value)) return '<blob ' + value.length + ' byte>';
  return String(value);
}

// Minimal CREATE TABLE tail scan (comments/literals/quoted
// identifiers blanked) so a literal DEFAULT 'WITHOUT ROWID'
// cannot fake a WITHOUT ROWID table. Mirrors src/db.js.
function blankSqlQuoted(sql) {
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === '-' && sql[i + 1] === '-') {
      while (i < sql.length && sql[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && sql[i + 1] === '*') {
      i += 2;
      while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) i++;
      i += 2;
      out += ' ';
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      i++;
      while (i < sql.length) {
        if (sql[i] === ch) {
          if (sql[i + 1] === ch) { i += 2; continue; }
          i++; break;
        }
        i++;
      }
      out += ch === "'" ? "''" : '""';
      continue;
    }
    if (ch === '[') {
      while (i < sql.length && sql[i] !== ']') i++;
      if (i < sql.length) i++;
      out += '""';
      continue;
    }
    out += ch; i++;
  }
  return out;
}

function sqlIsWithoutRowid(sql) {
  const bare = blankSqlQuoted(sql || '');
  const open = bare.indexOf('(');
  if (open < 0) return false;
  let depth = 0;
  for (let i = open; i < bare.length; i++) {
    if (bare[i] === '(') depth++;
    else if (bare[i] === ')') {
      depth--;
      if (depth === 0) return /\bWITHOUT\s+ROWID\b/i.test(bare.slice(i + 1));
    }
  }
  return false;
}

function migrateSecrets(db) {
  const jobs = [
    ['streams', 'id', 'stream_key'],
    ['youtube_accounts', 'id', 'access_token'],
    ['youtube_accounts', 'id', 'refresh_token'],
  ];
  const hasKey = !!deriveKey();
  // Round 20 minor 4: judge GENERATED columns only after the
  // columns they derive from have been migrated in this same
  // boot. access_token AS (refresh_token) read plaintext on
  // the first boot (refresh not yet encrypted) and logged a
  // plaintext warning that the same boot then made false.
  // Pass 0 migrates plain columns; passes 1-2 re-read
  // generated values (two, so a generated->generated->plain
  // chain also settles) and only then log real plaintext.
  const failedLabels = new Set();
  for (let pass = 0; pass < 3; pass++) {
    for (const [table, idCol, col] of jobs) {
      const label = table + '.' + col;
      if (failedLabels.has(label)) continue;
      const fail = (msg) => {
        failedLabels.add(label);
        console.error('[secretBox] Migrasi enkripsi '
          + label + ' ' + msg);
      };
      let obj = null;
      try {
        obj = db.prepare('SELECT type, name, sql FROM sqlite_master '
          + 'WHERE name = ? COLLATE NOCASE AND type != \'trigger\'')
          .get(table) || null;
      } catch (err) {
        fail('tidak bisa memeriksa skema (' + (err && err.message
          ? err.message : String(err)) + '); bila tabel itu menyimpan '
          + 'secret plaintext, secret itu tetap plaintext sampai skema '
          + 'diperbaiki manual lalu app direstart.');
        continue;
      }
      if (!obj || obj.type !== 'table'
        || /^\s*CREATE\s+VIRTUAL\s+TABLE\b/i.test(blankSqlQuoted(obj.sql || ''))) {
        // View / virtual table / index / missing: rows cannot be
        // addressed safely, so never UPDATE through it. Count
        // readable plaintext when possible so the risk is honest.
        let countNote = '';
        try {
          const rows = db.prepare('SELECT ' + quoteIdent(col) + ' AS v FROM '
            + quoteIdent(table)).all();
          const n = rows.filter((r) => r.v && !isEncrypted(r.v)).length;
          if (n) countNote = ' ' + n + ' secret plaintext terbaca di sana;';
        } catch (_) { /* unreadable: the schema note below covers it */ }
        fail('dilewati: ' + table + ' '
          + (!obj ? 'tidak ada' : obj.type !== 'table'
            ? 'adalah ' + obj.type.toUpperCase() + ', bukan tabel biasa'
            : 'adalah VIRTUAL TABLE, bukan tabel biasa')
          + ', jadi barisnya tidak bisa ditunjuk satu per satu dengan '
          + 'aman.' + countNote + ' secret plaintext di sana tetap '
          + 'plaintext (risiko plaintext at-rest) sampai skema dibangun '
          + 'ulang sebagai tabel biasa secara manual lalu app direstart, '
          + 'atau secret dimasukkan ulang lewat panel. Objek yang ada '
          + 'tidak dihapus/diubah otomatis.');
        continue;
      }
      const actual = obj.name;
      let xinfo;
      try {
        xinfo = db.prepare('PRAGMA table_xinfo(' + quoteIdent(actual) + ')').all();
      } catch (err) {
        fail('tidak bisa membaca kolom tabel (' + (err && err.message
          ? err.message : String(err)) + '); secret plaintext di sana '
          + 'tetap plaintext sampai skema diperbaiki manual.');
        continue;
      }
      const findCol = (name) => xinfo.find(
        (c) => String(c.name).toLowerCase() === name) || null;
      const secretCol = findCol(col);
      if (!secretCol) {
        fail('dilewati: kolom ' + col + ' tidak ada di tabel ' + table
          + '; tidak ada yang bisa dienkripsi sampai skema diperbaiki '
          + 'manual.');
        continue;
      }
      const isGeneratedCol = secretCol.hidden === 2
        || secretCol.hidden === 3;
      if (pass === 0 && isGeneratedCol) continue;
      if (pass > 0 && !isGeneratedCol) continue;
      // Round 19: a GENERATED secret column is judged by its
      // actual values below, not by its mere existence. The old
      // early check logged "plaintext at-rest" on every boot even
      // when the generated value was ciphertext derived from an
      // encrypted source column (access_token AS (refresh_token)
      // after refresh_token was migrated) — a false alarm that
      // trained operators to ignore the real one.
      const idColumn = findCol(idCol);
      const withoutRowid = sqlIsWithoutRowid(obj.sql || '');
      const colNames = new Set(xinfo.map((c) => String(c.name).toLowerCase()));
      // Physical row identity: unshadowed rowid alias first, then
      // the WITHOUT ROWID primary key, then a provably-unique id.
      let identityCols = null; // [{name, key}] key = row alias
      let identityKind = null;
      if (!withoutRowid) {
        const alias = ['rowid', '_rowid_', 'oid']
          .find((a) => !colNames.has(a));
        if (alias) {
          identityCols = [{ name: alias, key: unusedIdentityKey(colNames, '__awan_rid') }];
          identityKind = 'rowid';
        }
      }
      if (!identityCols && withoutRowid) {
        const pk = xinfo.filter((c) => c.pk > 0)
          .sort((a, b) => a.pk - b.pk);
        if (pk.length && pk.every((c) => c.hidden !== 2 && c.hidden !== 3)) {
          identityCols = pk.map((c, i) => ({
            name: c.name,
            key: unusedIdentityKey(colNames, '__awan_pk' + i),
          }));
          identityKind = 'pk';
        }
      }
      if (!identityCols && idColumn
        && idColumn.hidden !== 2 && idColumn.hidden !== 3) {
        identityCols = [{ name: idColumn.name, key: unusedIdentityKey(colNames, '__awan_idmatch') }];
        identityKind = 'id-unique';
      }
      const selectCols = [];
      if (identityCols) {
        for (const ic of identityCols) {
          selectCols.push(quoteIdent(ic.name) + ' AS ' + quoteIdent(ic.key));
        }
      }
      const idKey = unusedIdentityKey(colNames, '__awan_id');
      const vKey = unusedIdentityKey(colNames, '__awan_v');
      selectCols.push(idColumn
        ? quoteIdent(idColumn.name) + ' AS ' + quoteIdent(idKey)
        : 'NULL AS ' + quoteIdent(idKey));
      selectCols.push(quoteIdent(secretCol.name) + ' AS ' + quoteIdent(vKey));
      let rows;
      try {
        rows = db.prepare('SELECT ' + selectCols.join(', ') + ' FROM '
          + quoteIdent(actual)).safeIntegers(true).all();
      } catch (err) {
        fail('tidak bisa memeriksa baris (' + (err && err.message
          ? err.message : String(err)) + '); bila tabel itu menyimpan '
          + 'secret plaintext, secret itu tetap plaintext sampai skema '
          + 'diperbaiki manual lalu app direstart.');
        continue;
      }
      const plaintext = rows.filter((r) => r[vKey] && !isEncrypted(r[vKey]));
      if (!plaintext.length) continue;
      if (secretCol.hidden === 2 || secretCol.hidden === 3) {
        // Generated column holding actual plaintext (string/
        // number/blob that is not our ciphertext): it cannot be
        // UPDATEd, so warn — but only now that a plaintext value
        // was really read. Encrypted/empty/NULL generated values
        // never reach here and stay silent across boots.
        fail('dilewati: kolom ' + col + ' adalah kolom GENERATED dan '
          + 'tidak bisa di-UPDATE; ' + plaintext.length + ' secret '
          + 'plaintext yang dihasilkannya tetap plaintext (risiko '
          + 'plaintext at-rest) sampai skema diperbaiki manual.');
        continue;
      }
      if (!hasKey) {
        fail('tidak jalan: ' + plaintext.length + ' secret masih '
          + 'plaintext dan tidak bisa dienkripsi karena '
          + 'SESSION_SECRET/ENCRYPTION_KEY kosong. Set secret itu lalu '
          + 'restart agar migrasi berjalan; selama itu secret tersimpan '
          + 'plaintext di database.');
        continue;
      }
      if (!identityCols) {
        fail('dilewati untuk ' + plaintext.length + ' secret plaintext: '
          + 'tabel ' + table + ' tidak punya rowid yang bisa dipakai, '
          + 'primary key, atau kolom id, jadi baris tidak bisa ditunjuk '
          + 'satu per satu tanpa risiko menimpa baris lain. Secret itu '
          + 'tetap plaintext (risiko plaintext at-rest) sampai skema '
          + 'dibangun ulang manual lalu app direstart.');
        continue;
      }
      const identityWhere = identityCols
        .map((ic) => quoteIdent(ic.name) + ' IS ?').join(' AND ');
      let upd;
      let reread;
      let countMatch;
      try {
        // The old-value guard (col IS ?) means a secret changed
        // concurrently is never overwritten by the migration.
        upd = db.prepare('UPDATE ' + quoteIdent(actual) + ' SET '
          + quoteIdent(secretCol.name) + ' = ? WHERE ' + identityWhere
          + ' AND ' + quoteIdent(secretCol.name) + ' IS ?');
        reread = db.prepare('SELECT ' + quoteIdent(secretCol.name)
          + ' AS ' + quoteIdent(vKey) + ' FROM ' + quoteIdent(actual) + ' WHERE ' + identityWhere)
          .safeIntegers(true);
        countMatch = db.prepare('SELECT COUNT(*) AS c FROM '
          + quoteIdent(actual) + ' WHERE ' + identityWhere)
          .safeIntegers(true);
      } catch (err) {
        fail('tidak bisa menyiapkan UPDATE per baris (' + (err && err.message
          ? err.message : String(err)) + '); ' + plaintext.length
          + ' secret tetap plaintext sampai skema diperbaiki manual.');
        continue;
      }
      const rowLabel = (row) => {
        let text = 'id=' + formatIdValue(row[idKey]);
        if (identityKind === 'rowid') {
          text += ', rowid=' + formatIdValue(row[identityCols[0].key]);
        } else if (identityKind === 'pk') {
          text += ', pk=(' + identityCols
            .map((ic) => formatIdValue(row[ic.key])).join(', ') + ')';
        }
        return text;
      };
      // Failure buckets: [count, sample labels, explanation]
      const buckets = new Map();
      const noteFailure = (kind, row, explanation) => {
        if (!buckets.has(kind)) {
          buckets.set(kind, { count: 0, samples: [], explanation });
        }
        const bucket = buckets.get(kind);
        bucket.count++;
        if (bucket.samples.length < 10) bucket.samples.push(rowLabel(row));
      };
      for (const row of plaintext) {
        const original = row[vKey];
        if (typeof original !== 'string' && typeof original !== 'number'
          && typeof original !== 'bigint') {
          noteFailure('blob', row, 'nilai secret bukan teks/angka '
            + '(mis. blob) dan tidak dienkripsi agar tidak rusak; '
            + 'secret itu tetap apa adanya sampai dimasukkan ulang '
            + 'lewat panel');
          continue;
        }
        const originalText = String(original);
        const identityValues = identityCols.map((ic) => row[ic.key]);
        if (identityKind === 'id-unique') {
          // No rowid/PK: only touch the row when the id provably
          // matches exactly one physical row right now.
          let matches = null;
          try {
            matches = Number(countMatch.get(...identityValues).c);
          } catch (err) {
            noteFailure('sql', row, 'pemeriksaan keunikan id gagal ('
              + (err && err.message ? err.message : String(err))
              + '); secret baris itu tetap plaintext');
            continue;
          }
          if (matches !== 1) {
            noteFailure('ambiguous', row, 'id tidak menunjuk tepat satu '
              + 'baris (' + matches + ' baris cocok) dan tabel tidak '
              + 'punya rowid/primary key yang bisa dipakai, jadi baris '
              + 'dilewati agar secret baris lain tidak tertimpa; secret '
              + 'itu tetap plaintext sampai skema dibangun ulang manual '
              + 'lalu app direstart');
            continue;
          }
        }
        let changes = null;
        try {
          changes = upd.run(encryptSecret(originalText),
            ...identityValues, original).changes;
        } catch (err) {
          noteFailure('sql', row, 'UPDATE gagal dengan error SQL ('
            + (err && err.message ? err.message : String(err))
            + '); secret baris itu tetap plaintext sampai penyebabnya '
            + 'diperbaiki manual lalu app direstart');
          continue;
        }
        // Verify THIS row: decrypted value must equal its own
        // original plaintext, whatever changes reported.
        let afterRows;
        try {
          afterRows = reread.all(...identityValues);
        } catch (err) {
          noteFailure('verify-sql', row, 'verifikasi sesudah UPDATE '
            + 'gagal (' + (err && err.message ? err.message : String(err))
            + '); tidak bisa dipastikan apakah secret baris itu sudah '
            + 'terenkripsi');
          continue;
        }
        if (!afterRows.length) {
          noteFailure('vanished', row, 'baris tidak ditemukan lagi '
            + 'sesudah UPDATE (changes=' + changes + '); secret baris '
            + 'itu tidak terenkripsi oleh migrasi ini');
          continue;
        }
        if (afterRows.length > 1) {
          noteFailure('ambiguous-after', row, 'identitas baris cocok '
            + 'dengan ' + afterRows.length + ' baris sesudah UPDATE '
            + '(changes=' + changes + '); hasil enkripsi baris itu '
            + 'tidak bisa dipastikan satu per satu');
          continue;
        }
        const after = afterRows[0][vKey];
        if (isEncrypted(after) && decryptSecret(after) === originalText) {
          if (changes !== 1) {
            noteFailure('changes-odd', row, 'secret terenkripsi dan '
              + 'terverifikasi sama, tetapi UPDATE melaporkan changes='
              + changes + ' (bukan 1); periksa trigger/skema tabel ini '
              + 'manual');
          }
          continue;
        }
        if (after === original || String(after) === originalText) {
          noteFailure('unchanged', row, 'UPDATE tidak mengubah baris '
            + '(changes=' + changes + ') dan nilai lama masih '
            + 'plaintext; kemungkinan trigger RAISE(IGNORE) atau baris '
            + 'berubah bersamaan — penyebab pastinya tidak terbukti '
            + 'dari sini. Secret itu tersimpan plaintext (risiko '
            + 'plaintext at-rest) sampai trigger/skema diperbaiki '
            + 'manual lalu app direstart, atau secret dimasukkan ulang '
            + 'lewat panel');
        } else if (isEncrypted(after)) {
          noteFailure('mismatch', row, 'nilai sesudah UPDATE '
            + 'terenkripsi tetapi hasil dekripsinya TIDAK sama dengan '
            + 'secret asal baris itu (changes=' + changes + '); secret '
            + 'asal bisa sudah tertimpa — masukkan ulang secret baris '
            + 'itu lewat panel');
        } else {
          noteFailure('changed-plain', row, 'nilai sesudah UPDATE '
            + 'berubah tetapi tetap plaintext dan tidak sama dengan '
            + 'secret asal (changes=' + changes + '); secret asal bisa '
            + 'sudah tertimpa — masukkan ulang secret baris itu lewat '
            + 'panel');
        }
      }
      for (const bucket of buckets.values()) {
        fail('TIDAK tuntas untuk ' + bucket.count + ' dari '
          + plaintext.length + ' secret (' + bucket.samples.join('; ')
          + (bucket.count > bucket.samples.length ? '; ...' : '')
          + '): ' + bucket.explanation + '.');
      }
    }
  }
}

module.exports = { encryptSecret, decryptSecret, isEncrypted, migrateSecrets };
