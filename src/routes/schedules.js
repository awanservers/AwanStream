const express = require('express');
const { db } = require('../db');
const { parseLocalToUTC, tzLabel } = require('../timezone');
const { computeNextOccurrence } = require('../scheduler/occurrence');
const audioManager = require('../audioManager');
const youtubeManager = require('../youtubeManager');
const { scalar, toIntOrNull } = require('../inputUtils');
const { toClientStream } = require('../streamKeyMask');
const { encryptSecret } = require('../secretBox');

const router = express.Router();

// Playlist ownership: a playlist owned by another admin must not be
// attachable to this admin's stream/schedule (legacy NULL owner = shared).
function playlistAccessible(req, id) {
  if (!id) return true;
  const row = db.prepare('SELECT user_id FROM playlists WHERE id=?').get(id);
  if (!row) return false;
  const uid = req.session && req.session.userId ? Number(req.session.userId) : null;
  return row.user_id === null || row.user_id === undefined || Number(row.user_id) === uid;
}

const PRESETS = {
  youtube:  { label: 'YouTube',  url: 'rtmps://a.rtmps.youtube.com/live2' },
  facebook: { label: 'Facebook', url: 'rtmps://live-api-s.facebook.com:443/rtmp' },
  twitch:   { label: 'Twitch',   url: 'rtmps://live.twitch.tv/app' },
  custom:   { label: 'Custom',   url: '' },
};

// Helper: Format today YYYY-MM-DD in timezone
function getLocalTodayDateString(tz) {
  const now = new Date();
  const dtf = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
  return dtf.format(now); // "YYYY-MM-DD"
}

router.get('/', (req, res) => {
  // stream_key is selected only so it can be masked; toClientStream() below
  // strips the raw value before anything is handed to the view.
  const schedules = db.prepare(`
    SELECT sc.*,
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
    ORDER BY sc.start_at ASC
  `).all().map(toClientStream);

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
    tzLabel: tzLabel(process.env.TZ),
    error: req.query.error || null,
    notice: req.query.notice || null,
  });
});

router.post('/', (req, res) => {
  const tz = process.env.TZ || 'Asia/Jakarta';
  const body = req.body || {};
  const fail = (msg) => res.redirect('/schedules?error=' + msg);

  // ---- 1. Normalise every incoming field to a safe scalar ------------------
  // Repeated field names arrive as arrays; better-sqlite3 cannot bind those.
  // Fields that the UI offers but that are not persisted/acted on yet
  // (smart stop, unlist replay, pola cepat, subset, YouTube metadata, ...)
  // are intentionally not read here.
  const streamIdInput = toIntOrNull(body.stream_id);
  const sessionName = scalar(body.name);
  const videoIdInput = toIntOrNull(body.video_id);
  const playlistIdInput = toIntOrNull(body.playlist_id);
  const playlistMode = scalar(body.playlist_mode);
  const playlistPattern = scalar(body.playlist_pattern) || 'all';
  const platformInput = scalar(body.platform);
  const rtmpUrlInput = scalar(body.rtmp_url);
  const streamKeyInput = scalar(body.stream_key);
  const loopVideoInput = scalar(body.loop_video);
  const audioIdInput = toIntOrNull(body.audio_id);
  const audioVolumeInput = parseFloat(scalar(body.audio_volume));
  const videoAudioSource = scalar(body.video_audio_source);
  const youtubeTitle = scalar(body.youtube_title);

  const isAutoYt = (scalar(body.auto_youtube_event) === '1' || scalar(body.auto_youtube_event) === 'true');
  if (isAutoYt) {
    return fail(encodeURIComponent('Fitur Buat Event Otomatis di YouTube belum tersedia. Silakan gunakan RTMP Key manual.'));
  }
  const useRotation = false;

  // Accordion "Pengaturan Tambahan" → channel_name, category, title_playlist_id, thumbnail_playlist_id
  const channelNameValue = scalar(body.channel_name);
  const categoryValue = scalar(body.category) || 'Music';
  const titlePlaylistInput = toIntOrNull(body.title_playlist_id);
  const thumbPlaylistInput = toIntOrNull(body.thumbnail_playlist_id);

  const effectiveName = sessionName || youtubeTitle || ('Live ' + (channelNameValue || 'Stream'));
  const effectiveKey = streamKeyInput;

  // ---- 2. Validate (no DB writes yet) --------------------------------------
  let effectiveStreamId = streamIdInput;
  let newStream = null; // params for the stream row, when one must be created

  if (effectiveStreamId) {
    const existing = db.prepare('SELECT id FROM streams WHERE id=?').get(effectiveStreamId);
    if (!existing) return fail('Stream+tidak+ditemukan');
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
    if (audioIdInput && !db.prepare('SELECT id FROM audio_tracks WHERE id=?').get(audioIdInput)) {
      return fail('Audio+tidak+ditemukan');
    }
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
    const safeVol = (Number.isFinite(audioVolumeInput) && audioVolumeInput >= 0 && audioVolumeInput <= 10)
      ? String(audioVolumeInput) : '0.3';

    newStream = {
      plid,
      playlistMode,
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
        (videoAudioSource === 'mix') ? 'mix' : (videoAudioSource === 'keep' ? 'keep' : 'replace'),
      ],
    };
    // Note: as before, the streams.audio_mode column is fed by the form's
    // "video_audio_source"; the overlay "audio_mode" select is not persisted.
  }

  // repeat_days: keep only weekday digits 0-6 (comma separated, unique).
  const repeatDaysList = [...new Set(
    scalar(body.repeat_days).split(',').map((d) => d.trim()).filter((d) => /^[0-6]$/.test(d))
  )];
  const safeRepeatDays = repeatDaysList.length ? repeatDaysList.join(',') : null;
  const isoDate = (v) => { const s = scalar(v); return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null; };

  // Calculate startIso and stopIso
  const sTypeRaw = scalar(body.schedule_type);
  const sType = (sTypeRaw === 'once' || sTypeRaw === 'days') ? sTypeRaw : 'daily';
  const modeDuration = scalar(body.mode_duration) === 'duration' ? 'duration' : 'fixed';
  const dailyTimeStart = scalar(body.daily_time_start);
  const dailyTimeStop = scalar(body.daily_time_stop);
  const durationHours = parseFloat(scalar(body.duration_hours));
  let startIso = null;
  let stopIso = null;

  if (sType === 'once') {
    const startAt = scalar(body.start_at);
    const stopAt = scalar(body.stop_at);
    if (!startAt) {
      return fail('Waktu+mulai+harus+diisi');
    }
    startIso = parseLocalToUTC(startAt, tz);
    if (!startIso) {
      return fail('Format+waktu+mulai+tidak+valid');
    }
    stopIso = stopAt ? parseLocalToUTC(stopAt, tz) : null;
    if (stopIso && stopIso <= startIso) {
      return fail('Waktu+selesai+harus+setelah+waktu+mulai');
    }
  } else {
    // 'daily' or 'days'
    const occ = computeNextOccurrence({
      scheduleType: sType,
      dailyTimeStart,
      dailyTimeStop,
      modeDuration,
      durationHours,
      repeatDays: safeRepeatDays,
      dateRangeStart: isoDate(body.date_range_start),
      dateRangeEnd: isoDate(body.date_range_end),
      tz,
      refTime: new Date(),
    });

    if (!occ) {
      return fail(encodeURIComponent('Jadwal sudah melewati tanggal berakhir atau tidak ada hari yang valid.'));
    }

    startIso = occ.startIso;
    stopIso = occ.stopIso;
  }

  // ---- 3. Persist atomically ----------------------------------------------
  // Playlist-mode update + stream row + schedule row succeed or fail together,
  // so a failing schedule insert can never leave an orphan `streams` row.
  const persist = db.transaction(() => {
    if (newStream) {
      if (newStream.plid && newStream.playlistMode) {
        if (newStream.playlistMode === 'acak') {
          db.prepare('UPDATE playlists SET shuffle=1, loop_playlist=1 WHERE id=?').run(newStream.plid);
        } else if (newStream.playlistMode === 'tanpa_loop') {
          db.prepare('UPDATE playlists SET shuffle=0, loop_playlist=0 WHERE id=?').run(newStream.plid);
        } else {
          db.prepare('UPDATE playlists SET shuffle=0, loop_playlist=1 WHERE id=?').run(newStream.plid);
        }
      }
      const insertStream = db.prepare(`INSERT INTO streams
        (name, video_id, playlist_id, title_playlist_id, thumbnail_playlist_id, channel_name, category, platform, rtmp_url, stream_key, loop_video,
         re_encode, video_bitrate, keyframe_interval, preset, audio_id, audio_volume, audio_mode)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(...newStream.values);
      effectiveStreamId = Number(insertStream.lastInsertRowid);
    }

    db.prepare(`INSERT INTO schedules
      (stream_id, start_at, stop_at, status, schedule_type, daily_time_start, daily_time_stop, mode_duration, duration_hours, repeat_days, date_range_start, date_range_end, playlist_pattern, paused)
      VALUES (?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`).run(
      effectiveStreamId,
      startIso,
      stopIso,
      sType,
      dailyTimeStart || null,
      dailyTimeStop || null,
      modeDuration,
      durationHours || null,
      safeRepeatDays,
      isoDate(body.date_range_start),
      isoDate(body.date_range_end),
      playlistPattern,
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

// Toggle pause/resume schedule
router.post('/:id/toggle', (req, res) => {
  const sch = db.prepare('SELECT * FROM schedules WHERE id=?').get(req.params.id);
  if (!sch) return res.redirect('/schedules?error=Jadwal+tidak+ditemukan');

  const newPaused = sch.paused ? 0 : 1;
  if (newPaused === 1) {
    db.prepare("UPDATE schedules SET paused=1, status='cancelled' WHERE id=?").run(req.params.id);
    return res.redirect('/schedules?notice=' + encodeURIComponent('Jadwal dihentikan sementara (Paused)'));
  }

  // Resuming: if recurring, advance to next valid future occurrence to avoid firing missed occurrences
  if ((sch.schedule_type === 'daily' || sch.schedule_type === 'days') && sch.daily_time_start) {
    const tz = process.env.TZ || 'Asia/Jakarta';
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

    if (occ) {
      db.prepare("UPDATE schedules SET paused=0, status='pending', start_at=?, stop_at=?, last_error=NULL WHERE id=?")
        .run(occ.startIso, occ.stopIso, req.params.id);
      return res.redirect('/schedules?notice=' + encodeURIComponent('Jadwal diaktifkan kembali'));
    } else {
      db.prepare("UPDATE schedules SET paused=0, status='done', last_error='Rentang tanggal telah berakhir' WHERE id=?")
        .run(req.params.id);
      return res.redirect('/schedules?notice=' + encodeURIComponent('Jadwal sudah melewati tanggal berakhir'));
    }
  }

  db.prepare("UPDATE schedules SET paused=0, status='pending' WHERE id=?").run(req.params.id);
  res.redirect('/schedules?notice=' + encodeURIComponent('Jadwal diaktifkan kembali'));
});

// Duplicate schedule and stream
router.post('/:id/duplicate', (req, res) => {
  const sch = db.prepare('SELECT * FROM schedules WHERE id=?').get(req.params.id);
  if (!sch) return res.redirect('/schedules?error=Jadwal+tidak+ditemukan');

  const stream = db.prepare('SELECT * FROM streams WHERE id=?').get(sch.stream_id);
  if (!stream) return res.redirect('/schedules?error=Stream+terkait+tidak+ditemukan');

  // Stream copy + schedule copy are one unit of work (no orphan stream rows).
  const duplicate = db.transaction(() => {
    const insertStream = db.prepare(`INSERT INTO streams
      (name, video_id, playlist_id, title_playlist_id, thumbnail_playlist_id, channel_name, category, platform, rtmp_url, stream_key, loop_video,
       re_encode, video_bitrate, keyframe_interval, preset, audio_id, audio_volume, audio_mode)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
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
      stream.loop_video,
      stream.re_encode,
      stream.video_bitrate,
      stream.keyframe_interval,
      stream.preset,
      stream.audio_id,
      stream.audio_volume,
      stream.audio_mode,
    );

    const newStreamId = Number(insertStream.lastInsertRowid);

    let dupStartIso = sch.start_at;
    let dupStopIso = sch.stop_at;
    if ((sch.schedule_type === 'daily' || sch.schedule_type === 'days') && sch.daily_time_start) {
      const tz = process.env.TZ || 'Asia/Jakarta';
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
      if (occ) {
        dupStartIso = occ.startIso;
        dupStopIso = occ.stopIso;
      }
    }

    db.prepare(`INSERT INTO schedules
      (stream_id, start_at, stop_at, status, schedule_type, daily_time_start, daily_time_stop, mode_duration, duration_hours, repeat_days, date_range_start, date_range_end, playlist_pattern, paused)
      VALUES (?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`).run(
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
      sch.playlist_pattern,
    );
  });

  try {
    duplicate();
  } catch (err) {
    console.error('[schedules] duplicate failed (rolled back):', err.message);
    return res.redirect('/schedules?error=' + encodeURIComponent('Gagal menduplikasi jadwal. Tidak ada data yang tersimpan.'));
  }

  res.redirect('/schedules?notice=' + encodeURIComponent('Jadwal berhasil diduplikasi'));
});

router.post('/:id/cancel', (req, res) => {
  db.prepare("UPDATE schedules SET status='cancelled' WHERE id=? AND status='pending'").run(req.params.id);
  res.redirect('/schedules?notice=' + encodeURIComponent('Jadwal dibatalkan'));
});

router.post('/:id/delete', (req, res) => {
  db.prepare('DELETE FROM schedules WHERE id=?').run(req.params.id);
  res.redirect('/schedules?notice=' + encodeURIComponent('Jadwal berhasil dihapus'));
});

module.exports = router;
