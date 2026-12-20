const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');

const dbDir = path.join(__dirname, '..', 'db');
if (!fs.existsSync(dbDir)) fs.mkdirSync(dbDir, { recursive: true });

const db = new Database(path.join(dbDir, 'awanstream.db'));
// DB holds (encrypted) secrets + password hashes: owner-only.
try { fs.chmodSync(dbDir, 0o700); fs.chmodSync(path.join(dbDir, 'awanstream.db'), 0o600); } catch (_) {}
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.pragma('busy_timeout = 5000');

function ensureSchema() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS videos (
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
    );

    CREATE TABLE IF NOT EXISTS streams (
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
    );

    CREATE TABLE IF NOT EXISTS schedules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      stream_id INTEGER NOT NULL,
      start_at DATETIME NOT NULL,            -- UTC ISO string
      stop_at DATETIME,                       -- optional; null = manual stop
      status TEXT NOT NULL DEFAULT 'pending', -- pending | started | done | error | cancelled
      last_error TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (stream_id) REFERENCES streams(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS playlists (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      loop_playlist INTEGER NOT NULL DEFAULT 1,
      shuffle INTEGER NOT NULL DEFAULT 0,
      type TEXT NOT NULL DEFAULT 'video',
      user_id INTEGER DEFAULT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS playlist_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      playlist_id INTEGER NOT NULL,
      video_id INTEGER NOT NULL,
      position INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY (playlist_id) REFERENCES playlists(id) ON DELETE CASCADE,
      FOREIGN KEY (video_id) REFERENCES videos(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS playlist_audio_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      playlist_id INTEGER NOT NULL,
      audio_id INTEGER NOT NULL,
      position INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY (playlist_id) REFERENCES playlists(id) ON DELETE CASCADE,
      FOREIGN KEY (audio_id) REFERENCES audio_tracks(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS playlist_title_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      playlist_id INTEGER NOT NULL,
      title TEXT NOT NULL,
      description TEXT DEFAULT '',
      tags TEXT DEFAULT '',
      position INTEGER NOT NULL DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (playlist_id) REFERENCES playlists(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS playlist_thumbnail_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      playlist_id INTEGER NOT NULL,
      image_id INTEGER,
      custom_title TEXT,
      position INTEGER NOT NULL DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (playlist_id) REFERENCES playlists(id) ON DELETE CASCADE,
      FOREIGN KEY (image_id) REFERENCES images(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS stream_history (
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
    );

    CREATE TABLE IF NOT EXISTS folders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'video',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    
    CREATE TABLE IF NOT EXISTS images (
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
    );

    CREATE TABLE IF NOT EXISTS audio_tracks (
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
    );

    CREATE TABLE IF NOT EXISTS youtube_accounts (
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
    );

    CREATE TABLE IF NOT EXISTS youtube_uploads (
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
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT
    );
  `);

  // Round 13: canonicalize case-variant identifiers. A legacy /
  // hand-restored schema may declare Type/TYPE/Shuffle/Folder_ID
  // (or even a Playlists table). SQLite resolves those names
  // case-insensitively in SQL, but better-sqlite3 row keys keep the
  // declared case, so row.type / row.name came back undefined in
  // JS/EJS. Rename any mixed-case table/column to its lowercase
  // form (every app identifier is lowercase snake_case; a collision
  // is impossible because SQLite already treats the names as one).
  // RENAME updates trigger/view/FK references. A rename failure is
  // logged and boot continues — the lowercased PRAGMA checks below
  // still prevent the duplicate-column crash either way.
  try {
    const quoteIdent = (name) => '"' + String(name).replace(/"/g, '""') + '"';
    const tables = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
      .all().map((r) => r.name);
    for (const table of tables) {
      const cols = db.prepare('PRAGMA table_info(' + quoteIdent(table) + ')').all();
      for (const col of cols) {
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
          db.exec('ALTER TABLE ' + quoteIdent(table)
            + ' RENAME TO ' + quoteIdent(lowerTable));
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
  try {
    db.prepare("DELETE FROM settings WHERE key IN ('ai_provider', 'ai_base_url', 'ai_api_key', 'ai_model')").run();
  } catch (_) { /* settings table optional on very old DBs */ }

  // Round 13: SQLite identifiers are case-insensitive, but PRAGMA
  // table_info returns column names exactly as declared. A legacy /
  // hand-restored schema may declare Type/TYPE/Shuffle/Folder_ID;
  // a case-sensitive includes() then tried to ADD COLUMN type again
  // and boot crashed with "duplicate column name". Every migration
  // column list below is normalized to lowercase before includes(),
  // and every ALTER failure is logged with its table.column before
  // being rethrown (boot still fails loudly, never silently).
  const tableCols = (table) => db.prepare('PRAGMA table_info(' + table + ')')
    .all().map((c) => String(c.name).toLowerCase());
  const addColumn = (table, cols, name, type, def) => {
    if (cols.includes(name)) return false;
    try {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type} DEFAULT ${def}`);
    } catch (err) {
      console.error('[db] Migrasi kolom ' + table + '.' + name + ' gagal: '
        + (err && err.message ? err.message : String(err)));
      throw err;
    }
    cols.push(name);
    return true;
  };
  const makeAdder = (table, cols) => (name, type, def) =>
    addColumn(table, cols, name, type, def);

  // Lightweight migrations: add encode-related columns to existing installs.
  const cols = tableCols('streams');
  const add = makeAdder('streams', cols);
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
  try { db.exec("UPDATE videos SET status='uploaded' WHERE status='transcoding'"); } catch (_) {}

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
  if (!pcols.includes('type')) {
    try {
      db.transaction(() => {
        db.exec(`ALTER TABLE playlists ADD COLUMN type TEXT NOT NULL DEFAULT 'video'`);
        db.exec(`UPDATE playlists SET type=''`);
      })();
    } catch (err) {
      // e.g. a BEFORE UPDATE trigger RAISE(ABORT) on a type-less
      // table: boot still fails (the '' marking must not be skipped
      // silently), but the log names the table/column first.
      console.error('[db] Migrasi kolom type tabel playlists '
        + '(ALTER + penandaan baris lama) gagal: '
        + (err && err.message ? err.message : String(err)));
      throw err;
    }
    pcols.push('type');
  }
  addp('user_id', 'INTEGER', 'NULL');

  // Folders migrations: folder type (video or audio)
  const fcols = tableCols('folders');
  const addf = makeAdder('folders', fcols);
  // Round 13: same missing-base-column guard as playlists above.
  addf('name', 'TEXT NOT NULL', "''");
  addf('created_at', 'DATETIME', 'NULL');
  if (!fcols.includes('type')) {
    try {
      db.transaction(() => {
        db.exec(`ALTER TABLE folders ADD COLUMN type TEXT NOT NULL DEFAULT 'video'`);
        db.exec(`UPDATE folders SET type=''`);
      })();
    } catch (err) {
      console.error('[db] Migrasi kolom type tabel folders '
        + '(ALTER + penandaan baris lama) gagal: '
        + (err && err.message ? err.message : String(err)));
      throw err;
    }
    fcols.push('type');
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
  adda('integrated_lufs', 'REAL', 'NULL');     // measured integrated loudness (LUFS)
  adda('true_peak_db', 'REAL', 'NULL');        // measured true peak (dBFS)
  adda('loudness_range', 'REAL', 'NULL');      // measured LRA (LU)
  adda('normalized', 'INTEGER NOT NULL', '0'); // 1 if file has been loudness-normalized
  adda('status_log', 'TEXT', 'NULL');          // normalization log for real-time progress modal
  adda('folder_id', 'INTEGER', 'NULL');
  // Kolom hasil analisis AI lama dibuang bila ada (fitur AI dihapus).
  // DROP COLUMN butuh SQLite >= 3.35; bila gagal, kolom yatim dibiarkan
  // saja — tidak ada kode yang membacanya, jadi tidak crash.
  if (acols.includes('ai_analysis')) {
    try { db.exec('ALTER TABLE audio_tracks DROP COLUMN ai_analysis'); } catch (_) {}
  }
  adda('prior_status', 'TEXT', 'NULL');       // pre-job status while analyzing/normalizing, restored on crash reconcile

  // Images migrations: verification status (queue-full imports stay
  // 'unverified' + re-probe instead of being deleted or orphaned).
  const icols = tableCols('images');
  const addi = makeAdder('images', icols);
  addi('status', 'TEXT NOT NULL', "'uploaded'");
  addi('last_error', 'TEXT', 'NULL');
  addi('folder_id', 'INTEGER', 'NULL');

  // Schedules migrations.
  const scols = tableCols('schedules');
  const addsc = makeAdder('schedules', scols);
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

  // YouTube accounts migrations
  const ytcols = tableCols('youtube_accounts');
  const addyt = makeAdder('youtube_accounts', ytcols);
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
  // Channel menyembunyikan jumlah subscriber: API melaporkan 0 yang
  // bukan nol sungguhan; flag ini mencegah UI menampilkan 0 menyesatkan.
  addyt('hidden_subscriber_count', 'INTEGER NOT NULL', '0');

  // YouTube uploads: channel terpilih + metadata persis yang dikirim +
  // sesi resumable (terenkripsi, capability URL) supaya upload bisa
  // dilanjutkan sesudah putus/restart, bukan mulai dari nol.
  const yupcols = tableCols('youtube_uploads');
  const addyup = makeAdder('youtube_uploads', yupcols);
  addyup('account_id', 'INTEGER', 'NULL');
  addyup('channel_id', 'TEXT', 'NULL');
  addyup('description', 'TEXT', 'NULL');
  addyup('tags', 'TEXT', 'NULL');
  addyup('is_ai_content', 'INTEGER NOT NULL', '0');
  addyup('template_id', 'INTEGER', 'NULL');
  addyup('resumable_session_enc', 'TEXT', 'NULL');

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
  // Users migrations: track last successful login for the profile page.
  const ucols = tableCols('users');
  const addu = makeAdder('users', ucols);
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
  try {
    db.prepare(`UPDATE streams SET audio_id=NULL
      WHERE audio_id IS NOT NULL
      AND audio_id NOT IN (SELECT id FROM audio_tracks)`).run();
  } catch (_) { /* audio_tracks table might not exist yet on first run */ }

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
  const inferLegacyFolderTypes = db.transaction(() => {
    const legacyFolders = db.prepare(
      "SELECT id FROM folders WHERE type='' OR type IS NULL").all();
    const folderKinds = db.prepare(`
      SELECT
        EXISTS(SELECT 1 FROM videos WHERE folder_id=?) AS has_video,
        EXISTS(SELECT 1 FROM audio_tracks WHERE folder_id=?) AS has_audio,
        EXISTS(SELECT 1 FROM images WHERE folder_id=?) AS has_image`);
    const setFolderType = db.prepare(
      "UPDATE folders SET type=? WHERE id=? AND (type='' OR type IS NULL)");
    for (const { id } of legacyFolders) {
      const k = folderKinds.get(id, id, id);
      const kinds = [k.has_video && 'video', k.has_audio && 'audio',
        k.has_image && 'image'].filter(Boolean);
      setFolderType.run(kinds.length === 0 ? 'video'
        : kinds.length === 1 ? kinds[0] : 'unknown', id);
    }
  });
  try {
    inferLegacyFolderTypes();
  } catch (err) {
    console.error('[db] Inferensi tipe folder lama gagal; folder type \'\'/NULL '
      + 'dibiarkan dan dicoba lagi boot berikutnya: '
      + (err && err.message ? err.message : String(err)));
  }
  const inferLegacyPlaylistTypes = db.transaction(() => {
    const legacyPlaylists = db.prepare(
      "SELECT id FROM playlists WHERE type='' OR type IS NULL").all();
    const playlistKinds = db.prepare(`
      SELECT
        EXISTS(SELECT 1 FROM playlist_items WHERE playlist_id=?) AS has_video,
        EXISTS(SELECT 1 FROM playlist_audio_items WHERE playlist_id=?) AS has_audio,
        EXISTS(SELECT 1 FROM playlist_title_items WHERE playlist_id=?) AS has_title,
        EXISTS(SELECT 1 FROM playlist_thumbnail_items WHERE playlist_id=?) AS has_thumbnail`);
    const setPlaylistType = db.prepare(
      "UPDATE playlists SET type=? WHERE id=? AND (type='' OR type IS NULL)");
    for (const { id } of legacyPlaylists) {
      const k = playlistKinds.get(id, id, id, id);
      let type = 'unknown';
      if (!k.has_video && !k.has_audio && !k.has_title && !k.has_thumbnail) type = 'video';
      else if (k.has_video && !k.has_audio && !k.has_title && !k.has_thumbnail) type = 'video';
      else if (!k.has_video && !k.has_title && !k.has_thumbnail && k.has_audio) type = 'muxing';
      else if (k.has_video && k.has_audio && !k.has_title && !k.has_thumbnail) type = 'muxing';
      else if (k.has_title && !k.has_video && !k.has_audio && !k.has_thumbnail) type = 'title';
      else if (k.has_thumbnail && !k.has_video && !k.has_audio && !k.has_title) type = 'thumbnail';
      setPlaylistType.run(type, id);
    }
  });
  try {
    inferLegacyPlaylistTypes();
  } catch (err) {
    console.error('[db] Inferensi tipe playlist lama gagal; playlist type \'\'/NULL '
      + 'dibiarkan dan dicoba lagi boot berikutnya: '
      + (err && err.message ? err.message : String(err)));
  }

  // Round 13: orphan references must not be inherited by the next
  // new playlist/folder. If playlists was emptied with foreign_keys
  // OFF (or partially restored) while playlist_items /
  // playlist_title_items still point at playlist_id=1, the first
  // playlist created after boot reused id=1 and silently inherited
  // those items; same for folder_id in videos/audio_tracks/images.
  // Detect positive reference ids with no target row and make sure
  // that id can never be handed out again — WITHOUT deleting the
  // orphan data:
  //   - AUTOINCREMENT target: advance sqlite_sequence past the
  //     highest orphan id (logged once, when it actually moves;
  //     if the sequence is already past it, reuse is already
  //     impossible and nothing is logged or changed).
  //   - Non-AUTOINCREMENT target (hand-built schema): there is no
  //     sequence to advance and a freed max id CAN be reused, so
  //     quarantine the orphans by negating the reference
  //     (playlist_id=1 -> -1; ids handed out are always positive).
  //     Rows and contents are preserved and the move is logged.
  // A reference table missing the column (e.g. playlist_title_items
  // without playlist_id) is skipped here — round-12 inference above
  // already logs that side and retries next boot. A failure in this
  // guard is logged and never crashes boot.
  const guardOrphanRefs = (target, refs) => {
    const orphans = new Set();
    const sources = [];
    for (const [table, column] of refs) {
      if (!tableCols(table).includes(column)) continue;
      const rows = db.prepare(
        'SELECT DISTINCT ' + column + ' AS ref FROM ' + table
        + ' WHERE ' + column + ' IS NOT NULL AND ' + column + ' > 0'
        + ' AND ' + column + ' NOT IN (SELECT id FROM ' + target + ')').all();
      if (rows.length) {
        sources.push(table + '.' + column);
        for (const r of rows) {
          const ref = Number(r.ref);
          if (Number.isInteger(ref) && ref > 0) orphans.add(ref);
        }
      }
    }
    if (!orphans.size) return;
    const maxOrphan = Math.max(...orphans);
    const targetSql = (db.prepare(
      "SELECT sql FROM sqlite_master WHERE type='table' AND name=?")
      .get(target) || {}).sql || '';
    if (/AUTOINCREMENT/i.test(targetSql)) {
      const seqTable = db.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='sqlite_sequence'")
        .get();
      const seqRow = seqTable && db.prepare(
        'SELECT seq FROM sqlite_sequence WHERE name=?').get(target);
      const currentSeq = seqRow ? Number(seqRow.seq) : 0;
      if (currentSeq < maxOrphan) {
        if (seqRow) {
          db.prepare('UPDATE sqlite_sequence SET seq=? WHERE name=?')
            .run(maxOrphan, target);
        } else {
          db.prepare('INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)')
            .run(target, maxOrphan);
        }
        console.error('[db] Referensi yatim ' + sources.join(', ')
          + ' menunjuk id ' + [...orphans].sort((a, b) => a - b).join(', ')
          + ' yang tidak ada di tabel ' + target
          + '; sqlite_sequence ' + target + ' dimajukan ke ' + maxOrphan
          + ' agar baris ' + target + ' baru tidak mewarisi data yatim itu. '
          + 'Data yatim tidak dihapus.');
      }
    } else {
      const list = [...orphans].sort((a, b) => a - b);
      const placeholders = list.map(() => '?').join(', ');
      db.transaction(() => {
        for (const [table, column] of refs) {
          if (!tableCols(table).includes(column)) continue;
          db.prepare('UPDATE ' + table + ' SET ' + column + ' = -' + column
            + ' WHERE ' + column + ' IN (' + placeholders + ')').run(...list);
        }
      })();
      console.error('[db] Referensi yatim ' + sources.join(', ')
        + ' menunjuk id ' + list.join(', ')
        + ' yang tidak ada di tabel ' + target + ' (tanpa AUTOINCREMENT); '
        + 'referensi yatim dikarantina ke id negatif agar baris ' + target
        + ' baru tidak mewarisinya. Data yatim tidak dihapus.');
    }
  };
  try {
    guardOrphanRefs('playlists', [
      ['playlist_items', 'playlist_id'],
      ['playlist_audio_items', 'playlist_id'],
      ['playlist_title_items', 'playlist_id'],
      ['playlist_thumbnail_items', 'playlist_id'],
      ['streams', 'playlist_id'],
      ['streams', 'title_playlist_id'],
      ['streams', 'thumbnail_playlist_id'],
    ]);
  } catch (err) {
    console.error('[db] Penjaga referensi yatim playlist gagal: '
      + (err && err.message ? err.message : String(err)));
  }
  try {
    guardOrphanRefs('folders', [
      ['videos', 'folder_id'],
      ['audio_tracks', 'folder_id'],
      ['images', 'folder_id'],
    ]);
  } catch (err) {
    console.error('[db] Penjaga referensi yatim folder gagal: '
      + (err && err.message ? err.message : String(err)));
  }
}

module.exports = { db, ensureSchema };
