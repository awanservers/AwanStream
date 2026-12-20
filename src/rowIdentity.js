'use strict';
const crypto = require('crypto');
// Round 18: boot/reconcile UPDATEs and DELETEs must address ONE
// physical row. WHERE id=? overwrites/deletes every row sharing
// a duplicate id, never matches a NULL id, and a lossy Number
// id above 2^53 matches nothing (or the wrong row). This helper
// resolves how a table's rows can be addressed safely:
//   - an unshadowed rowid/_rowid_/oid alias (selected as TEXT
//     so an int64 rowid stays precise without safeIntegers
//     turning every other integer column into BigInt), or
//   - the WITHOUT ROWID primary key, or
//   - an id column, only usable after proving per row that it
//     matches exactly one physical row (kind 'id-unique').
// Returns null for views/virtual tables/missing tables and
// tables with none of the above: callers must skip and log
// instead of guessing. src/db.js and src/secretBox.js carry
// their own copies tuned to their call sites.
//
// Round 19: the identity SELECT alias must never collide with
// a real user column. With a fixed '__rid' alias and
// SELECT <identity>, * the user's own __rid column (later in
// the result) overwrote the physical identity, so scheduler/
// uploader transitions hit the wrong row or none. Aliases are
// now chosen dynamically against the table's actual columns
// (__awan_rid, then __awan_rid_1, ...), so a user column of
// any of those names is preserved and identity stays exact.

const quoteIdent = (name) => '"' + String(name).replace(/"/g, '""') + '"';

// First alias derived from `base` that no column in `names`
// (a Set of lowercase column names) already uses. Comparison
// is case-insensitive: SQLite identifiers fold case, and the
// result object key must differ from every user column key.
function unusedIdentityKey(names, base) {
  let key = base;
  for (let n = 1; names.has(key.toLowerCase()); n++) {
    key = base + '_' + n;
  }
  names.add(key.toLowerCase());
  return key;
}

function blankSqlQuoted(sql) {
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === '-' && sql[i + 1] === '-') {
      while (i < sql.length && sql[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && sql[i + 1] === '*') {
      i += 2;
      while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) i++;
      i += 2;
      out += ' ';
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      i++;
      while (i < sql.length) {
        if (sql[i] === ch) {
          if (sql[i + 1] === ch) { i += 2; continue; }
          i++; break;
        }
        i++;
      }
      out += ch === "'" ? "''" : '""';
      continue;
    }
    if (ch === '[') {
      while (i < sql.length && sql[i] !== ']') i++;
      if (i < sql.length) i++;
      out += '""';
      continue;
    }
    out += ch; i++;
  }
  return out;
}

function sqlIsWithoutRowid(sql) {
  const bare = blankSqlQuoted(sql || '');
  const open = bare.indexOf('(');
  if (open < 0) return false;
  let depth = 0;
  for (let i = open; i < bare.length; i++) {
    if (bare[i] === '(') depth++;
    else if (bare[i] === ')') {
      depth--;
      if (depth === 0) return /\bWITHOUT\s+ROWID\b/i.test(bare.slice(i + 1));
    }
  }
  return false;
}

function resolveRowIdentity(db, table) {
  let obj = null;
  try {
    obj = db.prepare('SELECT type, name, sql FROM sqlite_master '
      + "WHERE name = ? COLLATE NOCASE AND type != 'trigger'")
      .get(table) || null;
  } catch (_) {
    return null;
  }
  if (!obj || obj.type !== 'table'
    || /^\s*CREATE\s+VIRTUAL\s+TABLE\b/i.test(blankSqlQuoted(obj.sql || ''))) {
    return null;
  }
  let xinfo;
  try {
    xinfo = db.prepare('PRAGMA table_xinfo(' + quoteIdent(obj.name) + ')').all();
  } catch (_) {
    return null;
  }
  const names = new Set(xinfo.map((c) => String(c.name).toLowerCase()));
  let kind = null;
  let cols = null;
  if (!sqlIsWithoutRowid(obj.sql || '')) {
    const alias = ['rowid', '_rowid_', 'oid'].find((a) => !names.has(a));
    if (alias) {
      kind = 'rowid';
      cols = [{ name: alias, key: unusedIdentityKey(names, '__awan_rid') }];
    }
  } else {
    const pk = xinfo.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk);
    if (pk.length && pk.every((c) => c.hidden < 2)) {
      kind = 'pk';
      cols = pk.map((c, i) => ({
        name: c.name,
        key: unusedIdentityKey(names, '__awan_pk' + i),
      }));
    }
  }
  if (!cols) {
    const idCol = xinfo.find((c) => String(c.name).toLowerCase() === 'id');
    if (idCol && idCol.hidden < 2) {
      kind = 'id-unique';
      cols = [{ name: idCol.name, key: unusedIdentityKey(names, '__awan_idmatch') }];
    }
  }
  if (!cols) return null;
  const identity = {
    kind,
    cols,
    // prefix: table alias with trailing dot, e.g. 's.' or ''.
    selectSql(prefix = '') {
      return cols.map((c) => (kind === 'rowid'
        ? 'CAST(' + prefix + quoteIdent(c.name) + ' AS TEXT)'
        : prefix + quoteIdent(c.name))
        + ' AS ' + quoteIdent(c.key)).join(', ');
    },
    whereSql(prefix = '') {
      return cols.map((c) => (kind === 'rowid'
        ? prefix + quoteIdent(c.name) + ' IS CAST(? AS INTEGER)'
        : prefix + quoteIdent(c.name) + ' IS ?')).join(' AND ');
    },
    values(row) {
      return cols.map((c) => row[c.key]);
    },
    hasValues(row) {
      return !!row && cols.every((c) => row[c.key] !== undefined);
    },
    // Stable per-physical-row key for busy/just-started sets.
    // Type-tagged so id 1 and id '1' (different rows under a
    // no-affinity column) never share a key.
    rowKey(row) {
      if (!identity.hasValues(row)) return null;
      // Length-prefixed components (round 20 minor 5): a plain
      // '|' join collided for composite PKs ('a|b','c') vs
      // ('a','b|c'), aliasing two physical rows in busy/
      // just-started sets.
      return kind + ':' + cols.map((c) => {
        const v = row[c.key];
        const text = Buffer.isBuffer(v) ? v.toString('hex')
          : (v === null ? '' : String(v));
        const tag = Buffer.isBuffer(v) ? 'blob'
          : (v === null ? 'null' : typeof v);
        return tag + ':' + text.length + ':' + text;
      }).join('|');
    },
    // Only meaningful for kind 'id-unique'; rowid/PK identities
    // are unique by construction.
    isUnique(dbHandle, row) {
      if (kind !== 'id-unique') return true;
      const matches = dbHandle.prepare('SELECT COUNT(*) AS c FROM '
        + quoteIdent(table) + ' WHERE ' + identity.whereSql())
        .safeIntegers(true).get(...identity.values(row)).c;
      return Number(matches) === 1;
    },
  };
  return identity;
}


// Round 22: opaque prefill token pinning ONE physical row plus
// a fingerprint of its snapshot at GET time. Edit forms carry
// it back so save/uncheck/delete act on the row the user saw —
// duplicate ids, NULL ids and int64 ids included — and fail
// honestly when that row changed/vanished between GET and
// POST instead of silently hitting a different row. Values are
// type-tagged (id 1 vs '1' vs blob never alias). The token is
// not a credential: it only names a row the admin already saw.
function tagValue(v) {
  if (v === null || v === undefined) return ['null', ''];
  if (Buffer.isBuffer(v)) return ['blob', v.toString('hex')];
  if (typeof v === 'bigint') {
    // Safe-range BigInt and Number are the same stored value
    // (safeIntegers vs normalizeRow callers must agree).
    return v >= BigInt(Number.MIN_SAFE_INTEGER)
      && v <= BigInt(Number.MAX_SAFE_INTEGER)
      ? ['number', v.toString()] : ['bigint', v.toString()];
  }
  if (typeof v === 'number') return ['number', String(v)];
  return [typeof v, String(v)];
}
function rowFingerprint(identity, row) {
  const skip = new Set(identity ? identity.cols.map((c) => c.key) : []);
  const parts = Object.keys(row || {}).filter((k) => !skip.has(k))
    .sort().map((k) => [k, tagValue(row[k])]);
  return crypto.createHash('sha256')
    .update(JSON.stringify(parts)).digest('hex');
}
function encodeRowToken(identity, row, context) {
  if (!identity || !identity.hasValues(row)) return '';
  const payload = {
    k: identity.kind,
    v: identity.values(row).map(tagValue),
    f: rowFingerprint(identity, row),
  };
  // Round 23 minor: bind the prefill context (app timezone) the
  // form was rendered in. A token issued before a TZ change +
  // restart must not let the stale form reinterpret its wall
  // times in the new zone and convert/shift the row; matching
  // with an expected context rejects it for a reload instead.
  if (context !== undefined) payload.c = context;
  return 'v1.' + Buffer.from(JSON.stringify(payload), 'utf8')
    .toString('base64url');
}
function decodeRowToken(token) {
  if (typeof token !== 'string' || !token.startsWith('v1.')
    || token.length > 4096) return null;
  try {
    const payload = JSON.parse(Buffer.from(
      token.slice(3), 'base64url').toString('utf8'));
    if (!payload || typeof payload.k !== 'string'
      || !Array.isArray(payload.v) || typeof payload.f !== 'string'
      || !payload.v.every((t) => Array.isArray(t) && t.length === 2
        && typeof t[0] === 'string' && typeof t[1] === 'string')
      || (payload.c !== undefined
        && (typeof payload.c !== 'object' || payload.c === null
          || Array.isArray(payload.c)))) {
      return null;
    }
    return payload;
  } catch (_) {
    return null;
  }
}
// The candidate row a token names, or null when it names none
// of them / the row's snapshot changed since the token was
// issued (fingerprint mismatch). `changed` distinguishes the
// two for an honest error message.
function matchRowToken(identity, rows, token, expectedContext) {
  const payload = decodeRowToken(token);
  if (!identity || !payload || payload.k !== identity.kind
    || payload.v.length !== identity.cols.length) {
    return { row: null, changed: false, invalid: true };
  }
  if (expectedContext !== undefined
    && JSON.stringify(payload.c) !== JSON.stringify(expectedContext)) {
    // Issued under another prefill context (or before context
    // binding existed): stale form, reload — never reinterpret.
    return { row: null, changed: true, invalid: false };
  }
  const wanted = JSON.stringify(payload.v);
  const row = (rows || []).find((r) => identity.hasValues(r)
    && JSON.stringify(identity.values(r).map(tagValue)) === wanted);
  if (!row) return { row: null, changed: true, invalid: false };
  if (rowFingerprint(identity, row) !== payload.f) {
    return { row: null, changed: true, invalid: false };
  }
  return { row, changed: false, invalid: false };
}

module.exports = {
  resolveRowIdentity, quoteIdent, unusedIdentityKey,
  encodeRowToken, decodeRowToken, matchRowToken, rowFingerprint,
};
