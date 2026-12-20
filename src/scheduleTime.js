'use strict';
// Round 20: one definition of a stored schedule time, shared by
// the scheduler tick, boot reconcile, overlap checks, manual
// resume/duplicate and the UI prefill. Stored start_at/stop_at
// are normally UTC ISO strings, but legacy rows carry other
// shapes that used to be compared LEXICOGRAPHICALLY against
// nowIso in SQL: a space-separated CURRENT_TIMESTAMP value
// sorted before every 'T' string (window closed as missed
// without ever running), an offset value fired hours late, and
// an impossible date (2026-02-30) was normalised by Date.parse
// into a different day. Every comparison is now on the parsed
// epoch; impossible values parse to null and are rejected +
// logged by the caller, never normalised silently.
//
// Accepted shapes and their explicit semantics:
//   YYYY-MM-DD                          date only = 00:00:00 UTC
//   YYYY-MM-DD[T ]HH:MM[:SS[.fraction]] no zone = UTC (the
//                                       CURRENT_TIMESTAMP shape)
//   ...Z                                UTC
//   ...+HH:MM / -HHMM                   fixed offset, honoured
// Hour 24, minute/second 60+, month 13, Feb 30 etc. are null.

const SCHEDULE_TIME_RE = new RegExp('^(\\d{4})-(\\d{2})-(\\d{2})'
  + '(?:[Tt ](\\d{2}):(\\d{2})(?::(\\d{2}))?(?:\\.(\\d+))?)?'
  + '([Zz]|[+-]\\d{2}:?\\d{2})?$');

function parseScheduleTime(value) {
  if (typeof value !== 'string') return null;
  const m = SCHEDULE_TIME_RE.exec(value);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = m[4] === undefined ? 0 : Number(m[4]);
  const minute = m[5] === undefined ? 0 : Number(m[5]);
  const second = m[6] === undefined ? 0 : Number(m[6]);
  if (month < 1 || month > 12 || day < 1 || day > 31
    || hour > 23 || minute > 59 || second > 59) return null;
  // Fraction beyond milliseconds is truncated (epoch ms is the
  // comparison precision everywhere in the scheduler).
  const ms = m[7] ? Number((m[7] + '000').slice(0, 3)) : 0;
  const utcMs = Date.UTC(year, month - 1, day, hour, minute, second, ms);
  // Round-trip the calendar fields: Date.UTC rolls Feb 30 into
  // March, which must be a rejection, not a different day.
  const check = new Date(utcMs);
  if (check.getUTCFullYear() !== year
    || check.getUTCMonth() !== month - 1
    || check.getUTCDate() !== day) return null;
  const zone = m[8];
  if (!zone || zone === 'Z' || zone === 'z') return utcMs;
  const sign = zone[0] === '-' ? -1 : 1;
  const digits = zone.slice(1).replace(':', '');
  const offHour = Number(digits.slice(0, 2));
  const offMinute = Number(digits.slice(2, 4));
  if (offMinute > 59 || offHour > 14
    || (offHour === 14 && offMinute !== 0)) return null;
  return utcMs - sign * (offHour * 60 + offMinute) * 60000;
}

function isValidScheduleTime(value) {
  return parseScheduleTime(value) !== null;
}

// Canonical UTC ISO for display/prefill, or null when the stored
// value is not a real time (never a normalised different day).
function scheduleTimeIso(value) {
  const ms = parseScheduleTime(value);
  return ms === null ? null : new Date(ms).toISOString();
}

// Deterministic id tie-break that stays exact for int64 ids
// (Number() would collapse neighbours above 2^53).
function compareScheduleIds(a, b) {
  const parse = (v) => {
    if (typeof v === 'bigint') return v;
    if (typeof v === 'number' && Number.isSafeInteger(v)) return BigInt(v);
    if (typeof v === 'string' && /^[+-]?\d+$/.test(v.trim())) {
      try { return BigInt(v.trim()); } catch (_) { return null; }
    }
    return null;
  };
  const ai = parse(a); const bi = parse(b);
  if (ai !== null && bi !== null) return ai < bi ? -1 : ai > bi ? 1 : 0;
  if (ai !== null) return -1;
  if (bi !== null) return 1;
  return String(a ?? '').localeCompare(String(b ?? ''));
}

const STATUS_RANK = { started: 0, pending: 1 };

// Round 21: "next schedule" is an epoch decision, never the
// lexicographic ORDER BY start_at the streams/notifications/
// dashboard queries used (19:00+07:00 = 12Z lost to 13Z, a
// space-format 23:00 beat T10:00Z). Invalid starts sort last
// and are never picked as next; ties break by earlier stop
// (no/invalid stop last), started before pending, then exact id.
function compareScheduleRows(a, b) {
  const aStart = parseScheduleTime(a && a.start_at);
  const bStart = parseScheduleTime(b && b.start_at);
  if (aStart === null && bStart !== null) return 1;
  if (aStart !== null && bStart === null) return -1;
  if (aStart !== null && bStart !== null && aStart !== bStart) {
    return aStart - bStart;
  }
  const aStop = parseScheduleTime(a && a.stop_at);
  const bStop = parseScheduleTime(b && b.stop_at);
  if (aStop === null && bStop !== null) return 1;
  if (aStop !== null && bStop === null) return -1;
  if (aStop !== null && bStop !== null && aStop !== bStop) {
    return aStop - bStop;
  }
  const aRank = STATUS_RANK[a && a.status] ?? 2;
  const bRank = STATUS_RANK[b && b.status] ?? 2;
  if (aRank !== bRank) return aRank - bRank;
  return compareScheduleIds(a && a.id, b && b.id);
}

function sortByScheduleStart(rows) {
  return [...rows].sort(compareScheduleRows);
}

// Earliest row whose start is a real time, or null. A garbage/
// impossible start is not "next" and is never normalised into
// one; callers surface it separately (invalid flag / log).
function pickNextSchedule(rows) {
  const valid = rows.filter(
    (r) => parseScheduleTime(r && r.start_at) !== null);
  if (!valid.length) return null;
  return sortByScheduleStart(valid)[0];
}

module.exports = {
  parseScheduleTime, isValidScheduleTime, scheduleTimeIso,
  compareScheduleRows, sortByScheduleStart, pickNextSchedule,
};
