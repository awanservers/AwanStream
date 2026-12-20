const fs = require('fs');
const path = require('path');
const { StringDecoder } = require('string_decoder');
const { decryptSecret } = require('../secretBox');
const { redactRtmpCredentials } = require('../rtmpUrl');

function redact(text, secret) {
  // Always strip RTMP URL credentials (user:pass@host, ?token=) that
  // ffmpeg echoes in its output for legacy rows; new rows cannot save
  // such URLs at all (see src/rtmpUrl.js).
  const cleaned = redactRtmpCredentials(text);
  if (!secret) return cleaned;
  const escaped = secret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return cleaned.replace(new RegExp(escaped, 'g'), '***REDACTED***');
}

// Generic RTMP target redaction for log text written by older sessions
// whose stream key has since been rotated: the current key alone no
// longer matches, so also blank the last path segment (the key) of any
// rtmp(s)://host/app/key URL found in the text.
function redactRtmpTargets(text) {
  return String(text).replace(
    /(rtmps?:\/\/[^/\s'"]+\/(?:[^/\s'"]+\/)+)[^/\s'"]+/g,
    '$1***REDACTED***'
  );
}

// Longest suffix of `text` that is a proper prefix of `secret`. That
// suffix must be held back: the rest of the secret may arrive in the
// next chunk, and emitting the prefix now would split the secret
// across two writes so neither half matches the redaction pattern.
function secretPrefixSuffixLength(text, secret) {
  if (!secret) return 0;
  const max = Math.min(text.length, secret.length - 1);
  for (let len = max; len > 0; len--) {
    if (text.endsWith(secret.slice(0, len))) return len;
  }
  return 0;
}

// Round 28 audit: a credential-bearing RTMP URL split across
// two ffmpeg chunks leaked both halves (neither half matches
// the redaction pattern, and the URL password is not the
// known stream-key secret). Hold back an unterminated RTMP
// token at the end of the pending text — plus a partial
// scheme prefix — until whitespace/a quote ends it or the
// stream ends. Bounded: a token longer than the cap is
// emitted redacted as-is rather than buffering unboundedly.
const RTMP_TOKEN_HOLD_CAP = 16384;
function rtmpTokenSuffixLength(text) {
  const token = /rtmps?:\/\/[^\s"'<>]*$/i.exec(text);
  if (token && token[0].length <= RTMP_TOKEN_HOLD_CAP) {
    return token[0].length;
  }
  const scheme = /(?:^|[\s"'<>])(r|rt|rtm|rtmp|rtmps|rtmp:|rtmps:|rtmp:\/|rtmps:\/)$/i
    .exec(text);
  return scheme ? scheme[1].length : 0;
}

function makeRedactingStream(logStream, secret) {
  const decoder = new StringDecoder('utf8');
  let pending = '';
  let ended = false;

  // A failing log stream (disk full, directory removed, rotation race)
  // must never take the app down: an 'error' event with no listener is
  // an uncaught exception in Node.
  if (logStream && typeof logStream.on === 'function') {
    logStream.on('error', () => {});
  }

  function writeRaw(text) {
    if (!text) return;
    try {
      if (logStream.writableEnded || logStream.destroyed) return;
      logStream.write(text);
    } catch (_) {}
  }

  return {
    write(chunk) {
      if (ended) return;
      const text = Buffer.isBuffer(chunk) ? decoder.write(chunk) : String(chunk);
      pending += text;
      const hold = Math.max(
        secretPrefixSuffixLength(pending, secret),
        rtmpTokenSuffixLength(pending));
      const emit = hold > 0 ? pending.slice(0, -hold) : pending;
      pending = hold > 0 ? pending.slice(-hold) : '';
      writeRaw(redact(emit, secret));
    },
    end() {
      if (ended) return;
      ended = true;
      pending += decoder.end();
      writeRaw(redact(pending, secret));
      pending = '';
      try { logStream.end(); } catch (_) {}
    },
  };
}

function createLogRedactor({ db, logsDir }) {
  function openStreamLog(streamId, secret) {
    const logPath = path.join(logsDir, `stream-${streamId}.log`);
    // Log rotation: if file > 5 MB, rotate to .old (keep 1 backup, cap ~10 MB total).
    try {
      if (fs.existsSync(logPath)) {
        const stat = fs.statSync(logPath);
        if (stat.size > 5 * 1024 * 1024) {
          const oldPath = logPath + '.old';
          try { fs.unlinkSync(oldPath); } catch (_) {}
          fs.renameSync(logPath, oldPath);
        }
      }
    } catch (_) {}
    const rawLog = fs.createWriteStream(logPath, { flags: 'a' });
    // Attach the error handler immediately, before any write: the open
    // can fail asynchronously (missing dir, permissions) and an
    // unhandled 'error' would crash the process.
    rawLog.on('error', () => {});
    const safeLog = makeRedactingStream(rawLog, secret);
    return { logPath, rawLog, safeLog };
  }

  function tailLog(streamId, lines = 80) {
    const logPath = path.join(logsDir, `stream-${streamId}.log`);
    if (!fs.existsSync(logPath)) return '';
    const data = fs.readFileSync(logPath, 'utf8').split(/\r\n|\n|\r/);
    let text = data.slice(-lines).join('\n');
    try {
      const s = db.prepare('SELECT stream_key FROM streams WHERE id=?').get(streamId);
      if (s && s.stream_key) {
        text = redact(text, decryptSecret(s.stream_key));
      }
    } catch (_) {}
    // The file appends across sessions, so it can contain a previous
    // stream key that no longer matches the row. Blank the key segment
    // of every RTMP target regardless of which key it was, and strip
    // any credentials embedded in RTMP URLs.
    text = redactRtmpCredentials(redactRtmpTargets(text));
    return text;
  }

  return {
    redact,
    redactRtmpTargets,
    makeRedactingStream,
    openStreamLog,
    tailLog,
  };
}

module.exports = {
  redact,
  redactRtmpTargets,
  makeRedactingStream,
  createLogRedactor,
};
