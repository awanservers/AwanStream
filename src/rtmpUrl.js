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
function redactRtmpCredentials(text) {
  return String(text === undefined || text === null ? '' : text)
    .replace(/(rtmps?:\/\/)[^/@\s"']+@/gi, '$1***@')
    .replace(/(rtmps?:\/\/[^\s"']+?)\?[^\s"']*/gi, '$1?***');
}

// Round 26: ONE canonical form for "same RTMP endpoint" checks
// (stop-failed mark gate, scheduler busy gate, schedule conflict
// check). The old norm only trimmed trailing slashes, so the
// same endpoint spelled RTMP://A.RTMP.YOUTUBE.COM:1935/live2,
// rtmp://a.rtmp.youtube.com./live2 or rtmps://host:443/live
// slipped past every gate and double-pushed one stream key.
// Canonicalised (proven same endpoint): scheme + host case,
// trailing root dot(s) on the host, the scheme's default port
// (1935 rtmp / 443 rtmps; a non-default port stays distinct),
// IPv6 spelling (URL normalises it), trailing path slashes.
// Kept EXACT (not proven same, never equate): path case,
// percent-encoding in the path, internal slashes, userinfo
// (legacy rows; new saves reject it), query/fragment (legacy;
// new saves reject them), and the stream key itself (compared
// separately, case-exact). Unparseable / non-RTMP legacy values
// fall back to the exact trimmed string, so only byte-identical
// garbage equates.
function canonicalRtmpUrl(rtmpUrl) {
  const raw = String(rtmpUrl || '').trim();
  let url;
  try { url = new URL(raw); } catch (_) {
    return raw.replace(/\/+$/, '');
  }
  const scheme = url.protocol.replace(/:$/, '').toLowerCase();
  if ((scheme !== 'rtmp' && scheme !== 'rtmps') || !url.hostname) {
    return raw.replace(/\/+$/, '');
  }
  // Non-special schemes: URL does not lowercase the host.
  let host = url.hostname.toLowerCase();
  if (!host.startsWith('[')) host = host.replace(/\.+$/, '');
  const defaultPort = scheme === 'rtmp' ? '1935' : '443';
  const port = url.port && url.port !== defaultPort
    ? ':' + url.port : '';
  const userinfo = url.username || url.password
    ? url.username + (url.password ? ':' + url.password : '') + '@'
    : '';
  const path = url.pathname.replace(/\/+$/, '');
  return scheme + '://' + userinfo + host + port + path
    + url.search + url.hash;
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
