'use strict';
// Re-probe scheduling for assets whose content validation hit a full
// probe queue. Such a file stays status='unverified' (never ready, never
// in a picker) and is re-checked with backoff until the queue drains —
// a queue-full must neither delete a good download nor let a fake file
// into the library unverified. Timers are unref'd and deduped per key.

const DELAYS_MS = [5000, 15000, 30000, 60000, 120000, 300000];
const timers = new Map();

function reprobeDelayMs(attempt) {
  const override = Number(process.env.AWANSTREAM_REPROBE_DELAY_MS);
  if (Number.isFinite(override) && override >= 0) return override;
  return DELAYS_MS[Math.min(Math.max(0, attempt || 0), DELAYS_MS.length - 1)];
}

// Schedule fn(attempt) once per key; returns false when already pending.
function scheduleReprobe(key, attempt, fn) {
  if (timers.has(key)) return false;
  const timer = setTimeout(() => {
    timers.delete(key);
    try {
      const r = fn(attempt || 0);
      if (r && typeof r.catch === 'function') r.catch(() => {});
    } catch (_) {}
  }, reprobeDelayMs(attempt));
  if (timer.unref) timer.unref();
  timers.set(key, timer);
  return true;
}

function cancelReprobe(key) {
  const timer = timers.get(key);
  if (!timer) return false;
  clearTimeout(timer);
  timers.delete(key);
  return true;
}

function hasReprobe(key) {
  return timers.has(key);
}

module.exports = { scheduleReprobe, cancelReprobe, hasReprobe, reprobeDelayMs };
