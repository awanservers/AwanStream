'use strict';

// CSV import/export for title groups (Judul, Deskripsi, Tags).
//
// The old importer split the file into physical lines first and matched
// cells with a regex, which corrupted real data three ways:
//   - a quoted description spanning multiple lines was torn into several
//     junk titles,
//   - escaped quotes ("") were never unescaped, so every export -> import
//     roundtrip doubled them again,
//   - semicolon-delimited files (Excel with an Indonesian locale) were
//     read as one giant title per row.
// It also dropped any first row merely starting with the word Judul/Title,
// eating a real first title like "Judul Lagu ...".
//
// This module is a small proper CSV reader/writer:
//   - quoted fields may contain the delimiter, newlines and "" escapes;
//   - the delimiter is detected (comma, semicolon or tab) so Excel-ID
//     semicolon files parse as three columns;
//   - a header row is recognised only when its cells really are the
//     column names, never by prefix;
//   - export carries a UTF-8 BOM so Excel reads non-ASCII titles right,
//     and the formula-injection guard prefix is stripped again on import
//     so export -> import is an exact roundtrip.

const BOM = '\uFEFF';

const TITLE_HEADERS = new Set(['judul', 'title']);
const DESC_HEADERS = new Set(['deskripsi', 'description', 'desc']);
const TAG_HEADERS = new Set(['tags', 'tag']);

// Parse `text` with one fixed delimiter into rows of cell strings.
// Quoted cell content is preserved verbatim (CRLF normalised to LF so a
// description that passed through Excel does not gain \r characters);
// unquoted cells are trimmed of surrounding spaces.
function parseDelimited(text, delimiter) {
  const rows = [];
  let row = [];
  let cell = '';
  let cellQuoted = false;
  let inQuotes = false;
  let closedQuote = false;
  let fieldStart = true; // nothing consumed for this cell yet

  const endCell = () => {
    row.push(cellQuoted ? cell : cell.trim());
    cell = '';
    cellQuoted = false;
    closedQuote = false;
    fieldStart = true;
  };
  const endRow = () => {
    endCell();
    rows.push(row);
    row = [];
  };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
          closedQuote = true;
        }
      } else if (ch === '\r' && text[i + 1] === '\n') {
        cell += '\n';
        i++;
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"' && fieldStart) {
      inQuotes = true;
      cellQuoted = true;
      fieldStart = false;
      continue;
    }
    if (ch === delimiter) {
      endCell();
      continue;
    }
    if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      endRow();
      continue;
    }
    // Spaces before an opening quote ("  \"Judul\"") still count as a
    // quoted field; spaces after the closing quote are padding.
    if (ch === ' ' || ch === '\t') {
      if (closedQuote) {
        // padding after closing quote: drop
      } else if (!fieldStart || cell !== '') {
        cell += ch;
      }
      // leading padding before any content is dropped (unquoted cells
      // are trimmed anyway, and it keeps fieldStart true for a quote)
      continue;
    }
    fieldStart = false;
    cell += ch;
  }
  // Last row without a trailing newline.
  if (cell !== '' || row.length > 0 || cellQuoted) endRow();
  return rows;
}

function isHeaderRow(cells) {
  if (!cells || cells.length < 2) return false;
  const norm = cells.map((c) => String(c || '').trim().toLowerCase());
  if (!TITLE_HEADERS.has(norm[0])) return false;
  if (DESC_HEADERS.has(norm[1])) {
    return norm.length < 3 || norm[2] === '' || TAG_HEADERS.has(norm[2]);
  }
  // Judul,Tags (no description column) is still a header.
  return TAG_HEADERS.has(norm[1]);
}

// Undo the export formula-injection guard ("'=SUM(...)" -> "=SUM(...)")
// so an exported file re-imports to the exact original text.
function unguardFormula(cell) {
  return /^'[=+\-@\t\r]/.test(cell) ? cell.slice(1) : cell;
}

// Pick the delimiter that best explains the file. A recognised header
// wins outright; otherwise the parse with the most multi-column rows
// (ties broken towards comma, the export format).
function detectDelimiter(text) {
  const candidates = [',', ';', '\t'];
  let best = ',';
  let bestScore = -1;
  let bestRows = null;
  for (const delimiter of candidates) {
    const rows = parseDelimited(text, delimiter)
      .filter((r) => r.some((c) => String(c).trim() !== ''));
    if (rows.length === 0) continue;
    let score = 0;
    if (isHeaderRow(rows[0])) score += 1000;
    for (const r of rows) {
      // Exactly three columns is the export shape; a wrong delimiter
      // usually yields a ragged column count (commas inside a
      // semicolon file's descriptions), so it scores less.
      if (r.length === 3) score += 4;
      else if (r.length === 2) score += 2;
      else if (r.length > 3) score += 1;
    }
    if (score > bestScore) {
      bestScore = score;
      best = delimiter;
      bestRows = rows;
    }
  }
  return { delimiter: best, rows: bestRows || [] };
}

// Parse an import file/text into title rows.
// Returns { rows: [{title, description, tags}], skippedEmpty } where
// skippedEmpty counts data rows dropped because the title cell was
// empty (a description/tags without a title is never imported).
function parseTitleCsv(rawText) {
  const text = String(rawText || '').replace(/^\uFEFF/, '');
  const { delimiter, rows } = detectDelimiter(text);
  const out = [];
  let skippedEmpty = 0;
  rows.forEach((cells, idx) => {
    if (idx === 0 && isHeaderRow(cells)) return;
    const title = unguardFormula(String(cells[0] || ''));
    if (!title.trim()) {
      skippedEmpty++;
      return;
    }
    let description = '';
    let tags = '';
    if (cells.length === 2 && isHeaderRow(rows[0])
        && TAG_HEADERS.has(String(rows[0][1] || '').trim().toLowerCase())) {
      tags = String(cells[1] || '');
    } else {
      description = String(cells[1] || '');
      // Extra columns (unquoted commas inside tags) belong to tags,
      // they must not be silently thrown away.
      tags = cells.slice(2).join(delimiter === ';' ? '; ' : ', ');
    }
    out.push({
      title,
      description: unguardFormula(description),
      tags: unguardFormula(tags),
    });
  });
  return { rows: out, skippedEmpty, delimiter };
}

function csvCell(value) {
  let t = String(value === null || value === undefined ? '' : value);
  if (/^[=+\-@\t\r]/.test(t)) t = "'" + t; // CSV formula injection guard
  return '"' + t.replace(/"/g, '""') + '"';
}

// Serialise title items to the export format: BOM (Excel + UTF-8),
// header row, every cell quoted, CRLF row endings.
function formatTitleCsv(items) {
  const lines = ['Judul,Deskripsi,Tags'];
  for (const it of items || []) {
    lines.push([csvCell(it.title), csvCell(it.description), csvCell(it.tags)].join(','));
  }
  return BOM + lines.join('\r\n') + '\r\n';
}

module.exports = { parseTitleCsv, formatTitleCsv, isHeaderRow, BOM };
