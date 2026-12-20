'use strict';
// Round 24/25: the stop-failed mark (schedules.last_error
// starting with STOP_FAILED_MARK) is persistent state: a
// pause/cancel/timed stop could not stop a live stream, so
// that stream may still be pushing RTMP. The mark may only
// disappear once its stream is PROVEN stopped (manager not
// running AND no stream row running, exact safe id).
//
// Round 25: every path that could push the same stream or
// the same RTMP url+key again must honour a live mark —
// scheduler start (incl. a marked pending row itself and a
// marked twin), schedule create/insert, edit-stream schedule
// insert/update, duplicate, resume, and manual start. This
// module is the one shared check so those paths cannot drift.
const { decryptSecret } = require('./secretBox');
const { resolveRowIdentity } = require('./rowIdentity');
const { parseExactId, normalizeRow } = require('./exactId');

const STOP_FAILED_MARK = 'Stream gagal dihentikan';

function hasStopFailedMark(sch) {
  return !!sch && typeof sch.last_error === 'string'
    && sch.last_error.startsWith(STOP_FAILED_MARK);
}

const normUrl = (u) => String(u || '').trim().replace(/\/+$/, '');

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
// candidate: { streamId, rtmpUrl, plainKey } — plainKey is
// the decrypted key (decryptSecret passes legacy plaintext
// through, so a typed key works too). excludeKey/identity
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
    + 'st.stream_key AS _stream_key_enc '
    + 'FROM schedules sc LEFT JOIN streams st '
    + 'ON st.id = sc.stream_id '
    + 'WHERE sc.last_error LIKE ?')
    .safeIntegers(true).all(STOP_FAILED_MARK + '%')
    .map(normalizeRow);
  const myStreamId = parseExactId(candidate && candidate.streamId);
  const myKey = candidate && candidate.plainKey
    ? String(candidate.plainKey) : null;
  for (const row of rows) {
    if (excludeKey && identity
      && identity.rowKey(row) === excludeKey) continue;
    const rowStreamId = parseExactId(row.stream_id);
    const sameStream = myStreamId !== null && rowStreamId !== null
      && myStreamId === rowStreamId;
    const sameTarget = !!myKey
      && decryptSecret(row._stream_key_enc) === myKey
      && normUrl(row._rtmp_url) === normUrl(candidate.rtmpUrl);
    if (!sameStream && !sameTarget) continue;
    if (!streamLiveState(db, streamManager, row.stream_id)
      .provenStopped) {
      return row;
    }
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
  hasStopFailedMark,
  normUrl,
  streamLiveState,
  markedLiveConflict,
  markedLiveMessage,
};
