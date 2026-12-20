const express = require('express');
const { db } = require('../db');
const { parseLocalToUTC, formatUTCToLocalInput, tzLabel, safeTz, isValidTz } = require('../timezone');
const { computeNextOccurrence, isValidTime, isRealYmd, MAX_DURATION_HOURS } = require('../scheduler/occurrence');
const { schedulesOverlap } = require('../scheduler/overlap');
const streamManager = require('../streamManager');
const audioManager = require('../audioManager');
const youtubeManager = require('../youtubeManager');
const youtubeLive = require('../youtubeLive');
const {
  scalar, parseOptionalId, parseBooleanField, parseEnumField, guardNumericParams,
} = require('../inputUtils');
const { validatePostedFields, parseRepeatDaysField, parseNumericField } = require('../postedFields');
const { toClientStream } = require('../streamKeyMask');
const { encryptSecret, decryptSecret, isEncrypted } = require('../secretBox');
const { assertValidRtmpUrl, sameRtmpTarget } = require('../rtmpUrl');
const { parsePlaylistMode } = require('../playlistMode');
const { playlistRefError, postedPlaylistRefs } = require('../playlistTypes');
const {
  parseScheduleTime, compareScheduleRows,
} = require('../scheduleTime');
const {
  resolveRowIdentity, encodeRowToken, matchRowToken,
} = require('../rowIdentity');
const { parseExactId, normalizeRow } = require('../exactId');
const stopFailedMark = require('../stopFailedMark');

const router = express.Router();

// Path ids are digit-only: /schedules/1e3/delete must not delete
// schedule 1000 via SQLite affinity on a raw string bind. Junk ids
// are "tidak ditemukan" before any handler runs.
guardNumericParams(router, ['id'], {
  back: '/schedules',
  label: 'Jadwal',
  // Round 23 Mayor C: legacy negative/zero/int64 schedule ids
  // name their row exactly in the URL; NULL/duplicate ids use
  // the by-token routes below. Junk ids still never reach a
  // handler.
  exactSigned: ['id'],
});

// Playlist ownership: a playlist owned by another admin must not be
// attachable to this admin's stream/schedule (legacy NULL owner = shared).
function playlistAccessible(req, id) {
  if (!id) return true;
  const row = db.prepare('SELECT user_id FROM playlists WHERE id=?').get(id);
  if (!row) return false;
  const uid = req.session && req.session.userId ? Number(req.session.userId) : null;
  return row.user_id === null || row.user_id === undefined || Number(row.user_id) === uid;
}

// Validate every playlist/rotation field posted with a schedule
// form: filled-but-junk ids (non-numeric, decimal, negative, zero,
// repeated/array, object) are rejected before any DB write instead
// of being dropped to null/ignored, on every path — create (existing
// stream or new stream), edit, duplicate, resume. Valid ids must
// exist, have the right type, and be accessible to this admin.
// Empty/absent stays allowed.
function postedRefs(req) {
  return postedPlaylistRefs(db, req.body || {}, (id) => playlistAccessible(req, id));
}

// Same strict rule for the other id fields on the create form: a
// junk stream_id must not silently turn "schedule for existing
// stream" into "create a brand-new stream", and junk video/audio
// ids must not silently become "no video / no overlay".
function strictIdField(body, field, label) {
  const parsed = parseOptionalId(body ? body[field] : undefined);
  if (parsed.error) {
    return { error: label + ' tidak valid: harus berupa id angka. '
      + 'Tidak ada yang disimpan.' };
  }
  return { id: parsed.id };
}

// A posted/stored audio_id must point at a real, verified track
// before a schedule is created/re-armed/copied: a ghost or
// unverified track only fails when the schedule fires. Same rule
// as stream create/edit. Returns an error message or null.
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

// Not-yet-available feature fields (smart_stop_viewers,
// unlist_replay_after, use_youtube_api, yt_privacy) reject in
// validatePostedFields on every mutating POST here — create, edit,
// duplicate, resume, delete — body and query alike.
// auto_youtube_event=1 (fase 2) is consumed ONLY by create/edit
// (allowAutoYoutubeEvent); anywhere else it rejects too.
// Pausing/cancelling stay safe actions.

// ---- Fase 2: konfigurasi event otomatis + rotasi aset --------------------
// Satu parser untuk create/edit supaya field yang disimpan tidak
// drift. Channel wajib eksplisit bila >1 terhubung; tepat satu
// channel boleh kosong di form tapi tetap disimpan eksplisit.
function parseEventConfig(req, posted, refs) {
  const body = req.body || {};
  const auto = posted.booleans.auto_youtube_event === 1;
  let accountId = posted.ids.youtube_account_id || null;
  if (auto && !accountId) {
    const resolved = youtubeLive.resolveAccountId(db, null);
    if (resolved.error) return { error: resolved.error };
    accountId = resolved.accountId;
  }
  const config = {
    autoYoutubeEvent: auto ? 1 : 0,
    useAssetRotation: posted.booleans.use_asset_rotation === 1 ? 1 : 0,
    assetRotationMode: posted.enums.asset_rotation_mode || 'sequential',
    youtubeAccountId: accountId,
    rotationTitlePlaylistId: refs.ids.rotation_title_playlist_id || null,
    rotationThumbnailPlaylistId: refs.ids.rotation_thumbnail_playlist_id || null,
    defaultDescription: scalar(body.default_description),
    defaultTags: scalar(body.default_tags),
    youtubeTitle: scalar(body.youtube_title),
    youtubeDescription: scalar(body.youtube_description),
    youtubeTags: scalar(body.youtube_tags),
    youtubeCategory: posted.enums.youtube_category || '',
    // Kosong = ikut template (manual) / default public (rotasi).
    // Select form tidak lagi memposting default People & Blogs/
    // public, jadi privasi/kategori template tidak kalah diam-diam.
    privacy: posted.enums.privacy || '',
    isAiContent: posted.booleans.is_ai_content === 0 ? 0 : 1,
    youtubeTemplate: posted.ids.youtube_template || null,
  };
  const check = youtubeLive.validateEventConfig(db, config, {
    accessiblePlaylist: (id) => playlistAccessible(req, id),
  });
  if (check.error) return { error: check.error };
  return { config };
}
async function freshChannelError(config) {
  if (!config.autoYoutubeEvent) return null;
  const result = await youtubeLive.validateChannelForLive(config.youtubeAccountId);
  return result.ok ? null : result.error;
}
function scheduleColumnExists(name) {
  try {
    return db.prepare('PRAGMA table_info(schedules)').all()
      .some((c) => c.name === name);
  } catch (_) { return false; }
}
function eventConfigColumns(config) {
  const all = {
    auto_youtube_event: config.autoYoutubeEvent,
    use_asset_rotation: config.useAssetRotation,
    asset_rotation_mode: config.assetRotationMode,
    youtube_account_id: config.youtubeAccountId,
    rotation_title_playlist_id: config.rotationTitlePlaylistId,
    rotation_thumbnail_playlist_id: config.rotationThumbnailPlaylistId,
    default_description: config.defaultDescription || null,
    default_tags: config.defaultTags || null,
    youtube_title: config.youtubeTitle || null,
    youtube_description: config.youtubeDescription || null,
    youtube_tags: config.youtubeTags || null,
    youtube_category: config.youtubeCategory || null,
    privacy: config.privacy || null,
    is_ai_content: config.isAiContent,
    youtube_template: config.youtubeTemplate,
  };
  // Skema legacy yang belum termigrasi (ensureSchema belum jalan)
  // tidak punya kolom event baru: jangan gagalkan simpan jadwal
  // manual hanya karena kolom itu belum ada.
  const existing = new Set(db.prepare('PRAGMA table_info(schedules)')
    .all().map((c) => c.name));
  return Object.fromEntries(
    Object.entries(all).filter(([name]) => existing.has(name)));
}
function normalizedEventConfig(config) {
  return {
    autoYoutubeEvent: config.autoYoutubeEvent ? 1 : 0,
    useAssetRotation: config.useAssetRotation ? 1 : 0,
    assetRotationMode: config.assetRotationMode || 'sequential',
    youtubeAccountId: config.youtubeAccountId || null,
    rotationTitlePlaylistId: config.rotationTitlePlaylistId || null,
    rotationThumbnailPlaylistId: config.rotationThumbnailPlaylistId || null,
    defaultDescription: config.defaultDescription || '',
    defaultTags: config.defaultTags || '',
    youtubeTitle: config.youtubeTitle || '',
    youtubeDescription: config.youtubeDescription || '',
    youtubeTags: config.youtubeTags || '',
    youtubeCategory: config.youtubeCategory || '',
    privacy: config.privacy || '',
    isAiContent: config.isAiContent ? 1 : 0,
    youtubeTemplate: config.youtubeTemplate || null,
  };
}
function eventConfigChanged(stored, config) {
  const a = normalizedEventConfig(youtubeLive.configFromSchedule(stored));
  const b = normalizedEventConfig(config);
  return Object.keys(b).some((key) => a[key] !== b[key]);
}
// Selesaikan broadcast run aktif jadwal ini (pause/cancel/delete).
// Kegagalan tidak ditelan: run tercatat complete_failed/
// cleanup_failed dan tick scheduler mencobanya lagi sesudah
// backoff; pemanggil melaporkan partial-nya.
async function completeScheduleEvent(sch) {
  if (!sch || !sch.auto_youtube_event) return null;
  try {
    await youtubeLive.completeActiveRunForSchedule(sch.id);
    return null;
  } catch (err) {
    return err.message;
  }
}

const PRESETS = {
  youtube:  { label: 'YouTube',  url: 'rtmps://a.rtmps.youtube.com/live2' },
  facebook: { label: 'Facebook', url: 'rtmps://live-api-s.facebook.com:443/rtmp' },
  twitch:   { label: 'Twitch',   url: 'rtmps://live.twitch.tv/app' },
  custom:   { label: 'Custom',   url: '' },
};


// ---- Schedule timing validation + overlap guard ---------------------------
// One place for create/edit/resume so the rules cannot drift apart. Every
// rejection is explicit: no silent 06:00 default, no unbounded duration,
// no empty stop in fixed mode.
function appTz() { return safeTz(process.env.TZ); }
// Round 23 minor: forms carry the timezone they were rendered
// in (schedule_tz); a stale form after a TZ change + restart
// reloads instead of reinterpreting wall times. Absent =
// legacy post, allowed. Tokens also bind the same context.
function scheduleTzError(body) {
  if (!body || body.schedule_tz === undefined) return null;
  const tz = body.schedule_tz;
  if (typeof tz !== 'string' || !isValidTz(tz) || tz !== appTz()) {
    return 'Zona waktu aplikasi berubah sejak halaman ini dimuat. '
      + 'Muat ulang halaman lalu coba lagi. Tidak ada yang disimpan.';
  }
  return null;
}
// Exact stream lookup for a schedule row: int64/negative
// stream_id binds as BigInt, never a rounded Number.
function streamForSchedule(sch) {
  const exact = parseExactId(sch && sch.stream_id);
  return db.prepare('SELECT * FROM streams WHERE id IS ?')
    .get(exact !== null ? exact : (sch && sch.stream_id));
}

function parseScheduleTiming(body, tz, now = new Date()) {
  // Enums are one whitelist value exactly: schedule_type[x]=once
  // or a repeated schedule_type is an error, never dropped to the
  // 'daily' default / first value.
  const sTypeField = parseEnumField(body.schedule_type, ['once', 'daily', 'days']);
  if (sTypeField.error) {
    return { error: 'Tipe jadwal tidak valid' };
  }
  const sType = sTypeField.value || 'daily';
  const modeField = parseEnumField(body.mode_duration, ['fixed', 'duration']);
  if (modeField.error) {
    return { error: 'Mode durasi tidak valid' };
  }
  const modeDuration = modeField.value === 'duration' ? 'duration' : 'fixed';
  const isoDate = (v) => { const x = scalar(v); return x ? (isRealYmd(x) ? x : undefined) : null; };

  if (sType === 'once') {
    const startAt = scalar(body.start_at);
    const stopAt = scalar(body.stop_at);
    if (!startAt) return { error: 'Waktu mulai harus diisi' };
    const startIso = parseLocalToUTC(startAt, tz);
    if (!startIso) return { error: 'Format waktu mulai tidak valid' };
    // Small grace so picking the current minute is not instantly "past".
    if (new Date(startIso).getTime() < now.getTime() - 60 * 1000) {
      return { error: 'Waktu mulai sudah lewat. Pilih waktu di masa depan.' };
    }
    let stopIso = null;
    if (stopAt) {
      stopIso = parseLocalToUTC(stopAt, tz);
      if (!stopIso) return { error: 'Format waktu selesai tidak valid' };
      if (stopIso <= startIso) return { error: 'Waktu selesai harus setelah waktu mulai' };
      if (new Date(stopIso) - new Date(startIso) > MAX_DURATION_HOURS * 3600 * 1000) {
        return { error: `Durasi live maksimal ${MAX_DURATION_HOURS / 24} hari` };
      }
    }
    // Empty stop is allowed here only because the form labels it optional
    // (manual stop); recurring fixed mode below requires a stop time.
    return {
      sType, modeDuration: 'fixed', dailyTimeStart: null, dailyTimeStop: null,
      durationHours: null, safeRepeatDays: null,
      dateRangeStart: null, dateRangeEnd: null, startIso, stopIso,
    };
  }

  // daily | days
  const dailyTimeStart = scalar(body.daily_time_start);
  if (!dailyTimeStart) return { error: 'Jam mulai harian harus diisi' };
  if (!isValidTime(dailyTimeStart)) return { error: 'Format jam mulai tidak valid (HH:MM)' };

  let dailyTimeStop = null;
  let durationHours = null;
  if (modeDuration === 'duration') {
    if (body.duration_hours === undefined || body.duration_hours === null
        || body.duration_hours === '') {
      return { error: 'Durasi (jam) harus diisi' };
    }
    // Strict decimal: '1e2'/repeated/object duration is junk, never
    // Number()/scalar-coerced into a stored value.
    const durField = parseNumericField(body.duration_hours, 'decimal', null, MAX_DURATION_HOURS);
    if (durField.error || durField.value === undefined) {
      return { error: 'Durasi harus lebih dari 0 jam' };
    }
    durationHours = durField.value;
    if (durationHours > MAX_DURATION_HOURS) {
      return { error: `Durasi maksimal ${MAX_DURATION_HOURS} jam (${MAX_DURATION_HOURS / 24} hari)` };
    }
  } else {
    dailyTimeStop = scalar(body.daily_time_stop);
    if (!dailyTimeStop) {
      return { error: 'Jam stop harus diisi pada mode Tetap. Atau pilih mode Berdasarkan Durasi.' };
    }
    if (!isValidTime(dailyTimeStop)) return { error: 'Format jam stop tidak valid (HH:MM)' };
  }

  // Strict: junk/out-of-range/repeated day tokens reject the whole
  // timing ('1,banana,7' used to be stored as "1").
  const repeatField = parseRepeatDaysField(body.repeat_days);
  if (repeatField.error) {
    return { error: 'Pilihan hari live tidak valid: harus hari 0-6 tanpa pengulangan' };
  }
  const repeatDaysList = repeatField.value ? repeatField.value.split(',') : [];
  if (sType === 'days' && repeatDaysList.length === 0) {
    return { error: 'Pilih minimal satu hari live' };
  }
  // Stored (sanitised) even for daily so switching type in Edit keeps the
  // day selection; daily occurrence calculation ignores it.
  const safeRepeatDays = repeatDaysList.length ? repeatDaysList.join(',') : null;

  const dateRangeStart = isoDate(body.date_range_start);
  const dateRangeEnd = isoDate(body.date_range_end);
  if (dateRangeStart === undefined || dateRangeEnd === undefined) {
    return { error: 'Format tanggal mulai/berakhir jadwal tidak valid' };
  }
  if (dateRangeStart && dateRangeEnd && dateRangeEnd < dateRangeStart) {
    return { error: 'Tanggal berakhir jadwal sebelum tanggal mulai jadwal' };
  }

  const occ = computeNextOccurrence({
    scheduleType: sType, dailyTimeStart, dailyTimeStop, modeDuration,
    durationHours, repeatDays: safeRepeatDays,
    dateRangeStart, dateRangeEnd, tz, refTime: now,
  });
  if (!occ) {
    return { error: 'Jadwal sudah melewati tanggal berakhir atau tidak ada hari yang valid.' };
  }
  return {
    sType, modeDuration, dailyTimeStart, dailyTimeStop, durationHours,
    safeRepeatDays, dateRangeStart, dateRangeEnd,
    startIso: occ.startIso, stopIso: occ.stopIso,
  };
}

// Candidate shape for overlap checks (DB-row field names).
function timingCandidate(timing) {
  return {
    schedule_type: timing.sType,
    start_at: timing.startIso,
    stop_at: timing.stopIso,
    daily_time_start: timing.dailyTimeStart,
    daily_time_stop: timing.dailyTimeStop,
    mode_duration: timing.modeDuration,
    duration_hours: timing.durationHours,
    repeat_days: timing.safeRepeatDays,
    date_range_start: timing.dateRangeStart,
    date_range_end: timing.dateRangeEnd,
  };
}

// Find an active schedule that would be live at the same time on the same
// stream, or on another stream row carrying the same RTMP url + stream key.
// Paused/done/cancelled schedules do not block; a recurring schedule in
// 'error' will advance to its next occurrence, so it still blocks.
function findScheduleConflict(candidate, identity, excludeRow, tz) {
  // Exclude only the exact physical row being edited/resumed
  // (round 22): excluding by id also excluded a duplicate-id
  // twin, hiding a real conflict with it.
  const rowIdentity = resolveRowIdentity(db, 'schedules');
  const excludeKey = excludeRow && rowIdentity
    ? rowIdentity.rowKey(excludeRow) : null;
  const rows = db.prepare(`
    SELECT ${rowIdentity ? rowIdentity.selectSql('sc.') + ', ' : ''}
           sc.*, st.name AS stream_name, st.rtmp_url AS stream_rtmp_url,
           st.stream_key AS stream_key_enc
    FROM schedules sc JOIN streams st ON st.id = sc.stream_id
    WHERE (sc.paused = 0 OR sc.paused IS NULL)
      AND (sc.status IN ('pending', 'started', 'stopping', 'finishing')
           OR (sc.status = 'error' AND sc.schedule_type IN ('daily', 'days')
               AND sc.daily_time_start IS NOT NULL))
  `).safeIntegers(true).all().map(normalizeRow)
    .filter((row) => !excludeKey || !rowIdentity
      || rowIdentity.rowKey(row) !== excludeKey);
  for (const row of rows) {
    const rowStreamId = parseExactId(row.stream_id);
    const wantStreamId = parseExactId(identity.streamId);
    const sameStream = rowStreamId !== null && wantStreamId !== null
      && rowStreamId === wantStreamId;
    // Round 26: canonical endpoint + unknown-key gate via the
    // one shared helper (same as mark gate / scheduler busy).
    const rowKey = row.auto_youtube_event
      ? null : decryptSecret(row.stream_key_enc);
    const sameTarget = sameRtmpTarget(
      { url: row.auto_youtube_event ? null : row.stream_rtmp_url, key: rowKey,
        keyUnknown: !row.auto_youtube_event && !rowKey && isEncrypted(row.stream_key_enc) },
      { url: identity.rtmpUrl, key: identity.plainKey,
        keyUnknown: !identity.plainKey
          && isEncrypted(identity.keyEnc) });
    if (!sameStream && !sameTarget) continue;
    if (schedulesOverlap(candidate, row, tz)) return row;
  }
  return null;
}

function conflictMessage(row) {
  return `Jadwal bentrok dengan jadwal aktif "${row.stream_name}" pada stream/stream key yang sama. ` +
    'Pause atau hapus jadwal itu dulu, atau pilih waktu lain.';
}

// Round 23 minor: pausing/cancelling/deleting a LIVE schedule
// writes the DB FIRST, then stops the stream. The old order
// stopped RTMP before the update, so a DB failure (trigger,
// lock, constraint) left a stopped stream behind a still-live
// schedule row and a bare 500. Now a DB failure changes
// nothing and reports honestly; a stop failure after the DB
// write is reported as the partial truth it is (row already
// paused/cancelled/deleted, stream may still push, stop it
// manually in Sesi Aktif) and, for pause/cancel, recorded in
// last_error so a retry can finish the stop instead of
// resuming over a live stream. Only the schedule that owns
// the live run stops it: another 'started' schedule for the
// same stream (legacy overlap) owns the stream instead.
// Round 28: one shared mark definition (ASCII
// case-insensitive prefix) for query/UI/handler/gate.
const STOP_FAILED_MARK = stopFailedMark.STOP_FAILED_MARK;
function scheduleOwnsLiveRun(sch) {
  if (!sch || !['started', 'stopping', 'finishing'].includes(sch.status)) {
    return false;
  }
  const rowIdentity = resolveRowIdentity(db, 'schedules');
  const liveRows = db.prepare('SELECT '
    + (rowIdentity ? rowIdentity.selectSql() + ', ' : '')
    + '* FROM schedules WHERE stream_id IS ? '
    + "AND status IN ('started', 'stopping', 'finishing')")
    .safeIntegers(true).all(parseExactId(sch.stream_id))
    .map(normalizeRow);
  const selfKey = rowIdentity ? rowIdentity.rowKey(sch) : null;
  return !liveRows.some((row) => !selfKey || !rowIdentity
    || rowIdentity.rowKey(row) !== selfKey);
}
function otherLiveScheduleExists(sch) {
  const rowIdentity = resolveRowIdentity(db, 'schedules');
  const liveRows = db.prepare('SELECT '
    + (rowIdentity ? rowIdentity.selectSql() + ', ' : '')
    + '* FROM schedules WHERE stream_id IS ? '
    + "AND status IN ('started', 'stopping', 'finishing')")
    .safeIntegers(true).all(parseExactId(sch.stream_id))
    .map(normalizeRow);
  const selfKey = rowIdentity ? rowIdentity.rowKey(sch) : null;
  return liveRows.some((row) => !selfKey || !rowIdentity
    || rowIdentity.rowKey(row) !== selfKey);
}
// Stop after the DB write committed. Returns
// { stopped, failed }: failed means the stream may still be
// pushing and the caller must say so, never claim success.
function stopLiveStreamAfterDb(sch, ownsLive) {
  if (!ownsLive) return { stopped: false, failed: false };
  const exact = parseExactId(sch.stream_id);
  if (exact === null
    || exact > BigInt(Number.MAX_SAFE_INTEGER)
    || exact < BigInt(Number.MIN_SAFE_INTEGER)) {
    // streamManager keys processes by Number; a lossy id could
    // stop a DIFFERENT stream. Refuse and report instead.
    return { stopped: false, failed: true };
  }
  try {
    streamManager.stopStream(Number(exact));
  } catch (e) {
    console.error('[schedules] stopStream failed:', e.message);
    return { stopped: false, failed: true };
  }
  return streamManager.isRunning(Number(exact))
    ? { stopped: false, failed: true }
    : { stopped: true, failed: false };
}
function markStopFailed(identity, sch) {
  try {
    db.prepare('UPDATE schedules SET last_error=? WHERE '
      + identity.whereSql())
      .run(STOP_FAILED_MARK
        + ' saat jadwal di-pause/dibatalkan; stream mungkin '
        + 'masih live, hentikan manual di Sesi Aktif.',
        ...identity.values(sch));
  } catch (_) { /* message to the user still tells the truth */ }
}
function stopFailedMessage(actionPast) {
  return 'Jadwal sudah ' + actionPast + ', tapi stream yang '
    + 'sedang live gagal dihentikan dan mungkin masih '
    + 'pushing. Hentikan manual di Sesi Aktif. '
    + 'Jangan aktifkan jadwal ini sebelum stream berhenti.';
}
// Round 24 mayor: the stop-failed mark is persistent state,
// not a cosmetic last_error. Edit used to NULL it (resume then
// passed over a live stream) and delete of a paused marked
// row silently succeeded while RTMP kept pushing (delete only
// stopped a sole started/stopping/finishing owner). The mark
// may only disappear when the stream is PROVEN stopped
// (manager not running AND no stream row running, exact safe
// id) or after an explicit partial report. Every mutating
// path below (edit/toggle/delete/duplicate/cancel, scheduler
// in src/scheduler.js) honours that.
function hasStopFailedMark(sch) {
  return stopFailedMark.hasStopFailedMark(sch);
}
function streamLiveState(sch) {
  return stopFailedMark.streamLiveState(
    db, streamManager, sch && sch.stream_id);
}
function stopFailedLive(sch) {
  return hasStopFailedMark(sch)
    && !streamLiveState(sch).provenStopped;
}
function stopFailedBlockMessage(action) {
  return 'Stream jadwal ini masih live (atau belum terbukti '
    + 'berhenti) karena gagal dihentikan sebelumnya, jadi '
    + action + ' ditolak agar tanda gagal-stop tidak hilang '
    + 'selagi stream mungkin masih pushing. Gunakan tombol '
    + 'Coba Hentikan Lagi pada jadwal ini, atau hentikan '
    + 'manual di Sesi Aktif, baru coba lagi. '
    + 'Tidak ada yang diubah.';
}
// Another schedule carrying the mark for the same stream, or
// for a different stream row with the same RTMP url+key (a
// duplicate made before the mark), whose stream is not proven
// stopped: resuming/creating/duplicating/editing this row
// could push the same key twice. Round 25: one shared check
// (src/stopFailedMark.js) for scheduler + both routers. A
// failed check refuses (true) instead of proceeding blind.
function markedLiveConflict(sch, rowIdentity, stream) {
  try {
    const autoEvent = !!(sch && sch.auto_youtube_event);
    return !!stopFailedMark.markedLiveConflict(db, streamManager, {
      streamId: sch && sch.stream_id,
      rtmpUrl: autoEvent ? null : (stream && stream.rtmp_url),
      plainKey: autoEvent ? null
        : (stream ? decryptSecret(stream.stream_key) : null),
      keyEnc: autoEvent ? null : (stream ? stream.stream_key : null),
    }, { identity: rowIdentity, row: sch });
  } catch (e) {
    console.error('[schedules] marked-live check failed:', e.message);
    return true;
  }
}
// Candidate form for create paths (no schedule row yet):
// existing stream, or a brand-new stream carrying the same
// url+key as a marked live row.
function markedLiveCandidate(candidate) {
  try {
    return !!stopFailedMark.markedLiveConflict(
      db, streamManager, candidate);
  } catch (e) {
    console.error('[schedules] marked-live check failed:', e.message);
    return true;
  }
}

router.get('/', (req, res) => {
  // stream_key is selected only so it can be masked; toClientStream() below
  // strips the raw value before anything is handed to the view.
  const rowIdentity = resolveRowIdentity(db, 'schedules');
  const schedules = db.prepare(`
    SELECT ${rowIdentity ? rowIdentity.selectSql('sc.') + ', ' : ''}sc.*,
           s.name AS stream_name,
           s.platform AS stream_platform,
           s.stream_key AS stream_key,
           s.rtmp_url AS stream_rtmp_url,
           s.channel_name AS channel_name,
           s.category AS stream_category,
           s.loop_video AS stream_loop_video,
           s.video_id AS video_id,
           s.playlist_id AS playlist_id,
           v.title AS video_title,
           v.thumbnail AS video_thumbnail,
           p.name AS playlist_name,
           at.title AS audio_title,
           (SELECT status FROM youtube_live_runs
             WHERE schedule_id = sc.id ORDER BY id DESC LIMIT 1)
             AS yt_event_status,
           (SELECT broadcast_id FROM youtube_live_runs
             WHERE schedule_id = sc.id ORDER BY id DESC LIMIT 1)
             AS yt_broadcast_id
    FROM schedules sc
    JOIN streams s ON s.id = sc.stream_id
    LEFT JOIN videos v ON v.id = s.video_id
    LEFT JOIN playlists p ON p.id = s.playlist_id
    LEFT JOIN audio_tracks at ON at.id = s.audio_id
  `).safeIntegers(true).all().map(normalizeRow)    .map(toClientStream); // epoch-sorted below, not text order
  // Round 27 minor: a stop-failed mark whose stream row is
  // gone (orphan) never reached this list — the JOIN above
  // drops it — so its "Coba Hentikan Lagi" retry button
  // was unreachable while the mark gated every candidate.
  // Append ONLY marked orphans (NOT EXISTS, so a schedule
  // whose stream exists — including duplicate stream ids,
  // which the JOIN already lists per copy — is never
  // doubled, and unmarked legacy orphans stay hidden as
  // before). The by-token cancel handler resolves the
  // schedule row alone and stops by stream_id, so the
  // retry works without a stream row. Token/prefill/
  // sorting below treat them like any other card.
  const orphanMarked = db.prepare(
    'SELECT ' + (rowIdentity ? rowIdentity.selectSql('sc.') + ', ' : '')
    + 'sc.* FROM schedules sc '
    + 'WHERE ' + stopFailedMark.stopFailedMarkWhere('sc.last_error')
    + ' AND NOT EXISTS(SELECT 1 FROM streams s '
    + 'WHERE s.id = sc.stream_id)')
    .safeIntegers(true).all()
    .map(normalizeRow)
    .map((sc) => toClientStream({
      ...sc,
      stream_name: 'Stream tidak ditemukan',
      stream_platform: null,
      stream_key: null,
      stream_rtmp_url: null,
      channel_name: null,
      stream_category: null,
      stream_loop_video: null,
      video_id: null,
      playlist_id: null,
      video_title: null,
      video_thumbnail: null,
      playlist_name: null,
      audio_title: null,
      orphan_stop_failed: 1,
    }));
  schedules.push(...orphanMarked);
  const tz = appTz();
  // Prefill token per physical row, fingerprinted over the
  // schedules row alone (same snapshot POST re-reads), bound
  // to the prefill timezone context (round 23).
  if (rowIdentity) {
    const snapshots = db.prepare('SELECT '
      + rowIdentity.selectSql() + ', * FROM schedules')
      .safeIntegers(true).all().map(normalizeRow);
    const tokenByKey = new Map(snapshots.map((row) => [
      rowIdentity.rowKey(row), encodeRowToken(rowIdentity, row, { tz })]));
    for (const sc of schedules) {
      sc.schedule_token = tokenByKey.get(rowIdentity.rowKey(sc)) || '';
    }
  }
  // Prefill values for the edit modal, in app TZ (never server-local time).
  for (const sc of schedules) {
    // UI warning/retry button use the same mark definition
    // as the gate and handlers (round 28), never a view-side
    // startsWith that disagrees on a lowercase legacy mark.
    sc.stop_failed = hasStopFailedMark(sc) ? 1 : 0;
    sc.start_local = formatUTCToLocalInput(sc.start_at, tz);
    sc.stop_local = formatUTCToLocalInput(sc.stop_at, tz);
    // Honest garbage flags (round 23): a blank prefill for an
    // unreadable stored value is NOT "empty/manual/no bound";
    // the card and edit modal say so instead of lying.
    sc.start_invalid = sc.start_at != null
      && parseScheduleTime(sc.start_at) === null;
    sc.stop_invalid = sc.stop_at != null
      && parseScheduleTime(sc.stop_at) === null;
    sc.type_invalid = sc.schedule_type != null
      && sc.schedule_type !== ''
      && !['once', 'daily', 'days'].includes(sc.schedule_type);
    sc.mode_invalid = sc.mode_duration != null
      && sc.mode_duration !== ''
      && !['fixed', 'duration'].includes(sc.mode_duration);
    // Canonical display form (round 20): legacy space/offset
    // times render at the instant the scheduler will use, and
    // an impossible date renders as '-' instead of the day
    // Date.parse would normalise it into. DB value untouched.
    const startMs = parseScheduleTime(sc.start_at);
    const stopMs = parseScheduleTime(sc.stop_at);
    sc.start_at = startMs === null ? null
      : new Date(startMs).toISOString();
    sc.stop_at = sc.stop_at == null ? null
      : (stopMs === null ? null : new Date(stopMs).toISOString());
  }
  // Epoch order with deterministic ties; unreadable starts
  // last (the old Infinity-Infinity comparator was NaN).
  schedules.sort(compareScheduleRows);

  const streams = db.prepare("SELECT id, name FROM streams ORDER BY name").all();
  const videos = db.prepare("SELECT id, title, thumbnail, status FROM videos WHERE status='ready' ORDER BY title").all();
  const playlists = db.prepare(`
    SELECT p.*, (SELECT COUNT(*) FROM playlist_items pi WHERE pi.playlist_id=p.id) AS item_count
    FROM playlists p 
    WHERE p.type IN ('video', 'muxing')
    ORDER BY p.name
  `).all();
  const audioFiles = audioManager.listReady();
  const titlePlaylists = db.prepare("SELECT id, name FROM playlists WHERE type = 'title' ORDER BY name ASC").all();
  const thumbnailPlaylists = db.prepare("SELECT id, name FROM playlists WHERE type = 'thumbnail' ORDER BY name ASC").all();
  // Channel untuk pilihan eksplisit event otomatis: field aman saja
  // (tanpa token) + verified/liveReady dari youtubeManager.
  const youtubeAccounts = youtubeManager.getAccounts();
  let youtubeTemplates = [];
  try {
    youtubeTemplates = db.prepare(
      'SELECT id, title, category_id, privacy FROM youtube_templates ORDER BY title ASC').all();
  } catch (_) {}

  res.render('schedules', {
    schedules,
    streams,
    videos,
    playlists,
    audioFiles,
    presets: PRESETS,
    titlePlaylists,
    thumbnailPlaylists,
    youtubeAccounts,
    youtubeTemplates,
    tzLabel: tzLabel(tz),
    appTz: tz,
    error: req.query.error || null,
    notice: req.query.notice || null,
  });
});

router.post('/', async (req, res) => {
  const tz = appTz();
  const body = req.body || {};
  const fail = (msg) => res.redirect('/schedules?error=' + msg);

  // ---- 1. Normalise every incoming field to a safe scalar ------------------
  // Repeated field names arrive as arrays; better-sqlite3 cannot bind those.
  // Pola cepat / subset / playlist_mode / playlist_pattern are NOT applied
  // by the scheduler; the UI shows them disabled and they are not read here
  // (creating a schedule must not silently rewrite playlist shuffle/loop).
  // Playlist/rotation ids (and stream/video/audio ids): filled-but-
  // junk is rejected up front in BOTH branches below, before any DB
  // write — never dropped to null or ignored. This also covers the
  // existing-stream branch, where posted playlist fields are not
  // applied but must not be silently swallowed either.
  // Every known field strict in BOTH branches: ghost video/audio/
  // reuse ids and junk booleans/enums (shuffle, loop_playlist,
  // playlist_mode, platform, privacy, asset_rotation_mode, ...)
  // posted alongside an existing stream are rejected, not
  // swallowed behind a success notice.
  const posted = validatePostedFields(db, body, { req, allowAutoYoutubeEvent: true });
  if (posted.error) return fail(encodeURIComponent(posted.error));
  const createTzError = scheduleTzError(body);
  if (createTzError) return fail(encodeURIComponent(createTzError));
  const refs = postedRefs(req);
  if (refs.error) return fail(encodeURIComponent(refs.error));
  const eventParsed = parseEventConfig(req, posted, refs);
  if (eventParsed.error) return fail(encodeURIComponent(eventParsed.error));
  const eventConfig = eventParsed.config;
  if (eventConfig.autoYoutubeEvent
    && !scheduleColumnExists('youtube_account_id')) {
    return fail(encodeURIComponent(
      'Skema database belum termigrasi untuk event otomatis. '
      + 'Restart panel agar migrasi berjalan, lalu coba lagi.'));
  }
  const streamField = strictIdField(body, 'stream_id', 'Stream');
  const videoField = strictIdField(body, 'video_id', 'Video');
  const audioField = strictIdField(body, 'audio_id', 'Audio overlay');
  const idFieldError = streamField.error || videoField.error || audioField.error;
  if (idFieldError) return fail(encodeURIComponent(idFieldError));
  const streamIdInput = streamField.id;
  const sessionName = scalar(body.name);
  const videoIdInput = videoField.id;
  const playlistIdInput = refs.ids.playlist_id;
  const platformInput = posted.enums.platform || '';
  const rtmpUrlInput = scalar(body.rtmp_url);
  const streamKeyInput = scalar(body.stream_key);
  const loopField = parseBooleanField(body.loop_video);
  if (loopField.error) {
    return fail(encodeURIComponent(
      'Pilihan loop video tidak valid: harus 1/true atau 0/false. Tidak ada yang disimpan.'));
  }
  const loopVideoInput = loopField.value === 1;
  const audioIdInput = audioField.id;
  const audioVolumeInput = parseFloat(scalar(body.audio_volume));
  const videoAudioSource = posted.enums.video_audio_source || '';
  const audioModeInput = posted.enums.audio_mode || '';
  const playlistMode = posted.enums.playlist_mode;
  const youtubeTitle = scalar(body.youtube_title);


  // Accordion "Pengaturan Tambahan" → channel_name, category, title_playlist_id, thumbnail_playlist_id
  const channelNameValue = scalar(body.channel_name);
  const categoryValue = scalar(body.category) || 'Music';
  // Title/thumbnail/rotation groups were validated by postedRefs()
  // above (junk, wrong type, missing, or another admin's group all
  // reject); rotation groups are stored on the schedule (fase 2).
  const titlePlaylistInput = refs.ids.title_playlist_id;
  const thumbPlaylistInput = refs.ids.thumbnail_playlist_id;

  const effectiveName = sessionName || youtubeTitle || ('Live ' + (channelNameValue || 'Stream'));
  const effectiveKey = streamKeyInput;

  // ---- 2. Validate (no DB writes yet) --------------------------------------
  let effectiveStreamId = streamIdInput;
  let newStream = null; // params for the stream row, when one must be created
  let identity = { streamId: effectiveStreamId, plainKey: null, rtmpUrl: null };

  if (effectiveStreamId) {
    const existing = db.prepare('SELECT * FROM streams WHERE id=?').get(effectiveStreamId);
    if (!existing) return fail('Stream+tidak+ditemukan');
    // The stored combination itself must be valid: a legacy stream
    // with a mismatched playlist/title/thumbnail group must not gain
    // a schedule just because no playlist fields were posted with it.
    const storedRefError = playlistRefError(db, existing);
    if (storedRefError) {
      return fail(encodeURIComponent(storedRefError
        + '. Perbaiki pilihan playlist stream ini dulu, baru buat jadwal.'));
    }
    // Same for a legacy ghost/unverified audio track, and for an
    // audio_id posted alongside (not applied, but never ignored).
    const storedAudioError = audioRefError(existing.audio_id,
      ' Perbaiki pilihan audio stream ini dulu, baru buat jadwal.');
    if (storedAudioError) return fail(encodeURIComponent(storedAudioError));
    const postedAudioError = audioRefError(audioIdInput);
    if (postedAudioError) return fail(encodeURIComponent(postedAudioError));
    // Playlist fields posted alongside an existing stream are not
    // applied, but postedRefs() above already rejected any junk or
    // mismatched combination loudly instead of ignoring it.
    if (eventConfig.autoYoutubeEvent && existing.platform !== 'youtube') {
      return fail(encodeURIComponent(
        'Event otomatis hanya untuk platform YouTube. Tidak ada yang disimpan.'));
    }
    identity = eventConfig.autoYoutubeEvent
      ? { streamId: effectiveStreamId, plainKey: null, keyEnc: null, rtmpUrl: null }
      : {
        streamId: effectiveStreamId,
        plainKey: decryptSecret(existing.stream_key),
        keyEnc: existing.stream_key,
        rtmpUrl: existing.rtmp_url,
      };
  } else {
    if (!effectiveName || (!effectiveKey && !eventConfig.autoYoutubeEvent)) {
      return fail(encodeURIComponent(eventConfig.autoYoutubeEvent
        ? 'Nama sesi harus diisi'
        : 'Nama sesi dan stream key harus diisi'));
    }
    if (eventConfig.autoYoutubeEvent && platformInput && platformInput !== 'youtube') {
      return fail(encodeURIComponent(
        'Event otomatis hanya untuk platform YouTube. Tidak ada yang disimpan.'));
    }

    const vid = videoIdInput;
    const plid = playlistIdInput;
    if (!vid && !plid) {
      return fail('Pilih+video+atau+playlist');
    }

    let effectiveVideoId = vid;
    if (plid) {
      const plRow = db.prepare('SELECT id, type, user_id FROM playlists WHERE id=?').get(plid);
      if (!plRow || (plRow.type !== 'video' && plRow.type !== 'muxing') || !playlistAccessible(req, plid)) {
        return fail('Playlist+tidak+ditemukan');
      }
    }
    if (plid && !vid) {
      const first = db.prepare(`SELECT video_id FROM playlist_items
        WHERE playlist_id=? ORDER BY position ASC LIMIT 1`).get(plid);
      if (!first) return fail('Playlist+masih+kosong');
      effectiveVideoId = first.video_id;
    }
    if (vid && !db.prepare('SELECT id FROM videos WHERE id=?').get(vid)) {
      return fail('Video+tidak+ditemukan');
    }
    const newAudioError = audioRefError(audioIdInput);
    if (newAudioError) return fail(encodeURIComponent(newAudioError));
    if (titlePlaylistInput &&
        (!db.prepare("SELECT id FROM playlists WHERE id=? AND type='title'").get(titlePlaylistInput) || !playlistAccessible(req, titlePlaylistInput))) {
      return fail('Title+playlist+tidak+ditemukan');
    }
    if (thumbPlaylistInput &&
        (!db.prepare("SELECT id FROM playlists WHERE id=? AND type='thumbnail'").get(thumbPlaylistInput) || !playlistAccessible(req, thumbPlaylistInput))) {
      return fail('Thumbnail+playlist+tidak+ditemukan');
    }

    const safePlatform = platformInput || 'youtube';
    const effectiveRtmpUrl = (rtmpUrlInput || (PRESETS[safePlatform] && PRESETS[safePlatform].url) || '').trim();
    // Same RTMP validation as stream create/edit: no credentials in the
    // URL (user:pass@host, ?token=) — the key has its own field.
    try {
      assertValidRtmpUrl(effectiveRtmpUrl);
    } catch (err) {
      return fail(encodeURIComponent(err.message));
    }
    const mode = parsePlaylistMode(playlistMode);
    if (mode === undefined) {
      return fail(encodeURIComponent('Mode playlist tidak valid'));
    }
    const safeVol = (Number.isFinite(audioVolumeInput) && audioVolumeInput >= 0 && audioVolumeInput <= 10)
      ? String(audioVolumeInput) : '0.3';

    identity = eventConfig.autoYoutubeEvent
      ? { streamId: null, plainKey: null, keyEnc: null, rtmpUrl: null }
      : { streamId: null, plainKey: effectiveKey, rtmpUrl: effectiveRtmpUrl };
    newStream = {
      plid,
      values: [
        effectiveName,
        effectiveVideoId,
        plid,
        titlePlaylistInput,
        thumbPlaylistInput,
        channelNameValue || null,
        categoryValue,
        safePlatform,
        effectiveRtmpUrl,
        effectiveKey ? encryptSecret(effectiveKey) : '',
        plid ? 0 : (loopVideoInput ? 1 : 0),
        0, // re_encode = 0 (copy mode)
        '4500k',
        2,
        'veryfast',
        audioIdInput,
        safeVol,
        // Explicit overlay mode (Pengaturan Tambahan) wins; otherwise the
        // playlist "suara asli video" choice maps onto audio_mode.
        (audioModeInput === 'mix' || audioModeInput === 'replace')
          ? audioModeInput
          : (videoAudioSource === 'mix' ? 'mix' : (videoAudioSource === 'keep' ? 'keep' : 'replace')),
        // Per-stream playlist mode; the shared playlist is never mutated.
        plid && mode ? mode.shuffle : null,
        plid && mode ? mode.loop : null,
      ],
    };
  }

  // Timing: explicit validation (jam kosong, durasi 0/negatif/>7 hari,
  // jam stop kosong mode tetap, sekali jalan lampau) — no silent defaults.
  const timing = parseScheduleTiming(body, tz);
  if (timing.error) return fail(encodeURIComponent(timing.error));

  // Channel event harus tervalidasi segar sebelum jadwal disimpan.
  const channelError = await freshChannelError(eventConfig);
  if (channelError) return fail(encodeURIComponent(channelError));

  // Round 25 mayor: creating a schedule (existing stream, or
  // a new stream with the same url+key) while a marked row's
  // stream is not proven stopped armed a second push over
  // the stream that failed to stop. Reject with the resume
  // wording, insert nothing (stream row included). A
  // proven-stopped mark does not block.
  if (markedLiveCandidate(identity)) {
    return fail(encodeURIComponent(
      stopFailedMark.markedLiveMessage('Tidak ada yang disimpan.')));
  }

  // Overlap: never two active schedules live at once on the same stream or
  // the same RTMP url + stream key.
  const conflict = findScheduleConflict(timingCandidate(timing), identity, null, tz);
  if (conflict) return fail(encodeURIComponent(conflictMessage(conflict)));

  // ---- 3. Persist atomically ----------------------------------------------
  // Stream row + schedule row succeed or fail together, so a failing
  // schedule insert can never leave an orphan `streams` row.
  const persist = db.transaction(() => {
    if (newStream) {
      const insertStream = db.prepare(`INSERT INTO streams
        (name, video_id, playlist_id, title_playlist_id, thumbnail_playlist_id, channel_name, category, platform, rtmp_url, stream_key, loop_video,
         re_encode, video_bitrate, keyframe_interval, preset, audio_id, audio_volume, audio_mode, playlist_shuffle, playlist_loop)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(...newStream.values);
      effectiveStreamId = Number(insertStream.lastInsertRowid);
    }

    const eventCols = eventConfigColumns(eventConfig);
    const eventNames = Object.keys(eventCols);
    db.prepare(`INSERT INTO schedules
      (stream_id, start_at, stop_at, status, schedule_type, daily_time_start, daily_time_stop, mode_duration, duration_hours, repeat_days, date_range_start, date_range_end, playlist_pattern, paused${eventNames.length ? ', ' + eventNames.join(', ') : ''})
      VALUES (?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, 0${eventNames.length ? ', ' + eventNames.map(() => '?').join(', ') : ''})`).run(
      effectiveStreamId,
      timing.startIso,
      timing.stopIso,
      timing.sType,
      timing.dailyTimeStart,
      timing.dailyTimeStop,
      timing.modeDuration,
      timing.durationHours,
      timing.safeRepeatDays,
      timing.dateRangeStart,
      timing.dateRangeEnd,
      'all', // playlist_pattern is not applied; never store a fake pattern
      ...eventNames.map((n) => eventCols[n]),
    );
  });

  try {
    persist();
  } catch (err) {
    console.error('[schedules] create failed (rolled back):', err.message);
    return fail(encodeURIComponent('Gagal menyimpan jadwal. Tidak ada data yang tersimpan.'));
  }

  res.redirect('/schedules?notice=' + encodeURIComponent('Sesi live terjadwal berhasil dibuat'));
});


// Round 22/23: schedule actions address ONE physical row.
// WHERE id=? updated/deleted every duplicate-id twin and
// never matched NULL/int64 ids exactly. The UI now posts to
// /schedules/by-token/<action> with the prefill token naming
// the row it showed, so NULL, negative, int64 and duplicate
// ids all work and never hit a twin. The legacy
// /schedules/:id/<action> URL stays for normal (and now
// exact negative/int64) ids: with a token it pins the row,
// without the field a duplicated id is ambiguous and rejected
// honestly, and a PRESENT-but-empty token field is a stale/
// unidentifiable form — rejected, never a legacy guess.
// Returns { sch, identity } or { error }.
function resolveScheduleAction(req) {
  const identity = resolveRowIdentity(db, 'schedules');
  const byToken = typeof req.path === 'string'
    && req.path.startsWith('/by-token/');
  const tzError = scheduleTzError(req.body || {});
  if (tzError) return { error: tzError };
  let rows;
  if (byToken) {
    rows = db.prepare('SELECT '
      + (identity ? identity.selectSql() + ', ' : '')
      + '* FROM schedules')
      .safeIntegers(true).all().map(normalizeRow);
  } else {
    const idExact = parseExactId(req.params.id);
    if (idExact === null) return { error: 'Jadwal tidak ditemukan' };
    rows = db.prepare('SELECT '
      + (identity ? identity.selectSql() + ', ' : '')
      + '* FROM schedules WHERE id IS ?')
      .safeIntegers(true).all(idExact).map(normalizeRow);
    if (!rows.length) return { error: 'Jadwal tidak ditemukan' };
  }
  const tokenRaw = req.body ? req.body.schedule_token : undefined;
  if (tokenRaw !== undefined && tokenRaw !== null
    && typeof tokenRaw !== 'string') {
    return { error: 'Penanda jadwal tidak valid. Muat ulang '
      + 'halaman lalu coba lagi. Tidak ada yang diubah.' };
  }
  const token = typeof tokenRaw === 'string' ? tokenRaw.trim() : '';
  let sch = null;
  if (token) {
    const matched = matchRowToken(identity, rows, token,
      { tz: appTz() });
    if (!matched.row) {
      return { error: 'Jadwal yang ditampilkan sudah berubah '
        + 'atau tidak ada lagi. Muat ulang halaman untuk melihat '
        + 'jadwal terbaru. Tidak ada yang diubah.' };
    }
    sch = matched.row;
  } else if (tokenRaw !== undefined || byToken) {
    return { error: 'Jadwal ini tidak bisa diidentifikasi '
      + 'sebagai satu baris pasti dari formulir ini, jadi tidak '
      + 'diubah/dihapus agar jadwal lain tidak ikut kena. '
      + 'Muat ulang halaman Jadwal lalu gunakan tombol pada '
      + 'jadwal yang dimaksud.' };
  } else if (rows.length > 1) {
    return { error: 'Ada lebih dari satu jadwal dengan id yang '
      + 'sama, jadi aksi ini ambigu dan tidak dijalankan agar '
      + 'jadwal lain tidak ikut kena. Muat ulang halaman Jadwal '
      + 'lalu gunakan tombol pada jadwal yang dimaksud.' };
  } else {
    sch = rows[0];
  }
  if (!identity || !identity.hasValues(sch)
    || !identity.isUnique(db, sch)) {
    return { error: 'Jadwal ini tidak bisa diidentifikasi '
      + 'sebagai satu baris pasti, jadi tidak diubah/dihapus '
      + 'agar jadwal lain tidak ikut kena.' };
  }
  return { sch, identity };
}
function updateScheduleRow(identity, sch, setSql, params) {
  return db.prepare('UPDATE schedules SET ' + setSql
    + ' WHERE ' + identity.whereSql())
    .run(...params, ...identity.values(sch)).changes;
}

// ---- Round 23 Mayor B: Edit Jadwal unchanged-aware ----------
// The modal's browser prefill is NOT the stored value for
// legacy garbage/NULL/default rows: a garbage date range, a
// 'banana' repeat token, a NULL type (shown daily), a weekly
// type or banana mode (select shows empty), a banana duration
// and a garbage stop all prefill blank/default/subset. Saving
// the modal untouched used to rewrite the row from that
// representation — occurrence shifted from 2099 to today,
// ranges/repeat cleaned, type/mode converted, garbage stop
// became NULL/unbounded. So every field is compared against
// its BROWSER PREFILL representation: reposting it (or an
// exact-epoch equivalent) is unchanged and the row stays
// byte-exact; only a field the user actually changed is an
// explicit new value, and an explicit change that would need
// an unreadable unchanged field's semantics (garbage range,
// empty type/mode, missing stop/duration) is rejected asking
// for that field to be fixed, never silently defaulted.
const SCHEDULE_EDIT_FIELDS = [
  'schedule_type', 'mode_duration', 'daily_time_start',
  'daily_time_stop', 'duration_hours', 'repeat_days',
  'date_range_start', 'date_range_end', 'start_at', 'stop_at',
];
function timePrefill(v) {
  if (typeof v !== 'string') return '';
  const m = /^(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?$/.exec(v);
  if (!m || +m[1] > 23 || +m[2] > 59
    || (m[3] !== undefined && +m[3] > 59)) return '';
  const sec = m[3] === undefined ? 0 : +m[3];
  const frac = (m[4] || '').replace(/0+$/, '');
  if (!sec && !frac) return m[1] + ':' + m[2];
  return m[1] + ':' + m[2] + ':' + String(sec).padStart(2, '0')
    + (frac ? '.' + frac : '');
}
function scheduleEditPrefill(sch, tz) {
  const type = ['once', 'daily', 'days'].includes(sch.schedule_type)
    ? sch.schedule_type
    : (sch.schedule_type == null || sch.schedule_type === ''
      ? 'daily' : '');
  const mode = ['fixed', 'duration'].includes(sch.mode_duration)
    ? sch.mode_duration
    : (sch.mode_duration == null || sch.mode_duration === ''
      ? 'fixed' : '');
  const repeatTokens = (typeof sch.repeat_days === 'string'
    || typeof sch.repeat_days === 'number'
    || typeof sch.repeat_days === 'bigint')
    ? String(sch.repeat_days).split(',') : [];
  const repeat = ['1', '2', '3', '4', '5', '6', '0']
    .filter((d) => repeatTokens.includes(d)).join(',');
  const duration = (typeof sch.duration_hours === 'number'
    && Number.isFinite(sch.duration_hours))
    ? String(sch.duration_hours)
    : (typeof sch.duration_hours === 'string'
      && /^-?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/
        .test(sch.duration_hours.trim())
      ? sch.duration_hours.trim() : '');
  const range = (v) => (typeof v === 'string' && isRealYmd(v) ? v : '');
  return {
    schedule_type: type,
    mode_duration: mode,
    daily_time_start: timePrefill(sch.daily_time_start),
    daily_time_stop: timePrefill(sch.daily_time_stop),
    duration_hours: duration,
    repeat_days: repeat,
    date_range_start: range(sch.date_range_start),
    date_range_end: range(sch.date_range_end),
    start_at: formatUTCToLocalInput(sch.start_at, tz),
    stop_at: formatUTCToLocalInput(sch.stop_at, tz),
  };
}
function planScheduleEdit(sch, body, tz, now = new Date()) {
  const prefill = scheduleEditPrefill(sch, tz);
  const posted = {};
  const present = {};
  const changed = {};
  for (const field of SCHEDULE_EDIT_FIELDS) {
    present[field] = body != null && body[field] !== undefined;
    if (!present[field]) { changed[field] = false; continue; }
    const raw = body[field];
    if (raw === null) posted[field] = '';
    else if (typeof raw === 'string') posted[field] = raw.trim();
    else if (typeof raw === 'number' || typeof raw === 'bigint') {
      posted[field] = String(raw);
    } else {
      // Array/object/boolean: never a browser prefill; mark
      // changed so generic validation rejects it, not skipped.
      posted[field] = null;
      changed[field] = true;
      continue;
    }
    if (field === 'start_at' || field === 'stop_at') {
      if (posted[field] === prefill[field]) {
        changed[field] = false;
      } else {
        // Exact-epoch repost (seconds typed via API) is also
        // unchanged, never a truncation/rewrite.
        const postedMs = posted[field]
          ? parseScheduleTime(parseLocalToUTC(posted[field], tz))
          : null;
        changed[field] = !(postedMs !== null
          && postedMs === parseScheduleTime(sch[field]));
      }
    } else if (field === 'daily_time_start'
      || field === 'daily_time_stop') {
      // Minute truncation of a seconds prefill is unchanged.
      changed[field] = !(posted[field] === prefill[field]
        || (prefill[field].length > 5
          && posted[field] === prefill[field].slice(0, 5)));
    } else if (field === 'duration_hours') {
      const a = posted[field] === '' ? null : Number(posted[field]);
      const b = prefill[field] === '' ? null : Number(prefill[field]);
      changed[field] = !(a === b
        || (a !== null && b !== null
          && Number.isFinite(a) && a === b));
    } else if (field === 'repeat_days') {
      const setOf = (v) => new Set(String(v || '').split(',')
        .map((t) => t.trim()).filter(Boolean));
      const a = setOf(posted[field]);
      const b = setOf(prefill[field]);
      changed[field] = a.size !== b.size
        || [...a].some((d) => !b.has(d));
    } else {
      changed[field] = posted[field] !== prefill[field];
    }
  }
  // Fields generic validation may skip: absent or exact
  // prefill reposts (seconds times, negative duration, empty
  // type/mode) that strict shape rules would otherwise reject
  // on an untouched save. Changed fields stay strict.
  const skipFields = SCHEDULE_EDIT_FIELDS.filter((f) => !changed[f]);
  const finalType = changed.schedule_type
    ? posted.schedule_type : prefill.schedule_type;
  const finalMode = changed.mode_duration
    ? posted.mode_duration : prefill.mode_duration;
  let relevant;
  if (finalType === 'once') {
    relevant = ['schedule_type', 'start_at', 'stop_at'];
  } else if (finalType === 'daily' || finalType === 'days') {
    relevant = ['schedule_type', 'daily_time_start', 'mode_duration',
      'date_range_start', 'date_range_end'];
    if (finalType === 'days') relevant.push('repeat_days');
    if (finalMode === 'fixed') relevant.push('daily_time_stop');
    else if (finalMode === 'duration') relevant.push('duration_hours');
    else relevant.push('daily_time_stop', 'duration_hours');
  } else {
    relevant = SCHEDULE_EDIT_FIELDS;
  }
  const changedRelevant = relevant.filter((f) => changed[f]);
  if (!changedRelevant.length) {
    return { unchanged: true, skipFields };
  }
  const failPlan = (error) => ({ error, skipFields });
  if (!['once', 'daily', 'days'].includes(finalType)) {
    return failPlan('Tipe jadwal tersimpan tidak terbaca. '
      + 'Pilih tipe jadwal yang benar dulu, baru simpan. '
      + 'Tidak ada yang disimpan.');
  }
  if (finalType === 'once') {
    let startIso;
    let startMs;
    if (changed.start_at) {
      startIso = posted.start_at
        ? parseLocalToUTC(posted.start_at, tz) : null;
      if (!startIso) {
        return failPlan('Waktu mulai harus diisi dengan waktu '
          + 'yang sah. Tidak ada yang disimpan.');
      }
      startMs = parseScheduleTime(startIso);
      if (startMs < now.getTime() - 60 * 1000) {
        return failPlan('Waktu mulai sudah lewat. Pilih waktu '
          + 'di masa depan. Tidak ada yang disimpan.');
      }
    } else {
      startMs = parseScheduleTime(sch.start_at);
      if (startMs === null) {
        return failPlan('Waktu mulai jadwal tersimpan tidak '
          + 'terbaca. Isi waktu mulai baru dulu, baru simpan. '
          + 'Tidak ada yang disimpan.');
      }
      startIso = sch.start_at; // exact stored shape preserved
    }
    let stopValue;
    if (changed.stop_at) {
      if (!posted.stop_at) {
        stopValue = null; // explicit clear = manual stop
      } else {
        stopValue = parseLocalToUTC(posted.stop_at, tz);
        if (!stopValue) {
          return failPlan('Format waktu selesai tidak valid. '
            + 'Tidak ada yang disimpan.');
        }
        const stopMs = parseScheduleTime(stopValue);
        if (stopMs <= startMs) {
          return failPlan('Waktu selesai harus setelah waktu '
            + 'mulai. Tidak ada yang disimpan.');
        }
        if (stopMs - startMs > MAX_DURATION_HOURS * 3600 * 1000) {
          return failPlan('Durasi live maksimal '
            + (MAX_DURATION_HOURS / 24)
            + ' hari. Tidak ada yang disimpan.');
        }
      }
    } else {
      // Unchanged stop keeps its exact stored value — valid,
      // NULL, or garbage (blank prefill is not "manual stop").
      stopValue = sch.stop_at === undefined ? null : sch.stop_at;
      const stopMs = stopValue == null
        ? null : parseScheduleTime(stopValue);
      // Round 24 minor: an explicit change (start/type) with
      // an unchanged garbage stop used to save as pending the
      // scheduler then refuses to run, while the user thinks
      // it will fire. Ask for the stop to be fixed (or
      // explicitly cleared for manual stop) instead. An
      // untouched save stays a byte-exact no-op above.
      if (stopValue != null && stopMs === null) {
        return failPlan('Waktu selesai jadwal tersimpan tidak '
          + 'terbaca (kolom kosong di formulir bukan stop '
          + 'manual). Isi waktu selesai yang sah dulu, baru '
          + 'simpan perubahan ini. Tidak ada yang disimpan.');
      }
      if (changed.start_at && stopMs !== null
        && (stopMs <= startMs
          || stopMs - startMs > MAX_DURATION_HOURS * 3600 * 1000)) {
        return failPlan('Waktu selesai tersimpan tidak sesudah '
          + 'waktu mulai baru (atau terlalu jauh). Perbaiki waktu '
          + 'selesai juga. Tidak ada yang disimpan.');
      }
    }
    const values = {
      schedule_type: 'once', start_at: startIso, stop_at: stopValue,
    };
    return { values, candidate: { ...sch, ...values }, skipFields };
  }
  // Recurring (daily | days).
  if (!['fixed', 'duration'].includes(finalMode)) {
    return failPlan('Mode durasi tersimpan tidak terbaca. '
      + 'Pilih mode durasi yang benar dulu, baru simpan. '
      + 'Tidak ada yang disimpan.');
  }
  const dailyStart = changed.daily_time_start
    ? posted.daily_time_start
    : (isValidTime(sch.daily_time_start) ? sch.daily_time_start : null);
  if (!isValidTime(dailyStart)) {
    return failPlan('Jam mulai harian tersimpan tidak terbaca. '
      + 'Isi jam mulai baru dulu, baru simpan. '
      + 'Tidak ada yang disimpan.');
  }
  let dailyStop = null;
  let durationHours = null;
  if (finalMode === 'fixed') {
    dailyStop = changed.daily_time_stop
      ? posted.daily_time_stop
      : (isValidTime(sch.daily_time_stop) ? sch.daily_time_stop : null);
    if (!isValidTime(dailyStop)) {
      return failPlan('Jam stop harus diisi pada mode Tetap. '
        + 'Jam stop tersimpan kosong/tidak terbaca, jadi isi '
        + 'jam stop baru dulu. Tidak ada yang disimpan.');
    }
  } else {
    durationHours = changed.duration_hours
      ? Number(posted.duration_hours)
      : Number(prefill.duration_hours);
    if (!Number.isFinite(durationHours) || durationHours <= 0
      || durationHours > MAX_DURATION_HOURS) {
      return failPlan('Durasi (jam) harus diisi lebih dari 0 '
        + 'dan maksimal ' + MAX_DURATION_HOURS + ' jam. '
        + 'Tidak ada yang disimpan.');
    }
  }
  let repeatSemantic = prefill.repeat_days || null;
  if (finalType === 'days') {
    if (changed.repeat_days) {
      repeatSemantic = posted.repeat_days || null;
    } else if (typeof sch.repeat_days === 'string') {
      // The scheduler trims repeat tokens, the day buttons do
      // not: stored '1, 3' displays only Monday but would
      // advance on Wednesday too. An explicit change must
      // reselect the days instead of preserving that split.
      const schedulerSet = new Set(sch.repeat_days.split(',')
        .map((t) => t.trim()).filter((t) => /^[0-6]$/.test(t)));
      const shownSet = new Set(prefill.repeat_days
        ? prefill.repeat_days.split(',') : []);
      if (schedulerSet.size !== shownSet.size
        || [...schedulerSet].some((d) => !shownSet.has(d))) {
        return failPlan('Pilihan hari tersimpan tidak terbaca '
          + 'persis seperti yang ditampilkan. Pilih ulang hari '
          + 'live-nya dulu, baru simpan. Tidak ada yang disimpan.');
      }
    }
    if (!repeatSemantic) {
      return failPlan('Pilih minimal satu hari live. '
        + 'Tidak ada yang disimpan.');
    }
  }
  const rangeValue = (field) => {
    if (changed[field]) return posted[field] || null;
    const stored = sch[field];
    if (stored == null || stored === '') return null;
    return isRealYmd(stored) ? stored : undefined;
  };
  const dateRangeStart = rangeValue('date_range_start');
  const dateRangeEnd = rangeValue('date_range_end');
  if (dateRangeStart === undefined || dateRangeEnd === undefined) {
    return failPlan('Rentang tanggal jadwal tersimpan tidak '
      + 'terbaca (tampil kosong). Isi tanggal mulai dan '
      + 'berakhir yang sah untuk memperbaikinya, baru simpan '
      + 'perubahan lain. Tidak ada yang disimpan.');
  }
  if (dateRangeStart && dateRangeEnd && dateRangeEnd < dateRangeStart) {
    return failPlan('Tanggal berakhir jadwal sebelum tanggal '
      + 'mulai jadwal. Tidak ada yang disimpan.');
  }
  const occ = computeNextOccurrence({
    scheduleType: finalType, dailyTimeStart: dailyStart,
    dailyTimeStop: dailyStop, modeDuration: finalMode,
    durationHours, repeatDays: repeatSemantic,
    dateRangeStart, dateRangeEnd, tz, refTime: now,
  });
  if (!occ) {
    return failPlan('Jadwal sudah melewati tanggal berakhir '
      + 'atau tidak ada hari yang valid. Tidak ada yang disimpan.');
  }
  const values = {
    schedule_type: finalType,
    daily_time_start: changed.daily_time_start
      ? posted.daily_time_start : sch.daily_time_start,
    mode_duration: finalMode,
    start_at: occ.startIso,
    stop_at: occ.stopIso,
    date_range_start: changed.date_range_start
      ? (posted.date_range_start || null) : sch.date_range_start,
    date_range_end: changed.date_range_end
      ? (posted.date_range_end || null) : sch.date_range_end,
  };
  if (finalMode === 'fixed') {
    values.daily_time_stop = changed.daily_time_stop
      ? posted.daily_time_stop : sch.daily_time_stop;
  } else {
    values.duration_hours = changed.duration_hours
      ? Number(posted.duration_hours) : sch.duration_hours;
  }
  if (finalType === 'days') {
    // Unchanged repeat keeps its exact stored text (a garbage
    // token included); occurrence uses the valid subset.
    values.repeat_days = changed.repeat_days
      ? posted.repeat_days : sch.repeat_days;
  }
  const candidate = {
    ...sch, ...values,
    daily_time_start: dailyStart, daily_time_stop: dailyStop,
    duration_hours: durationHours, repeat_days: repeatSemantic,
    date_range_start: dateRangeStart, date_range_end: dateRangeEnd,
  };
  return { values, candidate, skipFields };
}

// Toggle pause/resume schedule. Pausing a LIVE schedule stops the stream:
// previously only the row changed and RTMP kept pushing without a schedule.
async function toggleSchedule(req, res) {
  const resolved = resolveScheduleAction(req);
  if (resolved.error) {
    return res.redirect('/schedules?error='
      + encodeURIComponent(resolved.error));
  }
  const { sch, identity: rowIdentity } = resolved;
  const tz = appTz();
  const fail = (msg) => res.redirect('/schedules?error=' + encodeURIComponent(msg));

  const writeRow = (setSql, params) => {
    try {
      return updateScheduleRow(rowIdentity, sch, setSql, params) === 1;
    } catch (e) {
      console.error('[schedules] toggle write failed:', e.message);
      return false;
    }
  };
  if (!sch.paused) {
    // DB first, then stop (round 23): a failed write must not
    // leave a stopped stream behind a still-live schedule.
    const ownsLive = scheduleOwnsLiveRun(sch);
    // Round 24: a marked row that is somehow unpaused again
    // (legacy/manual) still owes a stop; pausing it must
    // retry that stop, never report a quiet pause over a
    // live stream or drop the mark.
    const marked = hasStopFailedMark(sch);
    const otherLive = marked && !ownsLive
      && otherLiveScheduleExists(sch);
    const retryStop = marked && !ownsLive && !otherLive
      && !streamLiveState(sch).provenStopped;
    if (!writeRow("paused=1, status='cancelled'", [])) {
      return fail('Gagal mem-pause jadwal. Tidak ada yang diubah '
        + 'dan stream tidak dihentikan. Coba lagi.');
    }
    if (otherLive && !streamLiveState(sch).provenStopped) {
      return fail('Jadwal sudah di-pause, tapi stream-nya '
        + 'masih live dan kini dimiliki jadwal lain yang '
        + 'sedang berjalan, jadi tidak dihentikan dari sini. '
        + 'Tanda gagal-stop dipertahankan; gunakan Coba '
        + 'Hentikan Lagi setelah jadwal pemiliknya selesai.');
    }
    const stop = stopLiveStreamAfterDb(sch, ownsLive || retryStop);
    if (stop.failed) {
      markStopFailed(rowIdentity, sch);
      return fail(stopFailedMessage('di-pause'));
    }
    if (marked && (stop.stopped
      || streamLiveState(sch).provenStopped)) {
      // Stream proven stopped: the mark may finally go.
      try { updateScheduleRow(rowIdentity, sch, 'last_error=NULL', []); }
      catch (_) { /* stale mark only; stream is stopped */ }
    }
    const eventError = await completeScheduleEvent(sch);
    if (eventError) {
      return fail('Jadwal sudah di-pause dan stream dihentikan, tapi '
        + 'event YouTube gagal diselesaikan: ' + eventError
        + ' Penyelesaian akan dicoba lagi otomatis; periksa juga '
        + 'YouTube Studio.');
    }
    return res.redirect('/schedules?notice=' + encodeURIComponent(
      stop.stopped
        ? 'Jadwal di-pause dan stream yang sedang live dihentikan'
        : 'Jadwal dihentikan sementara (Paused)'));
  }
  // A previous pause/cancel whose stop failed must not resume
  // over a stream that is still pushing (round 24: live is
  // checked for real, manager + DB, and an unprovable
  // unsafe/garbage stream_id blocks too; a marked twin on
  // the same stream/key blocks as well).
  if (stopFailedLive(sch)) {
    return fail('Stream jadwal ini masih live karena gagal '
      + 'dihentikan sebelumnya. Gunakan tombol Coba Hentikan '
      + 'Lagi pada jadwal ini, atau hentikan manual di Sesi '
      + 'Aktif dulu, baru aktifkan jadwal ini. '
      + 'Jadwal tetap di-pause.');
  }

  // Resuming. Identity for the overlap guard: this schedule's stream + key.
  const stream = streamForSchedule(sch);
  if (!stream) return fail('Stream terkait tidak ditemukan');
  if (markedLiveConflict(sch, rowIdentity, stream)) {
    return fail(stopFailedMark.markedLiveMessage(
      'Jadwal tetap di-pause.'));
  }
  // Resuming re-arms the schedule, so a legacy stream with a
  // mismatched stored playlist combination is rejected here too and
  // the schedule stays paused. (Pausing above stays always allowed.)
  const resumeRefError = playlistRefError(db, stream);
  if (resumeRefError) {
    return fail(resumeRefError
      + '. Perbaiki pilihan playlist stream ini dulu. Jadwal tetap di-pause.');
  }
  // Playlist/rotation fields posted with a resume are not applied,
  // but junk/wrong-type ones reject the resume instead of being
  // ignored. (Pausing above stays always allowed, fields or not.)
  const posted = validatePostedFields(db, req.body, { req });
  if (posted.error) return fail(posted.error + ' Jadwal tetap di-pause.');
  const refs = postedRefs(req);
  if (refs.error) return fail(refs.error + ' Jadwal tetap di-pause.');
  const resumeAudioError = audioRefError(stream.audio_id,
    ' Perbaiki pilihan audio stream ini dulu. Jadwal tetap di-pause.');
  if (resumeAudioError) return fail(resumeAudioError);
  // Resume mengaktifkan lagi event otomatis: konfigurasi tersimpan
  // divalidasi struktural + channel segar sebelum jadwal jalan.
  if (sch.auto_youtube_event) {
    const storedConfig = youtubeLive.configFromSchedule(sch);
    const configCheck = youtubeLive.validateEventConfig(db, storedConfig, {
      accessiblePlaylist: (id) => playlistAccessible(req, id),
    });
    if (configCheck.error) {
      return fail(configCheck.error + ' Jadwal tetap di-pause.');
    }
    const channelError = await freshChannelError(storedConfig);
    if (channelError) return fail(channelError + ' Jadwal tetap di-pause.');
  }
  const identity = sch.auto_youtube_event
    ? { streamId: sch.stream_id, plainKey: null, keyEnc: null, rtmpUrl: null }
    : {
      streamId: sch.stream_id,
      plainKey: decryptSecret(stream.stream_key),
      keyEnc: stream.stream_key,
      rtmpUrl: stream.rtmp_url,
    };

  // Recurring: advance to next valid future occurrence (never fire missed).
  if ((sch.schedule_type === 'daily' || sch.schedule_type === 'days') && sch.daily_time_start) {
    const occ = computeNextOccurrence({
      scheduleType: sch.schedule_type,
      dailyTimeStart: sch.daily_time_start,
      dailyTimeStop: sch.daily_time_stop,
      modeDuration: sch.mode_duration,
      durationHours: sch.duration_hours,
      repeatDays: sch.repeat_days,
      dateRangeStart: sch.date_range_start,
      dateRangeEnd: sch.date_range_end,
      tz,
      refTime: new Date(),
    });
    if (!occ) {
      if (!writeRow("paused=0, status='done', "
        + "last_error='Rentang tanggal telah berakhir'", [])) {
        return fail('Gagal mengubah jadwal. Jadwal tetap di-pause. Coba lagi.');
      }
      return res.redirect('/schedules?notice=' + encodeURIComponent('Jadwal sudah melewati tanggal berakhir'));
    }
    const candidate = { ...sch, start_at: occ.startIso, stop_at: occ.stopIso };
    const conflict = findScheduleConflict(candidate, identity, sch, tz);
    if (conflict) return fail(conflictMessage(conflict) + ' Jadwal tetap di-pause.');
    if (!writeRow("paused=0, status='pending', start_at=?, stop_at=?, "
      + 'last_error=NULL', [occ.startIso, occ.stopIso])) {
      return fail('Gagal mengaktifkan jadwal. Jadwal tetap di-pause. Coba lagi.');
    }
    return res.redirect('/schedules?notice=' + encodeURIComponent('Jadwal diaktifkan kembali'));
  }

  // One-time: a past start must not be revived into an immediate/zombie run.
  // Stored-time epoch semantics (round 20): space/no-zone = UTC,
  // offset honoured, impossible date rejected as unreadable —
  // never server-local or normalised to another day.
  const resumeStartMs = parseScheduleTime(sch.start_at);
  if (resumeStartMs === null) {
    return fail('Waktu mulai jadwal ini tidak terbaca sebagai waktu yang sah. Edit waktunya atau buat jadwal baru. Jadwal tetap di-pause.');
  }
  if (resumeStartMs <= Date.now()) {
    return fail('Jadwal sekali jalan ini sudah lewat dan tidak bisa diaktifkan lagi. Edit waktunya atau buat jadwal baru.');
  }
  // Round 21: resuming arms a run, so its stop must be
  // provable too; a garbage stop_at would run unbounded.
  if (sch.stop_at != null && parseScheduleTime(sch.stop_at) === null) {
    return fail('Waktu berhenti jadwal ini tidak terbaca sebagai waktu yang sah. Edit waktunya atau buat jadwal baru. Jadwal tetap di-pause.');
  }
  if (sch.stop_at != null
    && parseScheduleTime(sch.stop_at) <= resumeStartMs) {
    return fail('Waktu berhenti jadwal ini tidak sesudah waktu mulai. Edit waktunya atau buat jadwal baru. Jadwal tetap di-pause.');
  }
  const conflict = findScheduleConflict(sch, identity, sch, tz);
  if (conflict) return fail(conflictMessage(conflict) + ' Jadwal tetap di-pause.');
  if (!writeRow("paused=0, status='pending', last_error=NULL", [])) {
    return fail('Gagal mengaktifkan jadwal. Jadwal tetap di-pause. Coba lagi.');
  }
  res.redirect('/schedules?notice=' + encodeURIComponent('Jadwal diaktifkan kembali'));
}
router.post('/by-token/toggle', toggleSchedule);
router.post('/:id/toggle', toggleSchedule);

// Edit schedule timing + konfigurasi event otomatis/rotasi
// (nama/video/stream key manual tetap di Sesi Aktif).
async function editSchedule(req, res) {
  const resolved = resolveScheduleAction(req);
  if (resolved.error) {
    return res.redirect('/schedules?error='
      + encodeURIComponent(resolved.error));
  }
  const { sch, identity: rowIdentity } = resolved;
  const fail = (msg) => res.redirect('/schedules?error=' + encodeURIComponent(msg));
  if (['started', 'stopping', 'finishing'].includes(sch.status)) {
    return fail('Jadwal sedang live. Pause dulu atau tunggu selesai sebelum mengedit.');
  }
  // Editing re-arms/keeps the schedule, so a legacy stream with a
  // mismatched stored playlist combination is rejected before saving
  // (paused or not) instead of silently carrying the mismatch on.
  const stream = streamForSchedule(sch);
  if (!stream) return fail('Stream terkait tidak ditemukan');
  const editRefError = playlistRefError(db, stream);
  if (editRefError) {
    return fail(editRefError
      + '. Perbaiki pilihan playlist stream ini dulu, baru edit jadwal.');
  }
  // Edit only changes timing, but playlist/rotation fields posted
  // with it must still be valid ids of the right type: junk or a
  // wrong-type group rejects the edit (timing unchanged) instead of
  // being silently ignored while reporting success.
  const tz = appTz();
  // Round 23 Mayor B: plan against the browser prefill first,
  // so an untouched modal (garbage/NULL/default fields shown
  // blank/default) is unchanged and the row stays byte-exact.
  // Generic validation still runs for every other field and
  // for each field the user actually changed (skip = exact
  // prefill reposts only).
  const plan = planScheduleEdit(sch, req.body || {}, tz);
  const posted = validatePostedFields(db, req.body,
    { req, skip: plan.skipFields, allowAutoYoutubeEvent: true });
  if (posted.error) return fail(posted.error);
  const refs = postedRefs(req);
  if (refs.error) return fail(refs.error);
  // Form edit baru mengirim marker event_config_present; post lama
  // tanpa marker hanya mengubah waktu (konfigurasi event tersimpan
  // tidak disentuh).
  let eventConfig = null;
  let configChanged = false;
  if ((!req.body || req.body.event_config_present === undefined)
    && posted.booleans.auto_youtube_event === 1) {
    return fail('Event otomatis YouTube hanya bisa diubah dari '
      + 'formulir edit jadwal. Tidak ada yang disimpan.');
  }
  if (req.body && req.body.event_config_present !== undefined) {
    const eventParsed = parseEventConfig(req, posted, refs);
    if (eventParsed.error) return fail(eventParsed.error);
    eventConfig = eventParsed.config;
    if (eventConfig.autoYoutubeEvent
      && !scheduleColumnExists('youtube_account_id')) {
      return fail('Skema database belum termigrasi untuk event '
        + 'otomatis. Restart panel agar migrasi berjalan, lalu coba lagi.');
    }
    if (eventConfig.autoYoutubeEvent && stream.platform !== 'youtube') {
      return fail('Event otomatis hanya untuk platform YouTube. '
        + 'Tidak ada yang disimpan.');
    }
    configChanged = eventConfigChanged(sch, eventConfig);
  }
  const editAudioError = audioRefError(stream.audio_id,
    ' Perbaiki pilihan audio stream ini dulu, baru edit jadwal.');
  if (editAudioError) return fail(editAudioError);
  if (plan.error) return fail(plan.error);
  if (plan.unchanged && !configChanged) {
    return res.redirect('/schedules?notice='
      + encodeURIComponent('Jadwal tidak berubah'));
  }
  // Channel event tervalidasi segar sebelum perubahan disimpan.
  const effectiveConfig = eventConfig || youtubeLive.configFromSchedule(sch);
  const channelError = await freshChannelError(effectiveConfig);
  if (channelError) return fail(channelError);
  // Round 24 mayor: an explicit edit must not NULL the
  // stop-failed mark (the update below writes last_error=NULL)
  // while the stream is still live/unproven — resume then
  // passed over the pushing stream. Reject until the stop
  // is finished; a proven-stopped stream may clear the mark.
  if (stopFailedLive(sch)) {
    return fail(stopFailedBlockMessage('edit jadwal ini'));
  }
  // Round 25: an explicit edit of a twin (same stream/key as
  // a marked row not proven stopped) must not re-arm it over
  // the still-pushing stream either; unchanged saves already
  // returned above and stay untouched.
  if (markedLiveConflict(sch, rowIdentity, stream)) {
    return fail(stopFailedMark.markedLiveMessage(
      'Tidak ada yang disimpan.'));
  }

  // A paused schedule may be edited into a conflicting slot (resume is the
  // guard); an active one must not be edited into a conflict.
  if (!sch.paused) {
    const conflict = findScheduleConflict(
      plan.candidate || sch,
      effectiveConfig.autoYoutubeEvent
        ? { streamId: sch.stream_id, plainKey: null, keyEnc: null, rtmpUrl: null }
        : {
          streamId: sch.stream_id,
          plainKey: decryptSecret(stream.stream_key),
          keyEnc: stream.stream_key,
          rtmpUrl: stream.rtmp_url,
        }, sch, tz);
    if (conflict) return fail(conflictMessage(conflict));
  }

  // Only the planned columns move: unchanged garbage/default
  // fields and irrelevant-section fields keep their exact
  // stored values instead of a full-row rewrite. Kolom event
  // hanya bergerak bila konfigurasi event benar-benar berubah.
  const values = { ...(plan.values || {}) };
  if (configChanged) Object.assign(values, eventConfigColumns(eventConfig));
  const cols = Object.keys(values);
  let updated;
  try {
    updated = updateScheduleRow(rowIdentity, sch,
      cols.map((c) => c + '=?').join(', ')
      + ', status=?, last_error=NULL',
      [...cols.map((c) => values[c]),
        sch.paused ? 'cancelled' : 'pending']);
  } catch (e) {
    console.error('[schedules] edit write failed:', e.message);
    return fail('Gagal menyimpan jadwal. Tidak ada yang diubah. Coba lagi.');
  }
  if (updated !== 1) return fail('Jadwal tidak ditemukan');
  res.redirect('/schedules?notice=' + encodeURIComponent('Jadwal berhasil diubah'));
}
router.post('/by-token/edit', editSchedule);
router.post('/:id/edit', editSchedule);

// Duplicate schedule and stream. The copy carries the SAME stream key, so it
// is created PAUSED: two active schedules must never push one key at once.
// Resuming it is blocked while the original (or any same-key schedule) is
// active at an overlapping time.
function duplicateSchedule(req, res) {
  const resolved = resolveScheduleAction(req);
  if (resolved.error) {
    return res.redirect('/schedules?error='
      + encodeURIComponent(resolved.error));
  }
  const { sch, identity: rowIdentity } = resolved;
  const fail = (msg) => res.redirect('/schedules?error=' + encodeURIComponent(msg));

  const stream = streamForSchedule(sch);
  if (!stream) return fail('Stream terkait tidak ditemukan');
  // Round 24: duplicating a marked live row made a clean
  // paused copy with the same key that could resume and push
  // twice. Finish the stop first.
  if (stopFailedLive(sch)) {
    return fail(stopFailedBlockMessage('duplikasi jadwal ini'));
  }
  // Round 25: duplicating an unmarked twin while another
  // marked row (same stream/key) is not proven stopped made
  // the same clean same-key copy round 24 rejected for the
  // marked row itself. Reject, insert nothing.
  if (markedLiveConflict(sch, rowIdentity, stream)) {
    return fail(stopFailedMark.markedLiveMessage(
      'Tidak ada yang disimpan.'));
  }
  // Never propagate a legacy mismatched playlist combination into a copy.
  const dupRefError = playlistRefError(db, stream);
  if (dupRefError) return fail(dupRefError + '. Perbaiki stream asalnya dulu sebelum menduplikasi jadwal.');
  // Playlist/rotation fields posted with a duplicate are not applied
  // to the copy, but junk/wrong-type ones reject it, not ignored.
  const posted = validatePostedFields(db, req.body, { req });
  if (posted.error) return fail(posted.error);
  const refs = postedRefs(req);
  if (refs.error) return fail(refs.error);
  const dupAudioError = audioRefError(stream.audio_id,
    ' Perbaiki pilihan audio stream asalnya dulu sebelum menduplikasi jadwal.');
  if (dupAudioError) return fail(dupAudioError);
  // Salinan PAUSE membawa konfigurasi event asal; konfigurasi rusak
  // (grup kosong/tipe salah/channel scope lama) tidak diteruskan.
  // Validasi segar channel terjadi saat salinan di-resume.
  if (sch.auto_youtube_event) {
    const configCheck = youtubeLive.validateEventConfig(
      db, youtubeLive.configFromSchedule(sch), {
        accessiblePlaylist: (id) => playlistAccessible(req, id),
      });
    if (configCheck.error) {
      return fail(configCheck.error + ' Perbaiki jadwal asal dulu sebelum menduplikasi.');
    }
  }

  let dupStartIso = sch.start_at;
  let dupStopIso = sch.stop_at;
  if ((sch.schedule_type === 'daily' || sch.schedule_type === 'days') && sch.daily_time_start) {
    const occ = computeNextOccurrence({
      scheduleType: sch.schedule_type,
      dailyTimeStart: sch.daily_time_start,
      dailyTimeStop: sch.daily_time_stop,
      modeDuration: sch.mode_duration,
      durationHours: sch.duration_hours,
      repeatDays: sch.repeat_days,
      dateRangeStart: sch.date_range_start,
      dateRangeEnd: sch.date_range_end,
      tz: appTz(),
      refTime: new Date(),
    });
    if (!occ) return fail('Jadwal sudah melewati tanggal berakhir, tidak bisa diduplikasi. Buat jadwal baru.');
    dupStartIso = occ.startIso;
    dupStopIso = occ.stopIso;
  } else if (parseScheduleTime(sch.start_at) === null) {
    return fail('Waktu mulai jadwal ini tidak terbaca sebagai waktu yang sah, tidak bisa diduplikasi. Edit waktunya atau buat jadwal baru.');
  } else if (parseScheduleTime(sch.start_at) <= Date.now()) {
    // Never duplicate a past one-time schedule into a pending zombie.
    return fail('Jadwal sekali jalan ini sudah lewat, tidak bisa diduplikasi. Buat jadwal baru dengan waktu mendatang.');
  } else if (sch.stop_at != null
    && parseScheduleTime(sch.stop_at) === null) {
    return fail('Waktu berhenti jadwal ini tidak terbaca sebagai waktu yang sah, tidak bisa diduplikasi. Edit waktunya atau buat jadwal baru.');
  } else if (sch.stop_at != null
    && parseScheduleTime(sch.stop_at)
      <= parseScheduleTime(sch.start_at)) {
    return fail('Waktu berhenti jadwal ini tidak sesudah waktu mulai, tidak bisa diduplikasi. Edit waktunya atau buat jadwal baru.');
  }

  // Stream copy + schedule copy are one unit of work (no orphan stream rows).
  const duplicate = db.transaction(() => {
    const insertStream = db.prepare(`INSERT INTO streams
      (name, video_id, playlist_id, title_playlist_id, thumbnail_playlist_id, channel_name, category, platform, rtmp_url, stream_key, loop_video,
       re_encode, video_bitrate, keyframe_interval, preset, audio_id, audio_volume, audio_mode, playlist_shuffle, playlist_loop)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      stream.name + ' (Copy)',
      stream.video_id,
      stream.playlist_id,
      stream.title_playlist_id,
      stream.thumbnail_playlist_id,
      stream.channel_name,
      stream.category,
      stream.platform,
      stream.rtmp_url,
      stream.stream_key,
      // A playlist stream must never carry loop_video=1 (locks ffmpeg on
      // the first video); don't propagate it from a legacy row either.
      stream.playlist_id ? 0 : stream.loop_video,
      stream.re_encode,
      stream.video_bitrate,
      stream.keyframe_interval,
      stream.preset,
      stream.audio_id,
      stream.audio_volume,
      stream.audio_mode,
      stream.playlist_shuffle === undefined ? null : stream.playlist_shuffle,
      stream.playlist_loop === undefined ? null : stream.playlist_loop,
    );

    const newStreamId = Number(insertStream.lastInsertRowid);

    const eventCols = eventConfigColumns(youtubeLive.configFromSchedule(sch));
    const eventNames = Object.keys(eventCols);
    db.prepare(`INSERT INTO schedules
      (stream_id, start_at, stop_at, status, schedule_type, daily_time_start, daily_time_stop, mode_duration, duration_hours, repeat_days, date_range_start, date_range_end, playlist_pattern, paused${eventNames.length ? ', ' + eventNames.join(', ') : ''})
      VALUES (?, ?, ?, 'cancelled', ?, ?, ?, ?, ?, ?, ?, ?, 'all', 1${eventNames.length ? ', ' + eventNames.map(() => '?').join(', ') : ''})`).run(
      newStreamId,
      dupStartIso,
      dupStopIso,
      sch.schedule_type,
      sch.daily_time_start,
      sch.daily_time_stop,
      sch.mode_duration,
      sch.duration_hours,
      sch.repeat_days,
      sch.date_range_start,
      sch.date_range_end,
      ...eventNames.map((n) => eventCols[n]),
    );
    // Kursor rotasi salinan mulai dari awal (default kolom 0/NULL),
    // bukan mewarisi posisi jadwal asal.
  });

  try {
    duplicate();
  } catch (err) {
    console.error('[schedules] duplicate failed (rolled back):', err.message);
    return fail('Gagal menduplikasi jadwal. Tidak ada data yang tersimpan.');
  }

  res.redirect('/schedules?notice=' + encodeURIComponent(
    sch.auto_youtube_event
      ? 'Jadwal diduplikasi dalam keadaan PAUSE beserta konfigurasi '
        + 'event otomatis/rotasinya (kursor rotasi mulai dari awal). '
        + 'Aktifkan salinan ini untuk menjalankannya.'
      : 'Jadwal diduplikasi dalam keadaan PAUSE karena stream key-nya sama persis dengan jadwal asal. ' +
        'Aktifkan setelah jadwal asal di-pause/dihapus, atau ganti stream key salinan ini di Sesi Aktif.'));
}
router.post('/by-token/duplicate', duplicateSchedule);
router.post('/:id/duplicate', duplicateSchedule);

async function cancelSchedule(req, res) {
  const resolved = resolveScheduleAction(req);
  if (resolved.error) {
    return res.redirect('/schedules?error='
      + encodeURIComponent(resolved.error));
  }
  const { sch, identity: rowIdentity } = resolved;
  const fail = (msg) => res.redirect('/schedules?error=' + encodeURIComponent(msg));
  const ownsLive = scheduleOwnsLiveRun(sch);
  // Round 24: cancel doubles as the stop-retry for a marked
  // row (the UI button "Coba Hentikan Lagi" posts here). It
  // finishes the stop only while no other schedule owns the
  // live run; with another owner it reports partial and
  // keeps the mark instead of a quiet success. A marked row
  // whose stream is already proven stopped clears the mark.
  const marked = hasStopFailedMark(sch);
  const otherLive = marked && !ownsLive
    && otherLiveScheduleExists(sch);
  const provenStopped = streamLiveState(sch).provenStopped;
  const retryStop = marked && !ownsLive && !otherLive
    && !provenStopped;
  let updated;
  try {
    updated = updateScheduleRow(rowIdentity, sch,
      "status='cancelled', paused=1", []);
  } catch (e) {
    console.error('[schedules] cancel write failed:', e.message);
    return fail('Gagal membatalkan jadwal. Tidak ada yang diubah '
      + 'dan stream tidak dihentikan. Coba lagi.');
  }
  if (updated !== 1) return fail('Jadwal tidak ditemukan');
  if (otherLive && !provenStopped) {
    return fail('Jadwal sudah dibatalkan, tapi stream-nya '
      + 'masih live dan kini dimiliki jadwal lain yang '
      + 'sedang berjalan, jadi tidak dihentikan dari sini. '
      + 'Tanda gagal-stop dipertahankan; gunakan Coba '
      + 'Hentikan Lagi setelah jadwal pemiliknya selesai, '
      + 'atau hentikan manual di Sesi Aktif.');
  }
  const stop = stopLiveStreamAfterDb(sch, ownsLive || retryStop);
  if (stop.failed) {
    markStopFailed(rowIdentity, sch);
    return fail(stopFailedMessage('dibatalkan'));
  }
  if (marked && (stop.stopped || provenStopped
    || streamLiveState(sch).provenStopped)) {
    try {
      updateScheduleRow(rowIdentity, sch, 'last_error=NULL', []);
    } catch (_) { /* stop already done; stale mark is cosmetic */ }
  }
  const eventError = await completeScheduleEvent(sch);
  if (eventError) {
    return fail('Jadwal sudah dibatalkan dan stream dihentikan, tapi '
      + 'event YouTube gagal diselesaikan: ' + eventError
      + ' Penyelesaian akan dicoba lagi otomatis; periksa juga '
      + 'YouTube Studio.');
  }
  res.redirect('/schedules?notice=' + encodeURIComponent(
    stop.stopped
      ? 'Jadwal dibatalkan dan stream yang sedang live dihentikan'
      : (marked
        ? 'Stream sudah berhenti; tanda gagal-stop dibersihkan '
          + 'dan jadwal dibatalkan'
        : 'Jadwal dibatalkan')));
}
router.post('/by-token/cancel', cancelSchedule);
router.post('/:id/cancel', cancelSchedule);

async function deleteSchedule(req, res) {
  const posted = validatePostedFields(db, req.body, { req });
  if (posted.error) {
    return res.redirect('/schedules?error=' + encodeURIComponent(posted.error));
  }
  // Delete is destructive, so playlist/rotation/list fields posted
  // with it are validated too (unlike cancel/pause, safe actions).
  const refs = postedRefs(req);
  if (refs.error) {
    return res.redirect('/schedules?error=' + encodeURIComponent(refs.error));
  }
  const resolved = resolveScheduleAction(req);
  if (resolved.error) {
    return res.redirect('/schedules?error='
      + encodeURIComponent(resolved.error));
  }
  const { sch, identity: rowIdentity } = resolved;
  const fail = (msg) => res.redirect('/schedules?error=' + encodeURIComponent(msg));
  const ownsLive = scheduleOwnsLiveRun(sch);
  // Round 24 mayor: deleting a PAUSED marked row used to
  // succeed silently while the stream kept pushing (only a
  // sole started/stopping/finishing owner was stopped, and
  // pause had already moved the row to cancelled). A marked
  // delete now retries the stop like cancel-retry first:
  // still failing (or another schedule owns the live run)
  // keeps the row + mark with an explicit partial report,
  // never a full-success claim. Only a proven-stopped (or
  // just-stopped) marked row is deleted.
  let stoppedMarked = false;
  if (hasStopFailedMark(sch) && !ownsLive
    && !streamLiveState(sch).provenStopped) {
    if (otherLiveScheduleExists(sch)) {
      return fail('Jadwal tidak dihapus: stream-nya masih '
        + 'live karena gagal dihentikan dan kini dimiliki '
        + 'jadwal lain yang sedang berjalan. Tanda gagal-stop '
        + 'dipertahankan; gunakan Coba Hentikan Lagi setelah '
        + 'jadwal pemiliknya selesai, atau hentikan manual '
        + 'di Sesi Aktif, baru hapus jadwal ini.');
    }
    const retry = stopLiveStreamAfterDb(sch, true);
    if (retry.failed) {
      markStopFailed(rowIdentity, sch);
      return fail('Jadwal tidak dihapus: stream yang sedang '
        + 'live gagal dihentikan lagi dan mungkin masih '
        + 'pushing. Baris jadwal dan tanda gagal-stop '
        + 'dipertahankan. Gunakan tombol Coba Hentikan Lagi '
        + 'pada jadwal ini, atau hentikan manual di Sesi '
        + 'Aktif, baru hapus jadwal ini.');
    }
    stoppedMarked = retry.stopped;
  }
  // DB first, then stop (round 23): a failed delete must not
  // leave a stopped stream behind a still-live schedule row.
  // (The marked retry above is the exception: that stream
  // was already ordered stopped by the earlier pause/cancel,
  // and a DB failure here keeps row + mark for a re-delete
  // once the stream is proven stopped.)
  let deleted;
  try {
    deleted = db.prepare('DELETE FROM schedules WHERE '
      + rowIdentity.whereSql()).run(...rowIdentity.values(sch));
  } catch (e) {
    console.error('[schedules] delete write failed:', e.message);
    return fail('Gagal menghapus jadwal. Baris jadwal tidak '
      + 'dihapus'
      + (stoppedMarked
        ? '; stream-nya sudah berhasil dihentikan, coba hapus lagi.'
        : ' dan stream tidak dihentikan. Coba lagi.'));
  }
  if (deleted.changes !== 1) {
    return res.redirect('/schedules?error=Jadwal+tidak+ditemukan');
  }
  const stop = stopLiveStreamAfterDb(sch, ownsLive);
  if (stop.failed) return fail(stopFailedMessage('dihapus'));
  const eventError = await completeScheduleEvent(sch);
  if (eventError) {
    return fail('Jadwal sudah dihapus dan stream dihentikan, tapi '
      + 'event YouTube gagal diselesaikan: ' + eventError
      + ' Penyelesaian akan dicoba lagi otomatis; periksa juga '
      + 'YouTube Studio.');
  }
  res.redirect('/schedules?notice=' + encodeURIComponent(
    (stop.stopped || stoppedMarked)
      ? 'Jadwal dihapus dan stream yang sedang live dihentikan'
      : 'Jadwal berhasil dihapus'));
}
router.post('/by-token/delete', deleteSchedule);
router.post('/:id/delete', deleteSchedule);

module.exports = router;
