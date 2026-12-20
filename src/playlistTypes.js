'use strict';

// Playlist type rules shared by stream/schedule entry points.
//
// A stream's playlist_id must be a video/muxing playlist, its
// title_playlist_id a title group and its thumbnail_playlist_id a
// thumbnail group. Create/edit already enforce this; these helpers let
// the remaining paths (scheduler/manual start of a legacy row, schedule
// duplicate, rotation group fields) enforce the same rule instead of
// silently running with a mismatched combination.

const REF_TYPES = [
  ['playlist_id', ['video', 'muxing'], 'Playlist sumber harus playlist video/muxing'],
  ['title_playlist_id', ['title'], 'Grup judul harus grup bertipe judul'],
  ['thumbnail_playlist_id', ['thumbnail'], 'Grup thumbnail harus grup bertipe thumbnail'],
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

module.exports = { playlistRefError, REF_TYPES };
