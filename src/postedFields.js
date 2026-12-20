'use strict';

// Validation for the known form fields a stream/schedule/playlist
// post can carry, applied on every path that creates, edits,
// duplicates, resumes, or starts something — including paths where
// the field is not applied (schedule edit only changes timing,
// schedule create for an existing stream, stream start). A field
// the user filled in must never be silently swallowed: a ghost
// video_id=99999 or shuffle=banana posted alongside used to ride
// along with a success notice while nothing was applied, hiding a
// broken form/selection. Pause/stop/cancel are the deliberate
// exception (safe actions, always allowed) and do not call this.
//
// Three field classes are strict, matching the earlier rounds:
//   - id references: one positive integer (parseOptionalId) that
//     names a real row (audio must also be verified/uploaded);
//   - booleans: 1/true/0/false/absent only (parseBooleanField);
//   - enums: exactly one whitelist value, or absent/empty for the
//     caller's default (parseEnumField) — never scalar first-wins.
// Playlist/rotation group ids are validated here too (via
// playlistTypes.postedPlaylistRefs, type + ownership rules): round 5
// found playlist POSTs and stream/schedule deletes calling only this
// helper, so a ghost title_playlist_id / junk rotation id posted
// alongside a settings save or a delete was swallowed behind success.
// Id-list fields (video_ids/audio_ids/item_ids/ids), folder_id, the
// numeric form fields (audio_volume/video_bitrate/keyframe_interval/
// duration_hours), repeat_days and the schedule time/date fields are
// strict for the same reason: a filled junk value must never become
// a silent default or a dropped token.
// Round 6: ownership is mandatory (options.req/userId/
// accessiblePlaylist — a filled playlist reference with no ownership
// context rejects), ghost ids/item_ids/id reject (bulk/disconnect
// endpoints that report honest counts opt out per-field via
// allowGhostLists/allowGhostId), folder_id type is checked per
// endpoint (options.folderType: a type string, or null when the
// endpoint has no folder), and known fields in the POST query
// string are validated too (options.req carries req.query).
// Round 7: folderType defaults to null — an endpoint that does not
// declare an asset folder rejects a filled folder_id outright
// (round 6 left folderType:null supported but no caller passed it,
// so a real folder of any type rode along on playlist/stream/
// schedule/youtube/user/history/auth posts). A filled `type` on a
// typed asset endpoint must be that endpoint's own type
// (type=video on an audio rename, ?type=video on
// audio/folders/create). options.shapeOnly (login/setup, the only
// unauthenticated posts) validates field SHAPE only — boolean/enum/
// numeric/id-token — with no DB existence, status, type, or
// ownership lookup: round 6's full check turned login into an
// oracle (wrong password + real video_id = 401 generic, + ghost
// video_id = 400 'tidak ditemukan', likewise user/folder/group/
// channel ids and audio status). smart_stop_viewers is a strict
// numeric field here so junk is never swallowed on any post.
// Round 8: the not-yet-available feature fields are rejected HERE,
// in the one validator every mutating POST runs (body and query),
// instead of per-route helpers that only some paths called:
// smart_stop_viewers>0, unlist_replay_after=1,
// use_youtube_api=1 and a filled yt_privacy
// used to be swallowed on stream create/edit/schedule, schedule
// edit/duplicate/resume/delete, playlist create and every other
// POST that never called the route-local helper, while the row
// stored 0/empty behind a success notice. Junk shapes already
// reject above (boolean/numeric/enum strict); 0/false/absent/empty
// stays allowed (the disabled UI controls send nothing). Only the
// safe actions that never call this validator (pause/stop/cancel/
// logout) may carry these fields. A filled `type` is likewise
// strict everywhere: it must equal the endpoint's own type
// (folder/asset type, or the playlist group's type via
// options.expectedType) and rejects outright on endpoints with no
// type context (type=video on POST /streams used to be swallowed;
// includeType used to disable the expected-type check entirely, so
// type=video rode along on a thumbnail group's pull-file).
// Fase 2: auto_youtube_event=1 is a real feature ONLY on the
// schedule create/edit forms that consume it
// (options.allowAutoYoutubeEvent, body only — a query-string copy
// still rejects). Posted anywhere else it rejects instead of being
// swallowed behind success, same as the unavailable fields.
// Out of scope here: pola cepat/subset fields (mode_video,
// mode_audio, subset_*) and free-text fields, which keep their
// existing scalar handling.

const {
  parseOptionalId, parseBooleanField, parseEnumField, parseIdList,
} = require('./inputUtils');
const { postedPlaylistRefs } = require('./playlistTypes');

// field -> [label, table, statusColumn|null, requiredStatus|null]
const ID_FIELDS = [
  ['video_id', 'Video', 'videos', null, null],
  ['audio_id', 'Audio overlay', 'audio_tracks', 'status', 'uploaded'],
  ['stream_id', 'Stream', 'streams', null, null],
  ['reuse_stream_id', 'Stream tersimpan', 'streams', null, null],
  ['image_id', 'Gambar', 'images', null, null],
  ['youtube_template', 'Template YouTube', 'youtube_templates', null, null],
  ['template_id', 'Template YouTube', 'youtube_templates', null, null],
  ['account_id', 'Channel YouTube', 'youtube_accounts', null, null],
  ['youtube_account_id', 'Channel YouTube', 'youtube_accounts', null, null],
];

const BOOLEAN_FIELDS = [
  ['shuffle', 'Pilihan shuffle'],
  ['loop_playlist', 'Pilihan loop playlist'],
  ['loop_video', 'Pilihan loop video'],
  ['re_encode', 'Pilihan re-encode'],
  ['start_now', 'Pilihan mulai sekarang'],
  ['schedule_enabled', 'Pilihan jadwal'],
  ['auto_youtube_event', 'Pilihan event otomatis YouTube'],
  ['is_ai_content', 'Pilihan konten AI'],
  ['is_ai_content_present', 'Penanda konten AI'],
  ['use_asset_rotation', 'Pilihan rotasi aset'],
  ['use_youtube_api', 'Pilihan API YouTube'],
  ['unlist_replay_after', 'Pilihan unlist replay'],
];

const YOUTUBE_CATEGORIES = [
  'People & Blogs', 'Music', 'Gaming', 'Entertainment',
  'Film & Animation', 'Autos & Vehicles', 'Pets & Animals', 'Sports',
  'Travel & Events', 'News & Politics', 'Howto & Style', 'Education',
  'Science & Technology', 'Nonprofits & Activism',
];

// field -> [label, whitelist]
const ENUM_FIELDS = [
  ['playlist_mode', 'Mode playlist', ['urut', 'acak', 'tanpa_loop']],
  ['platform', 'Platform', ['youtube', 'facebook', 'twitch', 'custom']],
  ['audio_mode', 'Mode audio', ['mix', 'replace', 'keep']],
  ['video_audio_source', 'Sumber suara video', ['mute', 'mix', 'keep']],
  ['asset_rotation_mode', 'Mode rotasi aset', ['sequential', 'random']],
  ['privacy', 'Privasi', ['public', 'unlisted', 'private']],
  ['yt_privacy', 'Privasi', ['public', 'unlisted', 'private']],
  ['youtube_category', 'Kategori YouTube', YOUTUBE_CATEGORIES],
  ['schedule_type', 'Tipe jadwal', ['once', 'daily', 'days']],
  ['mode_duration', 'Mode durasi', ['fixed', 'duration']],
  ['source_type', 'Sumber live', ['video', 'playlist']],
  ['preset', 'Preset encoder',
    ['ultrafast', 'superfast', 'veryfast', 'faster', 'fast', 'medium', 'slow']],
  // `type` is a playlist type on playlist forms and a folder type
  // on folders/create; on a typed asset endpoint it must equal
  // that endpoint's type (expectedType), and anywhere else a
  // filled value must still be one of the real types, never junk
  // swallowed behind success. includeType narrows this to
  // playlist types only.
  ['type', 'Tipe', ['video', 'muxing', 'title', 'thumbnail', 'audio', 'image']],
];

const PLAYLIST_TYPES = ['video', 'muxing', 'title', 'thumbnail'];

// Not-yet-available feature fields (disabled in the UI with a
// "Belum Tersedia" badge, never consumed by the scheduler/stream
// engine): an ACTIVE value posted anyway rejects honestly on
// every mutating POST, body or query, instead of being swallowed
// while nothing is stored/applied. 0/false/absent/empty is the
// form's "not requested" and stays allowed.
const UNAVAILABLE_BOOLEANS = [
  ['unlist_replay_after',
    'Fitur Unlist Replay setelah selesai belum tersedia. '
    + 'Tidak ada yang disimpan.'],
  ['use_youtube_api',
    'Fitur Buat siaran YouTube otomatis (pakai API) belum tersedia. '
    + 'Gunakan stream key manual. Tidak ada yang disimpan.'],
];
const UNAVAILABLE_BOOLEAN_FIELDS = new Set(
  UNAVAILABLE_BOOLEANS.map(([f]) => f));

// Id-list fields: every token strict (parseIdList — '1e3', null,
// nested arrays, empty comma segments are junk, never dropped).
// video_ids/audio_ids must also name real verified assets, even on
// paths where the list is not applied (settings + video_ids=99999
// used to save with a success notice). item_ids/ids must name real
// rows too, except on their own bulk endpoint (allowGhostLists),
// where a stale id is reported by that endpoint's honest count.
const LIST_FIELDS = [
  ['video_ids', 'Video', 'videos', "status IN ('ready', 'uploaded')"],
  ['audio_ids', 'Audio', 'audio_tracks', "status = 'uploaded'"],
  ['item_ids', 'Item', null, null],
  ['ids', 'Item', null, null],
];

// Numeric form fields: absent/empty keeps the caller's default, a
// filled value must be exactly in range — audio_volume=banana used
// to be stored as the 0.3 default, keyframe_interval=banana as 2,
// video_bitrate=banana as 4500k, all behind a success notice.
// Repeated/array/object values are junk, never scalar first-wins,
// and exponent/hex/sign text is not a form number.
const DECIMAL_RE = /^(?:\d+(?:\.\d+)?|\.\d+)$/;
const NUMERIC_FIELDS = [
  // field, label, kind, min, max
  ['audio_volume', 'Volume audio', 'decimal', 0, 10],
  ['duration_hours', 'Durasi (jam)', 'decimal', null, 168],
  ['keyframe_interval', 'Interval keyframe', 'integer', 1, 10],
  ['at_second', 'Waktu thumbnail', 'decimal', 0, 86400],
  // Smart Stop threshold (schedules form): not consumed by the
  // scheduler yet, but a filled junk value must reject, never be
  // swallowed behind success. Schedule create/edit/duplicate/
  // resume additionally reject a positive value as not-yet-available.
  ['smart_stop_viewers', 'Smart Stop (penonton)', 'integer', 0, 100000000],
];

function parseNumericField(v, kind, min, max) {
  if (v === undefined || v === null || v === '') return { value: undefined };
  let n;
  if (typeof v === 'number') {
    n = v;
  } else if (typeof v === 'string') {
    const s = v.trim();
    if (s === '') return { value: undefined };
    if (kind === 'integer' ? !/^\d+$/.test(s) : !DECIMAL_RE.test(s)) {
      return { error: true };
    }
    n = Number(s);
  } else {
    return { error: true };
  }
  if (!Number.isFinite(n)) return { error: true };
  if (kind === 'integer' && !Number.isInteger(n)) return { error: true };
  // duration_hours must be > 0 (min is exclusive there, flagged by
  // the caller passing min=null); other fields include their min.
  if (min === null ? n <= 0 : n < min) return { error: true };
  if (n > max) return { error: true };
  return { value: n };
}

// repeat_days: absent/empty means "no day selection" (daily/once
// forms post it empty); a filled value is comma-separated weekday
// digits 0-6, each at most once. '1,banana,7' used to be stored as
// "1" — the junk and out-of-range tokens silently dropped.
function parseRepeatDaysField(v) {
  if (v === undefined || v === null || v === '') return { value: undefined };
  if (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 6) {
    return { value: String(v) };
  }
  if (typeof v !== 'string') return { error: true };
  const s = v.trim();
  if (s === '') return { value: undefined };
  const tokens = s.split(',').map((t) => t.trim());
  const seen = new Set();
  for (const t of tokens) {
    if (!/^[0-6]$/.test(t) || seen.has(t)) return { error: true };
    seen.add(t);
  }
  return { value: tokens.join(',') };
}

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
function isRealYmd(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return false;
  const dt = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return dt.getUTCFullYear() === +m[1]
    && dt.getUTCMonth() === +m[2] - 1 && dt.getUTCDate() === +m[3];
}
function isRealLocalDateTime(s) {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(s);
  if (!m || !isRealYmd(m[1])) return false;
  return +m[2] <= 23 && +m[3] <= 59 && (m[4] === undefined || +m[4] <= 59);
}

// Schedule time/date fields: absent/empty is the form's "not set";
// a filled value must be a real HH:MM / YYYY-MM-DD / datetime-local
// value, even on paths that do not apply it (duplicate/delete).
const TIME_FIELDS = [
  ['daily_time_start', 'Jam mulai harian', (s) => TIME_RE.test(s)],
  ['daily_time_stop', 'Jam stop harian', (s) => TIME_RE.test(s)],
  ['date_range_start', 'Tanggal mulai jadwal', isRealYmd],
  ['date_range_end', 'Tanggal berakhir jadwal', isRealYmd],
  ['start_at', 'Waktu mulai', isRealLocalDateTime],
  ['stop_at', 'Waktu selesai', isRealLocalDateTime],
];

/**
 * Validate every known field present in `body` — and, when
 * options.req (or options.query) is given, every known field in the
 * POST query string too, so ?shuffle=banana / ?video_id=99999 posted
 * alongside a mutation is never swallowed either. Returns { error }
 * with a user-facing message, or { ids, booleans, enums, lists,
 * numbers } holding the parsed BODY values per present field.
 * options.includeType also validates the playlist `type` enum
 * (only meaningful on playlist endpoints, where `type` is the
 * playlist type; on typed asset endpoints a filled `type` must
 * equal options.folderType instead).
 * options.skip lists fields the caller validates itself with a
 * more specific message (e.g. pull-file's image_id file check).
 * Ownership of playlist/rotation references is mandatory: pass
 * options.req (session user + query), options.userId, or
 * options.accessiblePlaylist(id). A filled reference with no
 * ownership context, or naming another admin's group, rejects —
 * round 6 found bulk-delete audio + another admin's
 * title_playlist_id succeeding because the caller passed none.
 * options.expectedType: the one `type` value this endpoint
 * accepts (a playlist group's type); null rejects a filled
 * `type` (no type context); omitted derives from folderType, or
 * — with includeType and no group yet (playlist create) — allows
 * any playlist type.
 * options.folderType: 'video'|'audio'|'image' for asset endpoints
 * (a folder of another type rejects); omitted/null means the
 * endpoint has no folder and a filled folder_id rejects.
 * options.shapeOnly: validate field shape only, never touching
 * the DB for existence/status/type/ownership (login/setup — an
 * unauthenticated caller must not learn what rows exist).
 * options.allowGhostLists / options.allowGhostId: bulk/disconnect
 * endpoints whose own ids/item_ids/id may be stale and are reported
 * by their honest count; every other field still strict.
 */
const GHOST_ID_TABLES = [
  'videos', 'audio_tracks', 'images', 'playlists', 'playlist_items',
  'playlist_audio_items', 'playlist_title_items',
  'playlist_thumbnail_items', 'streams', 'schedules', 'stream_history',
  'folders', 'users', 'youtube_accounts', 'youtube_templates',
  'youtube_uploads',
];

function rowExistsSomewhere(db, id) {
  for (const table of GHOST_ID_TABLES) {
    try {
      if (db.prepare(`SELECT id FROM ${table} WHERE id IS CAST(? AS INTEGER)`).get(id)) {
        return true;
      }
    } catch (_) { /* table absent in a partial schema: keep looking */ }
  }
  return false;
}

// Real YouTube category ids (videoCategories.list): 999 is not one.
const YOUTUBE_CATEGORY_IDS = new Set([
  '1', '2', '10', '15', '17', '18', '19', '20', '21', '22', '23',
  '24', '25', '26', '27', '28', '29', '30', '31', '32', '33', '34',
  '35', '36', '37', '38', '39', '40', '41', '42', '43', '44',
]);

function validateOne(db, body, options, accessible) {
  const b = (body && typeof body === 'object' && !Array.isArray(body))
    ? body : {};
  const skip = new Set((options && options.skip) || []);
  const allowGhostLists = new Set((options && options.allowGhostLists) || []);
  const shapeOnly = !!(options && options.shapeOnly);
  const folderType = options && 'folderType' in options
    ? options.folderType : null;
  // A filled `type` must be the endpoint's own type: the folder/
  // asset type on typed asset endpoints, the playlist group's
  // type on playlist endpoints (options.expectedType — includeType
  // alone only narrows the whitelist to playlist types, for the
  // create endpoint where any of them may be chosen). An endpoint
  // with no type context (expectedType null: streams, schedules,
  // youtube, users, history, auth, ...) rejects a filled `type`
  // outright instead of swallowing type=video behind success.
  const expectedType = options && options.expectedType !== undefined
    ? options.expectedType
    : ((options && options.includeType)
      ? undefined
      : (typeof folderType === 'string' ? folderType : null));
  const ids = {};
  const booleans = {};
  const enums = {};

  const exactIdFields = new Set((options && options.exactIdFields) || []);
  for (const [field, label, table, statusCol, requiredStatus] of ID_FIELDS) {
    if (b[field] === undefined || skip.has(field)) continue;
    const parsed = parseOptionalId(b[field],
      { exact: exactIdFields.has(field) });
    if (parsed.error) {
      return { error: label + ' tidak valid: harus berupa id angka. '
        + 'Tidak ada yang disimpan.' };
    }
    ids[field] = parsed.id;
    if (!parsed.id || shapeOnly) continue;
    const idRows = db.prepare(
      `SELECT ${statusCol || 'id'} AS v FROM ${table} WHERE id IS CAST(? AS INTEGER)`
    ).all(parsed.id);
    if (idRows.length > 1) {
      return { error: label + ' ambigu (id duplikat). '
        + 'Perbaiki data manual. Tidak ada yang disimpan.' };
    }
    const row = idRows[0];
    if (!row) {
      return { error: label + ' tidak ditemukan. Pilih yang ada '
        + 'atau kosongkan pilihan itu. Tidak ada yang disimpan.' };
    }
    if (requiredStatus && row.v !== requiredStatus) {
      return { error: label + ' belum terverifikasi/error. Tunggu probe '
        + 'selesai atau pilih yang lain. Tidak ada yang disimpan.' };
    }
  }

  for (const [field, label] of BOOLEAN_FIELDS) {
    if (b[field] === undefined || skip.has(field)) continue;
    // An empty not-yet-available boolean is "not requested" (the
    // disabled control sends nothing; a form may send ''), never
    // an active request — same as smart_stop_viewers='' and
    // yt_privacy=''. Other booleans keep the strict shape.
    if ((UNAVAILABLE_BOOLEAN_FIELDS.has(field)
        || field === 'auto_youtube_event')
        && (b[field] === null
          || (typeof b[field] === 'string' && b[field].trim() === ''))) {
      booleans[field] = undefined;
      continue;
    }
    const parsed = parseBooleanField(b[field]);
    if (parsed.error) {
      return { error: label + ' tidak valid: harus 1/true atau 0/false. '
        + 'Tidak ada yang disimpan.' };
    }
    booleans[field] = parsed.value;
  }

  const enumSpecs = (options && options.includeType)
    ? [...ENUM_FIELDS.filter(([f]) => f !== 'type'),
       ['type', 'Tipe playlist', PLAYLIST_TYPES]]
    : ENUM_FIELDS;
  for (const [field, label, allowed] of enumSpecs) {
    if (b[field] === undefined || skip.has(field)) continue;
    const parsed = parseEnumField(b[field], allowed);
    if (parsed.error) {
      return { error: label + ' tidak valid. Tidak ada yang disimpan.' };
    }
    if (field === 'type' && parsed.value
        && expectedType !== undefined
        && parsed.value !== expectedType) {
      return { error: expectedType
        ? 'Tipe tidak valid di sini: harus ' + expectedType
          + '. Tidak ada yang disimpan.'
        : 'Tipe tidak berlaku di sini. Kosongkan pilihan tipe itu. '
          + 'Tidak ada yang disimpan.' };
    }
    enums[field] = parsed.value;
  }

  // Playlist/rotation references (playlist_id, title_/thumbnail_/
  // rotation_*_playlist_id): junk, ghost, wrong-type, or another
  // admin's group rejects the whole post, applied or not. The
  // ownership check is always wired (see validatePostedFields).
  const refs = postedPlaylistRefs(db, b, accessible, { shapeOnly });
  if (refs.error) return { error: refs.error };
  Object.assign(ids, refs.ids);

  // folder_id: empty/0/'null' is "unfiled" (assetGuard convention);
  // anything filled must be a digit id naming a real folder OF THE
  // ENDPOINT'S TYPE (options.folderType) — a video folder posted to
  // an audio endpoint used to ride along behind success, and a real
  // folder of any type rode along on endpoints with no folder at
  // all (folderType omitted now means null: no folder here).
  if (b.folder_id !== undefined && !skip.has('folder_id')) {
    const raw = b.folder_id;
    const blank = raw === null
      || (typeof raw === 'string'
        && (raw.trim() === '' || raw.trim().toLowerCase() === 'null'))
      || raw === 0 || raw === '0';
    if (!blank) {
      const parsed = parseOptionalId(raw);
      if (parsed.error || !parsed.id) {
        return { error: 'Folder tidak valid: harus berupa id angka. '
          + 'Tidak ada yang disimpan.' };
      }
      ids.folder_id = parsed.id;
      // No-folder endpoint: reject before any DB lookup, so the
      // answer is identical for a real and a ghost folder id
      // (login/setup must not become a folder-existence oracle).
      if (folderType === null) {
        return { error: 'Folder tidak berlaku di sini. Kosongkan '
          + 'pilihan folder itu. Tidak ada yang disimpan.' };
      }
      if (!shapeOnly) {
        const folder = db.prepare('SELECT id, type FROM folders WHERE id=?')
          .get(parsed.id);
        if (!folder) {
          return { error: 'Folder tidak ditemukan. Pilih folder yang ada '
            + 'atau kosongkan pilihan itu. Tidak ada yang disimpan.' };
        }
        if (folder.type !== folderType) {
          return { error: 'Folder itu bukan folder '
            + folderType + '. Pilih folder yang sesuai '
            + 'atau kosongkan pilihan itu. Tidak ada yang disimpan.' };
        }
      }
    } else {
      ids.folder_id = null;
    }
  }

  // A bare body `id` must be a real id shape AND name a real row
  // (somewhere): id=99999 posted alongside a settings save used to
  // be swallowed. Disconnect-style endpoints that treat a ghost id
  // idempotently pass allowGhostId.
  if (b.id !== undefined && !skip.has('id')) {
    const parsed = parseOptionalId(b.id,
      { exact: !!(options && options.exactBareId) });
    if (parsed.error) {
      return { error: 'Id tidak valid: harus berupa id angka. '
        + 'Tidak ada yang disimpan.' };
    }
    ids.id = parsed.id;
    if (parsed.id && !shapeOnly && !(options && options.allowGhostId)
        && !rowExistsSomewhere(db, parsed.id)) {
      return { error: 'Id tidak ditemukan. Tidak ada yang disimpan.' };
    }
  }

  const lists = {};
  for (const [field, label, table, status] of LIST_FIELDS) {
    if (b[field] === undefined || skip.has(field)) continue;
    const parsed = parseIdList(b[field]);
    if (parsed.error) {
      return { error: `Daftar ${label} tidak valid. Tidak ada yang disimpan.` };
    }
    lists[field] = parsed.ids;
    if (parsed.ids.length === 0 || shapeOnly) continue;
    if (table) {
      const placeholders = parsed.ids.map(() => '?').join(',');
      const existing = new Set(db.prepare(
        `SELECT id FROM ${table} WHERE id IN (${placeholders}) AND ${status}`
      ).all(...parsed.ids).map((r) => Number(r.id)));
      const missing = parsed.ids.filter((id) => !existing.has(id));
      if (missing.length > 0) {
        return { error: `${label} tidak ditemukan atau belum terverifikasi `
          + `(id: ${missing.join(', ')}). Tidak ada yang disimpan.` };
      }
    } else if (!allowGhostLists.has(field)) {
      // ids/item_ids outside their own bulk endpoint: every id must
      // name a real row somewhere — ids=99999 alongside a settings
      // save used to pass token-only and vanish.
      const missing = parsed.ids.filter((id) => !rowExistsSomewhere(db, id));
      if (missing.length > 0) {
        return { error: `${label} tidak ditemukan `
          + `(id: ${missing.join(', ')}). Tidak ada yang disimpan.` };
      }
    }
  }

  const numbers = {};
  for (const [field, label, kind, min, max] of NUMERIC_FIELDS) {
    if (b[field] === undefined || skip.has(field)) continue;
    const parsed = parseNumericField(b[field], kind, min, max);
    if (parsed.error) {
      return { error: label + ' tidak valid. Tidak ada yang disimpan.' };
    }
    numbers[field] = parsed.value;
  }
  // video_bitrate keeps its stored shape (e.g. 4500k / 12M) within a
  // sane range: 100k..50M. 999999M used to be stored verbatim.
  if (b.video_bitrate !== undefined && !skip.has('video_bitrate')) {
    const raw = b.video_bitrate;
    if (!(raw === null || raw === '')) {
      const m = typeof raw === 'string'
        ? /^(\d{1,6})([kM])$/.exec(raw.trim()) : null;
      const kbps = m ? Number(m[1]) * (m[2] === 'M' ? 1000 : 1) : 0;
      if (!m || kbps < 100 || kbps > 50000) {
        return { error: 'Bitrate video tidak valid (contoh: 4500k, '
          + 'maks 50M). Tidak ada yang disimpan.' };
      }
      numbers.video_bitrate = raw.trim();
    }
  }
  // YouTube category id: whitelist of real category ids only.
  if (b.category_id !== undefined && !skip.has('category_id')) {
    const raw = b.category_id;
    if (!(raw === null || raw === '')) {
      const s = typeof raw === 'number' ? String(raw)
        : typeof raw === 'string' ? raw.trim() : '';
      if (!YOUTUBE_CATEGORY_IDS.has(s)) {
        return { error: 'Kategori YouTube tidak valid. Tidak ada yang disimpan.' };
      }
      numbers.category_id = s;
    }
  }

  if (b.repeat_days !== undefined && !skip.has('repeat_days')) {
    const parsed = parseRepeatDaysField(b.repeat_days);
    if (parsed.error) {
      return { error: 'Pilihan hari live tidak valid: harus hari 0-6 '
        + 'tanpa pengulangan. Tidak ada yang disimpan.' };
    }
    numbers.repeat_days = parsed.value;
  }

  for (const [field, label, isValid] of TIME_FIELDS) {
    if (b[field] === undefined || skip.has(field)) continue;
    const raw = b[field];
    if (raw === null || raw === '') continue;
    if (typeof raw !== 'string' || !isValid(raw.trim())) {
      return { error: label + ' tidak valid. Tidak ada yang disimpan.' };
    }
  }

  // Not-yet-available features: an active value rejects on every
  // path that validates (all mutating POSTs, body and query —
  // delete included; only pause/stop/cancel/logout never call
  // this). Junk shapes already rejected above; 0/absent/empty
  // parsed to 0/undefined and passes.
  if (numbers.smart_stop_viewers > 0) {
    return { error: 'Fitur Smart Stop belum tersedia. Kosongkan/isi 0 '
      + 'Smart Stop-nya. Tidak ada yang disimpan.' };
  }
  for (const [field, message] of UNAVAILABLE_BOOLEANS) {
    if (booleans[field] === 1) return { error: message };
  }
  if (booleans.auto_youtube_event === 1
      && !(options && options.allowAutoYoutubeEvent)) {
    return { error: 'Event otomatis YouTube hanya bisa diaktifkan '
      + 'dari formulir jadwal (Buat Event Otomatis di YouTube). '
      + 'Tidak ada yang disimpan.' };
  }
  if (enums.yt_privacy) {
    return { error: 'Fitur privasi siaran YouTube otomatis belum '
      + 'tersedia. Gunakan stream key manual. Tidak ada yang disimpan.' };
  }

  return { ids, booleans, enums, lists, numbers };
}

function validatePostedFields(db, body, options) {
  const opts = options || {};
  // Mandatory ownership: explicit checker wins; else the session
  // user (options.req / options.userId) — legacy NULL-owner groups
  // stay shared, another admin's group rejects, and with no
  // ownership context at all a filled reference rejects (fail
  // closed) instead of silently skipping the check.
  let accessible = opts.accessiblePlaylist || null;
  if (!accessible) {
    const uid = opts.userId !== undefined && opts.userId !== null
      ? Number(opts.userId)
      : (opts.req && opts.req.session && opts.req.session.userId
        ? Number(opts.req.session.userId) : null);
    const hasContext = uid !== null && Number.isFinite(uid);
    accessible = (id) => {
      if (!hasContext) return false;
      const row = db.prepare('SELECT user_id FROM playlists WHERE id=?')
        .get(id);
      if (!row) return false;
      return row.user_id === null || row.user_id === undefined
        || Number(row.user_id) === uid;
    };
  }
  const checked = validateOne(db, body, opts, accessible);
  if (checked.error) return checked;
  // Known fields in the POST query string get the same strict
  // treatment (parsed values are the body's; query only errors).
  const query = opts.query !== undefined ? opts.query
    : (opts.req ? opts.req.query : undefined);
  if (query && typeof query === 'object' && !Array.isArray(query)
      && Object.keys(query).length > 0) {
    // Caller skips/ghost allowances cover the BODY field the caller
    // handles itself; a query-string copy is never handled, so it
    // gets no skip and no ghost allowance.
    const checkedQuery = validateOne(db, query,
      { ...opts, skip: [], allowGhostLists: [], allowGhostId: false,
        allowAutoYoutubeEvent: false },
      accessible);
    if (checkedQuery.error) return { error: checkedQuery.error };
  }
  return checked;
}

module.exports = {
  validatePostedFields, ID_FIELDS, BOOLEAN_FIELDS, ENUM_FIELDS,
  LIST_FIELDS, NUMERIC_FIELDS, parseNumericField, parseRepeatDaysField,
  YOUTUBE_CATEGORIES, PLAYLIST_TYPES, YOUTUBE_CATEGORY_IDS,
};
