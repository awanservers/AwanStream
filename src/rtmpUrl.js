// Shared RTMP URL validation + credential hygiene.
//
// A stream key belongs in the dedicated `stream_key` field (encrypted at
// rest, masked in the UI, redacted from logs). Credentials smuggled into
// the RTMP URL itself — `rtmp://user:pass@host/app` or
// `rtmp://host/app?token=...` — bypass all of that: the raw URL is shown
// in edit forms / data attributes and echoed by ffmpeg into stream logs.
// So every save path (stream create/edit, schedule create) rejects them,
// and anything rendered to the client or a log is sanitized/redacted for
// legacy rows saved before this validation existed.

// Round 32 minor: a second scheme nested in the AUTHORITY
// position (rtmp://rtmp://user:pass@host2/live, and the
// Round 32/33: a second scheme nested in the AUTHORITY
// position (rtmp://rtmp://user:pass@host2/live, and the
// rtmps/xrtmp/)rtmp glue variants) parsed as host "rtmp"
// with path "//user:pass@host2/live", so assertValid
// accepted it, canonical/sanitize assembly dropped the
// embedded colon (rtmp//user:pass@...) and leaked the
// password, and redact treated the healthy-looking
// authority "rtmp:" as host:port and left the token
// intact. A scheme-LIKE form is therefore recognised
// everywhere, not only the syntactic rtmps?:// :
// percent-encoded letters/colon/separators (%72tmp,
// r%74mp, rtmp%3A%2F%2F, rtmp%5c%5c without a colon),
// double-percent forms (rtmp%253A%252F%252F), HTML
// entities (rtmp&#58;//, &#114;tmp://, &colon;/&sol;),
// fullwidth letters/colon/slash/backslash (rtmp：／／,
// rtmp＼＼, incl. percent-encoded UTF-8), small/modifier
// colon and slash lookalikes (﹕ ꞉ ∶ ∕ ⁄ ⧵, incl.
// encoded), backslash (rtmp:\\), whitespace/control/ZWSP
// interleaving of any length (tab, space, vtab, formfeed,
// ZWSP, and their percent/entity encodings — WHATWG
// strips tab/newline, other decoders strip the rest),
// and slash-count variants (rtmp:/, rtmp//, rtmp///,
// rtmp:). One table-driven grammar feeds assert,
// canonical, sanitize, redact, targets and the writer
// holdback, so the definition cannot drift between
// surfaces. Only a credential/query-bearing scheme-like
// token is redacted/rejected when the form is
// syntactic-looking, so a healthy host literally named
// "rtmp" (rtmp://rtmp/live, rtmp://rtmp:1935/live),
// healthy embedded URLs and healthy prose stay
// byte-exact; a non-syntactic separator in authority
// position is never a legitimate host, so nested forms
// are rejected on save and redacted in legacy values.
// Round 33: assert iterates EVERY embedded match (a
// healthy first embedded URL no longer covers a second
// credential-bearing one, exact or pseudo, any glue or
// case).
// Round 34: the credential DELIMITERS themselves may be
// encoded (u2%3APASS%40h3, fullwidth ：＠, entities
// &colon;/&commat;/&#58;/&#64;, double-percent
// %253A/%2540, small-colon lookalikes, percent-encoded
// fullwidth) — bearing only recognised a literal ':'/'@',
// so both-encoded forms were accepted on create and
// leaked through canonical/sanitize/redact/targets (one
// literal delimiter already rejected/redacted). Alt
// colon/@ positions now enter the same position index,
// so assert/canonical/sanitize/redact/targets/writer/
// holdback share one delimiter grammar; an alt-colon
// host:port (h3%3A1935, h3&#58;1935) stays healthy and
// exact, and a '#' inside a numeric entity is not a
// fragment (healthy embedded entity forms stay exact
// instead of being rejected/truncated at the '#').
// Still ambiguous / out of scope, declared consistently
// on every surface: entities without the trailing
// semicolon, triple-percent encodings, unicode
// lookalikes beyond the tables below, and anything
// beyond the 16K writer cap — no decoder in this stack
// resolves those, and widening further would start
// eating prose.
function pctUtf8(ch) {
  return [...Buffer.from(ch, 'utf8')]
    .map((b) => '%' + b.toString(16).padStart(2, '0')).join('');
}
function letterAlts(letter, fullLower, fullUpper) {
  const lo = letter.charCodeAt(0);
  const hi = letter.toUpperCase().charCodeAt(0);
  const hex = (n) => n.toString(16);
  return [
    letter, fullLower, fullUpper,
    '%' + hex(lo), '%' + hex(hi),
    pctUtf8(fullLower), pctUtf8(fullUpper),
    '&#' + lo + ';', '&#x' + hex(lo) + ';',
    '&#' + hi + ';', '&#x' + hex(hi) + ';',
    '%25' + hex(lo), '%25' + hex(hi),
  ];
}
const RTMP_LETTER_ALTS = {
  r: letterAlts('r', '\uFF52', '\uFF32'),
  t: letterAlts('t', '\uFF54', '\uFF34'),
  m: letterAlts('m', '\uFF4D', '\uFF2D'),
  p: letterAlts('p', '\uFF50', '\uFF30'),
  s: letterAlts('s', '\uFF53', '\uFF33'),
};
const RTMP_COLON_ALTS = [
  ':', '\uFF1A', pctUtf8('\uFF1A'), '%3a',
  '\uFE55', pctUtf8('\uFE55'),
  '\uA789', pctUtf8('\uA789'),
  '\u2236', pctUtf8('\u2236'),
  '&#58;', '&#x3a;', '&colon;', '%253a',
];
const RTMP_SLASH_ALTS = [
  '/', '\uFF0F', pctUtf8('\uFF0F'), '%2f',
  '\u2215', pctUtf8('\u2215'),
  '\u2044', pctUtf8('\u2044'),
  '&#47;', '&#x2f;', '&sol;', '%252f',
];
const RTMP_BACKSLASH_ALTS = [
  '\\', '\uFF3C', pctUtf8('\uFF3C'), '%5c',
  '\u29F5', pctUtf8('\u29F5'),
  '&#92;', '&#x5c;', '&bsol;', '%255c',
];
const RTMP_SEPARATOR_ALTS = [
  ...RTMP_SLASH_ALTS, ...RTMP_BACKSLASH_ALTS,
];
// Round 34: '@' delimiter alternatives, mirroring the
// colon table (fullwidth, percent, percent-encoded
// fullwidth, small commercial at, entities, double-
// percent).
const RTMP_AT_ALTS = [
  '@', '\uFF20', pctUtf8('\uFF20'), '%40',
  '\uFE6B', pctUtf8('\uFE6B'),
  '&#64;', '&#x40;', '&commat;', '%2540',
];
function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
function altsSource(alts) {
  return '(?:' + alts.map(escapeRegExp).join('|') + ')';
}
// Non-literal colon/@ alternatives, longest first so a
// double-percent form wins over any shorter overlap.
const RTMP_COLON_ALT_SET = new Set(
  RTMP_COLON_ALTS.slice(1).map((a) => a.toLowerCase()));
const RTMP_DELIM_ALT_RE = new RegExp(altsSource(
  [...RTMP_COLON_ALTS.slice(1), ...RTMP_AT_ALTS.slice(1)]
    .sort((a, b) => b.length - a.length)), 'gi');
function delimAltLengthAt(s, pos, alts) {
  for (const alt of [...alts].sort((a, b) => b.length - a.length)) {
    if (pos + alt.length <= s.length
      && s.slice(pos, pos + alt.length).toLowerCase()
        === alt.toLowerCase()) return alt.length;
  }
  return 1;
}
// First '@' (literal or alt) in a short chunk, or -1.
function firstAtIn(chunk) {
  let best = chunk.indexOf('@');
  RTMP_DELIM_ALT_RE.lastIndex = 0;
  let m;
  while ((m = RTMP_DELIM_ALT_RE.exec(chunk)) !== null) {
    if (best !== -1 && m.index >= best) break;
    if (!RTMP_COLON_ALT_SET.has(m[0].toLowerCase())) {
      best = m.index;
      break;
    }
  }
  return best;
}
// Last '@' (literal or alt) starting before `bound`:
// { pos, len } or null.
function lastAtBefore(s, bound) {
  let found = null;
  const lit = s.slice(0, bound).lastIndexOf('@');
  if (lit !== -1) found = { pos: lit, len: 1 };
  RTMP_DELIM_ALT_RE.lastIndex = 0;
  let m;
  while ((m = RTMP_DELIM_ALT_RE.exec(s)) !== null) {
    if (m.index >= bound) break;
    if (!RTMP_COLON_ALT_SET.has(m[0].toLowerCase())
      && (!found || m.index > found.pos)) {
      found = { pos: m.index, len: m[0].length };
    }
  }
  return found;
}
// Interleave unit: one literal whitespace/control/ZWSP
// character, or its percent / double-percent / HTML
// entity encoding. Runs of units may be any length
// (round 33: a >64-char tab run inside a partial scheme
// is held whole, up to the writer cap).
const RTMP_INTERLEAVE_UNIT_SOURCE =
  '(?:[\\s\\u0000-\\u001f\\u007f-\\u009f\\u200b-\\u200d\\u2060]'
  + '|%(?:0[0-9a-f]|1[0-9a-f]|20|7f|8[0-9a-f]|9[0-9a-f]'
  + '|e2%80%8[bcd]|e2%81%a0|ef%bb%bf|c2%a0|e1%9a%80'
  + '|e2%80%8[0-9a]|e2%80%a[89f]|e2%81%9f|e3%80%80)'
  + '|%25(?:0[0-9a-f]|1[0-9a-f]|20|7f|8[0-9a-f]|9[0-9a-f])'
  + '|&#(?:[0-9]|[12][0-9]|3[0-2]|12[7-9]|1[3-5][0-9]);'
  + '|&#x(?:[0-9a-f]|1[0-9a-f]|20|7f|8[0-9a-f]|9[0-9a-f]);'
  + '|&(?:Tab|NewLine|nbsp|ensp|emsp|thinsp|zwnj|zwj);)';
const RTMP_INTERLEAVE_SOURCE =
  '(?:' + RTMP_INTERLEAVE_UNIT_SOURCE + '*)';
const RTMP_SEPARATOR_SOURCE = altsSource(RTMP_SEPARATOR_ALTS);
const RTMP_SCHEME_LIKE_SOURCE =
  altsSource(RTMP_LETTER_ALTS.r) + RTMP_INTERLEAVE_SOURCE
  + altsSource(RTMP_LETTER_ALTS.t) + RTMP_INTERLEAVE_SOURCE
  + altsSource(RTMP_LETTER_ALTS.m) + RTMP_INTERLEAVE_SOURCE
  + altsSource(RTMP_LETTER_ALTS.p)
  + '(?:' + RTMP_INTERLEAVE_SOURCE
  + altsSource(RTMP_LETTER_ALTS.s) + ')?'
  + RTMP_INTERLEAVE_SOURCE
  + '(?:' + altsSource(RTMP_COLON_ALTS)
  + '(?:' + RTMP_INTERLEAVE_SOURCE + RTMP_SEPARATOR_SOURCE + ')*'
  + '|' + RTMP_SEPARATOR_SOURCE
  + '(?:' + RTMP_INTERLEAVE_SOURCE + RTMP_SEPARATOR_SOURCE + ')*)'
  + RTMP_INTERLEAVE_SOURCE;
function rtmpSchemeLikeRe() {
  return new RegExp(RTMP_SCHEME_LIKE_SOURCE, 'gi');
}
function isExactRtmpScheme(text) {
  return /^rtmps?:\/\/$/i.test(text);
}
function isNonSyntacticSchemeLike(text) {
  // Syntactic = ASCII letters + optional ASCII colon +
  // ASCII slashes only (rtmp:/, rtmp//, rtmp:). Anything
  // else (backslash, percent, entity, fullwidth,
  // interleave, lookalike) is a decoder form.
  return !/^rtmps?:?\/*$/i.test(text);
}

// Position index over one text so bearing/analysis
// queries for many scheme-like matches in one chunk stay
// O(log n) each instead of rescanning the chunk tail per
// match (glued healthy pseudo URLs were quadratic).
const RTMP_SPECIAL_RE =
  /[\/@:?#\]\\\s\u0000-\u001f\u007f-\u009f"'<>`]/g;
const RTMP_EXACT_SCHEME_RE = /rtmps?:\/\//gi;
function buildRtmpIndex(s) {
  const index = {
    slash: [], at: [], colon: [], query: [], close: [],
    delim: [], backslash: [], exactStarts: [],
    colonLen: new Map(), atLen: new Map(),
    nextNonDigit: null,
  };
  RTMP_SPECIAL_RE.lastIndex = 0;
  let m;
  while ((m = RTMP_SPECIAL_RE.exec(s)) !== null) {
    const ch = m[0];
    if (ch === '/') index.slash.push(m.index);
    else if (ch === '@') index.at.push(m.index);
    else if (ch === ':') index.colon.push(m.index);
    else if (ch === '?' || ch === '#') {
      // '#' inside an HTML entity is not a fragment start.
      const entityHash = ch === '#' && s[m.index - 1] === '&'
        && /^&#x?[0-9a-f]+;/i.test(s.slice(m.index - 1, m.index + 12));
      if (!entityHash) index.query.push(m.index);
    }
    else if (ch === ']') index.close.push(m.index);
    else if (ch === '\\') index.backslash.push(m.index);
    else index.delim.push(m.index);
  }
  // Round 34: alt colon/@ delimiter positions join the
  // same index (with their lengths), so every bearing /
  // analysis / split query sees encoded delimiters.
  RTMP_DELIM_ALT_RE.lastIndex = 0;
  while ((m = RTMP_DELIM_ALT_RE.exec(s)) !== null) {
    if (RTMP_COLON_ALT_SET.has(m[0].toLowerCase())) {
      index.colon.push(m.index);
      index.colonLen.set(m.index, m[0].length);
    } else {
      index.at.push(m.index);
      index.atLen.set(m.index, m[0].length);
    }
  }
  index.colon.sort((a, b) => a - b);
  index.at.sort((a, b) => a - b);
  RTMP_EXACT_SCHEME_RE.lastIndex = 0;
  while ((m = RTMP_EXACT_SCHEME_RE.exec(s)) !== null) {
    index.exactStarts.push(m.index);
  }
  return index;
}
// First '?'/'#' that is really query/fragment, not the '#'
// inside an HTML entity (&#47; &#114; &colon; has no '#').
function findRtmpQueryStart(s, from) {
  let i = from || 0;
  for (;;) {
    const q = s.slice(i).search(/[?#]/);
    if (q === -1) return -1;
    const at = i + q;
    if (s[at] === '#' && at > 0 && s[at - 1] === '&') {
      const ent = /^&#x?[0-9a-f]+;/i.exec(s.slice(at - 1, at + 12));
      if (ent) { i = at - 1 + ent[0].length; continue; }
    }
    return at;
  }
}
function firstPosAtLeast(arr, x) {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] < x) lo = mid + 1; else hi = mid;
  }
  return lo < arr.length ? arr[lo] : Infinity;
}
function lastPosBefore(arr, x) {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] < x) lo = mid + 1; else hi = mid;
  }
  return lo > 0 ? arr[lo - 1] : -Infinity;
}
function digitsRange(s, start, end, index) {
  if (end - start > 64 && index) {
    if (!index.nextNonDigit) {
      const arr = new Int32Array(s.length + 1);
      arr[s.length] = s.length;
      for (let i = s.length - 1; i >= 0; i--) {
        arr[i] = s[i] >= '0' && s[i] <= '9' ? arr[i + 1] : i;
      }
      index.nextNonDigit = arr;
    }
    return index.nextNonDigit[start] >= end;
  }
  for (let i = start; i < end; i++) {
    if (s[i] < '0' || s[i] > '9') return false;
  }
  return true;
}
// Authority s[e..authEnd) is a healthy host:port /
// [v6]:port form (colon is a port colon, not userinfo)?
function hostPortRange(s, e, authEnd, colon, index) {
  const colonLen = (pos) => (index && index.colonLen.get(pos))
    || delimAltLengthAt(s, pos, RTMP_COLON_ALTS);
  if (s[e] === '[') {
    const close = index
      ? firstPosAtLeast(index.close, e)
      : s.indexOf(']', e);
    if (close >= authEnd) return false;
    const after = close + 1;
    if (after === authEnd) return true;
    const portColon = index
      ? firstPosAtLeast(index.colon, after)
      : after;
    return portColon === after
      && digitsRange(
        s, after + colonLen(after), authEnd, index);
  }
  if (colon <= e || colon >= authEnd) return false;
  const second = index
    ? firstPosAtLeast(index.colon, colon + colonLen(colon))
    : Infinity;
  if (second < authEnd) return false;
  return digitsRange(s, colon + colonLen(colon), authEnd, index);
}
const SEPARATOR_BY_END_CHAR = new Map();
for (const alt of RTMP_SEPARATOR_ALTS) {
  const key = alt[alt.length - 1].toLowerCase();
  if (!SEPARATOR_BY_END_CHAR.has(key)) {
    SEPARATOR_BY_END_CHAR.set(key, []);
  }
  SEPARATOR_BY_END_CHAR.get(key).push(alt.toLowerCase());
}
// Does a path separator (any encoding) end right before
// `start`? A syntactic scheme-like form there is a path
// segment (host/rtmp/live/key@foo), not a target.
function prevIsSeparator(s, start) {
  if (start <= 0) return false;
  const prev = s[start - 1];
  if ('/\\\uFF0F\uFF3C\u2215\u2044\u29F5'.includes(prev)) {
    return true;
  }
  const alts = SEPARATOR_BY_END_CHAR.get(prev.toLowerCase());
  if (!alts) return false;
  for (const alt of alts) {
    if (alt.length > 1 && start >= alt.length
      && s.slice(start - alt.length, start).toLowerCase() === alt) {
      return true;
    }
  }
  return false;
}
// Token right after a scheme-like match carries a
// credential or query (user:pass@host, host?token=...)?
function schemeLikeTokenBearing(s, matchEnd, matchText, queryCounts, index) {
  const idx = index || buildRtmpIndex(s);
  const e = matchEnd;
  const chunkEnd = Math.min(
    firstPosAtLeast(idx.delim, e), s.length);
  const firstSlash = firstPosAtLeast(idx.slash, e);
  const authEnd = firstSlash < chunkEnd ? firstSlash : chunkEnd;
  if (queryCounts !== false
    && firstPosAtLeast(idx.query, e) < chunkEnd) return true;
  const at = firstPosAtLeast(idx.at, e);
  const hasAt = at < authEnd;
  const colon = firstPosAtLeast(idx.colon, e);
  const hasColon = colon < authEnd;
  const exact = isExactRtmpScheme(matchText);
  const syntactic = !exact && !isNonSyntacticSchemeLike(matchText);
  if (syntactic && prevIsSeparator(s, e - matchText.length)) {
    // Path segment: only a user:pass@ pair counts, so a
    // segment named rtmp with a key@foo after it, or a
    // username-only segment, stays exact.
    return hasAt && hasColon && colon < at;
  }
  // Exact / decoder form, or a syntactic form standing as
  // its own target (start, glue, prose): any credential
  // counts, including user@host and an incomplete
  // user:pass with no '@' yet (writer composite).
  return hasAt
    || (hasColon && !hostPortRange(s, e, authEnd, colon, idx));
}
// First scheme-like match in `s` at/after `from` that must
// be treated as an embedded scheme: an exact scheme, a
// non-syntactic form, or a syntactic form whose token
// bears a credential/query. Healthy host-like matches
// (rtmp/live, rtmp:1935/live) are skipped.
function embeddedSchemeLike(s, from, queryCounts, index) {
  const idx = index || buildRtmpIndex(s);
  const re = rtmpSchemeLikeRe();
  re.lastIndex = from || 0;
  let m;
  while ((m = re.exec(s)) !== null) {
    if (isExactRtmpScheme(m[0])
      || isNonSyntacticSchemeLike(m[0])
      || schemeLikeTokenBearing(
        s, m.index + m[0].length, m[0], queryCounts, idx)) {
      return m;
    }
  }
  return null;
}
// A scheme-like form nested before the first path slash /
// query / fragment of the authority (rtmp://rtmp://...,
// rtmp://xrtmp://..., rtmp://rtmp%3A%2F%2F...). Assembly
// through WHATWG (canonical/sanitize) destroys the
// embedded colon, so such values must bypass assembly and
// be redacted as raw text instead.
function nestedAuthorityScheme(raw) {
  const outer = /^rtmps?:\/\//i.exec(raw);
  if (!outer) return null;
  const rest = raw.slice(outer[0].length);
  const slashAt = rest.indexOf('/');
  const queryAt = findRtmpQueryStart(rest, 0);
  const boundary = slashAt === -1 ? queryAt
    : queryAt === -1 ? slashAt : Math.min(slashAt, queryAt);
  const m = embeddedSchemeLike(rest, 0, false);
  if (!m) return null;
  if (boundary !== -1 && m.index >= boundary) return null;
  return m;
}
// Outer authority credential scan (round 34): an '@'
// (literal or alt) or a non-host:port colon (literal or
// alt) in the authority of an exact-scheme value.
// altDelim marks an encoded delimiter, which WHATWG
// assembly cannot be trusted with. Null when the value
// has no exact outer scheme.
function outerAuthorityCredential(raw) {
  const outerM = /^rtmps?:\/\//i.exec(raw);
  if (!outerM) return null;
  const authStart = outerM[0].length;
  const slashAt = raw.indexOf('/', authStart);
  const queryAt = findRtmpQueryStart(raw, authStart);
  let authEnd = raw.length;
  if (slashAt !== -1) authEnd = Math.min(authEnd, slashAt);
  if (queryAt !== -1) authEnd = Math.min(authEnd, queryAt);
  const idx = buildRtmpIndex(raw);
  const at = firstPosAtLeast(idx.at, authStart);
  const colon = firstPosAtLeast(idx.colon, authStart);
  const credential = at < authEnd
    || (colon < authEnd
      && !hostPortRange(raw, authStart, authEnd, colon, idx));
  let altDelim = false;
  for (const pos of idx.atLen.keys()) {
    if (pos >= authStart && pos < authEnd) altDelim = true;
  }
  for (const pos of idx.colonLen.keys()) {
    if (pos >= authStart && pos < authEnd) altDelim = true;
  }
  return { credential, altDelim, authStart, authEnd };
}
function assertValidRtmpUrl(rtmpUrl) {
  const raw = String(rtmpUrl || '').trim();
  let url;
  try {
    url = new URL(raw);
  } catch (_) {
    throw new Error('RTMP URL tidak valid. Gunakan rtmp:// atau rtmps://');
  }
  if ((url.protocol !== 'rtmp:' && url.protocol !== 'rtmps:') || !url.hostname) {
    throw new Error('RTMP URL harus rtmp:// atau rtmps:// dengan host yang valid.');
  }
  if (url.username || url.password) {
    throw new Error('RTMP URL tidak boleh berisi username/password (user:pass@host). Masukkan stream key di kolom Stream key.');
  }
  // Round 34: a '#' inside a numeric entity (&#58;) is
  // not a fragment — WHATWG reports it as url.hash, which
  // rejected healthy embedded entity forms. Only a real
  // '?'/'#' (entity-aware scan) is query/fragment.
  if (findRtmpQueryStart(raw, 0) !== -1) {
    throw new Error('RTMP URL tidak boleh berisi query/fragment (?token=...). Masukkan stream key di kolom Stream key.');
  }
  // Round 34: encoded credential delimiters in the OUTER
  // authority (u2%3APASS%40h3, u2&#58;PASS&#64;h3) parse
  // as an opaque hostname, bypassing url.username. An
  // alt/literal '@', or a colon that is not a host:port
  // colon (alt-colon port h3%3A1935 stays healthy), is a
  // credential and is rejected like user:pass@host.
  {
    const outerCred = outerAuthorityCredential(raw);
    if (outerCred && outerCred.credential) {
      throw new Error('RTMP URL tidak boleh berisi username/password (user:pass@host). Masukkan stream key di kolom Stream key.');
    }
  }
  // Round 32/33: a nested scheme in authority position, or
  // an embedded scheme-like form carrying a credential/
  // query anywhere (path included), smuggles a second
  // endpoint's credential past the userinfo check above.
  // EVERY embedded match is checked: a healthy first
  // embedded URL (exact or pseudo) must not cover a second
  // credential-bearing one, whatever glue or case joins
  // them. Healthy embedded URLs in the path stay accepted.
  // The error never echoes the value.
  const outer = /^rtmps?:\/\//i.exec(raw);
  if (outer) {
    const rest = raw.slice(outer[0].length);
    const slashAt = rest.indexOf('/');
    const queryAt = findRtmpQueryStart(rest, 0);
    const restBoundary = slashAt === -1 ? queryAt
      : queryAt === -1 ? slashAt : Math.min(slashAt, queryAt);
    const boundary = restBoundary === -1
      ? Infinity : outer[0].length + restBoundary;
    const index = buildRtmpIndex(raw);
    const re = rtmpSchemeLikeRe();
    re.lastIndex = outer[0].length;
    let m;
    while ((m = re.exec(raw)) !== null) {
      const end = m.index + m[0].length;
      const nested = m.index < boundary
        && (isExactRtmpScheme(m[0])
          || isNonSyntacticSchemeLike(m[0])
          || schemeLikeTokenBearing(raw, end, m[0], false, index));
      if (nested
        || schemeLikeTokenBearing(raw, end, m[0], true, index)) {
        throw new Error('RTMP URL tidak boleh berisi URL RTMP bersarang atau kredensial di dalam URL. Masukkan stream key di kolom Stream key.');
      }
    }
  }
  return url;
}

// Strip credentials/query/fragment for display. Returns '' for values that
// do not parse as a URL at all, so a legacy garbage row can never leak
// whatever was typed into it.
function sanitizeRtmpUrl(rtmpUrl) {
  if (!rtmpUrl) return rtmpUrl;
  const raw = String(rtmpUrl).trim();
  // Round 32: nested authority scheme — WHATWG assembly
  // drops the embedded colon and leaks the password as
  // path text, so redact the raw value instead (query /
  // fragment cut, tab/newline stripped as WHATWG would).
  if (nestedAuthorityScheme(raw)) {
    const redacted = redactRtmpCredentials(raw)
      .replace(/[\t\r\n]/g, '');
    const cut = findRtmpQueryStart(redacted, 0);
    return cut === -1 ? redacted : redacted.slice(0, cut);
  }
  // Round 33: redact an embedded credential in the RAW
  // value before WHATWG assembly re-encodes it (space /
  // vtab / ZWSP interleaving becomes %20 / %0B / %e2%80%8b
  // in href, entity colon becomes a fragment) — assembly
  // must never be the step that hides a credential from
  // the redactor. Healthy embedded forms stay exact here
  // and are normalised by assembly as before.
  let preRedacted = redactEmbeddedRtmpSchemes(raw);
  // Round 34: an outer-authority credential with encoded
  // delimiters is an opaque hostname to WHATWG assembly
  // and would display whole; redact it raw first (the
  // ***@host placeholder is then dropped by assembly /
  // the entity manual path below). A healthy alt-colon
  // port is not a credential and stays exact.
  {
    const outerCred = outerAuthorityCredential(preRedacted);
    if (outerCred && outerCred.credential && outerCred.altDelim) {
      preRedacted = redactRtmpCredentials(preRedacted);
    }
  }
  // Round 34 minor: a numeric entity in a healthy value
  // (rtmp://host/live/rtmp&#58;//h3/live) was truncated
  // by WHATWG assembly at the entity '#' (display showed
  // .../rtmp&). Assemble manually instead: strip tab/
  // newline as WHATWG would, cut a REAL query/fragment,
  // drop outer userinfo (literal or alt '@'), keep the
  // rest byte-exact. Embedded credentials were already
  // redacted above; an outer alt credential likewise
  // arrives here as ***@host and its userinfo is dropped.
  if (/&#x?[0-9a-f]+;/i.test(preRedacted)) {
    const flat = preRedacted.replace(/[\t\r\n]/g, '');
    const outerM = /^(rtmps?:\/\/)/i.exec(flat);
    if (!outerM) return '';
    const authStart = outerM[0].length;
    const slashAt = flat.indexOf('/', authStart);
    const queryAt = findRtmpQueryStart(flat, authStart);
    let authEnd = flat.length;
    if (slashAt !== -1) authEnd = Math.min(authEnd, slashAt);
    if (queryAt !== -1) authEnd = Math.min(authEnd, queryAt);
    let authority = flat.slice(authStart, authEnd);
    const atInfo = lastAtBefore(authority, authority.length);
    if (atInfo) authority = authority.slice(atInfo.pos + atInfo.len);
    if (!authority || /\s/.test(authority)) return '';
    const tailEnd = queryAt === -1 ? flat.length : queryAt;
    const tail = slashAt === -1 || slashAt > tailEnd
      ? '' : flat.slice(slashAt, tailEnd);
    return redactEmbeddedRtmpSchemes(
      outerM[0].toLowerCase() + authority + tail);
  }
  let url;
  try {
    url = new URL(preRedacted);
  } catch (_) {
    return '';
  }
  if ((url.protocol !== 'rtmp:' && url.protocol !== 'rtmps:')
    || !url.hostname) {
    return '';
  }
  url.username = '';
  url.password = '';
  url.search = '';
  url.hash = '';
  // Round 31 note: a second scheme glued inside the path
  // (host/live/key)rtmp://user:pass@host2/live) parses as
  // path text, so stripping the outer userinfo left the
  // embedded credential in the display value. Redact any
  // embedded scheme's credentials; a healthy embedded URL
  // is preserved exactly.
  return redactEmbeddedRtmpSchemes(url.href);
}

// Redact RTMP credentials from free text (ffmpeg log lines echo the full
// target URL, including any userinfo/query a legacy row may carry).
// Round 28 minor: the old [^/@]+ stopped at the FIRST '@', so a raw
// '@' inside the password (user:p@ssw0rd@host) leaked everything
// after it.
// Round 29 minor: bounding the delimiter by the first slash
// after the first '@' still leaked a password combining '/'
// and '@' (user:pa/ss@x/y@host/live -> ***@x/y@host/live: the
// x/y password fragments stayed in logs, tail, the log
// endpoint and the canonical fallback), and a quote/'<'/space/
// control delimiter inside the password ended the token early
// (user:pa'ss@host -> ***'ss@host). Now:
//  - Invalid authority (a '/', '?', '#', backslash or token
//    delimiter before the first '@', i.e. the value cannot be
//    a parseable userinfo authority): the delimiter is the
//    LAST '@' before the LAST slash when at least two slashes
//    follow the first '@' (pa/ss@x/y@host/live -> ***@host/live
//    and pa/ss@host/live/key@x keeps its app/key@x), otherwise
//    the last '@' overall (pa/ss@x/y@host -> ***@host; an '@'
//    in the app segment is over-redacted, which is safe).
//  - Valid authority: delimiter is the last '@' in the
//    authority, so '@' in the path/key survives, and a healthy
//    host:port / [v6]:port authority is never touched.
//  - A credential-bearing or query-bearing token that ends at
//    a token delimiter (quote, '<', '>', backtick, whitespace,
//    control) is extended across the delimiter when a
//    following chunk carries the '@' delimiter (pa'ss@host,
//    pa ss@host, pa\tss@host, ?token=se'frag@x), looking
//    through a few fragment chunks (pa'ss"tt@host). A healthy
//    complete URL is never extended, so quoted healthy URLs
//    and following log text / e-mail addresses survive.
//  - Query/fragment credentials are blanked, including a '?'
//    or '#' inside the password itself (pa?ss@x/y@host/live
//    -> ***@host/live, not ***?*** with the host lost).
// Round 30 minor: the extension lookahead stopped after 4
// fragment chunks, so a many-word passphrase (or a query
// value) split by space/tab/newline/quote delimiters into
// more than 4 fragments leaked intact, in the log writer,
// tail, canonical fallback and across chunk splits (the
// holdback had the same 4-chunk cap). The fragment-count
// cap is gone: extension scans chunk by chunk until a chunk
// carrying the '@' delimiter is proven (or a new scheme /
// end of text proves there is none), however many fragments
// that takes. The scan stays linear: successful extensions
// partition the text, a failed scan caches its horizon so
// later tokens inside it fail fast instead of rescanning
// the tail (no quadratic blowup on many glued tokens), the
// token is analysed once (after the first extension the
// token is always still extendable), and an embedded second
// scheme after a complete first URL is a boundary whatever
// character glues it on. The streaming holdback keeps its
// byte cap (a longer held token is emitted redacted rather
// than buffering unboundedly); fragment count is uncapped.
const RTMP_DELIM_RE =
  /[\s\u0000-\u001f\u007f-\u009f"'<>`\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]/;
const RTMP_SCHEME_RE = /rtmps?:\/\//gi;

function isRtmpDelim(ch) { return RTMP_DELIM_RE.test(ch); }
function rtmpChunkEnd(text, i) {
  while (i < text.length && !isRtmpDelim(text[i])) i++;
  return i;
}
function rtmpDelimEnd(text, i) {
  while (i < text.length && isRtmpDelim(text[i])) i++;
  return i;
}

// Analyse the part after the scheme, s[e..ce) (token may
// already include extension delimiters/chunks).
// extendedDelim is the offset of the first extension
// delimiter inside the token, or -1. Position-index
// lookups only: analysing many glued tokens in one chunk
// must not rescan the chunk tail per token.
function analyzeRtmpRange(s, e, ce, extendedDelim, index) {
  const idx = index || buildRtmpIndex(s);
  const bounded = (pos) => (pos < ce ? pos : -1);
  const firstSlashAbs = bounded(firstPosAtLeast(idx.slash, e));
  const firstAtAbs = bounded(firstPosAtLeast(idx.at, e));
  const queryAbs = bounded(firstPosAtLeast(idx.query, e));
  const lastSlashAbs = lastPosBefore(idx.slash, ce) >= e
    ? lastPosBefore(idx.slash, ce) : -1;
  const authEnd = firstSlashAbs === -1 ? ce : firstSlashAbs;
  const colonAbs = firstPosAtLeast(idx.colon, e);
  const hostPort = hostPortRange(s, e, authEnd, colonAbs, idx);
  const credential = (firstAtAbs !== -1 && firstAtAbs < authEnd)
    || (colonAbs < authEnd && !hostPort);
  const rel = (pos) => (pos === -1 ? -1 : pos - e);
  const firstSlash = rel(firstSlashAbs);
  const firstAt = rel(firstAtAbs);
  const queryIdx = rel(queryAbs);
  const invalid = firstAt !== -1
    && (credential || extendedDelim !== -1)
    && ((firstSlash !== -1 && firstSlash < firstAt)
      || (queryIdx !== -1 && queryIdx < firstAt)
      || (extendedDelim !== -1 && extendedDelim < firstAt)
      || firstPosAtLeast(idx.backslash, e) < firstAtAbs
      // '@' between slashes (pa@ss/tt@host/live) or after an
      // extension delimiter (pa@ss'tt@x/y@host/live): the
      // earlier host/app-looking fragments may be password,
      // so the real delimiter may be the later '@'. A query
      // extension (?token=se'frag@x) does not invalidate the
      // credential delimiter already established.
      || (firstSlashAbs !== -1 && lastSlashAbs > firstSlashAbs
        && firstPosAtLeast(idx.at, firstSlashAbs + 1) < lastSlashAbs)
      || (extendedDelim !== -1 && extendedDelim > firstAt
        && !(queryIdx !== -1 && queryIdx < extendedDelim)
        && firstPosAtLeast(idx.at, e + extendedDelim + 1) < ce));
  return {
    firstSlash, firstAt, hostPort, credential,
    queryIdx, invalid,
  };
}
function analyzeRtmpToken(token, extendedDelim) {
  const a = analyzeRtmpRange(
    token, 0, token.length, extendedDelim, null);
  a.authority = a.firstSlash === -1
    ? token : token.slice(0, a.firstSlash);
  return a;
}

// Could a following delimiter+chunk still be password/query
// continuation? Only for credential-bearing, invalid, or
// query-bearing tokens, and for a bare authority with no path
// yet (username fragment: user'name@host). A healthy URL with
// a path and no query is complete: never extend it.
function rtmpShouldExtendAnalysis(a) {
  if (a.invalid) return true;
  if (a.credential) {
    if (a.firstAt === -1) return true;
    if (a.firstSlash === -1) return true;
    if (a.firstSlash < a.firstAt) return true;
    return a.queryIdx !== -1 && a.queryIdx > a.firstSlash;
  }
  if (a.firstSlash === -1) return true;
  return a.queryIdx !== -1;
}
function makeScanCtx() {
  return {
    failFrom: [Infinity, Infinity], failUntil: [0, 0],
    extMemo: new Map(),
  };
}

// Look ahead from a delimiter run for a chunk carrying '@'.
// Intermediate fragment chunks are consumed too, however
// many there are (round 30: no fragment-count cap, so a
// many-word passphrase / query value cannot leak past an
// arbitrary bound); the scan stops only when a chunk
// carrying the '@' delimiter is proven, a new scheme chunk
// starts, or the text ends. Returns the end offset to
// consume, or -1. Linear: each chunk is examined once per
// scan, successful extensions partition the text, a failed
// scan records its horizon in ctx (keyed by whether an
// '@'-starting chunk would have counted), and every
// visited fragment position is memoised in ctx so a later
// composite token whose extension crosses the same
// fragments (round 33 writer holdback evaluates every
// candidate) reuses the result instead of rescanning.
function rtmpExtensionEnd(text, pos, allowAtStart, ctx, index) {
  const slot = allowAtStart ? 1 : 0;
  const memoKey = (p) => p * 2 + slot;
  if (ctx && ctx.extMemo.has(memoKey(pos))) {
    return ctx.extMemo.get(memoKey(pos));
  }
  if (ctx && pos >= ctx.failFrom[slot] && pos < ctx.failUntil[slot]) {
    return -1;
  }
  const visited = [];
  const finish = (result) => {
    if (ctx) {
      for (const p of visited) ctx.extMemo.set(memoKey(p), result);
      ctx.extMemo.set(memoKey(pos), result);
    }
    return result;
  };
  const fail = (horizon, atStartOnly) => {
    if (ctx) {
      const slots = atStartOnly ? [slot] : [0, 1];
      for (const sl of slots) {
        if (horizon > ctx.failUntil[sl]) {
          ctx.failFrom[sl] = Math.min(ctx.failFrom[sl], pos);
          ctx.failUntil[sl] = horizon;
        }
      }
    }
    return finish(-1);
  };
  let p = pos;
  for (;;) {
    if (ctx && p !== pos && ctx.extMemo.has(memoKey(p))) {
      return finish(ctx.extMemo.get(memoKey(p)));
    }
    visited.push(p);
    const dEnd = rtmpDelimEnd(text, p);
    if (dEnd === p) return fail(p, false);
    if (dEnd >= text.length) return fail(text.length, false);
    const cEnd = index
      ? Math.min(firstPosAtLeast(index.delim, dEnd), text.length)
      : rtmpChunkEnd(text, dEnd);
    const chunk = text.slice(dEnd, cEnd);
    if (/^rtmps?:\/\//i.test(chunk)) return fail(dEnd, false);
    const at = firstAtIn(chunk);
    if (at !== -1) {
      const sep = chunk.indexOf('://');
      if (sep !== -1 && sep < at) return fail(dEnd, false);
      // '@' starting the chunk only continues a token that is
      // already credential/query-bearing (pa'@host); a healthy
      // host followed by '@mention' is not userinfo.
      if (at === 0 && !allowAtStart) return fail(dEnd, true);
      return finish(cEnd);
    }
    p = cEnd;
    if (p >= text.length) return fail(text.length, false);
  }
}

// Scan one RTMP token starting at schemeStart. Returns the
// consumed end (including extensions / a blanked fragment
// chunk), the token range after the scheme, and where the
// first extension delimiter sits inside it.
function scanRtmpToken(text, schemeStart, schemeEnd, ctx, index) {
  const idx = index || buildRtmpIndex(text);
  // A second scheme glued on after a complete first URL
  // (host/live/key,rtmp://user:pass@host2/live, and equally
  // with ; | ) ] } ( [ { = : . / or no separator at all) is
  // a separate URL, not password content; after an incomplete
  // credential it is password content and stays in the token
  // (and is redacted with it). Complete = a path slash exists
  // and the authority is healthy or its '@' delimiter sits
  // inside the authority.
  // Linear even with many URLs glued into one non-space run:
  // every lookup is a position-index binary search, never a
  // rescan of the run per glued token.
  const firstSlash = firstPosAtLeast(idx.slash, schemeEnd);
  if (firstSlash < text.length) {
    const at = firstPosAtLeast(idx.at, schemeEnd);
    const colon = firstPosAtLeast(idx.colon, schemeEnd);
    const hostPort = hostPortRange(
      text, schemeEnd, firstSlash, colon, idx);
    const credential = at < firstSlash
      || (colon < firstSlash && !hostPort);
    if (!credential || at < firstSlash) {
      const mIndex = firstPosAtLeast(idx.exactStarts, schemeEnd);
      // Round 32: the embedded scheme may also sit in
      // authority position, before the first path slash
      // (rtmp://rtmp://user:pass@host2/live, xrtmp/)rtmp
      // glue): the authority slice is then the healthy-
      // looking "rtmp:"/"xrtmp:" and the old firstSlash <
      // m.index requirement left the whole token intact.
      // Split there too, unless the prefix shows the
      // scheme is password content: a ':' before an '@'
      // in the prefix (user:pa@ssrtmp://x@host — splitting
      // would leak the ss fragment), or a '?'/'#' before
      // it (query/fragment content, blanked whole as
      // before). A username-only prefix (user@rtmp://
      // pass@host) splits safely: both sides redact.
      const atInPrefix = firstPosAtLeast(idx.at, schemeEnd);
      const passwordPrefix = atInPrefix < mIndex
        && firstPosAtLeast(idx.colon, schemeEnd) < atInPrefix;
      const inAuthority = mIndex < firstSlash
        && firstPosAtLeast(idx.query, schemeEnd) >= mIndex
        && !passwordPrefix;
      if (mIndex < text.length
        && (firstSlash < mIndex || inAuthority)) {
        const glued = firstPosAtLeast(idx.delim, schemeEnd)
          >= mIndex;
        if (glued) {
          return {
            end: mIndex, tokenStart: schemeEnd,
            tokenEnd: mIndex, extendedDelim: -1,
          };
        }
      }
    }
  }
  let pos = Math.min(
    firstPosAtLeast(idx.delim, schemeEnd), text.length);
  let extendedDelim = -1;
  if (pos < text.length && isRtmpDelim(text[pos])) {
    const a0 = analyzeRtmpRange(text, schemeEnd, pos, -1, idx);
    if (rtmpShouldExtendAnalysis(a0)) {
      // '@' starting a fragment chunk counts only for an
      // already credential/query-bearing token. After the
      // first extension the token is always still extendable
      // (invalid, or credential+query), so the growing token
      // is never re-analysed per fragment — a many-word
      // passphrase stays linear, not quadratic.
      let allowAtStart = a0.credential || a0.queryIdx !== -1
        || a0.invalid;
      while (pos < text.length && isRtmpDelim(text[pos])) {
        const extEnd = rtmpExtensionEnd(
          text, pos, allowAtStart, ctx, idx);
        if (extEnd === -1) break;
        if (extendedDelim === -1) extendedDelim = pos - schemeEnd;
        pos = extEnd;
        allowAtStart = true;
      }
    }
  }
  // No '@' ever arrived but a quote/control delimiter joins a
  // fragment chunk to a credential/query token (user:pa'ss,
  // ?token=se'frag): that fragment is password/query content,
  // blank it too. A delimiter run longer than one character
  // (closing quote + '>', quote + space) is surrounding
  // markup/prose, not a joiner, and is preserved.
  let tokenEnd = pos;
  if (pos < text.length && isRtmpDelim(text[pos])
    && rtmpDelimEnd(text, pos) === pos + 1
    && !/\s/.test(text[pos])) {
    const a = analyzeRtmpRange(
      text, schemeEnd, pos, extendedDelim, idx);
    const fragmentBearing = (a.credential && a.firstAt === -1)
      || a.queryIdx !== -1;
    if (fragmentBearing) {
      const cEnd = Math.min(
        firstPosAtLeast(idx.delim, pos + 1), text.length);
      if (cEnd > pos + 1
        && !/^rtmps?:\/\//i.test(text.slice(pos + 1, pos + 9))) {
        pos = cEnd;
      }
    }
  }
  return {
    end: pos, tokenStart: schemeEnd, tokenEnd, extendedDelim,
  };
}
function blankRtmpQuery(s) {
  const q = findRtmpQueryStart(s, 0);
  if (q === -1) return s;
  // Trailing sentence punctuation is prose, not query value.
  // Manual backward scan: a $-anchored regex over a long
  // punctuation tail can backtrack quadratically.
  let end = s.length;
  while (end > q + 1 && ',.;:!?)]}'.includes(s[end - 1])) end--;
  return s.slice(0, q + 1) + '***' + s.slice(end);
}

function redactRtmpToken(scheme, token, extendedDelim) {
  const a = analyzeRtmpToken(token, extendedDelim);
  // Healthy authority, no extension: preserve exactly except
  // query/fragment credentials. Healthy authority extended
  // only for a query fragment: blank the query, keep the rest.
  if (!a.credential && extendedDelim === -1) {
    return scheme + blankRtmpQuery(token);
  }
  if (!a.credential && a.queryIdx !== -1
    && a.queryIdx < extendedDelim) {
    return scheme + blankRtmpQuery(token);
  }
  if (a.firstAt === -1) {
    // user:pass with no delimiter at all (garbage legacy):
    // blank the authority, keep a path/query shape.
    if (a.queryIdx !== -1
      && (a.firstSlash === -1 || a.queryIdx < a.firstSlash)) {
      return scheme + '***' + blankRtmpQuery(token.slice(a.queryIdx));
    }
    if (a.firstSlash !== -1) {
      return scheme + '***' + blankRtmpQuery(token.slice(a.firstSlash));
    }
    return scheme + '***';
  }
  // Round 34: the delimiter '@' may be encoded; blank
  // through its full alt form, keep the host after it.
  let delimInfo;
  if (!a.invalid) {
    const bound = a.firstSlash === -1 ? token.length : a.firstSlash;
    delimInfo = lastAtBefore(token, bound);
  } else {
    const lastSlash = token.lastIndexOf('/');
    let slashesAfterAt = 0;
    for (let k = a.firstAt; k < token.length; k++) {
      if (token[k] === '/') slashesAfterAt++;
    }
    if (lastSlash !== -1 && slashesAfterAt >= 2) {
      delimInfo = lastAtBefore(token, lastSlash)
        || lastAtBefore(token, token.length);
    } else {
      delimInfo = lastAtBefore(token, token.length);
    }
  }
  const delimEnd = delimInfo ? delimInfo.pos + delimInfo.len : 0;
  return scheme + '***@' + blankRtmpQuery(token.slice(delimEnd));
}

function redactRtmpCredentials(text) {
  const s = String(text === undefined || text === null ? '' : text);
  let out = '';
  let i = 0;
  const ctx = makeScanCtx();
  const index = buildRtmpIndex(s);
  RTMP_SCHEME_RE.lastIndex = 0;
  let m;
  while ((m = RTMP_SCHEME_RE.exec(s)) !== null) {
    if (m.index < i) continue;
    const schemeEnd = m.index + m[0].length;
    const scan = scanRtmpToken(s, m.index, schemeEnd, ctx, index);
    out += s.slice(i, m.index)
      + redactRtmpToken(m[0],
        s.slice(scan.tokenStart, scan.tokenEnd),
        scan.extendedDelim);
    i = scan.end;
    RTMP_SCHEME_RE.lastIndex = i;
  }
  out += s.slice(i);
  // Round 32/33: scheme-like forms the syntactic pass
  // cannot see (percent/entity/double-percent/fullwidth/
  // backslash/interleaved/slash variants, see the grammar
  // table at the top) still display the credential as
  // path/prose
  // text. Redact a credential/query-bearing token after
  // such a form; a healthy token (host rtmp, rtmp:1935,
  // prose rtmp: guide) is preserved byte-exact. Exact
  // schemes were handled above and are skipped here.
  const re = rtmpSchemeLikeRe();
  let result = '';
  let cursor = 0;
  const ctx2 = makeScanCtx();
  const index2 = buildRtmpIndex(out);
  while ((m = re.exec(out)) !== null) {
    if (m.index < cursor || isExactRtmpScheme(m[0])) continue;
    const schemeEnd = m.index + m[0].length;
    if (!schemeLikeTokenBearing(out, schemeEnd, m[0], true, index2)) continue;
    const scan = scanRtmpToken(out, m.index, schemeEnd, ctx2, index2);
    result += out.slice(cursor, m.index)
      + redactRtmpToken(m[0],
        out.slice(scan.tokenStart, scan.tokenEnd),
        scan.extendedDelim);
    cursor = scan.end;
    re.lastIndex = cursor;
  }
  return result + out.slice(cursor);
}

// Redact credentials of a scheme embedded after the first
// one (glued inside a path: host/live/key)rtmp://user:pass@
// host2/live). The outer value is left byte-exact — main
// query/fragment exactness for canonical forms is unchanged
// — only the embedded token onward is redacted, so a
// healthy embedded URL survives and differing embedded
// passwords merely equate (over-block, never leak).
function redactEmbeddedRtmpSchemes(s) {
  // Round 32: scheme-like embedded forms count too
  // (percent/fullwidth/backslash/tab/slash variants in a
  // canonical/sanitized path displayed user:pass as path
  // text); healthy host-like matches (rtmp/live) and a
  // healthy pseudo form in the main query stay exact.
  const m = embeddedSchemeLike(s, 1, false);
  if (!m) return s;
  return s.slice(0, m.index)
    + redactRtmpCredentials(s.slice(m.index));
}

// Length of the suffix of `text` a streaming log writer must
// hold back: an RTMP token (or partial scheme) that reaches
// the end of the pending text may still grow a credential
// continuation in the next chunk, whatever delimiter the
// split falls on (quote, space, control, backslash, query,
// fragment, slash, '@'). A complete healthy/valid token
// followed by a delimiter is safe to emit. Bounded by cap
// (16K in the writer): a longer token/partial is emitted
// redacted as-is rather than buffering unboundedly — the
// accepted cap sisa, snapshot included.
// Round 31 minor: a partial scheme at the end of a chunk
// was only held when the character before it was in a narrow
// set, so a second scheme glued on with ) ] } & + ~ * ! \ :
// . / a control character, or a plain letter (xRTM) was
// emitted and the next chunk leaked the password. The
// partial scheme suffix is held whatever precedes it.
// Round 33: the old partial regex only looked at the last
// 64 chars, so a long interleave run (r + 100 tabs, rtmp +
// 100 tabs + %3, tabs between every letter) fell out of the
// window and the password leaked whole. The partial suffix
// is now recognised by a table-driven scanner over the
// last cap chars: the longest suffix that is a prefix of
// the scheme-like grammar (letters / colon / separators in
// any encoding, interleave runs of any length, partial
// percent/entity units at the very end). Linear: candidate
// starts are r/%/& positions in the window, each parse
// consumes its interleave/separator runs once and fails
// fast on a slot mismatch, and runs are not rescanned by
// earlier candidates (they fail on the slot before the
// run). The partial suffix is held even when a token hold
// exceeds the cap, so emitting an over-cap token redacted
// as-is cannot also emit the partial scheme that would let
// the next chunk's credential through unrecognised.
const RTMP_INTERLEAVE_UNIT_RE =
  new RegExp('^(?:' + RTMP_INTERLEAVE_UNIT_SOURCE + ')', 'i');
const RTMP_INTERLEAVE_CHAR_RE =
  /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200d\u2060]/;
const RTMP_INTERLEAVE_TEMPLATES = (() => {
  const out = [];
  const codes = [];
  for (let c = 0; c <= 32; c++) codes.push(c);
  for (let c = 127; c <= 159; c++) codes.push(c);
  for (const c of codes) {
    const hex = c.toString(16).padStart(2, '0');
    out.push('%' + hex, '%25' + hex,
      '&#' + c + ';', '&#x' + c.toString(16) + ';');
  }
  out.push(
    '%e2%80%8b', '%e2%80%8c', '%e2%80%8d', '%e2%81%a0',
    '%ef%bb%bf', '%c2%a0', '%e1%9a%80', '%e2%80%a8',
    '%e2%80%a9', '%e2%80%af', '%e2%81%9f', '%e3%80%80',
    '&Tab;', '&NewLine;', '&nbsp;', '&ensp;', '&emsp;',
    '&thinsp;', '&zwnj;', '&zwj;');
  for (let c = 0x80; c <= 0x8a; c++) {
    out.push('%e2%80%' + c.toString(16));
  }
  return out.map((t) => t.toLowerCase());
})();
// Remaining text s[pos..] is a proper prefix of an
// interleave unit (split inside %20 / &#32; / &Tab;)?
function partialInterleaveToEnd(s, pos) {
  const rem = s.length - pos;
  if (rem <= 0 || rem >= 10) return false;
  const tail = s.slice(pos).toLowerCase();
  return RTMP_INTERLEAVE_TEMPLATES.some(
    (t) => t.length > rem && t.startsWith(tail));
}
function consumeInterleave(s, pos) {
  let p = pos;
  while (p < s.length) {
    if (RTMP_INTERLEAVE_CHAR_RE.test(s[p])) { p++; continue; }
    if (s[p] !== '%' && s[p] !== '&') break;
    const m = RTMP_INTERLEAVE_UNIT_RE.exec(s.slice(p, p + 16));
    if (!m) break;
    p += m[0].length;
  }
  return p;
}
// Match one grammar slot at pos: full alternative length,
// 'partial' when the text ends inside an alternative, or
// null on mismatch.
function matchSchemeSlot(s, pos, alts) {
  for (const alt of alts) {
    if (pos + alt.length <= s.length
      && s.slice(pos, pos + alt.length).toLowerCase()
        === alt.toLowerCase()) {
      return alt.length;
    }
  }
  const rem = s.length - pos;
  if (rem > 0 && rem < 13) {
    const tail = s.slice(pos).toLowerCase();
    if (alts.some((alt) => alt.length > rem
      && alt.toLowerCase().startsWith(tail))) {
      return 'partial';
    }
  }
  return null;
}
function parseSchemeSepLoop(s, pos) {
  let p = pos;
  for (;;) {
    p = consumeInterleave(s, p);
    if (p >= s.length || partialInterleaveToEnd(s, p)) return true;
    const sep = matchSchemeSlot(s, p, RTMP_SEPARATOR_ALTS);
    if (sep === 'partial') return true;
    if (sep === null) return false;
    p += sep;
  }
}
function parseSchemeSepPart(s, pos) {
  const colon = matchSchemeSlot(s, pos, RTMP_COLON_ALTS);
  if (colon === 'partial') return true;
  if (colon !== null) return parseSchemeSepLoop(s, pos + colon);
  const sep = matchSchemeSlot(s, pos, RTMP_SEPARATOR_ALTS);
  if (sep === 'partial') return true;
  if (sep !== null) return parseSchemeSepLoop(s, pos + sep);
  return false;
}
// Is s[start..] a prefix of the scheme-like grammar
// (possibly a complete scheme + trailing interleave)?
function isSchemeLikePrefix(s, start) {
  let pos = start;
  for (const letter of ['r', 't', 'm', 'p']) {
    const m = matchSchemeSlot(s, pos, RTMP_LETTER_ALTS[letter]);
    if (m === 'partial') return true;
    if (m === null) return false;
    pos = consumeInterleave(s, pos + m);
    if (pos >= s.length || partialInterleaveToEnd(s, pos)) {
      return true;
    }
  }
  const sAlt = matchSchemeSlot(s, pos, RTMP_LETTER_ALTS.s);
  if (sAlt === 'partial') return true;
  if (sAlt !== null) {
    pos = consumeInterleave(s, pos + sAlt);
    if (pos >= s.length || partialInterleaveToEnd(s, pos)) {
      return true;
    }
    return parseSchemeSepPart(s, pos);
  }
  return parseSchemeSepPart(s, pos);
}
function partialSchemeLikeSuffixLength(s, cap) {
  const from = Math.max(0, s.length - cap);
  for (let i = from; i < s.length; i++) {
    const ch = s[i];
    if (ch === 'r' || ch === 'R' || ch === '\uFF52'
      || ch === '\uFF32' || ch === '%' || ch === '&') {
      if (isSchemeLikePrefix(s, i)) return s.length - i;
    }
  }
  return 0;
}

function rtmpTokenHoldLength(s, schemeStart, schemeEnd, limit, ctx, index) {
  const scan = scanRtmpToken(s, schemeStart, schemeEnd, ctx, index);
  let holdFrom = -1;
  if (scan.end >= s.length) {
    holdFrom = schemeStart;
  } else if (rtmpShouldExtendAnalysis(analyzeRtmpRange(
    s, schemeEnd, scan.tokenEnd, scan.extendedDelim, index))) {
    // Delimiter run to the end, or delimiter+fragment
    // chunks reaching the end however many fragments
    // there are (round 30: no 4-chunk cap, a many-word
    // passphrase split across chunks must be held whole):
    // the next chunk may still supply the '@'.
    if (rtmpDelimEnd(s, scan.end) >= s.length) {
      holdFrom = schemeStart;
    } else {
      let p = scan.end;
      let chunks = 0;
      let incomplete = true;
      while (p < s.length) {
        const dEnd = rtmpDelimEnd(s, p);
        if (dEnd === p) { incomplete = false; break; }
        if (dEnd >= s.length) break;
        const cEnd = Math.min(
          firstPosAtLeast(index.delim, dEnd), s.length);
        const chunk = s.slice(dEnd, cEnd);
        if (!chunk || firstAtIn(chunk) !== -1
          || /^rtmps?:\/\//i.test(chunk)) {
          incomplete = false; break;
        }
        chunks++;
        p = cEnd;
      }
      if (incomplete && chunks > 0) holdFrom = schemeStart;
    }
  }
  return holdFrom !== -1 && s.length - holdFrom <= limit
    ? s.length - holdFrom : 0;
}

function rtmpHoldbackLength(text, cap) {
  const limit = cap || 16384;
  const s = String(text || '');
  let hold = partialSchemeLikeSuffixLength(s, limit);
  // Round 33: EVERY scheme-like candidate token in the cap
  // window is evaluated, earliest first, not only the last
  // exact / last scheme-like one. A composite token (pseudo
  // credential + a healthy rtmp/ fragment segment, then a
  // continuation in the next chunk: user:live rtmp/live +
  // ss@host) was split by holding only the last segment —
  // the emitted prefix redacted the first fragment and the
  // held segment recombined with the continuation into
  // rtmp/livess@host, leaking the password. The earliest
  // still-open token holds the whole composite; a complete
  // healthy token before it is closed and emits exact. A
  // syntactic form right after a path separator
  // (host/rtmp/live) is a path segment, not a target,
  // unless its token already bears a credential/query.
  // Linear: one position index, one shared extension memo,
  // candidates before the cap window cannot be held anyway.
  const index = buildRtmpIndex(s);
  const ctx = makeScanCtx();
  const from = Math.max(0, s.length - limit);
  const re = rtmpSchemeLikeRe();
  let m;
  while ((m = re.exec(s)) !== null) {
    if (m.index < from) continue;
    const schemeEnd = m.index + m[0].length;
    if (!isExactRtmpScheme(m[0])
      && !isNonSyntacticSchemeLike(m[0])
      && prevIsSeparator(s, m.index)
      && !schemeLikeTokenBearing(s, schemeEnd, m[0], true, index)) {
      continue;
    }
    const tokenHold = rtmpTokenHoldLength(
      s, m.index, schemeEnd, limit, ctx, index);
    if (tokenHold > 0) {
      hold = Math.max(hold, tokenHold);
      break;
    }
  }
  return hold;
}
// Round 26/27: ONE canonical form for "same RTMP endpoint"
// checks (stop-failed mark gate, scheduler busy gate,
// schedule conflict check). The old norm only trimmed
// trailing slashes, so respellings of one endpoint slipped
// past every gate and double-pushed one stream key.
// Canonicalised (proven same endpoint on the wire):
// scheme + host case, ONE trailing root dot on a DNS host,
// the scheme's default port (1935 rtmp / 443 rtmps; a
// non-default port stays distinct), IPv6 spelling (URL
// normalises it), trailing path slashes, userinfo (round
// 27 mayor: ffmpeg drops legacy user:pass@ entirely —
// app/tcUrl/publish on the wire are byte-identical to the
// clean URL, so keeping it let a clean twin double-push;
// dropping it also means a canonical form can never leak
// the credential into a log/UI), and numeric IPv4 forms
// (round 27 mayor: inet_aton spellings 127.1, 0x7f000001,
// 2130706433, 0177.0.0.1 and the IPv4-mapped IPv6
// [::ffff:127.0.0.1] all connect to 127.0.0.1).
// Kept EXACT (not proven same, never equate): path case,
// percent-encoding, internal slashes, dot segments
// (round 27 minor: WHATWG resolves ./live2 and
// live/../live2 to /live2, but ffmpeg sends app="./live2"
// / "live/.." — a different app, so the RAW path is kept,
// never url.pathname), query/fragment (legacy; new saves
// reject them), invalid numeric hosts (08.0.0.1,
// 256.0.0.1, 127.0.0.1. with a root dot — resolver
// behaviour is not deterministic, so no DNS guessing and
// no equating them with a real address), IPv6 zone ids
// (URL rejects them; exact fallback), ::1 vs 127.0.0.1
// (different families, a server may listen on one only),
// and the stream key itself (compared separately,
// case-exact). Whitespace/control anywhere inside the
// trimmed value (round 27 minor: WHATWG silently strips
// tabs/newlines, ffmpeg fails to resolve the host) and
// unparseable / non-RTMP legacy values fall back to the
// exact trimmed string, so only byte-identical garbage
// equates and a healthy respelling is never blocked by
// an invalid marked URL. Canonicalising a canonical form
// is a no-op (the scheduler passes its canonical URL
// into the mark gate, which canonicalises again).

// One inet_aton numeric part: 0x hex, leading-0 octal,
// plain decimal. "08"/"09" are NOT valid octal and some
// resolvers read them as decimal, others fail — return
// null (not deterministic, never equate). BigInt so a
// huge token cannot wrap into a real address.
function numericIpPart(part) {
  if (/^0[xX][0-9a-fA-F]+$/.test(part)) {
    return BigInt('0x' + part.slice(2));
  }
  if (/^0[0-7]*$/.test(part)) return BigInt('0o' + (part || '0'));
  if (/^[1-9][0-9]*$/.test(part)) return BigInt(part);
  return null;
}

// inet_aton a[.b[.c[.d]]] -> dotted quad, or null when the
// host is not a valid numeric form. Ranges: a.b.c.d each
// <=255; a.b.c: c<=65535; a.b: b<=16777215; a: <=2^32-1.
function numericIpv4(host) {
  const parts = host.split('.');
  if (parts.length > 4) return null;
  const values = parts.map(numericIpPart);
  if (values.some((v) => v === null)) return null;
  const lastMax = [4294967295n, 16777215n, 65535n, 255n][parts.length - 1];
  if (values.slice(0, -1).some((v) => v > 255n)
    || values[values.length - 1] > lastMax) return null;
  let addr = values[values.length - 1];
  values.slice(0, -1).forEach((v, i) => {
    addr += v << BigInt(24 - 8 * i);
  });
  return [24, 16, 8, 0].map(
    (shift) => String((addr >> BigInt(shift)) & 255n)).join('.');
}

// Host looks like a numeric-IP attempt (every label a
// 0x/digit token, one optional root dot): such a host is
// never root-dot-stripped into a real address —
// 127.0.0.1. is not proven to be 127.0.0.1.
function numericLookingHost(host) {
  const bare = host.endsWith('.') ? host.slice(0, -1) : host;
  return bare.split('.').every(
    (label) => /^(0[xX][0-9a-fA-F]+|[0-9]+)$/.test(label));
}

function canonicalHost(hostname) {
  const host = hostname.toLowerCase();
  if (host.startsWith('[')) {
    // WHATWG already compressed/lowercased the IPv6 form.
    // Expand only to spot the IPv4-mapped prefix
    // ::ffff:a.b.c.d (any spelling) — that IS the IPv4
    // address. ::1 and friends stay bracketed IPv6.
    const inner = host.slice(1, -1);
    const [left, right] = inner.split('::');
    const head = left ? left.split(':') : [];
    const tail = right ? right.split(':') : [];
    const groups = inner.includes('::')
      ? [...head, ...Array(8 - head.length - tail.length).fill('0'),
        ...tail]
      : head;
    if (groups.length === 8
      && groups.slice(0, 5).every((g) => parseInt(g, 16) === 0)
      && parseInt(groups[5], 16) === 0xffff) {
      const hi = parseInt(groups[6], 16);
      const lo = parseInt(groups[7], 16);
      return [hi >> 8, hi & 255, lo >> 8, lo & 255].join('.');
    }
    return host;
  }
  const numeric = numericIpv4(host);
  if (numeric) return numeric;
  if (numericLookingHost(host)) return host;
  // Empty label (host.., .host, ho..st) is not a DNS name
  // ffmpeg can resolve; keep exact so canonicalising is
  // idempotent and never equates it with the clean name.
  if (host.startsWith('.') || host.includes('..')) return host;
  // DNS name: one trailing root dot is the same name.
  return host.endsWith('.') ? host.slice(0, -1) : host;
}

function canonicalRtmpUrl(rtmpUrl) {
  const raw = String(rtmpUrl || '').trim();
  if (!raw) return '';
  // Interior whitespace/control or a backslash: WHATWG
  // would silently rewrite it, ffmpeg would not push the
  // rewritten target. Exact only.
  // Fallbacks are redacted: a garbage legacy value may
  // still carry userinfo/query credentials, and a
  // canonical form must never leak them into a log/UI.
  // Redaction only ever equates invalid values with each
  // other (over-block), never with a clean target.
  if (/[\s\u0000-\u001f\u007f\\]/.test(raw)) {
    return redactRtmpCredentials(raw);
  }
  let url;
  try { url = new URL(raw); } catch (_) {
    return redactRtmpCredentials(raw.replace(/\/+$/, ''));
  }
  const scheme = url.protocol.replace(/:$/, '').toLowerCase();
  if ((scheme !== 'rtmp' && scheme !== 'rtmps') || !url.hostname) {
    return redactRtmpCredentials(raw.replace(/\/+$/, ''));
  }
  // Round 32: nested authority scheme — assembly below
  // drops the embedded colon (rtmp//user:pass@...) and
  // leaks. Redact the raw value instead; only the outer
  // scheme/authority prefix is lowercased (as assembly
  // would), the embedded part stays exact, differing
  // embedded passwords equate (over-block, never leak),
  // and canonicalising the result is a no-op.
  if (nestedAuthorityScheme(raw)) {
    const redacted = redactRtmpCredentials(
      raw.replace(/\/+$/, ''));
    const outer = /^rtmps?:\/\//i.exec(redacted);
    const embedded = outer
      ? embeddedSchemeLike(redacted, outer[0].length, false)
      : null;
    if (!embedded) {
      return outer
        ? outer[0].toLowerCase() + redacted.slice(outer[0].length)
        : redacted;
    }
    return redacted.slice(0, embedded.index).toLowerCase()
      + redacted.slice(embedded.index);
  }
  // Round 34: encoded credential delimiters in the outer
  // authority parse as an opaque hostname and assembly
  // would lowercase/leak the password (u2%3apass%40h3).
  // Redact the raw value instead (differing embedded
  // passwords equate, over-block, never leak); the
  // resulting ***@host placeholder canonicalises to
  // itself below, so canonicalising is idempotent. A
  // healthy alt-colon port (h3%3A1935) assembles as
  // before.
  {
    const outerCred = outerAuthorityCredential(raw);
    // Only when WHATWG sees no userinfo at all is the
    // authority opaque; a literal '@' userinfo containing
    // %40 in the password is dropped by assembly as
    // before and still equates with the clean twin.
    if (outerCred && outerCred.credential && outerCred.altDelim
      && !url.username && !url.password) {
      return redactRtmpCredentials(raw.replace(/\/+$/, ''))
        .replace(/^rtmps?:\/\//i, (m) => m.toLowerCase());
    }
  }
  const host = canonicalHost(url.hostname);
  const defaultPort = scheme === 'rtmp' ? '1935' : '443';
  const port = url.port && url.port !== defaultPort
    ? ':' + url.port : '';
  // RAW path + query/fragment, never url.pathname: dot
  // segments and percent spellings reach ffmpeg as typed.
  // Userinfo is dropped (see header). The authority part
  // of the match is only skipped over, never trusted.
  const rest = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]*/.exec(raw);
  const tail = rest ? raw.slice(rest[0].length) : '';
  const cut = findRtmpQueryStart(tail, 0);
  const rawPath = cut === -1 ? tail : tail.slice(0, cut);
  const rawSuffix = cut === -1 ? '' : tail.slice(cut);
  const path = rawPath.replace(/\/+$/, '');
  // Round 31 note: raw path exactness kept a second scheme
  // glued inside the path (key)rtmp://user:pass@host2/live)
  // credential and all in the canonical form, which must
  // never leak. Redact the embedded scheme onward only;
  // the main path/query stay exact.
  // Round 34: a redacted ***@host authority (the canonical
  // form of an encoded-delimiter credential above, or a
  // legacy invalid-authority fallback) stays as-is instead
  // of assembly dropping the placeholder, so canonical
  // forms are idempotent and never equate with the clean
  // twin by accident.
  const authorityRaw = rest
    ? raw.slice(raw.indexOf('://') + 3, rest[0].length) : '';
  if (authorityRaw.startsWith('***@')) {
    return redactEmbeddedRtmpSchemes(
      scheme + '://' + authorityRaw + path + rawSuffix);
  }
  return redactEmbeddedRtmpSchemes(
    scheme + '://' + host + port + path + rawSuffix);
}

// Same push target? a/b: { url, key, keyUnknown }. keyUnknown
// means a stored enc:v1: key that no longer decrypts (secret
// rotated/corrupt): its real value is unknowable, so against a
// present key on the same canonical URL it is NOT proven
// different and must gate as same (round 26 minor). An empty
// known key is proven different from a present/unknown key
// (encryptSecret never wraps ''), and two empty keys keep the
// old no-conflict semantics.
function sameRtmpTarget(a, b) {
  if (!a || !b) return false;
  if (canonicalRtmpUrl(a.url) !== canonicalRtmpUrl(b.url)) {
    return false;
  }
  const keyA = a.key ? String(a.key) : null;
  const keyB = b.key ? String(b.key) : null;
  if (keyA && keyB) return keyA === keyB;
  if ((a.keyUnknown && (keyB || b.keyUnknown))
    || (b.keyUnknown && (keyA || a.keyUnknown))) return true;
  return false;
}

module.exports = {
  assertValidRtmpUrl, sanitizeRtmpUrl, redactRtmpCredentials,
  canonicalRtmpUrl, sameRtmpTarget, rtmpHoldbackLength,
  rtmpSchemeLikeRe, RTMP_SCHEME_LIKE_SOURCE, isExactRtmpScheme,
  isNonSyntacticSchemeLike, schemeLikeTokenBearing,
  RTMP_SEPARATOR_SOURCE, RTMP_SEPARATOR_ALTS, RTMP_AT_ALTS,
  buildRtmpIndex,
  findRtmpQueryStart,
  partialSchemeLikeSuffixLength,
};
