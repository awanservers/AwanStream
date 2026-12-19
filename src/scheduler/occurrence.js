// Occurrence calculation engine for recurring schedules.
// Handles daily repeat, specific weekday selection (repeat_days), date range bounds,
// overnight (midnight crossing) streams, and timezone-aware deterministic calculations.

const { parseLocalToUTC, safeTz } = require('../timezone');

const MAX_DURATION_HOURS = 7 * 24; // sanity bound: one occurrence runs at most 7 days
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

function isValidTime(v) { return TIME_RE.test(String(v || '')); }

function isRealYmd(v) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(v || ''));
  if (!m) return false;
  const dt = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return dt.getUTCFullYear() === +m[1] && dt.getUTCMonth() === +m[2] - 1 && dt.getUTCDate() === +m[3];
}

/**
 * Extract local year, month, day in a given IANA timezone.
 * @param {Date} date
 * @param {string} tz
 * @returns {{ year: number, month: number, day: number, ymdStr: string }}
 */
function getLocalYMD(date, tz) {
  const dtf = new Intl.DateTimeFormat('en-CA', {
    timeZone: safeTz(tz),
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const ymdStr = dtf.format(date); // Format: "YYYY-MM-DD"
  const [year, month, day] = ymdStr.split('-').map(Number);
  return { year, month, day, ymdStr };
}

/**
 * Get weekday number (0 = Sunday, 1 = Monday, ..., 6 = Saturday) for a YYYY-MM-DD date.
 * @param {string} ymdStr
 * @returns {number}
 */
function getDayOfWeek(ymdStr) {
  const [y, m, d] = ymdStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

/**
 * Add days to a YYYY-MM-DD date string.
 * @param {string} ymdStr
 * @param {number} daysToAdd
 * @returns {string} "YYYY-MM-DD"
 */
function addDaysToYMD(ymdStr, daysToAdd) {
  const [y, m, d] = ymdStr.split('-').map(Number);
  const target = new Date(Date.UTC(y, m - 1, d + daysToAdd));
  const ty = target.getUTCFullYear();
  const tm = String(target.getUTCMonth() + 1).padStart(2, '0');
  const td = String(target.getUTCDate()).padStart(2, '0');
  return `${ty}-${tm}-${td}`;
}

/**
 * Parse repeat_days into a Set of numbers (0-6).
 * @param {string|Array<number>|Set<number>} repeatDays
 * @returns {Set<number>}
 */
function parseRepeatDays(repeatDays) {
  if (repeatDays instanceof Set) return repeatDays;
  if (Array.isArray(repeatDays)) {
    return new Set(repeatDays.map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n <= 6));
  }
  if (!repeatDays || typeof repeatDays !== 'string') return new Set();
  const nums = repeatDays
    .split(',')
    .map((s) => s.trim())
    .filter((s) => /^[0-6]$/.test(s))
    .map(Number);
  return new Set(nums);
}

/**
 * Check if a YYYY-MM-DD string is within date range (inclusive).
 * @param {string} ymdStr
 * @param {string|null} startRange "YYYY-MM-DD" or null
 * @param {string|null} endRange "YYYY-MM-DD" or null
 * @returns {{ inRange: boolean, beforeStart: boolean, afterEnd: boolean }}
 */
function checkDateRange(ymdStr, startRange, endRange) {
  const validStart = isRealYmd(startRange) ? startRange : null;
  const validEnd = isRealYmd(endRange) ? endRange : null;

  if (validStart && ymdStr < validStart) {
    return { inRange: false, beforeStart: true, afterEnd: false };
  }
  if (validEnd && ymdStr > validEnd) {
    return { inRange: false, beforeStart: false, afterEnd: true };
  }
  return { inRange: true, beforeStart: false, afterEnd: false };
}

/**
 * Compute the next valid occurrence for a schedule.
 *
 * @param {object} opts
 * @param {string} opts.scheduleType 'daily' | 'days' | 'once'
 * @param {string} [opts.dailyTimeStart='06:00'] "HH:MM"
 * @param {string} [opts.dailyTimeStop] "HH:MM"
 * @param {string} [opts.modeDuration='fixed'] 'fixed' | 'duration'
 * @param {number} [opts.durationHours]
 * @param {string|Set<number>} [opts.repeatDays] Comma-separated day digits e.g. "1,2,3,4,5"
 * @param {string|null} [opts.dateRangeStart] "YYYY-MM-DD"
 * @param {string|null} [opts.dateRangeEnd] "YYYY-MM-DD"
 * @param {string} [opts.tz] IANA timezone (default Asia/Jakarta)
 * @param {Date|string|number} [opts.refTime] Reference time to search after (default now)
 * @param {number} [opts.maxDaysAhead=366] Maximum days to search forward
 * @returns {{ startIso: string, stopIso: string|null, localDateStr: string } | null}
 */
function computeNextOccurrence(opts = {}) {
  const scheduleType = opts.scheduleType || 'daily';
  if (scheduleType === 'once') {
    return null; // One-time schedules do not recurringly advance
  }

  const tz = safeTz(opts.tz);
  const refDate = opts.refTime ? new Date(opts.refTime) : new Date();
  if (Number.isNaN(refDate.getTime())) {
    throw new Error('Invalid refTime provided to computeNextOccurrence');
  }

  // No silent defaults: a missing/invalid start time used to become 06:00
  // and an invalid duration/stop became "runs forever". Callers validate
  // with a user-facing message; the engine simply refuses (null).
  if (!isValidTime(opts.dailyTimeStart)) return null;
  const timeStart = String(opts.dailyTimeStart);
  const modeDuration = opts.modeDuration === 'duration' ? 'duration' : 'fixed';
  let timeStop = null;
  let durationHours = null;
  if (modeDuration === 'duration') {
    durationHours = Number(opts.durationHours);
    if (!Number.isFinite(durationHours) || durationHours <= 0 || durationHours > MAX_DURATION_HOURS) {
      return null;
    }
  } else if (opts.dailyTimeStop) {
    if (!isValidTime(opts.dailyTimeStop)) return null;
    timeStop = String(opts.dailyTimeStop);
  }
  // A malformed date bound must not be silently ignored.
  if ((opts.dateRangeStart && !isRealYmd(opts.dateRangeStart)) ||
      (opts.dateRangeEnd && !isRealYmd(opts.dateRangeEnd))) {
    return null;
  }

  const repeatDaysSet = parseRepeatDays(opts.repeatDays);
  // If scheduleType is 'days' and repeat_days is empty, there are no valid days
  if (scheduleType === 'days' && repeatDaysSet.size === 0) {
    return null;
  }

  // Get current local date components of refDate
  const { ymdStr: localYmdToday } = getLocalYMD(refDate, tz);
  const maxDays = Number(opts.maxDaysAhead) || 366;

  // Search forward up to maxDays for the first valid day
  for (let offset = 0; offset <= maxDays; offset++) {
    const candidateYmd = addDaysToYMD(localYmdToday, offset);

    // 1. Check Date Range
    const rangeCheck = checkDateRange(candidateYmd, opts.dateRangeStart, opts.dateRangeEnd);
    if (rangeCheck.beforeStart) {
      // Not yet reached date_range_start, skip to next day
      continue;
    }
    if (rangeCheck.afterEnd) {
      // Exceeded date_range_end, schedule has expired
      return null;
    }

    // 2. Check Repeat Days (if scheduleType === 'days')
    if (scheduleType === 'days') {
      const dow = getDayOfWeek(candidateYmd);
      if (!repeatDaysSet.has(dow)) {
        continue;
      }
    }

    // 3. Compute Start ISO
    const startLocalStr = `${candidateYmd}T${timeStart}`;
    const startIso = parseLocalToUTC(startLocalStr, tz);
    if (!startIso) continue;

    const startMs = new Date(startIso).getTime();

    // If candidate start is in the past or right now compared to refDate, skip to next day
    if (startMs <= refDate.getTime()) {
      continue;
    }

    // 4. Compute Stop ISO
    let stopIso = null;
    if (modeDuration === 'duration' && durationHours) {
      const durMs = Math.round(durationHours * 3600 * 1000);
      stopIso = new Date(startMs + durMs).toISOString();
    } else if (timeStop) {
      const stopDateYmd = (timeStop <= timeStart) ? addDaysToYMD(candidateYmd, 1) : candidateYmd;
      const stopLocalStr = `${stopDateYmd}T${timeStop}`;
      let stopCandidateUtc = parseLocalToUTC(stopLocalStr, tz);
      if (stopCandidateUtc) {
        let stopMs = new Date(stopCandidateUtc).getTime();
        // Fallback safeguard: if stop time is earlier than or equal to start time, add 24h
        if (stopMs <= startMs) {
          stopMs += 24 * 3600 * 1000;
          stopCandidateUtc = new Date(stopMs).toISOString();
        }
        stopIso = stopCandidateUtc;
      }
    }

    return {
      startIso,
      stopIso,
      localDateStr: candidateYmd,
    };
  }

  return null;
}

module.exports = {
  MAX_DURATION_HOURS,
  isValidTime,
  isRealYmd,
  getLocalYMD,
  getDayOfWeek,
  addDaysToYMD,
  parseRepeatDays,
  checkDateRange,
  computeNextOccurrence,
};

