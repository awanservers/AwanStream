// Regression tests for the critical security fixes:
//   1. /api/events requires real auth (checked by source inspection —
//      booting the full app here would need a session store + port)
//   2. chunkUpload uploadId path traversal
//   3. session invalidation when a user is deleted / password changes
//   4. login rate limiter must not trust a spoofed X-Forwarded-For
//   5. import URL SSRF guard (private IPs, schemes, host matching)
// Exits non-zero on the first failure so CI actually gates on it.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

let passed = 0;
function ok(name, fn) {
  fn();
  passed++;
  console.log('  ok -', name);
}

console.log('test-security');

// --- 5. SSRF guard ---------------------------------------------------------
const { isPrivateIp, parseImportUrl } = require('../src/urlGuard');
const { detectSource } = require('../src/downloader');

ok('private/reserved IPs are flagged', () => {
  for (const ip of ['127.0.0.1', '10.0.0.5', '172.16.1.1', '172.31.255.255',
    '192.168.1.1', '169.254.169.254', '0.0.0.0', '224.0.0.1', '::1',
    '100.64.0.1', '100.127.255.255',
    'fe80::1', 'fd00::1', '::ffff:127.0.0.1']) {
    assert.strictEqual(isPrivateIp(ip), true, ip);
  }
  for (const ip of ['8.8.8.8', '1.1.1.1', '172.32.0.1', '100.128.0.1', '2606:4700:4700::1111']) {
    assert.strictEqual(isPrivateIp(ip), false, ip);
  }
});

ok('import URL validation rejects dangerous targets', () => {
  const bad = [
    'http://127.0.0.1:8080/admin',
    'http://169.254.169.254/latest/meta-data/',
    'http://[::1]/',
    'http://localhost:8080/',
    'http://localhost./',
    // Two/three trailing dots canonicalise to the one-dot form,
    // which still resolves - all of them must be stripped.
    'http://localhost../',
    'http://localhost.../',
    'http://foo.local./',
    'http://foo.local../',
    'http://svc.internal./',
    'http://svc.internal.../',
    // Hosts that are only dots strip to empty; empty labels are
    // invalid. Neither may slip through as a "direct" host.
    'https://../video.mp4',
    'https://.../video.mp4',
    'https://.example.com/video.mp4',
    'https://example..com/video.mp4',
    'file:///etc/passwd',
    'ftp://example.com/video.mp4',
    'https://user:pass@example.com/video.mp4',
    'not a url',
  ];
  for (const u of bad) assert.throws(() => parseImportUrl(u), undefined, u);
  assert.ok(parseImportUrl('https://example.com/video.mp4'));
  // Trailing dots on an allowed host are canonicalised away.
  assert.strictEqual(
    parseImportUrl('https://example.com./video.mp4').hostname, 'example.com');
  assert.strictEqual(
    parseImportUrl('https://example.com../video.mp4').hostname, 'example.com');
  assert.strictEqual(
    parseImportUrl('https://example.com.../video.mp4').hostname, 'example.com');
});

ok('source detection matches hostname, not substring', () => {
  const g = 'google' + '.com';
  assert.strictEqual(detectSource('https://drive.' + g + '/file/d/abc/view'), 'gdrive');
  assert.strictEqual(detectSource('https://drive.' + g + './file/d/abc/view'), 'gdrive');
  assert.strictEqual(detectSource('https://drive.' + g + '../file/d/abc/view'), 'gdrive');
  assert.strictEqual(detectSource('https://drive.' + g + '.../file/d/abc/view'), 'gdrive');
  assert.strictEqual(detectSource('https://example.com/drive.' + g + '/file/d/abc'), 'direct');
  assert.throws(() => detectSource('http://127.0.0.1/video.mp4'));
});

ok('removed Mega/MediaFire import hosts are rejected, incl. subdomains', () => {
  for (const u of [
    'https://mega.nz/file/abc',
    'https://mega.co.nz/file/abc',
    'https://www.mediafire.com/file/abc/x.mp4/file',
    'https://download1234.mediafire.com/abc/x.mp4',
    'https://mega.io/file/abc',
    'https://help.mega.io/file/abc',
    // Trailing dot (DNS root label) must not slip the blocklist.
    'https://mega.nz./file/abc',
    'https://mega.co.nz./file/abc',
    'https://mega.io./file/abc',
    'https://help.mega.io./file/abc',
    'https://www.mediafire.com./file/abc/x.mp4/file',
    'https://download1234.mediafire.com./abc/x.mp4',
    // Two/three trailing dots must not slip it either: stripping a
    // single dot left the one-dot form, which still downloads.
    'https://mega.nz../file/abc',
    'https://mega.nz.../file/abc',
    'https://mega.co.nz../file/abc',
    'https://mega.io../file/abc',
    'https://help.mega.io.../file/abc',
    'https://www.mediafire.com../file/abc/x.mp4/file',
    'https://download1234.mediafire.com.../abc/x.mp4',
  ]) {
    assert.throws(() => parseImportUrl(u), /tidak lagi didukung/, u);
    assert.throws(() => detectSource(u), /tidak lagi didukung/, u);
  }
  assert.strictEqual(detectSource('https://example.com/video.mp4'), 'direct');
  assert.strictEqual(detectSource('https://example.com./video.mp4'), 'direct');
  assert.strictEqual(detectSource('https://notmega.io./video.mp4'), 'direct');
  assert.strictEqual(detectSource('https://notmega.nz../video.mp4'), 'direct');
  assert.strictEqual(detectSource('https://mega.nz.example.com../video.mp4'), 'direct');
  assert.strictEqual(detectSource('https://example.com../video.mp4'), 'direct');
});

// --- 2. Chunk upload traversal ---------------------------------------------
const chunkUpload = require('../src/chunkUpload');

ok('uploadId validation', () => {
  assert.strictEqual(chunkUpload.isValidUploadId('a'.repeat(32).replace(/a/g, 'f')), true);
  for (const id of ['../../db', '..%2f..%2fdb', 'abc', '', null, 123,
    'F'.repeat(32), 'f'.repeat(31), 'f'.repeat(33)]) {
    assert.strictEqual(chunkUpload.isValidUploadId(id), false, String(id));
  }
});

ok('traversal ids cannot read/delete outside chunks dir', () => {
  assert.strictEqual(chunkUpload.getSession('../../db'), null);
  assert.throws(() => chunkUpload.saveChunk('../../db', 0, Buffer.from('x')));
  assert.throws(() => chunkUpload.finalize('../../db'));
  // cleanup with a traversal id must be a no-op, not a delete.
  const dbDir = path.join(__dirname, '..', 'db');
  const before = fs.existsSync(dbDir) ? fs.readdirSync(dbDir).length : -1;
  chunkUpload.cleanup('../../db');
  const after = fs.existsSync(dbDir) ? fs.readdirSync(dbDir).length : -1;
  assert.strictEqual(after, before);
});

// --- 4. Rate limiter IP -----------------------------------------------------
const rateLimit = require('../src/rateLimit');

ok('rate limiter ignores spoofed X-Forwarded-For', () => {
  const req = {
    headers: { 'x-forwarded-for': '1.2.3.4' },
    ip: '203.0.113.9',
    connection: { remoteAddress: '203.0.113.9' },
  };
  assert.strictEqual(rateLimit.getClientIp(req), '203.0.113.9');
});

// --- 3. Session invalidation -------------------------------------------------
const { db, ensureSchema } = require('../src/db');
const { sessionUser } = require('../src/auth');

ok('deleted user / changed password kills the session', () => {
  ensureSchema();
  const cols = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
  assert.ok(cols.includes('session_version'), 'session_version column exists');

  const name = 'sectest_' + Date.now();
  const info = db.prepare(
    'INSERT INTO users (username, password_hash) VALUES (?, ?)'
  ).run(name, 'x');
  const id = info.lastInsertRowid;
  try {
    const req = { session: { userId: id, username: name, sessionVersion: 0 } };
    assert.ok(sessionUser(req), 'fresh session valid');

    db.prepare('UPDATE users SET session_version=session_version+1 WHERE id=?').run(id);
    assert.strictEqual(sessionUser(req), null, 'password change revokes old session');
    req.session.sessionVersion = 1;
    assert.ok(sessionUser(req), 'session at new version valid');

    db.prepare('DELETE FROM users WHERE id=?').run(id);
    assert.strictEqual(sessionUser(req), null, 'deleted user session invalid');
  } finally {
    db.prepare('DELETE FROM users WHERE id=?').run(id);
  }
});

// --- 1. SSE auth (source-level) ----------------------------------------------
ok('/api/events is behind requireAuth', () => {
  const app = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
  assert.ok(/app\.get\('\/api\/events',\s*requireAuth/.test(app),
    'SSE route must use requireAuth');
  assert.ok(!app.includes("includes('connect.sid')"),
    'cookie substring check must be gone');
});

// --- 6. Fitur AI sudah dihapus tuntas ---------------------------------------
ok('AI feature is fully removed (service, endpoints, settings UI)', () => {
  assert.ok(!fs.existsSync(path.join(__dirname, '..', 'src', 'aiService.js')),
    'src/aiService.js must stay deleted');
  const profile = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'profile.js'), 'utf8');
  const audio = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'audio.js'), 'utf8');
  const view = fs.readFileSync(path.join(__dirname, '..', 'views', 'profile.ejs'), 'utf8');
  for (const [name, src] of [['profile route', profile], ['audio route', audio], ['profile view', view]]) {
    assert.ok(!/aiService|ai-settings|test-ai|analyze-ai|ai_api_key|aiSettings/.test(src),
      name + ' must not reference the removed AI feature');
  }
});

// --- 7. RTMP target scheme ----------------------------------------------------
ok('ffmpeg stream target only accepts rtmp/rtmps', () => {
  const { assertValidRtmpUrl } = require('../src/streamManager');
  assert.ok(assertValidRtmpUrl('rtmp://a.rtmp.youtube.com/live2'));
  assert.ok(assertValidRtmpUrl('rtmps://live-api-s.facebook.com:443/rtmp'));
  for (const u of ['/tmp/out.flv', 'tcp://127.0.0.1:9999', 'http://127.0.0.1/x',
    'file:///tmp/x', 'rtmp://', '']) {
    assert.throws(() => assertValidRtmpUrl(u), undefined, u);
  }
});

// --- 8. CSRF token ------------------------------------------------------------
ok('CSRF middleware rejects POST without/with wrong token, accepts valid', () => {
  const { csrfProtection } = require('../src/csrf');
  function run(req) {
    let status = null; let nexted = false;
    const res = {
      locals: {},
      status(c) { status = c; return this; },
      type() { return this; },
      json() { return this; },
      send() { return this; },
    };
    csrfProtection(req, res, () => { nexted = true; });
    return { status, nexted, locals: res.locals };
  }
  const session = {};
  // GET issues a token
  const get = run({ method: 'GET', session, headers: {}, query: {}, accepts: () => true });
  assert.strictEqual(get.nexted, true);
  assert.ok(session.csrfToken && get.locals.csrfField.includes(session.csrfToken));
  // POST without token -> 403
  const noTok = run({ method: 'POST', session, headers: {}, body: {}, query: {}, accepts: () => true });
  assert.strictEqual(noTok.status, 403);
  assert.strictEqual(noTok.nexted, false);
  // POST wrong token -> 403
  const bad = run({ method: 'POST', session, headers: { 'x-csrf-token': 'x'.repeat(64) }, body: {}, query: {}, accepts: () => true });
  assert.strictEqual(bad.status, 403);
  // POST valid via body, header, and query (multipart) -> next
  for (const req of [
    { method: 'POST', session, headers: {}, body: { _csrf: session.csrfToken }, query: {} },
    { method: 'POST', session, headers: { 'x-csrf-token': session.csrfToken }, body: {}, query: {} },
    { method: 'PUT', session, headers: {}, body: {}, query: { _csrf: session.csrfToken } },
    { method: 'DELETE', session, headers: { 'x-csrf-token': session.csrfToken }, body: {}, query: {} },
  ]) {
    req.accepts = () => true;
    assert.strictEqual(run(req).nexted, true, req.method);
  }
  // Token is per-session: another session's token must not validate
  const other = {};
  run({ method: 'GET', session: other, headers: {}, query: {}, accepts: () => true });
  const cross = run({ method: 'POST', session, headers: { 'x-csrf-token': other.csrfToken }, body: {}, query: {}, accepts: () => true });
  assert.strictEqual(cross.status, 403);
});

// --- 9. Secret encryption at rest ---------------------------------------------
ok('secretBox encrypts, decrypts, passes legacy plaintext, fails closed', () => {
  process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret-for-secretbox';
  const { encryptSecret, decryptSecret, isEncrypted } = require('../src/secretBox');
  const enc = encryptSecret('live_abc123_streamkey');
  assert.ok(isEncrypted(enc));
  assert.ok(!enc.includes('live_abc123'), 'ciphertext must not contain plaintext');
  assert.strictEqual(decryptSecret(enc), 'live_abc123_streamkey');
  assert.strictEqual(encryptSecret(enc), enc, 'never double-encrypt');
  assert.strictEqual(decryptSecret('legacy-plaintext'), 'legacy-plaintext');
  assert.strictEqual(encryptSecret(''), '');
  assert.strictEqual(decryptSecret(null), null);
  // Tampered ciphertext -> null, not crash, not garbage
  const tampered = enc.slice(0, -4) + 'AAAA';
  assert.strictEqual(decryptSecret(tampered), null);
});

console.log(`test-security: ${passed} passed`);
