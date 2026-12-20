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
// Playlist/rotation group ids are validated separately by
// playlistTypes.postedPlaylistRefs (type + ownership rules).
// Out of scope here: pola cepat/subset fields (mode_video,
// mode_audio, subset_*) and free-text fields, which keep their
// existing scalar handling.

const {
  parseOptionalId, parseBooleanField, parseEnumField,
} = require('./inputUtils');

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
];

const PLAYLIST_TYPES = ['video', 'muxing', 'title', 'thumbnail'];

/**
 * Validate every known field present in `body`. Returns { error }
 * with a user-facing message, or { ids, booleans, enums } holding
 * the parsed value per present field (ids null when empty,
 * booleans/enums undefined when absent/empty).
 * options.includeType also validates the playlist `type` enum
 * (only meaningful on playlist create/edit/settings).
 * options.skip lists fields the caller validates itself with a
 * more specific message (e.g. pull-file's image_id file check).
 */
function validatePostedFields(db, body, options) {
  const b = (body && typeof body === 'object' && !Array.isArray(body))
    ? body : {};
  const skip = new Set((options && options.skip) || []);
  const ids = {};
  const booleans = {};
  const enums = {};

  for (const [field, label, table, statusCol, requiredStatus] of ID_FIELDS) {
    if (b[field] === undefined || skip.has(field)) continue;
    const parsed = parseOptionalId(b[field]);
    if (parsed.error) {
      return { error: label + ' tidak valid: harus berupa id angka. '
        + 'Tidak ada yang disimpan.' };
    }
    ids[field] = parsed.id;
    if (!parsed.id) continue;
    const row = db.prepare(
      `SELECT ${statusCol || 'id'} AS v FROM ${table} WHERE id=?`
    ).get(parsed.id);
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
    const parsed = parseBooleanField(b[field]);
    if (parsed.error) {
      return { error: label + ' tidak valid: harus 1/true atau 0/false. '
        + 'Tidak ada yang disimpan.' };
    }
    booleans[field] = parsed.value;
  }

  const enumSpecs = (options && options.includeType)
    ? [...ENUM_FIELDS, ['type', 'Tipe playlist', PLAYLIST_TYPES]]
    : ENUM_FIELDS;
  for (const [field, label, allowed] of enumSpecs) {
    if (b[field] === undefined || skip.has(field)) continue;
    const parsed = parseEnumField(b[field], allowed);
    if (parsed.error) {
      return { error: label + ' tidak valid. Tidak ada yang disimpan.' };
    }
    enums[field] = parsed.value;
  }

  return { ids, booleans, enums };
}

module.exports = {
  validatePostedFields, ID_FIELDS, BOOLEAN_FIELDS, ENUM_FIELDS,
  YOUTUBE_CATEGORIES, PLAYLIST_TYPES,
};
