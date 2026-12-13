const MIN_HISTORY_DURATION_SEC = 10;

function createHistoryService({ db }) {
  function saveHistory(stream, status, errorMsg) {
    try {
      const video = db.prepare('SELECT title FROM videos WHERE id=?').get(stream.video_id);
      const startedAt = stream.started_at || null;
      const stoppedAt = new Date().toISOString().replace('T', ' ').replace(/\.\d+Z$/, '');
      let durationSeconds = 0;
      if (startedAt) {
        const startIso = startedAt.includes('T') ? startedAt : startedAt.replace(' ', 'T') + 'Z';
        const startMs = new Date(startIso).getTime();
        const stopMs = Date.now();
        if (!Number.isNaN(startMs)) {
          durationSeconds = Math.max(0, Math.round((stopMs - startMs) / 1000));
        }
      }
      // Only save history if stream ran for at least 10 seconds.
      if (durationSeconds < MIN_HISTORY_DURATION_SEC) return;
      db.prepare(`INSERT INTO stream_history
        (stream_id, stream_name, video_title, platform, started_at, stopped_at, duration_seconds, status, last_error)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        stream.id,
        stream.name,
        video ? video.title : '(deleted)',
        stream.platform || 'custom',
        startedAt,
        stoppedAt,
        durationSeconds,
        status,
        errorMsg || null,
      );
    } catch (_) { /* non-critical — don't break stream lifecycle */ }
  }

  return {
    saveHistory,
    MIN_HISTORY_DURATION_SEC,
  };
}

module.exports = {
  createHistoryService,
  MIN_HISTORY_DURATION_SEC,
};

