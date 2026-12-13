const fs = require('fs');
const path = require('path');

const HEALTH_CHECK_INTERVAL = 60000;   // 60 seconds (polling)
const STALE_THRESHOLD = 10 * 60 * 1000; // 10 minutes no activity = stale

function createHealthMonitor({ db, logsDir, state, cleanupStreamEntry }) {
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
    db.prepare(`UPDATE streams SET status='idle', stopped_at=CURRENT_TIMESTAMP
      WHERE status='running'`).run();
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

