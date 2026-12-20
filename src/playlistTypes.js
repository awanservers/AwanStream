'use strict';

// Playlist type rules shared by stream/schedule entry points.
//
// A stream's playlist_id must be a video/muxing playlist, its
// title_playlist_id a title group and its thumbnail_playlist_id a
// thumbnail group. Create/edit already enforce this; these helpers let
// the remaining paths (scheduler/manual start of a legacy row, schedule
// duplicate, rotation group fields) enforce the same rule instead of
// silently running with a mismatched combination.

const { parseOptionalId } = require('./inputUtils');

const REF_TYPES = [
  ['playlist_id', ['video', 'muxing'], 'Playlist sumber harus playlist video/muxing'],
  ['title_playlist_id', ['title'], 'Grup judul harus grup bertipe judul'],
  ['thumbnail_playlist_id', ['thumbnail'], 'Grup thumbnail harus grup bertipe thumbnail'],
];

// Every playlist reference a stream/schedule form can post, including
// the rotation groups (not stored/consumed yet, but a posted rotation
// id must still be a real group of the right type). `label` names the
// field in junk-id errors; `message` is the wrong-type/missing error.
const POSTED_REF_FIELDS = [
  { field: 'playlist_id', types: ['video', 'muxing'],
    label: 'Playlist sumber',
    message: 'Playlist sumber harus playlist video/muxing' },
  { field: 'title_playlist_id', types: ['title'],
    label: 'Grup judul',
    message: 'Grup judul harus grup bertipe judul' },
  { field: 'thumbnail_playlist_id', types: ['thumbnail'],
    label: 'Grup thumbnail',
    message: 'Grup thumbnail harus grup bertipe thumbnail' },
  { field: 'rotation_title_playlist_id', types: ['title'],
    label: 'Grup judul rotasi',
    message: 'Grup judul rotasi tidak ditemukan atau bukan grup judul' },
  { field: 'rotation_thumbnail_playlist_id', types: ['thumbnail'],
    label: 'Grup thumbnail rotasi',
    message: 'Grup thumbnail rotasi tidak ditemukan atau bukan grup thumbnail' },
];

// Error message when any present reference points at a playlist of the
// wrong type (or a playlist that no longer exists), else null.
// `refs` maps field name -> playlist id (null/undefined = not set).
function playlistRefError(db, refs) {
  for (const [field, types, message] of REF_TYPES) {
    const id = refs ? refs[field] : null;
    if (!id) continue;
    const row = db.prepare('SELECT type FROM playlists WHERE id=?').get(id);
    if (!row || !types.includes(row.type)) return message;
  }
  return null;
}

// Validate every playlist/rotation field actually posted in `body`.
// A field that is filled but not a valid numeric id (non-numeric,
// decimal, negative, zero, repeated/array, object) is an error, never
// silently dropped to null: dropping it on stream edit erased the
// stored group while reporting success, and dropping it on create
// silently lost the user's chosen group. Empty/absent stays allowed.
// A valid id must also exist, have the right type, and pass the
// caller's ownership check (`accessible(id)` when given).
// Returns { error } or { ids } with one entry per posted field name
// (null when empty/absent).
function postedPlaylistRefs(db, body, accessible, options) {
  const shapeOnly = !!(options && options.shapeOnly);
  const ids = {};
  for (const { field, types, label, message } of POSTED_REF_FIELDS) {
    const parsed = parseOptionalId(body ? body[field] : undefined);
    if (parsed.error) {
      return { error: label + ' tidak valid: harus berupa id angka. '
        + 'Perbaiki pilihan playlist-nya, tidak ada yang disimpan.' };
    }
    ids[field] = parsed.id;
    // Shape-only (login/setup): token shape is all an
    // unauthenticated caller may be judged on — existence, type,
    // and ownership answers would leak what groups exist.
    if (!parsed.id || shapeOnly) continue;
    const row = db.prepare('SELECT type FROM playlists WHERE id=?').get(parsed.id);
    if (!row || !types.includes(row.type)
        || (accessible && !accessible(parsed.id))) {
      return { error: message };
    }
  }
  return { ids };
}

module.exports = { playlistRefError, postedPlaylistRefs, REF_TYPES, POSTED_REF_FIELDS };
