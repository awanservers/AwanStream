'use strict';
// Round 24/25: the stop-failed mark (schedules.last_error
// starting with STOP_FAILED_MARK) is persistent state: a
// pause/cancel/timed stop could not stop a live stream, so
// that stream may still be pushing RTMP. The mark may only
// disappear once its stream is PROVEN stopped (manager not
// running AND no stream row running, exact safe id).
//
// Round 26/27: endpoint equivalence is canonical (scheme/
// host case, host trailing dot, default port, dropped
// userinfo, numeric-IP forms — src/rtmpUrl.js); an
// undecryptable marked key, an orphan mark (stream row
// gone), or a marked URL that is empty/whitespace-only is
// unknown, not proven different, and gates while not
// proven stopped.
//
// Round 25: every path that could push the same stream or
// the same RTMP url+key again must honour a live mark —
// scheduler start (incl. a marked pending row itself and a
// marked twin), schedule create/insert, edit-stream schedule
// insert/update, duplicate, resume, and manual start. This
// module is the one shared check so those paths cannot drift.
const { decryptSecret, isEncrypted } = require('./secretBox');
const { canonicalRtmpUrl, sameRtmpTarget } = require('./rtmpUrl');
const { resolveRowIdentity } = require('./rowIdentity');
const { parseExactId, normalizeRow } = require('./exactId');

const STOP_FAILED_MARK = 'Stream gagal dihentikan';

// Round 28 minor: ONE mark definition everywhere. SQL LIKE
// is ASCII case-insensitive while JS startsWith is exact, so
// a legacy lowercase mark ('stream gagal dihentikan...')
// gated every candidate and listed as an orphan, but showed
// no warning/retry button and slipped past the handler
// checks. A case variant still means a stream may be live,
// so the safe consistent definition is an ASCII
// case-insensitive prefix — in the gate query, the orphan
// list query, the scheduler preserve/clear queries, every
// handler, and the UI annotation. ASCII-only folding (not
// toLowerCase) so JS and SQLite NOCASE agree byte for byte:
// a Unicode lookalike (e.g. Kelvin sign for 'k') is not a
// mark in either. substr+NOCASE, never LIKE, so no wildcard
// semantics can creep in if the mark text ever changes.
function isStopFailedMarkText(text) {
  if (typeof text !== 'string'
    || text.length < STOP_FAILED_MARK.length) return false;
  const head = text.slice(0, STOP_FAILED_MARK.length)
    .replace(/[A-Z]/g, (ch) => ch.toLowerCase());
  return head === STOP_FAILED_MARK.toLowerCase();
}

function hasStopFailedMark(sch) {
  return !!sch && isStopFailedMarkText(sch.last_error);
}

// SQL form of the same definition. `column` is an internal
// literal ('sc.last_error', 'last_error'), never user input.
function stopFailedMarkWhere(column) {
  return 'substr(' + column + ', 1, ' + STOP_FAILED_MARK.length
    + ") = '" + STOP_FAILED_MARK + "' COLLATE NOCASE";
}

// Round 26: canonical endpoint form (scheme/host case, host
// trailing dot, default port) — one helper in src/rtmpUrl.js
// shared with the scheduler busy gate and findScheduleConflict.
const normUrl = canonicalRtmpUrl;

// Live state of one stream id. An unsafe/garbage id can never
// prove the Number-keyed manager is not pushing that stream,
// and a DB read failure proves nothing either.
function streamLiveState(db, streamManager, streamId) {
  const exact = parseExactId(streamId);
  const safe = exact !== null
    && exact <= BigInt(Number.MAX_SAFE_INTEGER)
    && exact >= BigInt(Number.MIN_SAFE_INTEGER);
  let dbRunning = false;
  let dbKnown = true;
  try {
    dbRunning = db.prepare(
      'SELECT status FROM streams WHERE id IS ?')
      .all(exact !== null ? exact : streamId)
      .some((r) => r.status === 'running');
  } catch (_) { dbKnown = false; }
  let managerRunning = false;
  if (safe && streamManager && streamManager.isRunning) {
    try {
      managerRunning = !!streamManager.isRunning(Number(exact));
    } catch (_) { managerRunning = true; }
  }
  const live = dbRunning || managerRunning;
  return {
    exact, safe, live, dbRunning, managerRunning,
    provenStopped: safe && dbKnown && !live,
  };
}

// A schedule carrying the mark for the same stream, or for a
// different stream row with the same RTMP url+key, whose
// stream is not proven stopped. Starting/creating/resuming
// the candidate could push the same key twice (double-push
// over the stream that failed to stop).
//
// candidate: { streamId, rtmpUrl, plainKey, keyEnc } —
// plainKey is the decrypted key (decryptSecret passes legacy
// plaintext through, so a typed key works too); keyEnc is the
// stored form when plainKey came from a stored row, so an
// enc:v1: value that no longer decrypts is recognised as
// key-unknown instead of key-absent. excludeKey/identity
// skip ONE physical schedule row (the row being resumed /
// edited / duplicated, whose own mark is checked separately;
// the scheduler passes no exclusion, so a marked pending row
// blocks its own start). Returns the marked row or null.
// A query failure is NOT proof of safety: it rethrows so the
// caller can refuse/defer instead of starting blind.
function markedLiveConflict(db, streamManager, candidate, exclude) {
  const identity = (exclude && exclude.identity)
    || resolveRowIdentity(db, 'schedules');
  const excludeKey = exclude && exclude.excludeKey
    ? exclude.excludeKey
    : (exclude && exclude.row && identity
      ? identity.rowKey(exclude.row) : null);
  const rows = db.prepare(
    'SELECT ' + (identity ? identity.selectSql('sc.') + ', ' : '')
    + 'sc.*, st.rtmp_url AS _rtmp_url, '
    + 'st.stream_key AS _stream_key_enc, '
    + 'EXISTS(SELECT 1 FROM streams st2 '
    + 'WHERE st2.id = sc.stream_id) AS _has_stream '
    + 'FROM schedules sc LEFT JOIN streams st '
    + 'ON st.id = sc.stream_id '
    + 'WHERE ' + stopFailedMarkWhere('sc.last_error'))
    .safeIntegers(true).all()
    .map(normalizeRow);
  const myStreamId = parseExactId(candidate && candidate.streamId);
  const myKey = candidate && candidate.plainKey
    ? String(candidate.plainKey) : null;
  const myKeyUnknown = !myKey && !!(candidate
    && isEncrypted(candidate.keyEnc));
  for (const row of rows) {
    if (excludeKey && identity
      && identity.rowKey(row) === excludeKey) continue;
    const rowStreamId = parseExactId(row.stream_id);
    const sameStream = myStreamId !== null && rowStreamId !== null
      && myStreamId === rowStreamId;
    const markedKey = decryptSecret(row._stream_key_enc);
    // Round 26 minor: a marked key that no longer decrypts
    // (enc:v1: + rotated secret/corrupt) used to compare
    // null !== candidate key and let the real same key push
    // again. Unknown is not proven different: same canonical
    // URL gates as same target (sameRtmpTarget).
    const sameTarget = sameRtmpTarget(
      { url: row._rtmp_url, key: markedKey,
        keyUnknown: !markedKey && isEncrypted(row._stream_key_enc) },
      { url: candidate && candidate.rtmpUrl, key: myKey,
        keyUnknown: myKeyUnknown });
    // Round 26/27 minor: unknown marked target. An orphan
    // mark (stream row gone) has unknowable url+key; a
    // marked stream row whose stored URL is empty or
    // whitespace-only (round 27: the two used to disagree —
    // empty gated everything via the orphan path, a
    // whitespace URL was truthy and let every candidate
    // through) has an unknowable URL. While the marked
    // stream is not proven stopped (manager still pushing
    // that id) a candidate that is not PROVEN a different
    // target gates too; the retry-stop button still stops
    // it by stream_id. Proven different means: orphan —
    // nothing (any pushable candidate gates); URL-unknown
    // with a known marked key — a known different
    // candidate key; URL-unknown with no usable marked
    // key — a candidate with no key at all. Once proven
    // stopped (manager idle + no running row) nothing
    // blocks and the scheduler clears the mark — never
    // blocked forever. An unsafe/garbage stream_id can
    // neither be proven nor stopped, so unknown-target
    // only gates a safe id (the same-stream exact match
    // above still gates any id).
    const orphan = !row._has_stream;
    const urlUnknown = !String(row._rtmp_url || '').trim();
    const candidatePushable = !!(candidate
      && (String(candidate.rtmpUrl || '').trim()
        || myKey || myKeyUnknown));
    const unknownTarget = urlUnknown && (orphan
      ? candidatePushable
      : (markedKey
        ? (myKeyUnknown || myKey === markedKey)
        : !!(myKey || myKeyUnknown)));
    if (!sameStream && !sameTarget && !unknownTarget) continue;
    const live = streamLiveState(db, streamManager, row.stream_id);
    if (live.provenStopped) continue;
    if (!sameStream && !sameTarget && unknownTarget
      && !live.safe) continue;
    row._markBlockReason = sameStream ? 'same-stream'
      : (sameTarget
        ? ((!markedKey && isEncrypted(row._stream_key_enc))
          || myKeyUnknown ? 'key-unknown' : 'same-target')
        : (orphan ? 'orphan-unknown' : 'url-unknown'));
    return row;
  }
  return null;
}

// The resume wording (round 24), shared by every round-25
// rejection so the user always gets the same instruction;
// `tail` states what did not happen on this path.
function markedLiveMessage(tail) {
  return 'Ada jadwal untuk stream/stream key yang sama yang '
    + 'stream-nya masih live karena gagal dihentikan. '
    + 'Hentikan stream itu dulu (tombol Coba Hentikan Lagi '
    + 'pada jadwal tersebut atau manual di Sesi Aktif), baru '
    + 'coba lagi. ' + (tail || 'Tidak ada yang disimpan.');
}

module.exports = {
  STOP_FAILED_MARK,
  isStopFailedMarkText,
  hasStopFailedMark,
  stopFailedMarkWhere,
  normUrl,
  streamLiveState,
  markedLiveConflict,
  markedLiveMessage,
};
