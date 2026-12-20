const express = require('express');
const path = require('path');
const fs = require('fs');
const { db } = require('../db');
const streamManager = require('../streamManager');
const videoProbe = require('../videoProbe');
const mediaProbe = require('../mediaProbe');
const audioManager = require('../audioManager');
const { parseLocalToUTC, formatUTCToLocalInput, safeTz, isValidTz } = require('../timezone');
const {
  scalar, parseOptionalId, parseBooleanField, refererPath, guardNumericParams,
} = require('../inputUtils');
const { validatePostedFields } = require('../postedFields');
const { toClientStream } = require('../streamKeyMask');
const { encryptSecret, decryptSecret } = require('../secretBox');
const stopFailedMark = require('../stopFailedMark');
const { assertValidRtmpUrl, redactRtmpCredentials } = require('../rtmpUrl');
const { parsePlaylistMode, playlistModeName } = require('../playlistMode');
const { playlistRefError, postedPlaylistRefs } = require('../playlistTypes');
const {
  parseScheduleTime, scheduleTimeIso, compareScheduleRows,
} = require('../scheduleTime');
const {
  resolveRowIdentity, encodeRowToken, matchRowToken,
} = require('../rowIdentity');
const { parseExactId, normalizeRow } = require('../exactId');

// Round 21: "next schedule" per stream is chosen by parsed
// epoch (src/scheduleTime.js), never ORDER BY start_at text:
// 19:00+07:00 (=12Z) used to lose to 13Z and a space-format
// 23:00 beat T10:00Z, so the Scheduled label and the Edit
// Stream prefill showed a schedule that was not next.
// Matching is exact-id (int64 stream_id never Number()-rounded
// onto another stream); duplicate stream rows sharing an id
// share its schedules, as the old subquery did. An unreadable
// start is never picked/normalised: with no valid candidate
// the stream is flagged next_schedule_invalid so the label
// and prefill say so instead of pretending unscheduled
// (which would delete the row on an unrelated stream edit).
function scheduleCandidatesByStream(statuses) {
  const identity = resolveRowIdentity(db, 'schedules');
  const marks = statuses.map(() => '?').join(',');
  // Round 22: every candidate carries its PHYSICAL identity
  // (rowid/PK/id-unique) and all columns, so prefill, save and
  // uncheck can pin the exact row shown even when ids repeat,
  // are NULL, or exceed 2^53 — WHERE id IS ? hit every twin.
  const rows = db.prepare(
    'SELECT ' + (identity ? identity.selectSql() + ', ' : '')
    + '* FROM schedules WHERE status IN (' + marks + ')')
    .safeIntegers(true).all(...statuses).map(normalizeRow);
  const byStream = new Map();
  for (const row of rows) {
    const key = parseExactId(row.stream_id);
    if (key === null) continue;
    const k = key.toString();
    if (!byStream.has(k)) byStream.set(k, []);
    byStream.get(k).push(row);
  }
  return { byStream, identity };
}
// Deterministic target among candidates: epoch order, then
// physical row key, so duplicate-id twins with identical
// times never swap between GET prefill and POST save.
function pickScheduleTarget(candidates, identity) {
  if (!candidates.length) return null;
  const sorted = [...candidates].sort((a, b) => compareScheduleRows(a, b)
    || String(identity ? identity.rowKey(a) : '')
      .localeCompare(String(identity ? identity.rowKey(b) : '')));
  return sorted.find(
    (r) => parseScheduleTime(r.start_at) !== null) || sorted[0];
}
function attachNextSchedules(streams, statuses) {
  const { byStream, identity } = scheduleCandidatesByStream(statuses);
  for (const stream of streams) {
    // Canonical instants for labels/timers: legacy space/
    // offset started_at must not be re-parsed server-local
    // by the view or client timer; unreadable becomes null.
    if ('started_at' in stream) {
      stream.started_at = scheduleTimeIso(stream.started_at);
    }
    if ('stopped_at' in stream) {
      stream.stopped_at = scheduleTimeIso(stream.stopped_at);
    }
    const key = parseExactId(stream.id);
    const candidates = key === null
      ? [] : (byStream.get(key.toString()) || []);
    const target = pickScheduleTarget(candidates, identity);
    const next = target
      && parseScheduleTime(target.start_at) !== null ? target : null;
    stream.next_start_at = next ? scheduleTimeIso(next.start_at) : null;
    stream.next_stop_at = next ? scheduleTimeIso(next.stop_at) : null;
    // Honest prefill flags for the exact target row: garbage
    // start/stop render blank in the form, never as "no
    // schedule" (which would delete/convert it on save).
    stream.next_start_invalid = Boolean(target
      && parseScheduleTime(target.start_at) === null);
    stream.next_stop_invalid = Boolean(target && target.stop_at != null
      && parseScheduleTime(target.stop_at) === null);
    stream.next_schedule_invalid = !next && candidates.length > 0;
    stream.next_schedule_id = next ? next.id : null;
    stream.next_schedule_type = target
      ? (target.schedule_type || 'once') : null;
    stream.next_schedule_token = target
      ? encodeRowToken(identity, target, { tz: safeTz(process.env.TZ) }) : '';
  }
  return streams;
}
function sortStreamsByCreatedDesc(streams) {
  streams.sort((a, b) => {
    const am = parseScheduleTime(a.created_at);
    const bm = parseScheduleTime(b.created_at);
    if (am === null && bm === null) return 0;
    if (am === null) return 1;
    if (bm === null) return -1;
    return bm - am;
  });
  return streams;
}
// The pending row the Edit Stream schedule tab represents:
// the same epoch-next row the prefill showed, or (only
// unreadable rows) the deterministic first unreadable row so
// entering valid times repairs it and unchecking deletes
// exactly it — never an arbitrary .get() row, never all rows.
function pendingScheduleCandidates(streamId) {
  const key = parseExactId(streamId);
  if (key === null) return { candidates: [], identity: null };
  const { byStream, identity } = scheduleCandidatesByStream(['pending']);
  return { candidates: byStream.get(key.toString()) || [], identity };
}

const youtubeManager = require('../youtubeManager');
const { tzLabel } = require('../timezone');
const router = express.Router();

// Path ids are digit-only: /streams/1e3/delete must not delete
// stream 1000 via Number()/SQLite affinity. Junk ids are
// "tidak ditemukan" before any handler runs.
guardNumericParams(router, ['id'], {
  back: (req) => refererPath(req, '/streams/single'),
  label: 'Stream',
});
const uploadDir = path.join(__dirname, '..', '..', 'public', 'uploads');

// Not-yet-available feature fields (use_youtube_api, yt_privacy,
// smart_stop_viewers, unlist_replay_after, auto_youtube_event)
// reject in validatePostedFields on every mutating POST here —
// create, edit, start, schedule, delete — body and query alike.

const PRESETS = {
  youtube:  { label: 'YouTube',  url: 'rtmps://a.rtmps.youtube.com/live2' },
  facebook: { label: 'Facebook', url: 'rtmps://live-api-s.facebook.com:443/rtmp' },
  twitch:   { label: 'Twitch',   url: 'rtmps://live.twitch.tv/app' },
  custom:   { label: 'Custom',   url: '' },
};


// Playlist row when `id` exists, is accessible (legacy NULL owner =
// shared), and has one of `types`;
// null when no id was given; false when the id is unusable. A title or
// thumbnail playlist must never be attachable as the stream source (and
// vice versa) just because its id was posted directly.
function playlistOfType(req, id, types) {
  if (!id) return null;
  const row = db.prepare('SELECT * FROM playlists WHERE id=?').get(id);
  if (!row || !types.includes(row.type)) return false;
  const uid = req.session && req.session.userId ? Number(req.session.userId) : null;
  if (row.user_id !== null && row.user_id !== undefined && uid !== null && Number(row.user_id) !== uid) {
    return false;
  }
  return row;
}


// Validate every playlist/rotation field posted with a stream form:
// filled-but-junk ids (non-numeric, decimal, negative, repeated/array,
// object) are rejected before any DB write instead of being dropped
// to null — on edit that drop silently erased the stored group while
// reporting success. Valid ids must exist, have the right type, and
// be accessible to this admin. Empty/absent stays allowed (that is
// how a group is deliberately cleared). Rotation groups are not
// consumed/stored yet (separate phase) but are validated the same.
function postedRefs(req) {
  return postedPlaylistRefs(db, req.body || {}, (id) => (
    playlistOfType(req, id, ['video', 'muxing', 'title', 'thumbnail']) !== false
  ));
}

// Same strict rule for the other id fields on these forms: a filled
// video_id/audio_id/reuse_stream_id that is not a numeric id must not
// silently fall back to "no video / no overlay / no reused key".
// Returns { id } (null when empty) or { error: message }.
function strictIdField(body, field, label) {
  const parsed = parseOptionalId(body ? body[field] : undefined);
  if (parsed.error) {
    return { error: label + ' tidak valid: harus berupa id angka. '
      + 'Tidak ada yang disimpan.' };
  }
  return { id: parsed.id };
}

// A posted/stored audio_id must point at a real, verified track
// before anything is written: a ghost id (99999) used to be stored
// with a success notice and only failed at start time. Same rule
// the schedule new-stream branch already applied. Returns an error
// message or null; `suffix` lets stored-row paths say what to do.
function audioRefError(audioId, suffix) {
  if (!audioId) return null;
  const tail = suffix || ' Tidak ada yang disimpan.';
  const track = db.prepare('SELECT status FROM audio_tracks WHERE id=?').get(audioId);
  if (!track) {
    return 'Audio overlay tidak ditemukan. Pilih track audio yang ada '
      + 'atau kosongkan pilihan audio.' + tail;
  }
  if (track.status !== 'uploaded') {
    return 'Audio overlay belum terverifikasi/error. Tunggu probe '
      + 'selesai atau pilih track lain.' + tail;
  }
  return null;
}

// Strict boolean field (loop_video, re_encode, start_now): only
// 1/true/0/false/absent. Junk truthy text ('banana', 'false') must
// never be coerced to 1, and junk must not silently become 0 either.
// Returns { value } (1, 0, or undefined when absent) or { error }.
function boolField(body, field, label) {
  const parsed = parseBooleanField(body ? body[field] : undefined);
  if (parsed.error) {
    return { error: label + ' tidak valid: harus 1/true atau 0/false. '
      + 'Tidak ada yang disimpan.' };
  }
  return { value: parsed.value };
}


// Validate codec (interactive priority + timeout) then RE-READ the
// stream/video rows: the await is a window where the stream may have
// been edited, deleted, or its audio queued for normalize. Starting
// from the stale capture could push the wrong video/key or race the
// normalize swap, so any relevant change re-validates the fresh row
// (bounded), and startStream's own normalize guard is the last check.
async function validateStreamForStart(streamId) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const stream = db.prepare('SELECT * FROM streams WHERE id=?').get(streamId);
    if (!stream) throw new Error('Stream not found');
    const video = db.prepare('SELECT * FROM videos WHERE id=?').get(stream.video_id);
    if (!video) throw new Error('Video missing');
    if (video.status === 'unverified' || video.status === 'error') {
      throw new Error('Video belum terverifikasi/error. Tunggu probe ulang selesai, baru start stream.');
    }
    if (stream.audio_id) {
      const track = audioManager.get(stream.audio_id);
      if (!track || track.status === 'unverified' || track.status === 'error') {
        throw new Error('Audio overlay belum terverifikasi/error. Tunggu probe ulang selesai, baru start stream.');
      }
    }
    if (stream.re_encode) return { stream, video };
    const check = await videoProbe.validateCodecAsync(
      path.join(uploadDir, video.filename), mediaProbe.INTERACTIVE);
    if (!check.ok) throw new Error(check.issues.join(' '));
    const fresh = db.prepare('SELECT * FROM streams WHERE id=?').get(streamId);
    if (!fresh) throw new Error('Stream not found');
    const unchanged = fresh.video_id === stream.video_id
      && fresh.playlist_id === stream.playlist_id
      && fresh.audio_id === stream.audio_id
      && fresh.re_encode === stream.re_encode
      && fresh.rtmp_url === stream.rtmp_url
      && fresh.stream_key === stream.stream_key;
    if (unchanged) {
      const freshVideo = db.prepare('SELECT * FROM videos WHERE id=?').get(fresh.video_id);
      if (!freshVideo) throw new Error('Video missing');
      // Fresh asset status, not the pre-await capture: the video/audio
      // may have been demoted to unverified/error (re-probe, delete
      // race) while codec validation waited in the probe queue.
      // Starting anyway would stream an unchecked/broken file.
      if (freshVideo.status === 'unverified' || freshVideo.status === 'error') {
        throw new Error('Video belum terverifikasi/error. Tunggu probe ulang selesai, baru start stream.');
      }
      if (fresh.audio_id) {
        const freshTrack = audioManager.get(fresh.audio_id);
        if (!freshTrack || freshTrack.status === 'unverified'
          || freshTrack.status === 'error') {
          throw new Error('Audio overlay belum terverifikasi/error. Tunggu probe ulang selesai, baru start stream.');
        }
      }
      // Filename changed during the await (honest-extension rename,
      // normalize swap): the codec check ran on the old file, so loop
      // and validate the file that will actually be streamed.
      if (freshVideo.filename !== video.filename) continue;
      return { stream: fresh, video: freshVideo };
    }
    // Changed during validation: loop and validate the fresh row.
  }
  throw new Error('Stream berubah saat validasi codec. Coba start lagi.');
}

function startValidatedStream(stream, video) {
  const audioPath = stream.audio_id
    ? audioManager.getFilePath(stream.audio_id) : null;
  streamManager.startStream(stream, path.join(uploadDir, video.filename), audioPath);
}


function appTz() { return safeTz(process.env.TZ); }
// Round 23 minor: forms carry the timezone they were rendered
// in (schedule_tz). A stale form submitted after a TZ change +
// restart must reload instead of reinterpreting its wall times
// in the new zone. Absent field = legacy post, allowed.
function scheduleTzError(body) {
  if (!body || body.schedule_tz === undefined) return null;
  const tz = body.schedule_tz;
  if (typeof tz !== 'string' || !isValidTz(tz) || tz !== appTz()) {
    return 'Zona waktu aplikasi berubah sejak halaman ini dimuat. '
      + 'Muat ulang halaman lalu coba lagi. Tidak ada yang disimpan.';
  }
  return null;
}

// Round 22: decide what an Edit Stream save does to the
// pending schedule BEFORE any write, comparing the posted
// fields against the PREFILL representation (minute precision
// in app TZ; garbage start/stop and NULL stop all prefill
// blank). An unrelated edit reposting that prefill is
// "unchanged": the row is not touched at all, so a recurring
// schedule stays recurring, legacy seconds/fraction/offset
// shapes keep their exact epoch, and a garbage stop is never
// silently rewritten to NULL/unbounded. Only a field the user
// actually changed (or an exact-epoch repost) counts as an
// explicit new once-schedule, as the form note states.
// Returns { action: 'none'|'unchanged'|'insert'|'update'|
// 'delete', pending, identity, schedule } or { error }.
function planScheduleEdit(streamId, body) {
  const enabledField = parseBooleanField(
    body ? body.schedule_enabled : undefined);
  if (enabledField.error) {
    return { error: 'Pilihan jadwal tidak valid: harus 1/true '
      + 'atau 0/false. Tidak ada yang disimpan.' };
  }
  const tokenRaw = body ? body.schedule_token : undefined;
  if (tokenRaw !== undefined && tokenRaw !== null
    && typeof tokenRaw !== 'string') {
    return { error: 'Penanda jadwal tidak valid. Muat ulang '
      + 'halaman lalu coba lagi. Tidak ada yang disimpan.' };
  }
  const tzError = scheduleTzError(body);
  if (tzError) return { error: tzError };
  const token = typeof tokenRaw === 'string' ? tokenRaw.trim() : '';
  const { candidates, identity } = pendingScheduleCandidates(streamId);
  let pending = null;
  if (token) {
    // The form saw a specific physical row; act on that row
    // only, and only if it is still pending and unchanged.
    const matched = matchRowToken(identity, candidates, token,
      { tz: appTz() });
    if (!matched.row) {
      return { error: 'Jadwal yang ditampilkan sudah berubah '
        + 'atau tidak ada lagi. Muat ulang halaman untuk melihat '
        + 'jadwal terbaru. Tidak ada yang disimpan.' };
    }
    pending = matched.row;
  } else if (tokenRaw !== undefined) {
    // Round 23 Mayor A: the field is PRESENT but empty — the
    // form saw NO pending schedule. That is not the legacy
    // no-token post: if a pending schedule appeared since GET,
    // this stale form must not delete it (unchecked) or convert
    // it (checked with times). Fail honestly for a reload,
    // stream rename included, so nothing half-applies.
    if (candidates.length > 0) {
      return { error: 'Jadwal baru muncul untuk stream ini sejak '
        + 'halaman dimuat, jadi formulir ini sudah basi. Muat ulang '
        + 'halaman untuk melihat jadwal terbaru. '
        + 'Tidak ada yang disimpan.' };
    }
    pending = null;
  } else {
    // Legacy post without the field: epoch-next target as before.
    pending = pickScheduleTarget(candidates, identity);
  }
  const ambiguous = () => ({ error: 'Jadwal ini tidak bisa '
    + 'diidentifikasi sebagai satu baris pasti (id ganda/tidak '
    + 'ada), jadi tidak diubah/dihapus agar jadwal lain tidak '
    + 'ikut kena. Perbaiki lewat halaman Jadwal. '
    + 'Tidak ada yang disimpan.' });
  const canMutate = () => Boolean(identity && pending
    && identity.hasValues(pending) && identity.isUnique(db, pending));
  // Round 24 mayor: a pending row carrying the stop-failed
  // mark whose stream is not proven stopped must not be
  // deleted/converted from Edit Stream either — the mark
  // would vanish while RTMP may still push. Unchanged saves
  // stay untouched; explicit schedule changes go through
  // the Jadwal page retry-stop first.
  const markedLive = () => {
    if (!pending || typeof pending.last_error !== 'string'
      || !pending.last_error.startsWith('Stream gagal dihentikan')) {
      return false;
    }
    const exact = parseExactId(pending.stream_id);
    const safe = exact !== null
      && exact <= BigInt(Number.MAX_SAFE_INTEGER)
      && exact >= BigInt(Number.MIN_SAFE_INTEGER);
    if (!safe) return true;
    if (streamManager.isRunning(Number(exact))) return true;
    try {
      return db.prepare('SELECT status FROM streams WHERE id IS ?')
        .all(exact).some((r) => r.status === 'running');
    } catch (_) { return true; }
  };
  const markedError = () => ({ error: 'Jadwal stream ini '
    + 'masih punya tanda stream gagal dihentikan dan stream '
    + 'mungkin masih live. Gunakan tombol Coba Hentikan Lagi '
    + 'di halaman Jadwal, atau hentikan manual di Sesi Aktif, '
    + 'baru ubah/hapus jadwalnya dari sini. '
    + 'Tidak ada yang disimpan.' });

  if (enabledField.value !== 1) {
    if (!pending) return { action: 'none' };
    if (!canMutate()) return ambiguous();
    if (markedLive()) return markedError();
    return { action: 'delete', pending, identity };
  }
  const postedStart = scalar(body.start_at).trim();
  const postedStop = scalar(body.stop_at).trim();
  if (pending) {
    const tz = appTz();
    const prefill = (v) => (parseScheduleTime(v) === null
      ? '' : formatUTCToLocalInput(v, tz));
    const sameField = (posted, stored) => {
      if (posted === prefill(stored)) return true;
      // Exact-epoch repost (seconds/fraction typed via API)
      // is also unchanged, never a rewrite.
      const postedMs = posted
        ? parseScheduleTime(parseLocalToUTC(posted, tz)) : null;
      return postedMs !== null
        && postedMs === parseScheduleTime(stored);
    };
    if (sameField(postedStart, pending.start_at)
      && sameField(postedStop, pending.stop_at)) {
      return { action: 'unchanged', pending, identity };
    }
  }
  const schedule = parseScheduleInput(body);
  if (schedule.error) {
    return { error: decodeURIComponent(
      schedule.error.replace(/\+/g, ' ')) };
  }
  if (!pending) return { action: 'insert', schedule };
  if (!canMutate()) return ambiguous();
  if (markedLive()) return markedError();
  return { action: 'update', pending, identity, schedule };
}

function parseScheduleInput(body) {
  const enabledField = parseBooleanField(body ? body.schedule_enabled : undefined);
  if (enabledField.error) {
    return { enabled: true, error: 'Pilihan+jadwal+tidak+valid:+harus+1/true+atau+0/false' };
  }
  if (enabledField.value !== 1) {
    return { enabled: false };
  }

  const { start_at, stop_at } = body;
  if (!start_at) {
    return { enabled: true, error: 'Start+time+is+required+when+scheduling' };
  }

  const tz = appTz();
  const startIso = parseLocalToUTC(start_at, tz);
  if (!startIso) {
    return { enabled: true, error: 'Invalid+start+time' };
  }

  const stopIso = stop_at ? parseLocalToUTC(stop_at, tz) : null;
  if (stopIso && stopIso <= startIso) {
    return { enabled: true, error: 'Stop+time+must+be+after+start+time' };
  }

  return { enabled: true, startIso, stopIso };
}

function insertSchedule(streamId, schedule) {
  if (!schedule || !schedule.enabled) return false;
  db.prepare(`INSERT INTO schedules (stream_id, start_at, stop_at, status, schedule_type)
    VALUES (?, ?, ?, 'pending', 'once')`).run(streamId, schedule.startIso, schedule.stopIso);
  return true;
}

// Round 25 mayor: a marked schedule (stop failed, stream not
// proven stopped) for the same stream or the same RTMP
// url+key blocks every path here that could push again —
// create with schedule/start_now, manual start,
// /:id/schedule insert, Edit Stream schedule insert/update
// (or retargeting a pending schedule onto the marked key).
// Same wording as schedule resume; nothing is inserted or
// started. A proven-stopped mark does not block. A failed
// check refuses instead of proceeding blind.
function markedLiveCandidate(candidate, exclude) {
  try {
    return !!stopFailedMark.markedLiveConflict(
      db, streamManager, candidate, exclude);
  } catch (e) {
    console.error('[streams] marked-live check failed:', e.message);
    return true;
  }
}
const markedLiveError = (tail) => encodeURIComponent(
  stopFailedMark.markedLiveMessage(tail));

router.get('/', (req, res) => {
  const activeStreams = db.prepare(`
    SELECT s.*, 
           v.title AS video_title, 
           v.thumbnail AS video_thumbnail,
           p.name AS playlist_name,
           p.shuffle AS pl_shuffle,
           p.loop_playlist AS pl_loop_playlist,
           at.title AS audio_title,
           tp.name AS title_playlist_name,
           thp.name AS thumbnail_playlist_name
    FROM streams s
    LEFT JOIN videos v ON v.id = s.video_id
    LEFT JOIN playlists p ON p.id = s.playlist_id
    LEFT JOIN playlists tp ON tp.id = s.title_playlist_id
    LEFT JOIN playlists thp ON thp.id = s.thumbnail_playlist_id
    LEFT JOIN audio_tracks at ON at.id = s.audio_id
    WHERE s.status = 'running'
  `).safeIntegers(true).all().map((r) => toClientStream(normalizeRow(r)));
  // Epoch order, not lexicographic started_at/created_at text.
  const epochDesc = (v) => parseScheduleTime(v);
  const cmpDesc = (x, y) => (x === null && y === null ? 0
    : x === null ? 1 : y === null ? -1 : y - x);
  activeStreams.sort((a, b) => cmpDesc(epochDesc(a.started_at),
    epochDesc(b.started_at))
    || cmpDesc(epochDesc(a.created_at), epochDesc(b.created_at)));
  attachNextSchedules(activeStreams, ['pending', 'started']);

  const allStreams = db.prepare(`
    SELECT s.id, s.name, s.status, s.platform, s.stream_key, s.rtmp_url,
           s.video_id, s.playlist_id,
           v.title AS video_title, p.name AS playlist_name
    FROM streams s
    LEFT JOIN videos v ON v.id = s.video_id
    LEFT JOIN playlists p ON p.id = s.playlist_id
    ORDER BY s.name ASC
  `).all().map(toClientStream);

  const userId = req.session && req.session.userId ? Number(req.session.userId) : null;
  const userClause = userId !== null ? 'AND (p.user_id IS NULL OR p.user_id = ?)' : '';
  const userParams = userId !== null ? [userId] : [];

  const videos = db.prepare("SELECT id, title, thumbnail, status FROM videos WHERE status='ready' ORDER BY title").all();
  const playlists = db.prepare(`
    SELECT p.*,
      (SELECT COUNT(*) FROM playlist_items pi WHERE pi.playlist_id=p.id) AS item_count,
      (SELECT COUNT(*) FROM playlist_audio_items pai WHERE pai.playlist_id=p.id) AS audio_count
    FROM playlists p 
    WHERE p.type IN ('video', 'muxing') ${userClause}
    ORDER BY p.name
  `).all(...userParams);
  const audioFiles = audioManager.listReady();
  const titlePlaylists = db.prepare(`SELECT id, name FROM playlists p WHERE p.type = 'title' ${userClause} ORDER BY p.name ASC`).all(...userParams);
  const thumbnailPlaylists = db.prepare(`SELECT id, name FROM playlists p WHERE p.type = 'thumbnail' ${userClause} ORDER BY p.name ASC`).all(...userParams);

  const youtubeAccount = youtubeManager.getAccount();
  const youtubeConnected = !!youtubeAccount;

  res.render('streams', {
    activeStreams,
    allStreams,
    videos,
    playlists,
    audioFiles,
    presets: PRESETS,
    titlePlaylists,
    thumbnailPlaylists,
    youtubeAccount,
    youtubeConnected,
    activeTab: 'active',
    tzLabel: tzLabel(process.env.TZ), appTz: appTz(),
    error: req.query.error || null,
    notice: req.query.notice || null,
  });
});

router.get('/single', (req, res) => {
  const streams = db.prepare(`
    SELECT s.*, v.title AS video_title, at.title AS audio_title
    FROM streams s
    LEFT JOIN videos v ON v.id = s.video_id
    LEFT JOIN audio_tracks at ON at.id = s.audio_id
    WHERE s.playlist_id IS NULL
  `).safeIntegers(true).all().map((r) => toClientStream(normalizeRow(r)));
  sortStreamsByCreatedDesc(streams);
  attachNextSchedules(streams, ['pending']);
  const videos = db.prepare("SELECT id, title, thumbnail FROM videos WHERE status='ready' ORDER BY title").all();
  const audioFiles = audioManager.listReady();
  const uid = req.session && req.session.userId ? Number(req.session.userId) : null;
  const titlePlaylists = db.prepare("SELECT id, name FROM playlists WHERE type = 'title' AND (user_id IS NULL OR user_id = ?) ORDER BY name ASC").all(uid);
  const thumbnailPlaylists = db.prepare("SELECT id, name FROM playlists WHERE type = 'thumbnail' AND (user_id IS NULL OR user_id = ?) ORDER BY name ASC").all(uid);
  res.render('streams-single', {
    streams, videos, audioFiles, presets: PRESETS,
    titlePlaylists, thumbnailPlaylists,
    tzLabel: tzLabel(process.env.TZ), appTz: appTz(),
    error: req.query.error || null,
    notice: req.query.notice || null,
  });
});

router.get('/playlist', (req, res) => {
  const streams = db.prepare(`
    SELECT s.*, v.title AS video_title, p.name AS playlist_name, at.title AS audio_title,
           p.shuffle AS pl_shuffle, p.loop_playlist AS pl_loop_playlist
    FROM streams s
    LEFT JOIN videos v ON v.id = s.video_id
    LEFT JOIN playlists p ON p.id = s.playlist_id
    LEFT JOIN audio_tracks at ON at.id = s.audio_id
    WHERE s.playlist_id IS NOT NULL
  `).safeIntegers(true).all().map((r) => normalizeRow(r)).map((s) => ({
    ...toClientStream(s),
    // Effective per-stream mode (own columns, else playlist defaults) so
    // the edit form preselects what will actually play.
    playlist_mode: playlistModeName(s, { shuffle: s.pl_shuffle, loop_playlist: s.pl_loop_playlist }),
  }));
  sortStreamsByCreatedDesc(streams);
  attachNextSchedules(streams, ['pending']);
  const playlists = db.prepare(`
    SELECT p.*, (SELECT COUNT(*) FROM playlist_items pi WHERE pi.playlist_id=p.id) AS item_count
    FROM playlists p 
    WHERE p.type IN ('video', 'muxing')
    ORDER BY p.name
  `).all();
  const audioFiles = audioManager.listReady();
  const uid = req.session && req.session.userId ? Number(req.session.userId) : null;
  const titlePlaylists = db.prepare("SELECT id, name FROM playlists WHERE type = 'title' AND (user_id IS NULL OR user_id = ?) ORDER BY name ASC").all(uid);
  const thumbnailPlaylists = db.prepare("SELECT id, name FROM playlists WHERE type = 'thumbnail' AND (user_id IS NULL OR user_id = ?) ORDER BY name ASC").all(uid);
  res.render('streams-playlist', {
    streams, playlists, audioFiles, presets: PRESETS,
    titlePlaylists, thumbnailPlaylists,
    tzLabel: tzLabel(process.env.TZ), appTz: appTz(),
    error: req.query.error || null,
    notice: req.query.notice || null,
  });
});

router.post('/', (req, res) => {
  const { name, video_id, playlist_id, playlist_mode, title_playlist_id, thumbnail_playlist_id, channel_name, category,
          platform, rtmp_url, stream_key, loop_video,
          re_encode, video_bitrate, keyframe_interval, preset, audio_id, audio_volume, audio_mode, start_now } = req.body;
  // Repeated field names arrive as arrays; normalise strings to scalars
  // so .trim() below can never 500 on a duplicated form field.
  const nameS = scalar(name); const rtmpUrlS = scalar(rtmp_url);
  // Every known field strict (ghost video/audio/reuse ids, shuffle/
  // loop_playlist/start_now booleans, playlist_mode/platform/
  // audio_mode/preset enums): junk is rejected, never first-wins
  // or dropped behind a success notice.
  const posted = validatePostedFields(db, req.body, { req });
  const platformS = (posted.enums && posted.enums.platform) || '';
  const startNowField = boolField(req.body, 'start_now', 'Pilihan mulai sekarang');
  const loopField = boolField(req.body, 'loop_video', 'Pilihan loop video');
  const reEncodeField = boolField(req.body, 're_encode', 'Pilihan re-encode');
  const boolError = startNowField.error || loopField.error || reEncodeField.error;
  const startNow = startNowField.value === 1;
  const back = startNow ? '/streams' : (playlist_id ? '/streams/playlist' : '/streams/single');
  if (boolError) {
    return res.redirect(back + '?error=' + encodeURIComponent(boolError));
  }
  if (posted.error) {
    return res.redirect(back + '?error=' + encodeURIComponent(posted.error));
  }
  const createTzError = scheduleTzError(req.body);
  if (createTzError) {
    return res.redirect(back + '?error=' + encodeURIComponent(createTzError));
  }

  // Playlist/rotation (and video/audio/reuse) ids: filled-but-junk is
  // rejected up front, before any DB write, never dropped to null.
  const refs = postedRefs(req);
  if (refs.error) {
    return res.redirect(back + '?error=' + encodeURIComponent(refs.error));
  }
  const videoField = strictIdField(req.body, 'video_id', 'Video');
  const audioField = strictIdField(req.body, 'audio_id', 'Audio overlay');
  const reuseField = strictIdField(req.body, 'reuse_stream_id', 'Stream tersimpan');
  const idFieldError = videoField.error || audioField.error || reuseField.error;
  if (idFieldError) {
    return res.redirect(back + '?error=' + encodeURIComponent(idFieldError));
  }

  const safePlatform = (platformS || 'youtube').trim();
  const effectiveRtmpUrl = (rtmpUrlS || (PRESETS[safePlatform] && PRESETS[safePlatform].url) || '').trim();

  // Stream key: use the submitted value; if empty, optionally reuse the key of a
  // saved stream (reuse_stream_id) so the raw key never has to be sent to the
  // browser by the "Muat Dari Stream Tersimpan" loader.
  let effectiveStreamKey = scalar(stream_key);
  if (reuseField.id) {
    // A filled reuse_stream_id must name a real saved stream, even
    // when a stream_key was also typed: silently ignoring a ghost
    // reuse id hid a broken loader/selection behind success.
    const saved = db.prepare('SELECT stream_key FROM streams WHERE id=?').get(reuseField.id);
    if (!saved) {
      return res.redirect(back + '?error=' + encodeURIComponent(
        'Stream tersimpan tidak ditemukan. Pilih stream tersimpan yang ada atau kosongkan. Tidak ada yang disimpan.'));
    }
    if (!effectiveStreamKey && saved.stream_key) effectiveStreamKey = saved.stream_key;
  }

  if (!nameS || !effectiveRtmpUrl || !effectiveStreamKey) {
    return res.redirect(back + '?error=All+fields+are+required');
  }
  try {
    assertValidRtmpUrl(effectiveRtmpUrl);
  } catch (err) {
    return res.redirect(back + '?error=' + encodeURIComponent(err.message));
  }
  const vid = videoField.id;
  const plid = refs.ids.playlist_id;
  if (!vid && !plid) {
    return res.redirect(back + '?error=Select+a+video+or+playlist');
  }
  if (vid && !db.prepare('SELECT id FROM videos WHERE id=?').get(vid)) {
    return res.redirect(back + '?error=Video+not+found');
  }
  // All validation happens before any DB write, and the playlist mode is
  // stored on the new stream row — the shared playlist is never mutated.
  const mode = parsePlaylistMode(posted.enums.playlist_mode);
  if (mode === undefined) {
    return res.redirect(back + '?error=' + encodeURIComponent('Mode playlist tidak valid'));
  }
  let effectiveVideoId = vid;
  if (plid) {
    const plRow = playlistOfType(req, plid, ['video', 'muxing']);
    if (!plRow) {
      return res.redirect(back + '?error=Playlist+not+found');
    }
    const first = db.prepare(`SELECT video_id FROM playlist_items
      WHERE playlist_id=? ORDER BY position ASC, id ASC LIMIT 1`).get(plid);
    if (!first) return res.redirect(back + '?error=Playlist+is+empty');
    if (!vid) effectiveVideoId = first.video_id;
    if (plRow.type === 'muxing') {
      const firstAudio = db.prepare(`SELECT audio_id FROM playlist_audio_items
        WHERE playlist_id=? ORDER BY position ASC, id ASC LIMIT 1`).get(plid);
      if (!firstAudio) {
        return res.redirect(back + '?error=' + encodeURIComponent('Playlist muxing tidak memiliki track audio'));
      }
    }
  }
  const audioId = audioField.id;
  const audioError = audioRefError(audioId);
  if (audioError) {
    return res.redirect(back + '?error=' + encodeURIComponent(audioError));
  }
  const vol = parseFloat(audio_volume);
  const safeVol = (Number.isFinite(vol) && vol >= 0 && vol <= 10) ? String(vol) : '0.3';
  const safeMode = posted.enums.audio_mode === 'replace' ? 'replace'
    : posted.enums.audio_mode === 'keep' ? 'keep' : 'mix';
  const schedule = parseScheduleInput(req.body);
  if (schedule.error) {
    return res.redirect(back + '?error=' + schedule.error);
  }
  // Round 25: a new stream carrying a marked live row's
  // url+key must not be created already armed (schedule
  // enabled or start_now) over the stream that failed to
  // stop. A plain unarmed copy stays allowed; its schedule
  // insert / manual start is gated the same way.
  if ((schedule.enabled || startNow) && markedLiveCandidate({
    streamId: null,
    rtmpUrl: effectiveRtmpUrl,
    plainKey: decryptSecret(effectiveStreamKey),
    keyEnc: effectiveStreamKey,
  })) {
    return res.redirect(back + '?error='
      + markedLiveError('Tidak ada yang disimpan.'));
  }
  const titlePlid = refs.ids.title_playlist_id;
  const thumbPlid = refs.ids.thumbnail_playlist_id;
  const channelName = (scalar(channel_name) || '').trim() || null;
  const streamCategory = (scalar(category) || 'Music').trim() || 'Music';

  const insert = db.prepare(`INSERT INTO streams
    (name, video_id, playlist_id, title_playlist_id, thumbnail_playlist_id, channel_name, category, platform, rtmp_url, stream_key, loop_video,
     re_encode, video_bitrate, keyframe_interval, preset, audio_id, audio_volume, audio_mode, playlist_shuffle, playlist_loop)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    nameS.trim(),
    effectiveVideoId,
    plid,
    titlePlid,
    thumbPlid,
    channelName,
    streamCategory,
    safePlatform,
    effectiveRtmpUrl,
    encryptSecret(effectiveStreamKey),
    // Playlist streams must never carry loop_video=1: ffmpeg would loop
    // the first video forever and the playlist would never advance.
    // Playlist looping is playlist_loop (per-stream mode) instead.
    plid ? 0 : (loopField.value === 1 ? 1 : 0),
    reEncodeField.value === 1 ? 1 : 0,
    posted.numbers.video_bitrate || '4500k',
    Math.max(1, Math.min(10, Number(keyframe_interval) || 2)),
    posted.enums.preset || 'veryfast',
    audioId,
    safeVol,
    safeMode,
    plid && mode ? mode.shuffle : null,
    plid && mode ? mode.loop : null,
  );
  const newStreamId = Number(insert.lastInsertRowid);
  const scheduleCreated = insertSchedule(newStreamId, schedule);

  if (startNow) {
    // Codec validation is async (bounded probe queue); Express 4 does not
    // catch async rejections, so this branch runs in a guarded IIFE.
    (async () => {
      const { stream, video } = await validateStreamForStart(newStreamId);
      startValidatedStream(stream, video);
      return res.redirect('/streams?notice=' + encodeURIComponent(`Sesi live "${stream.name}" berhasil dimulai`));
    })().catch((e) => {
      if (!res.headersSent) res.redirect('/streams?error=' + encodeURIComponent(e.message));
    });
    return;
  }

  const notice = scheduleCreated ? 'Stream+created+and+scheduled' : 'Stream+created';
  res.redirect(back + '?notice=' + notice);
});

router.post('/:id/start', async (req, res) => {
  const existing = db.prepare('SELECT * FROM streams WHERE id=?').get(req.params.id);
  const back = refererPath(req, existing && existing.playlist_id ? '/streams/playlist' : '/streams');
  try {
    if (!existing) return res.redirect(back + '?error=Stream+not+found');
    // Fields posted with a start are not applied, but junk/ghost
    // ones (shuffle=banana, video_id=99999, wrong-type groups)
    // must not be silently ignored either.
    const posted = validatePostedFields(db, req.body, { req });
    if (posted.error) {
      return res.redirect(back + '?error=' + encodeURIComponent(posted.error));
    }
    const refs = postedRefs(req);
    if (refs.error) {
      return res.redirect(back + '?error=' + encodeURIComponent(refs.error));
    }
    // Round 25: manual start of the marked stream itself or
    // a same url+key twin double-pushes over the stream that
    // failed to stop. Reject before codec validation/spawn;
    // proven stopped may start.
    if (markedLiveCandidate({
      streamId: existing.id,
      rtmpUrl: existing.rtmp_url,
      plainKey: decryptSecret(existing.stream_key),
      keyEnc: existing.stream_key,
    })) {
      return res.redirect(back + '?error='
        + markedLiveError('Stream tidak dimulai.'));
    }
    const { stream, video } = await validateStreamForStart(Number(req.params.id));
    startValidatedStream(stream, video);
    res.redirect(back + '?notice=' + encodeURIComponent(`Sesi live "${stream.name}" berhasil dimulai`));
  } catch (e) {
    if (!res.headersSent) {
      res.redirect(back + '?error=' + encodeURIComponent(e.message));
    }
  }
});

router.post('/:id/stop', (req, res) => {
  const stream = db.prepare('SELECT name, playlist_id FROM streams WHERE id=?').get(req.params.id);
  const back = refererPath(req, stream && stream.playlist_id ? '/streams/playlist' : '/streams');
  if (!stream) {
    if (req.xhr || (req.headers.accept && req.headers.accept.includes('application/json'))) {
      return res.status(404).json({ ok: false, error: 'Stream tidak ditemukan' });
    }
    return res.redirect(back + '?error=' + encodeURIComponent('Stream tidak ditemukan'));
  }
  streamManager.stopStream(Number(req.params.id));
  if (req.xhr || (req.headers.accept && req.headers.accept.includes('application/json'))) {
    return res.json({ ok: true });
  }
  res.redirect(back + '?notice=' + encodeURIComponent(`Sesi live "${stream ? stream.name : ''}" telah dihentikan`));
});

router.post('/:id/schedule', (req, res) => {
  const stream = db.prepare('SELECT * FROM streams WHERE id=?').get(req.params.id);
  const back = stream && stream.playlist_id ? '/streams/playlist' : '/streams/single';
  if (!stream) return res.redirect(back + '?error=Stream+not+found');
  // A legacy stream whose stored playlist combination is mismatched
  // must not gain a schedule that would later fail (or stream the
  // wrong thing) at fire time; reject here with the reason.
  const refError = playlistRefError(db, stream);
  if (refError) {
    return res.redirect(back + '?error=' + encodeURIComponent(
      refError + '. Perbaiki pilihan playlist stream ini dulu, baru buat jadwal.'));
  }
  // Fields posted here are not applied to the stream, but junk or
  // ghost ones are rejected, not ignored.
  const posted = validatePostedFields(db, req.body, { req });
  if (posted.error) {
    return res.redirect(back + '?error=' + encodeURIComponent(posted.error));
  }
  const refs = postedRefs(req);
  if (refs.error) {
    return res.redirect(back + '?error=' + encodeURIComponent(refs.error));
  }
  // A legacy stream pointing at a deleted/unverified audio track
  // must not gain a schedule that only fails when it fires.
  const storedAudioError = audioRefError(stream.audio_id,
    ' Perbaiki pilihan audio stream ini dulu, baru buat jadwal.');
  if (storedAudioError) {
    return res.redirect(back + '?error=' + encodeURIComponent(storedAudioError));
  }

  const schedTzError = scheduleTzError(req.body);
  if (schedTzError) {
    return res.redirect(back + '?error=' + encodeURIComponent(schedTzError));
  }
  const { start_at, stop_at } = req.body;
  if (!start_at) {
    return res.redirect(back + '?error=Start+time+is+required');
  }

  const tz = appTz();
  const startIso = parseLocalToUTC(start_at, tz);
  if (!startIso) {
    return res.redirect(back + '?error=Invalid+start+time');
  }

  const stopIso = stop_at ? parseLocalToUTC(stop_at, tz) : null;
  if (stopIso && stopIso <= startIso) {
    return res.redirect(back + '?error=Stop+time+must+be+after+start+time');
  }

  // Round 25: same marked-live gate as schedule create.
  if (markedLiveCandidate({
    streamId: stream.id,
    rtmpUrl: stream.rtmp_url,
    plainKey: decryptSecret(stream.stream_key),
    keyEnc: stream.stream_key,
  })) {
    return res.redirect(back + '?error='
      + markedLiveError('Tidak ada yang disimpan.'));
  }

  db.prepare(`INSERT INTO schedules (stream_id, start_at, stop_at, status, schedule_type)
    VALUES (?, ?, ?, 'pending', 'once')`).run(stream.id, startIso, stopIso);

  res.redirect(back + '?notice=' + encodeURIComponent('Schedule created for ' + stream.name));
});

router.post('/:id/delete', (req, res) => {
  const id = Number(req.params.id);
  const stream = db.prepare('SELECT playlist_id, status FROM streams WHERE id=?').get(id);
  const back = stream && stream.playlist_id ? '/streams/playlist' : '/streams/single';
  const posted = validatePostedFields(db, req.body, { req });
  if (posted.error) {
    return res.redirect(back + '?error=' + encodeURIComponent(posted.error));
  }
  // Delete is destructive, so playlist/rotation/list fields posted
  // with it are validated too (unlike stop, a safe action): a junk
  // rotation id must not ride along with a successful delete.
  const refs = postedRefs(req);
  if (refs.error) {
    return res.redirect(back + '?error=' + encodeURIComponent(refs.error));
  }
  if (!stream) {
    return res.redirect(back + '?error=' + encodeURIComponent('Stream tidak ditemukan'));
  }
  // status='running' with no process means a playlist advance is pending;
  // stopStream cancels that timer so the stream cannot resurrect post-delete.
  // Round 25 minor: a stop that throws (or leaves the stream
  // running) used to bubble as a bare 500 with the row still
  // there and no explanation. Report the partial truth and
  // keep the row: deleting it would also cascade away any
  // stop-failed mark while RTMP may still push.
  const wasRunning = streamManager.isRunning(id)
    || (stream && stream.status === 'running');
  let stopped = false;
  if (wasRunning) {
    try {
      streamManager.stopStream(id);
    } catch (e) {
      console.error('[streams] stop before delete failed:', e.message);
    }
    const after = db.prepare('SELECT status FROM streams WHERE id=?')
      .get(id);
    stopped = !streamManager.isRunning(id)
      && !(after && after.status === 'running');
    if (!stopped) {
      return res.redirect(back + '?error=' + encodeURIComponent(
        'Stream tidak dihapus: stream yang sedang live gagal '
        + 'dihentikan dan mungkin masih pushing. Baris stream '
        + 'dipertahankan. Hentikan manual di Sesi Aktif, baru '
        + 'coba hapus lagi.'));
    }
  }
  let deleted;
  try {
    deleted = db.prepare('DELETE FROM streams WHERE id=?').run(id);
  } catch (e) {
    console.error('[streams] delete failed:', e.message);
    return res.redirect(back + '?error=' + encodeURIComponent(
      'Stream tidak dihapus: penghapusan gagal dan baris '
      + 'stream dipertahankan'
      + (stopped
        ? '; stream-nya sudah berhasil dihentikan, coba hapus lagi.'
        : '. Coba lagi.')));
  }
  if (deleted.changes === 0) {
    return res.redirect(back + '?error=' + encodeURIComponent('Stream tidak ditemukan'));
  }
  // Cleanup log files for this stream.
  const logPath = path.join(__dirname, '..', 'logs', `stream-${id}.log`);
  try { fs.unlinkSync(logPath); } catch (_) {}
  try { fs.unlinkSync(logPath + '.old'); } catch (_) {}
  res.redirect(back + '?notice=Stream+deleted');
});

router.post('/:id/edit', (req, res) => {
  const id = Number(req.params.id);
  const stream = db.prepare('SELECT * FROM streams WHERE id=?').get(id);
  if (!stream) return res.redirect('/streams/single?error=Stream+not+found');
  const back = stream.playlist_id ? '/streams/playlist' : '/streams/single';
  if (streamManager.isRunning(id)) {
    return res.redirect(back + '?error=Stop+stream+first+before+editing');
  }
  const { name, video_id, playlist_id, playlist_mode, title_playlist_id, thumbnail_playlist_id, platform, rtmp_url, stream_key, loop_video,
          re_encode, video_bitrate, keyframe_interval, preset, audio_id, audio_volume, audio_mode } = req.body;
  const nameS = scalar(name); const rtmpUrlS = scalar(rtmp_url);
  // Every known field strict, including ones edit does not apply
  // (reuse_stream_id ghost, start_now/shuffle/loop_playlist junk,
  // playlist_mode object/repeated): rejected before any write.
  const posted = validatePostedFields(db, req.body, { req });
  if (posted.error) {
    return res.redirect(back + '?error=' + encodeURIComponent(posted.error));
  }
  const platformS = posted.enums.platform || '';
  // Junk playlist/rotation ids reject the whole edit before any
  // write, so the stored groups can never be silently erased.
  const refs = postedRefs(req);
  if (refs.error) {
    return res.redirect(back + '?error=' + encodeURIComponent(refs.error));
  }
  const videoField = strictIdField(req.body, 'video_id', 'Video');
  const audioField = strictIdField(req.body, 'audio_id', 'Audio overlay');
  const loopField = boolField(req.body, 'loop_video', 'Pilihan loop video');
  const reEncodeField = boolField(req.body, 're_encode', 'Pilihan re-encode');
  const idFieldError = videoField.error || audioField.error
    || loopField.error || reEncodeField.error;
  if (idFieldError) {
    return res.redirect(back + '?error=' + encodeURIComponent(idFieldError));
  }
  if (!nameS || !rtmpUrlS) {
    return res.redirect(back + '?error=All+fields+are+required');
  }
  try {
    assertValidRtmpUrl(rtmpUrlS);
  } catch (err) {
    return res.redirect(back + '?error=' + encodeURIComponent(err.message));
  }
  // Validate everything (including the schedule plan) before
  // any DB write, so a rejected edit never leaves a
  // half-updated stream behind. Round 22: the plan compares
  // against the prefill representation, so an unrelated edit
  // never converts/deletes/shifts the pending schedule.
  const schedulePlan = planScheduleEdit(id, req.body);
  if (schedulePlan.error) {
    return res.redirect(back + '?error='
      + encodeURIComponent(schedulePlan.error));
  }
  const mode = parsePlaylistMode(posted.enums.playlist_mode);
  if (mode === undefined) {
    return res.redirect(back + '?error=' + encodeURIComponent('Mode playlist tidak valid'));
  }
  const nextStreamKey = scalar(stream_key).trim() || stream.stream_key;
  // Round 25 mayor: Edit Stream with an empty schedule token
  // (form saw no pending row) inserted a fresh pending
  // schedule over a marked live twin (same stream/key), and
  // updating/retargeting a pending schedule onto the marked
  // key armed the same double-push. Gate insert/update, and
  // an unchanged pending schedule whose target is being
  // changed onto the marked key; a plain rename with the
  // schedule untouched stays allowed (scheduler defers the
  // pending row while the mark is live). The pending row
  // itself is excluded: its own mark is planScheduleEdit's
  // round-24 guard above.
  {
    const action = schedulePlan.action;
    const targetChanged = stopFailedMark.normUrl(rtmpUrlS)
        !== stopFailedMark.normUrl(stream.rtmp_url)
      || decryptSecret(nextStreamKey)
        !== decryptSecret(stream.stream_key);
    if ((action === 'insert' || action === 'update'
        || (action === 'unchanged' && targetChanged))
      && markedLiveCandidate({
        streamId: id,
        rtmpUrl: rtmpUrlS.trim(),
        plainKey: decryptSecret(nextStreamKey),
        keyEnc: nextStreamKey,
      }, schedulePlan.pending
        ? { identity: schedulePlan.identity, row: schedulePlan.pending }
        : undefined)) {
      return res.redirect(back + '?error='
        + markedLiveError('Tidak ada yang disimpan.'));
    }
  }
  const vid = videoField.id;
  const plid = refs.ids.playlist_id;
  if (vid && !db.prepare('SELECT id FROM videos WHERE id=?').get(vid)) {
    return res.redirect(back + '?error=Video+not+found');
  }
  let effectiveVideoId = vid;
  if (plid) {
    const plRow = playlistOfType(req, plid, ['video', 'muxing']);
    if (!plRow) {
      return res.redirect(back + '?error=Playlist+not+found');
    }
    if (!vid) {
      const first = db.prepare(`SELECT video_id FROM playlist_items
        WHERE playlist_id=? ORDER BY position ASC, id ASC LIMIT 1`).get(plid);
      if (!first) return res.redirect(back + '?error=Playlist+is+empty');
      effectiveVideoId = first.video_id;
    }
    if (plRow.type === 'muxing') {
      const firstAudio = db.prepare(`SELECT audio_id FROM playlist_audio_items
        WHERE playlist_id=? ORDER BY position ASC, id ASC LIMIT 1`).get(plid);
      if (!firstAudio) {
        return res.redirect(back + '?error=' + encodeURIComponent('Playlist muxing tidak memiliki track audio'));
      }
    }
  } else if (!vid) {
    // Single-stream edit without a video would null out video_id.
    effectiveVideoId = stream.video_id;
  }
  const audioId = audioField.id;
  const audioError = audioRefError(audioId);
  if (audioError) {
    return res.redirect(back + '?error=' + encodeURIComponent(audioError));
  }
  const vol = parseFloat(audio_volume);
  const safeVol = (Number.isFinite(vol) && vol >= 0 && vol <= 10) ? String(vol) : '0.3';
  const safeMode = posted.enums.audio_mode === 'replace' ? 'replace'
    : posted.enums.audio_mode === 'keep' ? 'keep' : 'mix';
  const titlePlid = refs.ids.title_playlist_id;
  const thumbPlid = refs.ids.thumbnail_playlist_id;
  // Per-stream playlist mode: explicit choice wins, absent field keeps the
  // stream's stored mode, and dropping the playlist clears it.
  const nextShuffle = !plid ? null : (mode ? mode.shuffle : stream.playlist_shuffle);
  const nextLoop = !plid ? null : (mode ? mode.loop : stream.playlist_loop);
  // Stream update + schedule action are one transaction: a
  // schedule row that vanished/changed under us rolls the
  // whole edit back instead of half-applying.
  const applyEdit = db.transaction(() => {
    const updated = db.prepare(`UPDATE streams SET
      name=?, video_id=?, playlist_id=?, title_playlist_id=?, thumbnail_playlist_id=?, platform=?, rtmp_url=?, stream_key=?,
      loop_video=?, re_encode=?, video_bitrate=?, keyframe_interval=?, preset=?,
      audio_id=?, audio_volume=?, audio_mode=?, playlist_shuffle=?, playlist_loop=?
      WHERE id=?`).run(
      nameS.trim(),
      effectiveVideoId,
      plid,
      titlePlid,
      thumbPlid,
      (platformS || 'custom').trim(),
      rtmpUrlS.trim(),
      encryptSecret(nextStreamKey),
      // Never store loop_video=1 on a playlist stream (see create): it
      // locks ffmpeg onto the first video and blocks playlist advance.
      plid ? 0 : (loopField.value === 1 ? 1 : 0),
      reEncodeField.value === 1 ? 1 : 0,
      posted.numbers.video_bitrate || '4500k',
      Math.max(1, Math.min(10, Number(keyframe_interval) || 2)),
      posted.enums.preset || 'veryfast',
      audioId,
      safeVol,
      safeMode,
      nextShuffle === undefined ? null : nextShuffle,
      nextLoop === undefined ? null : nextLoop,
      id,
    );
    if (updated.changes === 0) {
      throw new Error('Stream tidak ditemukan');
    }
    const { action, pending, identity, schedule } = schedulePlan;
    if (action === 'insert') {
      db.prepare("INSERT INTO schedules (stream_id, start_at, stop_at, status, schedule_type) VALUES (?, ?, ?, 'pending', 'once')")
        .run(id, schedule.startIso, schedule.stopIso);
    } else if (action === 'update' || action === 'delete') {
      // Physical identity only (round 22): duplicate/NULL/
      // int64 ids can never hit a twin row, and a row that
      // stopped being pending since the plan aborts the edit.
      const where = identity.whereSql() + " AND status='pending'";
      const result = action === 'update'
        ? db.prepare("UPDATE schedules SET start_at=?, stop_at=?, "
          + "schedule_type='once' WHERE " + where)
          .run(schedule.startIso, schedule.stopIso,
            ...identity.values(pending))
        : db.prepare('DELETE FROM schedules WHERE ' + where)
          .run(...identity.values(pending));
      if (result.changes !== 1) {
        throw new Error('Jadwal yang ditampilkan sudah berubah '
          + 'atau tidak ada lagi. Muat ulang halaman lalu coba lagi.');
      }
    }
    // 'unchanged' / 'none': schedule row deliberately untouched.
  });
  try {
    applyEdit();
  } catch (err) {
    return res.redirect(back + '?error='
      + encodeURIComponent(err.message
        + ' Tidak ada yang disimpan.'));
  }
  res.redirect(back + '?notice=Stream+updated');
});

router.get('/:id/log', (req, res) => {
  const stream = db.prepare('SELECT id FROM streams WHERE id=?').get(req.params.id);
  if (!stream) return res.status(404).send('Stream tidak ditemukan');
  const lines = Math.max(10, Math.min(500, Number(req.query.lines) || 80));
  // tailLog already redacts the stream key; also strip any RTMP URL
  // credentials a legacy row may have baked into old log lines.
  res.type('text/plain').send(redactRtmpCredentials(streamManager.tailLog(Number(req.params.id), lines)));
});

// Exported for regression tests (fresh asset status after codec await).
router.validateStreamForStart = validateStreamForStart;
module.exports = router;
