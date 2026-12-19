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

module.exports = { assertValidRtmpUrl, sanitizeRtmpUrl, redactRtmpCredentials };
