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

const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const CLEANUP_INTERVAL_MS = 60 * 60 * 1000;

function createSessionStore(session, options = {}) {
  const Store = session.Store;

  class BetterSqliteSessionStore extends Store {
    constructor(opts = {}) {
      super(opts);
      const dir = opts.dir || path.join(__dirname, '..', 'db');
      const file = opts.db || 'sessions.db';
      this.db = new Database(path.join(dir, file));
      try { fs.chmodSync(path.join(dir, file), 0o600); } catch (err) {
        // Round 18: a silent chmod failure leaves the session DB
        // with whatever permissions the filesystem gave it.
        console.error('[session] Gagal membatasi izin file sesi ke '
          + '0600 (' + (err && err.message ? err.message : String(err))
          + '); file sesi bisa terbaca pengguna lain di mesin ini '
          + 'sampai izinnya diperbaiki manual.');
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
        const findFullUniqueSid = () => {
          try {
            const xinfo = this.db.prepare(
              'PRAGMA table_xinfo(sessions)').all();
            const pkCols = xinfo.filter((c) => c.pk > 0);
            if (pkCols.length === 1
              && String(pkCols[0].name).toLowerCase() === 'sid') {
              return true;
            }
            for (const idx of this.db.prepare(
              'PRAGMA index_list(sessions)').all()) {
              if (!idx.unique || idx.partial) continue;
              const keyCols = this.db.prepare('PRAGMA index_xinfo('
                + '"' + String(idx.name).replace(/"/g, '""') + '")').all()
                .filter((c) => c.key === 1);
              if (keyCols.length === 1 && keyCols[0].cid >= 0
                && String(keyCols[0].name).toLowerCase() === 'sid') {
                return true;
              }
            }
          } catch (err) {
            // Round 18: not silent — the manual upsert fallback
            // still works, but say why the unique key check failed.
            console.error('[session] Pemeriksaan unique index sid '
              + 'gagal (' + (err && err.message
                ? err.message : String(err)) + '); upsert sesi memakai '
              + 'jalur manual UPDATE/INSERT.');
          }
          return false;
        };
        try {
          const dup = this.db.prepare(
            'SELECT COUNT(*) AS sids, COALESCE(SUM(c), 0) AS rows FROM ('
            + 'SELECT COUNT(*) AS c FROM sessions WHERE sid IS NOT NULL '
            + 'GROUP BY sid HAVING COUNT(*) > 1)').get();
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
        this.hasUniqueSid = findFullUniqueSid();
        if (!this.hasUniqueSid) {
          let lastErr = null;
          for (const candidate of ['idx_sessions_sid_unique',
            'idx_sessions_sid_unique_awanstream',
            'idx_sessions_sid_unique_awanstream_2']) {
            const taken = this.db.prepare(
              'SELECT 1 FROM sqlite_master WHERE name=? COLLATE NOCASE')
              .get(candidate);
            if (taken) continue;
            try {
              this.db.exec('CREATE UNIQUE INDEX "' + candidate
                + '" ON sessions (sid)');
            } catch (err) {
              lastErr = err; // duplicate sids: alternates fail too
              break;
            }
            if (findFullUniqueSid()) break;
          }
          this.hasUniqueSid = findFullUniqueSid();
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
        'SELECT sess FROM sessions WHERE sid = ? AND expired > ?');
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
        'UPDATE sessions SET expired = ?, sess = ? WHERE sid = ?');
      this.stmtSetInsert = this.hasUniqueSid ? null : prepare('set-insert',
        'INSERT INTO sessions (sid, expired, sess) VALUES (?, ?, ?)');
      this.stmtDestroy = prepare('destroy',
        'DELETE FROM sessions WHERE sid = ?');
      this.stmtTouch = prepare('touch',
        'UPDATE sessions SET expired = ? WHERE sid = ?');
      this.stmtCleanup = prepare('cleanup',
        'DELETE FROM sessions WHERE expired <= ?');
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
      try {
        this.stmtCleanup.run(now);
      } catch (err) {
        // Round 18: a RAISE(ABORT) trigger (or any SQL error)
        // used to be swallowed whole — expired sessions survived
        // with no log at all, while the RAISE(IGNORE) path below
        // was logged. Periodic cleanup must never crash the app,
        // but it must say so.
        console.error('[session] Pembersihan sesi kedaluwarsa gagal: '
          + (err && err.message ? err.message : String(err))
          + '. Sesi kedaluwarsa bisa tetap tersimpan sampai '
          + 'trigger/skema sessions diperbaiki manual; pembersihan '
          + 'dicoba lagi berkala dan app tetap jalan.');
        return;
      }
      try {
        // Round 17: a RAISE(IGNORE) trigger makes the DELETE a
        // silent no-op; expired sessions would survive forever.
        const left = this.db.prepare(
          'SELECT COUNT(*) AS c FROM sessions WHERE expired <= ?')
          .get(now).c;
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
    }

    expiryOf(sess) {
      const expires = sess && sess.cookie && sess.cookie.expires;
      const parsed = expires ? new Date(expires).getTime() : NaN;
      if (Number.isFinite(parsed)) return parsed;
      const maxAge = sess && sess.cookie && sess.cookie.maxAge;
      return Date.now() + (Number.isFinite(maxAge) ? maxAge : DEFAULT_TTL_MS);
    }

    get(sid, callback) {
      if (!this.stmtGet) return callback(this.brokenError());
      try {
        const row = this.stmtGet.get(sid, Date.now());
        if (!row) return callback(null, null);
        let sess;
        try {
          sess = JSON.parse(row.sess);
        } catch (_) {
          if (this.stmtDestroy) this.stmtDestroy.run(sid);
          return callback(null, null);
        }
        return callback(null, sess);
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
          'SELECT COUNT(*) AS c FROM sessions WHERE sid = ?').get(sid).c;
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
          'SELECT expired FROM sessions WHERE sid = ?').all(sid);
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
          if (stored === expired) return true;
          if (stored === null || stored === undefined) return false;
          if (typeof stored === 'string' && !stored.trim()) return false;
          if (Buffer.isBuffer(stored)) return false;
          const numeric = Number(stored);
          return Number.isFinite(numeric) && numeric === expired;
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
