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
// rtmps/xrtmp/)rtmp glue variants) parsed as host "rtmp"
// with path "//user:pass@host2/live", so assertValid
// accepted it, canonical/sanitize assembly dropped the
// embedded colon (rtmp//user:pass@...) and leaked the
// password, and redact treated the healthy-looking
// authority "rtmp:" as host:port and left the token
// intact. A scheme-LIKE form is therefore recognised
// everywhere, not only the syntactic rtmps?:// :
// percent-encoded (rtmp%3A%2F%2F), fullwidth
// (rtmp：／／, incl. its percent-encoded UTF-8), backslash
// (rtmp:\\), tab/newline-interleaved (WHATWG strips those,
// turning rtmp\t:// into a real nested scheme), and
// slash-count variants (rtmp:/, rtmp//, rtmp///, rtmp:).
// Only a credential/query-bearing scheme-like token is
// redacted/rejected when the form is syntactic-looking, so
// a healthy host literally named "rtmp" (rtmp://rtmp/live,
// rtmp://rtmp:1935/live) and healthy embedded URLs stay
// byte-exact; a non-syntactic separator in authority
// position is never a legitimate host, so nested forms
// are rejected on save and redacted in legacy values.
const RTMP_SCHEME_LIKE_SOURCE =
  '(?:[rR\\uFF52\\uFF32]|%ef%bd%92|%ef%bc%b2)[\\t\\r\\n]*'
  + '(?:[tT\\uFF54\\uFF34]|%ef%bd%94|%ef%bc%b4)[\\t\\r\\n]*'
  + '(?:[mM\\uFF4D\\uFF2D]|%ef%bd%8d|%ef%bc%ad)[\\t\\r\\n]*'
  + '(?:[pP\\uFF50\\uFF30]|%ef%bd%90|%ef%bc%b0)'
  + '(?:[\\t\\r\\n]*(?:[sS\\uFF53\\uFF33]|%ef%bd%93|%ef%bc%b3))?'
  + '(?:[\\t\\r\\n]*(?:[:\\uFF1A]|%3[aA]|%ef%bc%9a)'
  + '(?:[\\t\\r\\n]*(?:[/\\\\\\uFF0F]|%2[fF]|%ef%bc%8f))*'
  + '|(?:[\\t\\r\\n]*(?:[/\\\\\\uFF0F]|%2[fF]|%ef%bc%8f))+)';
function rtmpSchemeLikeRe() {
  return new RegExp(RTMP_SCHEME_LIKE_SOURCE, 'gi');
}
function isExactRtmpScheme(text) {
  return /^rtmps?:\/\/$/i.test(text);
}
function isNonSyntacticSchemeLike(text) {
  return /[%\\\t\r\n\uFF21-\uFF5A]/.test(text);
}
// Token right after a scheme-like match carries a
// credential or query (user:pass@host, host?token=...)?
function schemeLikeTokenBearing(s, matchEnd, matchText, queryCounts) {
  const token = s.slice(matchEnd, rtmpChunkEnd(s, matchEnd));
  const a = analyzeRtmpToken(token, -1);
  if (queryCounts !== false && a.queryIdx !== -1) return true;
  if (isExactRtmpScheme(matchText)
    || isNonSyntacticSchemeLike(matchText)) {
    return a.credential;
  }
  // Syntactic slash/colon variant (rtmp/, rtmp//, rtmp:):
  // only a user:pass@ pair counts, so a path segment
  // named rtmp with a key@foo after it stays exact.
  const at = a.authority.indexOf('@');
  return at !== -1 && a.authority.slice(0, at).includes(':');
}
// First scheme-like match in `s` at/after `from` that must
// be treated as an embedded scheme: an exact scheme, a
// non-syntactic form, or a syntactic form whose token
// bears a credential/query. Healthy host-like matches
// (rtmp/live, rtmp:1935/live) are skipped.
function embeddedSchemeLike(s, from, queryCounts) {
  const re = rtmpSchemeLikeRe();
  re.lastIndex = from || 0;
  let m;
  while ((m = re.exec(s)) !== null) {
    if (isExactRtmpScheme(m[0])
      || isNonSyntacticSchemeLike(m[0])
      || schemeLikeTokenBearing(
        s, m.index + m[0].length, m[0], queryCounts)) {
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
  const boundary = rest.search(/[/?#]/);
  const m = embeddedSchemeLike(rest, 0, false);
  if (!m) return null;
  if (boundary !== -1 && m.index >= boundary) return null;
  return m;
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
  if (url.search || url.hash) {
    throw new Error('RTMP URL tidak boleh berisi query/fragment (?token=...). Masukkan stream key di kolom Stream key.');
  }
  // Round 32: a nested scheme in authority position, or an
  // embedded scheme-like form carrying a credential/query
  // anywhere (path included), smuggles a second endpoint's
  // credential past the userinfo check above. A healthy
  // embedded URL in the path stays accepted.
  const outer = /^rtmps?:\/\//i.exec(raw);
  const embedded = outer
    ? embeddedSchemeLike(raw, outer[0].length) : null;
  if (embedded && (nestedAuthorityScheme(raw)
    || schemeLikeTokenBearing(
      raw, embedded.index + embedded[0].length, embedded[0]))) {
    throw new Error('RTMP URL tidak boleh berisi URL RTMP bersarang atau kredensial di dalam URL. Masukkan stream key di kolom Stream key.');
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
    const cut = redacted.search(/[?#]/);
    return cut === -1 ? redacted : redacted.slice(0, cut);
  }
  let url;
  try {
    url = new URL(raw);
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

// Analyse the part after "rtmp://" (token may already include
// extension delimiters/chunks). extendedDelim is the offset of
// the first extension delimiter inside the token, or -1.
function analyzeRtmpToken(token, extendedDelim) {
  const firstSlash = token.indexOf('/');
  const firstAt = token.indexOf('@');
  const authority = firstSlash === -1 ? token : token.slice(0, firstSlash);
  const hostPort = /^\[[^\]]*\](:\d*)?$/.test(authority)
    || /^[^:@]+:\d*$/.test(authority);
  const credential = authority.includes('@')
    || (authority.includes(':') && !hostPort);
  const queryIdx = token.search(/[?#]/);
  const lastSlash = token.lastIndexOf('/');
  const invalid = firstAt !== -1 && (credential || extendedDelim !== -1)
    && ((firstSlash !== -1 && firstSlash < firstAt)
      || (queryIdx !== -1 && queryIdx < firstAt)
      || (extendedDelim !== -1 && extendedDelim < firstAt)
      || token.slice(0, firstAt).includes('\\')
      // '@' between slashes (pa@ss/tt@host/live) or after an
      // extension delimiter (pa@ss'tt@x/y@host/live): the
      // earlier host/app-looking fragments may be password,
      // so the real delimiter may be the later '@'. A query
      // extension (?token=se'frag@x) does not invalidate the
      // credential delimiter already established.
      || (firstSlash !== -1 && lastSlash > firstSlash
        && token.slice(firstSlash + 1, lastSlash).includes('@'))
      || (extendedDelim !== -1 && extendedDelim > firstAt
        && !(queryIdx !== -1 && queryIdx < extendedDelim)
        && token.slice(extendedDelim + 1).includes('@')));
  return {
    firstSlash, firstAt, authority, hostPort, credential,
    queryIdx, invalid,
  };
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
function rtmpShouldExtend(token, extendedDelim) {
  return rtmpShouldExtendAnalysis(
    analyzeRtmpToken(token, extendedDelim));
}

// Look ahead from a delimiter run for a chunk carrying '@'.
// Intermediate fragment chunks are consumed too, however
// many there are (round 30: no fragment-count cap, so a
// many-word passphrase / query value cannot leak past an
// arbitrary bound); the scan stops only when a chunk
// carrying the '@' delimiter is proven, a new scheme chunk
// starts, or the text ends. Returns the end offset to
// consume, or -1. Linear: each chunk is examined once per
// scan, successful extensions partition the text, and a
// failed scan records its horizon in ctx (keyed by whether
// an '@'-starting chunk would have counted) so a later
// token starting inside the proven no-'@' region fails
// fast instead of rescanning the tail — many glued
// incomplete tokens over a long prose tail stay linear,
// not quadratic.
function rtmpExtensionEnd(text, pos, allowAtStart, ctx) {
  const slot = allowAtStart ? 1 : 0;
  if (ctx && pos >= ctx.failFrom[slot] && pos < ctx.failUntil[slot]) {
    return -1;
  }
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
    return -1;
  };
  let p = pos;
  for (;;) {
    const dEnd = rtmpDelimEnd(text, p);
    if (dEnd === p) return fail(p, false);
    if (dEnd >= text.length) return fail(text.length, false);
    const cEnd = rtmpChunkEnd(text, dEnd);
    const chunk = text.slice(dEnd, cEnd);
    if (/^rtmps?:\/\//i.test(chunk)) return fail(dEnd, false);
    const at = chunk.indexOf('@');
    if (at !== -1) {
      const sep = chunk.indexOf('://');
      if (sep !== -1 && sep < at) return fail(dEnd, false);
      // '@' starting the chunk only continues a token that is
      // already credential/query-bearing (pa'@host); a healthy
      // host followed by '@mention' is not userinfo.
      if (at === 0 && !allowAtStart) return fail(dEnd, true);
      return cEnd;
    }
    p = cEnd;
    if (p >= text.length) return fail(text.length, false);
  }
}

// Scan one RTMP token starting at schemeStart. Returns the
// consumed end (including extensions / a blanked fragment
// chunk), the token text after the scheme, and where the
// first extension delimiter sits inside it.
function scanRtmpToken(text, schemeStart, schemeEnd, ctx) {
  // A second scheme glued on after a complete first URL
  // (host/live/key,rtmp://user:pass@host2/live, and equally
  // with ; | ) ] } ( [ { = : . / or no separator at all) is
  // a separate URL, not password content; after an incomplete
  // credential it is password content and stays in the token
  // (and is redacted with it). Complete = a path slash exists
  // and the authority is healthy or its '@' delimiter sits
  // inside the authority.
  // Linear even with many URLs glued into one non-space run:
  // the chunk end is only scanned when no embedded scheme
  // splits the token first (scanning the whole run per glued
  // token would be quadratic), the authority slice is bounded
  // by the first slash, and the delimiter check over the
  // prefix partitions the run between successive tokens.
  const firstSlash = text.indexOf('/', schemeEnd);
  if (firstSlash !== -1) {
    const authority = text.slice(schemeEnd, firstSlash);
    const hostPort = /^\[[^\]]*\](:\d*)?$/.test(authority)
      || /^[^:@]+:\d*$/.test(authority);
    const credential = authority.includes('@')
      || (authority.includes(':') && !hostPort);
    if (!credential || authority.includes('@')) {
      const embedded = /rtmps?:\/\//gi;
      embedded.lastIndex = schemeEnd;
      const m = embedded.exec(text);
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
      const prefix = m ? text.slice(schemeEnd, m.index) : '';
      const atInPrefix = prefix.indexOf('@');
      const passwordPrefix = atInPrefix !== -1
        && prefix.slice(0, atInPrefix).includes(':');
      const inAuthority = m && m.index < firstSlash
        && !/[?#]/.test(prefix) && !passwordPrefix;
      if (m && m.index >= schemeEnd
        && (firstSlash < m.index || inAuthority)) {
        let glued = true;
        for (let k = schemeEnd; k < m.index; k++) {
          if (isRtmpDelim(text[k])) { glued = false; break; }
        }
        if (glued) {
          return {
            end: m.index,
            token: text.slice(schemeEnd, m.index),
            extendedDelim: -1,
          };
        }
      }
    }
  }
  let pos = rtmpChunkEnd(text, schemeEnd);
  let extendedDelim = -1;
  if (pos < text.length && isRtmpDelim(text[pos])) {
    const a0 = analyzeRtmpToken(text.slice(schemeEnd, pos), -1);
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
        const extEnd = rtmpExtensionEnd(text, pos, allowAtStart, ctx);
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
    const token = text.slice(schemeEnd, pos);
    const a = analyzeRtmpToken(token, extendedDelim);
    const fragmentBearing = (a.credential && a.firstAt === -1)
      || a.queryIdx !== -1;
    if (fragmentBearing) {
      const cEnd = rtmpChunkEnd(text, pos + 1);
      const chunk = text.slice(pos + 1, cEnd);
      if (chunk && !/^rtmps?:\/\//i.test(chunk)) pos = cEnd;
    }
  }
  return {
    end: pos,
    token: text.slice(schemeEnd, tokenEnd),
    extendedDelim,
  };
}

function blankRtmpQuery(s) {
  const q = s.search(/[?#]/);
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
  let delim;
  if (!a.invalid) {
    const bound = a.firstSlash === -1 ? token.length : a.firstSlash;
    delim = token.slice(0, bound).lastIndexOf('@');
  } else {
    const lastSlash = token.lastIndexOf('/');
    let slashesAfterAt = 0;
    for (let k = a.firstAt; k < token.length; k++) {
      if (token[k] === '/') slashesAfterAt++;
    }
    if (lastSlash !== -1 && slashesAfterAt >= 2) {
      delim = token.slice(0, lastSlash).lastIndexOf('@');
      if (delim === -1) delim = token.lastIndexOf('@');
    } else {
      delim = token.lastIndexOf('@');
    }
  }
  return scheme + '***@' + blankRtmpQuery(token.slice(delim + 1));
}

function redactRtmpCredentials(text) {
  const s = String(text === undefined || text === null ? '' : text);
  let out = '';
  let i = 0;
  const ctx = {
    failFrom: [Infinity, Infinity], failUntil: [0, 0],
  };
  RTMP_SCHEME_RE.lastIndex = 0;
  let m;
  while ((m = RTMP_SCHEME_RE.exec(s)) !== null) {
    if (m.index < i) continue;
    const schemeEnd = m.index + m[0].length;
    const scan = scanRtmpToken(s, m.index, schemeEnd, ctx);
    out += s.slice(i, m.index)
      + redactRtmpToken(m[0], scan.token, scan.extendedDelim);
    i = scan.end;
    RTMP_SCHEME_RE.lastIndex = i;
  }
  out += s.slice(i);
  // Round 32: scheme-like forms the syntactic pass cannot
  // see (rtmp%3A%2F%2Fuser:pass@host, rtmp：／／...,
  // rtmp:\\..., rtmp\t://..., rtmp:/, rtmp//, rtmp///,
  // rtmp:) still display the credential as path/prose
  // text. Redact a credential/query-bearing token after
  // such a form; a healthy token (host rtmp, rtmp:1935,
  // prose rtmp: guide) is preserved byte-exact. Exact
  // schemes were handled above and are skipped here.
  const re = rtmpSchemeLikeRe();
  let result = '';
  let cursor = 0;
  const ctx2 = {
    failFrom: [Infinity, Infinity], failUntil: [0, 0],
  };
  while ((m = re.exec(out)) !== null) {
    if (m.index < cursor || isExactRtmpScheme(m[0])) continue;
    const schemeEnd = m.index + m[0].length;
    if (!schemeLikeTokenBearing(out, schemeEnd, m[0])) continue;
    const scan = scanRtmpToken(out, m.index, schemeEnd, ctx2);
    result += out.slice(cursor, m.index)
      + redactRtmpToken(m[0], scan.token, scan.extendedDelim);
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
// followed by a delimiter is safe to emit. Bounded by cap:
// a longer token is emitted redacted as-is rather than
// buffering unboundedly.
// Round 31 minor: a partial scheme at the end of a chunk
// was only held when the character before it was in a narrow
// set (start, whitespace, quote, <>, `, ([{, ,;|=), so a
// second scheme glued on with ) ] } & + ~ * ! \ : . / a
// control character, or a plain letter (xRTM) was emitted
// and the next chunk (P://user:pass@host) leaked the
// password intact through the writer. Now the partial
// scheme suffix is held whatever precedes it: the longest
// proper prefix of rtmp:// / rtmps:// (any case, incl. the
// colon and first slash) ending the text is held, at most
// 7 chars, so prose is never held beyond that ('for' holds
// its 'r', a trailing 'rtm' word is over-held until the
// next chunk or end-of-stream flush — safe). Only the last
// 7 chars are examined, so the check is O(1) on any prose
// length. The partial suffix is held even when the token
// hold exceeds the cap: emitting an over-cap token redacted
// as-is must not also emit the partial scheme that would
// let the next chunk's credential through unrecognised.
function rtmpTokenHoldLength(s, schemeStart, schemeEnd, limit) {
  const scan = scanRtmpToken(s, schemeStart, schemeEnd, {
    failFrom: [Infinity, Infinity], failUntil: [0, 0],
  });
  let holdFrom = -1;
  if (scan.end >= s.length) {
    holdFrom = schemeStart;
  } else if (rtmpShouldExtend(scan.token, scan.extendedDelim)) {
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
        const cEnd = rtmpChunkEnd(s, dEnd);
        const chunk = s.slice(dEnd, cEnd);
        if (!chunk || chunk.includes('@')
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
  const partial = /(rtmps:\/|rtmp:\/|rtmps:|rtmp:|rtmps|rtmp|rtm|rt|r)$/i
    .exec(s.slice(-7));
  let hold = partial ? partial[1].length : 0;
  // Round 32: a partial scheme-LIKE suffix is held too
  // (rtmp%, rtmp%3, rtmp%3a%2, rtmp:, rtmp/, rtmp：／,
  // rtmp%ef%bc%9, tab/fullwidth-letter prefixes), bounded
  // to the last 64 chars, and even past the token cap, so
  // a split pseudo scheme cannot emit its first half and
  // leak the credential in the next chunk.
  const encPartial = (last) => '%(?:e(?:f(?:%(?:b(?:c(?:%(?:'
    + last + ')?)?)?)?)?)?)?';
  const colonPartial = '(?:[:\uFF1A]|%3[aA]?|' + encPartial('9[aA]?')
    + '|%)';
  const slashPartial = '(?:[/\\\\\uFF0F]|%2[fF]?|'
    + encPartial('8[fF]?') + '|%)';
  const encLetterPartial = '%(?:e(?:f(?:%(?:b(?:[cd]'
    + '(?:%(?:[0-9a-f][0-9a-f]?)?)?)?)?)?)?)?';
  const letterPartial = (cls) => '(?:[' + cls + ']|'
    + encLetterPartial + ')';
  const partialLike = new RegExp(
    '(?:' + letterPartial('rR\uFF52\uFF32')
    + '(?:[\\t\\r\\n]*' + letterPartial('tT\uFF54\uFF34')
    + '(?:[\\t\\r\\n]*' + letterPartial('mM\uFF4D\uFF2D')
    + '(?:[\\t\\r\\n]*' + letterPartial('pP\uFF50\uFF30')
    + '(?:[\\t\\r\\n]*' + letterPartial('sS\uFF53\uFF33')
    + ')?)?)?)?)[\\t\\r\\n]*'
    + '(?:[\\t\\r\\n]*' + colonPartial
    + '(?:[\\t\\r\\n]*' + slashPartial + ')*[\\t\\r\\n]*'
    + '|(?:[\\t\\r\\n]*' + slashPartial + ')+[\\t\\r\\n]*)?$',
    'i').exec(s.slice(-64));
  if (partialLike) hold = Math.max(hold, partialLike[0].length);
  RTMP_SCHEME_RE.lastIndex = 0;
  let m;
  let last = null;
  while ((m = RTMP_SCHEME_RE.exec(s)) !== null) last = m;
  if (last) {
    hold = Math.max(hold, rtmpTokenHoldLength(
      s, last.index, last.index + last[0].length, limit));
  }
  // Round 32: an unterminated scheme-like token is held
  // on the same terms as a real one. A syntactic form
  // right after a path slash (host/rtmp/live done) is a
  // path segment, not a target, unless its token already
  // bears a credential/query.
  const likeRe = rtmpSchemeLikeRe();
  let lastLike = null;
  while ((m = likeRe.exec(s)) !== null) {
    if (!isExactRtmpScheme(m[0])) lastLike = m;
  }
  if (lastLike) {
    const schemeEnd = lastLike.index + lastLike[0].length;
    if (isNonSyntacticSchemeLike(lastLike[0])
      || schemeLikeTokenBearing(s, schemeEnd, lastLike[0])
      || s[lastLike.index - 1] !== '/') {
      hold = Math.max(hold, rtmpTokenHoldLength(
        s, lastLike.index, schemeEnd, limit));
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
  const cut = tail.search(/[?#]/);
  const rawPath = cut === -1 ? tail : tail.slice(0, cut);
  const rawSuffix = cut === -1 ? '' : tail.slice(cut);
  const path = rawPath.replace(/\/+$/, '');
  // Round 31 note: raw path exactness kept a second scheme
  // glued inside the path (key)rtmp://user:pass@host2/live)
  // credential and all in the canonical form, which must
  // never leak. Redact the embedded scheme onward only;
  // the main path/query stay exact.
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
};
