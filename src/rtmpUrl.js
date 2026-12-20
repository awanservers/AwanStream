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

// Round 32 minor: a second scheme nested in the AUTHORITY
// position (rtmp://rtmp://user:pass@host2/live, and the
// Round 32/33: a second scheme nested in the AUTHORITY
// position (rtmp://rtmp://user:pass@host2/live, and the
// rtmps/xrtmp/)rtmp glue variants) parsed as host "rtmp"
// with path "//user:pass@host2/live", so assertValid
// accepted it, canonical/sanitize assembly dropped the
// embedded colon (rtmp//user:pass@...) and leaked the
// password, and redact treated the healthy-looking
// authority "rtmp:" as host:port and left the token
// intact. A scheme-LIKE form is therefore recognised
// everywhere, not only the syntactic rtmps?:// :
// percent-encoded letters/colon/separators (%72tmp,
// r%74mp, rtmp%3A%2F%2F, rtmp%5c%5c without a colon),
// double-percent forms (rtmp%253A%252F%252F), HTML
// entities (rtmp&#58;//, &#114;tmp://, &colon;/&sol;),
// fullwidth letters/colon/slash/backslash (rtmp：／／,
// rtmp＼＼, incl. percent-encoded UTF-8), small/modifier
// colon and slash lookalikes (﹕ ꞉ ∶ ∕ ⁄ ⧵, incl.
// encoded), backslash (rtmp:\\), whitespace/control/ZWSP
// interleaving of any length (tab, space, vtab, formfeed,
// ZWSP, and their percent/entity encodings — WHATWG
// strips tab/newline, other decoders strip the rest),
// and slash-count variants (rtmp:/, rtmp//, rtmp///,
// rtmp:). One table-driven grammar feeds assert,
// canonical, sanitize, redact, targets and the writer
// holdback, so the definition cannot drift between
// surfaces. Only a credential/query-bearing scheme-like
// token is redacted/rejected when the form is
// syntactic-looking, so a healthy host literally named
// "rtmp" (rtmp://rtmp/live, rtmp://rtmp:1935/live),
// healthy embedded URLs and healthy prose stay
// byte-exact; a non-syntactic separator in authority
// position is never a legitimate host, so nested forms
// are rejected on save and redacted in legacy values.
// Round 33: assert iterates EVERY embedded match (a
// healthy first embedded URL no longer covers a second
// credential-bearing one, exact or pseudo, any glue or
// case).
// Round 34: the credential DELIMITERS themselves may be
// encoded (u2%3APASS%40h3, fullwidth ：＠, entities
// &colon;/&commat;/&#58;/&#64;, double-percent
// %253A/%2540, small-colon lookalikes, percent-encoded
// fullwidth) — bearing only recognised a literal ':'/'@',
// so both-encoded forms were accepted on create and
// leaked through canonical/sanitize/redact/targets (one
// literal delimiter already rejected/redacted). Alt
// colon/@ positions now enter the same position index,
// so assert/canonical/sanitize/redact/targets/writer/
// holdback share one delimiter grammar; an alt-colon
// host:port (h3%3A1935, h3&#58;1935) stays healthy and
// exact, and a '#' inside a numeric entity is not a
// fragment (healthy embedded entity forms stay exact
// instead of being rejected/truncated at the '#').
// Round 35: numeric entities may carry any number of
// leading zeros (&#058; &#x003a; &#0114;tmp r&#009;tmp)
// in EVERY grammar position — delimiter, scheme letter /
// colon / separator, interleave — and the two encoding
// layers may cross (entity-percent &#37;3A / &#x25;40 /
// &percnt;3A, percent-entity %26colon%3B / %26#58; /
// %26%2358%3B, entity-entity &#38;colon; / &amp;#64;,
// entity with a percent semicolon &colon%3B / &#58%3B,
// percent hash &%2358;). One table-driven slot builder
// generates every form for a character, so assert /
// canonical / sanitize / redact / targets / writer /
// holdback cannot drift. A healthy entity/cross scheme
// or alt-colon port (incl. outer [::1]%3A1935) stays
// exact and accepted, matching the embedded form.
// Whitespace (any literal delimiter form) around a
// credential colon/@ is part of the credential composite
// (u2 %3A PASS %40 h3, one-sided variants, a fragment
// that is exactly the @ delimiter after a colon-bearing
// fragment); whitespace adjacent to a path separator
// before the key is part of the target composite
// (host/live/ KEY, host /live/KEY). Whitespace as the
// sole separator replacing a delimiter (host/live KEY,
// host word) is a prose boundary, declared consistently
// on every surface, as are entities without ';', triple
// encodings, lookalikes beyond the tables, and anything
// beyond the 16K writer cap.
// Round 36: the cross-encoding builder now generates the
// two-layer forms for EVERY lookalike too (percent-entity
// %26#65306; / %26#65312;, entity-entity &#38;ratio; /
// &#38;#65306;, entity-percent UTF-8 &#37;ef%bc%9a,
// small-lookalike UTF-8, double-percent UTF-8), in every
// slot (scheme letters, colon/@, separators) and for the
// non-ASCII interleave whitespace (entity-percent NBSP
// &#37;c2%a0). Encoded whitespace around a credential
// colon/@ is the same composite as literal whitespace
// (u2&#0032;:PASS&#0032;@h3, cross entity-amp /
// entity-percent, hex tab, NBSP): canonical/sanitize
// redact the outer form instead of leaking it through
// WHATWG assembly, and a healthy encoded/literal
// whitespace port (h3&#32;:&#32;1935, h3 : 1935, outer
// and embedded) stays exact and accepted. A healthy
// entity-amp scheme (&#38;#114;tmp://) is exact: the
// '#' of the inner entity is not a fragment.
// Round 37: healthy whitespace authority forms that
// were exact embedded but rejected / drifted outer —
// empty port (h3 :/live, h3:&#32;/live), trailing
// whitespace after the host ([::1]&#32;/live), a
// percent-encoded host letter with a whitespace port
// (h%33 : 1935), leading whitespace before the host —
// share one healthy-authority parser, so assert /
// canonical / sanitize / redact / targets match the
// embedded form byte-exact; a literal ZWSP (or kin)
// in a healthy port/host/path no longer percent-
// encodes in sanitize. Credential companions
// (u2 : PASS @h3, h3 : PASS, h3:19<ZWSP>35) still
// reject / hide on every surface.
// Round 38: the FIRST entity of a cross form may be
// terminated by %3B instead of ';' (&#38%3Bcommat;,
// &amp%3B#64;, &#x26%3Bcommat;, %26%3Bcommat;,
// &%2338%3Bcommat;), the entity body itself may be
// percent-encoded (%26%23%36%34; is &#64;), and every
// entity terminator in the grammar — first, final,
// single, interleave — may be percent (%3B), entity
// (&#59; / &semi;) or double-percent (%253B). One
// SEMI table + one body builder feed every slot
// (scheme letters, colon/@, separators, interleave),
// the generic entity span (query/fragment scan and
// the target boundary scan, which must skip the whole
// cross unit through its final terminator, literal
// ';' included, never stop at the inner %3B), assert,
// canonical, sanitize, redact, targets and writer.
// A healthy percent-UTF8 whitespace before the port
// colon (h3%c2%a0:1935, ZWSP/ideographic/em kin,
// h%33 variant) is interleave, not host bytes, so
// canonical keeps the port and stays distinct, exact
// like the embedded form. Literal whitespace after
// the port digits before a password fragment
// (h3:1935 PASS/live) is the same credential
// companion as the entity/ZWSP/percent form; plain
// prose after a port (h3:1935 done) stays exact.
// Round 39: the terminator grammar is recursive and
// the percent-encoded-body rule applies to EVERY
// entity construction, not only the final slot body.
// One builder generates every entity prefix (amp /
// semi / percnt / slot / interleave): the '&' may be
// percent (%26, its digits percent-encoded too), the
// body may be named or numeric (dec/hex, leading
// zeros), and every body character — named letters
// (either case: &%43ommat; is &commat;), digits,
// 'x', hex letters (&#x3%41; is &#x3A;), '#' — may
// itself be percent-encoded (&#%33%38;commat;,
// &%61mp;commat;, &commat&#%35%39;, &#38;%6ebsp;).
// A terminator is up to 8 semi/percnt entity
// prefixes over a base terminator (';', %3B, %253B,
// each percent digit itself percent-encodable),
// followed by the percent prefixes' '3B' tails
// (likewise percent-encodable): &commat&#59%253B,
// &commat&semi%253B, &commat&#59&#59;,
// &commat&#37&#59;3B and &commat&#37%253B3B are one
// '@' form in every position (scheme colon, first
// cross entity, interleave, @, colon, separator,
// key/fragment boundary). The '3B' tail count is
// not tied to the percent-prefix count — a regex
// cannot count — so a terminator-shaped over-accept
// (&colon&#37;1935, &colon&#59;3B1935) is treated
// as the delimiter it resembles: healthy ports stay
// exact and distinct (raw form preserved), and a
// credential companion is hidden, never shown. That
// is the declared sisa of the recursive terminator,
// together with the older ones (triple encodings
// beyond these two layers, entities with no
// terminator at all, lookalikes beyond the tables,
// beyond the 16K writer cap). Prefix nesting is
// bounded at 8 layers: an unbounded prefix run
// with no base terminator backtracks quadratically
// in a regex, and linear matching on dense logs is
// worth more than a ninth terminator layer — that
// bound is declared, not hidden.
// Slot forms are combined (base + lookalikes share
// one body/tail alternation) so the richer prefix
// grammar stays linear in size and matching time
// instead of multiplying per lookalike.
function pctUtf8(ch) {
  return [...Buffer.from(ch, 'utf8')]
    .map((b) => '%' + b.toString(16).padStart(2, '0')).join('');
}
function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
// One character, literal or percent-encoded. A digit
// shares its suffix with its percent form ('5' /
// '%35' = (?:%3)?5); a letter's percent form is
// case-insensitive in both spellings ('c' / '%63' /
// '%43'), matching the literal named-entity case
// rule, so &%43ommat; and &COMMAT; agree.
function pctCharSource(ch) {
  if (ch >= '0' && ch <= '9') return '(?:%3)?' + ch;
  const hex = ch.codePointAt(0).toString(16).padStart(2, '0');
  if (/[a-z]/i.test(ch)) {
    const first = Number(hex[0]);
    return '(?:' + ch + '|%[' + (first - 2) + first + ']'
      + hex[1] + ')';
  }
  return '(?:' + escapeRegExp(ch) + '|%' + hex + ')';
}
// A percent-encoding tail ('3a', 'ef%bc%9a') whose
// every character may itself be percent-encoded:
// &#37;%63%32%a0 is the entity-percent NBSP tail,
// %%33A is %3A with a percent-encoded digit.
function pctSeqSource(seq) {
  return [...seq].map(pctCharSource).join('');
}
// Entity body (no '&', no terminator) for any of the
// given code points / names: named letters, or
// numeric dec/hex with leading zeros, '#' itself
// percent-encodable (%23). Every body character may
// be percent-encoded, in every position that uses
// this builder — slot, amp, semi, percnt, interleave.
function entityBodySource(cps, nameds) {
  const alts = (nameds || []).map(
    (named) => [...named].map(pctCharSource).join(''));
  if (cps && cps.length) {
    const zeros = '(?:(?:%3)?0)*';
    const numeric = [];
    for (const cp of cps) {
      numeric.push(zeros
        + [...String(cp)].map(pctCharSource).join(''));
      numeric.push(pctCharSource('x') + zeros
        + [...cp.toString(16)].map(pctCharSource).join(''));
    }
    alts.push(pctCharSource('#')
      + '(?:' + numeric.join('|') + ')');
  }
  return '(?:' + alts.join('|') + ')';
}
// Entity prefix: '&' literal or percent (%26, digits
// percent-encodable), then the body. One builder for
// the amp prefix (&#38 / &amp / &%2338 / %26amp /
// &#%33%38 / &%61mp), the semi/percnt terminator
// prefixes, and the entity-percent prefix.
const RTMP_PCT_AMP_SOURCE =
  '%' + pctCharSource('2') + pctCharSource('6');
function entityPrefixSource(cps, nameds) {
  return '(?:&|' + RTMP_PCT_AMP_SOURCE + ')'
    + entityBodySource(cps, nameds);
}
const RTMP_AMP_PREFIX_SOURCE =
  entityPrefixSource([38], ['amp']);
const RTMP_PERCENT_PREFIX_SOURCE =
  entityPrefixSource([37], ['percnt']);
// One entity terminator, recursive (round 39): any
// number of semi/percnt entity prefixes (each in
// every percent-body / percent-amp spelling) over a
// base terminator, then the '3B' tails. Shared by
// every terminator position in every slot, the
// generic entity span, and the interleave unit, so
// a nested terminator cannot drift by surface.
const RTMP_SEMI_TAIL_SOURCE =
  pctCharSource('3') + pctCharSource('b');
const RTMP_SEMI_SOURCE =
  '(?:(?:' + entityPrefixSource([59, 37], ['semi', 'percnt'])
  + '){0,8}(?:;|%(?:' + pctCharSource('2') + pctCharSource('5')
  + ')?' + RTMP_SEMI_TAIL_SOURCE + ')(?:'
  + RTMP_SEMI_TAIL_SOURCE + ')*)';
// Regex source for one grammar slot: literal /
// lookalikes, percent and double-percent (tail
// characters percent-encodable), entity-percent,
// percent-entity, amp-cross and single entity —
// base character and lookalikes combined into one
// body/tail alternation (round 39 size/perf).
function slotSource(spec, includeLiteral, encodedOnly) {
  const chars = spec.chars;
  const lookalikes = spec.lookalikes || [];
  const cps = [...chars, ...lookalikes]
    .map((ch) => ch.codePointAt(0));
  const body = entityBodySource(cps, spec.named || []);
  const tails = [...chars, ...lookalikes]
    .map((ch) => (ch.codePointAt(0) < 128
      ? ch.codePointAt(0).toString(16).padStart(2, '0')
      : pctUtf8(ch).slice(1)))
    .sort((a, b) => b.length - a.length);
  const tailSource = '(?:'
    + tails.map(pctSeqSource).join('|') + ')';
  const parts = [
    // Entity-percent: &#37;40, &#37%3B40, &percnt&#59;40,
    // %26percnt;40, tail characters percent-encoded.
    RTMP_PERCENT_PREFIX_SOURCE + RTMP_SEMI_SOURCE + tailSource,
    // Percent-entity / amp-cross / single entity,
    // factored over one body + final terminator:
    // %26commat; %26%3Bcommat; %26;commat;
    // &#38;commat; &#38%3Bcommat; &amp%3B#64;
    // &%2338%3Bcommat; &#%33%38;commat; &commat;
    // &commat&#59%253B &#64&#59; &%2364; &%43ommat;
    '(?:' + RTMP_PCT_AMP_SOURCE + '(?:' + RTMP_SEMI_SOURCE
      + ')?|' + RTMP_AMP_PREFIX_SOURCE + RTMP_SEMI_SOURCE
      + '|&)' + body + RTMP_SEMI_SOURCE,
    // Double-percent then plain percent, every tail
    // character percent-encodable (%253A, %%33A).
    ...tails.map((seq) => '%' + pctCharSource('2')
      + pctCharSource('5')
      + pctSeqSource(seq.replace(/%/g, '%25'))),
    ...tails.map((seq) => '%' + pctSeqSource(seq)),
  ];
  // Literal / lookalike first: their first character
  // is disjoint from every encoded form ('&' / '%'),
  // so exact schemes and separators match without
  // trying the whole cross grammar at every slot
  // position on dense logs.
  const literalParts = encodedOnly ? [] : [
    ...(includeLiteral ? chars.map(escapeRegExp) : []),
    ...lookalikes.map(escapeRegExp),
  ];
  return '(?:' + [...literalParts, ...parts].join('|') + ')';
}
function makeSlot(spec) {
  const source = slotSource(spec, true);
  const encodedSource = slotSource(spec, false, true);
  return {
    source,
    altSource: slotSource(spec, false),
    encodedSource,
    encodedSticky: new RegExp(encodedSource, 'iy'),
    sticky: new RegExp(source, 'iy'),
    namedEntities: [
      ...(spec.named || []), 'amp', 'percnt', 'semi',
    ],
  };
}
function letterSlot(lower, fullLower, fullUpper) {
  return makeSlot({
    chars: [lower, lower.toUpperCase()],
    lookalikes: [fullLower, fullUpper],
  });
}
const RTMP_LETTER_SLOTS = {
  r: letterSlot('r', '\uFF52', '\uFF32'),
  t: letterSlot('t', '\uFF54', '\uFF34'),
  m: letterSlot('m', '\uFF4D', '\uFF2D'),
  p: letterSlot('p', '\uFF50', '\uFF30'),
  s: letterSlot('s', '\uFF53', '\uFF33'),
};
const RTMP_COLON_SLOT = makeSlot({
  chars: [':'], named: ['colon', 'ratio'],
  lookalikes: ['\uFF1A', '\uFE55', '\uA789', '\u2236'],
});
const RTMP_AT_SLOT = makeSlot({
  chars: ['@'], named: ['commat'],
  lookalikes: ['\uFF20', '\uFE6B'],
});
const RTMP_SLASH_SLOT = makeSlot({
  chars: ['/'], named: ['sol', 'frasl'],
  lookalikes: ['\uFF0F', '\u2215', '\u2044'],
});
const RTMP_BACKSLASH_SLOT = makeSlot({
  chars: ['\\'], named: ['bsol'],
  lookalikes: ['\uFF3C', '\u29F5'],
});
const RTMP_SEPARATOR_SOURCE = '(?:' + RTMP_SLASH_SLOT.source
  + '|' + RTMP_BACKSLASH_SLOT.source + ')';
const RTMP_SEPARATOR_SLOT = {
  source: RTMP_SEPARATOR_SOURCE,
  sticky: new RegExp(RTMP_SEPARATOR_SOURCE, 'iy'),
  namedEntities: ['sol', 'bsol', 'frasl', 'amp', 'percnt', 'semi'],
};
// Non-literal colon/@ alternatives with classification.
const RTMP_DELIM_ALT_RE = new RegExp(
  '(?<colon>' + RTMP_COLON_SLOT.altSource + ')'
  + '|(?<at>' + RTMP_AT_SLOT.altSource + ')', 'gi');
// Generic entity / cross-encoding unit: one span
// through its final terminator, whatever form each
// terminator takes (nested included, round 39).
// Cross forms first: &#38%3Bcommat; and
// &#%33%38;commat; are ONE unit; matching the amp
// entity alone would expose the final literal ';'
// as a boundary/fragment and leak the key/password
// before it. Shared by the position index, the
// query scan and the target boundary scan in
// logRedactor, so the span cannot drift.
const RTMP_ENTITY_BODY_SOURCE =
  '(?:(?:[a-z]|%[0-9a-f]{2})+'
  + '|#(?:[0-9a-fx]|%[0-9a-f]{2})+'
  + '|%23(?:[0-9a-fx]|%[0-9a-f]{2})+)';
const RTMP_ENTITY_SOURCE =
  '(?:' + RTMP_AMP_PREFIX_SOURCE + RTMP_SEMI_SOURCE
  + RTMP_ENTITY_BODY_SOURCE + RTMP_SEMI_SOURCE
  + '|' + RTMP_PCT_AMP_SOURCE + '(?:' + RTMP_SEMI_SOURCE
  + ')?' + RTMP_ENTITY_BODY_SOURCE + RTMP_SEMI_SOURCE
  + '|' + RTMP_PERCENT_PREFIX_SOURCE + RTMP_SEMI_SOURCE
  + '(?:[0-9a-f]{2}|%[0-9a-f]{2})+'
  + '|&' + RTMP_ENTITY_BODY_SOURCE + RTMP_SEMI_SOURCE + ')';
// Encoded-only sticky classifiers for the index
// candidate scan: literal separators and lookalikes
// are one-char table lookups, only a '%'/'&'
// candidate pays for the cross grammar, in
// colon/@/separator/entity order. A '#' inside any
// of these spans is not a fragment.
const RTMP_SEP_ENCODED_STICKY = new RegExp(
  '(?:' + RTMP_SLASH_SLOT.encodedSource
  + '|' + RTMP_BACKSLASH_SLOT.encodedSource + ')', 'iy');
const RTMP_ENTITY_STICKY =
  new RegExp(RTMP_ENTITY_SOURCE, 'iy');
const RTMP_ALT_CANDIDATE_RE =
  /[%&\/\\\uFF1A\uFE55\uA789\u2236\uFF20\uFE6B\uFF0F\uFF3C\u2215\u2044\u29F5]/g;
const RTMP_SEP_LITERAL = '/\\\uFF0F\uFF3C\u2215\u2044\u29F5';
const RTMP_COLON_LOOKALIKE = '\uFF1A\uFE55\uA789\u2236';
const RTMP_AT_LOOKALIKE = '\uFF20\uFE6B';
function stickyLengthAt(sticky, s, pos) {
  sticky.lastIndex = pos;
  const m = sticky.exec(s);
  return m ? m[0].length : 0;
}
function colonLengthAt(s, pos) {
  return stickyLengthAt(RTMP_COLON_SLOT.sticky, s, pos) || 1;
}
function sepLengthAt(s, pos) {
  if (pos >= s.length) return 0;
  const ch = s[pos];
  if (!'/\\\uFF0F\uFF3C\u2215\u2044\u29F5%&'.includes(ch)) return 0;
  return stickyLengthAt(RTMP_SEPARATOR_SLOT.sticky, s, pos);
}
// Delimiter (colon/@, literal or alt) starting at pos:
// { kind, len } or null.
function delimAt(s, pos) {
  if (pos >= s.length) return null;
  if (s[pos] === ':') return { kind: 'colon', len: 1 };
  if (s[pos] === '@') return { kind: 'at', len: 1 };
  const ch = s[pos];
  if (!'%&\uFF1A\uFE55\uA789\u2236\uFF20\uFE6B'.includes(ch)) {
    return null;
  }
  const colonLen = stickyLengthAt(RTMP_COLON_SLOT.sticky, s, pos);
  if (colonLen) return { kind: 'colon', len: colonLen };
  const atLen = stickyLengthAt(RTMP_AT_SLOT.sticky, s, pos);
  if (atLen) return { kind: 'at', len: atLen };
  return null;
}
// First '@' (literal or alt) in a short chunk, or -1.
function firstAtIn(chunk) {
  let best = chunk.indexOf('@');
  RTMP_DELIM_ALT_RE.lastIndex = 0;
  let m;
  while ((m = RTMP_DELIM_ALT_RE.exec(chunk)) !== null) {
    if (best !== -1 && m.index >= best) break;
    if (m.groups.at !== undefined) {
      best = m.index;
      break;
    }
  }
  return best;
}
// Last '@' (literal or alt) starting before `bound`:
// { pos, len } or null.
function lastAtBefore(s, bound) {
  let found = null;
  const lit = s.slice(0, bound).lastIndexOf('@');
  if (lit !== -1) found = { pos: lit, len: 1 };
  RTMP_DELIM_ALT_RE.lastIndex = 0;
  let m;
  while ((m = RTMP_DELIM_ALT_RE.exec(s)) !== null) {
    if (m.index >= bound) break;
    if (m.groups.at !== undefined
      && (!found || m.index > found.pos)) {
      found = { pos: m.index, len: m[0].length };
    }
  }
  return found;
}
// Interleave unit: one literal whitespace/control/ZWSP
// character, or its percent / double-percent / HTML
// entity (leading zeros allowed) / cross-encoding form.
// Runs of units may be any length (round 33: a >64-char
// tab run inside a partial scheme is held whole, up to
// the writer cap).
const RTMP_IL_DEC =
  '(?:[0-9]|[12][0-9]|3[0-2]|12[7-9]|1[3-5][0-9]'
  + '|160|5760|819[2-9]|820[0-7]|823[239]|8287|12288|65279)';
const RTMP_IL_HEX =
  '(?:[0-9a-f]|1[0-9a-f]|20|7f|8[0-9a-f]|9[0-9a-f]'
  + '|a0|1680|200[0-9a-f]|202[89f]|205f|3000|feff)';
const RTMP_IL_NAMED =
  '(?:Tab|NewLine|nbsp|ensp|emsp|thinsp|zwnj|zwj)';
const RTMP_IL_ASCII_HEX2 =
  '(?:0[0-9a-f]|1[0-9a-f]|20|7f|8[0-9a-f]|9[0-9a-f])';
// Percent-UTF8 tails (after the first '%') of the
// non-ASCII interleave whitespace: NBSP, ogham, en/em
// spaces, ZWSP/ZWNJ/ZWJ, line/para sep, narrow NBSP,
// word joiner, medium math space, ideographic, BOM.
const RTMP_IL_UTF8_TAIL =
  '(?:c2%a0|e1%9a%80|e2%(?:80%(?:8[0-9a-d]|a[89f])'
  + '|81%(?:a0|9f))|e3%80%80|ef%bb%bf)';
// Round 39: a whitespace pattern with every literal
// character percent-encodable (&#%33%32; is &#32;,
// &%6ebsp; is &nbsp;, &#37;%32%30 and
// &#37;%63%32%a0 are the entity-percent space/NBSP
// tails, %%32%30 is %20). Character classes gain
// their percent-encoded members; the value sets
// themselves do not change, so a non-whitespace
// entity (&#64;, &commat;) is never interleave.
function pctClassSource(cls) {
  const chars = new Set();
  for (let i = 0; i < cls.length; i++) {
    if (cls[i + 1] === '-' && i + 2 < cls.length) {
      for (let c = cls.charCodeAt(i); c <= cls.charCodeAt(i + 2); c++) {
        chars.add(String.fromCharCode(c));
      }
      i += 2;
    } else {
      chars.add(cls[i]);
    }
  }
  const digits = [...chars].filter((c) => c >= '0' && c <= '9');
  const letters = [...chars].filter((c) => /[a-z]/i.test(c));
  const alts = ['[' + cls + ']'];
  if (digits.length) alts.push('%3[' + digits.join('') + ']');
  for (const [lo, hi, pair] of [[97, 111, '46'], [112, 122, '57']]) {
    const seconds = letters
      .filter((c) => c.charCodeAt(0) >= lo && c.charCodeAt(0) <= hi)
      .map((c) => c.charCodeAt(0).toString(16)[1]);
    if (seconds.length) {
      alts.push('%[' + pair + '][' + [...new Set(seconds)].join('') + ']');
    }
  }
  return '(?:' + alts.join('|') + ')';
}
function pctPatternSource(pattern) {
  let out = '';
  for (let i = 0; i < pattern.length; i++) {
    if (pattern.startsWith('(?:', i)) { out += '(?:'; i += 2; continue; }
    const ch = pattern[i];
    if (ch === '[') {
      const end = pattern.indexOf(']', i);
      out += pctClassSource(pattern.slice(i + 1, end));
      i = end;
    } else if (/[0-9a-z%]/i.test(ch)) {
      out += pctCharSource(ch);
    } else {
      out += ch;
    }
  }
  return out;
}
// Whitespace body shared by the entity forms below:
// named, or numeric dec/hex with leading zeros,
// every character percent-encodable (round 39).
const RTMP_IL_BODY_SOURCE =
  '(?:' + pctPatternSource(RTMP_IL_NAMED)
  + '|' + pctCharSource('#')
  + '(?:(?:(?:%3)?0)*' + pctPatternSource(RTMP_IL_DEC)
  + '|' + pctCharSource('x') + '(?:(?:%3)?0)*'
  + pctPatternSource(RTMP_IL_HEX) + '))';
const RTMP_IL_TAIL_SOURCE =
  '(?:' + pctPatternSource(RTMP_IL_ASCII_HEX2)
  + '|' + pctPatternSource(RTMP_IL_UTF8_TAIL) + ')';
const RTMP_INTERLEAVE_UNIT_SOURCE =
  '(?:[\\s\\u0000-\\u001f\\u007f-\\u009f\\u200b-\\u200d\\u2060]'
  // Entity-percent, terminator any SEMI form, tail
  // characters percent-encoded (&#37;20, &#37%3Bc2%a0,
  // &percnt&#59;20, &#37;%32%30, &#37;%63%32%a0).
  + '|' + RTMP_PERCENT_PREFIX_SOURCE + RTMP_SEMI_SOURCE
  + RTMP_IL_TAIL_SOURCE
  // Percent-entity / amp-cross / single entity,
  // factored over one body + final terminator
  // (%26nbsp; %26%3B#32; &#38%3B#32; &amp%3Bnbsp;
  // &#38;%6ebsp; &#%33%32; &#32&#59%253B &nbsp%253B).
  + '|(?:' + RTMP_PCT_AMP_SOURCE + '(?:' + RTMP_SEMI_SOURCE
  + ')?|' + RTMP_AMP_PREFIX_SOURCE + RTMP_SEMI_SOURCE
  + '|&)' + RTMP_IL_BODY_SOURCE + RTMP_SEMI_SOURCE
  // Double-percent then plain percent, tail
  // characters percent-encoded (%2520, %20, %%32%30,
  // %25c2%25a0, %c2%a0).
  + '|%' + pctCharSource('2') + pctCharSource('5')
  + RTMP_IL_TAIL_SOURCE
  + '|%' + RTMP_IL_TAIL_SOURCE + ')';
const RTMP_INTERLEAVE_SOURCE =
  '(?:' + RTMP_INTERLEAVE_UNIT_SOURCE + '*)';
const RTMP_INTERLEAVE_UNIT_STICKY =
  new RegExp(RTMP_INTERLEAVE_UNIT_SOURCE, 'iy');
const RTMP_INTERLEAVE_UNIT_GLOBAL =
  new RegExp(RTMP_INTERLEAVE_UNIT_SOURCE, 'gi');
const RTMP_SCHEME_LIKE_SOURCE =
  RTMP_LETTER_SLOTS.r.source + RTMP_INTERLEAVE_SOURCE
  + RTMP_LETTER_SLOTS.t.source + RTMP_INTERLEAVE_SOURCE
  + RTMP_LETTER_SLOTS.m.source + RTMP_INTERLEAVE_SOURCE
  + RTMP_LETTER_SLOTS.p.source
  + '(?:' + RTMP_INTERLEAVE_SOURCE
  + RTMP_LETTER_SLOTS.s.source + ')?'
  + RTMP_INTERLEAVE_SOURCE
  + '(?:' + RTMP_COLON_SLOT.source
  + '(?:' + RTMP_INTERLEAVE_SOURCE + RTMP_SEPARATOR_SOURCE + ')*'
  + '|' + RTMP_SEPARATOR_SOURCE
  + '(?:' + RTMP_INTERLEAVE_SOURCE + RTMP_SEPARATOR_SOURCE + ')*)'
  + RTMP_INTERLEAVE_SOURCE;
function rtmpSchemeLikeRe() {
  return new RegExp(RTMP_SCHEME_LIKE_SOURCE, 'gi');
}
function isExactRtmpScheme(text) {
  return /^rtmps?:\/\/$/i.test(text);
}
function isNonSyntacticSchemeLike(text) {
  // Syntactic = ASCII letters + optional ASCII colon +
  // ASCII slashes only (rtmp:/, rtmp//, rtmp:). Anything
  // else (backslash, percent, entity, fullwidth,
  // interleave, lookalike) is a decoder form.
  return !/^rtmps?:?\/*$/i.test(text);
}

// Position index over one text so bearing/analysis
// queries for many scheme-like matches in one chunk stay
// O(log n) each instead of rescanning the chunk tail per
// match (glued healthy pseudo URLs were quadratic).
const RTMP_SPECIAL_RE =
  /[\/@:?#\]\\\s\u0000-\u001f\u007f-\u009f"'<>`]/g;
const RTMP_EXACT_SCHEME_RE = /rtmps?:\/\//gi;
// Last-index cache (round 38 perf): redact, targets
// and composite scans rebuild the index over the same
// text several times per call. The index is
// deterministic for a string; its only mutations are
// memo/horizon fields that are valid to share.
let rtmpIndexCache = { s: null, index: null };
function buildRtmpIndex(s) {
  if (s === rtmpIndexCache.s) return rtmpIndexCache.index;
  const index = {
    slash: [], at: [], colon: [], query: [], close: [],
    delim: [], backslash: [], exactStarts: [],
    colonLen: new Map(), atLen: new Map(),
    sepEnds: new Set(), sepStarts: [], altEndKind: new Map(),
    altStarts: [], altEnds: [],
    nextNonDigit: null,
    compMemo: new Map(), compFailFrom: Infinity, compFailUntil: 0,
  };
  // Alt colon/@/separator positions (with lengths) join
  // the same index, so every bearing / analysis / split
  // query sees encoded delimiters (round 34/35). Spans
  // also mark '#' characters that belong to an entity /
  // cross form and are not fragment starts.
  let m;
  RTMP_ALT_CANDIDATE_RE.lastIndex = 0;
  while ((m = RTMP_ALT_CANDIDATE_RE.exec(s)) !== null) {
    const pos = m.index;
    const ch = m[0];
    let kind = null;
    let len = 0;
    if (RTMP_SEP_LITERAL.includes(ch)) {
      kind = 'sep'; len = 1;
    } else if (RTMP_COLON_LOOKALIKE.includes(ch)) {
      kind = 'colon'; len = 1;
    } else if (RTMP_AT_LOOKALIKE.includes(ch)) {
      kind = 'at'; len = 1;
    } else if ((len = stickyLengthAt(
      RTMP_COLON_SLOT.encodedSticky, s, pos))) {
      kind = 'colon';
    } else if ((len = stickyLengthAt(
      RTMP_AT_SLOT.encodedSticky, s, pos))) {
      kind = 'at';
    } else if ((len = stickyLengthAt(
      RTMP_SEP_ENCODED_STICKY, s, pos))) {
      kind = 'sep';
    } else if ((len = stickyLengthAt(
      RTMP_ENTITY_STICKY, s, pos))) {
      kind = 'entity';
    } else {
      continue;
    }
    const end = pos + len;
    index.altStarts.push(pos);
    index.altEnds.push(end);
    if (kind === 'colon') {
      index.colon.push(pos);
      index.colonLen.set(pos, len);
      index.altEndKind.set(end, 'colon');
    } else if (kind === 'at') {
      index.at.push(pos);
      index.atLen.set(pos, len);
      index.altEndKind.set(end, 'at');
    } else if (kind === 'sep') {
      index.sepStarts.push(pos);
      index.sepEnds.add(end);
      index.altEndKind.set(end, 'sep');
    }
    if (len > 1) RTMP_ALT_CANDIDATE_RE.lastIndex = end;
  }
  const inAltSpan = (pos) => {
    let lo = 0;
    let hi = index.altStarts.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (index.altStarts[mid] <= pos) lo = mid + 1;
      else hi = mid;
    }
    return lo > 0 && pos < index.altEnds[lo - 1];
  };
  RTMP_SPECIAL_RE.lastIndex = 0;
  while ((m = RTMP_SPECIAL_RE.exec(s)) !== null) {
    const ch = m[0];
    if (ch === '/') index.slash.push(m.index);
    else if (ch === '@') index.at.push(m.index);
    else if (ch === ':') index.colon.push(m.index);
    else if (ch === '?' || ch === '#') {
      if (ch === '?' || !inAltSpan(m.index)) {
        index.query.push(m.index);
      }
    }
    else if (ch === ']') index.close.push(m.index);
    else if (ch === '\\') index.backslash.push(m.index);
    else index.delim.push(m.index);
  }
  index.colon.sort((a, b) => a - b);
  index.at.sort((a, b) => a - b);
  RTMP_EXACT_SCHEME_RE.lastIndex = 0;
  while ((m = RTMP_EXACT_SCHEME_RE.exec(s)) !== null) {
    index.exactStarts.push(m.index);
  }
  if (s.length <= 1048576) rtmpIndexCache = { s, index };
  return index;
}
// First '?'/'#' that is really query/fragment, not the
// '#' inside an entity / cross-encoding form (&#058;,
// %26#58;, &#38;#64;, &%2358; — round 35).
function findRtmpQueryStart(s, from) {
  // Fast path (round 38 perf): only a '#' inside an
  // entity / cross unit is not a fragment, so scan
  // literal '?'/'#' positions and, for a '#', try the
  // nearest '&'/'%' entity starts before it. A unit
  // covering the '#' is skipped whole; anything else
  // is a real query/fragment, without running the
  // full alt grammar over every character.
  let pos = from || 0;
  for (;;) {
    const q = s.indexOf('?', pos);
    const h = s.indexOf('#', pos);
    if (h === -1) return q;
    if (q !== -1 && q < h) return q;
    let coveredEnd = -1;
    let cand = h;
    for (let tries = 0; tries < 8 && cand > pos; tries++) {
      const amp = s.lastIndexOf('&', cand - 1);
      const pct = s.lastIndexOf('%', cand - 1);
      cand = Math.max(amp, pct);
      if (cand < pos) break;
      const len = stickyLengthAt(RTMP_ENTITY_STICKY, s, cand)
        || stickyLengthAt(RTMP_COLON_SLOT.encodedSticky, s, cand)
        || stickyLengthAt(RTMP_AT_SLOT.encodedSticky, s, cand)
        || stickyLengthAt(RTMP_SEP_ENCODED_STICKY, s, cand);
      if (len && cand + len > h) { coveredEnd = cand + len; break; }
    }
    if (coveredEnd === -1) return h;
    pos = coveredEnd;
  }
}
function firstPosAtLeast(arr, x) {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] < x) lo = mid + 1; else hi = mid;
  }
  return lo < arr.length ? arr[lo] : Infinity;
}
function lastPosBefore(arr, x) {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] < x) lo = mid + 1; else hi = mid;
  }
  return lo > 0 ? arr[lo - 1] : -Infinity;
}
function digitsRange(s, start, end, index) {
  if (end - start > 64 && index) {
    if (!index.nextNonDigit) {
      const arr = new Int32Array(s.length + 1);
      arr[s.length] = s.length;
      for (let i = s.length - 1; i >= 0; i--) {
        arr[i] = s[i] >= '0' && s[i] <= '9' ? arr[i + 1] : i;
      }
      index.nextNonDigit = arr;
    }
    return index.nextNonDigit[start] >= end;
  }
  for (let i = start; i < end; i++) {
    if (s[i] < '0' || s[i] > '9') return false;
  }
  return true;
}
// Skip whitespace/interleave units (literal or encoded:
// &#32; &#x9; &#160; &nbsp; %20 &#38;#32; &#37;20
// &#37;c2%a0) starting at pos, bounded by end.
function skipInterleave(s, pos, end) {
  let p = pos;
  while (p < end) {
    const ch = s[p];
    if (ch !== '%' && ch !== '&'
      && !/[\s\u0000-\u001f\u007f-\u009f\u200b-\u200d\u2060]/
        .test(ch)) break;
    const len = stickyLengthAt(RTMP_INTERLEAVE_UNIT_STICKY, s, p);
    if (!len || p + len > end) break;
    p += len;
  }
  return p;
}
// s[start..end) is a port: interleave*, digits,
// interleave* (round 36: encoded whitespace around the
// port colon is the same healthy form as literal).
function portDigitsRange(s, start, end, index) {
  const digitStart = skipInterleave(s, start, end);
  let digitEnd = digitStart;
  while (digitEnd < end && s[digitEnd] >= '0' && s[digitEnd] <= '9') {
    digitEnd++;
  }
  // Empty port (authority exactly 'rtmp:' before the
  // embedded slash) counts as host:port-like, as the old
  // vacuous digitsRange did: it lets the token scan split
  // at the nested scheme instead of collapsing it.
  if (digitEnd === digitStart) return digitStart === end;
  return skipInterleave(s, digitEnd, end) === end;
}
// An encoded (non-literal) interleave unit in s[start..end)?
function hasEncodedInterleave(s, start, end) {
  const slice = s.slice(start, end);
  RTMP_INTERLEAVE_UNIT_GLOBAL.lastIndex = 0;
  let m;
  while ((m = RTMP_INTERLEAVE_UNIT_GLOBAL.exec(slice)) !== null) {
    if (m[0].includes('%') || m[0].includes('&')) return true;
    if (m[0].length === 0) RTMP_INTERLEAVE_UNIT_GLOBAL.lastIndex++;
  }
  return false;
}
// Authority s[e..authEnd) is a healthy host:port /
// [v6]:port form (colon is a port colon, not userinfo)?
// Whitespace (literal or encoded) may surround the colon.
function hostPortRange(s, e, authEnd, colon, index) {
  const colonLen = (pos) => (index && index.colonLen.get(pos))
    || colonLengthAt(s, pos);
  if (s[e] === '[') {
    const close = index
      ? firstPosAtLeast(index.close, e)
      : s.indexOf(']', e);
    if (close >= authEnd) return false;
    const after = skipInterleave(s, close + 1, authEnd);
    if (after === authEnd) return true;
    const portColon = index
      ? firstPosAtLeast(index.colon, after)
      : after;
    return portColon === after
      && portDigitsRange(
        s, after + colonLen(after), authEnd, index);
  }
  if (colon <= e || colon >= authEnd) return false;
  const second = index
    ? firstPosAtLeast(index.colon, colon + colonLen(colon))
    : Infinity;
  if (second < authEnd) return false;
  return portDigitsRange(s, colon + colonLen(colon), authEnd, index);
}
// Does a path separator (any encoding) end right before
// `start`? A syntactic scheme-like form there is a path
// segment (host/rtmp/live/key@foo), not a target.
function prevIsSeparator(s, start, index) {
  if (start <= 0) return false;
  if (index) return index.sepEnds.has(start);
  const prev = s[start - 1];
  if ('/\\\uFF0F\uFF3C\u2215\u2044\u29F5'.includes(prev)) {
    return true;
  }
  for (let i = Math.max(0, start - 160); i < start; i++) {
    if ('%&'.includes(s[i]) && sepLengthAt(s, i) === start - i) {
      return true;
    }
  }
  return false;
}
// Delimiter kind ending exactly at `end` ('colon'/'at'/
// 'sep'), or null. Index-backed for alt forms.
function delimKindEndingAt(s, end, index) {
  if (end <= 0) return null;
  const prev = s[end - 1];
  if (prev === ':') return 'colon';
  if (prev === '@') return 'at';
  if ('/\\\uFF0F\uFF3C\u2215\u2044\u29F5'.includes(prev)) {
    return 'sep';
  }
  if (index) return index.altEndKind.get(end) || null;
  for (let i = Math.max(0, end - 160); i < end; i++) {
    if (!'%&'.includes(s[i])) continue;
    const d = delimAt(s, i);
    if (d && i + d.len === end) return d.kind;
    if (sepLengthAt(s, i) === end - i) return 'sep';
  }
  return null;
}
// Token right after a scheme-like match carries a
// credential or query (user:pass@host, host?token=...)?
function schemeLikeTokenBearing(s, matchEnd, matchText, queryCounts, index) {
  const idx = index || buildRtmpIndex(s);
  const e = matchEnd;
  const chunkEnd = Math.min(
    firstPosAtLeast(idx.delim, e), s.length);
  const firstSlash = firstPosAtLeast(idx.slash, e);
  const authEnd = firstSlash < chunkEnd ? firstSlash : chunkEnd;
  if (queryCounts !== false
    && firstPosAtLeast(idx.query, e) < chunkEnd) return true;
  const at = firstPosAtLeast(idx.at, e);
  const hasAt = at < authEnd;
  const colon = firstPosAtLeast(idx.colon, e);
  const hasColon = colon < authEnd;
  const exact = isExactRtmpScheme(matchText);
  const syntactic = !exact && !isNonSyntacticSchemeLike(matchText);
  if (syntactic && prevIsSeparator(s, e - matchText.length, idx)) {
    // Path segment: only a user:pass@ pair counts, so a
    // segment named rtmp with a key@foo after it, or a
    // username-only segment, stays exact.
    return hasAt && hasColon && colon < at;
  }
  // Exact / decoder form, or a syntactic form standing as
  // its own target (start, glue, prose): any credential
  // counts, including user@host and an incomplete
  // user:pass with no '@' yet (writer composite).
  if (hasAt
    || (hasColon && !hostPortRange(s, e, authEnd, colon, idx))) {
    return true;
  }
  // Round 35: whitespace around the credential colon/@
  // (u2 %3A PASS %40 h3) splits the authority into
  // fragments; the composite state machine decides.
  if (chunkEnd >= s.length || firstSlash < chunkEnd) return false;
  const comp = compositeTokenInfo(s, e, idx);
  return comp.credential
    || (queryCounts !== false && comp.query);
}
// Round 35 composite token: whitespace/delimiter runs
// around a credential colon/@ (u2 %3A PASS %40 h3/live,
// one-sided variants, a fragment that is exactly the @
// delimiter after a colon-bearing fragment) or adjacent
// to a path separator before the key (host/live/ KEY,
// host /live/KEY, h3 : 1935/live/KEY, ***@ h3/live/KEY)
// are part of the token, not a prose boundary. One state
// machine feeds bearing, scan extension, holdback and
// target pieces. structuralEnd is the delimiter/
// separator-adjacent extent (target key blanking); end
// is the credential/query extent (redaction). A healthy
// whitespace port (h3 : 1935/live) is complete and exact;
// whitespace replacing a delimiter (host/live KEY) is a
// prose boundary. Linear: fragment lookups are index
// binary searches, results memoised per index, and a
// failed bare/password lookahead records its horizon so
// later candidates inside it do not rescan the tail.
function relevantColonIn(s, start, end, idx) {
  let from = start;
  if (s[start] === '[') {
    const close = firstPosAtLeast(idx.close, start);
    if (close < end) from = close + 1;
    else return -1;
  }
  const colon = firstPosAtLeast(idx.colon, from);
  return colon < end ? colon : -1;
}
function compositeTokenInfo(s, e, idx) {
  const index = idx || buildRtmpIndex(s);
  if (index.compMemo.has(e)) return index.compMemo.get(e);
  const chunkEnd = Math.min(
    firstPosAtLeast(index.delim, e), s.length);
  const firstSlash = firstPosAtLeast(index.slash, e);
  const firstSep = firstPosAtLeast(index.sepStarts, e);
  const pathStart = Math.min(
    firstSlash < chunkEnd ? firstSlash : Infinity,
    firstSep < chunkEnd ? firstSep : Infinity);
  const authEnd = pathStart === Infinity ? chunkEnd : pathStart;
  const atPos = firstPosAtLeast(index.at, e);
  const atSeen0 = atPos < authEnd;
  const colonPos = relevantColonIn(s, e, authEnd, index);
  const queryPos = firstPosAtLeast(index.query, e);
  const query0 = queryPos < chunkEnd;
  const finish = (info) => {
    index.compMemo.set(e, info);
    return info;
  };
  if (pathStart !== Infinity) {
    // Authority closed inside the chunk; only separator-
    // adjacent fragments extend the structural extent.
    let structuralEnd = chunkEnd;
    let pos = chunkEnd;
    let prevEndsSep = delimKindEndingAt(s, chunkEnd, index) === 'sep';
    while (pos < s.length && isRtmpDelim(s[pos])) {
      const dEnd = rtmpDelimEnd(s, pos);
      if (dEnd >= s.length) break;
      const cEnd = Math.min(
        firstPosAtLeast(index.delim, dEnd), s.length);
      if (/^rtmps?:\/\//i.test(s.slice(dEnd, dEnd + 9))) break;
      if (!prevEndsSep && !sepLengthAt(s, dEnd)) break;
      structuralEnd = cEnd;
      prevEndsSep = delimKindEndingAt(s, cEnd, index) === 'sep';
      pos = cEnd;
    }
    const credential = atSeen0
      || (colonPos !== -1
        && !hostPortRange(s, e, authEnd, colonPos, index));
    return finish({
      credential, query: query0, complete: true,
      structuralEnd, end: structuralEnd,
    });
  }
  // Failed-lookahead horizon: a bare initial chunk inside
  // a previously scanned prose tail cannot find a
  // credential before the horizon either.
  if (!atSeen0 && colonPos === -1 && !query0
    && e >= index.compFailFrom && chunkEnd <= index.compFailUntil) {
    return finish({
      credential: false, query: false, complete: false,
      structuralEnd: chunkEnd, end: chunkEnd,
    });
  }
  let phase;
  let credential = false;
  if (atSeen0) {
    credential = true;
    phase = delimKindEndingAt(s, chunkEnd, index) === 'at'
      ? 'at' : 'host';
  } else if (colonPos !== -1) {
    const afterStart = colonPos + colonLengthAt(s, colonPos);
    if (skipInterleave(s, afterStart, chunkEnd) >= chunkEnd) {
      phase = 'colon';
    } else if (portDigitsRange(s, afterStart, chunkEnd, index)) {
      phase = 'portDigits';
    } else {
      phase = 'password';
      credential = true;
    }
  } else {
    phase = 'bare';
  }
  // Round 38: a portDigits initial chunk inside a
  // previously scanned prose tail (plain fragments
  // after the port, no '@'/path proof before the
  // horizon) is healthy prose too; without this the
  // password-fragment lookahead below rescans the
  // tail per token on dense healthy port logs.
  if (phase === 'portDigits' && !query0
    && e >= index.compFailFrom && chunkEnd <= index.compFailUntil) {
    return finish({
      credential: false, query: false, complete: true,
      structuralEnd: chunkEnd, end: chunkEnd,
    });
  }
  let query = query0;
  // Round 39: a plain fragment after the port digits
  // is an unproven password companion until a later
  // '@', path, separator or literal query/fragment
  // fragment proves it (h3:1935 PASS?token=1,
  // h3:1935 PASS word#frag — the entity/percent
  // whitespace spellings are one chunk and already
  // credential). Plain prose (h3:1935 done ok) never
  // proves it and stays exact.
  let portPending = false;
  let structuralEnd = chunkEnd;
  let end = chunkEnd;
  let complete = false;
  let horizon = -1;
  let pos = chunkEnd;
  // Process the content after a colon inside a fragment:
  // returns the phase after it. `fragEnd` bounds digits.
  const afterColonPhase = (colonAt, fragEnd, pathAt) => {
    const afterStart = colonAt + colonLengthAt(s, colonAt);
    const afterEnd = pathAt === -1 ? fragEnd : pathAt;
    if (skipInterleave(s, afterStart, afterEnd) >= afterEnd) {
      return pathAt === -1 ? 'colon' : 'path';
    }
    if (portDigitsRange(s, afterStart, afterEnd, index)) {
      return pathAt === -1 ? 'portDigits' : 'path';
    }
    credential = true;
    return pathAt === -1 ? 'password' : 'path';
  };
  while (pos < s.length && isRtmpDelim(s[pos])) {
    const dEnd = rtmpDelimEnd(s, pos);
    if (dEnd >= s.length) { pos = s.length; break; }
    const cEnd = Math.min(
      firstPosAtLeast(index.delim, dEnd), s.length);
    if (/^rtmps?:\/\//i.test(s.slice(dEnd, dEnd + 9))) {
      horizon = dEnd;
      break;
    }
    const fragAt = firstPosAtLeast(index.at, dEnd);
    const hasAt = fragAt < cEnd;
    const fragSlash = firstPosAtLeast(index.slash, dEnd);
    const fragSep = firstPosAtLeast(index.sepStarts, dEnd);
    const pathAt = Math.min(
      fragSlash < cEnd ? fragSlash : Infinity,
      fragSep < cEnd ? fragSep : Infinity);
    const hasPath = pathAt !== Infinity;
    const fragQuery = firstPosAtLeast(index.query, dEnd);
    const startsDelim = delimAt(s, dEnd);
    const startsSep = sepLengthAt(s, dEnd) > 0;
    const prevEndsSep = delimKindEndingAt(s, pos, index) === 'sep';
    // Query fragment: whitespace before '?' is still the
    // query delimiter of this token.
    if (fragQuery === dEnd && phase !== 'path') {
      query = true;
      if (portPending) credential = true;
      structuralEnd = cEnd;
      end = cEnd;
      complete = true;
      pos = cEnd;
      break;
    }
    if (phase === 'path') {
      if (!prevEndsSep && !startsSep) { complete = true; break; }
      structuralEnd = cEnd;
      if (credential) end = cEnd;
      pos = cEnd;
      continue;
    }
    if (phase === 'host') {
      if (startsSep) {
        structuralEnd = cEnd;
        end = cEnd;
        phase = 'path';
        complete = true;
        pos = cEnd;
        continue;
      }
      if (startsDelim && startsDelim.kind === 'colon') {
        structuralEnd = cEnd;
        end = cEnd;
        phase = afterColonPhase(dEnd, cEnd, hasPath ? pathAt : -1);
        if (phase === 'path') complete = true;
        pos = cEnd;
        continue;
      }
      complete = true;
      break;
    }
    if (phase === 'at') {
      // Host fragment after the @ delimiter.
      structuralEnd = cEnd;
      end = cEnd;
      phase = hasPath ? 'path' : 'host';
      if (hasPath) complete = true;
      pos = cEnd;
      continue;
    }
    // bare / colon / portDigits / password: an '@' in the
    // fragment (before any path separator) closes a
    // credential, unless it is a bare @mention with no
    // colon before it and no host/path after it.
    if (hasAt && (!hasPath || fragAt < pathAt)) {
      const mention = phase === 'bare' && fragAt === dEnd
        && !hasPath;
      if (mention) { horizon = dEnd; break; }
      credential = true;
      structuralEnd = cEnd;
      end = cEnd;
      const endsAt = delimKindEndingAt(s, cEnd, index) === 'at';
      phase = endsAt ? 'at' : (hasPath ? 'path' : 'host');
      if (hasPath) complete = true;
      pos = cEnd;
      continue;
    }
    if (startsSep) {
      // Path fragment: host /live/KEY, h3: /live, or a
      // password path. Structural in every phase except
      // bare prose lookahead, where a separator-starting
      // fragment still continues the target structure.
      structuralEnd = cEnd;
      if (phase === 'password') {
        // Genuine password, or a portDigits plain
        // fragment the separator now proves was a
        // password fragment (h3:1935 PASS /live).
        credential = true;
        end = cEnd;
      }
      if (credential) end = cEnd;
      phase = 'path';
      complete = true;
      pos = cEnd;
      continue;
    }
    if (startsDelim && startsDelim.kind === 'colon') {
      structuralEnd = cEnd;
      phase = afterColonPhase(dEnd, cEnd, hasPath ? pathAt : -1);
      if (phase === 'path') complete = true;
      if (credential) end = cEnd;
      pos = cEnd;
      continue;
    }
    if (startsDelim && startsDelim.kind === 'at') {
      // @-starting fragment without a path (hasAt handled
      // above when a path follows); colon/password phases
      // already handled by hasAt, bare is a mention.
      horizon = dEnd;
      break;
    }
    if (hasPath) {
      if (phase === 'colon' || phase === 'portDigits'
        || phase === 'password') {
        // Password/port fragment carrying the path slash.
        // Round 38: after port digits a literal-whitespace
        // password fragment (h3:1935 PASS/live) is the
        // same credential companion as the entity/ZWSP/
        // percent form (h3:1935&#32;PASS/live, one chunk,
        // never a port); it is not healthy prose.
        structuralEnd = cEnd;
        if (phase === 'password' || phase === 'portDigits') {
          credential = true;
          end = cEnd;
        } else if (phase === 'colon'
          && !portDigitsRange(s, dEnd, pathAt, index)) {
          credential = true;
          end = cEnd;
        }
        phase = 'path';
        complete = true;
        pos = cEnd;
        continue;
      }
      // Bare prose fragment with a slash: keep looking
      // for an '@' fragment (extension parity), but it is
      // not structural.
      pos = cEnd;
      continue;
    }
    // Plain fragment.
    if ((phase === 'portDigits' || portPending)
      && fragQuery < cEnd) {
      // Literal query/fragment inside the companion
      // fragment proves it (round 39 minor 1), like a
      // path or '@' fragment does. An entity/percent
      // fragment spelling inside the fragment is path
      // content, not a delimiter, and stays prose.
      credential = true;
      query = true;
      structuralEnd = cEnd;
      end = cEnd;
      complete = true;
      pos = cEnd;
      break;
    }
    if (phase === 'colon') {
      structuralEnd = cEnd;
      if (portDigitsRange(s, dEnd, cEnd, index)) {
        phase = 'portDigits';
      } else {
        phase = 'password';
        credential = true;
        end = cEnd;
      }
      pos = cEnd;
      continue;
    }
    if (phase === 'portDigits') {
      // Plain fragment after the port digits: password
      // lookahead, consumed only if a later '@', path or
      // separator fragment proves it (h3:1935 PASS /live,
      // h3:1935 PASS@h3). Plain prose after a port
      // (h3:1935 done ok) never proves it and stays
      // exact; the failed lookahead records its horizon
      // so dense healthy port logs stay linear.
      phase = 'password';
      portPending = true;
      pos = cEnd;
      continue;
    }
    // bare / password lookahead fragment: consumed only
    // if a later '@' fragment proves the credential.
    pos = cEnd;
  }
  if (pos >= s.length && horizon === -1) horizon = s.length;
  if (horizon > e && (phase === 'bare' || phase === 'password')) {
    if (horizon > index.compFailUntil) {
      index.compFailFrom = Math.min(index.compFailFrom, e);
      index.compFailUntil = horizon;
    }
  }
  if (phase === 'path') complete = true;
  return finish({
    credential, query, complete, structuralEnd,
    end: Math.max(end, credential || query ? structuralEnd : end),
  });
}
// First scheme-like match in `s` at/after `from` that must
// be treated as an embedded scheme: an exact scheme, a
// non-syntactic form, or a syntactic form whose token
// bears a credential/query. Healthy host-like matches
// (rtmp/live, rtmp:1935/live) are skipped.
function embeddedSchemeLike(s, from, queryCounts, index) {
  const idx = index || buildRtmpIndex(s);
  const re = rtmpSchemeLikeRe();
  re.lastIndex = from || 0;
  let m;
  while ((m = re.exec(s)) !== null) {
    if (isExactRtmpScheme(m[0])
      || isNonSyntacticSchemeLike(m[0])
      || schemeLikeTokenBearing(
        s, m.index + m[0].length, m[0], queryCounts, idx)) {
      return m;
    }
  }
  return null;
}
// A scheme-like form nested before the first path slash /
// query / fragment of the authority (rtmp://rtmp://...,
// rtmp://xrtmp://..., rtmp://rtmp%3A%2F%2F...). Assembly
// through WHATWG (canonical/sanitize) destroys the
// embedded colon, so such values must bypass assembly and
// be redacted as raw text instead.
function nestedAuthorityScheme(raw) {
  const outer = /^rtmps?:\/\//i.exec(raw);
  if (!outer) return null;
  const rest = raw.slice(outer[0].length);
  const slashAt = rest.indexOf('/');
  const queryAt = findRtmpQueryStart(rest, 0);
  const boundary = slashAt === -1 ? queryAt
    : queryAt === -1 ? slashAt : Math.min(slashAt, queryAt);
  const m = embeddedSchemeLike(rest, 0, false);
  if (!m) return null;
  if (boundary !== -1 && m.index >= boundary) return null;
  return m;
}
// Outer authority credential scan (round 34/35): an '@'
// or a non-host:port colon (literal, alt, cross, or with
// whitespace around the delimiter) in the authority of
// an exact-scheme value, via the composite state
// machine. altDelim marks an encoded delimiter, which
// WHATWG assembly cannot be trusted with. Null when the
// value has no exact outer scheme.
function outerAuthorityCredential(raw) {
  const outerM = /^rtmps?:\/\//i.exec(raw);
  if (!outerM) return null;
  const authStart = outerM[0].length;
  const idx = buildRtmpIndex(raw);
  const comp = compositeTokenInfo(raw, authStart, idx);
  const authEnd = comp.structuralEnd;
  let altDelim = false;
  for (const pos of idx.atLen.keys()) {
    if (pos >= authStart && pos < authEnd) altDelim = true;
  }
  for (const pos of idx.colonLen.keys()) {
    if (pos >= authStart && pos < authEnd) altDelim = true;
  }
  // Round 36: encoded whitespace around the delimiter
  // (u2&#0032;:PASS&#0032;@h3) is opaque to WHATWG
  // assembly like an encoded delimiter: canonical leaked
  // it whole, sanitize truncated at the entity '#'.
  const encodedWs = comp.credential
    && hasEncodedInterleave(raw, authStart, authEnd);
  return {
    credential: comp.credential, altDelim, encodedWs,
    authStart, authEnd, comp,
  };
}
// Healthy outer authority: interleave* (literal or
// encoded whitespace), host/[v6], interleave*, then
// either the end of the authority or a colon (literal
// or any alt/cross form), interleave*, digits*
// (empty port counts), interleave*.
// Round 35: [::1]%3A1935; round 36: h3 : 1935,
// h3&#32;:&#32;1935, h3%20:%201935, [::1]&#32;:&#32;1935;
// round 37: h3 :/live, h3:&#32;/live, [::1]&#32;/live,
// h%33 : 1935 (percent-encoded host byte, never an
// encoded delimiter/whitespace), leading whitespace —
// all healthy and exact embedded, so outer must match
// (assert accepts, sanitize/canonical keep exact).
// Anything else after the host/colon (a password
// fragment, an '@') is not this shape and stays a
// credential for the composite scan to reject/hide.
function parseOuterPortAuthority(raw) {
  const outerM = /^rtmps?:\/\//i.exec(raw);
  if (!outerM) return null;
  const authStart = outerM[0].length;
  const slashAt = raw.indexOf('/', authStart);
  const queryAt = findRtmpQueryStart(raw, authStart);
  let authEnd = raw.length;
  if (slashAt !== -1) authEnd = Math.min(authEnd, slashAt);
  if (queryAt !== -1) authEnd = Math.min(authEnd, queryAt);
  let pos = skipInterleave(raw, authStart, authEnd);
  let hasInterleave = pos !== authStart;
  let host;
  if (raw[pos] === '[') {
    const close = raw.indexOf(']', pos);
    if (close === -1 || close >= authEnd) return null;
    host = raw.slice(pos, close + 1);
    pos = close + 1;
  } else {
    const hostStart = pos;
    while (pos < authEnd) {
      const ch = raw[pos];
      if (/[A-Za-z0-9._~-]/.test(ch)) { pos++; continue; }
      // Round 38: a percent-UTF8 whitespace unit before
      // the colon (h3%c2%a0:1935, ZWSP/ideographic/em
      // kin) is interleave, not host bytes: eating it
      // as host made canonical drop the port and equate
      // with the portless twin, while embedded stayed
      // exact. A percent-UTF8 host letter (%c3%a9) is
      // not an interleave unit and stays host.
      if (ch === '%'
        && stickyLengthAt(RTMP_INTERLEAVE_UNIT_STICKY, raw, pos)) {
        break;
      }
      if (ch === '%' && pos + 3 <= authEnd
        && /^[0-9a-f]{2}$/i.test(raw.slice(pos + 1, pos + 3))) {
        const byte = parseInt(raw.slice(pos + 1, pos + 3), 16);
        const decoded = String.fromCharCode(byte);
        if (byte >= 0x80 || /[A-Za-z0-9._~-]/.test(decoded)) {
          pos += 3;
          continue;
        }
      }
      break;
    }
    if (pos === hostStart) return null;
    host = raw.slice(hostStart, pos);
  }
  let next = skipInterleave(raw, pos, authEnd);
  hasInterleave = hasInterleave || next !== pos;
  pos = next;
  if (pos === authEnd) {
    return {
      host, port: '', hasColon: false,
      authStart, authEnd, hasInterleave,
    };
  }
  const d = delimAt(raw, pos);
  if (!d || d.kind !== 'colon') return null;
  pos += d.len;
  next = skipInterleave(raw, pos, authEnd);
  hasInterleave = hasInterleave || next !== pos;
  pos = next;
  const digitStart = pos;
  while (pos < authEnd && raw[pos] >= '0' && raw[pos] <= '9') pos++;
  const port = raw.slice(digitStart, pos);
  next = skipInterleave(raw, pos, authEnd);
  hasInterleave = hasInterleave || next !== pos;
  if (next !== authEnd) return null;
  return {
    host, port, hasColon: true,
    authStart, authEnd, hasInterleave,
  };
}
function normalizeAltPortOuter(raw) {
  const parsed = parseOuterPortAuthority(raw);
  if (!parsed) return null;
  return raw.slice(0, parsed.authStart) + parsed.host
    + (parsed.hasColon ? ':' + parsed.port : '')
    + raw.slice(parsed.authEnd);
}
function assertValidRtmpUrl(rtmpUrl) {
  const raw = String(rtmpUrl || '').trim();
  let url;
  try {
    url = new URL(raw);
  } catch (_) {
    const normalized = normalizeAltPortOuter(raw);
    if (!normalized) {
      throw new Error('RTMP URL tidak valid. Gunakan rtmp:// atau rtmps://');
    }
    try {
      url = new URL(normalized);
    } catch (_) {
      throw new Error('RTMP URL tidak valid. Gunakan rtmp:// atau rtmps://');
    }
  }
  if ((url.protocol !== 'rtmp:' && url.protocol !== 'rtmps:') || !url.hostname) {
    throw new Error('RTMP URL harus rtmp:// atau rtmps:// dengan host yang valid.');
  }
  if (url.username || url.password) {
    throw new Error('RTMP URL tidak boleh berisi username/password (user:pass@host). Masukkan stream key di kolom Stream key.');
  }
  // Round 34: a '#' inside a numeric entity (&#58;) is
  // not a fragment — WHATWG reports it as url.hash, which
  // rejected healthy embedded entity forms. Only a real
  // '?'/'#' (entity-aware scan) is query/fragment.
  if (findRtmpQueryStart(raw, 0) !== -1) {
    throw new Error('RTMP URL tidak boleh berisi query/fragment (?token=...). Masukkan stream key di kolom Stream key.');
  }
  // Round 34: encoded credential delimiters in the OUTER
  // authority (u2%3APASS%40h3, u2&#58;PASS&#64;h3) parse
  // as an opaque hostname, bypassing url.username. An
  // alt/literal '@', or a colon that is not a host:port
  // colon (alt-colon port h3%3A1935 stays healthy), is a
  // credential and is rejected like user:pass@host.
  {
    const outerCred = outerAuthorityCredential(raw);
    if (outerCred && outerCred.credential) {
      throw new Error('RTMP URL tidak boleh berisi username/password (user:pass@host). Masukkan stream key di kolom Stream key.');
    }
  }
  // Round 32/33: a nested scheme in authority position, or
  // an embedded scheme-like form carrying a credential/
  // query anywhere (path included), smuggles a second
  // endpoint's credential past the userinfo check above.
  // EVERY embedded match is checked: a healthy first
  // embedded URL (exact or pseudo) must not cover a second
  // credential-bearing one, whatever glue or case joins
  // them. Healthy embedded URLs in the path stay accepted.
  // The error never echoes the value.
  const outer = /^rtmps?:\/\//i.exec(raw);
  if (outer) {
    const rest = raw.slice(outer[0].length);
    const slashAt = rest.indexOf('/');
    const queryAt = findRtmpQueryStart(rest, 0);
    const restBoundary = slashAt === -1 ? queryAt
      : queryAt === -1 ? slashAt : Math.min(slashAt, queryAt);
    const boundary = restBoundary === -1
      ? Infinity : outer[0].length + restBoundary;
    const index = buildRtmpIndex(raw);
    const re = rtmpSchemeLikeRe();
    re.lastIndex = outer[0].length;
    let m;
    while ((m = re.exec(raw)) !== null) {
      const end = m.index + m[0].length;
      const nested = m.index < boundary
        && (isExactRtmpScheme(m[0])
          || isNonSyntacticSchemeLike(m[0])
          || schemeLikeTokenBearing(raw, end, m[0], false, index));
      if (nested
        || schemeLikeTokenBearing(raw, end, m[0], true, index)) {
        throw new Error('RTMP URL tidak boleh berisi URL RTMP bersarang atau kredensial di dalam URL. Masukkan stream key di kolom Stream key.');
      }
    }
  }
  return url;
}

// Strip credentials/query/fragment for display. Returns '' for values that
// do not parse as a URL at all, so a legacy garbage row can never leak
// whatever was typed into it.
function sanitizeRtmpUrl(rtmpUrl) {
  if (!rtmpUrl) return rtmpUrl;
  const raw = String(rtmpUrl).trim();
  // Round 32: nested authority scheme — WHATWG assembly
  // drops the embedded colon and leaks the password as
  // path text, so redact the raw value instead (query /
  // fragment cut, tab/newline stripped as WHATWG would).
  if (nestedAuthorityScheme(raw)) {
    const redacted = redactRtmpCredentials(raw)
      .replace(/[\t\r\n]/g, '');
    const cut = findRtmpQueryStart(redacted, 0);
    return cut === -1 ? redacted : redacted.slice(0, cut);
  }
  // Round 33: redact an embedded credential in the RAW
  // value before WHATWG assembly re-encodes it (space /
  // vtab / ZWSP interleaving becomes %20 / %0B / %e2%80%8b
  // in href, entity colon becomes a fragment) — assembly
  // must never be the step that hides a credential from
  // the redactor. Healthy embedded forms stay exact here
  // and are normalised by assembly as before.
  let preRedacted = redactEmbeddedRtmpSchemes(raw);
  // Round 34: an outer-authority credential with encoded
  // delimiters is an opaque hostname to WHATWG assembly
  // and would display whole; redact it raw first (the
  // ***@host placeholder is then dropped by assembly /
  // the entity manual path below). A healthy alt-colon
  // port is not a credential and stays exact.
  let outerCred = outerAuthorityCredential(preRedacted);
  if (outerCred && outerCred.credential
    && (outerCred.altDelim || outerCred.encodedWs
      || /\s/.test(preRedacted))) {
    preRedacted = redactRtmpCredentials(preRedacted);
    outerCred = outerAuthorityCredential(preRedacted);
  }
  // Round 34 minor: a numeric entity in a healthy value
  // (rtmp://host/live/rtmp&#58;//h3/live) was truncated
  // by WHATWG assembly at the entity '#' (display showed
  // .../rtmp&). Assemble manually instead: strip tab/
  // newline as WHATWG would, cut a REAL query/fragment,
  // drop outer userinfo (literal or alt '@'), keep the
  // rest byte-exact. Embedded credentials were already
  // redacted above; an outer alt credential likewise
  // arrives here as ***@host and its userinfo is dropped.
  const wsDelim = /\s(?:[:@\\/]|%3a|%40|&#0*58;|&#0*64;|&colon;|&commat;)|(?:[:@\\/]|%3a|%40|&#0*58;|&#0*64;|&colon;|&commat;)\s/i
    .test(preRedacted);
  const outerPort = parseOuterPortAuthority(preRedacted);
  // Round 37: a literal ZWSP/ZWNJ/ZWJ/word-joiner is
  // interleave whitespace WHATWG assembly percent-
  // encodes (embedded healthy port h3:<ZWSP>1935
  // drifted while the percent form and the outer form
  // stayed exact); assemble manually like the entity
  // forms so every surface keeps it byte-exact.
  const zwspDelim = /[\u200b-\u200d\u2060]/.test(preRedacted);
  if (/&#x?[0-9a-f]+;/i.test(preRedacted) || wsDelim
    || zwspDelim
    || (outerPort && outerPort.hasInterleave)
    || (outerCred && (outerCred.altDelim || outerCred.encodedWs))
    || (preRedacted.includes('#')
      && findRtmpQueryStart(preRedacted, 0) === -1)) {
    const flat = preRedacted.replace(/[\t\r\n]/g, '');
    const outerM = /^(rtmps?:\/\/)/i.exec(flat);
    if (!outerM) return '';
    const authStart = outerM[0].length;
    const slashAt = flat.indexOf('/', authStart);
    const queryAt = findRtmpQueryStart(flat, authStart);
    let authEnd = flat.length;
    if (slashAt !== -1) authEnd = Math.min(authEnd, slashAt);
    if (queryAt !== -1) authEnd = Math.min(authEnd, queryAt);
    let authority = flat.slice(authStart, authEnd);
    const atInfo = lastAtBefore(authority, authority.length);
    if (atInfo) {
      authority = authority.slice(atInfo.pos + atInfo.len)
        .replace(/^\s+/, '');
    }
    if (!authority) return '';
    if (/[\s\u200b-\u200d\u2060]/.test(authority)) {
      // Only a healthy whitespace authority (h3 : 1935,
      // h3:<ZWSP>1935) keeps its authority exact; other
      // whitespace authority forms (a password fragment
      // h3:19<ZWSP>35) are garbage and display as ''.
      const comp = compositeTokenInfo(
        flat, authStart, buildRtmpIndex(flat));
      const flatPort = parseOuterPortAuthority(flat);
      if (comp.credential
        || (!comp.complete && !flatPort)) return '';
    }
    const tailEnd = queryAt === -1 ? flat.length : queryAt;
    const tail = slashAt === -1 || slashAt > tailEnd
      ? '' : flat.slice(slashAt, tailEnd);
    return redactEmbeddedRtmpSchemes(
      outerM[0].toLowerCase() + authority + tail);
  }
  let url;
  try {
    url = new URL(preRedacted);
  } catch (_) {
    return '';
  }
  if ((url.protocol !== 'rtmp:' && url.protocol !== 'rtmps:')
    || !url.hostname) {
    return '';
  }
  url.username = '';
  url.password = '';
  url.search = '';
  url.hash = '';
  // Round 31 note: a second scheme glued inside the path
  // (host/live/key)rtmp://user:pass@host2/live) parses as
  // path text, so stripping the outer userinfo left the
  // embedded credential in the display value. Redact any
  // embedded scheme's credentials; a healthy embedded URL
  // is preserved exactly.
  return redactEmbeddedRtmpSchemes(url.href);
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
// Round 30 minor: the extension lookahead stopped after 4
// fragment chunks, so a many-word passphrase (or a query
// value) split by space/tab/newline/quote delimiters into
// more than 4 fragments leaked intact, in the log writer,
// tail, canonical fallback and across chunk splits (the
// holdback had the same 4-chunk cap). The fragment-count
// cap is gone: extension scans chunk by chunk until a chunk
// carrying the '@' delimiter is proven (or a new scheme /
// end of text proves there is none), however many fragments
// that takes. The scan stays linear: successful extensions
// partition the text, a failed scan caches its horizon so
// later tokens inside it fail fast instead of rescanning
// the tail (no quadratic blowup on many glued tokens), the
// token is analysed once (after the first extension the
// token is always still extendable), and an embedded second
// scheme after a complete first URL is a boundary whatever
// character glues it on. The streaming holdback keeps its
// byte cap (a longer held token is emitted redacted rather
// than buffering unboundedly); fragment count is uncapped.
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

// Analyse the part after the scheme, s[e..ce) (token may
// already include extension delimiters/chunks).
// extendedDelim is the offset of the first extension
// delimiter inside the token, or -1. Position-index
// lookups only: analysing many glued tokens in one chunk
// must not rescan the chunk tail per token.
function analyzeRtmpRange(s, e, ce, extendedDelim, index) {
  const idx = index || buildRtmpIndex(s);
  const bounded = (pos) => (pos < ce ? pos : -1);
  const firstSlashAbs = bounded(firstPosAtLeast(idx.slash, e));
  const firstAtAbs = bounded(firstPosAtLeast(idx.at, e));
  const queryAbs = bounded(firstPosAtLeast(idx.query, e));
  const lastSlashAbs = lastPosBefore(idx.slash, ce) >= e
    ? lastPosBefore(idx.slash, ce) : -1;
  const authEnd = firstSlashAbs === -1 ? ce : firstSlashAbs;
  const colonAbs = firstPosAtLeast(idx.colon, e);
  const hostPort = hostPortRange(s, e, authEnd, colonAbs, idx);
  const credential = (firstAtAbs !== -1 && firstAtAbs < authEnd)
    || (colonAbs < authEnd && !hostPort);
  const rel = (pos) => (pos === -1 ? -1 : pos - e);
  const firstSlash = rel(firstSlashAbs);
  const firstAt = rel(firstAtAbs);
  const queryIdx = rel(queryAbs);
  const invalid = firstAt !== -1
    && (credential || extendedDelim !== -1)
    && ((firstSlash !== -1 && firstSlash < firstAt)
      || (queryIdx !== -1 && queryIdx < firstAt)
      || (extendedDelim !== -1 && extendedDelim < firstAt)
      || firstPosAtLeast(idx.backslash, e) < firstAtAbs
      // '@' between slashes (pa@ss/tt@host/live) or after an
      // extension delimiter (pa@ss'tt@x/y@host/live): the
      // earlier host/app-looking fragments may be password,
      // so the real delimiter may be the later '@'. A query
      // extension (?token=se'frag@x) does not invalidate the
      // credential delimiter already established.
      || (firstSlashAbs !== -1 && lastSlashAbs > firstSlashAbs
        && firstPosAtLeast(idx.at, firstSlashAbs + 1) < lastSlashAbs)
      || (extendedDelim !== -1 && extendedDelim > firstAt
        && !(queryIdx !== -1 && queryIdx < extendedDelim)
        && firstPosAtLeast(idx.at, e + extendedDelim + 1) < ce));
  return {
    firstSlash, firstAt, hostPort, credential,
    queryIdx, invalid,
  };
}
function analyzeRtmpToken(token, extendedDelim) {
  const a = analyzeRtmpRange(
    token, 0, token.length, extendedDelim, null);
  a.authority = a.firstSlash === -1
    ? token : token.slice(0, a.firstSlash);
  return a;
}

// Could a following delimiter+chunk still be password/query
// continuation? Only for credential-bearing, invalid, or
// query-bearing tokens, and for a bare authority with no path
// yet (username fragment: user'name@host). A healthy URL with
// a path and no query is complete: never extend it.
function rtmpShouldExtendAnalysis(a) {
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
function makeScanCtx() {
  return {
    failFrom: [Infinity, Infinity], failUntil: [0, 0],
    extMemo: new Map(),
  };
}

// Look ahead from a delimiter run for a chunk carrying '@'.
// Intermediate fragment chunks are consumed too, however
// many there are (round 30: no fragment-count cap, so a
// many-word passphrase / query value cannot leak past an
// arbitrary bound); the scan stops only when a chunk
// carrying the '@' delimiter is proven, a new scheme chunk
// starts, or the text ends. Returns the end offset to
// consume, or -1. Linear: each chunk is examined once per
// scan, successful extensions partition the text, a failed
// scan records its horizon in ctx (keyed by whether an
// '@'-starting chunk would have counted), and every
// visited fragment position is memoised in ctx so a later
// composite token whose extension crosses the same
// fragments (round 33 writer holdback evaluates every
// candidate) reuses the result instead of rescanning.
function rtmpExtensionEnd(text, pos, allowAtStart, ctx, index) {
  const slot = allowAtStart ? 1 : 0;
  const memoKey = (p, st) => p * 2 + st;
  if (ctx && ctx.extMemo.has(memoKey(pos, slot))) {
    return ctx.extMemo.get(memoKey(pos, slot));
  }
  if (ctx && pos >= ctx.failFrom[slot] && pos < ctx.failUntil[slot]) {
    return -1;
  }
  const visited = [];
  const finish = (result) => {
    if (ctx) {
      for (const [p, st] of visited) {
        ctx.extMemo.set(memoKey(p, st), result);
      }
      ctx.extMemo.set(memoKey(pos, slot), result);
    }
    return result;
  };
  let colonSeen = false;
  const fail = (horizon, atStartOnly) => {
    if (ctx) {
      const slots = atStartOnly && !colonSeen ? [slot] : [0, 1];
      for (const sl of slots) {
        if (horizon > ctx.failUntil[sl]) {
          ctx.failFrom[sl] = Math.min(ctx.failFrom[sl], pos);
          ctx.failUntil[sl] = horizon;
        }
      }
    }
    return finish(-1);
  };
  // Round 35: a colon-bearing fragment (u2 %3A PASS %40 h3)
  // makes the token credential-bearing mid-scan, so a
  // following fragment that is exactly / starts with the
  // '@' delimiter counts even though the initial chunk
  // (u2) was not bearing yet. An '@'-starting fragment
  // carrying a host/path (@h3/live) also counts; a bare
  // @mention after a healthy host does not.
  let state = slot;
  let p = pos;
  for (;;) {
    if (ctx && p !== pos && ctx.extMemo.has(memoKey(p, state))) {
      return finish(ctx.extMemo.get(memoKey(p, state)));
    }
    visited.push([p, state]);
    const dEnd = rtmpDelimEnd(text, p);
    if (dEnd === p) return fail(p, false);
    if (dEnd >= text.length) return fail(text.length, false);
    const cEnd = index
      ? Math.min(firstPosAtLeast(index.delim, dEnd), text.length)
      : rtmpChunkEnd(text, dEnd);
    const chunk = text.slice(dEnd, cEnd);
    if (/^rtmps?:\/\//i.test(chunk)) return fail(dEnd, false);
    const at = firstAtIn(chunk);
    if (at !== -1) {
      const sep = chunk.indexOf('://');
      if (sep !== -1 && sep < at) return fail(dEnd, false);
      if (at === 0 && !state) {
        const atLen = (delimAt(chunk, 0) || {}).len || 1;
        const slash = chunk.indexOf('/', at + atLen);
        if (!(slash > at + atLen)) return fail(dEnd, true);
      }
      return finish(cEnd);
    }
    const colonInChunk = index
      ? firstPosAtLeast(index.colon, dEnd) < cEnd
      : chunk.includes(':');
    if (colonInChunk) {
      colonSeen = true;
      state = 1;
    }
    p = cEnd;
    if (p >= text.length) return fail(text.length, false);
  }
}

// Scan one RTMP token starting at schemeStart. Returns the
// consumed end (including extensions / a blanked fragment
// chunk), the token range after the scheme, and where the
// first extension delimiter sits inside it.
function scanRtmpToken(text, schemeStart, schemeEnd, ctx, index) {
  const idx = index || buildRtmpIndex(text);
  // A second scheme glued on after a complete first URL
  // (host/live/key,rtmp://user:pass@host2/live, and equally
  // with ; | ) ] } ( [ { = : . / or no separator at all) is
  // a separate URL, not password content; after an incomplete
  // credential it is password content and stays in the token
  // (and is redacted with it). Complete = a path slash exists
  // and the authority is healthy or its '@' delimiter sits
  // inside the authority.
  // Linear even with many URLs glued into one non-space run:
  // every lookup is a position-index binary search, never a
  // rescan of the run per glued token.
  const firstSlash = firstPosAtLeast(idx.slash, schemeEnd);
  if (firstSlash < text.length) {
    const at = firstPosAtLeast(idx.at, schemeEnd);
    const colon = firstPosAtLeast(idx.colon, schemeEnd);
    const hostPort = hostPortRange(
      text, schemeEnd, firstSlash, colon, idx);
    const credential = at < firstSlash
      || (colon < firstSlash && !hostPort);
    if (!credential || at < firstSlash) {
      const mIndex = firstPosAtLeast(idx.exactStarts, schemeEnd);
      // Round 32: the embedded scheme may also sit in
      // authority position, before the first path slash
      // (rtmp://rtmp://user:pass@host2/live, xrtmp/)rtmp
      // glue): the authority slice is then the healthy-
      // looking "rtmp:"/"xrtmp:" and the old firstSlash <
      // m.index requirement left the whole token intact.
      // Split there too, unless the prefix shows the
      // scheme is password content: a ':' before an '@'
      // in the prefix (user:pa@ssrtmp://x@host — splitting
      // would leak the ss fragment), or a '?'/'#' before
      // it (query/fragment content, blanked whole as
      // before). A username-only prefix (user@rtmp://
      // pass@host) splits safely: both sides redact.
      const atInPrefix = firstPosAtLeast(idx.at, schemeEnd);
      const passwordPrefix = atInPrefix < mIndex
        && firstPosAtLeast(idx.colon, schemeEnd) < atInPrefix;
      const inAuthority = mIndex < firstSlash
        && firstPosAtLeast(idx.query, schemeEnd) >= mIndex
        && !passwordPrefix;
      if (mIndex < text.length
        && (firstSlash < mIndex || inAuthority)) {
        const glued = firstPosAtLeast(idx.delim, schemeEnd)
          >= mIndex;
        if (glued) {
          return {
            end: mIndex, tokenStart: schemeEnd,
            tokenEnd: mIndex, extendedDelim: -1,
          };
        }
      }
    }
  }
  let pos = Math.min(
    firstPosAtLeast(idx.delim, schemeEnd), text.length);
  let extendedDelim = -1;
  if (pos < text.length && isRtmpDelim(text[pos])) {
    const a0 = analyzeRtmpRange(text, schemeEnd, pos, -1, idx);
    if (rtmpShouldExtendAnalysis(a0)) {
      // '@' starting a fragment chunk counts only for an
      // already credential/query-bearing token. After the
      // first extension the token is always still extendable
      // (invalid, or credential+query), so the growing token
      // is never re-analysed per fragment — a many-word
      // passphrase stays linear, not quadratic.
      let allowAtStart = a0.credential || a0.queryIdx !== -1
        || a0.invalid;
      while (pos < text.length && isRtmpDelim(text[pos])) {
        const extEnd = rtmpExtensionEnd(
          text, pos, allowAtStart, ctx, idx);
        if (extEnd === -1) break;
        if (extendedDelim === -1) extendedDelim = pos - schemeEnd;
        pos = extEnd;
        allowAtStart = true;
      }
    }
  }
  // No '@' ever arrived but a quote/control delimiter joins a
  // fragment chunk to a credential/query token (user:pa'ss,
  // ?token=se'frag): that fragment is password/query content,
  // blank it too. A delimiter run longer than one character
  // (closing quote + '>', quote + space) is surrounding
  // markup/prose, not a joiner, and is preserved.
  // Round 35: consume the whitespace-delimiter composite
  // extent (credential fragments without an '@' yet, the
  // host fragment after an '@' delimiter fragment, a
  // whitespace query) that the '@'-extension alone stops
  // short of.
  {
    const comp = compositeTokenInfo(text, schemeEnd, idx);
    if ((comp.credential || comp.query) && comp.end > pos) {
      if (extendedDelim === -1) extendedDelim = pos - schemeEnd;
      pos = comp.end;
    }
  }
  let tokenEnd = pos;
  if (pos < text.length && isRtmpDelim(text[pos])
    && rtmpDelimEnd(text, pos) === pos + 1
    && !/\s/.test(text[pos])) {
    const a = analyzeRtmpRange(
      text, schemeEnd, pos, extendedDelim, idx);
    const fragmentBearing = (a.credential && a.firstAt === -1)
      || a.queryIdx !== -1;
    if (fragmentBearing) {
      const cEnd = Math.min(
        firstPosAtLeast(idx.delim, pos + 1), text.length);
      if (cEnd > pos + 1
        && !/^rtmps?:\/\//i.test(text.slice(pos + 1, pos + 9))) {
        pos = cEnd;
      }
    }
  }
  return {
    end: pos, tokenStart: schemeEnd, tokenEnd, extendedDelim,
  };
}
function blankRtmpQuery(s) {
  const q = findRtmpQueryStart(s, 0);
  if (q === -1) return s;
  // Trailing sentence punctuation is prose, not query value.
  // Manual backward scan: a $-anchored regex over a long
  // punctuation tail can backtrack quadratically.
  let end = s.length;
  while (end > q + 1 && ',.;:!?)]}'.includes(s[end - 1])) end--;
  return s.slice(0, q + 1) + '***' + s.slice(end);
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
  // Round 34: the delimiter '@' may be encoded; blank
  // through its full alt form, keep the host after it.
  let delimInfo;
  if (!a.invalid) {
    const bound = a.firstSlash === -1 ? token.length : a.firstSlash;
    delimInfo = lastAtBefore(token, bound);
  } else {
    const lastSlash = token.lastIndexOf('/');
    let slashesAfterAt = 0;
    for (let k = a.firstAt; k < token.length; k++) {
      if (token[k] === '/') slashesAfterAt++;
    }
    if (lastSlash !== -1 && slashesAfterAt >= 2) {
      delimInfo = lastAtBefore(token, lastSlash)
        || lastAtBefore(token, token.length);
    } else {
      delimInfo = lastAtBefore(token, token.length);
    }
  }
  const delimEnd = delimInfo ? delimInfo.pos + delimInfo.len : 0;
  return scheme + '***@' + blankRtmpQuery(token.slice(delimEnd));
}

function redactRtmpCredentials(text) {
  const s = String(text === undefined || text === null ? '' : text);
  let out = '';
  let i = 0;
  const ctx = makeScanCtx();
  const index = buildRtmpIndex(s);
  RTMP_SCHEME_RE.lastIndex = 0;
  let m;
  while ((m = RTMP_SCHEME_RE.exec(s)) !== null) {
    if (m.index < i) continue;
    const schemeEnd = m.index + m[0].length;
    const scan = scanRtmpToken(s, m.index, schemeEnd, ctx, index);
    out += s.slice(i, m.index)
      + redactRtmpToken(m[0],
        s.slice(scan.tokenStart, scan.tokenEnd),
        scan.extendedDelim);
    i = scan.end;
    RTMP_SCHEME_RE.lastIndex = i;
  }
  out += s.slice(i);
  // Round 32/33: scheme-like forms the syntactic pass
  // cannot see (percent/entity/double-percent/fullwidth/
  // backslash/interleaved/slash variants, see the grammar
  // table at the top) still display the credential as
  // path/prose
  // text. Redact a credential/query-bearing token after
  // such a form; a healthy token (host rtmp, rtmp:1935,
  // prose rtmp: guide) is preserved byte-exact. Exact
  // schemes were handled above and are skipped here.
  const re = rtmpSchemeLikeRe();
  let result = '';
  let cursor = 0;
  const ctx2 = makeScanCtx();
  const index2 = buildRtmpIndex(out);
  while ((m = re.exec(out)) !== null) {
    if (m.index < cursor || isExactRtmpScheme(m[0])) continue;
    const schemeEnd = m.index + m[0].length;
    if (!schemeLikeTokenBearing(out, schemeEnd, m[0], true, index2)) continue;
    const scan = scanRtmpToken(out, m.index, schemeEnd, ctx2, index2);
    result += out.slice(cursor, m.index)
      + redactRtmpToken(m[0],
        out.slice(scan.tokenStart, scan.tokenEnd),
        scan.extendedDelim);
    cursor = scan.end;
    re.lastIndex = cursor;
  }
  return result + out.slice(cursor);
}

// Redact credentials of a scheme embedded after the first
// one (glued inside a path: host/live/key)rtmp://user:pass@
// host2/live). The outer value is left byte-exact — main
// query/fragment exactness for canonical forms is unchanged
// — only the embedded token onward is redacted, so a
// healthy embedded URL survives and differing embedded
// passwords merely equate (over-block, never leak).
function redactEmbeddedRtmpSchemes(s) {
  // Round 32: scheme-like embedded forms count too
  // (percent/fullwidth/backslash/tab/slash variants in a
  // canonical/sanitized path displayed user:pass as path
  // text); healthy host-like matches (rtmp/live) and a
  // healthy pseudo form in the main query stay exact.
  const m = embeddedSchemeLike(s, 1, false);
  if (!m) return s;
  return s.slice(0, m.index)
    + redactRtmpCredentials(s.slice(m.index));
}

// Length of the suffix of `text` a streaming log writer must
// hold back: an RTMP token (or partial scheme) that reaches
// the end of the pending text may still grow a credential
// continuation in the next chunk, whatever delimiter the
// split falls on (quote, space, control, backslash, query,
// fragment, slash, '@'). A complete healthy/valid token
// followed by a delimiter is safe to emit. Bounded by cap
// (16K in the writer): a longer token/partial is emitted
// redacted as-is rather than buffering unboundedly — the
// accepted cap sisa, snapshot included.
// Round 31 minor: a partial scheme at the end of a chunk
// was only held when the character before it was in a narrow
// set, so a second scheme glued on with ) ] } & + ~ * ! \ :
// . / a control character, or a plain letter (xRTM) was
// emitted and the next chunk leaked the password. The
// partial scheme suffix is held whatever precedes it.
// Round 33: the old partial regex only looked at the last
// 64 chars, so a long interleave run (r + 100 tabs, rtmp +
// 100 tabs + %3, tabs between every letter) fell out of the
// window and the password leaked whole. The partial suffix
// is now recognised by a table-driven scanner over the
// last cap chars: the longest suffix that is a prefix of
// the scheme-like grammar (letters / colon / separators in
// any encoding, interleave runs of any length, partial
// percent/entity units at the very end). Linear: candidate
// starts are r/%/& positions in the window, each parse
// consumes its interleave/separator runs once and fails
// fast on a slot mismatch, and runs are not rescanned by
// earlier candidates (they fail on the slot before the
// run). The partial suffix is held even when a token hold
// exceeds the cap, so emitting an over-cap token redacted
// as-is cannot also emit the partial scheme that would let
// the next chunk's credential through unrecognised.
const RTMP_INTERLEAVE_CHAR_RE =
  /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200d\u2060]/;
// Remaining text s[pos..] could still complete into an
// encoded grammar form (split inside %20 / &#0009; /
// &Tab; / &#37;3 / %26colon%3)? Deliberately a shape
// check: over-holding a tail that turns out to be prose
// only delays emission, under-holding leaks. A long
// tail is only plausible with a leading-zero run.
function partialEncodedToEnd(s, pos, namedEntities) {
  const rem = s.length - pos;
  if (rem <= 0) return false;
  const ch = s[pos];
  if (ch !== '%' && ch !== '&') return false;
  const namedPrefix = (letters) => {
    const low = letters.toLowerCase();
    return (namedEntities || []).some(
      (n) => n.toLowerCase().startsWith(low));
  };
  if (rem <= 128) {
    const tail = s.slice(pos);
    // Round 39: a split may fall anywhere inside a
    // nested terminator (rtmp&colon&#59%25,
    // rtmp&#38&#59%253Bcol), a percent-encoded body
    // (&#%33%38;comm, &%61m, &%43omm, &#x3%41),
    // an amp/semi/percnt/interleave prefix
    // (&commat&%73em, &#38;%6ebs) or an
    // entity-percent tail (&#37;%63%32%a). The first
    // body must still be a plausible named/numeric
    // entity for this slot (&hello / &copy; at a
    // chunk end is prose, not held); everything
    // after it is terminator/body shape, where
    // over-holding only delays emission.
    const BODY_PARTIAL =
      '(?:[a-z]+|#[0-9a-fx%]*|%23[0-9a-fx%]*'
      + '|(?:%[0-9a-f]{2})+[a-z0-9%]*|%[0-9a-f]?)';
    const REST = '[a-z0-9#%;&]*';
    const bodyOk = (body) => {
      if (!body || body.startsWith('#')
        || /^%23/i.test(body)) return true;
      const decoded = body
        .replace(/%[0-9a-f]?$/i, '')
        .replace(/%([0-9a-f]{2})/gi,
          (_, h) => String.fromCharCode(parseInt(h, 16)))
        .toLowerCase();
      return /^[a-z]*$/.test(decoded) && namedPrefix(decoded);
    };
    if (ch === '%') {
      if (/^%[0-9a-f%]*$/i.test(tail)) return true;
      // Percent-entity / percent-amp cross, split in
      // the amp digits, first terminator, body or
      // final terminator (%26%3Bcomm, %%32%36comm,
      // %26&#59%25col, %26%63olo).
      const amp = '%(?:26|%32%36|2%36|%326)';
      const direct = new RegExp(
        '^' + amp + '(' + BODY_PARTIAL + ')' + REST + '$', 'i')
        .exec(tail);
      if (direct && bodyOk(direct[1])) return true;
      const cross = new RegExp(
        '^' + amp + '(?:;|%[0-9a-f%]+|&[a-z0-9#%]+;?'
        + '|%26[a-z0-9#%]+;?)+(' + BODY_PARTIAL + ')?'
        + REST + '$', 'i').exec(tail);
      return !!cross && bodyOk(cross[1] || '');
    }
    // Single / cross / entity-percent: &col, &%63olo,
    // &#6, &%236, &colon&#59%25, &#38&#59%253Bcol,
    // &#%33%38;comm, &percnt;%63%32%a, &%6ebs.
    if (tail === '&') return true;
    const single = new RegExp(
      '^&(' + BODY_PARTIAL + ')' + REST + '$', 'i').exec(tail);
    return !!single && bodyOk(single[1]);
  }
  // Long tail: only a leading-zero run or a repeated
  // nested-terminator prefix run can be this long.
  // Head + suffix shape only (O(1) per candidate, so
  // dense adversarial text stays linear); over-
  // holding a long entity-shaped prose tail only
  // delays emission until the next chunk.
  const head = s.slice(pos, pos + 12).toLowerCase();
  const headOk = /^&(?:#|%[0-9a-f]{2}|colon|commat|semi|percnt|sol|bsol|frasl|ratio|amp|nbsp|ensp|emsp|thinsp|zwnj|zwj|tab|newline)/.test(head)
    || /^%(?:26(?:#|%23|[a-z]|%[0-9a-f]{2})|%32%36|[0-9a-f])/.test(head);
  return headOk && /^[a-z0-9#%;%]*$/i.test(s.slice(-64));
}
function partialInterleaveToEnd(s, pos) {
  return partialEncodedToEnd(s, pos, [
    'Tab', 'NewLine', 'nbsp', 'ensp', 'emsp', 'thinsp',
    'zwnj', 'zwj', 'amp', 'percnt',
  ]);
}
function consumeInterleave(s, pos) {
  let p = pos;
  while (p < s.length) {
    if (RTMP_INTERLEAVE_CHAR_RE.test(s[p])) { p++; continue; }
    if (s[p] !== '%' && s[p] !== '&') break;
    const len = stickyLengthAt(RTMP_INTERLEAVE_UNIT_STICKY, s, p);
    if (!len) break;
    p += len;
  }
  return p;
}
// Match one grammar slot at pos: full form length,
// 'partial' when the text ends inside a form, or null.
function matchSchemeSlot(s, pos, slot) {
  const len = stickyLengthAt(slot.sticky, s, pos);
  if (len) return len;
  if (partialEncodedToEnd(s, pos, slot.namedEntities)) return 'partial';
  return null;
}
function parseSchemeSepLoop(s, pos) {
  let p = pos;
  for (;;) {
    p = consumeInterleave(s, p);
    if (p >= s.length || partialInterleaveToEnd(s, p)) return true;
    const sep = matchSchemeSlot(s, p, RTMP_SEPARATOR_SLOT);
    if (sep === 'partial') return true;
    if (sep === null) return false;
    p += sep;
  }
}
function parseSchemeSepPart(s, pos) {
  const colon = matchSchemeSlot(s, pos, RTMP_COLON_SLOT);
  if (colon === 'partial') return true;
  if (colon !== null) return parseSchemeSepLoop(s, pos + colon);
  const sep = matchSchemeSlot(s, pos, RTMP_SEPARATOR_SLOT);
  if (sep === 'partial') return true;
  if (sep !== null) return parseSchemeSepLoop(s, pos + sep);
  return false;
}
// Is s[start..] a prefix of the scheme-like grammar
// (possibly a complete scheme + trailing interleave)?
function isSchemeLikePrefix(s, start) {
  let pos = start;
  for (const letter of ['r', 't', 'm', 'p']) {
    const m = matchSchemeSlot(s, pos, RTMP_LETTER_SLOTS[letter]);
    if (m === 'partial') return true;
    if (m === null) return false;
    pos = consumeInterleave(s, pos + m);
    if (pos >= s.length || partialInterleaveToEnd(s, pos)) {
      return true;
    }
  }
  const sAlt = matchSchemeSlot(s, pos, RTMP_LETTER_SLOTS.s);
  if (sAlt === 'partial') return true;
  if (sAlt !== null) {
    pos = consumeInterleave(s, pos + sAlt);
    if (pos >= s.length || partialInterleaveToEnd(s, pos)) {
      return true;
    }
    return parseSchemeSepPart(s, pos);
  }
  return parseSchemeSepPart(s, pos);
}
function partialSchemeLikeSuffixLength(s, cap) {
  const from = Math.max(0, s.length - cap);
  for (let i = from; i < s.length; i++) {
    const ch = s[i];
    if (ch === 'r' || ch === 'R' || ch === '\uFF52'
      || ch === '\uFF32' || ch === '%' || ch === '&') {
      if (isSchemeLikePrefix(s, i)) return s.length - i;
    }
  }
  return 0;
}

function compositeComplete(s, schemeEnd, scan, index) {
  const comp = compositeTokenInfo(s, schemeEnd, index);
  return comp.complete
    && comp.structuralEnd > scan.tokenEnd
    && comp.structuralEnd < s.length
    && isRtmpDelim(s[comp.structuralEnd]);
}
function rtmpTokenHoldLength(s, schemeStart, schemeEnd, limit, ctx, index) {
  const scan = scanRtmpToken(s, schemeStart, schemeEnd, ctx, index);
  let holdFrom = -1;
  if (scan.end >= s.length) {
    holdFrom = schemeStart;
  } else if (compositeComplete(s, schemeEnd, scan, index)) {
    // Round 35: a whitespace composite that already closed
    // (healthy h3 : 1935/live/KEY done) is safe to emit;
    // holding it as a bare authority would buffer prose.
    return 0;
  } else if (rtmpShouldExtendAnalysis(analyzeRtmpRange(
    s, schemeEnd, scan.tokenEnd, scan.extendedDelim, index))) {
    // Delimiter run to the end, or delimiter+fragment
    // chunks reaching the end however many fragments
    // there are (round 30: no 4-chunk cap, a many-word
    // passphrase split across chunks must be held whole):
    // the next chunk may still supply the '@'.
    if (rtmpDelimEnd(s, scan.end) >= s.length) {
      holdFrom = schemeStart;
    } else {
      let p = scan.end;
      let chunks = 0;
      let incomplete = true;
      while (p < s.length) {
        const dEnd = rtmpDelimEnd(s, p);
        if (dEnd === p) { incomplete = false; break; }
        if (dEnd >= s.length) break;
        const cEnd = Math.min(
          firstPosAtLeast(index.delim, dEnd), s.length);
        const chunk = s.slice(dEnd, cEnd);
        if (!chunk || firstAtIn(chunk) !== -1
          || /^rtmps?:\/\//i.test(chunk)) {
          incomplete = false; break;
        }
        chunks++;
        p = cEnd;
      }
      if (incomplete && chunks > 0) holdFrom = schemeStart;
    }
  }
  return holdFrom !== -1 && s.length - holdFrom <= limit
    ? s.length - holdFrom : 0;
}

function rtmpHoldbackLength(text, cap) {
  const limit = cap || 16384;
  const s = String(text || '');
  let hold = partialSchemeLikeSuffixLength(s, limit);
  // Round 33: EVERY scheme-like candidate token in the cap
  // window is evaluated, earliest first, not only the last
  // exact / last scheme-like one. A composite token (pseudo
  // credential + a healthy rtmp/ fragment segment, then a
  // continuation in the next chunk: user:live rtmp/live +
  // ss@host) was split by holding only the last segment —
  // the emitted prefix redacted the first fragment and the
  // held segment recombined with the continuation into
  // rtmp/livess@host, leaking the password. The earliest
  // still-open token holds the whole composite; a complete
  // healthy token before it is closed and emits exact. A
  // syntactic form right after a path separator
  // (host/rtmp/live) is a path segment, not a target,
  // unless its token already bears a credential/query.
  // Linear: one position index, one shared extension memo,
  // candidates before the cap window cannot be held anyway.
  const index = buildRtmpIndex(s);
  const ctx = makeScanCtx();
  const from = Math.max(0, s.length - limit);
  const re = rtmpSchemeLikeRe();
  let m;
  while ((m = re.exec(s)) !== null) {
    if (m.index < from) continue;
    const schemeEnd = m.index + m[0].length;
    if (!isExactRtmpScheme(m[0])
      && !isNonSyntacticSchemeLike(m[0])
      && prevIsSeparator(s, m.index, index)
      && !schemeLikeTokenBearing(s, schemeEnd, m[0], true, index)) {
      continue;
    }
    const tokenHold = rtmpTokenHoldLength(
      s, m.index, schemeEnd, limit, ctx, index);
    if (tokenHold > 0) {
      hold = Math.max(hold, tokenHold);
      break;
    }
  }
  return hold;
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
  // Round 32: nested authority scheme — assembly below
  // drops the embedded colon (rtmp//user:pass@...) and
  // leaks. Redact the raw value instead; only the outer
  // scheme/authority prefix is lowercased (as assembly
  // would), the embedded part stays exact, differing
  // embedded passwords equate (over-block, never leak),
  // and canonicalising the result is a no-op.
  if (nestedAuthorityScheme(raw)) {
    const redacted = redactRtmpCredentials(
      raw.replace(/\/+$/, ''));
    const outer = /^rtmps?:\/\//i.exec(redacted);
    const embedded = outer
      ? embeddedSchemeLike(redacted, outer[0].length, false)
      : null;
    if (!embedded) {
      return outer
        ? outer[0].toLowerCase() + redacted.slice(outer[0].length)
        : redacted;
    }
    return redacted.slice(0, embedded.index).toLowerCase()
      + redacted.slice(embedded.index);
  }
  // Round 36: healthy whitespace port outer
  // (h3 : 1935, h3&#32;:&#32;1935) is exact, matching
  // the embedded form; assembly would drift or blank it.
  {
    const outerPort = parseOuterPortAuthority(raw);
    if (outerPort && outerPort.hasInterleave) {
      return redactEmbeddedRtmpSchemes(
        raw.replace(/\/+$/, ''));
    }
  }
  // Round 34: encoded credential delimiters in the outer
  // authority parse as an opaque hostname and assembly
  // would lowercase/leak the password (u2%3apass%40h3).
  // Redact the raw value instead (differing embedded
  // passwords equate, over-block, never leak); the
  // resulting ***@host placeholder canonicalises to
  // itself below, so canonicalising is idempotent. A
  // healthy alt-colon port (h3%3A1935) assembles as
  // before.
  {
    const outerCred = outerAuthorityCredential(raw);
    // Only when WHATWG sees no userinfo at all is the
    // authority opaque; a literal '@' userinfo containing
    // %40 in the password is dropped by assembly as
    // before and still equates with the clean twin.
    // Round 38: a '#' inside an alt delimiter in the
    // authority (u2&#38%3Bcolon;PASS@h3) is a WHATWG
    // fragment start, so assembly kept PASS@h3 as the
    // raw suffix and leaked it; redact raw instead.
    const authHash = outerCred
      && raw.slice(outerCred.authStart, outerCred.authEnd)
        .includes('#');
    if (outerCred && outerCred.credential
      && (outerCred.altDelim || outerCred.encodedWs)
      && ((!url.username && !url.password) || authHash)) {
      return redactRtmpCredentials(raw.replace(/\/+$/, ''))
        .replace(/^rtmps?:\/\//i, (m) => m.toLowerCase());
    }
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
  const cut = findRtmpQueryStart(tail, 0);
  const rawPath = cut === -1 ? tail : tail.slice(0, cut);
  const rawSuffix = cut === -1 ? '' : tail.slice(cut);
  const path = rawPath.replace(/\/+$/, '');
  // Round 31 note: raw path exactness kept a second scheme
  // glued inside the path (key)rtmp://user:pass@host2/live)
  // credential and all in the canonical form, which must
  // never leak. Redact the embedded scheme onward only;
  // the main path/query stay exact.
  // Round 34: a redacted ***@host authority (the canonical
  // form of an encoded-delimiter credential above, or a
  // legacy invalid-authority fallback) stays as-is instead
  // of assembly dropping the placeholder, so canonical
  // forms are idempotent and never equate with the clean
  // twin by accident.
  const authorityRaw = rest
    ? raw.slice(raw.indexOf('://') + 3, rest[0].length) : '';
  if (authorityRaw.startsWith('***@')) {
    return redactEmbeddedRtmpSchemes(
      scheme + '://' + authorityRaw + path + rawSuffix);
  }
  return redactEmbeddedRtmpSchemes(
    scheme + '://' + host + port + path + rawSuffix);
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
  rtmpSchemeLikeRe, RTMP_SCHEME_LIKE_SOURCE, isExactRtmpScheme,
  isNonSyntacticSchemeLike, schemeLikeTokenBearing,
  RTMP_SEPARATOR_SOURCE, sepLengthAt, delimAt, compositeTokenInfo,
  RTMP_AT_SOURCE: RTMP_AT_SLOT.source,
  RTMP_COLON_ALT_SOURCE: RTMP_COLON_SLOT.altSource,
  buildRtmpIndex,
  findRtmpQueryStart, RTMP_ENTITY_SOURCE,
  partialSchemeLikeSuffixLength,
};
