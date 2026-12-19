// Timezone conversion tests against the real src/timezone module.
// (This script used to carry its own copy of parseLocalToUTC, so it could
// pass while the shipped code was broken.)
const { parseLocalToUTC, formatUTCToLocalInput, safeTz } = require('../src/timezone');

const cases = [
  { local: '2026-05-11T12:00', tz: 'Asia/Jakarta', expect: '2026-05-11T05:00:00.000Z' },
  { local: '2026-05-11T00:30', tz: 'Asia/Jakarta', expect: '2026-05-10T17:30:00.000Z' },
  { local: '2026-05-11T08:00', tz: 'Asia/Makassar', expect: '2026-05-11T00:00:00.000Z' },
  { local: '2026-05-11T12:00', tz: 'UTC', expect: '2026-05-11T12:00:00.000Z' },
  { local: '2026-05-11T12:00', tz: 'America/New_York', expect: '2026-05-11T16:00:00.000Z' }, // EDT
  // DST spring-forward gap: 02:30 does not exist -> shifted forward to 03:30 EDT.
  { local: '2026-03-08T02:30', tz: 'America/New_York', expect: '2026-03-08T07:30:00.000Z' },
  // DST fall-back ambiguity: 01:30 occurs twice -> first occurrence (EDT).
  { local: '2026-11-01T01:30', tz: 'America/New_York', expect: '2026-11-01T05:30:00.000Z' },
  // London gap 01:30 -> 02:30 BST; ambiguity -> first occurrence (BST).
  { local: '2026-03-29T01:30', tz: 'Europe/London', expect: '2026-03-29T01:30:00.000Z' },
  { local: '2026-10-25T01:30', tz: 'Europe/London', expect: '2026-10-25T00:30:00.000Z' },
  // Sydney ambiguity -> first occurrence (+11).
  { local: '2026-04-05T02:30', tz: 'Australia/Sydney', expect: '2026-04-04T15:30:00.000Z' },
  // Impossible values are rejected, never rolled over.
  { local: '2026-02-30T10:00', tz: 'Asia/Jakarta', expect: null },
  { local: '2026-13-01T10:00', tz: 'Asia/Jakarta', expect: null },
  { local: '2026-01-01T24:00', tz: 'Asia/Jakarta', expect: null },
  // Invalid TZ falls back to Asia/Jakarta instead of throwing.
  { local: '2026-01-01T10:00', tz: 'Bogus/Zone', expect: '2026-01-01T03:00:00.000Z' },
];

let fail = 0;
for (const c of cases) {
  const got = parseLocalToUTC(c.local, c.tz);
  const ok = got === c.expect;
  if (!ok) fail++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${c.tz.padEnd(18)} ${c.local} -> ${got}${ok ? '' : `  (expected ${c.expect})`}`);
}
const rt = formatUTCToLocalInput('2026-01-01T00:00:00.000Z', 'Asia/Makassar');
console.log(`${rt === '2026-01-01T08:00' ? 'PASS' : 'FAIL'}  formatUTCToLocalInput WITA -> ${rt}`);
if (rt !== '2026-01-01T08:00') fail++;
const st = safeTz('Bogus/Zone');
console.log(`${st === 'Asia/Jakarta' ? 'PASS' : 'FAIL'}  safeTz invalid -> ${st}`);
if (st !== 'Asia/Jakarta') fail++;
process.exit(fail ? 1 : 0);
