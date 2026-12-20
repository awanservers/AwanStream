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
// after it. The userinfo delimiter is the LAST '@' before the path
// slash (URL authority rules) — greedy within the authority, never
// across the slash, so an '@' in the path/key segment survives.
// A raw '/' inside the password (user:pa/ss@host, an unparseable
// legacy fallback) puts the delimiter after a slash: an authority
// carrying a non-port ':' (or any '@') is credential-bearing, and
// its delimiter is the last '@' before the first slash that
// follows an '@' — that still stops at the host, before the real
// path. A healthy host:port authority (numeric port, no '@') is
// never touched, percent-encoded credentials (%40/%2F) redact
// like raw ones, and query/fragment credentials are blanked too.
function redactRtmpCredentials(text) {
  const cleaned = String(text === undefined || text === null ? '' : text)
    .replace(/(rtmps?:\/\/)([^\s"'<>]+)/gi, (whole, scheme, rest) => {
      const cut = rest.search(/[?#]/);
      const main = cut === -1 ? rest : rest.slice(0, cut);
      const suffix = cut === -1 ? '' : rest.slice(cut);
      const slash = main.indexOf('/');
      const authority = slash === -1 ? main : main.slice(0, slash);
      const hasAt = authority.includes('@');
      // host:port (or [v6]:port) is the only healthy ':' form.
      const hostPort = /^\[[^\]]*\](:\d*)?$/.test(authority)
        || /^[^:@]+:\d*$/.test(authority);
      if (!hasAt && (hostPort || !authority.includes(':'))) {
        return whole;
      }
      const firstAt = main.indexOf('@');
      if (firstAt === -1) {
        // user:pass with no delimiter at all (garbage legacy):
        // blank the whole authority, keep the path.
        return scheme + '***'
          + (slash === -1 ? '' : main.slice(slash)) + suffix;
      }
      const slashAfterAt = main.indexOf('/', firstAt);
      const bound = slashAfterAt === -1 ? main.length : slashAfterAt;
      const delim = main.slice(0, bound).lastIndexOf('@');
      return scheme + '***@' + main.slice(delim + 1) + suffix;
    });
  return cleaned
    .replace(/(rtmps?:\/\/[^\s"']+?)([?#])[^\s"']*/gi, '$1$2***');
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
  canonicalRtmpUrl, sameRtmpTarget,
};
