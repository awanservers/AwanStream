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
      this.db.exec(
        'CREATE TABLE IF NOT EXISTS sessions (' +
          'sid TEXT PRIMARY KEY, expired INTEGER NOT NULL, sess TEXT NOT NULL)'
      );
      // Round 15: a pre-existing bare sessions table (partial
      // restore) made CREATE TABLE IF NOT EXISTS a no-op and every
      // session query threw. Add missing base columns with safe
      // defaults; a view/virtual sessions object cannot be altered
      // and is logged clearly instead of crashing boot.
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
        // ON CONFLICT(sid) below needs sid to be a unique key; a
        // bare table has no such index (multiple NULL sids allowed).
        this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS '
          + 'idx_sessions_sid_unique ON sessions (sid)');
      } catch (err) {
        console.error('[session] Skema tabel sessions tidak bisa '
          + 'dilengkapi otomatis (' + (err && err.message
            ? err.message : String(err)) + '); sesi login bisa gagal '
          + 'sampai skema sessions dibangun ulang manual.');
      }
      this.stmtGet = this.db.prepare(
        'SELECT sess FROM sessions WHERE sid = ? AND expired > ?'
      );
      this.stmtSet = this.db.prepare(
        'INSERT INTO sessions (sid, expired, sess) VALUES (?, ?, ?) ' +
          'ON CONFLICT(sid) DO UPDATE SET expired = excluded.expired, sess = excluded.sess'
      );
      this.stmtDestroy = this.db.prepare('DELETE FROM sessions WHERE sid = ?');
      this.stmtTouch = this.db.prepare(
        'UPDATE sessions SET expired = ? WHERE sid = ?'
      );
      this.stmtCleanup = this.db.prepare(
        'DELETE FROM sessions WHERE expired <= ?'
      );
      this.cleanup();
      this.cleanupTimer = setInterval(() => this.cleanup(), CLEANUP_INTERVAL_MS);
      if (this.cleanupTimer.unref) this.cleanupTimer.unref();
    }

    cleanup() {
      try {
        this.stmtCleanup.run(Date.now());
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
      try {
        const row = this.stmtGet.get(sid, Date.now());
        if (!row) return callback(null, null);
        let sess;
        try {
          sess = JSON.parse(row.sess);
        } catch (_) {
          this.stmtDestroy.run(sid);
          return callback(null, null);
        }
        return callback(null, sess);
      } catch (err) {
        return callback(err);
      }
    }

    set(sid, sess, callback) {
      try {
        this.stmtSet.run(sid, this.expiryOf(sess), JSON.stringify(sess));
        if (callback) callback(null);
      } catch (err) {
        if (callback) callback(err);
      }
    }

    destroy(sid, callback) {
      try {
        this.stmtDestroy.run(sid);
        if (callback) callback(null);
      } catch (err) {
        if (callback) callback(err);
      }
    }

    touch(sid, sess, callback) {
      try {
        this.stmtTouch.run(this.expiryOf(sess), sid);
        if (callback) callback(null);
      } catch (err) {
        if (callback) callback(err);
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
