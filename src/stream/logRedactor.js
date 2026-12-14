const fs = require('fs');
const path = require('path');
const { decryptSecret } = require('../secretBox');

function redact(text, secret) {
  if (!secret) return text;
  const escaped = secret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return text.replace(new RegExp(escaped, 'g'), '***REDACTED***');
}

function makeRedactingStream(logStream, secret) {
  return {
    write(chunk) {
      const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      logStream.write(redact(text, secret));
    },
    end() {
      logStream.end();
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
    return text;
  }

  return {
    redact,
    makeRedactingStream,
    openStreamLog,
    tailLog,
  };
}

module.exports = {
  redact,
  makeRedactingStream,
  createLogRedactor,
};

