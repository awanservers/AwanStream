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
      try { fs.chmodSync(path.join(dir, file), 0o600); } catch (_) {}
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
      // ON CONFLICT(sid) needs sid to be a unique key. A bare
      // table has none, and duplicate sids make CREATE UNIQUE
      // INDEX fail — the old code then crashed preparing the
      // upsert. Detect duplicates (never delete them silently),
      // try the unique index, verify it really is unique on
      // sessions(sid) (IF NOT EXISTS is a no-op when the name is
      // taken by an index elsewhere), and fall back to a manual
      // UPDATE-then-INSERT upsert when no unique key exists.
      this.hasUniqueSid = false;
      if (!this.broken) {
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
        } catch (_) { /* sid column problems surface below */ }
        try {
          this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS '
            + 'idx_sessions_sid_unique ON sessions (sid)');
        } catch (err) {
          console.error('[session] Unique index sid sessions tidak '
            + 'bisa dibuat (' + (err && err.message
              ? err.message : String(err)) + '); upsert sesi memakai '
            + 'jalur manual UPDATE/INSERT sampai skema diperbaiki.');
        }
        try {
          const xinfo = this.db.prepare('PRAGMA table_xinfo(sessions)').all();
          const pkCols = xinfo.filter((c) => c.pk > 0);
          if (pkCols.length === 1
            && String(pkCols[0].name).toLowerCase() === 'sid') {
            this.hasUniqueSid = true;
          } else {
            for (const idx of this.db.prepare(
              'PRAGMA index_list(sessions)').all()) {
              if (!idx.unique) continue;
              const idxCols = this.db.prepare(
                'PRAGMA index_info('
                + '"' + String(idx.name).replace(/"/g, '""') + '")').all()
                .map((c) => String(c.name).toLowerCase());
              if (idxCols.length === 1 && idxCols[0] === 'sid') {
                this.hasUniqueSid = true;
                break;
              }
            }
          }
        } catch (_) { /* fall through to manual upsert */ }
      }
      // Prepare each statement guarded: a schema that still does
      // not fit (missing/generated columns, ...) must fail
      // through callbacks with a clear error, not crash boot.
      const prepare = (label, sql) => {
        if (this.broken) return null;
        try {
          return this.db.prepare(sql);
        } catch (err) {
          this.broken = 'query sesi ' + label + ' tidak bisa '
            + 'disiapkan (' + (err && err.message
              ? err.message : String(err)) + ')';
          console.error('[session] ' + this.broken + '; sesi login '
            + 'akan gagal sampai skema sessions dibangun ulang manual.');
          return null;
        }
      };
      this.stmtGet = prepare('get',
        'SELECT sess FROM sessions WHERE sid = ? AND expired > ?');
      this.stmtSet = this.hasUniqueSid
        ? prepare('set',
          'INSERT INTO sessions (sid, expired, sess) VALUES (?, ?, ?) ' +
            'ON CONFLICT(sid) DO UPDATE SET expired = excluded.expired, sess = excluded.sess')
        : null;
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
      try {
        if (this.stmtCleanup) this.stmtCleanup.run(Date.now());
      } catch (_) {
        // Pembersihan berkala tidak boleh menjatuhkan app.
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
        if (this.hasUniqueSid) {
          this.stmtSet.run(sid, expired, json);
        } else {
          // Manual upsert (no unique key on sid, e.g. duplicates
          // exist): update every copy, insert only when none.
          const run = this.db.transaction(() => {
            const updated = this.stmtSetUpdate.run(expired, json, sid);
            if (!updated.changes) {
              this.stmtSetInsert.run(sid, expired, json);
            }
          });
          run();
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
        return done(null);
      } catch (err) {
        return done(err);
      }
    }

    touch(sid, sess, callback) {
      const done = callback || (() => {});
      if (!this.stmtTouch) return done(this.brokenError());
      try {
        this.stmtTouch.run(this.expiryOf(sess), sid);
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
