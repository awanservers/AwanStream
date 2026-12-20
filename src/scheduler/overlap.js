// Overlap detection between two schedules that would drive the same stream
// (or the same RTMP URL + stream key on different stream rows).
//
// Stored start_at/stop_at only describe the NEXT occurrence of a recurring
// schedule, so comparing stored windows alone misses e.g. daily 10:00-12:00
// vs daily 11:00-13:00 once today's window of one of them has passed.
// Recurring-vs-recurring is therefore compared as minute-of-week intervals
// (plus date-range intersection); once-vs-recurring expands the recurring
// occurrences around the one-time window. Windows are half-open
// [start, stop): back-to-back schedules (12:00 stop, 12:00 start) are fine.

const { computeNextOccurrence, parseRepeatDays, isValidTime } = require('./occurrence');
const { safeTz } = require('../timezone');
const { parseScheduleTime } = require('../scheduleTime');

const WEEK_MIN = 7 * 24 * 60;

function isRecurring(s) {
  return (s.schedule_type === 'daily' || s.schedule_type === 'days') && Boolean(s.daily_time_start);
}

function timeToMin(t) {
  const [h, m] = String(t).split(':').map(Number);
  return h * 60 + m;
}

// Length of one occurrence in minutes; Infinity = no stop configured
// (manual stop), which conflicts with anything at/after its start.
function occurrenceMinutes(s) {
  if (s.mode_duration === 'duration') {
    const h = Number(s.duration_hours);
    return Number.isFinite(h) && h > 0 ? h * 60 : Infinity;
  }
  if (isRecurring(s)) {
    if (!isValidTime(s.daily_time_stop)) return Infinity;
    const diff = (timeToMin(s.daily_time_stop) - timeToMin(s.daily_time_start) + 1440) % 1440;
    return diff === 0 ? 1440 : diff; // stop == start means a full 24h run
  }
  return null; // one-time: use stored window
}

function windowOf(s) {
  // Stored-time semantics shared with the scheduler (round 20):
  // space/no-zone = UTC, offset honoured, impossible date = no
  // window. Date.parse read space times as server-local and
  // normalised Feb 30 into March.
  const start = parseScheduleTime(s.start_at);
  if (start === null) return null;
  const stop = s.stop_at == null ? Infinity
    : parseScheduleTime(s.stop_at);
  return { start, stop: stop === null ? Infinity : stop };
}

function windowsOverlap(a, b) {
  const wa = windowOf(a);
  const wb = windowOf(b);
  if (!wa || !wb) return false;
  return wa.start < wb.stop && wb.start < wa.stop;
}

function dateRangesIntersect(a, b) {
  const aStart = a.date_range_start || null;
  const aEnd = a.date_range_end || null;
  const bStart = b.date_range_start || null;
  const bEnd = b.date_range_end || null;
  if (aEnd && bStart && aEnd < bStart) return false;
  if (bEnd && aStart && bEnd < aStart) return false;
  return true;
}

// Minute-of-week intervals for a recurring pattern. Length may exceed a
// week (duration mode up to 7 days, manual stop = Infinity); callers
// compare against shifted copies so wrap-around is covered.
function weeklyIntervals(s) {
  const days = s.schedule_type === 'days'
    ? [...parseRepeatDays(s.repeat_days)]
    : [0, 1, 2, 3, 4, 5, 6];
  const startMin = timeToMin(s.daily_time_start);
  const len = occurrenceMinutes(s);
  return days.map((d) => {
    const start = d * 1440 + startMin;
    return { start, stop: start + len };
  });
}

function recurringOverlap(a, b) {
  if (!dateRangesIntersect(a, b)) return false;
  const ia = weeklyIntervals(a);
  const ib = weeklyIntervals(b);
  for (const x of ia) {
    for (const y of ib) {
      for (const shift of [-WEEK_MIN, 0, WEEK_MIN]) {
        if (x.start < y.stop + shift && y.start + shift < x.stop) return true;
      }
    }
  }
  return false;
}

function onceVsRecurring(once, rec, tz) {
  const w = windowOf(once);
  if (!w) return false;
  const lenMin = occurrenceMinutes(rec);
  // Start searching one occurrence-length before the one-time window so an
  // occurrence that began earlier but is still running is seen. A manual-
  // stop occurrence (Infinity) is covered by the stored-window check in
  // schedulesOverlap plus the first occurrence at/after the window start.
  const lookbackMs = Number.isFinite(lenMin) ? lenMin * 60000 : 0;
  let ref = new Date(w.start - lookbackMs - 1000);
  for (let i = 0; i < 400; i++) {
    const occ = computeNextOccurrence({
      scheduleType: rec.schedule_type,
      dailyTimeStart: rec.daily_time_start,
      dailyTimeStop: rec.daily_time_stop,
      modeDuration: rec.mode_duration,
      durationHours: rec.duration_hours,
      repeatDays: rec.repeat_days,
      dateRangeStart: rec.date_range_start,
      dateRangeEnd: rec.date_range_end,
      tz,
      refTime: ref,
    });
    if (!occ) return false;
    const occStart = new Date(occ.startIso).getTime();
    if (occStart >= w.stop) return false;
    const occStop = occ.stopIso ? new Date(occ.stopIso).getTime() : Infinity;
    if (occStart < w.stop && w.start < occStop) return true;
    ref = new Date(occStart);
  }
  return false;
}

// True when schedules a and b can be live at the same time. Accepts DB rows
// or candidate objects with the same field names.
function schedulesOverlap(a, b, tz) {
  const zone = safeTz(tz);
  if (windowsOverlap(a, b)) return true;
  const aRec = isRecurring(a);
  const bRec = isRecurring(b);
  if (aRec && bRec) return recurringOverlap(a, b);
  if (aRec && !bRec) return onceVsRecurring(b, a, zone);
  if (!aRec && bRec) return onceVsRecurring(a, b, zone);
  return false;
}

module.exports = { schedulesOverlap, windowsOverlap, isRecurring, occurrenceMinutes };
