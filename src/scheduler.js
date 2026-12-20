// Schedule runner: polls the `schedules` table and auto-starts / auto-stops
// streams at the configured times. Works entirely in UTC; views convert to TZ.
const path = require('path');
const { db } = require('./db');
const streamManager = require('./streamManager');
const { computeNextOccurrence } = require('./scheduler/occurrence');
const { safeTz } = require('./timezone');
const { decryptSecret } = require('./secretBox');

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
function handleScheduleCompletion(sch, customDb = db, customTz, now = new Date()) {
  const activeDb = customDb || db;
  const tz = safeTz(customTz);

  // If schedule was explicitly paused by user, do not advance occurrence
  if (sch.paused === 1) {
    activeDb.prepare(`UPDATE schedules SET status = 'cancelled' WHERE id = ?`).run(sch.id);
    return { rescheduled: false, status: 'cancelled' };
  }

  const isRecurring = (sch.schedule_type === 'daily' || sch.schedule_type === 'days') && Boolean(sch.daily_time_start);

  // If one-time schedule or manual-only run without daily time
  if (!isRecurring) {
    activeDb.prepare(`UPDATE schedules SET status = 'done' WHERE id = ?`).run(sch.id);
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
    activeDb.prepare(`
      UPDATE schedules
      SET status = 'pending',
          start_at = ?,
          stop_at = ?,
          last_error = NULL
      WHERE id = ?
    `).run(nextOcc.startIso, nextOcc.stopIso, sch.id);
    return { rescheduled: true, status: 'pending', nextOcc };
  } else {
    // Reached date_range_end or no further valid occurrences
    activeDb.prepare(`UPDATE schedules SET status = 'done', last_error = 'Rentang tanggal telah berakhir' WHERE id = ?`).run(sch.id);
    return { rescheduled: false, status: 'done' };
  }
}

// Stream ids whose RTMP target (url + plain stream key) is already being
// pushed by a started schedule, mapped to that schedule's id. Two stream
// rows can carry the same key (duplicate, or created twice); starting both
// would fight over one live event.
function liveTargets(activeDb) {
  const rows = activeDb.prepare(`
    SELECT sc.id AS schedule_id, sc.stream_id, st.rtmp_url, st.stream_key
    FROM schedules sc JOIN streams st ON st.id = sc.stream_id
    WHERE sc.status IN ('started', 'stopping', 'finishing')
  `).all();
  return rows.map((r) => ({
    scheduleId: r.schedule_id,
    streamId: r.stream_id,
    url: String(r.rtmp_url || '').trim().replace(/\/+$/, ''),
    key: decryptSecret(r.stream_key) || '',
  }));
}

function tickInner(customDb, customStreamManager, customTz, customNow) {
  const activeDb = customDb || db;
  const sm = customStreamManager || streamManager;
  const tz = safeTz(customTz);
  const now = customNow || new Date();
  const nowIso = now.toISOString();

  // 0. Close/advance pending schedules whose whole window already passed.
  // They used to stay 'pending' forever (zombie): the start query below
  // excludes stop_at <= now, and nothing else ever touched them outside
  // reconcileOnBoot. Recurring ones jump to the next occurrence; one-time
  // ones are done. Paused rows are left alone (resume validates them).
  const expiredPending = activeDb.prepare(`
    SELECT * FROM schedules
    WHERE status = 'pending'
      AND (paused = 0 OR paused IS NULL)
      AND stop_at IS NOT NULL
      AND stop_at <= ?
    ORDER BY start_at ASC
  `).all(nowIso);
  for (const sch of expiredPending) {
    const claim = activeDb.prepare(`
      UPDATE schedules SET status = 'finishing' WHERE id = ? AND status = 'pending'
    `).run(sch.id);
    if (claim.changes === 0) continue;
    const isRecurring = (sch.schedule_type === 'daily' || sch.schedule_type === 'days') && sch.daily_time_start;
    if (!isRecurring) {
      activeDb.prepare(`UPDATE schedules SET status = 'done', last_error = 'Jendela jadwal terlewat' WHERE id = ?`).run(sch.id);
    } else {
      handleScheduleCompletion(sch, activeDb, tz, now);
    }
  }

  // 0b. A started schedule that got paused (paused=1) must stop its stream.
  // The routes stop it immediately; this is the safety net for rows paused
  // any other way, so RTMP never keeps pushing without a live schedule.
  const pausedStarted = activeDb.prepare(`
    SELECT * FROM schedules WHERE status = 'started' AND paused = 1
  `).all();
  for (const sch of pausedStarted) {
    const claim = activeDb.prepare(`
      UPDATE schedules SET status = 'stopping' WHERE id = ? AND status = 'started'
    `).run(sch.id);
    if (claim.changes === 0) continue;
    try { sm.stopStream(sch.stream_id); } catch (_) {}
    handleScheduleCompletion(sch, activeDb, tz, now);
  }

  // 1. Start any pending schedule whose start_at has arrived.
  // Layer B protection: Ensure schedules with stop_at <= nowIso are NEVER started.
  const toStart = activeDb.prepare(`
    SELECT s.*, st.video_id, st.status AS stream_status,
           st.rtmp_url AS stream_rtmp_url, st.stream_key AS stream_key_enc
    FROM schedules s
    JOIN streams st ON st.id = s.stream_id
    WHERE s.status = 'pending'
      AND (s.paused = 0 OR s.paused IS NULL)
      AND s.start_at <= ?
      AND (s.stop_at IS NULL OR s.stop_at > ?)
    ORDER BY s.start_at ASC, s.id ASC
  `).all(nowIso, nowIso);

  const justStartedIds = new Set();

  for (const sch of toStart) {
    // Never steal a stream that is already live (started manually or by
    // another schedule, incl. another stream row with the same RTMP
    // url+key). Leave the schedule pending: it starts if the stream frees
    // up inside its window, and step 0 closes/advances it if the window
    // passes while busy. Claiming it here used to mark it 'started' and
    // later stop the other owner's stream at this schedule's stop_at.
    const live = liveTargets(activeDb);
    const myUrl = String(sch.stream_rtmp_url || '').trim().replace(/\/+$/, '');
    const myKey = decryptSecret(sch.stream_key_enc) || '';
    const busy = sm.isRunning(sch.stream_id) || live.some((t) =>
      t.scheduleId !== sch.id &&
      (t.streamId === sch.stream_id || (myKey && t.key === myKey && t.url === myUrl)));
    if (busy) continue;

    // Defer (stay pending) while a normalize is active/queued for any
    // audio this stream plays, its video is still unverified, or its
    // audio overlay is unverified/error:
    // starting now would race the normalize file swap / stream an
    // unchecked file. The window logic above closes the schedule if
    // the wait outlasts stop_at.
    try {
      const streamRow = activeDb.prepare('SELECT * FROM streams WHERE id=?').get(sch.stream_id);
      const audioManager = require('./audioManager');
      const normBusy = streamRow ? audioManager.normalizeActiveForStream(streamRow) : null;
      const vidRow = streamRow
        ? activeDb.prepare('SELECT status FROM videos WHERE id=?').get(streamRow.video_id)
        : null;
      const audRow = streamRow && streamRow.audio_id
        ? activeDb.prepare('SELECT status FROM audio_tracks WHERE id=?').get(streamRow.audio_id)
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
          activeDb.prepare('UPDATE schedules SET last_error=? WHERE id=?')
            .run(deferReason, sch.id);
        }
        continue;
      }
    } catch (_) { /* check must never break the tick */ }

    // ATOMIC CLAIM: Only one runner / process can transition pending -> started.
    // If another tick or callback already claimed it, claim.changes === 0.
    const claim = activeDb.prepare(`
      UPDATE schedules
      SET status = 'started', last_error = NULL
      WHERE id = ? AND status = 'pending'
    `).run(sch.id);

    if (claim.changes === 0) {
      continue;
    }

    justStartedIds.add(sch.id);

    const stream = activeDb.prepare('SELECT * FROM streams WHERE id=?').get(sch.stream_id);
    if (!stream) {
      activeDb.prepare(`UPDATE schedules SET status='error', last_error='stream not found' WHERE id=?`)
        .run(sch.id);
      continue;
    }
    const video = activeDb.prepare('SELECT * FROM videos WHERE id=?').get(stream.video_id);
    if (!video) {
      activeDb.prepare(`UPDATE schedules SET status='error', last_error='video not found' WHERE id=?`)
        .run(sch.id);
      continue;
    }

    try {
      // Resolve audio overlay path if configured.
      let audioPath = null;
      if (stream.audio_id) {
        const audioManager = require('./audioManager');
        audioPath = audioManager.getFilePath(stream.audio_id);
      }
      sm.startStream(
        stream,
        path.join(__dirname, '..', 'public', 'uploads', video.filename),
        audioPath
      );
    } catch (e) {
      activeDb.prepare(`UPDATE schedules SET status='error', last_error=? WHERE id=?`)
        .run(e.message, sch.id);
    }
  }

  // 2. Stop any started schedule whose stop_at has passed.
  const toStop = activeDb.prepare(`
    SELECT * FROM schedules
    WHERE status='started' AND stop_at IS NOT NULL AND stop_at <= ?
  `).all(nowIso);

  for (const sch of toStop) {
    if (justStartedIds.has(sch.id)) continue;
    // Atomic claim for stopping
    const claimStop = activeDb.prepare(`
      UPDATE schedules SET status = 'stopping' WHERE id = ? AND status = 'started'
    `).run(sch.id);
    if (claimStop.changes === 0) continue;

    try {
      sm.stopStream(sch.stream_id);
    } catch (_) {}

    handleScheduleCompletion(sch, activeDb, tz, now);
  }

  // 3. Mark done or advance any started schedule whose stream has exited on its own.
  const finishedStarted = activeDb.prepare(`
    SELECT s.*
    FROM schedules s
    JOIN streams st ON st.id = s.stream_id
    WHERE s.status = 'started'
      AND st.status != 'running'
  `).all();

  for (const sch of finishedStarted) {
    if (justStartedIds.has(sch.id)) continue;
    // Stream may be running in the manager while its DB status lags; only
    // finish when the manager agrees it is not running.
    if (sm.isRunning && sm.isRunning(sch.stream_id)) continue;
    const claim = activeDb.prepare(`
      UPDATE schedules SET status = 'finishing' WHERE id = ? AND status = 'started'
    `).run(sch.id);
    if (claim.changes === 0) continue;

    handleScheduleCompletion(sch, activeDb, tz, now);
  }

  // 4. Advance recurring schedules stuck in 'error' after their scheduled window has passed.
  // Retention policy: When stop_at is null, retain the error for at least ERROR_RETENTION_MS (30 mins)
  // after start_at so user can inspect last_error in UI before auto-rescheduling advances to next occurrence.
  const errorRecurring = activeDb.prepare(`
    SELECT * FROM schedules
    WHERE status = 'error'
      AND (schedule_type = 'daily' OR schedule_type = 'days')
      AND daily_time_start IS NOT NULL
      AND (paused = 0 OR paused IS NULL)
  `).all();

  for (const sch of errorRecurring) {
    const stream = activeDb.prepare('SELECT status FROM streams WHERE id=?').get(sch.stream_id);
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
    } catch (_) { /* schema problems surface in the UPDATE itself */ }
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
      AND stop_at IS NOT NULL
      AND stop_at <= ?
  `).run(nowIso);
  verifyReconcile('jendela sekali jalan terlewat',
    `SELECT COUNT(*) AS c FROM schedules
     WHERE status = 'pending'
       AND (schedule_type = 'once' OR daily_time_start IS NULL)
       AND stop_at IS NOT NULL AND stop_at <= ?`, [nowIso]);

  // 3. Active recurring schedules that were 'started', 'stopping', or 'finishing' when server restarted -> reschedule.
  // Paused ones land in 'cancelled' via handleScheduleCompletion.
  const activeRecurring = activeDb.prepare(`
    SELECT * FROM schedules
    WHERE status IN ('started', 'stopping', 'finishing')
      AND (schedule_type = 'daily' OR schedule_type = 'days')
      AND daily_time_start IS NOT NULL
  `).all();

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
    SELECT * FROM schedules
    WHERE status = 'pending'
      AND (schedule_type = 'daily' OR schedule_type = 'days')
      AND daily_time_start IS NOT NULL
      AND (paused = 0 OR paused IS NULL)
      AND start_at <= ?
  `).all(nowIso);

  for (const sch of missedPending) {
    handleScheduleCompletion(sch, activeDb, tz, now);
  }
  if (missedPending.length) {
    verifyReconcile('berulang terlewat',
      `SELECT COUNT(*) AS c FROM schedules
       WHERE status = 'pending'
         AND (schedule_type = 'daily' OR schedule_type = 'days')
         AND daily_time_start IS NOT NULL
         AND (paused = 0 OR paused IS NULL)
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
