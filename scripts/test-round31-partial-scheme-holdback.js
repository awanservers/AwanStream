// Round 31 regression tests (re-reviewer playlist/judul):
//   Minor: a partial scheme at the end of a log chunk was
//     only held back when the character before it was in a
//     narrow set (start, whitespace, quote, <>, `, ([{,
//     ,;|=). A second scheme glued on with ) ] } & + ~ * !
//     \ : . / a control character, or a plain letter
//     (done xRTM + P://user:pass@host) was emitted, and the
//     next chunk leaked the password intact through the log
//     writer. The partial scheme suffix (longest proper
//     prefix of rtmp:// / rtmps://, any case, incl. colon
//     and first slash, <= 7 chars) is now held whatever
//     precedes it, and even when the token hold exceeds the
//     16K cap. Over-holding a trailing word fragment ('for'
//     holds 'r', 'rtm' held whole) is safe: it flushes exact
//     on the next chunk / end of stream, and only the last
//     7 chars are examined, so prose length costs O(1).
//   Notes evaluated: the 16K cap snapshot for a passphrase
//     split before its '@' stays accepted (bounded buffer,
//     emitted redacted as-is); a fragment chunk before a
//     new scheme stays ambiguous with prose (the new
//     scheme's own credential is still redacted); a second
//     scheme glued inside a canonical/sanitized path
//     (key)rtmp://user:pass@host2/live) no longer leaks the
//     embedded credential, healthy embedded URLs and the
//     main query exactness are preserved.
//
//   node scripts/test-round31-partial-scheme-holdback.js
// No DB/HTTP: holdback + log writer + canonical/sanitize.

const path = require('path');
const ROOT = path.join(__dirname, '..');
const {
  rtmpHoldbackLength, canonicalRtmpUrl: canon,
  sanitizeRtmpUrl, redactRtmpCredentials: redact,
} = require(path.join(ROOT, 'src', 'rtmpUrl'));
const { makeRedactingStream } =
  require(path.join(ROOT, 'src', 'stream', 'logRedactor'));

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  if (cond) { passed++; console.log('  PASS  ' + name); }
  else {
    failed++;
    console.log('  FAIL  ' + name + (detail ? '  -> ' + detail : ''));
  }
}
const j = (v) => JSON.stringify(v);

function runChunks(parts, secret) {
  const chunks = [];
  const safe = makeRedactingStream({
    write: (t) => chunks.push(t), end: () => {}, on: () => {},
  }, secret);
  const snaps = [];
  for (const part of parts) {
    safe.write(part); snaps.push(chunks.join(''));
  }
  safe.end();
  return { snaps, out: chunks.join('') };
}

// ---- Holdback matrix: every glue char x partial variant ----
// Glue: reviewer list (control, )]}&+~*!\\:./, x) plus every
// ASCII punctuation, whitespace/control, letters, digits,
// underscore and a multibyte character.
const glues = [...'!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~',
  ' ', '\t', '\n', '\r', '\u0001', '\u001f', '\u007f', '\u0085',
  ...'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789',
  'é'];
const partials = ['r', 'rt', 'rtm', 'rtmp', 'rtmp:', 'rtmp:/',
  'rtmps', 'rtmps:', 'rtmps:/',
  'R', 'RT', 'RTM', 'RTMP', 'RTMP:', 'RTMP:/',
  'RTMPS', 'RTMPS:', 'RTMPS:/',
  'RtM', 'rTmP', 'RtMpS:', 'rTmPs:/'];
{
  const bad = [];
  for (const glue of glues) {
    for (const partial of partials) {
      const text = 'done ' + glue + partial;
      const hold = rtmpHoldbackLength(text);
      if (hold !== partial.length) {
        bad.push(j(text) + ' hold=' + hold);
      }
    }
  }
  check('holdback glue x partial-scheme matrix ('
    + glues.length + 'x' + partials.length + ')',
    bad.length === 0, bad.slice(0, 5).join(' | '));
}
// Partial at start of pending, and longest-suffix wins.
check('holdback partial at start / longest suffix',
  rtmpHoldbackLength('RTM') === 3
  && rtmpHoldbackLength('rrtmp') === 4
  && rtmpHoldbackLength('xrtmps:/') === 7
  && rtmpHoldbackLength('rtmpr') === 1
  && rtmpHoldbackLength('done ok fine') === 0
  && rtmpHoldbackLength('') === 0);

// ---- Writer: split inside the second scheme, every glue ----
// Chunk 1 ends glue+partial; the partial must not be in the
// snapshot, and the completed credential must be redacted.
for (const full of [
  'RTMPS://user2:pass2@host2/live/KEY31 done\n',
  'rtmp://user2:pass2@host2/live/KEY31 done\n',
  'RtMpS://user2:pass2@host2/live/KEY31 done\n',
]) {
  const schemeLen = full.indexOf('://') + 3;
  const bad = [];
  for (const glue of glues) {
    for (let k = 1; k < schemeLen; k++) {
      const head = 'push done ' + glue + full.slice(0, k);
      const { snaps, out } = runChunks(
        [head, full.slice(k)], 'KEY31');
      const expected = 'push done ' + glue
        + full.slice(0, schemeLen)
        + '***@host2/live/***REDACTED*** done\n';
      if (snaps[0] !== 'push done ' + glue || out !== expected
        || snaps.some((x) => x.includes('pass2')
          || x.includes('KEY31'))) {
        bad.push(j(glue) + ' k=' + k + ' snap=' + j(snaps[0])
          + ' out=' + j(out));
      }
    }
  }
  check('writer glue x scheme-split matrix ' + j(full.slice(0, 9)),
    bad.length === 0, bad.slice(0, 3).join(' | '));
}

// ---- Writer: every split position, snapshots included ----
const samples = [
  ['push rtmp://host/live/KEY31 done )RTMPS://user2:pass2'
    + '@host2/live/KEY31 done\n',
    'push rtmp://host/live/***REDACTED*** done )RTMPS://***'
    + '@host2/live/***REDACTED*** done\n'],
  ['retry xrtmp://user2:pass2@host2/live/KEY31 done\n',
    'retry xrtmp://***@host2/live/***REDACTED*** done\n'],
  ['retry\u0001RtMpS://user2:pass2@host2/live done\n',
    'retry\u0001RtMpS://***@host2/live done\n'],
  ['retry&rtmp:/' + '/user2:pass2@host2/live done\n',
    'retry&rtmp://***@host2/live done\n'],
];
for (const [sample, expected] of samples) {
  let bad = 0;
  for (let i = 0; i <= sample.length; i++) {
    const { snaps, out } = runChunks(
      [sample.slice(0, i), sample.slice(i)], 'KEY31');
    if (out !== expected
      || snaps.some((x) => x.includes('pass2')
        || x.includes('user2') || x.includes('KEY31'))) bad++;
  }
  check('chunk every split ' + j(sample.slice(0, 40)),
    bad === 0, 'bad splits=' + bad);
}
{
  // Sampled 3-way splits (glue + partial in its own chunk).
  const [sample, expected] = samples[0];
  let bad = 0;
  for (let i = 0; i <= sample.length; i += 3) {
    for (let k = i; k <= sample.length; k += 4) {
      const { snaps, out } = runChunks(
        [sample.slice(0, i), sample.slice(i, k), sample.slice(k)],
        'KEY31');
      if (out !== expected
        || snaps.some((x) => x.includes('pass2')
          || x.includes('KEY31'))) bad++;
    }
  }
  check('chunk sampled 3-way splits (glued second scheme)',
    bad === 0, 'bad=' + bad);
  // Every byte split: multibyte glue + multibyte password.
  const buf = Buffer.from('retry éRTMPS://user2:päss2'
    + '@host2/live/KEY31 done\n');
  bad = 0;
  for (let i = 0; i <= buf.length; i++) {
    const { snaps, out } = runChunks(
      [buf.slice(0, i), buf.slice(i)], 'KEY31');
    if (!out.includes('éRTMPS://***@host2/live')
      || /päss|user2|KEY31/.test(out)
      || snaps.some((x) => /päss|user2|KEY31/.test(x))) bad++;
  }
  check('chunk every byte split (multibyte glue/password)',
    bad === 0, 'bad=' + bad);
}

// ---- Healthy prose: over-hold is bounded and flushes exact ----
{
  const { snaps, out } = runChunks(
    ['hello for', ' writing rtm', ' done, stream alarm\n']);
  check('healthy prose over-hold flushes exact',
    snaps[0] === 'hello fo' && snaps[1] === 'hello for writing '
    && out === 'hello for writing rtm done, stream alarm\n',
    j(snaps) + ' ' + j(out));
  const bigProse = 'word '.repeat(40000) + 'rtm';
  const r = runChunks([bigProse, ' done\n']);
  check('large prose held only partial suffix (3 chars)',
    r.snaps[0].length === bigProse.length - 3
    && r.out === bigProse + ' done\n',
    'snapLen=' + r.snaps[0].length);
  check('healthy complete URL + prose not held',
    rtmpHoldbackLength('push rtmp://host/live/key done ok fine')
      === 0);
}

// ---- Cap: partial suffix held even past the 16K token cap ----
{
  const big = 'rtmp://host/live/' + 'k'.repeat(20000) + ')RTM';
  check('holdback over-cap token still holds partial suffix',
    rtmpHoldbackLength(big) === 3
    && rtmpHoldbackLength('rtmp://host/live/'
      + 'k'.repeat(20000)) === 0);
  const { snaps, out } = runChunks(
    [big, 'P://user2:pass2@host2/live done\n']);
  check('writer over-cap token: split scheme still redacted',
    !snaps[0].endsWith('RTM') && !out.includes('pass2')
    && out.includes(')RTMP://***@host2/live done'),
    j(out.slice(-60)));
}

// ---- Canonical / sanitize: embedded scheme in path ----
check('canonical embedded credential redacted, healthy kept',
  canon('rtmp://host/live/key)rtmp://user2:pass2@host2/live')
    === 'rtmp://host/live/key)rtmp://***@host2/live'
  && canon('rtmp://host/live/key)RTMPS://user2:pass2@host2/live')
    === 'rtmp://host/live/key)RTMPS://***@host2/live'
  && canon('rtmp://host/live/key)rtmp://host2/live/key2')
    === 'rtmp://host/live/key)rtmp://host2/live/key2');
check('canonical embedded: over-block only, idempotent',
  canon('rtmp://host/live/key)rtmp://user2:other2@host2/live')
    === canon('rtmp://host/live/key)rtmp://user2:pass2@host2/live')
  && canon('rtmp://host/live/key)rtmp://user2:pass2@host3/live')
    !== canon('rtmp://host/live/key)rtmp://user2:pass2@host2/live')
  && canon(canon('rtmp://host/live/key)rtmp://user2:pass2@host2/live'))
    === canon('rtmp://host/live/key)rtmp://user2:pass2@host2/live'));
check('canonical main query exactness unchanged',
  canon('rtmp://host/live?token=zz')
    !== canon('rtmp://host/live?token=yy')
  && canon('rtmp://host/live?token=zz').endsWith('token=zz'));
check('sanitize embedded credential redacted',
  sanitizeRtmpUrl('rtmp://host/live/key)rtmp://user2:pass2@host2/live')
    === 'rtmp://host/live/key)rtmp://***@host2/live'
  && sanitizeRtmpUrl('rtmp://host/live/key@foo')
    === 'rtmp://host/live/key@foo');
// Ambiguous fragment before a new scheme: prose may survive,
// but the new scheme's own credential never does.
check('fragment before new scheme: new credential redacted',
  !redact('rtmp://user:pa ss rtmp://user2:pass2@host2/live')
    .includes('pass2'));

// ---- Performance: partial check O(1), scans linear ----
{
  const t0 = Date.now();
  const holds = [
    rtmpHoldbackLength('a'.repeat(500000)),
    rtmpHoldbackLength('r'.repeat(500000)),
    rtmpHoldbackLength('rtmp'.repeat(125000)),
    rtmpHoldbackLength('rtmps:/'.repeat(70000)),
    rtmpHoldbackLength('word '.repeat(100000) + ')RTM'),
    rtmpHoldbackLength(
      'rtmp://host/live/key done '.repeat(20000) + ')RTM'),
  ];
  const big = runChunks(['word '.repeat(100000) + ')RTM',
    'P://user2:pass2@host2/live done\n']);
  const elapsed = Date.now() - t0;
  check('performance linear / bounded hold',
    holds[0] === 0 && holds[1] === 1 && holds[2] === 4
    && holds[3] === 7 && holds[4] === 3 && holds[5] === 3
    && !big.out.includes('pass2') && elapsed < 2000,
    'holds=' + holds.join(',') + ' elapsed=' + elapsed + 'ms');
}

console.log('round31: ' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
