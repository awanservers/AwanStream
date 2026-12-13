// Timezone helpers shared by schedule-related routes.

// Parse a "YYYY-MM-DDTHH:MM" value from <input type="datetime-local"> into a
// UTC ISO string, interpreting the local time in the given IANA timezone.
function parseLocalToUTC(localStr, tz) {
  if (!localStr) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(localStr);
  if (!m) return null;
  const [, Y, Mo, D, H, Mi, S] = m.map((v, i) => (i === 0 ? v : Number(v)));
  const guessUTC = Date.UTC(Y, Mo - 1, D, H, Mi, S || 0);
  const tzDate = new Date(guessUTC);
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(tzDate).reduce((acc, p) => {
    if (p.type !== 'literal') acc[p.type] = Number(p.value);
    return acc;
  }, {});
  const asIfUTC = Date.UTC(parts.year, parts.month - 1, parts.day,
    parts.hour, parts.minute, parts.second);
  const offset = asIfUTC - guessUTC;
  return new Date(guessUTC - offset).toISOString();
}

// Convert a UTC ISO string into a local "YYYY-MM-DDTHH:MM" string for <input type="datetime-local">
// in the given IANA timezone.
function formatUTCToLocalInput(utcStr, tz) {
  if (!utcStr) return '';
  const d = new Date(utcStr);
  if (Number.isNaN(d.getTime())) return '';
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit'
  }).formatToParts(d).reduce((acc, p) => {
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
  const zone = tz || 'Asia/Jakarta';
  if (tzLabelTextS[zone]) return tzLabelTextS[zone];
  try {
    const now = new Date();
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: zone, hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    }).formatToParts(now).reduce((acc, part) => {
      if (part.type !== 'literal') acc[part.type] = Number(part.value);
      return acc;
    }, {});
    const asIfUTC = Date.UTC(parts.year, parts.month - 1, parts.day,
      parts.hour, parts.minute, parts.second);
    const offsetMin = Math.round((asIfUTC - now.getTime()) / 60000);
    if (offsetMin === 0) return 'UTC';
    const sign = offsetMin > 0 ? '+' : '-';
    const abs = Math.abs(offsetMin);
    const h = Math.floor(abs / 60);
    const m = abs % 60;
    return `UTC${sign}${h}${m ? ':' + String(m).padStart(2, '0') : ''}`;
  } catch (_) {
    return 'WIB';
  }
}

// Calendar day (YYYY-MM-DD) of an instant in the given timezone. Chart
// grouping must use the app TZ, not UTC: for WIB (UTC+7) a UTC grouping
// ends the axis on "yesterday" for the first 7 hours of the local day.
function dayKeyInTz(date, tz) {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: tz || 'Asia/Jakarta',
      year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(date);
  } catch (_) {
    return date.toISOString().slice(0, 10);
  }
}

module.exports = { parseLocalToUTC, formatUTCToLocalInput, tzLabel, dayKeyInTz };
