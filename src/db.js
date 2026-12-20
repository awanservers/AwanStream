const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');
const { unusedIdentityKey } = require('./rowIdentity');

const dbDir = path.join(__dirname, '..', 'db');
if (!fs.existsSync(dbDir)) fs.mkdirSync(dbDir, { recursive: true });

const db = new Database(path.join(dbDir, 'awanstream.db'));
// DB holds (encrypted) secrets + password hashes: owner-only.
try { fs.chmodSync(dbDir, 0o700); fs.chmodSync(path.join(dbDir, 'awanstream.db'), 0o600); } catch (_) {}
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.pragma('busy_timeout = 5000');

function ensureSchemaInner() {
  const CREATE_TABLES = [
    ['users', `CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`],
    ['videos', `CREATE TABLE IF NOT EXISTS videos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      filename TEXT NOT NULL,
      size_bytes INTEGER NOT NULL DEFAULT 0,
      duration_seconds REAL,
      src_width INTEGER,
      src_height INTEGER,
      src_fps REAL,
      status TEXT NOT NULL DEFAULT 'uploaded', -- uploaded | ready | error (legacy 'transcoding' reset below)
      last_error TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`],
    ['streams', `CREATE TABLE IF NOT EXISTS streams (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      video_id INTEGER NOT NULL,
      platform TEXT NOT NULL,
      rtmp_url TEXT NOT NULL,
      stream_key TEXT NOT NULL,
      loop_video INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'idle', -- idle | running | error
      started_at DATETIME,
      stopped_at DATETIME,
      last_error TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (video_id) REFERENCES videos(id) ON DELETE CASCADE
    )`],
    ['schedules', `CREATE TABLE IF NOT EXISTS schedules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      stream_id INTEGER NOT NULL,
      start_at DATETIME NOT NULL,            -- UTC ISO string
      stop_at DATETIME,                       -- optional; null = manual stop
      status TEXT NOT NULL DEFAULT 'pending', -- pending | started | done | error | cancelled
      last_error TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (stream_id) REFERENCES streams(id) ON DELETE CASCADE
    )`],
    ['playlists', `CREATE TABLE IF NOT EXISTS playlists (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      loop_playlist INTEGER NOT NULL DEFAULT 1,
      shuffle INTEGER NOT NULL DEFAULT 0,
      type TEXT NOT NULL DEFAULT 'video',
      user_id INTEGER DEFAULT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`],
    ['playlist_items', `CREATE TABLE IF NOT EXISTS playlist_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      playlist_id INTEGER NOT NULL,
      video_id INTEGER NOT NULL,
      position INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY (playlist_id) REFERENCES playlists(id) ON DELETE CASCADE,
      FOREIGN KEY (video_id) REFERENCES videos(id) ON DELETE CASCADE
    )`],
    ['playlist_audio_items', `CREATE TABLE IF NOT EXISTS playlist_audio_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      playlist_id INTEGER NOT NULL,
      audio_id INTEGER NOT NULL,
      position INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY (playlist_id) REFERENCES playlists(id) ON DELETE CASCADE,
      FOREIGN KEY (audio_id) REFERENCES audio_tracks(id) ON DELETE CASCADE
    )`],
    ['playlist_title_items', `CREATE TABLE IF NOT EXISTS playlist_title_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      playlist_id INTEGER NOT NULL,
      title TEXT NOT NULL,
      description TEXT DEFAULT '',
      tags TEXT DEFAULT '',
      position INTEGER NOT NULL DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (playlist_id) REFERENCES playlists(id) ON DELETE CASCADE
    )`],
    ['playlist_thumbnail_items', `CREATE TABLE IF NOT EXISTS playlist_thumbnail_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      playlist_id INTEGER NOT NULL,
      image_id INTEGER,
      custom_title TEXT,
      position INTEGER NOT NULL DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (playlist_id) REFERENCES playlists(id) ON DELETE CASCADE,
      FOREIGN KEY (image_id) REFERENCES images(id) ON DELETE SET NULL
    )`],
    ['stream_history', `CREATE TABLE IF NOT EXISTS stream_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      stream_id INTEGER,
      stream_name TEXT NOT NULL,
      video_title TEXT,
      platform TEXT,
      started_at DATETIME,
      stopped_at DATETIME,
      duration_seconds INTEGER DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'completed',
      last_error TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`],
    ['folders', `CREATE TABLE IF NOT EXISTS folders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'video',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`],
    ['images', `CREATE TABLE IF NOT EXISTS images (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      filename TEXT NOT NULL,
      size_bytes INTEGER NOT NULL DEFAULT 0,
      width INTEGER DEFAULT 0,
      height INTEGER DEFAULT 0,
      mime_type TEXT,
      folder_id INTEGER REFERENCES folders(id) ON DELETE SET NULL,
      status TEXT NOT NULL DEFAULT 'uploaded', -- uploaded | unverified | error
      last_error TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`],
    ['audio_tracks', `CREATE TABLE IF NOT EXISTS audio_tracks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      filename TEXT NOT NULL,
      size_bytes INTEGER NOT NULL DEFAULT 0,
      duration_seconds REAL,
      codec TEXT,                       -- aac | mp3 | opus | ...
      bitrate INTEGER,                  -- bits per second
      sample_rate INTEGER,              -- Hz
      channels INTEGER,                 -- 1 = mono, 2 = stereo
      status TEXT NOT NULL DEFAULT 'uploaded', -- uploaded | downloading | error
      last_error TEXT,
      folder_id INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`],
    ['youtube_accounts', `CREATE TABLE IF NOT EXISTS youtube_accounts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      channel_id TEXT,                  -- YouTube channel ID (UC...)
      channel_title TEXT,               -- channel display name
      access_token TEXT,                -- short-lived (1 hour)
      refresh_token TEXT NOT NULL,      -- long-lived, used to get new access_token
      token_type TEXT DEFAULT 'Bearer',
      scope TEXT,                       -- granted scopes
      expiry_date INTEGER,              -- unix ms timestamp when access_token expires
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`],
    ['youtube_uploads', `CREATE TABLE IF NOT EXISTS youtube_uploads (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      video_id INTEGER NOT NULL,
      youtube_video_id TEXT,            -- populated after upload completes
      title TEXT,                       -- title used at upload time
      privacy TEXT DEFAULT 'unlisted',  -- private | unlisted | public
      category_id TEXT DEFAULT '10',    -- 10 = Music
      status TEXT DEFAULT 'pending',    -- pending | uploading | done | error | cancelled
      bytes_sent INTEGER DEFAULT 0,
      total_bytes INTEGER DEFAULT 0,
      percent INTEGER DEFAULT 0,
      last_error TEXT,
      started_at DATETIME,
      finished_at DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (video_id) REFERENCES videos(id) ON DELETE CASCADE
    )`],
    // Fase 2: satu baris per run event otomatis YouTube. Tanpa FK:
    // riwayat run harus tetap tercatat walau jadwal/stream/channel
    // dihapus sesudahnya (broadcast_id tidak boleh hilang dari catatan).
    // ingestion_key_enc = stream key ingestion YouTube, terenkripsi
    // (secretBox), tidak pernah dikirim ke client / di-log.
    ['youtube_live_runs', `CREATE TABLE IF NOT EXISTS youtube_live_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      schedule_id INTEGER,
      stream_id INTEGER,
      youtube_account_id INTEGER,
      occurrence_start TEXT,
      status TEXT NOT NULL DEFAULT 'creating',
      broadcast_id TEXT,
      live_stream_id TEXT,
      ingestion_address TEXT,
      ingestion_key_enc TEXT,
      title TEXT,
      title_item_id INTEGER,
      thumbnail_item_id INTEGER,
      title_index INTEGER,
      thumbnail_index INTEGER,
      title_count INTEGER,
      thumbnail_count INTEGER,
      rotation_applied INTEGER NOT NULL DEFAULT 0,
      cancel_requested INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      cleanup_attempts INTEGER NOT NULL DEFAULT 0,
      next_retry_at TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      completed_at DATETIME
    )`],
    ['settings', `CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT
    )`],
  ];

  // Round 13/14: canonicalize case-variant identifiers (below).
  // Round 16: namespace detection runs BEFORE any CREATE TABLE.
  // A known name may already be taken by a VIEW, a VIRTUAL TABLE,
  // or an INDEX in a hand-restored DB. CREATE TABLE IF NOT EXISTS
  // is a no-op for a view/virtual table but THROWS for an index
  // ("there is already an index named playlists") — boot crashed
  // before any log explained it, and a CREATE TABLE whose FK
  // references an index-named parent throws too. Policy, applied
  // consistently below: never drop/replace such an object (that
  // would destroy data), never crash boot on it, never claim a
  // migration happened — log clearly once per boot that
  // migrations/writes for it are skipped and the schema needs a
  // manual rebuild; reads the object supports keep working.
  // Triggers live in a separate namespace in SQLite (a trigger
  // named playlists coexists with the playlists table and does
  // not block CREATE TABLE), so they are not blockers.
  const KNOWN_TABLES = new Set([
    'users', 'videos', 'streams', 'schedules', 'playlists',
    'playlist_items', 'playlist_audio_items', 'playlist_title_items',
    'playlist_thumbnail_items', 'stream_history', 'folders', 'images',
    'audio_tracks', 'youtube_accounts', 'youtube_uploads',
    'youtube_templates', 'settings', 'youtube_live_runs',
  ]);
  const quoteIdent = (name) => '"' + String(name).replace(/"/g, '""') + '"';
  // Round 15: strip SQL comments before parsing a CREATE statement.
  // A comment claiming AUTOINCREMENT (id INTEGER PRIMARY KEY
  // /*AUTOINCREMENT*/, or a -- AUTOINCREMENT line) made the orphan
  // guard believe sequence protection existed; it inserted a
  // sqlite_sequence row SQLite ignores and new rows inherited
  // orphans. String literals and quoted identifiers are preserved
  // verbatim (a comment marker inside them is data, not a comment).
  const stripSqlComments = (sql) => {
    let out = '';
    let i = 0;
    while (i < sql.length) {
      const ch = sql[i];
      const next = sql[i + 1] || '';
      if (ch === '-' && next === '-') {
        while (i < sql.length && sql[i] !== '\n') i++;
        out += ' ';
        continue;
      }
      if (ch === '/' && next === '*') {
        i += 2;
        while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) i++;
        i += 2;
        out += ' ';
        continue;
      }
      if (ch === "'" || ch === '"' || ch === '`') {
        out += ch; i++;
        while (i < sql.length) {
          out += sql[i];
          if (sql[i] === ch) {
            if (sql[i + 1] === ch) { out += sql[++i]; i++; continue; }
            i++; break;
          }
          i++;
        }
        continue;
      }
      if (ch === '[') {
        while (i < sql.length && sql[i] !== ']') out += sql[i++];
        if (i < sql.length) out += sql[i++];
        continue;
      }
      out += ch; i++;
    }
    return out;
  };
  // Round 16: blank string literals and quoted identifiers before
  // keyword detection. A literal DEFAULT 'WITHOUT ROWID' (or
  // 'AUTOINCREMENT', or a quoted column named "without rowid")
  // is data, not syntax — the old regex on comment-stripped SQL
  // still saw it and logged a WITHOUT ROWID table that was not,
  // skipping the rowid id backfill. Run after stripSqlComments
  // (which already keeps comment markers inside literals intact,
  // so a literal containing '--' or '/*' survives to be blanked
  // here as one literal).
  const blankSqlQuoted = (sql) => {
    let out = '';
    let i = 0;
    while (i < sql.length) {
      const ch = sql[i];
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
  };
  // WITHOUT ROWID / STRICT are only syntax in the tail after the
  // column list's closing paren; a column named `without` of type
  // ROWID, a column named `strict`, a literal DEFAULT 'STRICT',
  // or a /* STRICT */ comment inside the list must not fake them
  // (comments stripped, literals/quoted identifiers blanked).
  const tableOptionsTail = (sql) => {
    const bare = blankSqlQuoted(stripSqlComments(sql || ''));
    const open = bare.indexOf('(');
    if (open < 0) return '';
    let depth = 0;
    for (let i = open; i < bare.length; i++) {
      if (bare[i] === '(') depth++;
      else if (bare[i] === ')') {
        depth--;
        if (depth === 0) return bare.slice(i + 1);
      }
    }
    return '';
  };
  const sqlIsWithoutRowid = (sql) =>
    /\bWITHOUT\s+ROWID\b/i.test(tableOptionsTail(sql));
  // Round 17: a real STRICT table rejects ADD COLUMN with a
  // non-STRICT type (DATETIME/BOOLEAN/VARCHAR/...): boot crashed
  // in addColumn before any log explained it. Detect STRICT from
  // the tail only, and map added column types to STRICT-legal
  // ones with the same semantics (DATETIME values are ISO text,
  // BOOLEAN is 0/1 integer, ...).
  const sqlIsStrict = (sql) => /\bSTRICT\b/i.test(tableOptionsTail(sql));
  // Top-level column/constraint segments of a CREATE TABLE body,
  // literals preserved (callers blank them before keyword checks).
  const columnSegments = (rawSql) => {
    const sql = stripSqlComments(rawSql || '');
    const open = sql.indexOf('(');
    const blanked = blankSqlQuoted(sql);
    let close = -1;
    let depth0 = 0;
    for (let i = open; i >= 0 && i < blanked.length; i++) {
      if (blanked[i] === '(') depth0++;
      else if (blanked[i] === ')') { depth0--; if (depth0 === 0) { close = i; break; } }
    }
    if (open < 0 || close <= open) return [];
    const body = sql.slice(open + 1, close);
    const segments = [];
    let depth = 0;
    let quote = null;
    let current = '';
    for (let i = 0; i < body.length; i++) {
      const ch = body[i];
      if (quote) {
        current += ch;
        if (ch === quote) {
          if (body[i + 1] === quote) { current += body[++i]; }
          else quote = null;
        }
        continue;
      }
      if (ch === "'" || ch === '"' || ch === '`') { quote = ch; current += ch; continue; }
      if (ch === '[') { quote = ']'; current += ch; continue; }
      if (ch === '(') depth++;
      if (ch === ')') depth--;
      if (ch === ',' && depth === 0) { segments.push(current); current = ''; continue; }
      current += ch;
    }
    if (current.trim()) segments.push(current);
    return segments;
  };
  // Round 19: a quoted column name needs no following
  // whitespace in SQLite — "id"TEXT, [id]TEXT, `id`TEXT and
  // 'id'TEXT are all legal, and a bare segment may be just
  // the name (CREATE TABLE t(id, name)). The old patterns all
  // demanded trailing whitespace, so such an id column was
  // invisible here: its declared collation read as BINARY,
  // redundant unique indexes were created, a false "not
  // installed" log printed, and AUTOINCREMENT went unseen.
  // Quoted forms are tried first (the quote terminates the
  // name unambiguously, whatever follows); a bare name must
  // end at whitespace, '(' or the segment end so idTEXT is
  // not mistaken for id.
  const segmentColumnName = (segment) => {
    const m = /^\s*"((?:[^"]|"")+)"/.exec(segment)
      || /^\s*\[([^\]]+)\]/.exec(segment)
      || /^\s*`((?:[^`]|``)+)`/.exec(segment)
      || /^\s*'((?:[^']|'')+)'/.exec(segment)
      || /^\s*([A-Za-z_][A-Za-z0-9_$]*)(?=$|[\s(])/.exec(segment);
    return m ? m[1].replace(/""/g, '"').replace(/``/g, '`')
      .replace(/''/g, "'").toLowerCase()
      : null;
  };
  // Round 18: collation names may be quoted identifiers in every
  // form SQLite accepts — COLLATE "NOCASE", [NOCASE], `NOCASE`,
  // 'NOCASE' — and the old bare-word regex read those as BINARY,
  // so a real full unique index looked collation-mismatched,
  // redundant indexes were created, and a false "unique index
  // not installed / duplicates can enter" log was printed.
  // Scan outside literals/quoted identifiers (a DEFAULT
  // 'COLLATE RTRIM' literal or a quoted column named "collate"
  // is data, not syntax), then parse the collation token in
  // any quoted or bare form, case-insensitively.
  const parseColumnCollation = (segment) => {
    const sql = segment || '';
    let i = 0;
    const skipQuoted = () => {
      const ch = sql[i];
      if (ch === '[') {
        while (i < sql.length && sql[i] !== ']') i++;
        if (i < sql.length) i++;
        return;
      }
      i++;
      while (i < sql.length) {
        if (sql[i] === ch) {
          if (sql[i + 1] === ch) { i += 2; continue; }
          i++; break;
        }
        i++;
      }
    };
    let depth = 0;
    while (i < sql.length) {
      const ch = sql[i];
      if (ch === "'" || ch === '"' || ch === '`' || ch === '[') {
        skipQuoted();
        continue;
      }
      // COLLATE inside CHECK(...)/DEFAULT (...) is an expression
      // collation, not the column's declared collation.
      if (ch === '(') { depth++; i++; continue; }
      if (ch === ')') { depth = Math.max(0, depth - 1); i++; continue; }
      if (depth === 0 && /[A-Za-z_]/.test(ch)) {
        let j = i;
        while (j < sql.length && /[A-Za-z0-9_$]/.test(sql[j])) j++;
        const word = sql.slice(i, j);
        i = j;
        if (word.toLowerCase() !== 'collate') continue;
        let k = i;
        while (k < sql.length && /\s/.test(sql[k])) k++;
        const rest = sql.slice(k);
        const m = /^"((?:[^"]|"")+)"/.exec(rest)
          || /^\[([^\]]+)\]/.exec(rest)
          || /^`((?:[^`]|``)+)`/.exec(rest)
          || /^'((?:[^']|'')+)'/.exec(rest)
          || /^([A-Za-z_][A-Za-z0-9_]*)/.exec(rest);
        if (m) {
          return m[1].replace(/""/g, '"').replace(/``/g, '`')
            .replace(/''/g, "'").toUpperCase();
        }
        // COLLATE not followed by a name (e.g. a column named
        // collate in a CHECK): keep scanning.
        continue;
      }
      i++;
    }
    return 'BINARY';
  };
  const knownObjects = new Map(); // lower name -> {name, kind, withoutRowid}
  try {
    for (const row of db.prepare(
      "SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'")
      .all()) {
      const lower = String(row.name).toLowerCase();
      if (!KNOWN_TABLES.has(lower)) continue;
      if (row.type === 'trigger') continue; // separate namespace
      const bare = blankSqlQuoted(stripSqlComments(row.sql || ''));
      const kind = row.type === 'view' ? 'view'
        : row.type === 'index' ? 'index'
        : /^\s*CREATE\s+VIRTUAL\s+TABLE\b/i.test(bare) ? 'virtual'
        : 'table';
      knownObjects.set(lower, {
        name: row.name,
        kind,
        sql: row.sql || '',
        withoutRowid: kind === 'table' && sqlIsWithoutRowid(row.sql || ''),
        strict: kind === 'table' && sqlIsStrict(row.sql || ''),
      });
    }
  } catch (err) {
    console.error('[db] Deteksi jenis objek tabel dikenal gagal: '
      + (err && err.message ? err.message : String(err)));
  }
  const nonTableTables = new Set([...knownObjects.entries()]
    .filter(([, o]) => o.kind !== 'table').map(([name]) => name));
  const withoutRowidTables = new Set([...knownObjects.entries()]
    .filter(([, o]) => o.withoutRowid).map(([name]) => name));
  const strictTables = new Set([...knownObjects.entries()]
    .filter(([, o]) => o.strict).map(([name]) => name));
  for (const name of nonTableTables) {
    const obj = knownObjects.get(name);
    console.error('[db] ' + name + ' adalah '
      + (obj.kind === 'view' ? 'VIEW'
        : obj.kind === 'index' ? 'INDEX' : 'VIRTUAL TABLE')
      + ', bukan tabel biasa; migrasi kolom, karantina referensi, dan '
      + 'tulisan handler ke ' + name + ' akan gagal/dilewati. Objek '
      + 'tidak dihapus/diubah otomatis — bangun ulang skema ' + name
      + ' sebagai tabel biasa secara manual.');
  }
  for (const name of withoutRowidTables) {
    console.error('[db] Tabel ' + name + ' adalah WITHOUT ROWID, bukan '
      + 'skema bawaan AwanStream; tidak ada rowid dan id tidak '
      + 'terisi otomatis seperti tabel biasa. Data tidak diubah — '
      + 'bangun ulang skema ' + name + ' sebagai tabel biasa secara '
      + 'manual bila handler gagal menulis ke tabel ini.');
  }
  // Create missing tables one by one, skipping namespace-blocked
  // names. A failure (e.g. an FK referencing an index-named
  // parent) is logged and that table is treated as non-table for
  // the rest of the boot instead of crashing it.
  for (const [name, sql] of CREATE_TABLES) {
    if (nonTableTables.has(name)) continue;
    try {
      db.exec(sql);
    } catch (err) {
      nonTableTables.add(name);
      console.error('[db] Gagal membuat tabel ' + name + ': '
        + (err && err.message ? err.message : String(err))
        + '. Tabel itu tidak tersedia boot ini; fitur terkait bisa '
        + 'gagal sampai skema diperbaiki manual. Objek yang sudah '
        + 'ada tidak dihapus/diubah otomatis.');
    }
  }
  for (const name of KNOWN_TABLES) {
    if (name === 'youtube_templates') continue; // created below
    if (nonTableTables.has(name)) continue;
    const exists = db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name=? COLLATE NOCASE")
      .get(name);
    if (!exists) {
      nonTableTables.add(name);
      console.error('[db] Tabel ' + name + ' tidak ada dan tidak bisa '
        + 'dibuat boot ini; migrasi/tulisan ke tabel itu dilewati dan '
        + 'fitur terkait bisa gagal sampai skema diperbaiki manual.');
    }
  }
  const actualTableName = (table) => {
    const obj = knownObjects.get(table);
    if (obj && obj.kind === 'table') return obj.name;
    const row = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name=? COLLATE NOCASE")
      .get(table);
    return row ? row.name : table;
  };
  // Canonicalize case-variant table/column names of known tables
  // (Playlists/Type): SQLite resolves them case-insensitively but
  // row keys keep declared case. Unknown tables are left alone.
  // table_xinfo (not table_info) so GENERATED columns are seen.
  // A case-only table rename goes through a temporary name.
  try {
    const tables = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
      .all().map((r) => r.name)
      .filter((name) => KNOWN_TABLES.has(String(name).toLowerCase())
        && !nonTableTables.has(String(name).toLowerCase()));
    for (const table of tables) {
      const cols = db.prepare('PRAGMA table_xinfo(' + quoteIdent(table) + ')').all();
      for (const col of cols) {
        if (col.hidden === 1) continue; // hidden (virtual-table) column
        const lower = String(col.name).toLowerCase();
        if (col.name !== lower) {
          try {
            db.exec('ALTER TABLE ' + quoteIdent(table)
              + ' RENAME COLUMN ' + quoteIdent(col.name)
              + ' TO ' + quoteIdent(lower));
          } catch (err) {
            console.error('[db] Gagal menormalkan nama kolom ' + table + '.'
              + col.name + ' ke ' + lower + ': '
              + (err && err.message ? err.message : String(err)));
          }
        }
      }
      const lowerTable = String(table).toLowerCase();
      if (table !== lowerTable) {
        try {
          let tmp = '__awanstream_rename_' + lowerTable;
          let n = 1;
          while (db.prepare(
            "SELECT 1 FROM sqlite_master WHERE name=? COLLATE NOCASE").get(tmp)) {
            tmp = '__awanstream_rename_' + lowerTable + '_' + (n++);
          }
          db.exec('ALTER TABLE ' + quoteIdent(table) + ' RENAME TO ' + quoteIdent(tmp));
          db.exec('ALTER TABLE ' + quoteIdent(tmp) + ' RENAME TO ' + quoteIdent(lowerTable));
        } catch (err) {
          console.error('[db] Gagal menormalkan nama tabel ' + table
            + ' ke ' + lowerTable + ': '
            + (err && err.message ? err.message : String(err)));
        }
      }
    }
  } catch (err) {
    console.error('[db] Normalisasi nama tabel/kolom gagal: '
      + (err && err.message ? err.message : String(err)));
  }

  // Fitur AI sudah dihapus: bersihkan sisa pengaturannya (termasuk API
  // key tersimpan) dari install lama. Idempotent, aman tiap boot.
  if (!nonTableTables.has('settings') && db.prepare('PRAGMA table_xinfo(settings)').all().some((c) => String(c.name).toLowerCase() === 'key')) {
    try {
      db.prepare("DELETE FROM settings WHERE key IN ('ai_provider', 'ai_base_url', 'ai_api_key', 'ai_model')").run();
      // Round 16: a BEFORE DELETE trigger RAISE(IGNORE) makes the
      // DELETE a silent no-op; the stored API key would survive
      // while boot claimed cleanup. Verify and log honestly.
      const left = db.prepare("SELECT COUNT(*) AS c FROM settings WHERE key IN ('ai_provider', 'ai_base_url', 'ai_api_key', 'ai_model')").get().c;
      if (left > 0) {
        console.error('[db] Pembersihan pengaturan AI lama di settings '
          + 'tidak tuntas: ' + left + ' baris masih ada sesudah DELETE '
          + '(mungkin diabaikan trigger RAISE(IGNORE)), termasuk '
          + 'kemungkinan API key lama. Hapus manual dari tabel settings.');
      }
    } catch (err) {
      console.error('[db] Pembersihan pengaturan AI lama di settings gagal: '
        + (err && err.message ? err.message : String(err)));
    }
  }

  // Round 13: SQLite identifiers are case-insensitive, but PRAGMA
  // table_info returns column names exactly as declared. A legacy /
  // hand-restored schema may declare Type/TYPE/Shuffle/Folder_ID;
  // a case-sensitive includes() then tried to ADD COLUMN type again
  // and boot crashed with "duplicate column name". Every migration
  // column list below is normalized to lowercase before includes(),
  // and every ALTER failure is logged with its table.column
  // (round 17: boot continues, never silently).
  // Round 14: table_xinfo, not table_info — generated columns
  // (hidden 2/3) must count as existing or ADD COLUMN crashes boot
  // with "duplicate column name".
  const tableXinfo = (table) =>
    db.prepare('PRAGMA table_xinfo(' + quoteIdent(table) + ')').all();
  const tableCols = (table) =>
    tableXinfo(table).map((c) => String(c.name).toLowerCase());
  const isGeneratedCol = (table, name) => {
    const col = tableXinfo(table)
      .find((c) => String(c.name).toLowerCase() === name);
    return !!col && col.hidden >= 2;
  };
  const nonTableAddLogged = new Set();
  // Round 17: STRICT tables only accept INT/INTEGER/REAL/TEXT/
  // BLOB/ANY column types. Map the declared migration type to
  // the STRICT-legal type with the same value semantics so the
  // column (and the feature reading it) keeps working instead of
  // crashing boot: DATETIME/DATE/TIME/VARCHAR/CHAR/CLOB hold
  // text, BOOLEAN holds 0/1, NUMERIC/DECIMAL/FLOAT/DOUBLE hold
  // numbers (REAL), anything unknown becomes ANY.
  const strictTypeFor = (type) => {
    const m = /^\s*([A-Za-z]+)(?:\s*\([^)]*\))?\s*(.*)$/.exec(String(type));
    if (!m) return 'ANY';
    const base = m[1].toUpperCase();
    const rest = (m[2] || '').trim();
    let mapped = 'ANY';
    if (['INT', 'INTEGER', 'BIGINT', 'SMALLINT', 'TINYINT',
      'BOOLEAN', 'BOOL'].includes(base)) mapped = 'INTEGER';
    else if (['TEXT', 'VARCHAR', 'CHAR', 'CLOB', 'DATETIME', 'DATE',
      'TIME', 'TIMESTAMP', 'UUID'].includes(base)) mapped = 'TEXT';
    else if (['REAL', 'FLOAT', 'DOUBLE', 'NUMERIC',
      'DECIMAL'].includes(base)) mapped = 'REAL';
    else if (base === 'BLOB') mapped = 'BLOB';
    return mapped + (rest ? ' ' + rest : '');
  };
  const addColumn = (table, cols, name, type, def) => {
    if (cols.includes(name)) return false;
    if (nonTableTables.has(table)) {
      if (!nonTableAddLogged.has(table)) {
        nonTableAddLogged.add(table);
        console.error('[db] Kolom ' + table + '.' + name + ' (dan kolom '
          + 'lain yang hilang) tidak bisa ditambahkan: ' + table
          + ' bukan tabel biasa. Query handler yang membaca kolom itu '
          + 'akan gagal sampai skema dibangun ulang manual.');
      }
      return false;
    }
    const effectiveType = strictTables.has(table)
      ? strictTypeFor(type) : type;
    try {
      db.exec('ALTER TABLE ' + quoteIdent(table) + ' ADD COLUMN '
        + quoteIdent(name) + ' ' + effectiveType + ' DEFAULT ' + def);
    } catch (err) {
      // Round 17: one legacy table must not kill boot. Log the
      // exact column and the consequence; other tables/columns
      // still migrate, and handlers reading this column fail
      // honestly until the schema is fixed manually.
      console.error('[db] Migrasi kolom ' + table + '.' + name + ' gagal: '
        + (err && err.message ? err.message : String(err))
        + '. Boot dilanjutkan dan migrasi lain tetap jalan; query '
        + 'handler yang membaca kolom ' + name + ' bisa gagal sampai '
        + 'skema ' + table + ' diperbaiki manual.');
      return false;
    }
    cols.push(name);
    return true;
  };
  const makeAdder = (table, cols) => (name, type, def) =>
    addColumn(table, cols, name, type, def);

  // Round 14: a known table with NO id column at all (partial
  // restore) booted clean, then every handler query selecting id
  // 500ed. Add a plain id column and backfill it from rowid so
  // existing rows keep a stable identity; log loudly because new
  // inserts will not auto-assign ids on such a table (a PRIMARY
  // KEY cannot be added by ALTER TABLE) — the schema needs a
  // manual rebuild. settings is excluded: key is its primary key
  // by design. Rows whose id exists but is NULL are likewise
  // logged (never deleted or guessed); the orphan guard below
  // uses NOT EXISTS so a NULL target id no longer blinds it.
  for (const table of KNOWN_TABLES) {
    if (table === 'settings') continue;
    if (nonTableTables.has(table)) continue; // logged above
    const exists = db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name=? COLLATE NOCASE")
      .get(table);
    if (!exists) continue; // created later in this function, with id
    let addedId = false;
    if (!tableCols(table).includes('id')) {
      try {
        db.exec('ALTER TABLE ' + quoteIdent(table) + ' ADD COLUMN id INTEGER');
        addedId = true;
      } catch (err) {
        console.error('[db] Gagal menambahkan kolom id ke tabel ' + table
          + ': ' + (err && err.message ? err.message : String(err)));
      }
    }
    // A non-PK id is not a valid FK parent key: with foreign_keys
    // ON, any UPDATE on a child table referencing it fails with
    // "foreign key mismatch" (including the orphan quarantine
    // below). A unique index on id makes it a valid parent key
    // (multiple NULLs still allowed) and stops duplicate ids.
    const idCol = tableXinfo(table)
      .find((c) => String(c.name).toLowerCase() === 'id');
    if (idCol && !idCol.pk) {
      // Round 17: a PARTIAL unique index (WHERE id>0), an
      // expression index, or a collation-mismatched index named
      // idx_<table>_id_unique passed the old unique+column check
      // while duplicate ids outside the predicate still entered
      // and FK child inserts failed "foreign key mismatch" with
      // no log. A valid FK parent key is a FULL unique index:
      // unique=1, partial=0, exactly one key column, that column
      // is id itself (cid>=0, not an expression), and its
      // collation matches the id column's collation (DESC order
      // is fine). Search every index on the table first — a
      // differently named full unique index is just as valid.
      // Round 19 note: a table-level UNIQUE(id COLLATE
      // NOCASE) autoindex DOES prevent duplicates (NOCASE
      // equality is a superset of BINARY), but it is NOT a
      // valid FK parent key for a BINARY id column — SQLite
      // raises "foreign key mismatch" on child inserts
      // (verified; same for RTRIM and for a NOCASE index on
      // an INTEGER id, round 17). The exact-collation index
      // created below is therefore not redundant: without it
      // every FK child referencing this table breaks. Only
      // an exact collation match counts as the FK parent key.
      const indexCollationCovers = (indexColl, columnColl) =>
        indexColl === columnColl;
      const idCollation = (() => {
        const obj = knownObjects.get(table);
        const sql = obj && obj.sql ? obj.sql : '';
        for (const segment of columnSegments(sql)) {
          if (segmentColumnName(segment) !== 'id') continue;
          return parseColumnCollation(segment);
        }
        return 'BINARY';
      })();
      const findFullUniqueIdIndex = () => {
        for (const idx of db.prepare('PRAGMA index_list('
          + quoteIdent(table) + ')').all()) {
          if (!idx.unique || idx.partial) continue;
          const keyCols = db.prepare('PRAGMA index_xinfo('
            + quoteIdent(idx.name) + ')').all()
            .filter((c) => c.key === 1);
          if (keyCols.length === 1 && keyCols[0].cid >= 0
            && String(keyCols[0].name).toLowerCase() === 'id'
            && indexCollationCovers(
              String(keyCols[0].coll || 'BINARY').toUpperCase(),
              idCollation)) {
            return idx;
          }
        }
        return null;
      };
      const idxName = 'idx_' + table + '_id_unique';
      if (!findFullUniqueIdIndex()) {
        // The expected name may be taken by a partial/wrong-form
        // index (never dropped or altered silently); try the
        // expected name, then deterministic alternates, so a
        // table without duplicate ids still gets real protection.
        let lastErr = null;
        for (const candidate of [idxName, idxName + '_awanstream',
          idxName + '_awanstream_2', idxName + '_awanstream_3']) {
          const taken = db.prepare(
            'SELECT 1 FROM sqlite_master WHERE name=? COLLATE NOCASE')
            .get(candidate);
          if (taken) continue;
          try {
            db.exec('CREATE UNIQUE INDEX ' + quoteIdent(candidate)
              + ' ON ' + quoteIdent(table) + ' (id)');
          } catch (err) {
            lastErr = err; // e.g. duplicate ids: alternates fail too
            break;
          }
          if (findFullUniqueIdIndex()) break;
        }
        if (!findFullUniqueIdIndex()) {
          console.error('[db] Unique index penuh id tabel ' + table
            + ' TIDAK terpasang (nama ' + idxName + ' mungkin sudah '
            + 'dipakai index partial/salah bentuk/index lain'
            + (lastErr ? ', atau pembuatan index gagal: '
              + (lastErr.message ? lastErr.message : String(lastErr))
              : '')
            + '); id duplikat bisa masuk dan referensi FK ke tabel '
            + 'ini bisa gagal "foreign key mismatch" sampai skema '
            + 'diperbaiki manual (bersihkan id duplikat lalu buat '
            + 'unique index penuh pada id, atau bangun ulang tabel). '
            + 'Index/objek yang sudah ada tidak dihapus/diubah '
            + 'otomatis.');
        }
      }
    }
    if (addedId && withoutRowidTables.has(table)) {
      // No rowid exists to backfill from: ids stay NULL. Say so,
      // instead of the old claim that they were filled from rowid.
      console.error('[db] Tabel ' + table + ' adalah WITHOUT ROWID dan '
        + 'tidak punya kolom id; kolom id ditambahkan tetapi TIDAK bisa '
        + 'diisi dari rowid (tabel WITHOUT ROWID tidak punya rowid), '
        + 'jadi id baris lama tetap NULL dan insert baru tidak mendapat '
        + 'id otomatis — skema tabel ini perlu dibangun ulang manual.');
    } else if (addedId) {
      // Round 16: a BEFORE UPDATE trigger RAISE(IGNORE) makes the
      // backfill UPDATE a silent no-op; verify by recounting NULL
      // ids and log honestly how many rows were actually filled.
      let before = null;
      let after = null;
      try {
        before = db.prepare('SELECT COUNT(*) AS c FROM '
          + quoteIdent(table) + ' WHERE id IS NULL').get().c;
        db.prepare('UPDATE ' + quoteIdent(table)
          + ' SET id=rowid WHERE id IS NULL').run();
        after = db.prepare('SELECT COUNT(*) AS c FROM '
          + quoteIdent(table) + ' WHERE id IS NULL').get().c;
      } catch (err) {
        console.error('[db] Gagal mengisi id tabel ' + table + ' dari rowid: '
          + (err && err.message ? err.message : String(err)));
      }
      if (after !== null && after > 0) {
        console.error('[db] Tabel ' + table + ' tidak punya kolom id; '
          + 'kolom id ditambahkan tetapi backfill dari rowid hanya '
          + 'mengisi ' + (before - after) + ' dari ' + before + ' baris; '
          + after + ' baris id-nya tetap NULL (UPDATE mungkin '
          + 'diabaikan trigger RAISE(IGNORE)) dan tidak bisa '
          + 'dirujuk/diubah lewat panel. Insert baru juga tidak '
          + 'mendapat id otomatis — skema tabel ini perlu dibangun '
          + 'ulang manual.');
      } else {
        console.error('[db] Tabel ' + table + ' tidak punya kolom id; '
          + 'kolom id ditambahkan dan diisi dari rowid agar query tidak '
          + 'gagal, tetapi insert baru tidak mendapat id otomatis — '
          + 'skema tabel ini perlu dibangun ulang manual.');
      }
    }
    try {
      const nullIds = db.prepare('SELECT COUNT(*) AS c FROM '
        + quoteIdent(table) + ' WHERE id IS NULL').get().c;
      if (nullIds > 0) {
        console.error('[db] Tabel ' + table + ' punya ' + nullIds
          + ' baris dengan id NULL; baris itu tidak bisa dirujuk/diubah '
          + 'lewat panel dan dibiarkan apa adanya (tidak dihapus).');
      }
    } catch (_) { /* id still missing: already logged above */ }
  }

  // Lightweight migrations: add encode-related columns to existing installs.
  const cols = tableCols('streams');
  const add = makeAdder('streams', cols);
  // Round 14: base columns the playlist/stream handlers read.
  add('name', 'TEXT NOT NULL', "''");
  add('video_id', 'INTEGER', 'NULL');
  add('platform', 'TEXT NOT NULL', "''");
  add('rtmp_url', 'TEXT NOT NULL', "''");
  add('stream_key', 'TEXT NOT NULL', "''");
  add('loop_video', 'INTEGER NOT NULL', '1');
  add('status', 'TEXT NOT NULL', "'idle'");
  add('started_at', 'DATETIME', 'NULL');
  add('stopped_at', 'DATETIME', 'NULL');
  add('last_error', 'TEXT', 'NULL');
  add('created_at', 'DATETIME', 'NULL');
  add('re_encode', 'INTEGER NOT NULL', '1');
  add('video_bitrate', 'TEXT', "'2500k'");
  add('keyframe_interval', 'INTEGER NOT NULL', '2');
  add('preset', 'TEXT', "'veryfast'");
  add('playlist_id', 'INTEGER', 'NULL');
  add('audio_id', 'INTEGER', 'NULL');
  add('audio_volume', 'TEXT', "'0.3'");
  add('audio_mode', 'TEXT', "'mix'");
  add('title_playlist_id', 'INTEGER', 'NULL');
  add('thumbnail_playlist_id', 'INTEGER', 'NULL');
  add('channel_name', 'TEXT', 'NULL');
  add('category', 'TEXT', "'Music'");
  // Per-stream playlist mode (see src/playlistMode.js). NULL = inherit the
  // playlist's shuffle/loop_playlist; 0/1 = this stream's own choice.
  add('playlist_shuffle', 'INTEGER', 'NULL');
  add('playlist_loop', 'INTEGER', 'NULL');

  const vcols = tableCols('videos');
  const addv = makeAdder('videos', vcols);
  // Round 14: base asset columns (title/filename/...) — without
  // them boot was clean but playlist/library queries 500ed.
  addv('title', 'TEXT NOT NULL', "''");
  addv('filename', 'TEXT NOT NULL', "''");
  addv('size_bytes', 'INTEGER NOT NULL', '0');
  addv('created_at', 'DATETIME', 'NULL');
  // Existing rows are raw uploads, so mark them as 'uploaded' (not 'ready')
  // to reflect the actual file state.
  addv('status', 'TEXT NOT NULL', "'uploaded'");
  addv('last_error', 'TEXT', 'NULL');
  addv('duration_seconds', 'REAL', 'NULL');
  addv('src_width', 'INTEGER', 'NULL');
  addv('src_height', 'INTEGER', 'NULL');
  addv('src_fps', 'REAL', 'NULL');
  addv('folder_id', 'INTEGER', 'NULL');
  addv('thumbnail', 'TEXT', 'NULL');
  addv('loop_job_id', 'TEXT', 'NULL');
  addv('has_audio', 'INTEGER', 'NULL');
  addv('gop_seconds', 'REAL', 'NULL');         // measured keyframe interval (sec)
  addv('video_bitrate_kbps', 'INTEGER', 'NULL'); // measured average video bitrate
  addv('video_codec', 'TEXT', 'NULL'); // probed codec_name, e.g. h264/hevc
  addv('audio_codec', 'TEXT', 'NULL'); // probed codec_name, e.g. aac/mp3
  // Re-encode was removed: rows stuck mid-encode from an older
  // version go back to 'uploaded' so the readiness badge explains them.
  if (nonTableTables.has('videos')) {
    console.error('[db] Reset status transcoding videos dilewati: videos '
      + 'bukan tabel biasa, UPDATE tidak bisa dilakukan.');
  } else if (isGeneratedCol('videos', 'status')) {
    // Round 15: this UPDATE used to be skipped silently for a
    // generated status column. Log it when rows are actually stuck.
    try {
      const stuck = db.prepare(
        "SELECT COUNT(*) AS c FROM videos WHERE status='transcoding'").get().c;
      if (stuck) {
        console.error('[db] videos.status adalah kolom GENERATED; '
          + stuck + ' baris berstatus transcoding tidak bisa direset '
          + 'ke uploaded lewat UPDATE dan dibiarkan apa adanya — '
          + 'perbaiki skema videos manual.');
      }
    } catch (err) {
      console.error('[db] Pemeriksaan videos.status generated gagal: '
        + (err && err.message ? err.message : String(err)));
    }
  } else {
    try {
      db.exec("UPDATE videos SET status='uploaded' WHERE status='transcoding'");
      // Round 16: RAISE(IGNORE) trigger = silent no-op; verify.
      const stuck = db.prepare(
        "SELECT COUNT(*) AS c FROM videos WHERE status='transcoding'").get().c;
      if (stuck > 0) {
        console.error('[db] Reset status transcoding videos tidak '
          + 'tuntas: ' + stuck + ' baris masih berstatus transcoding '
          + 'sesudah UPDATE (mungkin diabaikan trigger '
          + 'RAISE(IGNORE)) dan dibiarkan apa adanya — perbaiki '
          + 'skema videos manual.');
      }
    } catch (err) {
      console.error('[db] Reset status transcoding videos gagal: '
        + (err && err.message ? err.message : String(err)));
    }
  }

  // Playlist migrations.
  const pcols = tableCols('playlists');
  const addp = makeAdder('playlists', pcols);
  // Round 13: CREATE TABLE IF NOT EXISTS adds nothing to an existing
  // (legacy / partially restored) table, so base columns the queries
  // rely on may be missing entirely — GET /playlists then 500s on
  // p.created_at / p.name with no migration log. Add any missing base
  // column with a safe default. created_at cannot default to
  // CURRENT_TIMESTAMP in ALTER TABLE, so existing rows get NULL
  // (sorts last under ORDER BY created_at DESC) instead of a fake date.
  addp('name', 'TEXT NOT NULL', "''");
  addp('loop_playlist', 'INTEGER NOT NULL', '1');
  addp('created_at', 'DATETIME', 'NULL');
  addp('shuffle', 'INTEGER NOT NULL', '0');
  // Round 12: a DB old enough to have NO type column at all gets
  // every existing row filled with the ALTER default 'video', so
  // content inference at the end (which only looks at ''/NULL rows)
  // never saw them — a legacy title/thumbnail/muxing playlist or
  // image/audio folder was stranded as an empty-looking video row.
  // Record per table whether the column was just added; if so, the
  // rows that already existed are marked '' in the same transaction
  // as the ALTER, making exactly those rows inference candidates
  // (and, if inference fails or the process dies first, they stay
  // '' and are retried next boot instead of being stranded). The
  // ALTER default itself stays 'video': inserts after the migration
  // rely on it (create-playlist-from-folder inserts without type).
  if (!pcols.includes('type') && nonTableTables.has('playlists')) {
    console.error('[db] Kolom type tabel playlists hilang dan tidak bisa '
      + 'ditambahkan: playlists bukan tabel biasa. Query handler yang '
      + 'membaca type akan gagal sampai skema dibangun ulang manual.');
  } else if (!pcols.includes('type')) {
    try {
      let stranded = 0;
      db.transaction(() => {
        const total = db.prepare('SELECT COUNT(*) AS c FROM playlists').get().c;
        db.exec(`ALTER TABLE playlists ADD COLUMN type TEXT NOT NULL DEFAULT 'video'`);
        db.exec(`UPDATE playlists SET type=''`);
        // Round 16: RAISE(IGNORE) trigger = silent no-op; rows left
        // at the 'video' default are invisible to inference.
        const marked = db.prepare(
          "SELECT COUNT(*) AS c FROM playlists WHERE type=''").get().c;
        stranded = total - marked;
      })();
      if (stranded > 0) {
        console.error('[db] Penandaan baris lama playlists untuk inferensi '
          + 'tipe tidak tuntas: ' + stranded + ' baris tetap type '
          + "'video' sesudah UPDATE (mungkin diabaikan trigger "
          + 'RAISE(IGNORE)), jadi inferensi tipe tidak akan melihat '
          + 'baris itu dan isinya bisa tersembunyi dari panel sampai '
          + 'type-nya diperbaiki manual.');
      }
    } catch (err) {
      // Round 17: e.g. a BEFORE UPDATE trigger RAISE(ABORT) on a
      // type-less table rolls the transaction back. Boot must not
      // die on one legacy table: log exactly what is missing and
      // continue; inference below logs its own failure and the
      // playlist handlers fail honestly until fixed manually.
      console.error('[db] Migrasi kolom type tabel playlists '
        + '(ALTER + penandaan baris lama) gagal: '
        + (err && err.message ? err.message : String(err))
        + '. Boot dilanjutkan; kolom type/inferensi playlist bisa '
        + 'tidak tersedia sampai skema playlists diperbaiki manual.');
    }
    if (tableCols('playlists').includes('type')
      && !pcols.includes('type')) pcols.push('type');
  }
  addp('user_id', 'INTEGER', 'NULL');

  // Folders migrations: folder type (video or audio)
  const fcols = tableCols('folders');
  const addf = makeAdder('folders', fcols);
  // Round 13: same missing-base-column guard as playlists above.
  addf('name', 'TEXT NOT NULL', "''");
  addf('created_at', 'DATETIME', 'NULL');
  if (!fcols.includes('type') && nonTableTables.has('folders')) {
    console.error('[db] Kolom type tabel folders hilang dan tidak bisa '
      + 'ditambahkan: folders bukan tabel biasa. Query handler yang '
      + 'membaca type akan gagal sampai skema dibangun ulang manual.');
  } else if (!fcols.includes('type')) {
    try {
      let stranded = 0;
      db.transaction(() => {
        const total = db.prepare('SELECT COUNT(*) AS c FROM folders').get().c;
        db.exec(`ALTER TABLE folders ADD COLUMN type TEXT NOT NULL DEFAULT 'video'`);
        db.exec(`UPDATE folders SET type=''`);
        // Round 16: RAISE(IGNORE) trigger = silent no-op; rows left
        // at the 'video' default are invisible to inference.
        const marked = db.prepare(
          "SELECT COUNT(*) AS c FROM folders WHERE type=''").get().c;
        stranded = total - marked;
      })();
      if (stranded > 0) {
        console.error('[db] Penandaan baris lama folders untuk inferensi '
          + 'tipe tidak tuntas: ' + stranded + ' baris tetap type '
          + "'video' sesudah UPDATE (mungkin diabaikan trigger "
          + 'RAISE(IGNORE)), jadi inferensi tipe tidak akan melihat '
          + 'baris itu dan isinya bisa tersembunyi dari panel sampai '
          + 'type-nya diperbaiki manual.');
      }
    } catch (err) {
      // Round 17: same boot isolation as playlists type above.
      console.error('[db] Migrasi kolom type tabel folders '
        + '(ALTER + penandaan baris lama) gagal: '
        + (err && err.message ? err.message : String(err))
        + '. Boot dilanjutkan; kolom type/inferensi folder bisa '
        + 'tidak tersedia sampai skema folders diperbaiki manual.');
    }
    if (tableCols('folders').includes('type')
      && !fcols.includes('type')) fcols.push('type');
  }

  // Round 13: content-table column guards. An existing
  // playlist_items without position let inference succeed, then
  // GET /playlists 500ed on ORDER BY pi.position. Add every missing
  // content column the handlers read/write, with safe defaults —
  // EXCEPT playlist_id: a content table without playlist_id keeps
  // the round-12 behaviour (inference for that side fails, logs
  // once, rows stay ''/NULL and are retried next boot); inventing
  // the column here would silently orphan every existing row.
  const contentColumnGuards = [
    ['playlist_items', [
      ['video_id', 'INTEGER', 'NULL'],
      ['position', 'INTEGER NOT NULL', '0'],
    ]],
    ['playlist_audio_items', [
      ['audio_id', 'INTEGER', 'NULL'],
      ['position', 'INTEGER NOT NULL', '0'],
    ]],
    ['playlist_title_items', [
      ['title', 'TEXT NOT NULL', "''"],
      ['description', 'TEXT', "''"],
      ['tags', 'TEXT', "''"],
      ['position', 'INTEGER NOT NULL', '0'],
      ['created_at', 'DATETIME', 'NULL'],
    ]],
    ['playlist_thumbnail_items', [
      ['image_id', 'INTEGER', 'NULL'],
      ['custom_title', 'TEXT', 'NULL'],
      ['position', 'INTEGER NOT NULL', '0'],
      ['created_at', 'DATETIME', 'NULL'],
    ]],
  ];
  for (const [table, columns] of contentColumnGuards) {
    const addc = makeAdder(table, tableCols(table));
    for (const [name, type, def] of columns) addc(name, type, def);
  }

  // Legacy rows predating the type columns can carry type='' (or NULL
  // on a hand-built schema), including every pre-existing row of a
  // table whose type column was just added above. They are
  // normalized at the END of this function (once every content
  // table/column exists) by inferring the type from their actual
  // contents — see the block there. Known types and unknown types
  // (quarantined, still deletable) are never touched by that
  // inference, and neither are rows inserted after the migration
  // (they get the 'video' default and keep it).

  // Audio tracks migrations: loudness metadata (EBU R128 / ITU BS.1770).
  const acols = tableCols('audio_tracks');
  const adda = makeAdder('audio_tracks', acols);
  adda('title', 'TEXT NOT NULL', "''");
  adda('filename', 'TEXT NOT NULL', "''");
  adda('size_bytes', 'INTEGER NOT NULL', '0');
  adda('duration_seconds', 'REAL', 'NULL');
  adda('codec', 'TEXT', 'NULL');
  adda('bitrate', 'INTEGER', 'NULL');
  adda('sample_rate', 'INTEGER', 'NULL');
  adda('channels', 'INTEGER', 'NULL');
  adda('status', 'TEXT NOT NULL', "'uploaded'");
  adda('last_error', 'TEXT', 'NULL');
  adda('created_at', 'DATETIME', 'NULL');
  adda('integrated_lufs', 'REAL', 'NULL');     // measured integrated loudness (LUFS)
  adda('true_peak_db', 'REAL', 'NULL');        // measured true peak (dBFS)
  adda('loudness_range', 'REAL', 'NULL');      // measured LRA (LU)
  adda('normalized', 'INTEGER NOT NULL', '0'); // 1 if file has been loudness-normalized
  adda('status_log', 'TEXT', 'NULL');          // normalization log for real-time progress modal
  adda('folder_id', 'INTEGER', 'NULL');
  // Kolom hasil analisis AI lama dibuang bila ada (fitur AI dihapus).
  // DROP COLUMN butuh SQLite >= 3.35; bila gagal, kolom yatim dibiarkan
  // saja — tidak ada kode yang membacanya, jadi tidak crash.
  if (acols.includes('ai_analysis') && !nonTableTables.has('audio_tracks')) {
    try {
      db.exec('ALTER TABLE audio_tracks DROP COLUMN ai_analysis');
      // Round 17: verify the column is really gone before
      // treating the cleanup as done.
      if (tableCols('audio_tracks').includes('ai_analysis')) {
        console.error('[db] Kolom lama audio_tracks.ai_analysis masih '
          + 'ada sesudah DROP COLUMN; kolom yatim itu dibiarkan dan '
          + 'tidak ada kode yang membacanya.');
      }
    } catch (err) {
      console.error('[db] Kolom lama audio_tracks.ai_analysis tidak '
        + 'bisa dibuang: ' + (err && err.message ? err.message : String(err))
        + '. Kolom yatim itu dibiarkan; tidak ada kode yang membacanya.');
    }
  }
  adda('prior_status', 'TEXT', 'NULL');       // pre-job status while analyzing/normalizing, restored on crash reconcile

  // Images migrations: verification status (queue-full imports stay
  // 'unverified' + re-probe instead of being deleted or orphaned).
  const icols = tableCols('images');
  const addi = makeAdder('images', icols);
  addi('title', 'TEXT NOT NULL', "''");
  addi('filename', 'TEXT NOT NULL', "''");
  addi('size_bytes', 'INTEGER NOT NULL', '0');
  addi('width', 'INTEGER', '0');
  addi('height', 'INTEGER', '0');
  addi('mime_type', 'TEXT', 'NULL');
  addi('created_at', 'DATETIME', 'NULL');
  addi('status', 'TEXT NOT NULL', "'uploaded'");
  addi('last_error', 'TEXT', 'NULL');
  addi('folder_id', 'INTEGER', 'NULL');

  // Schedules migrations.
  const scols = tableCols('schedules');
  const addsc = makeAdder('schedules', scols);
  addsc('stream_id', 'INTEGER', 'NULL');
  addsc('start_at', 'DATETIME', 'NULL');
  addsc('stop_at', 'DATETIME', 'NULL');
  addsc('status', 'TEXT NOT NULL', "'pending'");
  addsc('last_error', 'TEXT', 'NULL');
  addsc('created_at', 'DATETIME', 'NULL');
  addsc('schedule_type', 'TEXT NOT NULL', "'daily'");
  addsc('daily_time_start', 'TEXT', 'NULL');
  addsc('daily_time_stop', 'TEXT', 'NULL');
  addsc('mode_duration', 'TEXT', "'fixed'");
  addsc('duration_hours', 'REAL', 'NULL');
  addsc('repeat_days', 'TEXT', 'NULL');
  addsc('date_range_start', 'TEXT', 'NULL');
  addsc('date_range_end', 'TEXT', 'NULL');
  addsc('playlist_pattern', 'TEXT', "'all'");
  addsc('paused', 'INTEGER NOT NULL', '0');
  addsc('auto_youtube_event', 'INTEGER NOT NULL', '0');
  addsc('is_ai_content', 'INTEGER NOT NULL', '1');
  addsc('use_asset_rotation', 'INTEGER NOT NULL', '0');
  addsc('asset_rotation_mode', 'TEXT', "'sequential'");
  addsc('youtube_template', 'TEXT', 'NULL');
  addsc('youtube_title', 'TEXT', 'NULL');
  addsc('youtube_description', 'TEXT', 'NULL');
  addsc('youtube_tags', 'TEXT', 'NULL');
  addsc('default_description', 'TEXT', 'NULL');
  addsc('default_tags', 'TEXT', 'NULL');
  addsc('privacy', 'TEXT', "'public'");
  addsc('unlist_replay_after', 'INTEGER NOT NULL', '0');
  addsc('smart_stop_viewers', 'INTEGER NOT NULL', '0');
  addsc('pola_cepat', 'TEXT', "'1_video_1_audio'");
  addsc('mode_video', 'TEXT', "'sequential'");
  addsc('mode_audio', 'TEXT', "'sequential'");
  addsc('video_audio_source', 'TEXT', "'mute'");
  addsc('subset_video_count', 'INTEGER NOT NULL', '0');
  addsc('subset_audio_count', 'INTEGER NOT NULL', '0');
  addsc('subset_mode', 'TEXT', "'sequential'");
  // Fase 2 rotasi aset + event otomatis YouTube: channel eksplisit,
  // grup rotasi, kategori, kursor sequential (indeks berikutnya) dan
  // pilihan terakhir random (anti pengulangan langsung).
  addsc('youtube_account_id', 'INTEGER', 'NULL');
  addsc('rotation_title_playlist_id', 'INTEGER', 'NULL');
  addsc('rotation_thumbnail_playlist_id', 'INTEGER', 'NULL');
  addsc('youtube_category', 'TEXT', 'NULL');
  addsc('rotation_title_cursor', 'INTEGER NOT NULL', '0');
  addsc('rotation_thumbnail_cursor', 'INTEGER NOT NULL', '0');
  addsc('rotation_last_title_item_id', 'INTEGER', 'NULL');
  addsc('rotation_last_thumbnail_item_id', 'INTEGER', 'NULL');

  // youtube_live_runs column guards (bare/legacy table) + unique
  // active-run index: satu occurrence jadwal tidak boleh punya dua
  // run aktif (idempotensi retry/restart/tick dobel).
  const ylrAdd = makeAdder('youtube_live_runs', tableCols('youtube_live_runs'));
  ylrAdd('schedule_id', 'INTEGER', 'NULL');
  ylrAdd('stream_id', 'INTEGER', 'NULL');
  ylrAdd('youtube_account_id', 'INTEGER', 'NULL');
  ylrAdd('occurrence_start', 'TEXT', 'NULL');
  ylrAdd('status', 'TEXT NOT NULL', "'creating'");
  ylrAdd('broadcast_id', 'TEXT', 'NULL');
  ylrAdd('live_stream_id', 'TEXT', 'NULL');
  ylrAdd('ingestion_address', 'TEXT', 'NULL');
  ylrAdd('ingestion_key_enc', 'TEXT', 'NULL');
  ylrAdd('title', 'TEXT', 'NULL');
  ylrAdd('title_item_id', 'INTEGER', 'NULL');
  ylrAdd('thumbnail_item_id', 'INTEGER', 'NULL');
  ylrAdd('title_index', 'INTEGER', 'NULL');
  ylrAdd('thumbnail_index', 'INTEGER', 'NULL');
  ylrAdd('title_count', 'INTEGER', 'NULL');
  ylrAdd('thumbnail_count', 'INTEGER', 'NULL');
  ylrAdd('rotation_applied', 'INTEGER NOT NULL', '0');
  ylrAdd('cancel_requested', 'INTEGER NOT NULL', '0');
  ylrAdd('last_error', 'TEXT', 'NULL');
  // Pemulihan pembersihan broadcast: percobaan + jadwal retry
  // berikutnya (backoff persisten untuk cleanup_failed/
  // complete_failed, lihat src/youtubeLive.js).
  ylrAdd('cleanup_attempts', 'INTEGER NOT NULL', '0');
  ylrAdd('next_retry_at', 'TEXT', 'NULL');
  ylrAdd('created_at', 'DATETIME', 'NULL');
  ylrAdd('updated_at', 'DATETIME', 'NULL');
  ylrAdd('completed_at', 'DATETIME', 'NULL');
  if (!nonTableTables.has('youtube_live_runs')) {
    try {
      // Indeks lama belum mencakup cleanup_failed: buat ulang
      // supaya status pemulihan ikut unik per occurrence.
      const idx = db.prepare(
        `SELECT sql FROM sqlite_master WHERE type='index'
           AND name='idx_yt_live_runs_active'`).get();
      if (idx && !(idx.sql || '').includes('cleanup_failed')) {
        db.exec('DROP INDEX idx_yt_live_runs_active');
      }
      db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_yt_live_runs_active
        ON youtube_live_runs(schedule_id, occurrence_start)
        WHERE status IN ('creating', 'ready', 'live', 'completing',
                         'complete_failed', 'cleanup_failed')`);
    } catch (err) {
      console.error('[db] Indeks unik run event YouTube aktif gagal '
        + 'dibuat: ' + (err && err.message ? err.message : String(err))
        + '. Idempotensi occurrence mengandalkan pemeriksaan aplikasi '
        + 'sampai indeks itu bisa dibuat manual.');
    }
  }

  // YouTube accounts migrations
  const ytcols = tableCols('youtube_accounts');
  const addyt = makeAdder('youtube_accounts', ytcols);
  // Round 15: base columns (a bare id-only table booted clean, then
  // every YouTube handler query threw). refresh_token defaults to
  // '' = not connected, never a fabricated credential.
  addyt('channel_id', 'TEXT', 'NULL');
  addyt('channel_title', 'TEXT', 'NULL');
  addyt('access_token', 'TEXT', 'NULL');
  addyt('refresh_token', 'TEXT NOT NULL', "''");
  addyt('token_type', 'TEXT', "'Bearer'");
  addyt('scope', 'TEXT', 'NULL');
  addyt('expiry_date', 'INTEGER', 'NULL');
  addyt('created_at', 'DATETIME', 'NULL');
  addyt('updated_at', 'DATETIME', 'NULL');
  addyt('thumbnail_url', 'TEXT', 'NULL');
  addyt('subscriber_count', 'INTEGER NOT NULL', '0');
  addyt('video_count', 'INTEGER NOT NULL', '0');
  addyt('view_count', 'INTEGER NOT NULL', '0');
  addyt('custom_url', 'TEXT', 'NULL');
  // Validasi koneksi: 'valid' hanya sesudah channels.list mine=true
  // berhasil dan channel_id cocok; 'invalid' token ditolak/mismatch;
  // 'unknown' belum pernah / gagal jaringan. Row lama mulai 'unknown'
  // dan divalidasi ulang saat halaman YouTube dibuka (TTL semua state;
  // halaman aset/profil tidak memblokir menunggu validasi).
  addyt('validation_state', 'TEXT', "'unknown'");
  addyt('last_validated_at', 'DATETIME', 'NULL');
  addyt('validation_error', 'TEXT', 'NULL');
  // Penjaga koneksi YouTube (cek latar tiap 6 jam): status mati/ok
  // yang PERSISTEN dan terpisah dari validation_state. validation
  // 'unknown' (gangguan sesaat: jaringan/kuota/5xx) tidak boleh
  // menghapus bukti channel mati, dan sebaliknya gangguan sesaat
  // tidak boleh menandai channel sehat sebagai mati. connection_state
  // NULL = belum pernah ada hasil definitif; 'ok' | 'dead' sesudahnya.
  // connection_error hanya alasan ringkas buatan aplikasi (tanpa
  // secret / label mentah API).
  const connectionStateAdded = addyt('connection_state', 'TEXT', 'NULL');
  addyt('connection_checked_at', 'DATETIME', 'NULL');
  addyt('connection_error', 'TEXT', 'NULL');
  if (connectionStateAdded) {
    // Backfill sekali saat kolom baru lahir di DB lama: hasil
    // validasi terakhir yang sudah diketahui menjadi titik awal,
    // supaya channel yang sudah terbukti invalid langsung tampil
    // di lonceng tanpa menunggu cek latar pertama. 'unknown' tetap
    // NULL (belum ada bukti definitif), alasan dibuat generik —
    // validation_error lama tidak disalin mentah.
    try {
      db.exec(`UPDATE youtube_accounts SET
        connection_state = CASE validation_state
          WHEN 'valid' THEN 'ok'
          WHEN 'invalid' THEN 'dead'
          ELSE NULL END,
        connection_checked_at = last_validated_at,
        connection_error = CASE WHEN validation_state = 'invalid'
          THEN 'Koneksi tidak valid — tautkan ulang channel ini'
          ELSE NULL END`);
    } catch (err) {
      console.error('[db] Backfill status koneksi YouTube gagal: '
        + (err && err.message ? err.message : String(err))
        + '. Penjaga koneksi akan mengisinya pada cek latar pertama.');
    }
  }
  // Channel menyembunyikan jumlah subscriber: API melaporkan 0 yang
  // bukan nol sungguhan; flag ini mencegah UI menampilkan 0 menyesatkan.
  addyt('hidden_subscriber_count', 'INTEGER NOT NULL', '0');

  // YouTube uploads: channel terpilih + metadata persis yang dikirim +
  // sesi resumable (terenkripsi, capability URL) supaya upload bisa
  // dilanjutkan sesudah putus/restart, bukan mulai dari nol.
  const yupcols = tableCols('youtube_uploads');
  const addyup = makeAdder('youtube_uploads', yupcols);
  // Round 15: base columns, same bare-table guard as above.
  addyup('video_id', 'INTEGER', 'NULL');
  addyup('youtube_video_id', 'TEXT', 'NULL');
  addyup('title', 'TEXT', 'NULL');
  addyup('privacy', 'TEXT', "'unlisted'");
  addyup('category_id', 'TEXT', "'10'");
  addyup('status', 'TEXT', "'pending'");
  addyup('bytes_sent', 'INTEGER', '0');
  addyup('total_bytes', 'INTEGER', '0');
  addyup('percent', 'INTEGER', '0');
  addyup('last_error', 'TEXT', 'NULL');
  addyup('started_at', 'DATETIME', 'NULL');
  addyup('finished_at', 'DATETIME', 'NULL');
  addyup('created_at', 'DATETIME', 'NULL');
  addyup('account_id', 'INTEGER', 'NULL');
  addyup('channel_id', 'TEXT', 'NULL');
  addyup('description', 'TEXT', 'NULL');
  addyup('tags', 'TEXT', 'NULL');
  addyup('is_ai_content', 'INTEGER NOT NULL', '0');
  addyup('template_id', 'INTEGER', 'NULL');
  addyup('resumable_session_enc', 'TEXT', 'NULL');

  // Round 16: same namespace guard as the main CREATE TABLEs.
  if (!nonTableTables.has('youtube_templates')) {
    try {
      db.exec(`CREATE TABLE IF NOT EXISTS youtube_templates (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    description TEXT,
    tags TEXT,
    category_id TEXT DEFAULT '10',
    privacy TEXT DEFAULT 'public',
    is_ai_content INTEGER DEFAULT 1,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);
    } catch (err) {
      nonTableTables.add('youtube_templates');
      console.error('[db] Gagal membuat tabel youtube_templates: '
        + (err && err.message ? err.message : String(err))
        + '. Fitur template YouTube bisa gagal sampai skema '
        + 'diperbaiki manual; objek yang ada tidak diubah otomatis.');
    }
  }
  // Round 15: base-column guards for the remaining known tables a
  // handler reads (youtube_templates, stream_history, settings).
  // A bare id-only table of any of these booted clean and then
  // threw inside handlers; add every missing base column with a
  // safe default. settings has no id by design: key/value are its
  // base columns (a PRIMARY KEY cannot be added by ALTER TABLE).
  const ytplAdd = makeAdder('youtube_templates', tableCols('youtube_templates'));
  ytplAdd('title', 'TEXT NOT NULL', "''");
  ytplAdd('description', 'TEXT', 'NULL');
  ytplAdd('tags', 'TEXT', 'NULL');
  ytplAdd('category_id', 'TEXT', "'10'");
  ytplAdd('privacy', 'TEXT', "'public'");
  ytplAdd('is_ai_content', 'INTEGER', '1');
  ytplAdd('created_at', 'DATETIME', 'NULL');

  const histAdd = makeAdder('stream_history', tableCols('stream_history'));
  histAdd('stream_id', 'INTEGER', 'NULL');
  histAdd('stream_name', 'TEXT NOT NULL', "''");
  histAdd('video_title', 'TEXT', 'NULL');
  histAdd('platform', 'TEXT', 'NULL');
  histAdd('started_at', 'DATETIME', 'NULL');
  histAdd('stopped_at', 'DATETIME', 'NULL');
  histAdd('duration_seconds', 'INTEGER', '0');
  histAdd('status', 'TEXT NOT NULL', "'completed'");
  histAdd('last_error', 'TEXT', 'NULL');
  histAdd('created_at', 'DATETIME', 'NULL');

  const settingsAdd = makeAdder('settings', tableCols('settings'));
  settingsAdd('key', 'TEXT', 'NULL');
  settingsAdd('value', 'TEXT', 'NULL');

  // Users migrations: track last successful login for the profile page.
  const ucols = tableCols('users');
  const addu = makeAdder('users', ucols);
  // Round 15: base columns. Empty username/password_hash can never
  // log in; no credential is fabricated for legacy rows.
  addu('username', 'TEXT NOT NULL', "''");
  addu('password_hash', 'TEXT NOT NULL', "''");
  addu('created_at', 'DATETIME', 'NULL');
  addu('last_login_at', 'DATETIME', 'NULL');
  addu('last_login_ip', 'TEXT', 'NULL');
  // Bumped on every password change/reset. Sessions store the version they
  // logged in with; requireAuth rejects sessions whose version no longer
  // matches, so changing a password revokes that user's other sessions.
  addu('session_version', 'INTEGER NOT NULL', '0');

  // One-time cleanup: streams.audio_id used to reference videos(id) during
  // early development of the Audio Overlay feature. It now references
  // audio_tracks(id). Clear any stale values that would point to videos which
  // aren't audio tracks (the audio_tracks table is empty on upgrade anyway).
  // NOT EXISTS, not NOT IN: one NULL id in audio_tracks made
  // NOT IN evaluate to NULL for every row and blinded the cleanup.
  if (nonTableTables.has('streams')) {
    console.error('[db] Pembersihan streams.audio_id yatim dilewati: '
      + 'streams bukan tabel biasa, UPDATE tidak bisa dilakukan.');
  } else if (isGeneratedCol('streams', 'audio_id')) {
    // Round 15: used to be skipped silently. The orphan guard below
    // still protects audio_tracks ids via sequence/quarantine log,
    // but say clearly that this cleanup itself cannot run.
    try {
      const orphanAudio = db.prepare(`SELECT COUNT(*) AS c FROM streams
        WHERE audio_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM audio_tracks
          WHERE audio_tracks.id = streams.audio_id)`).get().c;
      if (orphanAudio) {
        console.error('[db] streams.audio_id adalah kolom GENERATED; '
          + orphanAudio + ' referensi audio yatim tidak bisa '
          + 'dibersihkan lewat UPDATE dan dibiarkan apa adanya — '
          + 'perbaiki skema streams manual.');
      }
    } catch (err) {
      console.error('[db] Pemeriksaan streams.audio_id generated gagal: '
        + (err && err.message ? err.message : String(err)));
    }
  } else {
    try {
      db.prepare(`UPDATE streams SET audio_id=NULL
        WHERE audio_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM audio_tracks
          WHERE audio_tracks.id = streams.audio_id)`).run();
      // Round 16: RAISE(IGNORE) trigger = silent no-op; verify.
      // The orphan guard below still protects audio_tracks ids,
      // but do not claim the cleanup itself happened.
      const left = db.prepare(`SELECT COUNT(*) AS c FROM streams
        WHERE audio_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM audio_tracks
          WHERE audio_tracks.id = streams.audio_id)`).get().c;
      if (left > 0) {
        console.error('[db] Pembersihan streams.audio_id yatim tidak '
          + 'tuntas: ' + left + ' referensi audio yatim masih ada '
          + 'sesudah UPDATE (mungkin diabaikan trigger '
          + 'RAISE(IGNORE)) dan dibiarkan apa adanya — perbaiki '
          + 'skema streams manual.');
      }
    } catch (err) {
      console.error('[db] Pembersihan streams.audio_id yatim gagal: '
        + (err && err.message ? err.message : String(err)));
    }
  }

  // Legacy type inference (round 10/11/12): rows predating the type
  // columns carry type='' (or NULL on a hand-built schema, or were
  // just marked '' when the column itself was added above). Every
  // list, count, dropdown and stream/schedule reference check filters
  // on the exact type, so such a row was invisible in the panel and
  // rejected as a source — per-handler `type || 'video'` fallbacks
  // only covered the playlist handlers themselves. Infer the type
  // from the row's ACTUAL contents, but ONLY for ''/NULL rows: a
  // known type (video/audio/image folder, video/muxing/title/
  // thumbnail playlist) or an unknown type ('banana', quarantined)
  // is left exactly as stored, whatever it contains — the previous
  // unconditional "folder holding audio -> audio" update flipped
  // image/video/banana folders to 'audio' on every boot, and the
  // previous blanket ''/NULL -> 'video' stranded image/audio/title/
  // thumbnail/muxing contents in a video row whose handlers could
  // not see or edit them.
  //   Folder contents: videos / audio_tracks / images folder_id.
  //     empty or video-only -> 'video' (the pre-type default),
  //     audio-only -> 'audio', image-only -> 'image'.
  //   Playlist contents: playlist_items (video) /
  //     playlist_audio_items (audio) / playlist_title_items /
  //     playlist_thumbnail_items.
  //     empty or video-only -> 'video', title-only -> 'title',
  //     thumbnail-only -> 'thumbnail', audio-only or video+audio
  //     -> 'muxing'.
  //   Mixed contents with no single honest type (e.g. folder with
  //   video+audio, playlist with title+video) are NOT guessed: the
  //   row is quarantined as type 'unknown' — rejected by every
  //   content handler like any unknown type, still deletable for
  //   cleanup, contents untouched. Idempotent: once inferred (or
  //   quarantined) the row no longer matches ''/NULL, so re-running
  //   every boot changes nothing.
  //   Round 12: rows of a table whose type column was just added
  //   above were marked '' at ALTER time, so they are candidates
  //   here exactly like pre-existing ''/NULL rows. Folder and
  //   playlist inference run in SEPARATE transactions: a broken
  //   content schema on one side (e.g. a hand-built
  //   playlist_title_items without playlist_id) must not roll back
  //   the other side, and the failure is logged once per side per
  //   boot instead of being swallowed silently. Boot never crashes
  //   on it; the failed side's rows stay ''/NULL and are retried on
  //   the next boot once the schema is fixed.
  // Round 18: boot UPDATEs must address ONE physical row.
  // WHERE id=? overwrote every row sharing a duplicate id,
  // never matched a NULL id, and a lossy Number id above 2^53
  // matched nothing. Identity is an unshadowed rowid alias, or
  // the WITHOUT ROWID primary key, or — only when neither
  // exists — an id that provably matches exactly one row
  // (checked per row before updating; ambiguous rows are
  // skipped and counted, never guessed).
  const rowIdentity = (table) => {
    const xinfo = tableXinfo(table);
    const names = new Set(xinfo.map((c) => String(c.name).toLowerCase()));
    if (!withoutRowidTables.has(table)) {
      const alias = ['rowid', '_rowid_', 'oid'].find((a) => !names.has(a));
      if (alias) {
        return { kind: 'rowid', cols: [{ name: alias, key: unusedIdentityKey(names, '__awan_rid') }] };
      }
    } else {
      const pk = xinfo.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk);
      if (pk.length && pk.every((c) => c.hidden < 2)) {
        return {
          kind: 'pk',
          cols: pk.map((c, i) => ({
            name: c.name,
            key: unusedIdentityKey(names, '__awan_pk' + i),
          })),
        };
      }
    }
    const idCol = xinfo.find((c) => String(c.name).toLowerCase() === 'id');
    if (idCol && idCol.hidden < 2) {
      return { kind: 'id-unique', cols: [{ name: idCol.name, key: unusedIdentityKey(names, '__awan_idmatch') }] };
    }
    return null;
  };
  const identitySelect = (identity) => identity.cols
    .map((c) => quoteIdent(c.name) + ' AS ' + quoteIdent(c.key)).join(', ');
  const identityWhere = (identity) => identity.cols
    .map((c) => quoteIdent(c.name) + ' IS ?').join(' AND ');
  const identityValues = (identity, row) =>
    identity.cols.map((c) => row[c.key]);
  // Returns false when the row must be skipped (ambiguous id).
  const identityIsUnique = (table, identity, row) => {
    if (identity.kind !== 'id-unique') return true;
    const matches = db.prepare('SELECT COUNT(*) AS c FROM '
      + quoteIdent(table) + ' WHERE ' + identityWhere(identity))
      .safeIntegers(true).get(...identityValues(identity, row)).c;
    return Number(matches) === 1;
  };

  const inferLegacyFolderTypes = db.transaction(() => {
    const identity = rowIdentity('folders');
    if (!identity) return { skipped: -1 };
    const legacyFolders = db.prepare(
      'SELECT ' + identitySelect(identity)
      + ", id FROM folders WHERE type='' OR type IS NULL")
      .safeIntegers(true).all();
    const folderKinds = db.prepare(`
      SELECT
        EXISTS(SELECT 1 FROM videos WHERE folder_id=?) AS has_video,
        EXISTS(SELECT 1 FROM audio_tracks WHERE folder_id=?) AS has_audio,
        EXISTS(SELECT 1 FROM images WHERE folder_id=?) AS has_image`);
    const setFolderType = db.prepare(
      "UPDATE folders SET type=? WHERE " + identityWhere(identity)
      + " AND (type='' OR type IS NULL)");
    let skipped = 0;
    for (const row of legacyFolders) {
      if (!identityIsUnique('folders', identity, row)) { skipped++; continue; }
      const k = folderKinds.get(row.id, row.id, row.id);
      const kinds = [k.has_video && 'video', k.has_audio && 'audio',
        k.has_image && 'image'].filter(Boolean);
      setFolderType.run(kinds.length === 0 ? 'video'
        : kinds.length === 1 ? kinds[0] : 'unknown',
      ...identityValues(identity, row));
    }
    return { skipped };
  });
  // Round 14: a GENERATED type column cannot be UPDATEd
  // ("cannot UPDATE generated column"). If it computes ''/NULL,
  // inference can never fix those rows — say so clearly once per
  // boot instead of a generic transaction failure, and skip.
  const generatedTypeBlocks = (table) => {
    if (!isGeneratedCol(table, 'type')) return false;
    const pending = db.prepare('SELECT COUNT(*) AS c FROM ' + quoteIdent(table)
      + " WHERE type='' OR type IS NULL").get().c;
    if (!pending) return false;
    console.error('[db] Kolom type tabel ' + table + ' adalah kolom '
      + 'GENERATED yang menghasilkan type kosong untuk ' + pending
      + ' baris; inferensi tipe dilewati karena kolom generated tidak '
      + 'bisa di-UPDATE. Baris itu tetap tidak terlihat handler sampai '
      + 'skema tabel diperbaiki manual (data tidak dihapus).');
    return true;
  };
  try {
    if (nonTableTables.has('folders')) {
      console.error('[db] Inferensi tipe folder lama dilewati: folders '
        + 'bukan tabel biasa, UPDATE type tidak bisa dilakukan.');
    } else if (!generatedTypeBlocks('folders')) {
      const inferResult = inferLegacyFolderTypes() || {};
      // Round 16/18: RAISE(IGNORE) trigger = silent no-op, and
      // ambiguous-id rows are skipped on purpose; verify and
      // name both possibilities instead of asserting a trigger.
      const left = db.prepare(
        "SELECT COUNT(*) AS c FROM folders WHERE type='' OR type IS NULL").get().c;
      if (left > 0) {
        console.error('[db] Inferensi tipe folder lama tidak tuntas: '
          + left + ' folder masih type kosong sesudah UPDATE '
          + '(UPDATE mungkin diabaikan trigger RAISE(IGNORE)'
          + (inferResult.skipped > 0
            ? ', dan ' + inferResult.skipped + ' baris dilewati karena '
              + 'id-nya tidak menunjuk tepat satu baris' : '')
          + (inferResult.skipped < 0
            ? ', dan baris tidak bisa ditunjuk satu per satu karena '
              + 'tabel tidak punya rowid/primary key/id yang bisa '
              + 'dipakai' : '')
          + ') dan tetap tidak terlihat handler sampai skema '
          + 'diperbaiki manual.');
      }
    }
  } catch (err) {
    console.error('[db] Inferensi tipe folder lama gagal; folder type \'\'/NULL '
      + 'dibiarkan dan dicoba lagi boot berikutnya: '
      + (err && err.message ? err.message : String(err)));
  }
  const inferLegacyPlaylistTypes = db.transaction(() => {
    const identity = rowIdentity('playlists');
    if (!identity) return { skipped: -1 };
    const legacyPlaylists = db.prepare(
      'SELECT ' + identitySelect(identity)
      + ", id FROM playlists WHERE type='' OR type IS NULL")
      .safeIntegers(true).all();
    const playlistKinds = db.prepare(`
      SELECT
        EXISTS(SELECT 1 FROM playlist_items WHERE playlist_id=?) AS has_video,
        EXISTS(SELECT 1 FROM playlist_audio_items WHERE playlist_id=?) AS has_audio,
        EXISTS(SELECT 1 FROM playlist_title_items WHERE playlist_id=?) AS has_title,
        EXISTS(SELECT 1 FROM playlist_thumbnail_items WHERE playlist_id=?) AS has_thumbnail`);
    const setPlaylistType = db.prepare(
      "UPDATE playlists SET type=? WHERE " + identityWhere(identity)
      + " AND (type='' OR type IS NULL)");
    let skipped = 0;
    for (const row of legacyPlaylists) {
      if (!identityIsUnique('playlists', identity, row)) { skipped++; continue; }
      const k = playlistKinds.get(row.id, row.id, row.id, row.id);
      let type = 'unknown';
      if (!k.has_video && !k.has_audio && !k.has_title && !k.has_thumbnail) type = 'video';
      else if (k.has_video && !k.has_audio && !k.has_title && !k.has_thumbnail) type = 'video';
      else if (!k.has_video && !k.has_title && !k.has_thumbnail && k.has_audio) type = 'muxing';
      else if (k.has_video && k.has_audio && !k.has_title && !k.has_thumbnail) type = 'muxing';
      else if (k.has_title && !k.has_video && !k.has_audio && !k.has_thumbnail) type = 'title';
      else if (k.has_thumbnail && !k.has_video && !k.has_audio && !k.has_title) type = 'thumbnail';
      setPlaylistType.run(type, ...identityValues(identity, row));
    }
    return { skipped };
  });
  try {
    if (nonTableTables.has('playlists')) {
      console.error('[db] Inferensi tipe playlist lama dilewati: playlists '
        + 'bukan tabel biasa, UPDATE type tidak bisa dilakukan.');
    } else if (!generatedTypeBlocks('playlists')) {
      const inferResult = inferLegacyPlaylistTypes() || {};
      const left = db.prepare(
        "SELECT COUNT(*) AS c FROM playlists WHERE type='' OR type IS NULL").get().c;
      if (left > 0) {
        console.error('[db] Inferensi tipe playlist lama tidak tuntas: '
          + left + ' playlist masih type kosong sesudah UPDATE '
          + '(UPDATE mungkin diabaikan trigger RAISE(IGNORE)'
          + (inferResult.skipped > 0
            ? ', dan ' + inferResult.skipped + ' baris dilewati karena '
              + 'id-nya tidak menunjuk tepat satu baris' : '')
          + (inferResult.skipped < 0
            ? ', dan baris tidak bisa ditunjuk satu per satu karena '
              + 'tabel tidak punya rowid/primary key/id yang bisa '
              + 'dipakai' : '')
          + ') dan tetap tidak terlihat handler sampai skema '
          + 'diperbaiki manual.');
      }
    }
  } catch (err) {
    console.error('[db] Inferensi tipe playlist lama gagal; playlist type \'\'/NULL '
      + 'dibiarkan dan dicoba lagi boot berikutnya: '
      + (err && err.message ? err.message : String(err)));
  }

  // Round 13/14: orphan references must not be inherited by the
  // next new playlist/folder/asset. If playlists was emptied with
  // foreign_keys OFF (or partially restored) while playlist_items
  // still point at playlist_id=1, the first playlist created after
  // boot reused id=1 and silently inherited those items; same for
  // folder_id in videos/audio_tracks/images, and (round 14) for
  // the asset side: playlist_items.video_id /
  // playlist_audio_items.audio_id / playlist_thumbnail_items
  // .image_id pointing at a videos/audio_tracks/images row that a
  // partial restore lost — the first new asset reusing that id
  // silently became a member of the old playlist. Detect positive
  // reference ids with no target row and make sure that id can
  // never be handed out again — WITHOUT deleting the orphan data:
  //   - AUTOINCREMENT target: advance sqlite_sequence past the
  //     highest orphan id (logged once, when it actually moves;
  //     if the sequence is already past it, reuse is already
  //     impossible and nothing is logged or changed).
  //   - Non-AUTOINCREMENT target (hand-built schema): there is no
  //     sequence to advance and a freed max id CAN be reused, so
  //     quarantine the orphans below the allocation floor
  //     (round 16: negative/zero orphans included; see below).
  //     Rows and contents are preserved and the move is logged.
  //   - Extreme orphan ids (above 2^53-1, up to int64 max) are
  //     quarantined by negation even on AUTOINCREMENT targets:
  //     advancing the sequence there would make every future
  //     insert fail permanently. A sequence already pushed past
  //     the safe bound by an older boot is pulled back to the
  //     highest real/remaining-orphan id when that is safe.
  // Detection uses NOT EXISTS (NOT IN goes blind when the target
  // contains a NULL id) and SQL aggregates only — no per-id
  // placeholder lists (40k orphans blew the SQL variable limit)
  // and no Math.max(...ids) spread (200k orphans overflowed the
  // stack). Log lines carry a count and at most 10 sample ids.
  // AUTOINCREMENT is detected by parsing the id column's own
  // definition segment, not by substring: a column named
  // autoincrement_flag or a default text 'AUTOINCREMENT' must not
  // claim sequence protection that does not exist. Table and
  // sequence lookups are COLLATE NOCASE (a mixed-case target whose
  // rename failed must still be found). A reference table missing
  // the column (e.g. playlist_title_items without playlist_id) is
  // skipped — round-12 inference already logs that side. A
  // generated reference column cannot be negated; that is logged
  // and the sequence path still protects AUTOINCREMENT targets.
  // A failure in this guard is logged and never crashes boot.
  const SAFE_SEQ_MAX = 9007199254740991; // 2^53 - 1
  const hasAutoincrementId = (target) => {
    if (nonTableTables.has(target)) return false;
    const row = db.prepare(
      "SELECT sql FROM sqlite_master WHERE type='table' AND name=? COLLATE NOCASE")
      .get(target);
    // Round 15: comments are stripped first — a /*AUTOINCREMENT*/
    // or -- AUTOINCREMENT comment is not AUTOINCREMENT.
    for (const segment of columnSegments((row && row.sql) || '')) {
      if (segmentColumnName(segment) !== 'id') continue;
      // Blank string literals and quoted identifiers so
      // DEFAULT 'AUTOINCREMENT' or a column named "autoincrement"
      // cannot match (round 16).
      const bare = blankSqlQuoted(segment);
      return /\bPRIMARY\s+KEY\b[^]*\bAUTOINCREMENT\b/i.test(bare);
    }
    return false;
  };
  const maxRealId = (target) => {
    if (!tableCols(target).includes('id')) return 0;
    const row = db.prepare('SELECT MAX(CASE WHEN typeof(id) IN '
      + "('integer','real') THEN id END) AS m FROM "
      + quoteIdent(target)).get();
    return row && row.m !== null ? Number(row.m) : 0;
  };
  // Round 15: a poisoned sqlite_sequence must be repaired whether
  // or not orphans exist. seq='abc'/NULL/negative makes the next
  // insert reuse id=1 (inheriting orphans); seq at int64 max (or
  // above the safe bound) makes every future insert fail
  // permanently; a duplicate seq row is ignored by SQLite except
  // the first, and a seq row whose name differs in case from the
  // table name is ignored entirely. Repair to the highest of
  // (real id, remaining orphan id, any usable stored seq value),
  // capped at the safe bound, as a single integer row under the
  // table's exact name. A healthy single integer seq within the
  // bound is left exactly as stored (it legitimately remembers
  // deleted ids). Returns true when a repair was written.
  const sanitizeSequence = (target, orphanMax) => {
    if (nonTableTables.has(target) || !hasAutoincrementId(target)) return false;
    const seqExists = db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='sqlite_sequence'")
      .get();
    if (!seqExists) return false;
    const actual = actualTableName(target);
    const rows = db.prepare('SELECT rowid, name, seq, typeof(seq) AS ty, '
      + "CASE WHEN typeof(seq) IN ('integer','real') THEN seq "
      + "WHEN typeof(seq)='text' AND seq = CAST(seq AS REAL) "
      + 'THEN CAST(seq AS REAL) END AS num '
      + 'FROM sqlite_sequence WHERE name=? COLLATE NOCASE ORDER BY rowid')
      .safeIntegers(true).all(target);
    if (!rows.length) {
      // Round 16: no sequence row + only negative real ids means
      // the next AUTOINCREMENT insert allocates max(id)+1, still
      // negative, and can inherit a negative/zero orphan. Floor
      // the sequence at 0 (or past the orphan max) so new ids are
      // always positive. Healthy tables (max id >= 0) untouched.
      const realMax0 = maxRealId(target);
      if (realMax0 >= 0) return false;
      const orphanPart0 = orphanMax > 0 && orphanMax <= SAFE_SEQ_MAX
        ? Math.floor(orphanMax) : 0;
      db.prepare('INSERT INTO sqlite_sequence (name, seq) VALUES (?, CAST(? AS INTEGER))')
        .run(actual, orphanPart0);
      console.error('[db] sqlite_sequence ' + target + ' tidak ada '
        + 'padahal id nyata terbesar negatif (' + realMax0 + '); '
        + 'sequence dibuat di ' + orphanPart0 + ' agar insert '
        + target + ' berikutnya mendapat id positif dan tidak '
        + 'mewarisi referensi yatim negatif/nol.');
      return true;
    }
    const poisoned = rows.length > 1 || rows.some((r) =>
      r.name !== actual || r.ty !== 'integer'
      || Number(r.seq) < 0 || Number(r.seq) > SAFE_SEQ_MAX);
    if (!poisoned) return false;
    const realMax = maxRealId(target);
    const orphanPart = orphanMax > 0 && orphanMax <= SAFE_SEQ_MAX
      ? Math.floor(orphanMax) : 0;
    const preserved = rows.reduce((acc, r) => {
      const v = r.num === null ? 0 : Number(r.num);
      return v > 0 && v <= SAFE_SEQ_MAX
        ? Math.max(acc, Math.floor(v)) : acc;
    }, 0);
    const repaired = Math.max(
      Math.min(Math.floor(Math.max(realMax, 0)), SAFE_SEQ_MAX),
      orphanPart, preserved);
    db.transaction(() => {
      db.prepare('UPDATE sqlite_sequence SET name=?, seq=CAST(? AS INTEGER) WHERE rowid=?')
        .run(actual, repaired, rows[0].rowid);
      for (const extra of rows.slice(1)) {
        db.prepare('DELETE FROM sqlite_sequence WHERE rowid=?').run(extra.rowid);
      }
    })();
    // Round 16: verify the repair actually landed before
    // claiming it (no trigger can exist on sqlite_sequence, but
    // never claim success on absence of an error alone).
    const verify = db.prepare(
      'SELECT name, seq, typeof(seq) AS ty FROM sqlite_sequence WHERE name=? COLLATE NOCASE')
      .safeIntegers(true).all(target);
    if (verify.length !== 1 || verify[0].name !== actual
      || verify[0].ty !== 'integer' || Number(verify[0].seq) !== repaired) {
      console.error('[db] Perbaikan sqlite_sequence ' + target
        + ' TIDAK terverifikasi (isi sekarang: '
        + verify.map((r) => r.name + '=' + String(r.seq) + ' ' + r.ty).join(', ')
        + '); insert ' + target + ' berikutnya bisa gagal atau '
        + 'memakai ulang id yatim sampai diperbaiki manual.');
      return false;
    }
    console.error('[db] sqlite_sequence ' + target + ' rusak ('
      + rows.map((r) => r.name + '=' + String(r.seq) + ' ' + r.ty).join(', ')
      + '); diperbaiki menjadi ' + repaired
      + (rows.length > 1 ? ' dan baris duplikatnya digabung' : '')
      + ' agar insert ' + target + ' berikutnya tidak gagal permanen '
      + 'atau memakai ulang id lama/yatim.'
      + (realMax > SAFE_SEQ_MAX
        ? ' Perhatian: id nyata terbesar di ' + target + ' (' + realMax
          + ') melewati batas aman; insert bisa tetap gagal dan skema '
          + 'perlu diperbaiki manual.'
        : ''));
    return true;
  };
  const guardOrphanRefs = (target, refs) => {
    if (nonTableTables.has(target)) {
      console.error('[db] Penjaga referensi yatim ' + target + ' dilewati: '
        + target + ' bukan tabel biasa, jadi sqlite_sequence/karantina '
        + 'tidak bisa melindunginya. Referensi yatim ke ' + target
        + ' bisa terwarisi baris baru sampai skema dibangun ulang manual.');
      return;
    }
    if (!tableCols(target).includes('id')) {
      console.error('[db] Penjaga referensi yatim dilewati: tabel target '
        + target + ' tidak punya kolom id. Referensi yatim ke ' + target
        + ' bisa terwarisi baris baru sampai skema diperbaiki manual.');
      return;
    }
    const usableRefs = refs.filter(([table, column]) =>
      tableCols(table).includes(column));
    // Round 15: mixed-type orphans. MAX() over a column holding
    // both 5 and 'abc' returns the text (text sorts above numbers
    // in SQLite), Number('abc') is NaN, and the sequence never
    // advanced. Only numeric references can be inherited by a new
    // integer id: integer/real values, plus numeric text ('5',
    // '5.0' — column affinity makes them compare equal to id 5).
    // Non-numeric text/blob references can never equal a new
    // integer id; they are counted and logged, left untouched.
    const refValue = (column) => '(CASE WHEN typeof(' + column
      + ") IN ('integer','real') THEN " + column
      + ' ELSE CAST(' + column + ' AS REAL) END)';
    const numericRef = (column) => "(typeof(" + column
      + ") IN ('integer','real') OR (typeof(" + column + ")='text' AND "
      + column + ' = CAST(' + column + ' AS REAL)))';
    const notExists = (table, column) => 'NOT EXISTS (SELECT 1 FROM '
      + quoteIdent(target) + ' WHERE ' + quoteIdent(target) + '.id = '
      + quoteIdent(table) + '.' + column + ')';
    const orphanWhere = (table, column) =>
      numericRef(column) + ' AND ' + refValue(column) + ' > 0 AND '
      + notExists(table, column);
    const junkWhere = (table, column) =>
      "typeof(" + column + ") IN ('text','blob') AND NOT "
      + "(typeof(" + column + ")='text' AND " + column
      + ' = CAST(' + column + ' AS REAL)) AND '
      + notExists(table, column);
    const stats = () => {
      let rows = 0;
      let max = 0;
      const sources = [];
      const samples = [];
      for (const [table, column] of usableRefs) {
        const agg = db.prepare('SELECT COUNT(*) AS c, MAX('
          + refValue(column) + ') AS m FROM ' + quoteIdent(table)
          + ' WHERE ' + orphanWhere(table, column)).get();
        if (!agg.c) continue;
        sources.push(table + '.' + column);
        rows += agg.c;
        if (Number(agg.m) > max) max = Number(agg.m);
        if (samples.length < 10) {
          // Round 17: CAST integer-valued refs to INTEGER and
          // read them as BigInt so an int64-max orphan is logged
          // as 9223372036854775807, not the float-rounded
          // 9223372036854776000. Fractional refs stay fractional.
          const sampleRows = db.prepare('SELECT DISTINCT CASE WHEN '
            + refValue(column) + ' = CAST(' + refValue(column)
            + ' AS INTEGER) THEN CAST(' + refValue(column)
            + ' AS INTEGER) ELSE ' + refValue(column)
            + ' END AS ref FROM ' + quoteIdent(table)
            + ' WHERE ' + orphanWhere(table, column) + ' ORDER BY '
            + refValue(column) + ' LIMIT ' + (10 - samples.length))
            .safeIntegers(true).all();
          for (const r of sampleRows) samples.push(String(r.ref));
        }
      }
      return { rows, max, sources, samples };
    };
    const logJunkRefs = () => {
      let rows = 0;
      const sources = [];
      const samples = [];
      for (const [table, column] of usableRefs) {
        const agg = db.prepare('SELECT COUNT(*) AS c FROM '
          + quoteIdent(table) + ' WHERE ' + junkWhere(table, column)).get();
        if (!agg.c) continue;
        sources.push(table + '.' + column);
        rows += agg.c;
        if (samples.length < 10) {
          const sampleRows = db.prepare('SELECT DISTINCT CASE WHEN typeof('
            + column + ")='blob' THEN '<blob ' || length(" + column
            + ") || ' byte>' ELSE substr(CAST(" + column
            + " AS TEXT), 1, 20) END AS ref FROM " + quoteIdent(table)
            + ' WHERE ' + junkWhere(table, column)
            + ' LIMIT ' + (10 - samples.length)).all();
          for (const r of sampleRows) samples.push(r.ref);
        }
      }
      if (!rows) return;
      console.error('[db] Referensi yatim non-numerik ' + sources.join(', ')
        + ' (' + rows + ' baris, contoh: ' + samples.join(', ')
        + ') menunjuk id yang tidak ada di tabel ' + target
        + '. Nilai teks/blob seperti itu tidak bisa cocok dengan id '
        + 'integer baris ' + target + ' baru sehingga tidak terwarisi; '
        + 'data dibiarkan apa adanya (tidak dihapus) dan perlu '
        + 'diperbaiki manual bila seharusnya referensi valid.');
    };
    // Quarantine deliberately rewrites already-orphan references;
    // FK enforcement would reject the UPDATE outright when the
    // parent id is not a unique key ("foreign key mismatch").
    const withFkOff = (fn) => {
      db.pragma('foreign_keys = OFF');
      try { return fn(); } finally { db.pragma('foreign_keys = ON'); }
    };
    // Round 16: orphan values at or below zero can be inherited
    // too. A non-AUTOINCREMENT INTEGER PRIMARY KEY allocates
    // max(id)+1: with only id=-5 present the next row gets -4,
    // then -3, ... through 0 and up. The old guard only looked
    // at refs > 0 and quarantined by negation, so an orphan at
    // -4 (or a quarantined -5 with max id -10) was inherited by
    // a later insert while the log claimed safety. Allocation
    // only ever climbs from max(id)+1 (or restarts at 1 when the
    // table is empty), so an orphan value Q is unreachable iff
    // Q < 0 and Q < min(real id) (or the table has no numeric
    // ids): reaching Q would require a remaining max of Q-1,
    // below every real id, and new rows are allocated above the
    // old max or from 1. Unsafe orphans (positive, zero, or
    // negative at/above min(real id)) are quarantined below
    // that floor: positives by negation when that already lands
    // below the floor (the historic -ref mapping), otherwise
    // shifted further down; non-positives shifted below the
    // floor (and below the positive quarantine range, so the
    // mapping stays injective and recoverable from the logged
    // shift). Already-safe negative orphans (including previous
    // quarantines) are left exactly as stored.
    const INT64_MIN = -9223372036854775808n;
    const integerRef = (column) => refValue(column)
      + ' = CAST(' + refValue(column) + ' AS INTEGER)';
    const minRealRow = db.prepare('SELECT MIN(CAST(id AS INTEGER)) AS m FROM '
      + quoteIdent(target)
      + " WHERE typeof(id) IN ('integer','real')"
      + ' AND id = CAST(id AS INTEGER)').safeIntegers(true).get();
    const minRealId = minRealRow && minRealRow.m !== null
      ? BigInt(minRealRow.m) : null;
    const maxRealRow = db.prepare('SELECT MAX(CAST(id AS INTEGER)) AS m FROM '
      + quoteIdent(target)
      + " WHERE typeof(id) IN ('integer','real')"
      + ' AND id = CAST(id AS INTEGER)').safeIntegers(true).get();
    const maxRealIdBig = maxRealRow && maxRealRow.m !== null
      ? BigInt(maxRealRow.m) : null;
    // Params for unsafeWhere: [minRealId] when it exists.
    const unsafeWhere = (table, column) => numericRef(column)
      + ' AND ' + integerRef(column) + ' AND ' + notExists(table, column)
      + ' AND NOT (' + refValue(column) + ' < 0'
      + (minRealId !== null
        ? ' AND ' + refValue(column) + ' < ?' : '') + ')';
    const unsafeParams = minRealId !== null ? [minRealId] : [];
    const safeOrphanWhere = (table, column) => numericRef(column)
      + ' AND ' + integerRef(column) + ' AND ' + notExists(table, column)
      + ' AND ' + refValue(column) + ' < 0'
      + (minRealId !== null
        ? ' AND ' + refValue(column) + ' < ?' : '');
    const unsafeStats = () => {
      let rows = 0;
      const sources = [];
      const samples = [];
      let min = null;
      let max = null;
      let minPos = null;
      let maxPos = null;
      let minNonPos = null;
      let maxNonPos = null;
      let safeMin = null;
      for (const [table, column] of usableRefs) {
        const agg = db.prepare('SELECT COUNT(*) AS c, MIN(CAST('
          + refValue(column) + ' AS INTEGER)) AS mn, MAX(CAST('
          + refValue(column) + ' AS INTEGER)) AS mx FROM '
          + quoteIdent(table) + ' WHERE ' + unsafeWhere(table, column))
          .safeIntegers(true).get(...unsafeParams);
        if (Number(agg.c) > 0) {
          sources.push(table + '.' + column);
          rows += Number(agg.c);
          const mn = BigInt(agg.mn);
          const mx = BigInt(agg.mx);
          if (min === null || mn < min) min = mn;
          if (max === null || mx > max) max = mx;
          const pos = db.prepare('SELECT MIN(CAST(' + refValue(column)
            + ' AS INTEGER)) AS mn, MAX(CAST(' + refValue(column)
            + ' AS INTEGER)) AS mx FROM ' + quoteIdent(table)
            + ' WHERE ' + unsafeWhere(table, column)
            + ' AND ' + refValue(column) + ' > 0')
            .safeIntegers(true).get(...unsafeParams);
          if (pos.mn !== null) {
            if (minPos === null || BigInt(pos.mn) < minPos) minPos = BigInt(pos.mn);
            if (maxPos === null || BigInt(pos.mx) > maxPos) maxPos = BigInt(pos.mx);
          }
          const nonPos = db.prepare('SELECT MIN(CAST(' + refValue(column)
            + ' AS INTEGER)) AS mn, MAX(CAST(' + refValue(column)
            + ' AS INTEGER)) AS mx FROM ' + quoteIdent(table)
            + ' WHERE ' + unsafeWhere(table, column)
            + ' AND ' + refValue(column) + ' <= 0')
            .safeIntegers(true).get(...unsafeParams);
          if (nonPos.mn !== null) {
            if (minNonPos === null || BigInt(nonPos.mn) < minNonPos) minNonPos = BigInt(nonPos.mn);
            if (maxNonPos === null || BigInt(nonPos.mx) > maxNonPos) maxNonPos = BigInt(nonPos.mx);
          }
          if (samples.length < 10) {
            const sampleRows = db.prepare('SELECT DISTINCT CAST('
              + refValue(column) + ' AS INTEGER) AS ref FROM '
              + quoteIdent(table) + ' WHERE ' + unsafeWhere(table, column)
              + ' ORDER BY CAST(' + refValue(column)
              + ' AS INTEGER) LIMIT ' + (10 - samples.length))
              .safeIntegers(true).all(...unsafeParams);
            for (const r of sampleRows) samples.push(String(r.ref));
          }
        }
        const safe = db.prepare('SELECT MIN(CAST(' + refValue(column)
          + ' AS INTEGER)) AS mn FROM ' + quoteIdent(table)
          + ' WHERE ' + safeOrphanWhere(table, column))
          .safeIntegers(true).get(...unsafeParams);
        if (safe.mn !== null
          && (safeMin === null || BigInt(safe.mn) < safeMin)) {
          safeMin = BigInt(safe.mn);
        }
      }
      return {
        rows, sources, samples, min, max,
        minPos, maxPos, minNonPos, maxNonPos, safeMin,
      };
    };
    const describeUnsafe = (st) => 'Referensi yatim ' + st.sources.join(', ')
      + ' (' + st.rows + ' baris, contoh id: ' + st.samples.join(', ')
      + (st.rows > st.samples.length ? ', ...' : '') + ') menunjuk id '
      + 'yang tidak ada di tabel ' + target;
    // Round 15/16: quarantine runs per reference column, and the
    // result is VERIFIED by recounting what is still unsafe
    // afterwards. A BEFORE UPDATE trigger RAISE(IGNORE) makes an
    // UPDATE a silent no-op (changes=0, no error); the old code
    // counted it as done and never logged the inheritance risk.
    // A blocked/ignored column is logged explicitly with the
    // failed path; no safe alternative exists that preserves
    // the data, so the rows stay and the operator is told.
    const runQuarantineColumn = (table, column, countBefore,
      recount, apply) => {
      if (isGeneratedCol(table, column) || nonTableTables.has(table)) {
        console.error('[db] Karantina referensi yatim ' + table + '.'
          + column + ' tidak bisa dilakukan: kolom '
          + (nonTableTables.has(table)
            ? 'berada di ' + table + ' yang bukan tabel biasa'
            : 'adalah GENERATED')
          + ' (' + countBefore + ' baris tetap menunjuk id yang tidak ada '
          + 'di ' + target + '). Baris ' + target + ' baru BISA '
          + 'mewarisi referensi yatim itu sampai skema diperbaiki '
          + 'manual; data tidak dihapus.');
        return { moved: 0, pending: countBefore };
      }
      let failure = null;
      try {
        withFkOff(apply);
      } catch (err) {
        failure = err;
      }
      let remaining;
      try {
        remaining = recount();
      } catch (_) {
        remaining = countBefore;
      }
      const moved = Math.max(0, countBefore - remaining);
      if (remaining > 0) {
        console.error('[db] Karantina referensi yatim ' + table + '.'
          + column + (failure ? ' GAGAL' : ' TIDAK tuntas') + ': '
          + remaining + ' dari '
          + countBefore + ' baris masih menunjuk id yang tidak ada di '
          + target + ' sesudah UPDATE karantina'
          + (failure
            ? ' yang GAGAL (' + (failure.message
              ? failure.message : String(failure)) + ')'
            : ' (UPDATE mungkin diabaikan trigger RAISE(IGNORE))')
          + '. Jalur karantina terhalang (mis. CHECK/trigger) dan '
          + 'tidak ada karantina alternatif aman tanpa menghapus '
          + 'data, jadi referensi yatim itu tetap ada dan baris '
          + target + ' baru BISA mewarisinya sampai skema diperbaiki '
          + 'manual.');
      }
      return { moved, pending: remaining };
    };
    // AUTOINCREMENT extreme-id quarantine (negation), verified.
    const quarantineExtreme = () => {
      let moved = 0;
      let pending = 0;
      for (const [table, column] of usableRefs) {
        const where = orphanWhere(table, column)
          + ' AND ' + refValue(column) + ' > ?';
        const count = db.prepare('SELECT COUNT(*) AS c FROM '
          + quoteIdent(table) + ' WHERE ' + where).get(SAFE_SEQ_MAX).c;
        if (!count) continue;
        const r = runQuarantineColumn(table, column, count,
          () => db.prepare('SELECT COUNT(*) AS c FROM '
            + quoteIdent(table) + ' WHERE ' + where).get(SAFE_SEQ_MAX).c,
          () => db.prepare('UPDATE ' + quoteIdent(table)
            + ' SET ' + column + ' = -CAST(' + refValue(column)
            + ' AS INTEGER) WHERE ' + where).run(SAFE_SEQ_MAX));
        moved += r.moved;
        pending += r.pending;
      }
      return { moved, pending };
    };
    // Non-AUTOINCREMENT quarantine below the allocation floor.
    const quarantineUnsafe = (st) => {
      // Ceiling for quarantined values: below 0, below every real
      // id, and below every already-safe orphan (no collisions).
      let ceiling = -1n;
      if (minRealId !== null && minRealId - 1n < ceiling) {
        ceiling = minRealId - 1n;
      }
      if (st.safeMin !== null && st.safeMin - 1n < ceiling) {
        ceiling = st.safeMin - 1n;
      }
      // Positives: Q = -ref - kPos (kPos=0 when plain negation
      // already lands at/below the ceiling).
      let kPos = 0n;
      let posCeiling = null;
      let posFloor = null;
      if (st.minPos !== null) {
        if (-st.minPos > ceiling) kPos = -st.minPos - ceiling;
        posCeiling = -st.minPos - kPos;
        posFloor = -st.maxPos - kPos;
      }
      // Non-positives: Q = ref - shiftNon, placed below the
      // positive quarantine range so ranges never collide.
      let shiftNon = 0n;
      let nonCeiling = ceiling;
      if (posFloor !== null && posFloor - 1n < nonCeiling) {
        nonCeiling = posFloor - 1n;
      }
      let nonFloor = null;
      if (st.maxNonPos !== null) {
        shiftNon = st.maxNonPos - nonCeiling;
        nonFloor = st.minNonPos - shiftNon;
      }
      const posFits = posFloor === null || posFloor > INT64_MIN;
      const nonFits = nonFloor === null || nonFloor > INT64_MIN;
      if (!posFits || !nonFits) {
        // No room below the floor for the full range (real ids
        // already reach near int64 min). Quarantine only the
        // subset whose negation/shift still lands safely, and
        // log the rest as an explicit inheritance risk instead
        // of claiming safety.
        console.error('[db] Id terkecil tabel ' + target + ' sudah '
          + 'sangat dekat dengan batas bawah id yang bisa disimpan '
          + 'SQLite, jadi tidak ada cukup ruang id negatif aman di '
          + 'bawahnya untuk mengarantina seluruh referensi yatim '
          + 'tanpa menghapus atau mengubah data pengguna. Hanya '
          + 'sebagian yang bisa dikarantina aman; sisanya tetap '
          + 'berisiko terwarisi baris ' + target + ' baru dan '
          + 'dinyatakan eksplisit di bawah. Data tidak dihapus — '
          + 'bangun ulang skema ' + target + ' manual untuk '
          + 'menghilangkan risiko ini.');
      }
      let moved = 0;
      let pending = 0;
      for (const [table, column] of usableRefs) {
        const count = db.prepare('SELECT COUNT(*) AS c FROM '
          + quoteIdent(table) + ' WHERE ' + unsafeWhere(table, column))
          .get(...unsafeParams).c;
        if (!count) continue;
        const r = runQuarantineColumn(table, column, count,
          () => db.prepare('SELECT COUNT(*) AS c FROM '
            + quoteIdent(table) + ' WHERE ' + unsafeWhere(table, column))
            .get(...unsafeParams).c,
          () => {
            if (st.minPos !== null) {
              // When the full positive range does not fit, only
              // refs whose plain negation is already at/below
              // the ceiling can move safely — with NO extra shift
              // (round 17: binding the full-range shift here
              // overflowed int64 and the log blamed a BigInt
              // binding error instead of explaining the risk).
              // If even the ceiling is below int64 min, no
              // positive ref qualifies at all.
              let extra = '';
              const params = [posFits ? kPos : 0n, ...unsafeParams];
              if (!posFits) {
                if (-ceiling > 9223372036854775807n) {
                  extra = ' AND 1=0';
                } else {
                  extra = ' AND ' + refValue(column) + ' >= ?';
                  params.push(-ceiling);
                }
              }
              db.prepare('UPDATE ' + quoteIdent(table)
                + ' SET ' + column + ' = -CAST(' + refValue(column)
                + ' AS INTEGER) - ? WHERE ' + unsafeWhere(table, column)
                + ' AND ' + refValue(column) + ' > 0' + extra)
                .run(...params);
            }
            if (st.maxNonPos !== null && nonFits) {
              db.prepare('UPDATE ' + quoteIdent(table)
                + ' SET ' + column + ' = CAST(' + refValue(column)
                + ' AS INTEGER) - ? WHERE ' + unsafeWhere(table, column)
                + ' AND ' + refValue(column) + ' <= 0')
                .run(shiftNon, ...unsafeParams);
            }
          });
        moved += r.moved;
        pending += r.pending;
      }
      return { moved, pending, kPos: posFits ? kPos : 0n,
        shiftNon: nonFits ? shiftNon : 0n, ceiling };
    };
    const describe = (st) => 'Referensi yatim ' + st.sources.join(', ')
      + ' (' + st.rows + ' baris, contoh id: ' + st.samples.join(', ')
      + (st.rows > st.samples.length ? ', ...' : '') + ') menunjuk id '
      + 'yang tidak ada di tabel ' + target;

    logJunkRefs();
    let st = stats();
    if (!hasAutoincrementId(target)) {
      const ust = unsafeStats();
      if (!ust.rows) return;
      const result = quarantineUnsafe(ust);
      console.error('[db] ' + describeUnsafe(ust)
        + ' (tanpa AUTOINCREMENT); ' + result.moved
        + ' referensi yatim dikarantina ke id negatif di bawah id '
        + 'terkecil ' + target
        + (result.ceiling >= INT64_MIN
          ? ' (' + result.ceiling + ' ke bawah)'
          : ' (tidak ada ruang aman di bawah id terkecil itu)')
        + ' agar alokasi id baru yang selalu naik dari '
        + 'max(id)+1 tidak pernah mencapainya'
        + (result.kPos > 0n
          ? ' (positif: nilai asal = -nilai karantina - '
            + result.kPos + ')'
          : '')
        + (result.shiftNon !== 0n
          ? ' (nol/negatif: nilai asal = nilai karantina + '
            + result.shiftNon + ')'
          : '')
        + '.'
        + (result.pending
          ? ' ' + result.pending + ' referensi TIDAK bisa dikarantina '
            + '(lihat log di atas) dan tetap berisiko terwarisi baris '
            + target + ' baru.'
          : '')
        + (maxRealIdBig !== null
          && maxRealIdBig >= 9223372036854775807n
          ? ' Perhatian: id terbesar ' + target + ' adalah int64 max, '
            + 'jadi alokasi id berikutnya acak dan secara teori bisa '
            + 'mengenai nilai karantina; skema perlu dibangun ulang '
            + 'manual.'
          : '')
        + ' Data yatim tidak dihapus.');
      return;
    }
    if (!st.rows) {
      // Round 15: poisoned sequence is repaired even with no
      // orphans. Round 16: sanitizeSequence also floors a
      // missing sequence when only negative real ids exist, so
      // negative/zero orphans cannot be inherited either.
      sanitizeSequence(target, 0);
      return;
    }
    if (st.max > SAFE_SEQ_MAX) {
      // Quarantine only the extreme ids, per reference column:
      // advancing the sequence that far would make every future
      // insert fail permanently (or lose id precision in JS).
      const result = quarantineExtreme();
      console.error('[db] ' + describe(st) + ' dengan id ekstrem di atas '
        + SAFE_SEQ_MAX + '; ' + result.moved + ' referensi ekstrem '
        + 'dikarantina ke id negatif (memajukan sqlite_sequence sejauh '
        + 'itu akan membuat insert ' + target + ' berikutnya gagal '
        + 'permanen).'
        + (result.pending
          ? ' ' + result.pending + ' referensi ekstrem TIDAK bisa '
            + 'dikarantina (lihat log di atas); sqlite_sequence tidak '
            + 'dimajukan sejauh itu dan risiko warisan pada id ekstrem '
            + 'itu tetap ada sampai skema diperbaiki manual.'
          : '')
        + ' Data yatim tidak dihapus.');
      st = stats();
    }
    const repairedSeq = sanitizeSequence(target, st.max);
    if (!st.rows) return;
    const actual = actualTableName(target);
    const seqRow = db.prepare(
      'SELECT rowid, seq FROM sqlite_sequence WHERE name=?')
      .get(actual);
    const currentSeq = seqRow ? Number(seqRow.seq) : 0;
    const needed = Math.floor(st.max);
    if (st.max <= SAFE_SEQ_MAX && currentSeq < needed) {
      if (seqRow) {
        db.prepare('UPDATE sqlite_sequence SET seq=CAST(? AS INTEGER) WHERE rowid=?')
          .run(needed, seqRow.rowid);
      } else {
        db.prepare('INSERT INTO sqlite_sequence (name, seq) VALUES (?, CAST(? AS INTEGER))')
          .run(actual, needed);
      }
      // Round 16: verify the sequence actually advanced.
      const verifySeq = db.prepare(
        'SELECT seq FROM sqlite_sequence WHERE name=?').get(actual);
      if (!verifySeq || Number(verifySeq.seq) < needed) {
        console.error('[db] Memajukan sqlite_sequence ' + target
          + ' ke ' + needed + ' TIDAK terverifikasi (isi sekarang: '
          + (verifySeq ? String(verifySeq.seq) : 'tidak ada')
          + '); baris ' + target + ' baru BISA mewarisi referensi '
          + 'yatim itu sampai diperbaiki manual.');
      } else {
        console.error('[db] ' + describe(st) + '; sqlite_sequence '
          + target + ' dimajukan ke ' + needed + ' agar baris ' + target
          + ' baru tidak mewarisi data yatim itu. Data yatim tidak dihapus.');
      }
    } else if (repairedSeq && st.max <= SAFE_SEQ_MAX) {
      console.error('[db] ' + describe(st) + '; sqlite_sequence '
        + target + ' yang diperbaiki di atas sudah melewati id yatim '
        + 'terbesar, jadi baris ' + target + ' baru tidak mewarisinya. '
        + 'Data yatim tidak dihapus.');
    }
  };
  // Round 15: EVERY internal *_id reference column in the schema
  // is guarded, not just playlist/folder/asset refs. Audit of the
  // CREATE TABLEs + migrations: streams.video_id and
  // youtube_uploads.video_id -> videos; schedules.stream_id and
  // stream_history.stream_id -> streams; playlists.user_id ->
  // users; youtube_uploads.account_id -> youtube_accounts;
  // youtube_uploads.template_id -> youtube_templates;
  // streams.audio_id -> audio_tracks (the cleanup above NULLs
  // plain orphans; a generated audio_id still needs sequence
  // protection); schedules.rotation_*_playlist_id -> playlists
  // when a legacy DB carries those columns. External ids
  // (channel_id, category_id, youtube_video_id, loop_job_id) are
  // text identifiers from outside, not row references.
  const orphanGuards = [
    ['playlists', [
      ['playlist_items', 'playlist_id'],
      ['playlist_audio_items', 'playlist_id'],
      ['playlist_title_items', 'playlist_id'],
      ['playlist_thumbnail_items', 'playlist_id'],
      ['streams', 'playlist_id'],
      ['streams', 'title_playlist_id'],
      ['streams', 'thumbnail_playlist_id'],
      ['schedules', 'rotation_title_playlist_id'],
      ['schedules', 'rotation_thumbnail_playlist_id'],
    ]],
    ['folders', [
      ['videos', 'folder_id'],
      ['audio_tracks', 'folder_id'],
      ['images', 'folder_id'],
    ]],
    ['videos', [
      ['playlist_items', 'video_id'],
      ['streams', 'video_id'],
      ['youtube_uploads', 'video_id'],
    ]],
    ['audio_tracks', [
      ['playlist_audio_items', 'audio_id'],
      ['streams', 'audio_id'],
    ]],
    ['images', [['playlist_thumbnail_items', 'image_id']]],
    ['streams', [
      ['schedules', 'stream_id'],
      ['stream_history', 'stream_id'],
      ['youtube_live_runs', 'stream_id'],
    ]],
    ['schedules', [['youtube_live_runs', 'schedule_id']]],
    ['users', [['playlists', 'user_id']]],
    ['youtube_accounts', [
      ['youtube_uploads', 'account_id'],
      ['schedules', 'youtube_account_id'],
      ['youtube_live_runs', 'youtube_account_id'],
    ]],
    ['youtube_templates', [['youtube_uploads', 'template_id']]],
  ];
  for (const [target, refs] of orphanGuards) {
    try {
      guardOrphanRefs(target, refs);
    } catch (err) {
      console.error('[db] Penjaga referensi yatim ' + target + ' gagal: '
        + (err && err.message ? err.message : String(err))
        + '. Referensi yatim ke ' + target + ' bisa terwarisi baris '
        + 'baru sampai penyebabnya diperbaiki.');
    }
  }
  // Round 15: poisoned sequences on known AUTOINCREMENT tables
  // with no inbound references (playlist_items, schedules,
  // stream_history, youtube_uploads, ...) break inserts just the
  // same; sanitize every known table, orphan or not. Tables the
  // guard already repaired are a no-op here.
  for (const table of KNOWN_TABLES) {
    if (table === 'settings') continue;
    try {
      sanitizeSequence(table, 0);
    } catch (err) {
      console.error('[db] Sanitasi sqlite_sequence ' + table + ' gagal: '
        + (err && err.message ? err.message : String(err)));
    }
  }
}

// Round 17: boot must not die because one legacy table is odd
// (STRICT with a missing column, a trigger aborting a migration,
// ...). Individual steps above already isolate and log their own
// failures; this wrapper is the last line so an unexpected
// migration error is logged with its consequence instead of
// crashing the process before the panel can start.
function ensureSchema() {
  try {
    ensureSchemaInner();
  } catch (err) {
    console.error('[db] Migrasi skema berhenti di tengah: '
      + (err && err.message ? err.message : String(err))
      + '. Boot dilanjutkan; fitur yang bergantung pada migrasi '
      + 'yang belum jalan bisa gagal sampai skema diperbaiki manual.');
  }
}

module.exports = { db, ensureSchema };
