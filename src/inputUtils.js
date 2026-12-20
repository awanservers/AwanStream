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
function parseOptionalId(v, opts) {
  if (v === undefined || v === null) return { id: null };
  if (typeof v === 'number') {
    // A JSON number above MAX_SAFE already lost precision on
    // the wire; only a decimal string can name an int64 id.
    return Number.isSafeInteger(v) && v > 0 ? { id: v } : { error: true };
  }
  if (typeof v !== 'string') return { error: true };
  const s = v.trim();
  if (s === '') return { id: null };
  if (!/^\d+$/.test(s)) return { error: true };
  // Round 20 minor 2: exact callers (YouTube resume/validate/
  // disconnect/upload) accept a decimal-string int64 and get
  // it back as a canonical string, never a rounded Number.
  // Other callers keep the safe-integer contract their
  // Number-keyed handlers rely on, and reject honestly.
  if (opts && opts.exact) {
    const exact = BigInt(s);
    if (exact <= 0n) return { error: true };
    return { id: exact <= BigInt(Number.MAX_SAFE_INTEGER)
      ? Number(exact) : exact.toString() };
  }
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
 * Strict URL path-id parse. Path params arrive as strings and both
 * Number('1e3') and SQLite column affinity turn '1e3' into 1000, so
 * POST /playlists/1e3/delete used to delete playlist id 1000. Only
 * digit-only text naming a positive safe integer is an id; '1e3',
 * '1.5', '-5', '+5', '0x10', ' 5', '5 ' and '0' are not. No trim:
 * a space in the path is junk, not formatting. Returns the number
 * or null. `allowZero` is for 0-based indexes (chunkIndex).
 */
function parsePathId(v, opts) {
  // Round 23/24: exactSigned is the opt-in for routes whose
  // handlers bind ids exactly (schedule actions): a legacy
  // negative/zero/int64 id names its row precisely, while junk
  // ('1e3', '+5', ' 5', out-of-int64) is still not an id.
  // Non-canonical decimal spellings ('0777', '-0', '-0777')
  // are accepted and canonicalised exactly by the BigInt
  // parse below (0777 -> 777, -0 -> 0), like '0005' on the
  // other branches; they can never name a different row.
  if (opts && opts.exactSigned) {
    if (typeof v !== 'string' || !/^-?\d+$/.test(v)) return null;
    const exact = BigInt(v);
    if (exact < -(2n ** 63n) || exact > 2n ** 63n - 1n) return null;
    return exact >= BigInt(Number.MIN_SAFE_INTEGER)
      && exact <= BigInt(Number.MAX_SAFE_INTEGER)
      ? Number(exact) : exact.toString();
  }
  if (typeof v !== 'string' || !/^\d+$/.test(v)) return null;
  if (opts && opts.exact) {
    const exact = BigInt(v);
    if (exact > 2n ** 63n - 1n) return null;
    if (exact === 0n) return opts.allowZero ? 0 : null;
    return exact <= BigInt(Number.MAX_SAFE_INTEGER)
      ? Number(exact) : exact.toString();
  }
  const n = Number(v);
  if (!Number.isSafeInteger(n)) return null;
  if (n === 0) return (opts && opts.allowZero) ? 0 : null;
  return n > 0 ? n : null;
}

/**
 * Strict enum-field parse (playlist_mode, type, platform, privacy,
 * ...). Absent (undefined), null, or '' means "not chosen" and the
 * caller applies its default. A filled value must be exactly one
 * whitelist string: an object (`field[x]=acak`), a repeated field
 * (array, even valid-first), a number/boolean, surrounding spaces,
 * or any other text is an error, never first-wins or dropped to the
 * default. Returns { value } (undefined when absent) or { error }.
 */
function parseEnumField(v, allowed) {
  if (v === undefined || v === null || v === '') return { value: undefined };
  if (typeof v === 'string' && allowed.includes(v)) return { value: v };
  return { error: true };
}

/**
 * Register router.param guards so every numeric id in the URL path
 * is digit-only before any handler runs (see parsePathId). Junk ids
 * get a plain "tidak ditemukan" in the shape the route family uses
 * (JSON for xhr/.json/status, 404 text for file/log/export GETs,
 * redirect with ?error= for form posts) and never reach a handler,
 * so they can never touch the row Number()/affinity would map them
 * to. Valid ids are canonicalised ('0005' -> '5').
 * options: { back: path | (req) => path, label, allowZero: [names] }
 */
function guardNumericParams(router, names, options) {
  const opts = options || {};
  const label = opts.label || 'Data';
  for (const name of names) {
    router.param(name, (req, res, next, value) => {
      const id = parsePathId(value, {
        allowZero: !!(opts.allowZero && opts.allowZero.includes(name)),
        // Exact names keep a decimal-string int64 canonical;
        // only routes whose handlers bind ids exactly opt in.
        exact: !!(opts.exact && opts.exact.includes(name)),
        exactSigned: !!(opts.exactSigned
          && opts.exactSigned.includes(name)),
      });
      if (id !== null) {
        req.params[name] = String(id);
        return next();
      }
      const msg = (typeof label === 'function' ? label(name, req) : label)
        + ' tidak ditemukan';
      const accept = String(req.headers.accept || '');
      const wantsJson = req.xhr || accept.includes('json')
        || req.path.endsWith('.json')
        || /\/(status|progress|metadata)$/.test(req.path);
      if (wantsJson) return res.status(404).json({ ok: false, error: msg });
      if (req.method === 'GET'
          && /\/(file|download|thumb|export|log)$/.test(req.path)) {
        return res.status(404).send(msg);
      }
      const back = typeof opts.back === 'function'
        ? opts.back(req) : (opts.back || '/');
      const sep = back.includes('?') ? '&' : '?';
      return res.redirect(back + sep + 'error=' + encodeURIComponent(msg));
    });
  }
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
  parsePathId, parseEnumField, guardNumericParams,
  safeRedirectPath, refererPath,
};

