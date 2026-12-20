const express = require('express');
const { db } = require('../db');
const { parseLocalToUTC, formatUTCToLocalInput, tzLabel, safeTz } = require('../timezone');
const { computeNextOccurrence, isValidTime, isRealYmd, MAX_DURATION_HOURS } = require('../scheduler/occurrence');
const { schedulesOverlap } = require('../scheduler/overlap');
const streamManager = require('../streamManager');
const audioManager = require('../audioManager');
const youtubeManager = require('../youtubeManager');
const {
  scalar, parseOptionalId, parseBooleanField, parseEnumField, guardNumericParams,
} = require('../inputUtils');
const { validatePostedFields, parseRepeatDaysField, parseNumericField } = require('../postedFields');
const { toClientStream } = require('../streamKeyMask');
const { encryptSecret, decryptSecret } = require('../secretBox');
const { assertValidRtmpUrl } = require('../rtmpUrl');
const { parsePlaylistMode } = require('../playlistMode');
const { playlistRefError, postedPlaylistRefs } = require('../playlistTypes');
const {
  parseScheduleTime, compareScheduleRows,
} = require('../scheduleTime');
const {
  resolveRowIdentity, encodeRowToken, matchRowToken,
} = require('../rowIdentity');
const { parseExactId, normalizeRow } = require('../exactId');

const router = express.Router();

// Path ids are digit-only: /schedules/1e3/delete must not delete
// schedule 1000 via SQLite affinity on a raw string bind. Junk ids
// are "tidak ditemukan" before any handler runs.
guardNumericParams(router, ['id'], {
  back: '/schedules',
  label: 'Jadwal',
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
// unlist_replay_after, auto_youtube_event, use_youtube_api,
// yt_privacy) reject in validatePostedFields on every mutating
// POST here — create, edit, duplicate, resume, delete — body and
// query alike. Pausing/cancelling stay safe actions.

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

const normUrl = (u) => String(u || '').trim().replace(/\/+$/, '');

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
    const sameStream = identity.streamId && Number(row.stream_id) === Number(identity.streamId);
    const sameTarget = identity.plainKey &&
      decryptSecret(row.stream_key_enc) === identity.plainKey &&
      normUrl(row.stream_rtmp_url) === normUrl(identity.rtmpUrl);
    if (!sameStream && !sameTarget) continue;
    if (schedulesOverlap(candidate, row, tz)) return row;
  }
  return null;
}

function conflictMessage(row) {
  return `Jadwal bentrok dengan jadwal aktif "${row.stream_name}" pada stream/stream key yang sama. ` +
    'Pause atau hapus jadwal itu dulu, atau pilih waktu lain.';
}

// Stop the RTMP push when a live schedule is paused/deleted/cancelled.
// Only when this schedule actually owns the live run: if another schedule
// for the same stream is also 'started' (legacy overlap), it owns the
// stream and must not be killed from here.
function stopStreamIfScheduleLive(sch) {
  if (!sch || !['started', 'stopping', 'finishing'].includes(sch.status)) return false;
  // Other live rows for this stream, excluding only this
  // physical row (duplicate-id twin still counts as owner).
  const rowIdentity = resolveRowIdentity(db, 'schedules');
  const liveRows = db.prepare('SELECT '
    + (rowIdentity ? rowIdentity.selectSql() + ', ' : '')
    + "* FROM schedules WHERE stream_id IS ? "
    + "AND status IN ('started', 'stopping', 'finishing')")
    .safeIntegers(true).all(parseExactId(sch.stream_id))
    .map(normalizeRow);
  const selfKey = rowIdentity ? rowIdentity.rowKey(sch) : null;
  const other = liveRows.filter((row) => !selfKey || !rowIdentity
    || rowIdentity.rowKey(row) !== selfKey);
  if (other.length > 0) return false;
  try {
    streamManager.stopStream(sch.stream_id);
    return true;
  } catch (e) {
    console.error('[schedules] stopStream failed:', e.message);
    return false;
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
           at.title AS audio_title
    FROM schedules sc
    JOIN streams s ON s.id = sc.stream_id
    LEFT JOIN videos v ON v.id = s.video_id
    LEFT JOIN playlists p ON p.id = s.playlist_id
    LEFT JOIN audio_tracks at ON at.id = s.audio_id
  `).safeIntegers(true).all().map(normalizeRow)    .map(toClientStream); // epoch-sorted below, not text order
  // Prefill token per physical row, fingerprinted over the
  // schedules row alone (same snapshot POST re-reads).
  if (rowIdentity) {
    const snapshots = db.prepare('SELECT '
      + rowIdentity.selectSql() + ', * FROM schedules')
      .safeIntegers(true).all().map(normalizeRow);
    const tokenByKey = new Map(snapshots.map((row) => [
      rowIdentity.rowKey(row), encodeRowToken(rowIdentity, row)]));
    for (const sc of schedules) {
      sc.schedule_token = tokenByKey.get(rowIdentity.rowKey(sc)) || '';
    }
  }
  // Prefill values for the edit modal, in app TZ (never server-local time).
  const tz = appTz();
  for (const sc of schedules) {
    sc.start_local = formatUTCToLocalInput(sc.start_at, tz);
    sc.stop_local = formatUTCToLocalInput(sc.stop_at, tz);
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
  const youtubeAccount = youtubeManager.getAccount();
  const youtubeConnected = !!youtubeAccount;

  const channelList = [];
  try {
    const ytRows = db.prepare('SELECT channel_id, channel_title FROM youtube_accounts').all();
    ytRows.forEach(acc => {
      if (acc.channel_title) {
        channelList.push({
          name: acc.channel_title,
          code: acc.channel_title.substring(0, 2).toUpperCase(),
          color: '#ef4444'
        });
      }
    });
  } catch (_) {}

  if (youtubeConnected && youtubeAccount && youtubeAccount.channel_title) {
    if (!channelList.some(c => c.name.toLowerCase() === youtubeAccount.channel_title.toLowerCase())) {
      channelList.push({
        name: youtubeAccount.channel_title,
        code: youtubeAccount.channel_title.substring(0, 2).toUpperCase(),
        color: '#ef4444'
      });
    }
  }

  res.render('schedules', {
    schedules,
    streams,
    videos,
    playlists,
    audioFiles,
    presets: PRESETS,
    titlePlaylists,
    thumbnailPlaylists,
    youtubeAccount,
    youtubeConnected,
    channelList,
    tzLabel: tzLabel(tz),
    appTz: tz,
    error: req.query.error || null,
    notice: req.query.notice || null,
  });
});

router.post('/', (req, res) => {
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
  const posted = validatePostedFields(db, body, { req });
  if (posted.error) return fail(encodeURIComponent(posted.error));
  const refs = postedRefs(req);
  if (refs.error) return fail(encodeURIComponent(refs.error));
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
  // reject). Rotation groups are not consumed by the scheduler yet
  // (separate phase), so they are validated but not stored.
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
    identity = {
      streamId: effectiveStreamId,
      plainKey: decryptSecret(existing.stream_key),
      rtmpUrl: existing.rtmp_url,
    };
  } else {
    if (!effectiveName || !effectiveKey) {
      return fail('Nama+sesi+dan+stream+key+harus+diisi');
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

    identity = { streamId: null, plainKey: effectiveKey, rtmpUrl: effectiveRtmpUrl };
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
        encryptSecret(effectiveKey),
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

    db.prepare(`INSERT INTO schedules
      (stream_id, start_at, stop_at, status, schedule_type, daily_time_start, daily_time_stop, mode_duration, duration_hours, repeat_days, date_range_start, date_range_end, playlist_pattern, paused)
      VALUES (?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`).run(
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


// Round 22: schedule actions address ONE physical row.
// WHERE id=? updated/deleted every duplicate-id twin and
// never matched NULL/int64 ids exactly. The UI carries a
// prefill token naming the row it showed; without a token a
// duplicated id is ambiguous and rejected honestly instead
// of guessing. Returns { sch, identity } or { error }.
function resolveScheduleAction(req) {
  const identity = resolveRowIdentity(db, 'schedules');
  const idExact = parseExactId(req.params.id);
  if (idExact === null) return { error: 'Jadwal tidak ditemukan' };
  const rows = db.prepare('SELECT '
    + (identity ? identity.selectSql() + ', ' : '')
    + '* FROM schedules WHERE id IS ?')
    .safeIntegers(true).all(idExact).map(normalizeRow);
  if (!rows.length) return { error: 'Jadwal tidak ditemukan' };
  const tokenRaw = req.body ? req.body.schedule_token : undefined;
  if (tokenRaw !== undefined && tokenRaw !== null
    && typeof tokenRaw !== 'string') {
    return { error: 'Penanda jadwal tidak valid. Muat ulang '
      + 'halaman lalu coba lagi. Tidak ada yang diubah.' };
  }
  const token = typeof tokenRaw === 'string' ? tokenRaw.trim() : '';
  let sch = null;
  if (token) {
    const matched = matchRowToken(identity, rows, token);
    if (!matched.row) {
      return { error: 'Jadwal yang ditampilkan sudah berubah '
        + 'atau tidak ada lagi. Muat ulang halaman untuk melihat '
        + 'jadwal terbaru. Tidak ada yang diubah.' };
    }
    sch = matched.row;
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
// Prefill-representation equality for the schedule edit modal
// (round 22): reposting exactly what the modal showed —
// minute precision, garbage start/stop blank — is unchanged
// and must not shift legacy seconds or rewrite a garbage
// stop to NULL/unbounded. Any real change falls through to
// full timing validation below.
function scheduleEditUnchanged(sch, body, tz) {
  const type = scalar(body.schedule_type) || 'daily';
  const storedType = sch.schedule_type || 'once';
  if (type !== storedType) return false;
  if (type === 'once') {
    const prefill = (v) => (parseScheduleTime(v) === null
      ? '' : formatUTCToLocalInput(v, tz));
    return scalar(body.start_at).trim() === prefill(sch.start_at)
      && scalar(body.stop_at).trim() === prefill(sch.stop_at);
  }
  const eq = (posted, stored) => scalar(posted).trim()
    === String(stored ?? '').trim();
  const mode = scalar(body.mode_duration) || 'fixed';
  if (mode !== (sch.mode_duration || 'fixed')) return false;
  if (!eq(body.daily_time_start, sch.daily_time_start)) return false;
  if (!eq(body.date_range_start, sch.date_range_start)) return false;
  if (!eq(body.date_range_end, sch.date_range_end)) return false;
  if (type === 'days') {
    const norm = (v) => String(v ?? '').split(',')
      .map((t) => t.trim()).filter(Boolean).sort().join(',');
    if (norm(body.repeat_days) !== norm(sch.repeat_days)) return false;
  }
  if (mode === 'duration') {
    const posted = scalar(body.duration_hours).trim();
    return posted !== '' && Number(posted) === Number(sch.duration_hours);
  }
  return eq(body.daily_time_stop, sch.daily_time_stop);
}

// Toggle pause/resume schedule. Pausing a LIVE schedule stops the stream:
// previously only the row changed and RTMP kept pushing without a schedule.
router.post('/:id/toggle', (req, res) => {
  const resolved = resolveScheduleAction(req);
  if (resolved.error) {
    return res.redirect('/schedules?error='
      + encodeURIComponent(resolved.error));
  }
  const { sch, identity: rowIdentity } = resolved;
  const tz = appTz();
  const fail = (msg) => res.redirect('/schedules?error=' + encodeURIComponent(msg));

  if (!sch.paused) {
    const stopped = stopStreamIfScheduleLive(sch);
    updateScheduleRow(rowIdentity, sch,
      "paused=1, status='cancelled'", []);
    return res.redirect('/schedules?notice=' + encodeURIComponent(
      stopped
        ? 'Jadwal di-pause dan stream yang sedang live dihentikan'
        : 'Jadwal dihentikan sementara (Paused)'));
  }

  // Resuming. Identity for the overlap guard: this schedule's stream + key.
  const stream = db.prepare('SELECT * FROM streams WHERE id=?').get(sch.stream_id);
  if (!stream) return fail('Stream terkait tidak ditemukan');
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
  const identity = {
    streamId: sch.stream_id,
    plainKey: decryptSecret(stream.stream_key),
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
      updateScheduleRow(rowIdentity, sch,
        "paused=0, status='done', "
        + "last_error='Rentang tanggal telah berakhir'", []);
      return res.redirect('/schedules?notice=' + encodeURIComponent('Jadwal sudah melewati tanggal berakhir'));
    }
    const candidate = { ...sch, start_at: occ.startIso, stop_at: occ.stopIso };
    const conflict = findScheduleConflict(candidate, identity, sch, tz);
    if (conflict) return fail(conflictMessage(conflict) + ' Jadwal tetap di-pause.');
    updateScheduleRow(rowIdentity, sch,
      "paused=0, status='pending', start_at=?, stop_at=?, "
      + 'last_error=NULL', [occ.startIso, occ.stopIso]);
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
  updateScheduleRow(rowIdentity, sch,
    "paused=0, status='pending', last_error=NULL", []);
  res.redirect('/schedules?notice=' + encodeURIComponent('Jadwal diaktifkan kembali'));
});

// Edit schedule timing (real edit; stream name/video/key live on Sesi Aktif).
router.post('/:id/edit', (req, res) => {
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
  const stream = db.prepare('SELECT * FROM streams WHERE id=?').get(sch.stream_id);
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
  const posted = validatePostedFields(db, req.body, { req });
  if (posted.error) return fail(posted.error);
  const refs = postedRefs(req);
  if (refs.error) return fail(refs.error);
  const editAudioError = audioRefError(stream.audio_id,
    ' Perbaiki pilihan audio stream ini dulu, baru edit jadwal.');
  if (editAudioError) return fail(editAudioError);
  const tz = appTz();
  // Reposting the exact prefill is unchanged: keep legacy
  // seconds/garbage stop/recurring occurrence untouched.
  if (scheduleEditUnchanged(sch, req.body || {}, tz)) {
    return res.redirect('/schedules?notice='
      + encodeURIComponent('Jadwal tidak berubah'));
  }
  const timing = parseScheduleTiming(req.body || {}, tz);
  if (timing.error) return fail(timing.error);

  // A paused schedule may be edited into a conflicting slot (resume is the
  // guard); an active one must not be edited into a conflict.
  if (!sch.paused) {
    const conflict = findScheduleConflict(timingCandidate(timing), {
      streamId: sch.stream_id,
      plainKey: decryptSecret(stream.stream_key),
      rtmpUrl: stream.rtmp_url,
    }, sch, tz);
    if (conflict) return fail(conflictMessage(conflict));
  }

  const updated = updateScheduleRow(rowIdentity, sch,
    'start_at=?, stop_at=?, schedule_type=?, daily_time_start=?, '
    + 'daily_time_stop=?, mode_duration=?, duration_hours=?, '
    + 'repeat_days=?, date_range_start=?, date_range_end=?, '
    + 'status=?, last_error=NULL',
    [timing.startIso, timing.stopIso, timing.sType,
      timing.dailyTimeStart, timing.dailyTimeStop,
      timing.modeDuration, timing.durationHours,
      timing.safeRepeatDays, timing.dateRangeStart,
      timing.dateRangeEnd, sch.paused ? 'cancelled' : 'pending']);
  if (updated !== 1) return fail('Jadwal tidak ditemukan');
  res.redirect('/schedules?notice=' + encodeURIComponent('Jadwal berhasil diubah'));
});

// Duplicate schedule and stream. The copy carries the SAME stream key, so it
// is created PAUSED: two active schedules must never push one key at once.
// Resuming it is blocked while the original (or any same-key schedule) is
// active at an overlapping time.
router.post('/:id/duplicate', (req, res) => {
  const resolved = resolveScheduleAction(req);
  if (resolved.error) {
    return res.redirect('/schedules?error='
      + encodeURIComponent(resolved.error));
  }
  const { sch } = resolved;
  const fail = (msg) => res.redirect('/schedules?error=' + encodeURIComponent(msg));

  const stream = db.prepare('SELECT * FROM streams WHERE id=?').get(sch.stream_id);
  if (!stream) return fail('Stream terkait tidak ditemukan');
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

    db.prepare(`INSERT INTO schedules
      (stream_id, start_at, stop_at, status, schedule_type, daily_time_start, daily_time_stop, mode_duration, duration_hours, repeat_days, date_range_start, date_range_end, playlist_pattern, paused)
      VALUES (?, ?, ?, 'cancelled', ?, ?, ?, ?, ?, ?, ?, ?, 'all', 1)`).run(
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
    );
  });

  try {
    duplicate();
  } catch (err) {
    console.error('[schedules] duplicate failed (rolled back):', err.message);
    return fail('Gagal menduplikasi jadwal. Tidak ada data yang tersimpan.');
  }

  res.redirect('/schedules?notice=' + encodeURIComponent(
    'Jadwal diduplikasi dalam keadaan PAUSE karena stream key-nya sama persis dengan jadwal asal. ' +
    'Aktifkan setelah jadwal asal di-pause/dihapus, atau ganti stream key salinan ini di Sesi Aktif.'));
});

router.post('/:id/cancel', (req, res) => {
  const resolved = resolveScheduleAction(req);
  if (resolved.error) {
    return res.redirect('/schedules?error='
      + encodeURIComponent(resolved.error));
  }
  const { sch, identity: rowIdentity } = resolved;
  const stopped = stopStreamIfScheduleLive(sch);
  updateScheduleRow(rowIdentity, sch,
    "status='cancelled', paused=1", []);
  res.redirect('/schedules?notice=' + encodeURIComponent(
    stopped ? 'Jadwal dibatalkan dan stream yang sedang live dihentikan' : 'Jadwal dibatalkan'));
});

router.post('/:id/delete', (req, res) => {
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
  // Deleting a LIVE schedule stops the stream first; previously the row
  // vanished and RTMP kept pushing with nothing left to stop it.
  const stopped = stopStreamIfScheduleLive(sch);
  const deleted = db.prepare('DELETE FROM schedules WHERE '
    + rowIdentity.whereSql()).run(...rowIdentity.values(sch));
  if (deleted.changes !== 1) {
    return res.redirect('/schedules?error=Jadwal+tidak+ditemukan');
  }
  res.redirect('/schedules?notice=' + encodeURIComponent(
    stopped ? 'Jadwal dihapus dan stream yang sedang live dihentikan' : 'Jadwal berhasil dihapus'));
});

module.exports = router;
