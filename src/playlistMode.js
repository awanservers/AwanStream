// Per-stream playlist playback mode.
//
// The mode chosen when creating/editing a playlist stream (urut | acak |
// tanpa_loop) belongs to that stream, NOT to the shared playlist row:
// mutating playlists.shuffle/loop_playlist made one stream's choice
// silently change every other stream using the same playlist.
//
// Storage: streams.playlist_shuffle / streams.playlist_loop (0/1).
// NULL means "inherit the playlist's own shuffle/loop_playlist setting" —
// the behaviour streams created before these columns existed already had.

const PLAYLIST_MODES = {
  urut: { shuffle: 0, loop: 1 },
  acak: { shuffle: 1, loop: 1 },
  tanpa_loop: { shuffle: 0, loop: 0 },
};

// Returns { shuffle, loop } for a valid mode string, null when the field
// was not submitted (keep/inherit), and undefined for an invalid value.
function parsePlaylistMode(mode) {
  if (mode === undefined || mode === null || mode === '') return null;
  return PLAYLIST_MODES[String(mode).trim()];
}

// Effective { shuffle, loop } booleans for a stream row + its playlist row.
function effectivePlaylistMode(stream, playlist) {
  const pick = (streamVal, playlistVal) => {
    if (streamVal !== null && streamVal !== undefined) return !!streamVal;
    return !!playlistVal;
  };
  return {
    shuffle: pick(stream && stream.playlist_shuffle, playlist && playlist.shuffle),
    loop: pick(stream && stream.playlist_loop, playlist && playlist.loop_playlist),
  };
}

// Mode name for UI preselection, from the effective settings.
function playlistModeName(stream, playlist) {
  const eff = effectivePlaylistMode(stream, playlist);
  if (eff.shuffle) return 'acak';
  return eff.loop ? 'urut' : 'tanpa_loop';
}

module.exports = { PLAYLIST_MODES, parsePlaylistMode, effectivePlaylistMode, playlistModeName };
