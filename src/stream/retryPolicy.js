const fs = require('fs');
const path = require('path');

const MAX_RETRIES = 5;
const BASE_RETRY_DELAY = 3000;      // 3 seconds
const MAX_RETRY_DELAY = 60000;      // 60 seconds

/**
 * Calculate retry delay with exponential backoff + jitter.
 */
function getRetryDelay(attempt) {
  const delay = Math.min(BASE_RETRY_DELAY * Math.pow(2, attempt), MAX_RETRY_DELAY);
  // Add jitter: ±25%
  const jitter = delay * 0.25 * (Math.random() * 2 - 1);
  return Math.round(delay + jitter);
}

function createRetryPolicy({ db, logsDir, uploadDir, getAudioManager, state, saveHistory, startStream }) {
  const { retryCount, retryTimers, retryStopped } = state;

  function clearRetryTimer(streamId) {
    const id = Number(streamId);
    const existing = retryTimers.get(id);
    if (existing) {
      clearTimeout(existing);
      retryTimers.delete(id);
    }
  }

  function markStopped(streamId) {
    const id = Number(streamId);
    clearRetryTimer(id);
    retryStopped.add(id);
    retryCount.delete(id);
  }

  function clearStopped(streamId) {
    const id = Number(streamId);
    clearRetryTimer(id);
    retryStopped.delete(id);
  }

  function resetRetryCount(streamId) {
    const id = Number(streamId);
    clearRetryTimer(id);
    retryCount.delete(id);
  }

  /**
   * Check if we should retry this stream.
   */
  function shouldRetry(streamId) {
    if (state.isShuttingDown) return false;
    const count = retryCount.get(streamId) || 0;
    return count < MAX_RETRIES;
  }

  /**
   * Get retry info for a stream (used by UI to show retry status).
   */
  function getRetryInfo(streamId) {
    const count = retryCount.get(streamId);
    if (count === undefined) return null;
    return { attempt: count, maxRetries: MAX_RETRIES };
  }

  /**
   * Schedule a retry with exponential backoff.
   */
  function scheduleRetry(stream, videoPath, exitCode) {
    if (state.isShuttingDown) return;
    const count = retryCount.get(stream.id) || 0;
    const delay = getRetryDelay(count);
    retryCount.set(stream.id, count + 1);

    const attempt = count + 1;
    const errMsg = `ffmpeg crashed (code ${exitCode}), retry ${attempt}/${MAX_RETRIES} in ${Math.round(delay / 1000)}s`;
    db.prepare('UPDATE streams SET last_error=? WHERE id=?').run(errMsg, stream.id);

    // Log the retry attempt.
    const logPath = path.join(logsDir, `stream-${stream.id}.log`);
    try {
      fs.appendFileSync(logPath, `\n=== ${new Date().toISOString()} ${errMsg}\n`);
    } catch (_) {}

    clearRetryTimer(stream.id);
    const timer = setTimeout(() => {
      retryTimers.delete(stream.id);
      // Re-check: user might have stopped or deleted the stream during the delay.
      if (retryStopped.has(stream.id)) {
        retryCount.delete(stream.id);
        return;
      }
      const current = db.prepare('SELECT * FROM streams WHERE id=?').get(stream.id);
      if (!current || current.status === 'idle') {
        retryCount.delete(stream.id);
        return;
      }
      // Re-read video path in case it changed.
      const video = db.prepare('SELECT filename FROM videos WHERE id=?').get(current.video_id);
      if (!video) {
        db.prepare("UPDATE streams SET status='error', last_error=? WHERE id=?")
          .run('Retry failed: video not found', stream.id);
        retryCount.delete(stream.id);
        return;
      }
      const newVideoPath = path.join(uploadDir, video.filename);
      // Resolve audio overlay path if configured.
      let audioPath = null;
      if (current.audio_id) {
        const audioManager = getAudioManager();
        audioPath = audioManager.getFilePath(current.audio_id);
      }
      try {
        startStream(current, newVideoPath, audioPath);
      } catch (e) {
        db.prepare("UPDATE streams SET status='error', stopped_at=CURRENT_TIMESTAMP, last_error=? WHERE id=?")
          .run('Retry failed: ' + e.message, stream.id);
        const fullStream = db.prepare('SELECT * FROM streams WHERE id=?').get(stream.id);
        if (fullStream) saveHistory(fullStream, 'error', 'Retry failed: ' + e.message);
        retryCount.delete(stream.id);
      }
    }, delay);

    retryTimers.set(stream.id, timer);
  }

  return {
    MAX_RETRIES,
    BASE_RETRY_DELAY,
    MAX_RETRY_DELAY,
    getRetryDelay,
    shouldRetry,
    getRetryInfo,
    scheduleRetry,
    clearRetryTimer,
    markStopped,
    clearStopped,
    resetRetryCount,
  };
}

module.exports = {
  MAX_RETRIES,
  BASE_RETRY_DELAY,
  MAX_RETRY_DELAY,
  getRetryDelay,
  createRetryPolicy,
};

