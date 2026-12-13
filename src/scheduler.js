// Schedule runner: polls the `schedules` table and auto-starts / auto-stops
// streams at the configured times. Works entirely in UTC; views convert to TZ.
const path = require('path');
const { db } = require('./db');
const streamManager = require('./streamManager');
const { computeNextOccurrence } = require('./scheduler/occurrence');

const POLL_MS = 15 * 1000; // 15 seconds — good balance between accuracy and load
const ERROR_RETENTION_MS = 30 * 60 * 1000; // 30 minutes retention for recurring error schedules without stop_at
let timer = null;

/**
 * Handle transition after a schedule occurrence finishes, stops, or errors.
 * If one-time schedule: marks status = 'done'.
 * If recurring (daily / days): advances to next occurrence within date_range bounds,
 * or marks status = 'done' if date_range_end has been reached.
 *
 * @param {object} sch Row from schedules table
 * @param {object} [customDb] SQLite db handle (defaults to app db)
 * @param {string} [customTz] IANA timezone
 * @param {Date}   [now] Reference date
 * @returns {{ rescheduled: boolean, status: string, nextOcc?: object }}
 */
function handleScheduleCompletion(sch, customDb = db, customTz, now = new Date()) {
  const activeDb = customDb || db;
  const tz = customTz || process.env.TZ || 'Asia/Jakarta';

  const isRecurring = (sch.schedule_type === 'daily' || sch.schedule_type === 'days') && Boolean(sch.daily_time_start);

  // If one-time schedule or manual-only run without daily time
  if (!isRecurring) {
    activeDb.prepare(`UPDATE schedules SET status = 'done' WHERE id = ?`).run(sch.id);
    return { rescheduled: false, status: 'done' };
  }

  // If schedule was explicitly paused by user, do not advance occurrence
  if (sch.paused === 1) {
    activeDb.prepare(`UPDATE schedules SET status = 'cancelled' WHERE id = ?`).run(sch.id);
    return { rescheduled: false, status: 'cancelled' };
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

/**
 * Periodic poll tick.
 * Evaluates pending schedules to start, active schedules to stop or advance,
 * and recovers any expired error recurring schedules.
 */
function tick(customDb = db, customStreamManager = streamManager, customTz, customNow) {
  const activeDb = customDb || db;
  const sm = customStreamManager || streamManager;
  const tz = customTz || process.env.TZ || 'Asia/Jakarta';
  const now = customNow || new Date();
  const nowIso = now.toISOString();

  // 1. Start any pending schedule whose start_at has arrived.
  // Layer B protection: Ensure schedules with stop_at <= nowIso are NEVER started.
  const toStart = activeDb.prepare(`
    SELECT s.*, st.video_id, st.status AS stream_status
    FROM schedules s
    JOIN streams st ON st.id = s.stream_id
    WHERE s.status = 'pending'
      AND (s.paused = 0 OR s.paused IS NULL)
      AND s.start_at <= ?
      AND (s.stop_at IS NULL OR s.stop_at > ?)
  `).all(nowIso, nowIso);

  const justStartedIds = new Set();

  for (const sch of toStart) {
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

    if (sm.isRunning(stream.id)) {
      // Already running (e.g. started manually earlier).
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
 */
function reconcileOnBoot(customDb = db, customTz, customNow) {
  const activeDb = customDb || db;
  const tz = customTz || process.env.TZ || 'Asia/Jakarta';
  const now = customNow || new Date();
  const nowIso = now.toISOString();

  // 1. One-time schedules that were left 'started', 'stopping', or 'finishing' when server was down
  activeDb.prepare(`
    UPDATE schedules SET status = 'error',
    last_error = 'server restart during scheduled run'
    WHERE status IN ('started', 'stopping', 'finishing')
      AND (schedule_type = 'once' OR daily_time_start IS NULL)
  `).run();

  // 2. Pending one-time schedules whose entire execution window passed while server was down (Layer A)
  activeDb.prepare(`
    UPDATE schedules SET status = 'done',
    last_error = 'missed scheduled window during server downtime'
    WHERE status = 'pending'
      AND (schedule_type = 'once' OR daily_time_start IS NULL)
      AND stop_at IS NOT NULL
      AND stop_at <= ?
  `).run(nowIso);

  // 3. Active recurring schedules that were 'started', 'stopping', or 'finishing' when server restarted -> reschedule
  const activeRecurring = activeDb.prepare(`
    SELECT * FROM schedules
    WHERE status IN ('started', 'stopping', 'finishing')
      AND (schedule_type = 'daily' OR schedule_type = 'days')
      AND daily_time_start IS NOT NULL
  `).all();

  for (const sch of activeRecurring) {
    handleScheduleCompletion(sch, activeDb, tz, now);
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
}

module.exports = {
  start,
  stop,
  tick,
  reconcileOnBoot,
  handleScheduleCompletion,
};
