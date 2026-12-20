// Request-body normalisation helpers.
//
// Express' `urlencoded({ extended: true })` turns repeated field names into
// arrays and `a[b]=c` into objects. better-sqlite3 only binds numbers,
// strings, bigints, buffers and null, so passing such values straight into a
// prepared statement throws. These helpers collapse any input to a safe scalar.

/**
 * Collapse a request value to a trimmed string.
 * - arrays   → first non-empty element (recursively)
 * - objects  → '' (never stringified into '[object Object]')
 * - null/undefined → ''
 */
function scalar(v) {
  if (Array.isArray(v)) {
    for (const item of v) {
      const s = scalar(item);
      if (s !== '') return s;
    }
    return '';
  }
  if (v === undefined || v === null) return '';
  if (typeof v === 'object') return '';
  return String(v).trim();
}

/** Positive safe integer, or null when the value is not one. */
function toIntOrNull(v) {
  const s = scalar(v);
  if (!/^\d+$/.test(s)) return null;
  const n = Number(s);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/**
 * Strict optional-id parse for fields where a filled-but-invalid value
 * must be rejected instead of silently dropped to null (dropping a
 * junk title_playlist_id on edit used to erase the stored group while
 * reporting success). Empty means "not set": undefined, null, or a
 * blank string. Anything else must be one positive safe integer,
 * either as a JSON number or a digit-only string; non-numeric text,
 * decimals, negatives, zero, booleans, arrays (repeated form fields)
 * and objects (`field[x]=1`) are all errors, never "first one wins".
 * Returns { id } on success (id may be null) or { error: true }.
 */
function parseOptionalId(v) {
  if (v === undefined || v === null) return { id: null };
  if (typeof v === 'number') {
    return Number.isSafeInteger(v) && v > 0 ? { id: v } : { error: true };
  }
  if (typeof v !== 'string') return { error: true };
  const s = v.trim();
  if (s === '') return { id: null };
  if (!/^\d+$/.test(s)) return { error: true };
  const n = Number(s);
  return Number.isSafeInteger(n) && n > 0 ? { id: n } : { error: true };
}

/**
 * Strict id-list parse for list fields (video_ids, audio_ids,
 * item_ids, ...). Only an absent field (undefined) or a whole empty
 * array [] means "empty list" — that is how uncheck-all is sent.
 * Every present token must be one positive safe integer, either as a
 * JSON number or a digit-only string; a null/empty token, a nested
 * array, a boolean, an object, a decimal, a negative, zero, or
 * exponent text like '1e3' is an error, never silently dropped:
 * dropping junk tokens is how a sync of [null] used to empty a
 * playlist while reporting success. A single scalar (one checkbox)
 * and a comma-separated string are accepted as before, but an empty
 * comma segment ('1,,2', '1,') is a junk token too. Duplicates are
 * collapsed, order preserved. Returns { ids } or { error: true }.
 */
function parseIdList(raw) {
  if (raw === undefined) return { ids: [] };
  let arr;
  if (Array.isArray(raw)) {
    arr = raw;
  } else if (typeof raw === 'string') {
    arr = raw.split(',');
  } else {
    arr = [raw];
  }
  const seen = new Set();
  const ids = [];
  for (const item of arr) {
    let n;
    if (typeof item === 'number') {
      if (!Number.isSafeInteger(item) || item <= 0) return { error: true };
      n = item;
    } else if (typeof item === 'string') {
      const s = item.trim();
      if (!/^\d+$/.test(s)) return { error: true };
      n = Number(s);
      if (!Number.isSafeInteger(n) || n <= 0) return { error: true };
    } else {
      // null, boolean, object, nested array, undefined token.
      return { error: true };
    }
    if (!seen.has(n)) {
      seen.add(n);
      ids.push(n);
    }
  }
  return { ids };
}

/**
 * Strict boolean-field parse (shuffle, loop_playlist, loop_video,
 * ...). Whitelist only: absent (undefined), 1/'1'/true/'true', or
 * 0/'0'/false/'false'. Anything else ('banana', 'false ' handled by
 * trim, 'on', '', arrays from repeated fields, objects) is an error,
 * never truthy-coerced: shuffle=banana&loop_playlist=false used to
 * store both as 1. Returns { value } where value is 1, 0, or
 * undefined when absent (the caller picks its own default), or
 * { error: true }.
 */
function parseBooleanField(v) {
  if (v === undefined) return { value: undefined };
  if (v === true || v === 1) return { value: 1 };
  if (v === false || v === 0) return { value: 0 };
  if (typeof v === 'string') {
    const s = v.trim();
    if (s === '1' || s === 'true') return { value: 1 };
    if (s === '0' || s === 'false') return { value: 0 };
  }
  return { error: true };
}

/**
 * Validates and normalizes a redirect target to ensure it is a safe,
 * same-origin relative path (preventing Open Redirect attacks).
 *
 * Rules:
 * - Must be a non-empty string.
 * - Must start with a single '/' and NOT '//' or '/\'.
 * - Must NOT contain backslash '\' or encoded '%5c' / '%5C'.
 * - Must NOT contain CRLF or control characters.
 * - When parsed as a URL with a dummy origin (http://localhost), origin must remain http://localhost
 *   and pathname must start with '/'.
 * - If invalid or unsafe, returns fallback (default: '/').
 *
 * @param {any} target - The requested redirect path
 * @param {string} [fallback='/'] - Safe fallback path
 * @returns {string} Safe relative path
 */
function safeRedirectPath(target, fallback = '/') {
  const safeFallback = (typeof fallback === 'string' && fallback.startsWith('/') && !fallback.startsWith('//'))
    ? fallback
    : '/';

  if (!target || typeof target !== 'string') {
    return safeFallback;
  }

  const trimmed = target.trim();
  if (!trimmed) {
    return safeFallback;
  }

  // Reject CRLF and control characters (HTTP response splitting)
  if (/[\x00-\x1F\x7F]/.test(trimmed)) {
    return safeFallback;
  }

  // Reject backslashes or encoded backslashes
  if (trimmed.includes('\\') || /%5c/i.test(trimmed)) {
    return safeFallback;
  }

  // Must start with '/' and not '//' or '/\'
  if (!trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.startsWith('/\\')) {
    return safeFallback;
  }

  // Verify against dummy origin URL parser
  try {
    const dummy = new URL(trimmed, 'http://localhost');
    if (dummy.origin !== 'http://localhost') {
      return safeFallback;
    }
    if (!dummy.pathname.startsWith('/') || dummy.pathname.startsWith('//')) {
      return safeFallback;
    }
    // Return relative path + search + hash
    return dummy.pathname + dummy.search + dummy.hash;
  } catch (_) {
    return safeFallback;
  }
}

/** Same-origin path from a Referer header, or fallback. */
function refererPath(req, fallback = '/') {
  const ref = req && req.headers && req.headers.referer;
  if (!ref) return fallback;
  try {
    const u = new URL(ref);
    return safeRedirectPath(u.pathname + u.search, fallback);
  } catch (_) { return fallback; }
}

module.exports = {
  scalar, toIntOrNull, parseOptionalId, parseIdList, parseBooleanField,
  safeRedirectPath, refererPath,
};

