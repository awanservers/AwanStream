'use strict';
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

module.exports = { resolveRowIdentity, quoteIdent, unusedIdentityKey };
