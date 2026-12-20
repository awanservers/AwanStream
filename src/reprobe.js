'use strict';
// Re-probe scheduling for assets whose content validation hit a full
// probe queue. Such a file stays status='unverified' (never ready, never
// in a picker) and is re-checked with backoff until the queue drains —
// a queue-full must neither delete a good download nor let a fake file
// into the library unverified. Timers are unref'd and deduped per key.

const { formatIdForLog } = require('./exactId');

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

// Round 19: boot reprobe may only schedule an id that is
// provably ONE row: a safe-range integer (read with
// safeIntegers, so integer ids arrive as BigInt) whose id
// matches exactly one row in the whole table (dupCount from
// a correlated COUNT ... WHERE t2.id IS t.id). NULL used to
// become Number(null)=0 and probe row id=0; text 'abc'
// became NaN and vanished silently; duplicate unverified
// ids deduped to one timer whose UPDATE ... WHERE id=?
// then hit both rows. Returns { ids, skipped } where each
// skipped entry carries a precise log-ready reason; callers
// log per asset kind and schedule only `ids`.
function planBootReprobe(rows) {
  const ids = [];
  const skipped = [];
  for (const row of rows || []) {
    const id = row && row.id;
    const dup = row && row.dupCount != null ? Number(row.dupCount) : 1;
    if (typeof id !== 'bigint') {
      skipped.push({
        id,
        reason: 'id ' + formatIdForLog(id) + ' bukan integer '
          + '(NULL/teks/real/blob), jadi barisnya tidak bisa '
          + 'ditunjuk tanpa risiko memprobe baris lain',
      });
      continue;
    }
    if (id > BigInt(Number.MAX_SAFE_INTEGER)
      || id < BigInt(Number.MIN_SAFE_INTEGER)) {
      skipped.push({
        id,
        reason: 'id ' + id.toString() + ' melewati batas aman '
          + 'Number dan bisa menunjuk baris lain',
      });
      continue;
    }
    if (dup !== 1) {
      skipped.push({
        id,
        reason: 'id ' + id.toString() + ' cocok dengan ' + dup
          + ' baris, jadi probe/UPDATE per id bisa mengenai '
          + 'baris lain yang berbagi id itu',
      });
      continue;
    }
    ids.push(Number(id));
  }
  return { ids, skipped };
}

module.exports = {
  scheduleReprobe, cancelReprobe, hasReprobe, reprobeDelayMs,
  planBootReprobe,
};
