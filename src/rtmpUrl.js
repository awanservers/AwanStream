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

function assertValidRtmpUrl(rtmpUrl) {
  let url;
  try {
    url = new URL(String(rtmpUrl || '').trim());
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
  return url;
}

// Strip credentials/query/fragment for display. Returns '' for values that
// do not parse as a URL at all, so a legacy garbage row can never leak
// whatever was typed into it.
function sanitizeRtmpUrl(rtmpUrl) {
  if (!rtmpUrl) return rtmpUrl;
  let url;
  try {
    url = new URL(String(rtmpUrl).trim());
  } catch (_) {
    return '';
  }
  url.username = '';
  url.password = '';
  url.search = '';
  url.hash = '';
  return url.href;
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
function rtmpShouldExtend(token, extendedDelim) {
  const a = analyzeRtmpToken(token, extendedDelim);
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

// Look ahead from a delimiter run for a chunk carrying '@'.
// Intermediate fragment chunks (pa'ss"tt@host) are consumed
// too, bounded so log prose after a garbage URL is not
// swallowed whole. Returns the end offset to consume, or -1.
function rtmpExtensionEnd(text, pos, token) {
  const a = analyzeRtmpToken(token, -1);
  let p = pos;
  for (let iter = 0; iter < 4; iter++) {
    const dEnd = rtmpDelimEnd(text, p);
    if (dEnd === p || dEnd >= text.length) return -1;
    const cEnd = rtmpChunkEnd(text, dEnd);
    const chunk = text.slice(dEnd, cEnd);
    if (!chunk || /^rtmps?:\/\//i.test(chunk)) return -1;
    const at = chunk.indexOf('@');
    if (at !== -1) {
      if (chunk.slice(0, at).includes('://')) return -1;
      // '@' starting the chunk only continues a token that is
      // already credential/query-bearing (pa'@host); a healthy
      // host followed by '@mention' is not userinfo.
      if (at === 0 && !a.credential && a.queryIdx === -1
        && !a.invalid) return -1;
      return cEnd;
    }
    if (cEnd - pos > 16384) return -1;
    p = cEnd;
    if (p >= text.length) return -1;
  }
  return -1;
}

// Scan one RTMP token starting at schemeStart. Returns the
// consumed end (including extensions / a blanked fragment
// chunk), the token text after the scheme, and where the
// first extension delimiter sits inside it.
function scanRtmpToken(text, schemeStart, schemeEnd) {
  let pos = rtmpChunkEnd(text, schemeEnd);
  // A second scheme glued on by punctuation after a complete
  // first URL (host/live/key,rtmp://user:pass@host2/live) is
  // a separate URL, not password content; after an incomplete
  // credential it is password content and stays in the token.
  const core = text.slice(schemeEnd, pos);
  const embedded = /rtmps?:\/\//gi;
  let m;
  while ((m = embedded.exec(core)) !== null) {
    if (m.index === 0) continue;
    const prefix = core.slice(0, m.index);
    if (!/[,;|)\]}]$/.test(prefix)) continue;
    const bare = prefix.slice(0, -1);
    const pa = analyzeRtmpToken(bare, -1);
    const complete = pa.firstSlash !== -1
      && (!pa.credential
        || (pa.firstAt !== -1 && pa.firstAt < pa.firstSlash));
    if (complete) {
      return {
        end: schemeEnd + m.index, token: prefix, extendedDelim: -1,
      };
    }
  }
  let extendedDelim = -1;
  while (pos < text.length && isRtmpDelim(text[pos])) {
    const token = text.slice(schemeEnd, pos);
    if (!rtmpShouldExtend(token, extendedDelim)) break;
    const extEnd = rtmpExtensionEnd(text, pos, token);
    if (extEnd === -1) break;
    if (extendedDelim === -1) extendedDelim = pos - schemeEnd;
    pos = extEnd;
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
  const suffix = /[,.;:!?)\]}]+$/.exec(s.slice(q + 1));
  return s.slice(0, q + 1) + '***' + (suffix ? suffix[0] : '');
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
    const slashesAfterAt = token.slice(a.firstAt).split('/').length - 1;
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
  RTMP_SCHEME_RE.lastIndex = 0;
  let m;
  while ((m = RTMP_SCHEME_RE.exec(s)) !== null) {
    if (m.index < i) continue;
    const schemeEnd = m.index + m[0].length;
    const scan = scanRtmpToken(s, m.index, schemeEnd);
    out += s.slice(i, m.index)
      + redactRtmpToken(m[0], scan.token, scan.extendedDelim);
    i = scan.end;
    RTMP_SCHEME_RE.lastIndex = i;
  }
  return out + s.slice(i);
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
function rtmpHoldbackLength(text, cap) {
  const limit = cap || 16384;
  const s = String(text || '');
  const partial = /(?:^|[\s"'<>`([{,;|=])(r|rt|rtm|rtmp|rtmps|rtmp:|rtmps:|rtmp:\/|rtmps:\/)$/i
    .exec(s);
  let hold = partial ? partial[1].length : 0;
  RTMP_SCHEME_RE.lastIndex = 0;
  let m;
  let last = null;
  while ((m = RTMP_SCHEME_RE.exec(s)) !== null) last = m;
  if (last) {
    const schemeEnd = last.index + last[0].length;
    const scan = scanRtmpToken(s, last.index, schemeEnd);
    let holdFrom = -1;
    if (scan.end >= s.length) {
      holdFrom = last.index;
    } else if (rtmpShouldExtend(scan.token, scan.extendedDelim)) {
      const rest = s.slice(scan.end);
      // Delimiter run to the end, or delimiter+fragment chunks
      // (within the extension lookahead) reaching the end:
      // the next chunk may still supply the '@'.
      if (/^[\s\u0000-\u001f\u007f-\u009f"'<>`]+$/.test(rest)) {
        holdFrom = last.index;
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
          if (chunks > 4) { incomplete = false; break; }
          p = cEnd;
        }
        if (incomplete && chunks > 0) holdFrom = last.index;
      }
    }
    if (holdFrom !== -1) hold = Math.max(hold, s.length - holdFrom);
  }
  return hold > limit ? 0 : hold;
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
  return scheme + '://' + host + port + path + rawSuffix;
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
};
