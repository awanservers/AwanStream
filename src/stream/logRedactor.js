const fs = require('fs');
const path = require('path');
const { StringDecoder } = require('string_decoder');
const { decryptSecret } = require('../secretBox');
const {
  redactRtmpCredentials, rtmpHoldbackLength, rtmpSchemeLikeRe,
  RTMP_SCHEME_LIKE_SOURCE, isExactRtmpScheme,
  isNonSyntacticSchemeLike, schemeLikeTokenBearing,
  RTMP_SEPARATOR_SOURCE, sepLengthAt, compositeTokenInfo,
  buildRtmpIndex,
  findRtmpQueryStart, RTMP_AT_SOURCE, RTMP_COLON_ALT_SOURCE,
  RTMP_ENTITY_SOURCE,
} = require('../rtmpUrl');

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
// rtmp(s)://host/app/key URL found in the text. Credentials are
// redacted FIRST (round 29): blanking the last segment first left
// password fragments behind whenever the password contained '/'
// + '@' or a quote/space/control delimiter, because the segment
// pattern stopped at the delimiter. A quote inside the app/key
// segment (host/li've/oldkey, host/live/old'frag@x) stays inside
// the segment and is blanked with it; surrounding markup
// ('...oldkey' for, href="...oldkey">click) is preserved.
//
// Round 30 minor: two URLs glued by a comma/semicolon (or any
// log delimiter) were matched as one non-space run, so only
// the LAST key was blanked and the first key leaked
// (host/live/key1,rtmp://host2/live/key2). Now every embedded
// scheme inside a run is a URL boundary whatever glues it on
// (, ; | ) ] } ( [ { = : . / quote angle backtick control, or
// nothing), and each piece blanks its own old key. A comma /
// semicolon / pipe / bracket / colon / equals / control log
// delimiter after the key segment likewise ends the URL, so
// following prose or an e-mail address glued on with one
// (key1,admin@example.com, key1;contact) is preserved, while
// the same character inside the authority/app segment
// (host/li,ve/key) is not a boundary and the key after it is
// still blanked. All scans are single-pass over the piece:
// no $-anchored suffix regexes that can backtrack on a long
// punctuation/quote tail.
const TARGET_BOUNDARY_RE = /[,;|()[\]{}:=&+~*!\\\u0000-\u001f\u007f-\u009f]/;
const TARGET_SUFFIX_RE = /[,.;:!?\])}"'<>`\u0000-\u001f\u007f-\u009f]/;
// Round 32/33: scheme-like targets (rtmp%3A%2F%2Fhost/
// live/key, %72tmp://..., rtmp＼＼host＼live＼key, nested
// authority rtmp://rtmp://***@host2/live/key) blank their
// key too; path separators may be any form in the shared
// grammar table (/, \\, ／, ＼, %2F, %5C, entity, double-
// percent, small-slash lookalikes, encoded fullwidth).
// A healthy host named rtmp is not split into a pseudo
// target (see redactRtmpTargets).
const TARGET_SEP_GLOBAL_RE = new RegExp(
  RTMP_SEPARATOR_SOURCE, 'gi');
// Cached: compiling the 4K scheme grammar per target piece
// dominated redactRtmpTargets on many-target logs.
const TARGET_SCHEME_ANCHORED_RE = new RegExp(
  '^(?:' + RTMP_SCHEME_LIKE_SOURCE + ')', 'i');
const TARGET_SEP_SPLIT_RE = new RegExp(
  '(' + RTMP_SEPARATOR_SOURCE + ')', 'gi');
// Alt/cross '@' or colon fragment in the key region
// (round 36/37, see blankTargetPiece). Cached: the
// grammar is large and pieces are many on dense logs.
const TARGET_KEY_DELIM_RE = new RegExp(
  RTMP_AT_SOURCE + '|' + RTMP_COLON_ALT_SOURCE, 'i');
function targetSchemeEnd(piece) {
  const exact = /^rtmps?:\/\//i.exec(piece);
  if (exact) return exact[0].length;
  const m = TARGET_SCHEME_ANCHORED_RE.exec(piece);
  return m ? m[0].length : piece.indexOf('://') + 3;
}
function targetSepLength(piece, i) {
  return sepLengthAt(piece, i);
}

const targetQueryStart = findRtmpQueryStart;

function blankTargetPiece(piece) {
  const schemeEnd = targetSchemeEnd(piece);
  // Suffix: markup delimiter run (>= 2 quote/angle/backtick)
  // in the tail after the last separator, any encoding
  // (href="...oldkey">click), then trailing sentence
  // punctuation / delimiters. A single quote inside the
  // segment (old'frag@x) is not markup and stays in the
  // segment that gets blanked.
  let end = piece.length;
  let tailStart = schemeEnd;
  TARGET_SEP_GLOBAL_RE.lastIndex = schemeEnd;
  let sepMatch;
  while ((sepMatch = TARGET_SEP_GLOBAL_RE.exec(piece)) !== null) {
    tailStart = sepMatch.index + sepMatch[0].length;
  }
  for (let i = tailStart; i < end; i++) {
    if ("\"'<>`".includes(piece[i])) {
      let j = i + 1;
      while (j < end && "\"'<>`".includes(piece[j])) j++;
      if (j - i >= 2) { end = i; break; }
      i = j - 1;
    }
  }
  while (end > schemeEnd && TARGET_SUFFIX_RE.test(piece[end - 1])) {
    end--;
  }
  if (end <= schemeEnd) return piece;
  const core = piece.slice(0, end);
  const suffix = piece.slice(end);
  const q = targetQueryStart(core, schemeEnd);
  const main = q === -1 ? core : core.slice(0, q);
  const query = q === -1 ? '' : core.slice(q);
  const parts = main.slice(schemeEnd).split(TARGET_SEP_SPLIT_RE);
  const segments = parts.filter((_, idx) => idx % 2 === 0);
  // authority/app only (or authority alone): no key segment.
  let last = segments.length - 1;
  while (last > 0 && segments[last] === '') last--;
  if (last < 2) {
    // Credential redaction can collapse authority+app into
    // ***@x when '@' sat in a non-last path segment
    // (user:pass@host/live@x/oldkey -> ***@x/oldkey), leaving
    // the key looking like an app segment. Blank that lone
    // segment unless it is a well-known app name (live/live2
    // from a plain ***@host/live): over-redacting a custom
    // app name is safe, leaking the key is not.
    if (last === 1 && segments[0].startsWith('***@')
      && !/^(live2?|app|stream|ingest)$/i.test(segments[1])) {
      parts[2] = '***REDACTED***';
      return piece.slice(0, schemeEnd) + parts.join('')
        + query + suffix;
    }
    return piece;
  }
  // Round 36: an '@' fragment inside the key region
  // (host/live/KEY@frag/x, host/live/KEY/@x, encoded @
  // forms) means the key is not the last segment:
  // blanking only the last segment leaked it. Blank the
  // whole key region from segment 2 onward. Round 37:
  // an alt/cross colon fragment in the key region
  // (KEY/%26colon;frag, KEY%3A/frag) is the same split
  // key — a literal ':' is a prose boundary handled in
  // redactTargetPiece, an encoded one is content.
  if (segments.slice(2)
    .some((seg) => /[@%&\uFF1A\uFE55\uA789\u2236\uFF20\uFE6B]/
      .test(seg) && TARGET_KEY_DELIM_RE.test(seg))) {
    for (let i = 2; i <= last; i++) parts[i * 2] = '***REDACTED***';
  } else {
    parts[last * 2] = '***REDACTED***';
  }
  return piece.slice(0, schemeEnd) + parts.join('')
    + query + suffix;
}

// Round 37: one entity / cross-encoding unit inside a
// segment is content, never a log delimiter: the ';'
// (or '&') inside %26#65312; / &#38;commat; /
// &amp;#64; / &%2364; / a long leading-zero entity
// must not cut the piece before blankTargetPiece can
// see the cross '@' and blank the whole key region
// (host/live/KEY/%26#65312;frag leaked KEY: the piece
// was cut at the inner ';', so only the truncated
// tail segment was blanked). A bare ';' / '&' that is
// not part of such a unit stays a prose boundary
// (KEY;contact, KEY,admin@example.com preserved).
// Round 38: the unit is the shared RTMP_ENTITY_SOURCE
// span, matched WHOLE through its final terminator
// (literal ';' included): &#38%3Bcommat; must not
// stop at the inner %3B as a complete entity and
// leave commat; to cut the piece at its ';', and
// percent/entity/double terminators in any position
// (%26%3Bcommat;, &amp&#59;#64;, &commat%253B) skip
// the same way. A partial unit with no final
// terminator does not match, so its '&' / ';' stays
// a boundary and the key before it still blanks.
const TARGET_ENTITY_RE = new RegExp(RTMP_ENTITY_SOURCE, 'iy');
function redactTargetPiece(piece) {
  const schemeEnd = targetSchemeEnd(piece);
  const q = targetQueryStart(piece, schemeEnd);
  const mainEnd = q === -1 ? piece.length : q;
  // First log-delimiter boundary at or after the key segment:
  // authority is segment 0, app 1, key 2+. A boundary inside
  // authority/app is URL content, not a separator.
  // A redacted-credential authority (***@host) may already
  // have collapsed authority+app (see blankTargetPiece), so
  // its first path segment can be the key segment.
  let segment = piece.startsWith('***@', schemeEnd) ? 1 : 0;
  let segmentLen = 0;
  let completedKey = false;
  for (let i = schemeEnd; i < mainEnd; i++) {
    const ch = piece[i];
    const sepLen = targetSepLength(piece, i);
    if (sepLen) {
      if (segment >= 2 && segmentLen > 0) completedKey = true;
      segment++;
      segmentLen = 0;
      i += sepLen - 1;
      continue;
    }
    if (ch === '&' || ch === '%') {
      // An entity / cross-encoding unit inside a segment
      // is content, not a log delimiter (round 37: its
      // inner '&' / ';' must not cut the key region).
      TARGET_ENTITY_RE.lastIndex = i;
      const ent = TARGET_ENTITY_RE.exec(piece);
      if (ent && i + ent[0].length <= mainEnd) {
        segmentLen += ent[0].length;
        i += ent[0].length - 1;
        continue;
      }
    }
    if (TARGET_BOUNDARY_RE.test(ch)
      && (completedKey || (segment >= 2 && segmentLen > 0))) {
      return blankTargetPiece(piece.slice(0, i)) + piece.slice(i);
    }
    segmentLen++;
  }
  return blankTargetPiece(piece);
}

// Round 35: a target piece may continue across
// whitespace that is adjacent to a credential/path
// delimiter (***@ h3/live/KEY, host/live/ KEY,
// host /live/KEY, h3 : 1935/live/KEY). Extend the piece
// to the composite structural extent, but stop at the
// fragment that completes the key segment so following
// prose is never blanked instead of the key, and never
// extend a piece that already carries a complete key.
const TARGET_DELIM_RE =
  /[\s\u0000-\u001f\u007f-\u009f"'<>`\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]/;
function targetKeyComplete(piece) {
  const schemeEnd = targetSchemeEnd(piece);
  const q = targetQueryStart(piece, schemeEnd);
  const main = q === -1 ? piece : piece.slice(0, q);
  const parts = main.slice(schemeEnd).split(TARGET_SEP_SPLIT_RE);
  const segments = parts.filter((_, idx) => idx % 2 === 0);
  let last = segments.length - 1;
  while (last > 0 && segments[last] === '') last--;
  if (segments[segments.length - 1] === '') return false;
  if (last >= 2) return true;
  return last === 1 && segments[0].startsWith('***@')
    && !/^(live2?|app|stream|ingest)$/i.test(segments[1].trim());
}
function extendedTargetEnd(cleaned, start, schemeEnd, runEnd, index) {
  const comp = compositeTokenInfo(cleaned, schemeEnd, index);
  const cand = Math.max(runEnd, comp.structuralEnd,
    comp.credential || comp.query ? comp.end : 0);
  if (cand <= runEnd) return runEnd;
  if (targetKeyComplete(cleaned.slice(start, runEnd))) {
    return runEnd;
  }
  let pos = runEnd;
  while (pos < cand) {
    let dEnd = pos;
    while (dEnd < cleaned.length && TARGET_DELIM_RE.test(cleaned[dEnd])) dEnd++;
    if (dEnd >= cand) break;
    let cEnd = dEnd;
    while (cEnd < cleaned.length && !TARGET_DELIM_RE.test(cleaned[cEnd])) cEnd++;
    const end = Math.min(cEnd, cand);
    if (targetKeyComplete(cleaned.slice(start, end))) return end;
    pos = cEnd;
  }
  return cand;
}

function redactRtmpTargets(text) {
  const cleaned = redactRtmpCredentials(text);
  // Round 34: scan scheme-like candidates over the whole
  // text, not one non-space run at a time. A whitespace-
  // interleaved embedded scheme glued onto a run
  // (host/live/r tmp://h3/live/KEY, rtmp: //h3/live/KEY,
  // tab/vtab/formfeed/NBSP in any scheme position) starts
  // inside the outer run but its token continues past the
  // whitespace, so the old [^\s]+ run match ended at the
  // interleave and the embedded key leaked (standalone
  // interleaved targets were already safe). Candidates
  // are selected earliest-first; a candidate starting
  // inside the current piece splits it (truncating the
  // outer piece at the embedded start) when it is an
  // exact / non-syntactic form, bears a credential/query,
  // or follows a path separator — a syntactic healthy
  // host named rtmp (rtmp://rtmp/live/key) does not split.
  // Linear: non-space run ends are precomputed once, one
  // position index feeds bearing, and each piece's first
  // separator is cached.
  const index = buildRtmpIndex(cleaned);
  const runEnds = [];
  const runRe = /\S+/g;
  let runMatch;
  while ((runMatch = runRe.exec(cleaned)) !== null) {
    runEnds.push(runMatch.index + runMatch[0].length);
  }
  const runEndAt = (pos) => {
    let lo = 0;
    let hi = runEnds.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (runEnds[mid] <= pos) lo = mid + 1; else hi = mid;
    }
    return lo < runEnds.length ? runEnds[lo] : cleaned.length;
  };
  const pieces = [];
  const embedded = rtmpSchemeLikeRe();
  let m;
  while ((m = embedded.exec(cleaned)) !== null) {
    const schemeEnd = m.index + m[0].length;
    const tokenEnd = runEndAt(schemeEnd);
    // Scheme with no following token (prose "rtmp:" at the
    // end of a run) is not a target.
    if (tokenEnd <= schemeEnd) continue;
    const prev = pieces[pieces.length - 1];
    if (prev && m.index < prev.end) {
      if (prev.firstSep === undefined) {
        TARGET_SEP_GLOBAL_RE.lastIndex = prev.schemeEnd;
        const sep = TARGET_SEP_GLOBAL_RE.exec(cleaned);
        prev.firstSep = sep && sep.index < prev.end
          ? sep.index : -1;
      }
      const hasPath = prev.firstSep !== -1
        && prev.firstSep < m.index;
      if (!isExactRtmpScheme(m[0])
        && !isNonSyntacticSchemeLike(m[0])
        && !hasPath
        && !schemeLikeTokenBearing(
          cleaned, schemeEnd, m[0], true, index)) {
        continue;
      }
      prev.end = m.index;
      pieces.push({ start: m.index, schemeEnd,
        end: extendedTargetEnd(cleaned, m.index, schemeEnd, tokenEnd, index) });
    } else if (!prev || m.index >= prev.end) {
      pieces.push({ start: m.index, schemeEnd,
        end: extendedTargetEnd(cleaned, m.index, schemeEnd, tokenEnd, index) });
    }
  }
  let out = '';
  let cursor = 0;
  for (const piece of pieces) {
    if (piece.start < cursor) continue;
    out += cleaned.slice(cursor, piece.start)
      + redactTargetPiece(cleaned.slice(piece.start, piece.end));
    cursor = piece.end;
  }
  return out + cleaned.slice(cursor);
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

// Round 28/29 audit: a credential-bearing RTMP URL split across
// two ffmpeg chunks leaked both halves (neither half matches
// the redaction pattern, and the URL password is not the
// known stream-key secret) — including splits on a quote,
// space, control, backslash, query or fragment delimiter
// inside the password. Hold back the unterminated RTMP token
// (plus a partial scheme prefix) until a delimiter proves it
// complete or the stream ends. Bounded: a token longer than
// the cap is emitted redacted as-is rather than buffering
// unboundedly. Round 31: the partial scheme suffix (<= 7
// chars) is held whatever character glues it on — ) ] } & +
// ~ * ! \ : . / control, a letter (xRTM) — and even when the
// token hold exceeds the cap, so a split second scheme can
// never emit its first half and leak the password in the
// next chunk.
const RTMP_TOKEN_HOLD_CAP = 16384;
function rtmpTokenSuffixLength(text) {
  return rtmpHoldbackLength(text, RTMP_TOKEN_HOLD_CAP);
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
        // redactRtmpTargets redacts credentials first, then the
    // key segment (see its header).
    text = redactRtmpTargets(text);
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
