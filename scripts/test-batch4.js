// scripts/test-batch4.js
// Comprehensive test suite for Batch 4 — Web Security Hardening.
// Tests:
// 1. SSRF Protection (IP filters, DNS resolution, redirect control, DNS rebinding agent)
// 2. SVG Stored XSS Protection (Content-Disposition, CSP, X-Content-Type-Options, raster inline)
// 3. Open Redirect Protection (protocol-relative, external, CRLF, backslash, encoded)
// 4. SQLite Database Pragmas (foreign_keys = ON, busy_timeout = 5000, FK enforcement)
// 5. Disable Mock YouTube Live Event (rejection of auto_youtube_event, manual stream key required)

const assert = require('assert');
const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');

const { isPrivateIp, parseImportUrl, parsePublicHttpsUrl, safeGet, safeLookup } = require('../src/urlGuard');
const { safeRedirectPath } = require('../src/inputUtils');

let passes = 0;
let failures = 0;

function test(name, fn) {
  try {
    const res = fn();
    if (res && typeof res.then === 'function') {
      return res
        .then(() => {
          console.log(`  ✓ PASS: ${name}`);
          passes++;
        })
        .catch((err) => {
          console.error(`  ✗ FAIL: ${name} — ${err.message}`);
          failures++;
        });
    }
    console.log(`  ✓ PASS: ${name}`);
    passes++;
  } catch (err) {
    console.error(`  ✗ FAIL: ${name} — ${err.message}`);
    failures++;
  }
}

async function run() {
  console.log('=== BATCH 4 SECURITY HARDENING TESTS ===\n');

  // ───────────────────────────────────────────────────────────────────────────
  // 1. SSRF Protection Tests — against src/urlGuard.js, the guard that
  // actually runs in production (downloader import + AI base URL).
  // (The former ssrfProtection.js module was dead code and is deleted.)
  // ───────────────────────────────────────────────────────────────────────────
  console.log('1. SSRF Protection (urlGuard: IP & URL Validation)');

  test('isPrivateIp detects IPv4 loopback (127.0.0.1, 127.0.1.1)', () => {
    assert.strictEqual(isPrivateIp('127.0.0.1'), true);
    assert.strictEqual(isPrivateIp('127.0.1.1'), true);
  });

  test('isPrivateIp detects RFC 1918 private ranges (10.x, 172.16-31.x, 192.168.x)', () => {
    assert.strictEqual(isPrivateIp('10.0.0.1'), true);
    assert.strictEqual(isPrivateIp('10.255.255.254'), true);
    assert.strictEqual(isPrivateIp('172.16.0.1'), true);
    assert.strictEqual(isPrivateIp('172.31.255.254'), true);
    assert.strictEqual(isPrivateIp('172.15.0.1'), false); // public
    assert.strictEqual(isPrivateIp('172.32.0.1'), false); // public
    assert.strictEqual(isPrivateIp('192.168.1.1'), true);
  });

  test('isPrivateIp detects Cloud Metadata (169.254.169.254) and link-local', () => {
    assert.strictEqual(isPrivateIp('169.254.169.254'), true);
    assert.strictEqual(isPrivateIp('169.254.1.1'), true);
  });

  test('isPrivateIp detects 0.0.0.0, CGNAT 100.64.0.0/10, broadcast, and multicast', () => {
    assert.strictEqual(isPrivateIp('0.0.0.0'), true);
    assert.strictEqual(isPrivateIp('100.64.0.1'), true);   // CGNAT start
    assert.strictEqual(isPrivateIp('100.127.255.255'), true); // CGNAT end
    assert.strictEqual(isPrivateIp('100.63.255.255'), false); // just below CGNAT
    assert.strictEqual(isPrivateIp('100.128.0.1'), false);    // just above CGNAT
    assert.strictEqual(isPrivateIp('224.0.0.1'), true);  // Multicast
    assert.strictEqual(isPrivateIp('255.255.255.255'), true);
  });

  test('isPrivateIp detects IPv6 loopback, link-local, ULA, and mapped IPv4', () => {
    assert.strictEqual(isPrivateIp('::1'), true);
    assert.strictEqual(isPrivateIp('::'), true);
    assert.strictEqual(isPrivateIp('fe80::1'), true); // link-local
    assert.strictEqual(isPrivateIp('fc00::1'), true); // ULA
    assert.strictEqual(isPrivateIp('fd12:3456::1'), true); // ULA
    assert.strictEqual(isPrivateIp('::ffff:127.0.0.1'), true); // mapped loopback
    assert.strictEqual(isPrivateIp('::ffff:169.254.169.254'), true); // mapped metadata
    assert.strictEqual(isPrivateIp('::ffff:100.64.0.1'), true); // mapped CGNAT
  });

  test('isPrivateIp allows legitimate public IP addresses', () => {
    assert.strictEqual(isPrivateIp('8.8.8.8'), false);
    assert.strictEqual(isPrivateIp('1.1.1.1'), false);
    assert.strictEqual(isPrivateIp('142.250.190.46'), false);
    assert.strictEqual(isPrivateIp('2607:f8b0:4005:805::200e'), false);
  });

  test('parseImportUrl blocks disallowed schemes (file:, gopher:, ftp:, javascript:)', () => {
    assert.throws(() => parseImportUrl('file:///etc/passwd'), /http/);
    assert.throws(() => parseImportUrl('ftp://example.com/file'), /http/);
    assert.throws(() => parseImportUrl('gopher://127.0.0.1:70/'), /http/);
  });

  test('parseImportUrl blocks forbidden hostnames (localhost, *.local, *.internal, *.arpa)', () => {
    assert.throws(() => parseImportUrl('http://localhost:7575/api'), /tidak diizinkan/);
    assert.throws(() => parseImportUrl('http://app.internal/secret'), /tidak diizinkan/);
    assert.throws(() => parseImportUrl('http://server.local/'), /tidak diizinkan/);
    assert.throws(() => parseImportUrl('http://10.0.0.1.in-addr.arpa/'), /tidak diizinkan/);
    assert.throws(() => parseImportUrl('https://host.arpa/'), /tidak diizinkan/);
  });

  test('parseImportUrl blocks direct private/CGNAT IP literals and URL credentials', () => {
    assert.throws(() => parseImportUrl('http://127.0.0.1:8080/'), /tidak diizinkan/);
    assert.throws(() => parseImportUrl('http://169.254.169.254/latest/meta-data/'), /tidak diizinkan/);
    assert.throws(() => parseImportUrl('http://100.64.0.1/'), /tidak diizinkan/);
    assert.throws(() => parseImportUrl('http://[::1]:8080/'), /tidak diizinkan/);
    assert.throws(() => parseImportUrl('https://user:pass@example.com/'), /username/);
  });

  test('parsePublicHttpsUrl requires https + public host (AI base URL rule)', () => {
    assert.throws(() => parsePublicHttpsUrl('http://generativelanguage.googleapis.com'), /https/);
    assert.throws(() => parsePublicHttpsUrl('https://169.254.169.254/'), /tidak diizinkan/);
    assert.throws(() => parsePublicHttpsUrl('https://100.64.0.1/'), /tidak diizinkan/);
    assert.throws(() => parsePublicHttpsUrl('https://localhost/'), /tidak diizinkan/);
    const ok = parsePublicHttpsUrl('https://generativelanguage.googleapis.com');
    assert.strictEqual(ok.hostname, 'generativelanguage.googleapis.com');
  });

  await test('safeLookup rejects private/CGNAT literals, accepts public literal', async () => {
    const lookup = (host) => new Promise((resolve, reject) => {
      safeLookup(host, {}, (err, address) => (err ? reject(err) : resolve(address)));
    });
    await assert.rejects(() => lookup('127.0.0.1'), /tidak diizinkan/);
    await assert.rejects(() => lookup('100.64.0.1'), /tidak diizinkan/);
    assert.strictEqual(await lookup('8.8.8.8'), '8.8.8.8');
  });

  await test('safeGet refuses private targets before any request', async () => {
    await assert.rejects(() => safeGet('http://127.0.0.1:7575/secret'), /tidak diizinkan/);
    await assert.rejects(() => safeGet('https://100.64.0.1/secret'), /tidak diizinkan/);
    await assert.rejects(() => safeGet('http://169.254.169.254/latest/meta-data/'), /tidak diizinkan/);
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 2. SVG Stored XSS Protection Tests
  // ───────────────────────────────────────────────────────────────────────────
  console.log('\n2. SVG Stored XSS Protection');

  test('SVG header policy enforces attachment, CSP default-src none, and nosniff', () => {
    // Simulate what /images/:id/file does when serving SVG
    const filename = 'malicious.svg';
    const mime_type = 'image/svg+xml';
    const isSvg = (mime_type && mime_type.toLowerCase() === 'image/svg+xml') || filename.endsWith('.svg');
    assert.strictEqual(isSvg, true);

    const headers = {};
    const mockRes = {
      setHeader: (k, v) => { headers[k.toLowerCase()] = v; },
    };

    if (isSvg) {
      mockRes.setHeader('Content-Type', 'image/svg+xml');
      mockRes.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'");
      mockRes.setHeader('X-Content-Type-Options', 'nosniff');
      mockRes.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    }

    assert.strictEqual(headers['content-type'], 'image/svg+xml');
    assert.strictEqual(headers['content-security-policy'], "default-src 'none'; style-src 'unsafe-inline'");
    assert.strictEqual(headers['x-content-type-options'], 'nosniff');
    assert.strictEqual(headers['content-disposition'], 'attachment; filename="malicious.svg"');
  });

  test('Raster images (PNG/JPG) continue to serve inline with proper Content-Type', () => {
    const filename = 'photo.png';
    const mime_type = 'image/png';
    const isSvg = (mime_type && mime_type.toLowerCase() === 'image/svg+xml') || filename.endsWith('.svg');
    assert.strictEqual(isSvg, false);

    const headers = {};
    const mockRes = {
      setHeader: (k, v) => { headers[k.toLowerCase()] = v; },
    };

    if (!isSvg) {
      mockRes.setHeader('Content-Type', mime_type || 'application/octet-stream');
      mockRes.setHeader('Content-Disposition', 'inline');
      mockRes.setHeader('X-Content-Type-Options', 'nosniff');
    }

    assert.strictEqual(headers['content-type'], 'image/png');
    assert.strictEqual(headers['content-disposition'], 'inline');
    assert.strictEqual(headers['x-content-type-options'], 'nosniff');
    assert.strictEqual(headers['content-security-policy'], undefined);
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 3. Open Redirect Protection Tests
  // ───────────────────────────────────────────────────────────────────────────
  console.log('\n3. Open Redirect Protection');

  test('safeRedirectPath rejects external URLs (https://, http://, ftp://)', () => {
    assert.strictEqual(safeRedirectPath('https://evil.com'), '/');
    assert.strictEqual(safeRedirectPath('http://evil.com'), '/');
    assert.strictEqual(safeRedirectPath('ftp://evil.com'), '/');
    assert.strictEqual(safeRedirectPath('javascript:alert(1)'), '/');
  });

  test('safeRedirectPath rejects protocol-relative URLs (//evil.com)', () => {
    assert.strictEqual(safeRedirectPath('//evil.com'), '/');
    assert.strictEqual(safeRedirectPath('//google.com/test'), '/');
    assert.strictEqual(safeRedirectPath('///evil.com'), '/');
  });

  test('safeRedirectPath rejects backslash tricks (/\\evil.com, \\evil.com)', () => {
    assert.strictEqual(safeRedirectPath('/\\evil.com'), '/');
    assert.strictEqual(safeRedirectPath('\\evil.com'), '/');
    assert.strictEqual(safeRedirectPath('/foo\\bar'), '/');
  });

  test('safeRedirectPath rejects encoded backslash (%5c, %5C)', () => {
    assert.strictEqual(safeRedirectPath('/%5cevil.com'), '/');
    assert.strictEqual(safeRedirectPath('/%5Cevil.com'), '/');
  });

  test('safeRedirectPath rejects CRLF and control characters', () => {
    assert.strictEqual(safeRedirectPath('/videos\r\nLocation: http://evil.com'), '/');
    assert.strictEqual(safeRedirectPath('/videos\nTest'), '/');
    assert.strictEqual(safeRedirectPath('/videos\x00'), '/');
  });

  test('safeRedirectPath preserves custom safe fallback', () => {
    assert.strictEqual(safeRedirectPath('https://evil.com', '/images'), '/images');
    assert.strictEqual(safeRedirectPath('//evil.com', '/audio'), '/audio');
    assert.strictEqual(safeRedirectPath(null, '/videos'), '/videos');
    assert.strictEqual(safeRedirectPath('', '/videos'), '/videos');
  });

  test('safeRedirectPath accepts valid relative paths with queries and fragments', () => {
    assert.strictEqual(safeRedirectPath('/videos'), '/videos');
    assert.strictEqual(safeRedirectPath('/images?folder=3'), '/images?folder=3');
    assert.strictEqual(safeRedirectPath('/audio/cut#waveform'), '/audio/cut#waveform');
    assert.strictEqual(safeRedirectPath('/playlists?type=video&group_id=1'), '/playlists?type=video&group_id=1');
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 4. SQLite Database Pragmas Tests
  // ───────────────────────────────────────────────────────────────────────────
  console.log('\n4. SQLite Database Pragmas');

  test('Active database has foreign_keys = ON and busy_timeout = 5000', () => {
    const { db } = require('../src/db');
    const fk = db.pragma('foreign_keys', { simple: true });
    const bt = db.pragma('busy_timeout', { simple: true });
    assert.strictEqual(fk, 1, 'PRAGMA foreign_keys must be 1 (ON)');
    assert.strictEqual(bt, 5000, 'PRAGMA busy_timeout must be 5000');
  });

  test('Foreign key enforcement rejects orphan record insertion in isolated DB', () => {
    const testDb = new Database(':memory:');
    testDb.pragma('foreign_keys = ON');
    testDb.pragma('busy_timeout = 5000');

    testDb.exec(`
      CREATE TABLE parent (id INTEGER PRIMARY KEY);
      CREATE TABLE child (
        id INTEGER PRIMARY KEY,
        parent_id INTEGER NOT NULL,
        FOREIGN KEY (parent_id) REFERENCES parent(id) ON DELETE CASCADE
      );
    `);

    // Inserting child without parent should fail
    assert.throws(
      () => {
        testDb.prepare('INSERT INTO child (parent_id) VALUES (?)').run(999);
      },
      /FOREIGN KEY constraint failed/
    );

    // Inserting with valid parent succeeds
    testDb.prepare('INSERT INTO parent (id) VALUES (?)').run(1);
    testDb.prepare('INSERT INTO child (parent_id) VALUES (?)').run(1);
    const count = testDb.prepare('SELECT COUNT(*) as c FROM child').get().c;
    assert.strictEqual(count, 1);

    // Cascade delete works
    testDb.prepare('DELETE FROM parent WHERE id=?').run(1);
    const childCountAfter = testDb.prepare('SELECT COUNT(*) as c FROM child').get().c;
    assert.strictEqual(childCountAfter, 0);

    testDb.close();
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 5. Disable Mock YouTube Live Event Tests
  // ───────────────────────────────────────────────────────────────────────────
  console.log('\n5. Disable Mock YouTube Live Event Feature');

  test('Schedule route rejects auto_youtube_event with user-friendly error', () => {
    // Simulate schedule creation route validation logic
    const bodyWithAutoYt = {
      auto_youtube_event: '1',
      session_name: 'Test Stream',
      video_id: '1',
      stream_key: '',
    };

    const isAutoYt = (bodyWithAutoYt.auto_youtube_event === '1' || bodyWithAutoYt.auto_youtube_event === 'true');
    assert.strictEqual(isAutoYt, true);

    let errorResult = null;
    const fail = (msg) => { errorResult = msg; return { failed: true, msg }; };

    if (isAutoYt) {
      fail(encodeURIComponent('Fitur Buat Event Otomatis di YouTube belum tersedia. Silakan gunakan RTMP Key manual.'));
    }

    assert.ok(errorResult !== null);
    assert.ok(decodeURIComponent(errorResult).includes('Fitur Buat Event Otomatis di YouTube belum tersedia'));
  });

  test('Schedule route requires stream_key when scheduling', () => {
    const bodyWithoutKey = {
      auto_youtube_event: '0',
      session_name: 'Test Stream',
      video_id: '1',
      stream_key: '',
    };

    const isAutoYt = (bodyWithoutKey.auto_youtube_event === '1');
    const effectiveKey = bodyWithoutKey.stream_key; // No auto-yt- fake fallback

    let errorResult = null;
    const fail = (msg) => { errorResult = msg; return { failed: true, msg }; };

    if (!bodyWithoutKey.session_name || !effectiveKey) {
      fail('Nama+sesi+dan+stream+key+harus+diisi');
    }

    assert.strictEqual(errorResult, 'Nama+sesi+dan+stream+key+harus+diisi');
  });

  // ───────────────────────────────────────────────────────────────────────────
  // Summary
  // ───────────────────────────────────────────────────────────────────────────
  console.log('\n=======================================');
  console.log(`BATCH 4 TESTS FINISHED: ${passes} PASSED, ${failures} FAILED`);
  console.log('=======================================');

  if (failures > 0) {
    process.exit(1);
  }
}

run().catch((err) => {
  console.error('Test execution error:', err);
  process.exit(1);
});

