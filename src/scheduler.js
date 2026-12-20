// Schedule runner: polls the `schedules` table and auto-starts / auto-stops
// streams at the configured times. Works entirely in UTC; views convert to TZ.
const path = require('path');
const { db } = require('./db');
const streamManager = require('./streamManager');
const { computeNextOccurrence } = require('./scheduler/occurrence');
const { safeTz } = require('./timezone');
const { decryptSecret } = require('./secretBox');
const { resolveRowIdentity } = require('./rowIdentity');
const { parseExactId, isSafeId, formatIdForLog, normalizeRow } = require('./exactId');

const POLL_MS = 15 * 1000; // 15 seconds — good balance between accuracy and load
const ERROR_RETENTION_MS = 30 * 60 * 1000; // 30 minutes retention for recurring error schedules without stop_at
let timer = null;

/**
 * Handle transition after a schedule occurrence finishes, stops, or errors.
 * If one-time schedule: marks status = 'done'.
 * If recurring (daily / days): advances to next occurrence within date_range bounds,
 * or marks status = 'done' if date_range_end has been reached.
 * A paused schedule never advances: it lands in 'cancelled' (paused=1).
 *
 * @param {object} sch Row from schedules table
 * @param {object} [customDb] SQLite db handle (defaults to app db)
 * @param {string} [customTz] IANA timezone
 * @param {Date}   [now] Reference date
 * @returns {{ rescheduled: boolean, status: string, nextOcc?: object }}
 */

// Round 18: schedule UPDATEs must address ONE physical row.
// WHERE id=? transitioned every row sharing a duplicate id,
// never matched a NULL id, and a lossy int64 id matched
// nothing. Rows selected by tick/reconcile carry rowid/PK
// identity values; a bare {id} caller falls back to an id
// that provably matches exactly one row. Ambiguous rows are
// skipped and logged, never guessed.
function scheduleRowKey(sch, identity) {
  if (identity) {
    const key = identity.rowKey(sch);
    if (key) return key;
  }
  // Bare {id} caller: type-tagged so id 1 and id '1' differ.
  const id = sch && sch.id;
  return 'id:' + (id === null || id === undefined ? 'null' : typeof id)
    + ':' + String(id);
}

// Round 19: tick rows are read with safeIntegers so id /
// stream_id stay exact BigInt. The stream manager is keyed
// by Number, so a schedule whose id/stream_id (or its
// stream's video/playlist/audio id) is not a safe integer
// cannot be started/stopped without risking the WRONG row:
// skip that action and log precisely, once per row state
// per process (tick runs every 15s; repeating the same log
// would bury everything else). Identity-addressed status
// transitions that need no manager (closing an expired
// pending window, advancing a recurring error) still run.
const loggedOnce = new Set();
function logOnce(key, message) {
  if (loggedOnce.has(key)) return;
  if (loggedOnce.size > 10000) loggedOnce.clear();
  loggedOnce.add(key);
  console.error(message);
}
function unsafeScheduleReason(sch) {
  if (!isSafeId(sch && sch.id)) {
    return 'id jadwal ' + formatIdForLog(sch && sch.id)
      + ' bukan integer aman';
  }
  if (!isSafeId(sch && sch.stream_id)) {
    return 'stream_id ' + formatIdForLog(sch && sch.stream_id)
      + ' bukan integer aman';
  }
  return null;
}
function skipUnsafe(sch, identity, action) {
  const reason = unsafeScheduleReason(sch);
  if (!reason) return false;
  logOnce('unsafe:' + scheduleRowKey(sch, identity) + ':' + action,
    '[scheduler] Jadwal id=' + formatIdForLog(sch.id) + ' tidak '
    + action + ': ' + reason + ' (melewati batas aman Number '
    + 'atau bukan integer), jadi menjalankannya bisa menunjuk '
    + 'stream/baris lain. Jadwal dibiarkan apa adanya sampai '
    + 'id itu diperbaiki manual.');
  return true;
}

// Round 19: legacy start_at/stop_at are not always ISO text.
// A BLOB/numeric/garbage value compares greater than every
// ISO string in SQL, so the schedule silently never fired
// (or a garbage '0...' fired immediately). Only a real
// date-time string may drive start/stop; anything else is
// logged once per row state and the row is left alone.
const SCHEDULE_TIME_RE =
  /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;
function isValidScheduleTime(value) {
  if (typeof value !== 'string' || !SCHEDULE_TIME_RE.test(value)) {
    return false;
  }
  const normalized = value.includes('T') ? value
    : value.replace(' ', 'T');
  const withZone = /(Z|[+-]\d{2}:?\d{2})$/.test(normalized)
    ? normalized
    : normalized + (normalized.includes('T') ? 'Z' : 'T00:00:00Z');
  return Number.isFinite(Date.parse(withZone));
}
function scheduleTimesValid(sch, identity) {
  const startOk = isValidScheduleTime(sch.start_at);
  const stopOk = sch.stop_at === null || sch.stop_at === undefined
    || isValidScheduleTime(sch.stop_at);
  if (startOk && stopOk) return true;
  logOnce('badtime:' + scheduleRowKey(sch, identity) + ':'
    + formatIdForLog(sch.start_at) + ':' + formatIdForLog(sch.stop_at),
    '[scheduler] Jadwal id=' + formatIdForLog(sch.id)
    + ' punya start_at/stop_at tidak terbaca sebagai waktu '
    + '(start_at=' + formatIdForLog(sch.start_at) + ', stop_at='
    + formatIdForLog(sch.stop_at) + '); jadwal itu tidak '
    + 'dijalankan/dihentikan otomatis sampai waktunya '
    + 'diperbaiki manual, agar tidak jalan di waktu yang salah '
    + 'atau diam selamanya tanpa penjelasan.');
  return false;
}
function scanInvalidScheduleTimes(activeDb, identity) {
  try {
    const rows = activeDb.prepare(
      'SELECT ' + (identity ? identity.selectSql() + ', ' : '')
      + `id, start_at, stop_at FROM schedules
         WHERE status IN ('pending', 'started', 'stopping',
                          'finishing', 'error')`
    ).safeIntegers(true).all().map(normalizeRow);
    for (const sch of rows) scheduleTimesValid(sch, identity);
  } catch (err) {
    console.error('[scheduler] Pemeriksaan waktu jadwal gagal: '
      + (err && err.message ? err.message : String(err))
      + '; jadwal dengan waktu rusak bisa tidak terdeteksi.');
  }
}

function scheduleUpdateTarget(activeDb, sch) {
  const identity = resolveRowIdentity(activeDb, 'schedules');
  if (identity && identity.hasValues(sch)
    && identity.isUnique(activeDb, sch)) {
    return { where: identity.whereSql(), values: identity.values(sch) };
  }
  try {
    const matches = activeDb.prepare(
      'SELECT COUNT(*) AS c FROM schedules WHERE id IS ?')
      .safeIntegers(true).get(sch.id).c;
    if (Number(matches) === 1) {
      return { where: 'id IS ?', values: [sch.id] };
    }
    console.error('[scheduler] Jadwal id=' + String(sch.id)
      + ' tidak diubah: id itu cocok dengan ' + String(matches)
      + ' baris dan barisnya tidak bisa ditunjuk satu per satu '
      + 'dengan aman, jadi statusnya dibiarkan apa adanya sampai '
      + 'skema schedules diperbaiki manual.');
  } catch (err) {
    console.error('[scheduler] Pemeriksaan identitas jadwal id='
      + String(sch && sch.id) + ' gagal: '
      + (err && err.message ? err.message : String(err))
      + '; jadwal itu tidak diubah.');
  }
  return null;
}

function updateScheduleRow(activeDb, sch, setSql, params, extraWhere) {
  const target = scheduleUpdateTarget(activeDb, sch);
  if (!target) return null;
  return activeDb.prepare('UPDATE schedules SET ' + setSql
    + ' WHERE ' + target.where + (extraWhere || ''))
    .run(...(params || []), ...target.values).changes;
}

function handleScheduleCompletion(sch, customDb = db, customTz, now = new Date()) {
  const activeDb = customDb || db;
  const tz = safeTz(customTz);

  // If schedule was explicitly paused by user, do not advance occurrence
  if (Number(sch.paused) === 1) {
    const changes = updateScheduleRow(activeDb, sch,
      "status = 'cancelled'");
    if (!changes) {
      if (changes === 0) {
        console.error('[scheduler] Jadwal id=' + String(sch.id)
          + ' tidak berubah sesudah UPDATE (changes=0; UPDATE '
          + 'mungkin diabaikan trigger RAISE(IGNORE), penyebab '
          + 'pastinya tidak terbukti dari sini); statusnya '
          + 'dibiarkan apa adanya sampai skema diperbaiki manual.');
      }
      return { rescheduled: false, status: sch.status || 'unchanged', skipped: true };
    }
    return { rescheduled: false, status: 'cancelled' };
  }

  const isRecurring = (sch.schedule_type === 'daily' || sch.schedule_type === 'days') && Boolean(sch.daily_time_start);

  // If one-time schedule or manual-only run without daily time
  if (!isRecurring) {
    const changes = updateScheduleRow(activeDb, sch, "status = 'done'");
    if (!changes) {
      if (changes === 0) {
        console.error('[scheduler] Jadwal id=' + String(sch.id)
          + ' tidak berubah sesudah UPDATE (changes=0; UPDATE '
          + 'mungkin diabaikan trigger RAISE(IGNORE), penyebab '
          + 'pastinya tidak terbukti dari sini); statusnya '
          + 'dibiarkan apa adanya sampai skema diperbaiki manual.');
      }
      return { rescheduled: false, status: sch.status || 'unchanged', skipped: true };
    }
    return { rescheduled: false, status: 'done' };
  }

  // Calculate next occurrence strictly after current time
  const nextOcc = computeNextOccurrence({
    scheduleType: sch.schedule_type,
    dailyTimeStart: sch.daily_time_start,
    dailyTimeStop: sch.daily_time_stop,
    modeDuration: sch.mode_duration,
    durationHours: sch.duration_hours,
    repeatDays: sch.repeat_days,
    dateRangeStart: sch.date_range_start,
    dateRangeEnd: sch.date_range_end,
    tz,
    refTime: now,
  });

  if (nextOcc) {
    const changes = updateScheduleRow(activeDb, sch,
      "status = 'pending', start_at = ?, stop_at = ?, last_error = NULL",
      [nextOcc.startIso, nextOcc.stopIso]);
    if (!changes) {
      if (changes === 0) {
        console.error('[scheduler] Jadwal id=' + String(sch.id)
          + ' tidak berubah sesudah UPDATE (changes=0; UPDATE '
          + 'mungkin diabaikan trigger RAISE(IGNORE), penyebab '
          + 'pastinya tidak terbukti dari sini); statusnya '
          + 'dibiarkan apa adanya sampai skema diperbaiki manual.');
      }
      return { rescheduled: false, status: sch.status || 'unchanged', skipped: true };
    }
    return { rescheduled: true, status: 'pending', nextOcc };
  } else {
    // Reached date_range_end or no further valid occurrences
    const changes = updateScheduleRow(activeDb, sch,
      "status = 'done', last_error = 'Rentang tanggal telah berakhir'");
    if (!changes) {
      if (changes === 0) {
        console.error('[scheduler] Jadwal id=' + String(sch.id)
          + ' tidak berubah sesudah UPDATE (changes=0; UPDATE '
          + 'mungkin diabaikan trigger RAISE(IGNORE), penyebab '
          + 'pastinya tidak terbukti dari sini); statusnya '
          + 'dibiarkan apa adanya sampai skema diperbaiki manual.');
      }
      return { rescheduled: false, status: sch.status || 'unchanged', skipped: true };
    }
    return { rescheduled: false, status: 'done' };
  }
}

// Stream ids whose RTMP target (url + plain stream key) is already being
// pushed by a started schedule, mapped to that schedule's id. Two stream
// rows can carry the same key (duplicate, or created twice); starting both
// would fight over one live event.
function liveTargets(activeDb) {
  const identity = resolveRowIdentity(activeDb, 'schedules');
  const rows = activeDb.prepare(
    'SELECT ' + (identity ? identity.selectSql('sc.') + ', ' : '')
    + `sc.id AS schedule_id, sc.stream_id, st.rtmp_url, st.stream_key
    FROM schedules sc JOIN streams st ON st.id = sc.stream_id
    WHERE sc.status IN ('started', 'stopping', 'finishing')
  `).safeIntegers(true).all().map(normalizeRow);
  return rows.map((r) => ({
    scheduleId: r.schedule_id,
    scheduleKey: scheduleRowKey(r, identity),
    streamId: r.stream_id,
    url: String(r.rtmp_url || '').trim().replace(/\/+$/, ''),
    key: decryptSecret(r.stream_key) || '',
  }));
}

function tickInner(customDb, customStreamManager, customTz, customNow) {
  const activeDb = customDb || db;
  const identity = resolveRowIdentity(activeDb, 'schedules');
  const idSel = identity ? identity.selectSql() + ', ' : '';
  const idSelS = identity ? identity.selectSql('s.') + ', ' : '';
  const sm = customStreamManager || streamManager;
  const tz = safeTz(customTz);
  const now = customNow || new Date();
  const nowIso = now.toISOString();
  scanInvalidScheduleTimes(activeDb, identity);

  // 0. Close/advance pending schedules whose whole window already passed.
  // They used to stay 'pending' forever (zombie): the start query below
  // excludes stop_at <= now, and nothing else ever touched them outside
  // reconcileOnBoot. Recurring ones jump to the next occurrence; one-time
  // ones are done. Paused rows are left alone (resume validates them).
  const expiredPending = activeDb.prepare(`
    SELECT ${idSel}* FROM schedules
    WHERE status = 'pending'
      AND (paused = 0 OR paused IS NULL)
      AND stop_at IS NOT NULL
      AND stop_at <= ?
    ORDER BY start_at ASC
  `).safeIntegers(true).all(nowIso).map(normalizeRow);
  for (const sch of expiredPending) {
    if (!isValidScheduleTime(sch.stop_at)) continue; // logged by scan
    const claimChanges = updateScheduleRow(activeDb, sch,
      "status = 'finishing'", [], " AND status = 'pending'");
    if (!claimChanges) continue;
    const isRecurring = (sch.schedule_type === 'daily' || sch.schedule_type === 'days') && sch.daily_time_start;
    if (!isRecurring) {
      updateScheduleRow(activeDb, sch,
        "status = 'done', last_error = 'Jendela jadwal terlewat'");
    } else {
      handleScheduleCompletion(sch, activeDb, tz, now);
    }
  }

  // 0b. A started schedule that got paused (paused=1) must stop its stream.
  // The routes stop it immediately; this is the safety net for rows paused
  // any other way, so RTMP never keeps pushing without a live schedule.
  const pausedStarted = activeDb.prepare(`
    SELECT ${idSel}* FROM schedules WHERE status = 'started' AND paused = 1
  `).safeIntegers(true).all().map(normalizeRow);
  for (const sch of pausedStarted) {
    if (!scheduleTimesValid(sch, identity)) continue;
    if (skipUnsafe(sch, identity, 'dihentikan otomatis')) continue;
    const claimChanges = updateScheduleRow(activeDb, sch,
      "status = 'stopping'", [], " AND status = 'started'");
    if (!claimChanges) continue;
    try { sm.stopStream(Number(sch.stream_id)); } catch (err) {
      console.error('[scheduler] Gagal menghentikan stream jadwal '
        + 'paused id=' + String(sch.id) + ': '
        + (err && err.message ? err.message : String(err))
        + '; stream bisa tetap jalan sampai dihentikan manual.');
    }
    handleScheduleCompletion(sch, activeDb, tz, now);
  }

  // 1. Start any pending schedule whose start_at has arrived.
  // Layer B protection: Ensure schedules with stop_at <= nowIso are NEVER started.
  const toStart = activeDb.prepare(`
    SELECT ${idSelS}s.*, st.video_id, st.status AS stream_status,
           st.rtmp_url AS stream_rtmp_url, st.stream_key AS stream_key_enc
    FROM schedules s
    JOIN streams st ON st.id = s.stream_id
    WHERE s.status = 'pending'
      AND (s.paused = 0 OR s.paused IS NULL)
      AND s.start_at <= ?
      AND (s.stop_at IS NULL OR s.stop_at > ?)
    ORDER BY s.start_at ASC, s.id ASC
  `).safeIntegers(true).all(nowIso, nowIso).map(normalizeRow);

  const justStartedIds = new Set();

  for (const sch of toStart) {
    if (!scheduleTimesValid(sch, identity)) continue;
    if (skipUnsafe(sch, identity, 'dijalankan')) continue;
    // Never steal a stream that is already live (started manually or by
    // another schedule, incl. another stream row with the same RTMP
    // url+key). Leave the schedule pending: it starts if the stream frees
    // up inside its window, and step 0 closes/advances it if the window
    // passes while busy. Claiming it here used to mark it 'started' and
    // later stop the other owner's stream at this schedule's stop_at.
    const live = liveTargets(activeDb);
    const myUrl = String(sch.stream_rtmp_url || '').trim().replace(/\/+$/, '');
    const myKey = decryptSecret(sch.stream_key_enc) || '';
    const busy = sm.isRunning(Number(sch.stream_id)) || live.some((t) =>
      t.scheduleKey !== scheduleRowKey(sch, identity) &&
      ((parseExactId(t.streamId) !== null
          && parseExactId(t.streamId) === parseExactId(sch.stream_id))
        || (myKey && t.key === myKey && t.url === myUrl)));
    if (busy) continue;

    // Defer (stay pending) while a normalize is active/queued for any
    // audio this stream plays, its video is still unverified, or its
    // audio overlay is unverified/error:
    // starting now would race the normalize file swap / stream an
    // unchecked file. The window logic above closes the schedule if
    // the wait outlasts stop_at.
    try {
      const streamRow = normalizeRow(activeDb.prepare(
        'SELECT * FROM streams WHERE id=?')
        .safeIntegers(true).get(parseExactId(sch.stream_id)));
      if (streamRow) {
        const badRef = ['video_id', 'playlist_id', 'audio_id'].find(
          (col) => streamRow[col] !== null
            && streamRow[col] !== undefined
            && !isSafeId(streamRow[col]));
        if (badRef) {
          logOnce('badref:' + scheduleRowKey(sch, identity) + ':' + badRef
            + ':' + formatIdForLog(streamRow[badRef]),
            '[scheduler] Jadwal id=' + formatIdForLog(sch.id)
            + ' tidak dijalankan: ' + badRef + ' stream-nya '
            + formatIdForLog(streamRow[badRef]) + ' bukan integer '
            + 'aman dan bisa menunjuk baris lain; jadwal dibiarkan '
            + 'pending sampai id itu diperbaiki manual.');
          continue;
        }
      }
      const audioManager = require('./audioManager');
      const normBusy = streamRow ? audioManager.normalizeActiveForStream(streamRow) : null;
      const vidRow = streamRow && streamRow.video_id != null
        ? activeDb.prepare('SELECT status FROM videos WHERE id=?')
          .get(parseExactId(streamRow.video_id))
        : null;
      const audRow = streamRow && streamRow.audio_id
        ? activeDb.prepare('SELECT status FROM audio_tracks WHERE id=?')
          .get(parseExactId(streamRow.audio_id))
        : null;
      const deferReason = normBusy
        ? `Menunggu normalize audio "${normBusy.title}" selesai`
        : (vidRow && vidRow.status === 'unverified'
          ? 'Menunggu verifikasi video selesai'
          : (audRow && audRow.status === 'unverified'
            ? 'Menunggu verifikasi audio selesai'
            : (audRow && audRow.status === 'error'
              ? 'Audio overlay berstatus error, stream ditunda' : null)));
      if (deferReason) {
        if (sch.last_error !== deferReason) {
          updateScheduleRow(activeDb, sch, 'last_error=?', [deferReason]);
        }
        continue;
      }
    } catch (_) { /* check must never break the tick */ }

    // ATOMIC CLAIM: Only one runner / process can transition pending -> started.
    // If another tick or callback already claimed it, claim.changes === 0.
    const claimChanges = updateScheduleRow(activeDb, sch,
      "status = 'started', last_error = NULL", [],
      " AND status = 'pending'");

    if (!claimChanges) {
      continue;
    }

    justStartedIds.add(scheduleRowKey(sch, identity));

    const stream = normalizeRow(activeDb.prepare(
      'SELECT * FROM streams WHERE id=?')
      .safeIntegers(true).get(parseExactId(sch.stream_id)));
    if (!stream) {
      updateScheduleRow(activeDb, sch,
        "status='error', last_error='stream not found'");
      continue;
    }
    const video = stream.video_id != null
      ? activeDb.prepare('SELECT * FROM videos WHERE id=?')
        .safeIntegers(true).get(parseExactId(stream.video_id))
      : null;
    if (!video) {
      updateScheduleRow(activeDb, sch,
        "status='error', last_error='video not found'");
      continue;
    }

    try {
      // Resolve audio overlay path if configured.
      let audioPath = null;
      if (stream.audio_id) {
        const audioManager = require('./audioManager');
        audioPath = audioManager.getFilePath(Number(stream.audio_id));
      }
      // Manager is Number-keyed; every id here was proven a
      // safe integer above, so this conversion is exact.
      for (const col of ['id', 'video_id', 'playlist_id', 'audio_id']) {
        if (typeof stream[col] === 'bigint') stream[col] = Number(stream[col]);
      }
      sm.startStream(
        stream,
        path.join(__dirname, '..', 'public', 'uploads', video.filename),
        audioPath
      );
    } catch (e) {
      updateScheduleRow(activeDb, sch,
        "status='error', last_error=?", [e.message]);
    }
  }

  // 2. Stop any started schedule whose stop_at has passed.
  const toStop = activeDb.prepare(`
    SELECT ${idSel}* FROM schedules
    WHERE status='started' AND stop_at IS NOT NULL AND stop_at <= ?
  `).safeIntegers(true).all(nowIso).map(normalizeRow);

  for (const sch of toStop) {
    if (justStartedIds.has(scheduleRowKey(sch, identity))) continue;
    if (!scheduleTimesValid(sch, identity)) continue;
    if (skipUnsafe(sch, identity, 'dihentikan otomatis')) continue;
    // Atomic claim for stopping
    const claimChanges = updateScheduleRow(activeDb, sch,
      "status = 'stopping'", [], " AND status = 'started'");
    if (!claimChanges) continue;

    try {
      sm.stopStream(Number(sch.stream_id));
    } catch (err) {
      console.error('[scheduler] Gagal menghentikan stream jadwal '
        + 'id=' + String(sch.id) + ': '
        + (err && err.message ? err.message : String(err))
        + '; stream bisa tetap jalan sampai dihentikan manual.');
    }

    handleScheduleCompletion(sch, activeDb, tz, now);
  }

  // 3. Mark done or advance any started schedule whose stream has exited on its own.
  const finishedStarted = activeDb.prepare(`
    SELECT ${idSelS}s.*
    FROM schedules s
    JOIN streams st ON st.id = s.stream_id
    WHERE s.status = 'started'
      AND st.status != 'running'
  `).safeIntegers(true).all().map(normalizeRow);

  for (const sch of finishedStarted) {
    if (justStartedIds.has(scheduleRowKey(sch, identity))) continue;
    if (!scheduleTimesValid(sch, identity)) continue;
    if (skipUnsafe(sch, identity, 'diselesaikan otomatis')) continue;
    // Stream may be running in the manager while its DB status lags; only
    // finish when the manager agrees it is not running.
    if (sm.isRunning && sm.isRunning(Number(sch.stream_id))) continue;
    const claimChanges = updateScheduleRow(activeDb, sch,
      "status = 'finishing'", [], " AND status = 'started'");
    if (!claimChanges) continue;

    handleScheduleCompletion(sch, activeDb, tz, now);
  }

  // 4. Advance recurring schedules stuck in 'error' after their scheduled window has passed.
  // Retention policy: When stop_at is null, retain the error for at least ERROR_RETENTION_MS (30 mins)
  // after start_at so user can inspect last_error in UI before auto-rescheduling advances to next occurrence.
  const errorRecurring = activeDb.prepare(`
    SELECT ${idSel}* FROM schedules
    WHERE status = 'error'
      AND (schedule_type = 'daily' OR schedule_type = 'days')
      AND daily_time_start IS NOT NULL
      AND (paused = 0 OR paused IS NULL)
  `).safeIntegers(true).all().map(normalizeRow);

  for (const sch of errorRecurring) {
    if (sch.stop_at != null && !isValidScheduleTime(sch.stop_at)) continue;
    const stream = parseExactId(sch.stream_id) !== null
      ? activeDb.prepare('SELECT status FROM streams WHERE id=?')
        .get(parseExactId(sch.stream_id))
      : null;
    if (stream && stream.status === 'running') continue;

    let stopTimePassed = false;
    if (sch.stop_at) {
      stopTimePassed = (sch.stop_at <= nowIso);
    } else if (sch.start_at) {
      const startMs = new Date(sch.start_at).getTime();
      stopTimePassed = (startMs + ERROR_RETENTION_MS <= now.getTime());
    }

    if (stopTimePassed) {
      handleScheduleCompletion(sch, activeDb, tz, now);
    }
  }
}

/**
 * Periodic poll tick. Never throws: a bad TZ, a corrupt row, or a DB hiccup
 * must not crash the process from inside setInterval.
 */
function tick(customDb = db, customStreamManager = streamManager, customTz, customNow) {
  try {
    tickInner(customDb, customStreamManager, customTz, customNow);
  } catch (e) {
    console.error('[scheduler] tick failed:', e && e.message);
  }
}

function start() {
  if (timer) return;
  tick(); // immediate first tick
  timer = setInterval(tick, POLL_MS);
}

function stop() {
  if (timer) { clearInterval(timer); timer = null; }
}

/**
 * Reconcile schedules on boot:
 * 1. Mark interrupted one-time schedules (started, stopping, finishing) as error.
 * 2. Mark pending one-time schedules whose entire execution window passed as done (Layer A).
 * 3. Recover active recurring schedules (started, stopping, finishing) -> advance to next occurrence.
 * 4. Recover missed pending recurring occurrences (missed occurrence policy: do not run late, advance to next).
 * Never throws (boot must survive a bad TZ / corrupt row).
 */
function reconcileOnBoot(customDb = db, customTz, customNow) {
  try {
    reconcileInner(customDb, customTz, customNow);
  } catch (e) {
    console.error('[scheduler] reconcileOnBoot failed:', e && e.message);
  }
}

function reconcileInner(customDb, customTz, customNow) {
  const activeDb = customDb || db;
  const tz = safeTz(customTz);
  const now = customNow || new Date();
  const nowIso = now.toISOString();
  scanInvalidScheduleTimes(activeDb, resolveRowIdentity(activeDb, 'schedules'));

  // Round 17: verify boot UPDATEs landed (RAISE(IGNORE) trigger
  // = silent no-op; the schedule would look started/pending in a
  // window that already passed, with no log explaining it).
  const verifyReconcile = (label, countSql, params) => {
    try {
      const left = activeDb.prepare(countSql).get(...(params || [])).c;
      if (left > 0) {
        console.error('[scheduler] Rekonsiliasi jadwal saat boot ('
          + label + ') tidak tuntas: ' + left + ' jadwal masih dalam '
          + 'keadaan lama sesudah UPDATE (mungkin diabaikan trigger '
          + 'RAISE(IGNORE)) dan bisa salah jalan/terlihat aktif.');
      }
    } catch (err) {
      console.error('[scheduler] Verifikasi rekonsiliasi jadwal saat '
        + 'boot (' + label + ') gagal: '
        + (err && err.message ? err.message : String(err))
        + '; tidak bisa dipastikan apakah jadwal sudah berpindah '
        + 'ke keadaan yang benar.');
    }
  };

  // 1. One-time schedules that were left 'started', 'stopping', or 'finishing' when server was down
  activeDb.prepare(`
    UPDATE schedules SET status = 'error',
    last_error = 'server restart during scheduled run'
    WHERE status IN ('started', 'stopping', 'finishing')
      AND (schedule_type = 'once' OR daily_time_start IS NULL)
  `).run();
  verifyReconcile('sekali jalan terputus restart',
    `SELECT COUNT(*) AS c FROM schedules
     WHERE status IN ('started', 'stopping', 'finishing')
       AND (schedule_type = 'once' OR daily_time_start IS NULL)`);

  // 2. Pending one-time schedules whose entire execution window passed while server was down (Layer A)
  activeDb.prepare(`
    UPDATE schedules SET status = 'done',
    last_error = 'missed scheduled window during server downtime'
    WHERE status = 'pending'
      AND (schedule_type = 'once' OR daily_time_start IS NULL)
      AND typeof(stop_at) = 'text'
      AND stop_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*'
      AND date(stop_at) IS NOT NULL
      AND stop_at <= ?
  `).run(nowIso);
  verifyReconcile('jendela sekali jalan terlewat',
    `SELECT COUNT(*) AS c FROM schedules
     WHERE status = 'pending'
       AND (schedule_type = 'once' OR daily_time_start IS NULL)
       AND typeof(stop_at) = 'text'
       AND stop_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*'
      AND date(stop_at) IS NOT NULL
       AND stop_at <= ?`, [nowIso]);

  // 3. Active recurring schedules that were 'started', 'stopping', or 'finishing' when server restarted -> reschedule.
  // Paused ones land in 'cancelled' via handleScheduleCompletion.
  const identity = resolveRowIdentity(activeDb, 'schedules');
  const idSel = identity ? identity.selectSql() + ', ' : '';
  const activeRecurring = activeDb.prepare(`
    SELECT ${idSel}* FROM schedules
    WHERE status IN ('started', 'stopping', 'finishing')
      AND (schedule_type = 'daily' OR schedule_type = 'days')
      AND daily_time_start IS NOT NULL
  `).safeIntegers(true).all().map(normalizeRow);

  for (const sch of activeRecurring) {
    handleScheduleCompletion(sch, activeDb, tz, now);
  }
  if (activeRecurring.length) {
    verifyReconcile('berulang terputus restart',
      `SELECT COUNT(*) AS c FROM schedules
       WHERE status IN ('started', 'stopping', 'finishing')
         AND (schedule_type = 'daily' OR schedule_type = 'days')
         AND daily_time_start IS NOT NULL`);
  }

  // 4. Pending recurring schedules with missed start_at in the past -> advance without executing late
  const missedPending = activeDb.prepare(`
    SELECT ${idSel}* FROM schedules
    WHERE status = 'pending'
      AND (schedule_type = 'daily' OR schedule_type = 'days')
      AND daily_time_start IS NOT NULL
      AND (paused = 0 OR paused IS NULL)
      AND typeof(start_at) = 'text'
      AND start_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*'
      AND date(start_at) IS NOT NULL
      AND start_at <= ?
  `).safeIntegers(true).all(nowIso).map(normalizeRow);

  for (const sch of missedPending) {
    if (!scheduleTimesValid(sch, identity)) continue;
    handleScheduleCompletion(sch, activeDb, tz, now);
  }
  if (missedPending.length) {
    verifyReconcile('berulang terlewat',
      `SELECT COUNT(*) AS c FROM schedules
       WHERE status = 'pending'
         AND (schedule_type = 'daily' OR schedule_type = 'days')
         AND daily_time_start IS NOT NULL
         AND (paused = 0 OR paused IS NULL)
         AND typeof(start_at) = 'text'
         AND start_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*'
      AND date(start_at) IS NOT NULL
         AND start_at <= ?`, [nowIso]);
  }
}

module.exports = {
  start,
  stop,
  tick,
  reconcileOnBoot,
  handleScheduleCompletion,
};
