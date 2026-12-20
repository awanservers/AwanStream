// Schedule runner: polls the `schedules` table and auto-starts / auto-stops
// streams at the configured times. Works entirely in UTC; views convert to TZ.
const path = require('path');
const { db } = require('./db');
const streamManager = require('./streamManager');
const {
  computeNextOccurrence, isValidTime, isRealYmd, parseRepeatDays,
} = require('./scheduler/occurrence');
const { safeTz } = require('./timezone');
const { decryptSecret, isEncrypted } = require('./secretBox');
const { canonicalRtmpUrl, sameRtmpTarget } = require('./rtmpUrl');
const { resolveRowIdentity } = require('./rowIdentity');
const { parseExactId, isSafeId, formatIdForLog, normalizeRow } = require('./exactId');
const { parseScheduleTime } = require('./scheduleTime');
const {
  markedLiveConflict: markedLiveConflictRow,
  STOP_FAILED_MARK, stopFailedMarkWhere,
} = require('./stopFailedMark');
const youtubeLive = require('./youtubeLive');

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

// Round 19/20: legacy start_at/stop_at are not always ISO text.
// A BLOB/numeric/garbage value compares greater than every
// ISO string in SQL, so the schedule silently never fired
// (or a garbage '0...' fired immediately). Round 20: even
// readable legacy shapes (space-separated CURRENT_TIMESTAMP,
// fixed offsets, date-only, fractional) sorted wrong against
// nowIso lexicographically — windows closed as missed without
// running, offset starts fired hours late, impossible dates
// normalised to another day. All comparisons below are on the
// parsed epoch (src/scheduleTime.js); an unparseable/impossible
// time is logged once per row state and never drives a start
// or a timed stop. Paths that need no time at all (paused
// started, stream already finished) do NOT consult it.
// Round 21: every decision is gated ONLY on the time it needs.
// scheduleTimesValid below is now just the once-per-state log
// scan; it must not gate an action whose own time is provable
// (a garbage start_at used to block stopping a started stream
// whose stop_at was valid and past, so RTMP ran unbounded; a
// garbage stop_at blocked advancing a recurring schedule whose
// start had passed, leaving a zombie pending/error row).
function isValidScheduleTime(value) {
  return parseScheduleTime(value) !== null;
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

// Round 24 mayor: the stop-failed mark (set by the schedule
// routes when pause/cancel could not stop a live stream) is
// persistent state. Scheduler transitions must never clear
// or overwrite it while the stream may still be pushing:
// every last_error write below preserves an existing mark
// via this CASE, tick() clears it only once the stream is
// proven stopped, and a scheduler stop that fails SETS it.
// Round 28: same ASCII case-insensitive prefix definition
// as the gate/UI/handlers (src/stopFailedMark.js), never a
// bare LIKE whose case rules drift from JS startsWith.
const preserveMark = (expr) =>
  'CASE WHEN ' + stopFailedMarkWhere('last_error') + ' '
  + 'THEN last_error ELSE ' + expr + ' END';
function markStopFailed(activeDb, sch) {
  try {
    updateScheduleRow(activeDb, sch, 'last_error=?',
      [STOP_FAILED_MARK
        + ' saat jadwal di-pause/dibatalkan; stream mungkin '
        + 'masih live, hentikan manual di Sesi Aktif.']);
  } catch (_) { /* log line at the call site tells the truth */ }
}
// Another physical schedule row owns the live run for this
// stream (legacy overlap): this row must not stop it.
function otherLiveSchedule(activeDb, sch, identity) {
  try {
    const rows = activeDb.prepare(
      'SELECT ' + (identity ? identity.selectSql() + ', ' : '')
      + "* FROM schedules WHERE stream_id IS ? "
      + "AND status IN ('started', 'stopping', 'finishing')")
      .safeIntegers(true).all(parseExactId(sch.stream_id))
      .map(normalizeRow);
    const selfKey = identity ? identity.rowKey(sch) : null;
    return rows.some((row) => !selfKey || !identity
      || identity.rowKey(row) !== selfKey);
  } catch (_) { return false; }
}
function streamStillRunning(activeDb, sch, sm) {
  try {
    if (sm && sm.isRunning && isSafeId(sch.stream_id)
      && sm.isRunning(Number(sch.stream_id))) return true;
  } catch (_) { return true; }
  try {
    return activeDb.prepare(
      'SELECT status FROM streams WHERE id IS ?')
      .all(parseExactId(sch.stream_id))
      .some((r) => r.status === 'running');
  } catch (_) { return true; }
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
      "status = 'pending', start_at = ?, stop_at = ?, "
      + "last_error = " + preserveMark('NULL'),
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
    // No next occurrence: say WHY honestly. A garbage daily
    // time / date bound / repeat set is a broken configuration,
    // not an ended date range.
    const configBroken = !isValidTime(sch.daily_time_start)
      || (sch.mode_duration === 'duration'
        ? !(Number(sch.duration_hours) > 0
          && Number(sch.duration_hours) <= 7 * 24)
        : Boolean(sch.daily_time_stop)
          && !isValidTime(sch.daily_time_stop))
      || (sch.date_range_start && !isRealYmd(sch.date_range_start))
      || (sch.date_range_end && !isRealYmd(sch.date_range_end))
      || (sch.schedule_type === 'days'
        && parseRepeatDays(sch.repeat_days).size === 0);
    const changes = updateScheduleRow(activeDb, sch,
      "status = 'done', last_error = " + preserveMark('?'),
      [configBroken
        ? 'Konfigurasi jadwal berulang tidak terbaca (jam/tanggal/hari), jadwal ditutup'
        : 'Rentang tanggal telah berakhir']);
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
    + `sc.*, sc.id AS schedule_id, st.rtmp_url, st.stream_key
    FROM schedules sc JOIN streams st ON st.id = sc.stream_id
    WHERE sc.status IN ('started', 'stopping', 'finishing')
  `).safeIntegers(true).all().map(normalizeRow);
  return rows.map((r) => {
    // Jadwal event otomatis push ke ingestion event-nya sendiri;
    // stream key manual tersimpan bukan target bersama.
    const key = r.auto_youtube_event ? '' : (decryptSecret(r.stream_key) || '');
    return {
      scheduleId: r.schedule_id,
      scheduleKey: scheduleRowKey(r, identity),
      streamId: r.stream_id,
      url: canonicalRtmpUrl(r.rtmp_url),
      key,
      // Round 26: undecryptable live key = unknown target key,
      // not proven different from the candidate's.
      keyUnknown: !r.auto_youtube_event && !key && isEncrypted(r.stream_key),
    };
  });
}

function isRecurringSchedule(sch) {
  return (sch.schedule_type === 'daily' || sch.schedule_type === 'days')
    && Boolean(sch.daily_time_start);
}

// ---- Fase 2: event otomatis YouTube -------------------------------------
// tick tetap sinkron untuk semua jalur lama; pembuatan event (async,
// panggilan API) berjalan sebagai task terlacak per jadwal. Status
// jadwal sudah di-claim 'started' sebelum task mulai, dan run
// persisten di youtube_live_runs membuat tick/restart berikutnya
// tidak membuat event dobel. Kegagalan event = jadwal error SEBELUM
// RTMP jalan; tidak pernah fallback ke stream key manual.
const inFlightEventTasks = new Map(); // scheduleRowKey -> Promise
function trackEventTask(key, promise) {
  const tracked = Promise.resolve(promise).catch((err) => {
    console.error('[scheduler] Task event YouTube gagal: '
      + (err && err.message ? err.message : String(err)));
  });
  inFlightEventTasks.set(key, tracked);
  tracked.finally(() => {
    if (inFlightEventTasks.get(key) === tracked) inFlightEventTasks.delete(key);
  });
  return tracked;
}
async function _whenEventIdle() {
  while (inFlightEventTasks.size) {
    await Promise.allSettled([...inFlightEventTasks.values()]);
  }
}
function completeEventForSchedule(sch, identity) {
  if (!sch || !sch.auto_youtube_event) return;
  trackEventTask('complete:' + scheduleRowKey(sch, identity),
    youtubeLive.completeActiveRunForSchedule(sch.id));
}
async function launchEventSchedule({ sch, stream, video, audioPath, sm, activeDb, nowMsFn }) {
  const failSchedule = (message) => {
    // Hanya jadwal yang masih 'started' yang ditandai error; jadwal
    // yang sudah di-pause/dibatalkan user selama event dibuat tidak
    // ditimpa statusnya.
    const fresh = activeDb.prepare('SELECT status, paused FROM schedules WHERE id=?')
      .get(sch.id);
    if (fresh && fresh.status === 'started' && !fresh.paused) {
      updateScheduleRow(activeDb, sch,
        "status='error', last_error=" + preserveMark('?'), [message]);
    }
  };
  let prepared;
  try {
    prepared = await youtubeLive.prepareRun({
      schedule: sch, stream, occurrenceStart: String(sch.start_at),
    });
  } catch (err) {
    if (err && err.code === 'YT_LIVE_CANCELLED') return;
    console.error('[scheduler] Event YouTube jadwal id=' + String(sch.id)
      + ' gagal dibuat, RTMP tidak dijalankan: ' + err.message);
    failSchedule(err.message);
    return;
  }
  // Jadwal bisa di-pause/dibatalkan/lewat stop selama event dibuat:
  // jangan push RTMP ke event yang sudah tidak diinginkan.
  const fresh = activeDb.prepare('SELECT status, paused, stop_at FROM schedules WHERE id=?')
    .get(sch.id);
  const stopMs = fresh && fresh.stop_at ? parseScheduleTime(fresh.stop_at) : null;
  // Jam harus sama dengan jam tick yang memutuskan jadwal ini due:
  // tick berjam suntikan (tes) tidak boleh dicampur jam dinding,
  // kalau tidak guard ini membatalkan RTMP begitu jam asli melewati
  // stop_at skenario. Produksi (tanpa suntikan) tetap jam dinding
  // saat guard dievaluasi, jadi stop yang lewat selama event dibuat
  // tetap tertangkap.
  const guardNowMs = nowMsFn ? nowMsFn() : Date.now();
  if (!fresh || fresh.status !== 'started' || fresh.paused
    || (stopMs !== null && stopMs <= guardNowMs)) {
    try { await youtubeLive.completeRun(prepared.run.id); } catch (_) {}
    return;
  }
  try {
    sm.startStream(
      stream,
      video ? path.join(__dirname, '..', 'public', 'uploads', video.filename) : '',
      audioPath,
      { rtmpOverride: {
        url: prepared.ingestion.address, key: prepared.ingestion.key,
      } },
    );
  } catch (err) {
    console.error('[scheduler] RTMP jadwal event id=' + String(sch.id)
      + ' gagal jalan: ' + err.message);
    try { await youtubeLive.failRun(prepared.run.id, err); } catch (_) {}
    if (sm.clearRtmpOverride) sm.clearRtmpOverride(stream.id);
    failSchedule('Stream gagal dijalankan: ' + err.message);
    return;
  }
  try {
    await youtubeLive.transitionToLive(prepared.run.id);
  } catch (err) {
    console.error('[scheduler] Event YouTube jadwal id=' + String(sch.id)
      + ' gagal disiarkan: ' + err.message);
    try { sm.stopStream(Number(sch.stream_id)); } catch (_) {}
    try { await youtubeLive.failRun(prepared.run.id, err); } catch (_) {}
    failSchedule(err.message);
  }
}

function tickInner(customDb, customStreamManager, customTz, customNow) {
  const activeDb = customDb || db;
  const identity = resolveRowIdentity(activeDb, 'schedules');
  const idSel = identity ? identity.selectSql() + ', ' : '';
  const idSelS = identity ? identity.selectSql('s.') + ', ' : '';
  const sm = customStreamManager || streamManager;
  const tz = safeTz(customTz);
  const now = customNow || new Date();
  const nowMs = now.getTime();
  scanInvalidScheduleTimes(activeDb, identity);

  // Round 24: a stop-failed mark clears only when its stream
  // is proven stopped (manager idle AND no stream row
  // running, safe exact id). While it may still push, every
  // transition below preserves the mark (preserveMark).
  try {
    const markedRows = activeDb.prepare(
      'SELECT ' + idSel + '* FROM schedules WHERE '
      + stopFailedMarkWhere('last_error'))
      .safeIntegers(true).all()
      .map(normalizeRow);
    for (const sch of markedRows) {
      if (!isSafeId(sch.stream_id)) continue;
      if (streamStillRunning(activeDb, sch, sm)) continue;
      updateScheduleRow(activeDb, sch, 'last_error=NULL', [],
        ' AND ' + stopFailedMarkWhere('last_error'));
    }
  } catch (err) {
    console.error('[scheduler] Pemeriksaan tanda gagal-stop gagal: '
      + (err && err.message ? err.message : String(err))
      + '; tanda dipertahankan.');
  }

  // 0. Close/advance pending schedules whose whole window already passed.
  // They used to stay 'pending' forever (zombie): the start query below
  // excludes stop_at <= now, and nothing else ever touched them outside
  // reconcileOnBoot. Recurring ones jump to the next occurrence; one-time
  // ones are done. Paused rows are left alone (resume validates them).
  // Epoch comparison in JS, never lexicographic SQL: a legacy
  // space/offset stop_at sorted wrong against nowIso and the
  // window was closed as missed (or never closed) silently.
  const expiredPending = activeDb.prepare(`
    SELECT ${idSel}* FROM schedules
    WHERE status = 'pending'
      AND (paused = 0 OR paused IS NULL)
      AND stop_at IS NOT NULL
  `).safeIntegers(true).all().map(normalizeRow)
    .filter((sch) => {
      const stopMs = parseScheduleTime(sch.stop_at);
      return stopMs !== null && stopMs <= nowMs;
    })
    .sort((a, b) => {
      const am = parseScheduleTime(a.start_at);
      const bm = parseScheduleTime(b.start_at);
      if (am === null && bm === null) return 0;
      if (am === null) return 1;
      if (bm === null) return -1;
      return am - bm;
    });
  for (const sch of expiredPending) {
    const claimChanges = updateScheduleRow(activeDb, sch,
      "status = 'finishing'", [], " AND status = 'pending'");
    if (!claimChanges) continue;
    const isRecurring = (sch.schedule_type === 'daily' || sch.schedule_type === 'days') && sch.daily_time_start;
    if (!isRecurring) {
      updateScheduleRow(activeDb, sch,
        "status = 'done', last_error = "
        + preserveMark("'Jendela jadwal terlewat'"));
    } else {
      handleScheduleCompletion(sch, activeDb, tz, now);
    }
  }

  // 0a. Pending rows whose window cannot be proven open must
  // not zombie and must not start (round 21):
  // - recurring, start unreadable: the daily pattern still
  //   defines the next occurrence, so advance/heal to it
  //   (never run the unknowable occurrence late);
  // - recurring, start passed but stop unreadable: window end
  //   unprovable, running could push RTMP unbounded -> skip
  //   this occurrence, advance to the next;
  // - one-time, start passed but stop unreadable: same
  //   unbounded risk with no next occurrence -> error, honest
  //   last_error, user edits the time to re-arm.
  // A future valid start with garbage stop is left alone until
  // its start arrives (manual fix still possible); a garbage
  // start one-time row is left pending for manual fix (its
  // stop, if valid and past, already closed it in step 0).
  const blockedPending = activeDb.prepare(`
    SELECT ${idSel}* FROM schedules
    WHERE status = 'pending'
      AND (paused = 0 OR paused IS NULL)
  `).safeIntegers(true).all().map(normalizeRow)
    .filter((sch) => {
      const startMs = parseScheduleTime(sch.start_at);
      const stopGarbage = sch.stop_at !== null
        && sch.stop_at !== undefined
        && parseScheduleTime(sch.stop_at) === null;
      if (isRecurringSchedule(sch)) {
        return startMs === null
          || (startMs <= nowMs && stopGarbage);
      }
      return startMs !== null && startMs <= nowMs && stopGarbage;
    });
  for (const sch of blockedPending) {
    const claimChanges = updateScheduleRow(activeDb, sch,
      "status = 'finishing'", [], " AND status = 'pending'");
    if (!claimChanges) continue;
    if (isRecurringSchedule(sch)) {
      handleScheduleCompletion(sch, activeDb, tz, now);
    } else {
      updateScheduleRow(activeDb, sch,
        "status = 'error', last_error = "
        + preserveMark("'Waktu berhenti jadwal "
          + "tidak terbaca, jadwal tidak dijalankan agar stream "
          + "tidak jalan tanpa batas; edit waktunya'"));
    }
  }

  // 0b. A started schedule that got paused (paused=1) must stop its stream.
  // The routes stop it immediately; this is the safety net for rows paused
  // any other way, so RTMP never keeps pushing without a live schedule.
  const pausedStarted = activeDb.prepare(`
    SELECT ${idSel}* FROM schedules WHERE status = 'started' AND paused = 1
  `).safeIntegers(true).all().map(normalizeRow);
  for (const sch of pausedStarted) {
    // No scheduleTimesValid gate: pausing needs no valid time,
    // and a garbage stop_at must not keep RTMP pushing until
    // manual stop (round 20 minor 1). The bad time itself is
    // still logged by the scan above.
    if (skipUnsafe(sch, identity, 'dihentikan otomatis')) continue;
    const claimChanges = updateScheduleRow(activeDb, sch,
      "status = 'stopping'", [], " AND status = 'started'");
    if (!claimChanges) continue;
    // Round 24 owner rule: another started schedule for the
    // same stream owns the live run; do not stop it here.
    const ownsLive = !otherLiveSchedule(activeDb, sch, identity);
    if (ownsLive) {
      try { sm.stopStream(Number(sch.stream_id)); } catch (err) {
        console.error('[scheduler] Gagal menghentikan stream jadwal '
          + 'paused id=' + String(sch.id) + ': '
          + (err && err.message ? err.message : String(err))
          + '; stream bisa tetap jalan sampai dihentikan manual.');
      }
    }
    handleScheduleCompletion(sch, activeDb, tz, now);
    if (ownsLive && streamStillRunning(activeDb, sch, sm)) {
      markStopFailed(activeDb, sch);
    }
    completeEventForSchedule(sch, identity);
  }

  // 1. Start any pending schedule whose start_at has arrived.
  // Layer B protection: a schedule whose stop epoch has passed
  // is NEVER started, whatever shape its legacy times take.
  const toStart = activeDb.prepare(`
    SELECT ${idSelS}s.*, st.video_id, st.status AS stream_status,
           st.rtmp_url AS stream_rtmp_url, st.stream_key AS stream_key_enc
    FROM schedules s
    JOIN streams st ON st.id = s.stream_id
    WHERE s.status = 'pending'
      AND (s.paused = 0 OR s.paused IS NULL)
  `).safeIntegers(true).all().map(normalizeRow)
    .filter((sch) => {
      const startMs = parseScheduleTime(sch.start_at);
      if (startMs === null || startMs > nowMs) return false;
      if (sch.stop_at === null || sch.stop_at === undefined) return true;
      const stopMs = parseScheduleTime(sch.stop_at);
      return stopMs !== null && stopMs > nowMs;
    })
    .sort((a, b) => (parseScheduleTime(a.start_at)
      - parseScheduleTime(b.start_at))
      || String(a.id).localeCompare(String(b.id)));

  const justStartedIds = new Set();

  for (const sch of toStart) {
    // No combined-times gate: the filter above already proved
    // start valid+due and stop absent or valid+future.
    if (skipUnsafe(sch, identity, 'dijalankan')) continue;
    // Never steal a stream that is already live (started manually or by
    // another schedule, incl. another stream row with the same RTMP
    // url+key). Leave the schedule pending: it starts if the stream frees
    // up inside its window, and step 0 closes/advances it if the window
    // passes while busy. Claiming it here used to mark it 'started' and
    // later stop the other owner's stream at this schedule's stop_at.
    const live = liveTargets(activeDb);
    // Round 26: canonical endpoint (scheme/host case, host
    // trailing dot, default port) via the one shared helper,
    // so a respelled same endpoint is busy, not a double-push.
    const myUrl = canonicalRtmpUrl(sch.stream_rtmp_url);
    // Jadwal event otomatis push ke ingestion event-nya sendiri:
    // key manual tersimpan bukan target bersama, jadi tidak
    // memblokir/diblokir jadwal manual berkey sama di stream lain.
    const myKey = sch.auto_youtube_event
      ? '' : (decryptSecret(sch.stream_key_enc) || '');
    const myKeyUnknown = !sch.auto_youtube_event
      && !myKey && isEncrypted(sch.stream_key_enc);
    const busy = sm.isRunning(Number(sch.stream_id)) || live.some((t) =>
      t.scheduleKey !== scheduleRowKey(sch, identity) &&
      ((parseExactId(t.streamId) !== null
          && parseExactId(t.streamId) === parseExactId(sch.stream_id))
        || sameRtmpTarget(
          { url: t.url, key: t.key, keyUnknown: t.keyUnknown },
          { url: myUrl, key: myKey, keyUnknown: myKeyUnknown })));
    if (busy) continue;

    // Round 25 mayor: the busy gate above only sees a live
    // started/stopping/finishing owner or the manager. A
    // stop-failed mark is neither: pause moved the marked
    // row to cancelled while its stream kept pushing, so a
    // same-stream/same-key twin pending row started over it
    // (double-push), and a marked pending row itself started
    // over its own not-yet-stopped stream (DB running,
    // manager idle) and overwrote the mark's meaning. Defer
    // (stay pending, mark untouched, no claim) while the
    // marked stream — own row included, no exclusion — is
    // not proven stopped on BOTH sides (manager idle AND no
    // stream row running). A proven-stopped mark is cleared
    // at the top of tick and never reaches this gate; the
    // window logic (step 0) still closes/advances a deferred
    // row whose stop_at passes, preserving the mark.
    let markedRow = null;
    let markedCheckFailed = false;
    try {
      markedRow = markedLiveConflictRow(activeDb, sm, {
        streamId: sch.stream_id,
        rtmpUrl: sch.auto_youtube_event ? null : myUrl,
        plainKey: myKey,
        keyEnc: sch.auto_youtube_event ? null : sch.stream_key_enc,
      });
    } catch (err) {
      // A failed check proves nothing: defer, never start blind.
      markedCheckFailed = true;
      logOnce('markcheck:' + scheduleRowKey(sch, identity),
        '[scheduler] Jadwal id=' + formatIdForLog(sch.id)
        + ' ditunda: pemeriksaan tanda gagal-stop gagal ('
        + (err && err.message ? err.message : String(err))
        + '), jadi tidak bisa dibuktikan stream/stream key '
        + 'yang sama sudah berhenti. Jadwal dibiarkan pending.');
    }
    if (markedCheckFailed) continue;
    if (markedRow) {
      logOnce('markedlive:' + scheduleRowKey(sch, identity)
        + ':' + scheduleRowKey(markedRow, identity)
        + ':' + String(markedRow.last_error || ''),
        '[scheduler] Jadwal id=' + formatIdForLog(sch.id)
        + ' ditunda: ada jadwal stream/stream key yang sama '
        + 'dengan tanda stream gagal dihentikan dan stream-nya '
        + 'belum terbukti berhenti (mungkin masih live), jadi '
        + 'memulainya bisa mendorong stream key yang sama dua '
        + 'kali. Jadwal dibiarkan pending dan tanda '
        + 'dipertahankan; hentikan stream itu manual di Sesi '
        + 'Aktif atau lewat tombol Coba Hentikan Lagi.'
        + (markedRow._markBlockReason === 'key-unknown'
          ? ' (Stream key salah satu jadwal tidak bisa didekripsi,'
            + ' jadi tidak terbukti berbeda.)'
          : markedRow._markBlockReason === 'orphan-unknown'
            ? ' (Target jadwal bertanda tidak diketahui, jadi'
              + ' tidak bisa dibuktikan berbeda.)'
            : markedRow._markBlockReason === 'url-unknown'
              ? ' (URL target jadwal bertanda kosong/tidak'
                + ' diketahui, jadi tidak bisa dibuktikan'
                + ' berbeda.)'
              : ''));
      continue;
    }

    // Resolve the stream row exactly: a duplicate stream id
    // must never start whichever copy .get() happens to return
    // first (wrong video/key). Ambiguous stays pending + log.
    let streamRow = null;
    let isMuxing = false;
    let ambiguousRef = null;
    try {
      const streamRows = activeDb.prepare(
        'SELECT * FROM streams WHERE id IS ?')
        .safeIntegers(true).all(parseExactId(sch.stream_id))
        .map(normalizeRow);
      if (streamRows.length > 1) {
        ambiguousRef = 'stream_id ' + formatIdForLog(sch.stream_id)
          + ' cocok dengan ' + streamRows.length + ' baris streams';
      } else {
        streamRow = streamRows[0] || null;
      }
    } catch (_) { /* check must never break the tick */ }
    if (ambiguousRef) {
      logOnce('ambigref:' + scheduleRowKey(sch, identity) + ':' + ambiguousRef,
        '[scheduler] Jadwal id=' + formatIdForLog(sch.id)
        + ' tidak dijalankan: ' + ambiguousRef + '; perbaiki id '
        + 'duplikat itu manual agar tidak menjalankan stream lain. '
        + 'Jadwal dibiarkan pending.');
      continue;
    }
    if (streamRow && streamRow.playlist_id != null
      && isSafeId(streamRow.playlist_id)) {
      try {
        const pls = activeDb.prepare(
          'SELECT type FROM playlists WHERE id IS ?')
          .all(parseExactId(streamRow.playlist_id));
        isMuxing = pls.length === 1 && pls[0].type === 'muxing';
        if (pls.length > 1) {
          ambiguousRef = 'playlist_id '
            + formatIdForLog(streamRow.playlist_id) + ' cocok dengan '
            + pls.length + ' baris playlists';
        }
      } catch (_) { /* manager re-validates on start */ }
    }
    if (ambiguousRef) {
      logOnce('ambigref:' + scheduleRowKey(sch, identity) + ':' + ambiguousRef,
        '[scheduler] Jadwal id=' + formatIdForLog(sch.id)
        + ' tidak dijalankan: ' + ambiguousRef + '; perbaiki id '
        + 'duplikat itu manual agar tidak menjalankan playlist lain. '
        + 'Jadwal dibiarkan pending.');
      continue;
    }

    // Round 20 minor 7: only refs this stream type actually
    // plays may block the start. A muxing playlist stream plays
    // its playlist items (own audio items), so a legacy unsafe
    // video_id/audio_id on the stream row is irrelevant; a
    // single/video-playlist stream plays video_id + the audio
    // overlay, and playlist_id when set (advance/muxing switch
    // in the manager). An unsafe playlist_id itself always
    // blocks: its type cannot be proven without guessing.
    if (streamRow) {
      const usedRefs = isMuxing
        ? ['playlist_id']
        : ['video_id', 'playlist_id', 'audio_id'];
      const badRef = usedRefs.find(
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
      // Duplicate video/audio rows for the refs actually played:
      // status/file decisions must not take the first copy.
      const dupChecks = isMuxing ? [] : [
        ['videos', streamRow.video_id, 'video_id'],
        ['audio_tracks', streamRow.audio_id, 'audio_id'],
      ];
      let dupRef = null;
      for (const [table, refId, col] of dupChecks) {
        if (refId === null || refId === undefined) continue;
        try {
          const n = activeDb.prepare('SELECT COUNT(*) AS c FROM '
            + table + ' WHERE id IS ?')
            .safeIntegers(true).get(parseExactId(refId)).c;
          if (Number(n) > 1) {
            dupRef = col + ' ' + formatIdForLog(refId)
              + ' cocok dengan ' + String(n) + ' baris ' + table;
            break;
          }
        } catch (_) { /* check must never break the tick */ }
      }
      if (dupRef) {
        logOnce('ambigref:' + scheduleRowKey(sch, identity) + ':' + dupRef,
          '[scheduler] Jadwal id=' + formatIdForLog(sch.id)
          + ' tidak dijalankan: ' + dupRef + '; perbaiki id '
          + 'duplikat itu manual agar tidak memutar file lain. '
          + 'Jadwal dibiarkan pending.');
        continue;
      }
    }

    // Defer (stay pending) while a normalize is active/queued for any
    // audio this stream plays, its video is still unverified, or its
    // audio overlay is unverified/error:
    // starting now would race the normalize file swap / stream an
    // unchecked file. The window logic above closes the schedule if
    // the wait outlasts stop_at. Muxing streams skip the
    // video/overlay status checks (not what they play).
    try {
      const audioManager = require('./audioManager');
      const normBusy = streamRow ? audioManager.normalizeActiveForStream(streamRow) : null;
      const vidRow = !isMuxing && streamRow && streamRow.video_id != null
        ? activeDb.prepare('SELECT status FROM videos WHERE id IS ?')
          .get(parseExactId(streamRow.video_id))
        : null;
      const audRow = !isMuxing && streamRow && streamRow.audio_id
        ? activeDb.prepare('SELECT status FROM audio_tracks WHERE id IS ?')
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
          updateScheduleRow(activeDb, sch,
            'last_error=' + preserveMark('?'), [deferReason]);
        }
        continue;
      }
    } catch (_) { /* check must never break the tick */ }

    // ATOMIC CLAIM: Only one runner / process can transition pending -> started.
    // If another tick or callback already claimed it, claim.changes === 0.
    const claimChanges = updateScheduleRow(activeDb, sch,
      "status = 'started', last_error = " + preserveMark('NULL'), [],
      " AND status = 'pending'");

    if (!claimChanges) {
      continue;
    }

    justStartedIds.add(scheduleRowKey(sch, identity));

    const stream = streamRow;
    if (!stream) {
      updateScheduleRow(activeDb, sch,
        "status='error', last_error=" + preserveMark("'stream not found'"));
      continue;
    }
    // A muxing stream plays its playlist items; video_id on the
    // row is not read, so a missing/unsafe video must not error
    // the schedule. Other streams need exactly the one video
    // row proven above.
    const video = !isMuxing && stream.video_id != null
      ? normalizeRow(activeDb.prepare(
        'SELECT * FROM videos WHERE id IS ?')
        .safeIntegers(true).get(parseExactId(stream.video_id)))
      : null;
    if (!isMuxing && !video) {
      updateScheduleRow(activeDb, sch,
        "status='error', last_error=" + preserveMark("'video not found'"));
      continue;
    }

    try {
      // Resolve audio overlay path if configured (exact id;
      // muxing streams carry their own audio items).
      let audioPath = null;
      if (!isMuxing && stream.audio_id) {
        const audioManager = require('./audioManager');
        audioPath = audioManager.getFilePath(stream.audio_id);
      }
      // Manager is Number-keyed; every id this stream type
      // actually plays was proven a safe integer above, so
      // those conversions are exact. Irrelevant unsafe refs
      // (muxing video_id/audio_id) are nulled in the object
      // handed over, never Number()-rounded onto another row.
      for (const col of ['id', 'video_id', 'playlist_id', 'audio_id']) {
        if (typeof stream[col] === 'bigint') {
          stream[col] = isSafeId(stream[col])
            ? Number(stream[col]) : null;
        }
      }
      if (sch.auto_youtube_event) {
        if (activeDb !== db) {
          throw new Error('Event otomatis YouTube hanya jalan di database aplikasi.');
        }
        trackEventTask('launch:' + scheduleRowKey(sch, identity),
          launchEventSchedule({
            sch, stream, video, audioPath, sm, activeDb,
            nowMsFn: customNow ? () => nowMs : null,
          }));
        continue;
      }
      sm.startStream(
        stream,
        video ? path.join(__dirname, '..', 'public', 'uploads',
          video.filename) : '',
        audioPath
      );
    } catch (e) {
      updateScheduleRow(activeDb, sch,
        "status='error', last_error=" + preserveMark('?'), [e.message]);
    }
  }

  // 2. Stop any started schedule whose stop_at has passed.
  const toStop = activeDb.prepare(`
    SELECT ${idSel}* FROM schedules
    WHERE status='started' AND stop_at IS NOT NULL
  `).safeIntegers(true).all().map(normalizeRow)
    .filter((sch) => {
      const stopMs = parseScheduleTime(sch.stop_at);
      return stopMs !== null && stopMs <= nowMs;
    });

  for (const sch of toStop) {
    if (justStartedIds.has(scheduleRowKey(sch, identity))) continue;
    // Round 21 mayor: stopping needs only a valid, past
    // stop_at (proven by the filter). A garbage start_at is
    // logged by the scan but must never keep RTMP pushing
    // past its stop without bound.
    if (skipUnsafe(sch, identity, 'dihentikan otomatis')) continue;
    // Atomic claim for stopping
    const claimChanges = updateScheduleRow(activeDb, sch,
      "status = 'stopping'", [], " AND status = 'started'");
    if (!claimChanges) continue;

    const ownsLive = !otherLiveSchedule(activeDb, sch, identity);
    if (ownsLive) {
      try {
        sm.stopStream(Number(sch.stream_id));
      } catch (err) {
        console.error('[scheduler] Gagal menghentikan stream jadwal '
          + 'id=' + String(sch.id) + ': '
          + (err && err.message ? err.message : String(err))
          + '; stream bisa tetap jalan sampai dihentikan manual.');
      }
    }

    handleScheduleCompletion(sch, activeDb, tz, now);
    completeEventForSchedule(sch, identity);
    // Round 24: a timed stop that failed leaves the mark on
    // the advanced/done row, so edit/delete/resume cannot
    // quietly proceed over a still-pushing stream; tick
    // clears it once the stream is proven stopped.
    if (ownsLive && streamStillRunning(activeDb, sch, sm)) {
      markStopFailed(activeDb, sch);
    }
  }

  // 3. Mark done or advance any started schedule whose stream has exited on its own.
  const finishedRows = activeDb.prepare(`
    SELECT ${idSelS}s.*, st.status AS stream_status
    FROM schedules s
    JOIN streams st ON st.id = s.stream_id
    WHERE s.status = 'started'
  `).safeIntegers(true).all().map(normalizeRow);
  // Duplicate stream rows sharing one id: the schedule is only
  // finished when NO copy is running — one idle copy must not
  // close a schedule whose other copy is live.
  const finishedByKey = new Map();
  for (const sch of finishedRows) {
    const key = scheduleRowKey(sch, identity);
    if (sch.stream_status === 'running') {
      finishedByKey.set(key, null);
    } else if (!finishedByKey.has(key)) {
      finishedByKey.set(key, sch);
    }
  }
  const finishedStarted = [...finishedByKey.values()].filter(Boolean);

  for (const sch of finishedStarted) {
    if (justStartedIds.has(scheduleRowKey(sch, identity))) continue;
    // Event otomatis yang masih dibuat/disiarkan: RTMP memang belum
    // jalan, itu bukan stream selesai. Tunggu task launch-nya.
    if (sch.auto_youtube_event
      && inFlightEventTasks.has('launch:' + scheduleRowKey(sch, identity))) {
      continue;
    }
    // No scheduleTimesValid gate (round 20 minor 1): the stream
    // already exited, so closing the schedule needs no valid
    // stop_at; a garbage stop must not leave it 'started'
    // forever. The bad time is still logged by the scan.
    if (skipUnsafe(sch, identity, 'diselesaikan otomatis')) continue;
    // Stream may be running in the manager while its DB status lags; only
    // finish when the manager agrees it is not running.
    if (sm.isRunning && sm.isRunning(Number(sch.stream_id))) continue;
    const claimChanges = updateScheduleRow(activeDb, sch,
      "status = 'finishing'", [], " AND status = 'started'");
    if (!claimChanges) continue;

    handleScheduleCompletion(sch, activeDb, tz, now);
    completeEventForSchedule(sch, identity);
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
    // Round 21: a garbage stop_at must not block advancing.
    // Timing falls back to start+retention; when neither time
    // is readable the daily pattern still defines the next
    // occurrence, so advance/heal instead of zombie 'error'
    // (retention cannot be proven, logged once below).
    const streamRows = parseExactId(sch.stream_id) !== null
      ? activeDb.prepare('SELECT status FROM streams WHERE id IS ?')
        .all(parseExactId(sch.stream_id))
      : [];
    if (streamRows.some((r) => r.status === 'running')) continue;

    const stopMs = sch.stop_at != null
      ? parseScheduleTime(sch.stop_at) : null;
    const startMs = sch.start_at != null
      ? parseScheduleTime(sch.start_at) : null;
    let stopTimePassed = false;
    if (stopMs !== null) {
      stopTimePassed = stopMs <= nowMs;
    } else if (startMs !== null) {
      // No stop, or garbage stop: retention from start.
      stopTimePassed = startMs + ERROR_RETENTION_MS <= nowMs;
    } else {
      stopTimePassed = true;
      logOnce('errorbadtime:' + scheduleRowKey(sch, identity),
        '[scheduler] Jadwal berulang error id='
        + formatIdForLog(sch.id) + ' punya start_at/stop_at '
        + 'tidak terbaca, jadi masa retensi error tidak bisa '
        + 'dibuktikan; jadwal dimajukan ke kemunculan '
        + 'berikutnya agar tidak macet di status error.');
    }

    if (stopTimePassed) {
      handleScheduleCompletion(sch, activeDb, tz, now);
    }
  }

  // 5. Fase 2: run event aktif yang jadwalnya sudah tidak started
  // (dihapus, selesai, error) diselesaikan di sini supaya broadcast
  // tidak menggantung tanpa catatan. Run jadwal yang masih started
  // tidak disentuh (launch/live memilikinya) — kecuali run
  // pemulihan cleanup_failed/complete_failed, yang broadcast-nya
  // belum bersih dan bukan milik launch yang sedang jalan. Retry
  // pemulihan menghormati backoff persisten next_retry_at supaya
  // tick 15 detik tidak menggerus kuota.
  if (activeDb === db) {
    try {
      const orphanRuns = activeDb.prepare(
        `SELECT r.id, r.schedule_id FROM youtube_live_runs r
         LEFT JOIN schedules sc ON sc.id = r.schedule_id
         WHERE ((r.status IN ('creating', 'ready', 'live', 'completing')
                 AND (sc.id IS NULL OR sc.status NOT IN ('started', 'stopping',
                                                         'finishing')
                      OR sc.paused = 1))
                OR (r.status IN ('complete_failed', 'cleanup_failed')
                    AND (r.next_retry_at IS NULL OR r.next_retry_at <= ?)))`)
        .all(now.toISOString());
      for (const run of orphanRuns) {
        const key = 'complete-run:' + run.id;
        if (!inFlightEventTasks.has(key)) {
          trackEventTask(key, youtubeLive.completeRun(run.id));
        }
      }
    } catch (err) {
      logOnce('yt-live-runs-scan',
        '[scheduler] Pemeriksaan run event YouTube yatim gagal: '
        + (err && err.message ? err.message : String(err)));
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
  const nowMs = now.getTime();
  scanInvalidScheduleTimes(activeDb, resolveRowIdentity(activeDb, 'schedules'));

  // Round 17: verify boot UPDATEs landed (RAISE(IGNORE) trigger
  // = silent no-op; the schedule would look started/pending in a
  // window that already passed, with no log explaining it).
  const verifyReconcile = (label, countSql, params) => {
    try {
      const left = typeof countSql === 'function'
        ? countSql()
        : activeDb.prepare(countSql).get(...(params || [])).c;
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
    last_error = CASE WHEN ${stopFailedMarkWhere('last_error')}
      THEN last_error
      ELSE 'server restart during scheduled run' END
    WHERE status IN ('started', 'stopping', 'finishing')
      AND (schedule_type = 'once' OR daily_time_start IS NULL)
  `).run();
  verifyReconcile('sekali jalan terputus restart',
    `SELECT COUNT(*) AS c FROM schedules
     WHERE status IN ('started', 'stopping', 'finishing')
       AND (schedule_type = 'once' OR daily_time_start IS NULL)`);

  // 2. Pending one-time schedules whose entire execution window
  // passed while server was down (Layer A). Per-row epoch
  // comparison (round 20): the old bulk GLOB/date()/lexicographic
  // UPDATE closed space-format windows that were still open and
  // kept offset windows that had already passed.
  const identity = resolveRowIdentity(activeDb, 'schedules');
  const idSel = identity ? identity.selectSql() + ', ' : '';
  const missedOnce = () => activeDb.prepare(`
    SELECT ${idSel}* FROM schedules
    WHERE status = 'pending'
      AND (schedule_type = 'once' OR daily_time_start IS NULL)
      AND stop_at IS NOT NULL
  `).safeIntegers(true).all().map(normalizeRow)
    .filter((sch) => {
      const stopMs = parseScheduleTime(sch.stop_at);
      return stopMs !== null && stopMs <= nowMs;
    });
  for (const sch of missedOnce()) {
    updateScheduleRow(activeDb, sch,
      "status = 'done', last_error = "
      + preserveMark(
        "'missed scheduled window during server downtime'"),
      [], " AND status = 'pending'");
  }
  verifyReconcile('jendela sekali jalan terlewat',
    () => missedOnce().length);

  // 3. Active recurring schedules that were 'started', 'stopping', or 'finishing' when server restarted -> reschedule.
  // Paused ones land in 'cancelled' via handleScheduleCompletion.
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

  // 4. Pending recurring schedules with missed start_at in the
  // past -> advance without executing late. Epoch comparison:
  // an offset/space start that already passed must advance even
  // though its text sorts after nowIso, and a future one must
  // not advance just because its text sorts before it.
  const missedRecurring = () => activeDb.prepare(`
    SELECT ${idSel}* FROM schedules
    WHERE status = 'pending'
      AND (schedule_type = 'daily' OR schedule_type = 'days')
      AND daily_time_start IS NOT NULL
      AND (paused = 0 OR paused IS NULL)
  `).safeIntegers(true).all().map(normalizeRow)
    .filter((sch) => {
      // Round 21: advance needs only a missed/unreadable
      // start; a garbage stop_at must not zombie the row.
      // An unreadable start heals via the daily pattern.
      const startMs = parseScheduleTime(sch.start_at);
      return startMs === null || startMs <= nowMs;
    });
  const missedPending = missedRecurring();
  for (const sch of missedPending) {
    handleScheduleCompletion(sch, activeDb, tz, now);
  }
  if (missedPending.length) {
    verifyReconcile('berulang terlewat',
      () => missedRecurring().length);
  }
}

module.exports = {
  start,
  stop,
  tick,
  reconcileOnBoot,
  handleScheduleCompletion,
  _parseScheduleTime: parseScheduleTime,
  _whenEventIdle,
};
