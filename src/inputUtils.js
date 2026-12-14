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

module.exports = { scalar, toIntOrNull, safeRedirectPath, refererPath };

