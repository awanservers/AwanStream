// Timezone helpers shared by schedule-related routes.
//
// Every entry point tolerates an invalid IANA zone (e.g. a typo in the TZ
// env var): it falls back to Asia/Jakarta instead of throwing, so a bad TZ
// can never crash the scheduler tick or a request handler.

const FALLBACK_TZ = 'Asia/Jakarta';
const { parseScheduleTime } = require('./scheduleTime');
const formatterCache = new Map();
let warnedInvalidTz = null;

function isValidTz(tz) {
  if (!tz || typeof tz !== 'string') return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch (_) {
    return false;
  }
}

// Resolve any configured zone to a usable one. Invalid values fall back to
// Asia/Jakarta (with a one-time warning per distinct bad value).
function safeTz(tz) {
  const zone = tz || process.env.TZ || FALLBACK_TZ;
  if (isValidTz(zone)) return zone;
  if (warnedInvalidTz !== zone) {
    warnedInvalidTz = zone;
    console.warn(`WARN: invalid TZ="${zone}", falling back to ${FALLBACK_TZ}`);
  }
  return FALLBACK_TZ;
}

function partsFormatter(tz) {
  const zone = safeTz(tz);
  if (!formatterCache.has(zone)) {
    formatterCache.set(zone, new Intl.DateTimeFormat('en-US', {
      timeZone: zone, hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    }));
  }
  return formatterCache.get(zone);
}

// Wall-clock components of an instant in `tz`, expressed as the UTC
// timestamp those components would have ("as if UTC").
function wallAsUtcMs(instantMs, tz) {
  const parts = partsFormatter(tz).formatToParts(new Date(instantMs)).reduce((acc, p) => {
    if (p.type !== 'literal') acc[p.type] = Number(p.value);
    return acc;
  }, {});
  return Date.UTC(parts.year, parts.month - 1, parts.day,
    parts.hour, parts.minute, parts.second);
}

// Offset (wall - instant) of `tz` at an instant, in ms.
function offsetMsAt(instantMs, tz) {
  const wholeSeconds = Math.floor(instantMs / 1000) * 1000;
  return wallAsUtcMs(wholeSeconds, tz) - wholeSeconds;
}

function isRealDate(y, mo, d) {
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

// Parse a "YYYY-MM-DDTHH:MM" value from <input type="datetime-local"> into a
// UTC ISO string, interpreting the local time in the given IANA timezone.
// Returns null for malformed or impossible values (2026-02-30, 25:99, ...)
// instead of silently rolling over into a different date.
//
// DST policy:
// - Ambiguous wall time (fall-back, occurs twice): the FIRST occurrence.
// - Nonexistent wall time (spring-forward gap, incl. a skipped calendar
//   day): shifted forward past the gap, e.g. 02:30 on a 02:00->03:00 jump
//   becomes 03:30 local. It never resolves to a time before the gap.
function parseLocalToUTC(localStr, tz) {
  if (!localStr) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(String(localStr));
  if (!m) return null;
  const [, Y, Mo, D, H, Mi, S] = m.map((v, i) => (i === 0 ? v : Number(v)));
  if (!isRealDate(Y, Mo, D) || H > 23 || Mi > 59 || (S || 0) > 59) return null;
  const zone = safeTz(tz);
  const guessUTC = Date.UTC(Y, Mo - 1, D, H, Mi, S || 0);

  // Candidate instants from the offsets in effect around the guess. A
  // candidate is exact when its wall time round-trips to the request.
  const candidates = new Set();
  const probe = (instantMs) => candidates.add(guessUTC - offsetMsAt(instantMs, zone));
  probe(guessUTC);
  const first = [...candidates][0];
  probe(first);
  probe(first - 4 * 3600 * 1000);
  probe(first + 4 * 3600 * 1000);

  const exact = [...candidates].filter((c) => wallAsUtcMs(c, zone) === guessUTC);
  if (exact.length) {
    // Ambiguous: earliest instant is the first occurrence.
    return new Date(Math.min(...exact)).toISOString();
  }
  // Gap: no instant has this wall time. The latest candidate lands after
  // the gap (wall time shifted forward by the gap size).
  return new Date(Math.max(...candidates)).toISOString();
}

// Convert a UTC ISO string into a local "YYYY-MM-DDTHH:MM" string for <input type="datetime-local">
// in the given IANA timezone.
function formatUTCToLocalInput(utcStr, tz) {
  if (!utcStr) return '';
  // Stored schedule-time semantics (round 20): space/no-zone is
  // UTC, offsets honoured, impossible dates are blank — never
  // server-local or normalised to another day.
  const ms = parseScheduleTime(utcStr);
  if (ms === null) return '';
  const d = new Date(ms);
  const parts = partsFormatter(tz).formatToParts(d).reduce((acc, p) => {
    if (p.type !== 'literal') acc[p.type] = p.value;
    return acc;
  }, {});
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
}


// Short label for a timezone, derived from the zone itself so users only
// configure TZ (no separate tzLabelText env). Indonesian zones get their
// familiar names; anything else falls back to its UTC offset.
const tzLabelTextS = {
  'Asia/Jakarta': 'WIB',
  'Asia/Pontianak': 'WIB',
  'Asia/Makassar': 'WITA',
  'Asia/Jayapura': 'WIT',
};
function tzLabel(tz) {
  const zone = safeTz(tz);
  if (tzLabelTextS[zone]) return tzLabelTextS[zone];
  const offsetMin = Math.round(offsetMsAt(Date.now(), zone) / 60000);
  if (offsetMin === 0) return 'UTC';
  const sign = offsetMin > 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  const h = Math.floor(abs / 60);
  const m = abs % 60;
  return `UTC${sign}${h}${m ? ':' + String(m).padStart(2, '0') : ''}`;
}

// Calendar day (YYYY-MM-DD) of an instant in the given timezone. Chart
// grouping must use the app TZ, not UTC: for WIB (UTC+7) a UTC grouping
// ends the axis on "yesterday" for the first 7 hours of the local day.
function dayKeyInTz(date, tz) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: safeTz(tz),
    year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(date);
}

module.exports = {
  parseLocalToUTC, formatUTCToLocalInput, tzLabel, dayKeyInTz,
  safeTz, isValidTz, FALLBACK_TZ,
};
