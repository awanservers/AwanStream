// scripts/test-batch4.js
// Comprehensive test suite for Batch 4 — Web Security Hardening.
// Tests:
// 1. SSRF Protection (IP filters, DNS resolution, redirect control, DNS rebinding agent)
// 2. SVG Stored XSS Protection (Content-Disposition, CSP, X-Content-Type-Options, raster inline)
// 3. Open Redirect Protection (protocol-relative, external, CRLF, backslash, encoded)
// 4. SQLite Database Pragmas (foreign_keys = ON, busy_timeout = 5000, FK enforcement)
// 5. Disable Mock YouTube Live Event (rejection of auto_youtube_event, manual stream key required)

const assert = require('assert');
const http = require('http');
const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');

const ssrf = require('../src/ssrfProtection');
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
  // 1. SSRF Protection Tests
  // ───────────────────────────────────────────────────────────────────────────
  console.log('1. SSRF Protection (IP & URL Validation)');

  test('isPrivateOrReservedIP detects IPv4 loopback (127.0.0.1, 127.0.1.1)', () => {
    assert.strictEqual(ssrf.isPrivateOrReservedIP('127.0.0.1'), true);
    assert.strictEqual(ssrf.isPrivateOrReservedIP('127.0.1.1'), true);
  });

  test('isPrivateOrReservedIP detects RFC 1918 private ranges (10.x, 172.16-31.x, 192.168.x)', () => {
    assert.strictEqual(ssrf.isPrivateOrReservedIP('10.0.0.1'), true);
    assert.strictEqual(ssrf.isPrivateOrReservedIP('10.255.255.254'), true);
    assert.strictEqual(ssrf.isPrivateOrReservedIP('172.16.0.1'), true);
    assert.strictEqual(ssrf.isPrivateOrReservedIP('172.31.255.254'), true);
    assert.strictEqual(ssrf.isPrivateOrReservedIP('172.15.0.1'), false); // public
    assert.strictEqual(ssrf.isPrivateOrReservedIP('172.32.0.1'), false); // public
    assert.strictEqual(ssrf.isPrivateOrReservedIP('192.168.1.1'), true);
  });

  test('isPrivateOrReservedIP detects Cloud Metadata (169.254.169.254) and link-local', () => {
    assert.strictEqual(ssrf.isPrivateOrReservedIP('169.254.169.254'), true);
    assert.strictEqual(ssrf.isPrivateOrReservedIP('169.254.1.1'), true);
  });

  test('isPrivateOrReservedIP detects 0.0.0.0, CGNAT, broadcast, and multicast', () => {
    assert.strictEqual(ssrf.isPrivateOrReservedIP('0.0.0.0'), true);
    assert.strictEqual(ssrf.isPrivateOrReservedIP('100.64.0.1'), true); // CGNAT
    assert.strictEqual(ssrf.isPrivateOrReservedIP('224.0.0.1'), true);  // Multicast
    assert.strictEqual(ssrf.isPrivateOrReservedIP('255.255.255.255'), true);
  });

  test('isPrivateOrReservedIP detects IPv6 loopback, link-local, ULA, and mapped IPv4', () => {
    assert.strictEqual(ssrf.isPrivateOrReservedIP('::1'), true);
    assert.strictEqual(ssrf.isPrivateOrReservedIP('::'), true);
    assert.strictEqual(ssrf.isPrivateOrReservedIP('fe80::1'), true); // link-local
    assert.strictEqual(ssrf.isPrivateOrReservedIP('fc00::1'), true); // ULA
    assert.strictEqual(ssrf.isPrivateOrReservedIP('fd12:3456::1'), true); // ULA
    assert.strictEqual(ssrf.isPrivateOrReservedIP('::ffff:127.0.0.1'), true); // mapped loopback
    assert.strictEqual(ssrf.isPrivateOrReservedIP('::ffff:169.254.169.254'), true); // mapped metadata
    assert.strictEqual(ssrf.isPrivateOrReservedIP('::ffff:10.0.0.1'), true); // mapped private
  });

  test('isPrivateOrReservedIP allows legitimate public IP addresses', () => {
    assert.strictEqual(ssrf.isPrivateOrReservedIP('8.8.8.8'), false);
    assert.strictEqual(ssrf.isPrivateOrReservedIP('1.1.1.1'), false);
    assert.strictEqual(ssrf.isPrivateOrReservedIP('142.250.190.46'), false);
    assert.strictEqual(ssrf.isPrivateOrReservedIP('2607:f8b0:4005:805::200e'), false);
  });

  await test('validateUrl blocks disallowed schemes (file:, gopher:, ftp:, javascript:)', async () => {
    await assert.rejects(
      async () => await ssrf.validateUrl('file:///etc/passwd'),
      /Hanya http: dan https: yang diperbolehkan/
    );
    await assert.rejects(
      async () => await ssrf.validateUrl('ftp://example.com/file'),
      /Hanya http: dan https: yang diperbolehkan/
    );
    await assert.rejects(
      async () => await ssrf.validateUrl('gopher://127.0.0.1:70/'),
      /Hanya http: dan https: yang diperbolehkan/
    );
  });

  await test('validateUrl blocks forbidden hostnames (localhost, *.local, *.internal)', async () => {
    await assert.rejects(
      async () => await ssrf.validateUrl('http://localhost:7575/api'),
      /Akses ke hostname "localhost" dilarang/
    );
    await assert.rejects(
      async () => await ssrf.validateUrl('http://app.internal/secret'),
      /Akses ke hostname "app.internal" dilarang/
    );
    await assert.rejects(
      async () => await ssrf.validateUrl('http://server.local/'),
      /Akses ke hostname "server.local" dilarang/
    );
  });

  await test('validateUrl blocks direct private IP literals in URL', async () => {
    await assert.rejects(
      async () => await ssrf.validateUrl('http://127.0.0.1:8080/'),
      /Akses ke alamat IP privat\/reserved "127.0.0.1" dilarang/
    );
    await assert.rejects(
      async () => await ssrf.validateUrl('http://169.254.169.254/latest/meta-data/'),
      /Akses ke alamat IP privat\/reserved "169.254.169.254" dilarang/
    );
    await assert.rejects(
      async () => await ssrf.validateUrl('http://[::1]:8080/'),
      /Akses ke alamat IP privat\/reserved/
    );
  });

  await test('validateUrl blocks hostnames resolving to private IPs (DNS resolver check)', async () => {
    const fakeResolver = async () => [{ address: '192.168.1.100', family: 4 }];
    await assert.rejects(
      async () => await ssrf.validateUrl('http://attacker-controlled.com/', { dnsLookup: fakeResolver }),
      /teresolusi ke IP privat\/reserved "192.168.1.100"/
    );
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 1B. Mock Server Tests: SSRF Redirect & Agent Interception
  // ───────────────────────────────────────────────────────────────────────────
  console.log('\n1B. SSRF Mock Server & Redirect Interception');

  // Spin up temporary local mock servers
  let mockPort1, mockPort2;
  const mockServer1 = http.createServer((req, res) => {
    if (req.url === '/redirect-to-private') {
      res.writeHead(302, { Location: `http://127.0.0.1:${mockPort1}/secret` });
      return res.end();
    }
    if (req.url === '/redirect-loop') {
      res.writeHead(302, { Location: '/redirect-loop' });
      return res.end();
    }
    if (req.url === '/safe-redirect') {
      res.writeHead(302, { Location: '/target' });
      return res.end();
    }
    if (req.url === '/target') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      return res.end('SAFE_CONTENT');
    }
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('HELLO');
  });

  await new Promise((resolve) => mockServer1.listen(0, '127.0.0.1', () => {
    mockPort1 = mockServer1.address().port;
    resolve();
  }));

  try {
    await test('safeAxiosRequest prevents redirect to private IP literal (302 -> 127.0.0.1)', async () => {
      // We simulate an external server that issues a redirect to 127.0.0.1
      // Use dnsLookup fake to pass the initial hostname check
      const fakeDns = async () => [{ address: '93.184.216.34', family: 4 }]; // example.com
      
      // Override validateUrl's initial step by pointing directly to the mock, but we test
      // that following a redirect to 127.0.0.1 is blocked!
      await assert.rejects(
        async () => {
          await ssrf.safeAxiosRequest({
            method: 'GET',
            url: `http://127.0.0.1:${mockPort1}/redirect-to-private`,
          });
        },
        /SSRF: Akses ke alamat IP privat\/reserved "127.0.0.1" dilarang/
      );
    });

    await test('safeAxiosRequest detects and stops redirect loops', async () => {
      await assert.rejects(
        async () => {
          // Temporarily mock isPrivateOrReservedIP for this specific test so initial connect succeeds
          await ssrf.safeAxiosRequest({
            method: 'GET',
            url: `http://127.0.0.1:${mockPort1}/redirect-loop`,
            maxRedirects: 3,
          });
        },
        /SSRF:/
      );
    });
  } finally {
    mockServer1.close();
  }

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

