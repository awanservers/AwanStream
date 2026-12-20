'use strict';
/**
 * Session store SQLite memakai better-sqlite3 (sudah jadi dependensi app).
 * Menggantikan connect-sqlite3 yang menarik sqlite3 + node-gyp + tar lama
 * rentan (temuan Trivy), padahal app sudah punya driver SQLite sendiri.
 *
 * Format tabel kompatibel connect-sqlite3 lama (sessions: sid, expired, sess)
 * supaya sesi login yang sudah tersimpan tetap terbaca sesudah upgrade.
 * expired = epoch milidetik; sess = JSON sesi express-session.
 */
const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');
const crypto = require('crypto');
const { resolveRowIdentity } = require('./rowIdentity');

// Round 20: sid/sess comparisons are BINARY byte-exact. A legacy
// `sid TEXT COLLATE NOCASE` column made get('abc') return the
// 'ABC' session (another login), set/touch/destroy hit the
// case-variant row, and a sess COLLATE NOCASE made the
// corrupt-copy DELETE (sess IS ?) remove the healthy duplicate
// too. CAST AS BLOB compares bytes; typeof keeps a BLOB sid
// distinct from the TEXT sid with the same bytes.
const SID_EXACT = "typeof(sid) = 'text' AND CAST(sid AS BLOB) = CAST(? AS BLOB)";

const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const CLEANUP_INTERVAL_MS = 60 * 60 * 1000;

// Round 19: legacy `expired` values are not always INTEGER.
// A no-affinity/TEXT column can hold the epoch as text, a BLOB
// column as digit bytes, and hand-edited/restored rows can
// hold garbage ('abc', NULL, negative, Inf). SQL comparison
// expired > <integer> ranks every TEXT/BLOB above every
// INTEGER, so such sessions NEVER expired and cleanup never
// removed them — silently. Expiry is therefore judged in JS
// from the stored value itself:
//   - integer/BigInt/real: the number (finite only)
//   - text/blob: a strict decimal number ('1797748121204',
//     '1797748121204.0', digit bytes); anything else garbage
//   - NULL/garbage/Inf: not a valid expiry at all
// A garbage expiry is treated as expired: get refuses the
// session, cleanup deletes the row, and both log it. A valid
// future expiry in any representation stays valid.
const EXPIRY_TEXT_RE = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;
function parseStoredExpiry(value) {
  if (typeof value === 'bigint') return value; // exact int64
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  let text = null;
  if (typeof value === 'string') text = value.trim();
  else if (Buffer.isBuffer(value)) {
    // Digit bytes only; arbitrary binary is garbage, and a
    // lossy utf8 decode must not invent a number.
    text = value.toString('utf8').trim();
    if (!/^[\x20-\x7e]*$/.test(text)) return null;
  }
  if (text === null || !EXPIRY_TEXT_RE.test(text)) return null;
  const numeric = Number(text);
  return Number.isFinite(numeric) ? numeric : null;
}
// 'valid' (future), 'expired' (real epoch in the past), or
// 'garbage' (no readable epoch). BigInt compares exactly.
function expiryState(value, now) {
  const parsed = parseStoredExpiry(value);
  if (parsed === null) return 'garbage';
  if (typeof parsed === 'bigint') return parsed > BigInt(now) ? 'valid' : 'expired';
  return parsed > now ? 'valid' : 'expired';
}

function createSessionStore(session, options = {}) {
  const Store = session.Store;

  class BetterSqliteSessionStore extends Store {
    constructor(opts = {}) {
      super(opts);
      const dir = opts.dir || path.join(__dirname, '..', 'db');
      const file = opts.db || 'sessions.db';
      this.db = new Database(path.join(dir, file));
      // Chmod the file Database actually opened (this.db.name),
      // not the requested dir/file path: the two can differ
      // (e.g. tests redirect better-sqlite3 to a temp file), and
      // chmodding a path that was never created logged a false
      // failure on fresh checkouts with no db/ directory yet.
      // In-memory/temporary databases have no file to restrict.
      const openedFile = this.db.name;
      if (openedFile && openedFile !== ':memory:') {
        try { fs.chmodSync(openedFile, 0o600); } catch (err) {
          // Round 18: a silent chmod failure leaves the session DB
          // with whatever permissions the filesystem gave it.
          console.error('[session] Gagal membatasi izin file sesi ke '
            + '0600 (' + (err && err.message ? err.message : String(err))
            + '); file sesi bisa terbaca pengguna lain di mesin ini '
            + 'sampai izinnya diperbaiki manual.');
        }
      }
      this.db.pragma('journal_mode = WAL');
      // Round 16: namespace detection BEFORE CREATE TABLE /
      // prepare. A pre-existing object named sessions may be a
      // view, virtual table, or index (partial/hand restore):
      // CREATE TABLE IF NOT EXISTS throws for an index name, is
      // a no-op for a view/virtual table, and the statement
      // prepares below then crashed the constructor (boot) with
      // "no such column: sess". Policy: never drop/replace the
      // object, never crash boot; the store reports a clear
      // error through its callbacks until the schema is rebuilt
      // manually. Triggers live in a separate namespace and do
      // not block the table.
      this.broken = null;
      let existing = null;
      try {
        existing = this.db.prepare(
          "SELECT type, name, sql FROM sqlite_master "
          + "WHERE name = 'sessions' COLLATE NOCASE "
          + "AND type != 'trigger'").get() || null;
      } catch (err) {
        this.broken = 'deteksi skema sessions gagal: '
          + (err && err.message ? err.message : String(err));
      }
      if (!this.broken && existing && existing.type !== 'table') {
        this.broken = 'sessions adalah ' + existing.type.toUpperCase()
          + ', bukan tabel biasa';
      }
      if (!this.broken && existing && existing.type === 'table'
        && /^\s*CREATE\s+VIRTUAL\s+TABLE\b/i.test(existing.sql || '')) {
        this.broken = 'sessions adalah VIRTUAL TABLE, bukan tabel biasa';
      }
      if (this.broken) {
        console.error('[session] ' + this.broken + '; sesi login '
          + 'akan gagal sampai skema sessions dibangun ulang manual '
          + 'sebagai tabel biasa. Objek yang ada tidak dihapus/diubah '
          + 'otomatis.');
      } else {
        try {
          this.db.exec(
            'CREATE TABLE IF NOT EXISTS sessions (' +
              'sid TEXT PRIMARY KEY, expired INTEGER NOT NULL, sess TEXT NOT NULL)'
          );
        } catch (err) {
          this.broken = 'gagal membuat tabel sessions: '
            + (err && err.message ? err.message : String(err));
          console.error('[session] ' + this.broken + '; sesi login '
            + 'akan gagal sampai skema sessions diperbaiki manual.');
        }
      }
      // Round 15: a pre-existing bare sessions table (partial
      // restore) made CREATE TABLE IF NOT EXISTS a no-op and every
      // session query threw. Add missing base columns with safe
      // defaults.
      if (!this.broken) {
        try {
          const cols = this.db.prepare('PRAGMA table_xinfo(sessions)').all()
            .map((c) => String(c.name).toLowerCase());
          const base = [
            ['sid', 'TEXT', 'NULL'],
            ['expired', 'INTEGER NOT NULL', '0'],
            ['sess', 'TEXT NOT NULL', "'{}'"],
          ];
          for (const [name, type, def] of base) {
            if (!cols.includes(name)) {
              this.db.exec('ALTER TABLE sessions ADD COLUMN ' + name
                + ' ' + type + ' DEFAULT ' + def);
            }
          }
        } catch (err) {
          this.broken = 'skema tabel sessions tidak bisa dilengkapi '
            + 'otomatis (' + (err && err.message
              ? err.message : String(err)) + ')';
          console.error('[session] ' + this.broken + '; sesi login '
            + 'akan gagal sampai skema sessions dibangun ulang manual.');
        }
      }
      // ON CONFLICT(sid) needs sid to be a FULL unique key.
      // Round 17: a PARTIAL unique index on sid (or an expression
      // index) passed the old unique+column check, the upsert
      // prepare then failed, and the store was broken even though
      // a manual UPDATE/INSERT upsert works fine. A valid key is
      // unique=1, partial=0, exactly one key column, and that
      // column is sid itself (cid>=0; collation/DESC are fine for
      // ON CONFLICT). Search every index, try to create a full
      // unique index under the expected or a deterministic
      // alternate name (a partial/wrong-form index holding the
      // expected name is never dropped), and fall back to the
      // manual upsert when duplicates prevent it. Duplicate sids
      // are logged, never deleted silently.
      this.hasUniqueSid = false;
      if (!this.broken) {
        // Returns the collation of a full unique key on sid
        // ('BINARY', 'NOCASE', ...), or null. Only a BINARY key
        // may drive ON CONFLICT(sid): under a NOCASE key,
        // set('abc') would conflict with and overwrite the
        // 'ABC' session (round 20).
        const fullUniqueSidCollation = () => {
          try {
            const xinfo = this.db.prepare(
              'PRAGMA table_xinfo(sessions)').all();
            const pkCols = xinfo.filter((c) => c.pk > 0);
            const isPkSid = pkCols.length === 1
              && String(pkCols[0].name).toLowerCase() === 'sid';
            for (const idx of this.db.prepare(
              'PRAGMA index_list(sessions)').all()) {
              if (!idx.unique || idx.partial) continue;
              const keyCols = this.db.prepare('PRAGMA index_xinfo('
                + '"' + String(idx.name).replace(/"/g, '""') + '")').all()
                .filter((c) => c.key === 1);
              if (keyCols.length === 1 && keyCols[0].cid >= 0
                && String(keyCols[0].name).toLowerCase() === 'sid') {
                return String(keyCols[0].coll || 'BINARY').toUpperCase();
              }
            }
            // INTEGER PRIMARY KEY style sid has no index; its
            // comparison is numeric, never case-folded.
            if (isPkSid) return 'BINARY';
          } catch (err) {
            // Round 18: not silent — the manual upsert fallback
            // still works, but say why the unique key check failed.
            console.error('[session] Pemeriksaan unique index sid '
              + 'gagal (' + (err && err.message
                ? err.message : String(err)) + '); upsert sesi memakai '
              + 'jalur manual UPDATE/INSERT.');
          }
          return null;
        };
        try {
          const dup = this.db.prepare(
            'SELECT COUNT(*) AS sids, COALESCE(SUM(c), 0) AS rows FROM ('
            + 'SELECT COUNT(*) AS c FROM sessions WHERE sid IS NOT NULL '
            + 'GROUP BY typeof(sid), CAST(sid AS BLOB) '
            + 'HAVING COUNT(*) > 1)').get();
          if (dup && dup.sids > 0) {
            console.error('[session] Tabel sessions punya ' + dup.sids
              + ' sid duplikat (' + dup.rows + ' baris); data tidak '
              + 'dihapus otomatis. Get bisa mengembalikan salah satu '
              + 'salinan, set memperbarui semua salinan sid itu, dan '
              + 'destroy menghapus semuanya. Bersihkan duplikat manual '
              + 'agar unique index sid bisa dipasang.');
          }
        } catch (err) {
          console.error('[session] Pemeriksaan sid duplikat gagal ('
            + (err && err.message ? err.message : String(err))
            + '); duplikat sid bisa tidak terdeteksi boot ini.');
        }
        let sidCollation = fullUniqueSidCollation();
        if (sidCollation && sidCollation !== 'BINARY') {
          console.error('[session] Unique key sid sessions memakai '
            + 'collation ' + sidCollation + ', bukan BINARY; '
            + 'perbandingan sid tetap byte-exact (varian huruf '
            + 'besar/kecil adalah sesi berbeda), upsert memakai '
            + 'jalur manual, dan menyimpan sid yang hanya berbeda '
            + 'huruf dari sesi lain bisa ditolak index itu sampai '
            + 'skema sessions dibangun ulang manual.');
        }
        this.hasUniqueSid = sidCollation === 'BINARY';
        if (!sidCollation) {
          let lastErr = null;
          for (const candidate of ['idx_sessions_sid_unique',
            'idx_sessions_sid_unique_awanstream',
            'idx_sessions_sid_unique_awanstream_2']) {
            const taken = this.db.prepare(
              'SELECT 1 FROM sqlite_master WHERE name=? COLLATE NOCASE')
              .get(candidate);
            if (taken) continue;
            try {
              // BINARY explicitly: on a COLLATE NOCASE sid column
              // a plain index would forbid case-variant sids and
              // make ON CONFLICT fold case (round 20).
              this.db.exec('CREATE UNIQUE INDEX "' + candidate
                + '" ON sessions (sid COLLATE BINARY)');
            } catch (err) {
              lastErr = err; // duplicate sids: alternates fail too
              break;
            }
            sidCollation = fullUniqueSidCollation();
            if (sidCollation) break;
          }
          this.hasUniqueSid = sidCollation === 'BINARY';
          if (!this.hasUniqueSid) {
            console.error('[session] Unique index penuh sid sessions '
              + 'tidak terpasang'
              + (lastErr ? ' (' + (lastErr.message
                ? lastErr.message : String(lastErr)) + ')' : '')
              + '; upsert sesi memakai jalur manual UPDATE/INSERT '
              + 'yang tetap bekerja sampai skema diperbaiki. Index '
              + 'yang sudah ada tidak dihapus/diubah otomatis.');
          }
        }
      }
      // Prepare each statement guarded: a schema that still does
      // not fit (missing/generated columns, ...) must fail
      // through callbacks with a clear error, not crash boot.
      const prepare = (label, sql, silent) => {
        if (this.broken) return null;
        try {
          return this.db.prepare(sql);
        } catch (err) {
          if (!silent) {
            this.broken = 'query sesi ' + label + ' tidak bisa '
              + 'disiapkan (' + (err && err.message
                ? err.message : String(err)) + ')';
            console.error('[session] ' + this.broken + '; sesi login '
              + 'akan gagal sampai skema sessions dibangun ulang manual.');
          }
          return null;
        }
      };
      this.stmtGet = prepare('get',
        'SELECT sess, expired FROM sessions WHERE ' + SID_EXACT);
      this.stmtSet = this.hasUniqueSid
        ? prepare('set',
          'INSERT INTO sessions (sid, expired, sess) VALUES (?, ?, ?) ' +
            'ON CONFLICT(sid) DO UPDATE SET expired = excluded.expired, sess = excluded.sess',
          true)
        : null;
      if (this.hasUniqueSid && !this.stmtSet && !this.broken) {
        // Unique key looked valid but the upsert cannot prepare:
        // fall back to manual instead of a broken store.
        console.error('[session] Upsert ON CONFLICT(sid) tidak bisa '
          + 'disiapkan; upsert sesi memakai jalur manual '
          + 'UPDATE/INSERT yang tetap bekerja.');
        this.hasUniqueSid = false;
      }
      this.stmtSetUpdate = this.hasUniqueSid ? null : prepare('set-update',
        'UPDATE sessions SET expired = ?, sess = ? WHERE ' + SID_EXACT);
      this.stmtSetInsert = this.hasUniqueSid ? null : prepare('set-insert',
        'INSERT INTO sessions (sid, expired, sess) VALUES (?, ?, ?)');
      this.stmtDestroy = prepare('destroy',
        'DELETE FROM sessions WHERE ' + SID_EXACT);
      this.stmtTouch = prepare('touch',
        'UPDATE sessions SET expired = ? WHERE ' + SID_EXACT);
      // Cleanup scans stored expiries and deletes per physical
      // row (see cleanup()); this statement only proves the
      // table is readable/deletable at prepare time.
      this.stmtCleanup = prepare('cleanup',
        'SELECT expired FROM sessions LIMIT 0');
      // Physical row identity for deleting exactly one corrupt
      // copy (round 20); resolved once, schema is settled here.
      this.identity = this.broken ? null
        : resolveRowIdentity(this.db, 'sessions');
      this._getLogged = new Set();
      this.cleanup();
      this.cleanupTimer = setInterval(() => this.cleanup(), CLEANUP_INTERVAL_MS);
      if (this.cleanupTimer.unref) this.cleanupTimer.unref();
    }

    brokenError() {
      return new Error('Session store tidak tersedia: ' + this.broken
        + '. Bangun ulang skema sessions sebagai tabel biasa '
        + '(sid, expired, sess) secara manual.');
    }

    cleanup() {
      // Broken store: already logged loudly at construction.
      if (!this.stmtCleanup) return;
      const now = Date.now();
      let rows;
      let identity = null;
      try {
        identity = resolveRowIdentity(this.db, 'sessions');
        rows = this.db.prepare(
          'SELECT ' + (identity ? identity.selectSql() + ', ' : '')
          + 'expired FROM sessions').safeIntegers(true).all();
      } catch (err) {
        console.error('[session] Pembersihan sesi kedaluwarsa gagal: '
          + (err && err.message ? err.message : String(err))
          + '. Sesi kedaluwarsa bisa tetap tersimpan sampai '
          + 'trigger/skema sessions diperbaiki manual; pembersihan '
          + 'dicoba lagi berkala dan app tetap jalan.');
        return;
      }
      const doomed = [];
      let garbage = 0;
      for (const row of rows) {
        const state = expiryState(row.expired, now);
        if (state === 'valid') continue;
        if (state === 'garbage') garbage++;
        doomed.push(row);
      }
      if (!doomed.length) return;
      try {
        if (identity && identity.kind !== 'id-unique') {
          // Delete per physical row identity, chunked. A user
          // column named like our alias cannot shadow it
          // (dynamic alias, round 19).
          const del = this.db.prepare('DELETE FROM sessions WHERE '
            + identity.whereSql());
          const runAll = this.db.transaction((list) => {
            for (const row of list) del.run(...identity.values(row));
          });
          runAll(doomed);
        } else {
          // No row identity: every row sharing one exact
          // expired value shares its validity, so deleting by
          // that value can never take a valid session.
          const seen = new Set();
          const del = this.db.prepare(
            'DELETE FROM sessions WHERE expired IS ?');
          for (const row of doomed) {
            const key = (row.expired === null ? 'null'
              : Buffer.isBuffer(row.expired)
                ? 'blob:' + row.expired.toString('hex')
                : typeof row.expired + ':' + String(row.expired));
            if (seen.has(key)) continue;
            seen.add(key);
            del.run(row.expired);
          }
        }
      } catch (err) {
        // Round 18: a RAISE(ABORT) trigger (or any SQL error)
        // must be said out loud; periodic cleanup never
        // crashes the app. (Accepted: this logs each run
        // while the trigger persists.)
        console.error('[session] Pembersihan sesi kedaluwarsa gagal: '
          + (err && err.message ? err.message : String(err))
          + '. Sesi kedaluwarsa bisa tetap tersimpan sampai '
          + 'trigger/skema sessions diperbaiki manual; pembersihan '
          + 'dicoba lagi berkala dan app tetap jalan.');
        return;
      }
      let verifiedGone = false;
      try {
        // Round 17/19: a RAISE(IGNORE) trigger makes DELETE a
        // silent no-op; verify by re-judging what remains.
        const leftRows = this.db.prepare(
          'SELECT expired FROM sessions').safeIntegers(true).all();
        const left = leftRows
          .filter((r) => expiryState(r.expired, now) !== 'valid').length;
        verifiedGone = left === 0;
        if (left > 0) {
          console.error('[session] Pembersihan sesi kedaluwarsa tidak '
            + 'tuntas: ' + left + ' sesi kedaluwarsa masih ada sesudah '
            + 'DELETE (DELETE mungkin diabaikan trigger '
            + 'RAISE(IGNORE); penyebab pastinya tidak terbukti dari '
            + 'sini). Sesi kedaluwarsa itu tetap tersimpan sampai '
            + 'trigger/skema sessions diperbaiki manual.');
        }
      } catch (err) {
        console.error('[session] Verifikasi pembersihan sesi '
          + 'kedaluwarsa gagal: '
          + (err && err.message ? err.message : String(err))
          + '; tidak bisa dipastikan apakah sesi kedaluwarsa sudah '
          + 'terhapus.');
      }
      if (garbage > 0 && verifiedGone) {
        console.error('[session] ' + garbage + ' sesi dengan nilai '
          + 'expired tidak terbaca sebagai epoch (teks sampah/'
          + 'blob/NULL) diperlakukan sebagai kedaluwarsa dan '
          + 'dihapus; sesi seperti itu tidak pernah berlaku '
          + 'selamanya lagi. Pengguna terkait harus login ulang.');
      } else if (garbage > 0) {
        console.error('[session] ' + garbage + ' sesi dengan nilai '
          + 'expired tidak terbaca sebagai epoch diperlakukan '
          + 'sebagai kedaluwarsa dan ditolak, tetapi penghapusannya '
          + 'tidak terverifikasi tuntas (lihat log di atas).');
      }
    }

    expiryOf(sess) {
      const expires = sess && sess.cookie && sess.cookie.expires;
      const parsed = expires ? new Date(expires).getTime() : NaN;
      if (Number.isFinite(parsed)) return parsed;
      const maxAge = sess && sess.cookie && sess.cookie.maxAge;
      return Date.now() + (Number.isFinite(maxAge) ? maxAge : DEFAULT_TTL_MS);
    }

    // Round 20 minor 6: a garbage session that cannot be
    // deleted (RAISE(IGNORE) trigger) was re-logged twice on
    // EVERY request. Log once per (sid, state) per process —
    // the sid itself is a credential, so only its hash keys
    // the set and it never reaches the log. A changed state
    // (different copy count) logs again; nothing is hidden
    // the first time it happens.
    logGetOnce(sid, state, message) {
      const key = crypto.createHash('sha256')
        .update(String(sid)).digest('hex') + ':' + state;
      if (this._getLogged.has(key)) return;
      if (this._getLogged.size > 10000) this._getLogged.clear();
      this._getLogged.add(key);
      console.error(message);
    }

    get(sid, callback) {
      if (!this.stmtGet) return callback(this.brokenError());
      try {
        const now = Date.now();
        const identity = this.identity
          && this.identity.kind !== 'id-unique' ? this.identity : null;
        const rows = identity
          ? this.db.prepare('SELECT ' + identity.selectSql()
            + ', sess, expired FROM sessions WHERE ' + SID_EXACT)
            .safeIntegers(true).all(sid)
          : this.stmtGet.safeIntegers(true).all(sid);
        let garbage = 0;
        const invalid = [];
        let found = null;
        for (const row of rows) {
          const state = expiryState(row.expired, now);
          if (state !== 'valid') {
            if (state === 'garbage') garbage++;
            invalid.push(row);
            continue;
          }
          if (found) continue;
          try {
            found = JSON.parse(row.sess);
          } catch (_) {
            // Corrupt JSON copy: drop exactly that physical
            // copy; a healthy duplicate copy of the same sid
            // must survive (round 20: sess COLLATE NOCASE made
            // the old sess IS ? delete take both).
            invalid.push(row);
            garbage++;
          }
        }
        if (invalid.length) {
          // Remove the dead copies now so they cannot be
          // resurrected by a later touch; failure to delete
          // (trigger) is logged, the session is refused
          // either way — never valid by accident.
          try {
            if (identity) {
              const del = this.db.prepare(
                'DELETE FROM sessions WHERE ' + identity.whereSql());
              for (const row of invalid) {
                del.run(...identity.values(row));
              }
            } else {
              // No physical identity: exact sid + exact expired
              // + byte-exact sess, so a healthy copy differing
              // only in letter case survives.
              const del = this.db.prepare('DELETE FROM sessions WHERE '
                + SID_EXACT
                + ' AND typeof(expired) = typeof(?) AND expired IS ?'
                + ' AND typeof(sess) = typeof(?)'
                + ' AND CAST(sess AS BLOB) IS CAST(? AS BLOB)');
              for (const row of invalid) {
                del.run(sid, row.expired, row.expired,
                  row.sess, row.sess);
              }
            }
            const left = this.stmtGet.safeIntegers(true).all(sid)
              .filter((r) => expiryState(r.expired, now) !== 'valid'
                || (() => { try { JSON.parse(r.sess); return false; }
                  catch (_) { return true; } })()).length;
            if (left > 0) {
              this.logGetOnce(sid, 'left:' + left,
                '[session] ' + left + ' salinan sesi '
                + 'kedaluwarsa/rusak tidak terhapus sesudah DELETE '
                + '(mungkin diabaikan trigger RAISE(IGNORE)); sesi '
                + 'itu tetap ditolak sampai skema sessions '
                + 'diperbaiki manual.');
            }
          } catch (err) {
            this.logGetOnce(sid, 'delfail:'
              + (err && err.message ? err.message : String(err)),
              '[session] Penghapusan sesi '
              + 'kedaluwarsa/rusak gagal: '
              + (err && err.message ? err.message : String(err))
              + '; sesi itu tetap ditolak dan pembersihan berkala '
              + 'akan mencobanya lagi.');
          }
          if (garbage > 0) {
            this.logGetOnce(sid, 'garbage:' + garbage,
              '[session] Sesi dengan nilai expired '
              + 'tidak terbaca sebagai epoch atau isi rusak '
              + 'ditolak (' + garbage + ' salinan); '
              + 'pengguna terkait harus login ulang.');
          }
        }
        return callback(null, found);
      } catch (err) {
        return callback(err);
      }
    }

    set(sid, sess, callback) {
      const done = callback || (() => {});
      if (this.hasUniqueSid ? !this.stmtSet
        : (!this.stmtSetUpdate || !this.stmtSetInsert)) {
        return done(this.brokenError());
      }
      try {
        const expired = this.expiryOf(sess);
        const json = JSON.stringify(sess);
        let changes = 0;
        if (this.hasUniqueSid) {
          changes = this.stmtSet.run(sid, expired, json).changes;
        } else {
          // Manual upsert (no unique key on sid, e.g. duplicates
          // exist): update every copy, insert only when none.
          const run = this.db.transaction(() => {
            const updated = this.stmtSetUpdate.run(expired, json, sid);
            changes = updated.changes;
            if (!updated.changes) {
              changes = this.stmtSetInsert.run(sid, expired, json).changes;
            }
          });
          run();
        }
        // Round 17: RAISE(IGNORE) reports success with changes=0;
        // a login session that was never stored must error, not
        // silently vanish.
        if (!changes) {
          return done(new Error('Sesi tidak tersimpan: UPDATE/INSERT '
            + 'sessions tidak mengubah baris apa pun (mungkin '
            + 'diabaikan trigger RAISE(IGNORE)). Perbaiki skema '
            + 'sessions manual.'));
        }
        return done(null);
      } catch (err) {
        return done(err);
      }
    }

    destroy(sid, callback) {
      const done = callback || (() => {});
      if (!this.stmtDestroy) return done(this.brokenError());
      try {
        this.stmtDestroy.run(sid);
        const left = this.db.prepare(
          'SELECT COUNT(*) AS c FROM sessions WHERE ' + SID_EXACT).get(sid).c;
        if (left > 0) {
          return done(new Error('Sesi tidak terhapus: ' + left
            + ' baris sid itu masih ada sesudah DELETE (mungkin '
            + 'diabaikan trigger RAISE(IGNORE)).'));
        }
        return done(null);
      } catch (err) {
        return done(err);
      }
    }

    touch(sid, sess, callback) {
      const done = callback || (() => {});
      if (!this.stmtTouch) return done(this.brokenError());
      try {
        const expired = this.expiryOf(sess);
        this.stmtTouch.run(expired, sid);
        const rows = this.db.prepare(
          'SELECT expired FROM sessions WHERE ' + SID_EXACT).safeIntegers(true).all(sid);
        // Round 18: a legacy expired TEXT column stores the
        // epoch-ms number as "1797748121204.0"; strict !==
        // against the numeric value reported a false
        // RAISE(IGNORE) error on every touch even though the
        // UPDATE landed. Compare numeric equivalence across
        // INTEGER/REAL/TEXT representations — but a stored
        // value that is not numerically the new expiry (old
        // value kept by an IGNORE trigger, NULL, garbage) is
        // still an honest error. If the old value already
        // equalled the new expiry, the stored state is correct
        // either way.
        const sameExpiry = (stored) => {
          const parsed = parseStoredExpiry(stored);
          if (parsed === null) return false;
          return typeof parsed === 'bigint'
            ? parsed === BigInt(expired)
            : parsed === expired;
        };
        if (rows.some((row) => !sameExpiry(row.expired))) {
          return done(new Error('Perpanjangan sesi tidak tersimpan: '
            + 'expired tidak berubah menjadi nilai baru sesudah '
            + 'UPDATE (UPDATE mungkin diabaikan trigger '
            + 'RAISE(IGNORE); penyebab pastinya tidak terbukti dari '
            + 'sini). Perbaiki skema sessions manual.'));
        }
        return done(null);
      } catch (err) {
        return done(err);
      }
    }

    close() {
      if (this.cleanupTimer) clearInterval(this.cleanupTimer);
      try {
        this.db.close();
      } catch (_) {}
    }
  }

  return new BetterSqliteSessionStore(options);
}

module.exports = { createSessionStore };
