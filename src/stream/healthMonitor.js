const fs = require('fs');
const path = require('path');

const HEALTH_CHECK_INTERVAL = 60000;   // 60 seconds (polling)
const STALE_THRESHOLD = 10 * 60 * 1000; // 10 minutes no activity = stale

function createHealthMonitor({ db, logsDir, state, cleanupStreamEntry, noteStableRun }) {
  const { running } = state;
  let healthCheckTimer = null;

  /**
   * Update last activity timestamp for a stream (called on FFmpeg output).
   */
  function updateActivity(streamId) {
    const entry = running.get(streamId);
    if (entry) entry.lastActivity = Date.now();
  }

  /**
   * Periodic health check: detect stale streams (no FFmpeg output for STALE_THRESHOLD).
   * A stale stream likely means FFmpeg is hung — kill and let retry logic handle it.
   */
  function healthCheck() {
    const now = Date.now();
    for (const [streamId, entry] of running) {
      // A session that has run healthily for a while earns a fresh
      // retry budget even before it eventually crashes.
      if (noteStableRun && entry.startedAt) noteStableRun(streamId, entry.startedAt);
      // Placeholder entries (start deferred while the previous ffmpeg
      // is still terminating) have no process to kill yet.
      if (!entry.process) continue;
      if (entry.lastActivity && (now - entry.lastActivity) > STALE_THRESHOLD) {
        const logPath = path.join(logsDir, `stream-${streamId}.log`);
        try {
          fs.appendFileSync(
            logPath,
            `\n=== ${new Date().toISOString()} health check: stream stale (no output for ${Math.round(STALE_THRESHOLD / 1000)}s), killing process\n`
          );
        } catch (_) {}
        cleanupStreamEntry(entry);
        try { entry.process.kill('SIGKILL'); } catch (_) {}
        // The exit handler will fire and trigger retry logic.
      }
    }
  }

  function startHealthCheck() {
    if (healthCheckTimer) return;
    healthCheckTimer = setInterval(healthCheck, HEALTH_CHECK_INTERVAL);
  }

  function stopHealthCheck() {
    if (healthCheckTimer) {
      clearInterval(healthCheckTimer);
      healthCheckTimer = null;
    }
  }

  function reconcileOnBoot() {
    // Any stream marked running from a previous process is no longer actually running.
    try {
      db.prepare(`UPDATE streams SET status='idle', stopped_at=CURRENT_TIMESTAMP
        WHERE status='running'`).run();
      // Round 17: RAISE(IGNORE) trigger = silent no-op; a stream
      // still marked running would look live while nothing runs.
      const left = db.prepare(
        "SELECT COUNT(*) AS c FROM streams WHERE status='running'").get().c;
      if (left > 0) {
        console.error('[stream] Reset status running saat boot tidak '
          + 'tuntas: ' + left + ' stream masih berstatus running '
          + 'sesudah UPDATE (mungkin diabaikan trigger '
          + 'RAISE(IGNORE)) padahal tidak ada proses yang jalan.');
      }
    } catch (err) {
      console.error('[stream] Reset status running saat boot gagal: '
        + (err && err.message ? err.message : String(err)));
    }
    // Start health check timer.
    startHealthCheck();
  }

  return {
    HEALTH_CHECK_INTERVAL,
    STALE_THRESHOLD,
    updateActivity,
    healthCheck,
    startHealthCheck,
    stopHealthCheck,
    reconcileOnBoot,
  };
}

module.exports = {
  HEALTH_CHECK_INTERVAL,
  STALE_THRESHOLD,
  createHealthMonitor,
};

