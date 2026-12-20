'use strict';
// Round 19: int64 ids must never pass through Number() on paths
// that fetch/update a specific row — Number(9007199254740993)
// is 9007199254740992, a different row (or none). Parse ids
// exactly to BigInt (bindable by better-sqlite3), keep the
// public/display form a Number when safe and a decimal string
// when not, and reject values that cannot name a row exactly
// (unsafe Numbers already lost precision, floats, garbage).

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE = BigInt(Number.MIN_SAFE_INTEGER);

// Exact integer id as BigInt, or null when the value cannot
// name a row exactly. Accepts BigInt, safe-integer Number,
// and decimal integer strings (route params / form fields).
function parseExactId(value) {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) ? BigInt(value) : null;
  }
  if (typeof value === 'string') {
    const text = value.trim();
    if (!/^[+-]?\d+$/.test(text)) return null;
    try { return BigInt(text); } catch (_) { return null; }
  }
  return null;
}

function isSafeId(value) {
  const id = parseExactId(value);
  return id !== null && id >= MIN_SAFE && id <= MAX_SAFE;
}

// JSON/display-safe form: Number when safe, decimal string
// when the id exceeds the safe range (never a lossy Number,
// never a BigInt that JSON.stringify would choke on).
function displayId(value) {
  const id = parseExactId(value);
  if (id !== null) {
    return id >= MIN_SAFE && id <= MAX_SAFE ? Number(id) : id.toString();
  }
  // Round 20 minor 8: a garbage BLOB id used to pass through as
  // a Buffer, which JSON renders as {type:'Buffer',data:[...]}
  // — raw bytes in API responses/logs. Show a safe, precise
  // placeholder instead; other garbage keeps its shape but
  // bounded, and null stays null.
  if (value === null || value === undefined) return value;
  if (Buffer.isBuffer(value)) return '<blob ' + value.length + ' byte>';
  if (typeof value === 'string') {
    return value.length > 64 ? value.slice(0, 64) + '…' : value;
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  return '<' + typeof value + '>';
}

// Normalize a safeIntegers row for callers: BigInt fields that
// fit become Numbers (the historical shape), unsafe ones stay
// BigInt so internal binds/logs remain exact. Callers that
// serialize must pass unsafe ids through displayId first.
function normalizeRow(row) {
  if (!row || typeof row !== 'object') return row;
  for (const key of Object.keys(row)) {
    const v = row[key];
    if (typeof v === 'bigint' && v >= MIN_SAFE && v <= MAX_SAFE) {
      row[key] = Number(v);
    }
  }
  return row;
}

// Precise, log-safe rendering of an id-ish value of unknown
// legacy type (NULL/text/real/blob/BigInt). Never dumps blob
// bytes or unbounded text into the log.
function formatIdForLog(value) {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'bigint') return value.toString();
  if (Buffer.isBuffer(value)) return '<blob ' + value.length + ' byte>';
  if (typeof value === 'string') {
    const text = value.length > 64 ? value.slice(0, 64) + '…' : value;
    return JSON.stringify(text);
  }
  return String(value);
}

module.exports = {
  parseExactId,
  isSafeId,
  displayId,
  normalizeRow,
  formatIdForLog,
  MAX_SAFE,
  MIN_SAFE,
};
