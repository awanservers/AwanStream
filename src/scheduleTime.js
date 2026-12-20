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

module.exports = { parseScheduleTime, isValidScheduleTime };
