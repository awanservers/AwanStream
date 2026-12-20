// Regression tests for the assets/import QA findings:
//   1. audio/image URL import capped like direct upload, with overall +
//      idle timeout and cancel — a slow/oversized source can no longer
//      hang the request or fill the disk
//   2. removed Mega/MediaFire imports are rejected clearly; direct/
//      Content-Disposition imports keep the original filename + ext
//   3. chunked upload validates exact chunk sizes; a complete session
//      whose finalize fails stays resumable (chunks kept, partial
//      merged file removed)
//   4. failed/interrupted video imports leave no orphan error row or
//      partial file
// Reviewer round:
//   5. cancel landing after the download (before/during registration)
//      is honoured, never reported 'done'; progress/cancel are
//      kind-scoped; the UI cancel button works before a jobId exists
//   6. parallel imports share one aggregate disk reservation
//   7. a chunk file lost from a complete session drops out of the
//      received set so resume re-uploads it instead of looping
//   8. over-long original filenames are truncated, extension kept
//   9. audio/image partial files are reconciled on boot (fake DB +
//      temp dirs only — never the real DB/library)
//  10. idle timeout covers the pre-stream phase; ENOSPC stops the
//      Google Drive URL retry loop; non-integer chunk init is a 400
// Re-review round 2:
//  11. picking the resume file must not clear pendingResume before
//      submit (that re-uploaded every chunk); behaviour-tested by
//      running public/js/videos.js against a fake DOM
//  12. import modal cannot close while running; a failed cancel
//      re-enables the button for retry (import-url.js, fake DOM)
//  13. reconcile also sweeps unreferenced files in the uploads root
//      (crash between rename-to-discovered and the DB update)
//  14. trailing-dot hosts and the official .io domain stay blocked,
//      including on a real redirect hop from a local server
//  15. two/three trailing dots stay blocked too (stripping one left
//      the resolvable one-dot form), on the direct path and on a
//      redirect hop; two-dot localhost is rejected and two-dot
//      Drive still detects as gdrive
// Exits non-zero on the first failure so CI actually gates on it.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const http = require('http');
const https = require('https');
const { Readable } = require('stream');

// NOTE: no real-DB reconcile here. downloader.reconcileOnBoot is only
// ever called below with a fake DB + temp dirs.
const downloader = require('../src/downloader');
// Deterministic disk headroom: the cap under test is the caller's
// upload limit, not however full the CI/dev disk happens to be.
const diskCheck = require('../src/diskCheck');
diskCheck.getStats = () => ({ total: 1e12, free: 9e11, used: 1e11, percentUsed: 10 });
const chunkUpload = require('../src/chunkUpload');
const { parseImportUrl, safeGet } = require('../src/urlGuard');

let passed = 0;
async function ok(name, fn) {
  await fn();
  passed++;
  console.log('  ok -', name);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, what) {
  for (let i = 0; i < 200; i++) {
    if (fn()) return;
    await sleep(10);
  }
  throw new Error('timed out waiting for ' + what);
}

// Minimal fake DOM element for running the browser scripts
// (videos.js / import-url.js) under vm and asserting behaviour,
// not just source text.
function fakeEl(props) {
  const listeners = {};
  const el = {
    style: {}, dataset: {}, textContent: '', disabled: false, value: '',
    listeners,
    classList: { add() {}, remove() {}, contains: () => false },
    addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
    appendChild() {}, click() { el.clicked = true; },
    querySelector: () => null, closest: () => null,
  };
  return Object.assign(el, props || {});
}
function runClientScript(relPath, sandbox) {
  const code = fs.readFileSync(path.join(__dirname, '..', relPath), 'utf8');
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: relPath });
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'awan-import-test-'));
const uploadDir = path.join(__dirname, '..', 'public', 'uploads');
const cleanupSessions = [];
const cleanupFiles = [];

async function main() {
  console.log('test-import-chunk');
  // Import timers are unref'd (they must not keep the server alive);
  // keep this test process alive until main() settles.
  const keepAlive = setInterval(() => {}, 1000);
  try {
    await runChecks();
  } finally {
    clearInterval(keepAlive);
  }
}

async function runChecks() {

  // ── 1. Size cap ──────────────────────────────────────────────────────
  await ok('cap rejects oversized content-length before writing', async () => {
    const dest = path.join(tmpDir, 'cap1.bin');
    await assert.rejects(
      downloader.streamToFile(Readable.from([Buffer.alloc(5)]), dest, 100, null, { maxBytes: 10 }),
      /batas ukuran import/);
    assert.strictEqual(fs.existsSync(dest), false, 'partial file left behind');
  });

  await ok('cap aborts mid-stream when total is unknown, partial removed', async () => {
    const dest = path.join(tmpDir, 'cap2.bin');
    const src = Readable.from([Buffer.alloc(8), Buffer.alloc(8), Buffer.alloc(8)]);
    await assert.rejects(
      downloader.streamToFile(src, dest, 0, null, { maxBytes: 10 }),
      /batas ukuran import/);
    assert.strictEqual(fs.existsSync(dest), false, 'partial file left behind');
  });

  await ok('effective cap never exceeds the caller (upload) limit', () => {
    assert.ok(downloader.effectiveCap(50 * 1024 * 1024) <= 50 * 1024 * 1024);
    assert.ok(downloader.effectiveCap(2 * 1024 * 1024 * 1024) <= 2 * 1024 * 1024 * 1024);
    assert.strictEqual(downloader.MAX_VIDEO_IMPORT_BYTES, 5 * 1024 * 1024 * 1024);
  });

  await ok('audio/image routes wire the upload limit into the import job', () => {
    const audio = fs.readFileSync(path.join(__dirname, '..', 'src/routes/audio.js'), 'utf8');
    const images = fs.readFileSync(path.join(__dirname, '..', 'src/routes/images.js'), 'utf8');
    assert.ok(audio.includes('limits: { fileSize: MAX_AUDIO_BYTES }'));
    assert.ok(audio.includes('maxBytes: MAX_AUDIO_BYTES'));
    assert.ok(audio.includes('startFileImport'));
    assert.ok(images.includes('limits: { fileSize: MAX_IMAGE_BYTES }'));
    assert.ok(images.includes('maxBytes: MAX_IMAGE_BYTES'));
    assert.ok(images.includes('startFileImport'));
  });

  // ── 2. Timeout + cancel ──────────────────────────────────────────────
  await ok('idle timeout aborts a stalled download, partial removed', async () => {
    const dest = path.join(tmpDir, 'idle.bin');
    let sent = false;
    const src = new Readable({
      read() {
        if (!sent) { sent = true; this.push(Buffer.alloc(4)); }
        // then silence forever
      },
    });
    await assert.rejects(
      downloader.streamToFile(src, dest, 100, null, { maxBytes: 1000, idleTimeoutMs: 60 }),
      /timeout/i);
    assert.strictEqual(fs.existsSync(dest), false, 'partial file left behind');
  });

  await ok('abort signal cancels a download, partial removed', async () => {
    const dest = path.join(tmpDir, 'cancel.bin');
    const controller = new AbortController();
    let sent = false;
    const src = new Readable({
      read() {
        if (!sent) { sent = true; this.push(Buffer.alloc(4)); }
      },
    });
    const promise = downloader.streamToFile(src, dest, 100, null, {
      maxBytes: 1000, idleTimeoutMs: 5000, signal: controller.signal,
    });
    setTimeout(() => controller.abort(new Error('Import dibatalkan oleh pengguna.')), 30);
    await assert.rejects(promise, /dibatalkan/);
    assert.strictEqual(fs.existsSync(dest), false, 'partial file left behind');
  });

  await ok('cancel() on an unknown/finished job is a no-op', () => {
    assert.strictEqual(downloader.cancel('dl_nope'), false);
  });

  // ── 3. Original filename (Content-Disposition) + removed sources ───
  await ok('Content-Disposition filename parsing (quoted + RFC 5987)', () => {
    assert.strictEqual(
      downloader.parseContentDispositionFilename('attachment; filename="Lagu Saya.flac"'),
      'Lagu Saya.flac');
    assert.strictEqual(
      downloader.parseContentDispositionFilename(
        "attachment; filename*=UTF-8''Lagu%20Saya%20%28Live%29.png"),
      'Lagu Saya (Live).png');
    assert.strictEqual(downloader.parseContentDispositionFilename(null), null);
    assert.strictEqual(downloader.parseContentDispositionFilename('inline'), null);
  });

  await ok('removed Mega/MediaFire import URLs are rejected, never direct-downloaded', async () => {
    const removed = [
      'https://mega.nz/file/abc123#key',
      'https://mega.co.nz/file/abc123',
      'https://www.mediafire.com/file/abc123/song.mp3/file',
      'https://mediafire.com/file/abc123',
      // Download subdomains (the old direct-download hosts) too.
      'https://download1234.mediafire.com/abc/song.mp3',
      'https://g.api.mega.co.nz/cs',
      'https://mega.io/file/abc123',
      'https://help.mega.io/file/abc123',
      // Trailing dot (DNS root label) must not slip the blocklist.
      'https://mega.nz./file/abc123#key',
      'https://mega.co.nz./file/abc123',
      'https://mega.io./file/abc123',
      'https://help.mega.io./file/abc123',
      'https://www.mediafire.com./file/abc123/song.mp3/file',
      'https://download1234.mediafire.com./abc/song.mp3',
      // Two/three trailing dots: stripping a single dot left the
      // one-dot form, which still resolves and downloads.
      'https://mega.nz../file/abc123#key',
      'https://mega.nz.../file/abc123#key',
      'https://mega.co.nz../file/abc123',
      'https://mega.io../file/abc123',
      'https://help.mega.io.../file/abc123',
      'https://www.mediafire.com../file/abc123/song.mp3/file',
      'https://download1234.mediafire.com.../abc/song.mp3',
    ];
    for (const u of removed) {
      assert.throws(() => parseImportUrl(u), /tidak lagi didukung/, u);
      assert.throws(() => downloader.detectSource(u), /tidak lagi didukung/, u);
      // safeGet validates before any request, and revalidates every
      // redirect hop through parseImportUrl, so a direct link that
      // redirects to a removed host is rejected at that hop too.
      await assert.rejects(safeGet(u), /tidak lagi didukung/, u);
      const dir = path.join(tmpDir, 'removed-source');
      await assert.rejects(
        downloader.downloadFileToDir(u, dir, '.mp3', { maxBytes: 1024 }),
        /tidak lagi didukung/, u);
      assert.throws(
        () => downloader.startFileImport({
          url: u, targetDir: dir, defaultExt: '.mp3', maxBytes: 1024,
        }),
        /tidak lagi didukung/, u);
      await assert.rejects(downloader.start(u, 'x', null),
        /tidak lagi didukung/, u);
    }
    // Lookalike hosts are not the removed services and stay direct;
    // Drive detection is untouched.
    assert.strictEqual(
      downloader.detectSource('https://notmega.nz/video.mp4'), 'direct');
    assert.strictEqual(
      downloader.detectSource('https://mega.nz.example.com/video.mp4'), 'direct');
    assert.strictEqual(
      downloader.detectSource('https://notmega.io./video.mp4'), 'direct');
    assert.strictEqual(
      downloader.detectSource('https://mega.io.example.com/video.mp4'), 'direct');
    assert.strictEqual(
      downloader.detectSource('https://notmega.nz../video.mp4'), 'direct');
    assert.strictEqual(
      downloader.detectSource('https://mega.nz.example.com.../video.mp4'), 'direct');
    assert.strictEqual(
      downloader.detectSource('https://drive.google.com./file/d/abc/view'), 'gdrive');
    assert.strictEqual(
      downloader.detectSource('https://drive.google.com../file/d/abc/view'), 'gdrive');
    assert.strictEqual(
      downloader.detectSource('https://drive.google.com.../file/d/abc/view'), 'gdrive');
    assert.strictEqual(
      downloader.detectSource('https://drive.google.com/file/d/abc/view'), 'gdrive');
    // Two/three-dot localhost and dot-only hosts are rejected, not
    // treated as direct links.
    for (const u of ['http://localhost../', 'http://localhost.../',
      'https://../video.mp4', 'https://.../video.mp4']) {
      assert.throws(() => parseImportUrl(u), /tidak diizinkan/, u);
      assert.throws(() => downloader.detectSource(u), /tidak diizinkan/, u);
    }
    assert.strictEqual(
      downloader.detectSource('https://example.com/video.mp4'), 'direct');
    // The removed downloader surface is gone, not just hidden.
    assert.strictEqual(downloader.parseMediaFireFilename, undefined);
  });

  await ok('redirect hop to a removed host is rejected (real local server)', async () => {
    // Real HTTP redirector on loopback. safeGet's SSRF guard rightly
    // refuses loopback as an import target, so the test injects agents
    // whose lookup maps only the initial (public-looking) host to the
    // local server; a lookup for any other host fails loudly, proving
    // a forbidden hop is rejected by parseImportUrl before any
    // connection to it is attempted.
    const targets = {
      '/to-removed-dot': 'https://mega.nz./file/abc123',
      '/to-removed-dl-dot': 'https://download1234.mediafire.com./abc/song.mp3',
      '/to-removed-io': 'https://mega.io/file/abc123',
      '/to-removed-io-sub': 'https://help.mega.io/file/abc123',
      '/to-removed-io-dot': 'https://mega.io./file/abc123',
      '/to-removed-two-dot': 'https://mega.nz../file/abc123',
      '/to-removed-three-dot': 'https://download1234.mediafire.com.../abc/song.mp3',
      '/to-removed-io-two-dot': 'https://mega.io../file/abc123',
      '/to-localhost-two-dot': 'http://localhost../admin',
      '/to-final': '/final',
    };
    const forbidden = Object.keys(targets).filter((r) => r !== '/to-final');
    const hits = [];
    const server = http.createServer((req, res) => {
      hits.push(req.url);
      if (req.url === '/final') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('direct-ok');
        return;
      }
      const location = targets[req.url];
      if (!location) { res.writeHead(404); res.end(); return; }
      res.writeHead(302, { Location: location });
      res.end();
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const lookups = [];
    const lookup = (hostname, options, callback) => {
      if (typeof options === 'function') { callback = options; options = {}; }
      lookups.push(hostname);
      if (hostname !== 'redirect.example.test') {
        return callback(new Error('unexpected lookup: ' + hostname));
      }
      if (options && options.all) {
        return callback(null, [{ address: '127.0.0.1', family: 4 }]);
      }
      return callback(null, '127.0.0.1', 4);
    };
    const httpAgent = new http.Agent({ lookup });
    const httpsAgent = new https.Agent({ lookup });
    try {
      const base = 'http://redirect.example.test:' + server.address().port;
      // proxy: false keeps the test hermetic on machines whose
      // environment sets HTTP(S)_PROXY (axios would route via it).
      const opts = { httpAgent, httpsAgent, timeout: 5000, proxy: false };
      for (const route of forbidden) {
        const expected = route.includes('localhost')
          ? /tidak diizinkan/ : /tidak lagi didukung/;
        await assert.rejects(safeGet(base + route, opts), expected, route);
      }
      // A redirect to an allowed direct file still works end to end.
      const res = await safeGet(base + '/to-final', opts);
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.data, 'direct-ok');
      // Only the initial host was ever resolved/connected to, and the
      // local server saw exactly one request per case (+ the final).
      assert.deepStrictEqual(
        lookups.filter((h) => h !== 'redirect.example.test'), []);
      assert.deepStrictEqual(hits, [...forbidden, '/to-final', '/final']);
    } finally {
      httpAgent.destroy();
      httpsAgent.destroy();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  await ok('unsupported extension is rejected before any download', async () => {
    const dir = path.join(tmpDir, 'ext-check');
    await assert.rejects(
      downloader.downloadFileToDir('https://example.com/evil.exe', dir, '.mp3', {
        maxBytes: 1024, allowedExts: ['.mp3', '.flac'],
      }),
      /tidak didukung/);
    assert.deepStrictEqual(fs.existsSync(dir) ? fs.readdirSync(dir) : [], []);
    assert.throws(
      () => downloader.startFileImport({
        url: 'https://example.com/evil.exe', targetDir: dir, defaultExt: '.mp3',
        maxBytes: 1024, allowedExts: ['.mp3'],
      }),
      /tidak didukung/);
  });

  // ── 4. Chunk size validation + finalize resume ──────────────────────
  await ok('chunk sizes are validated exactly (full + last remainder)', () => {
    const fileSize = chunkUpload.CHUNK_SIZE + 5;
    const { uploadId, totalChunks } = chunkUpload.initSession('movie.mp4', fileSize);
    cleanupSessions.push(uploadId);
    assert.strictEqual(totalChunks, 2);
    assert.strictEqual(chunkUpload.expectedChunkSize(fileSize, 0), chunkUpload.CHUNK_SIZE);
    assert.strictEqual(chunkUpload.expectedChunkSize(fileSize, 1), 5);
    // Short, long, and non-integer-index chunks are all rejected and
    // none of them counts as received.
    assert.throws(() => chunkUpload.saveChunk(uploadId, 0, Buffer.alloc(10)), /Invalid chunk size/);
    assert.throws(() => chunkUpload.saveChunk(uploadId, 1, Buffer.alloc(6)), /Invalid chunk size/);
    assert.throws(() => chunkUpload.saveChunk(uploadId, 1, Buffer.alloc(4)), /Invalid chunk size/);
    assert.throws(() => chunkUpload.saveChunk(uploadId, NaN, Buffer.alloc(5)), /Invalid chunk index/);
    assert.throws(() => chunkUpload.saveChunk(uploadId, 0.5, Buffer.alloc(5)), /Invalid chunk index/);
    assert.deepStrictEqual(chunkUpload.getSession(uploadId).receivedChunks, []);
    chunkUpload.saveChunk(uploadId, 0, Buffer.alloc(chunkUpload.CHUNK_SIZE, 1));
    const done = chunkUpload.saveChunk(uploadId, 1, Buffer.alloc(5, 2));
    assert.strictEqual(done.complete, true);
  });

  await ok('complete session survives a failed finalize and can retry', () => {
    const uploadId = cleanupSessions[cleanupSessions.length - 1];
    const first = chunkUpload.finalize(uploadId);
    cleanupFiles.push(first.filePath);
    assert.strictEqual(first.fileSize, chunkUpload.CHUNK_SIZE + 5);
    // finalize must NOT discard the chunks: the route cleans up only
    // after the DB row exists.
    const session = chunkUpload.getSession(uploadId);
    assert.ok(session && session.complete, 'session discarded by finalize');
    // Simulate the route's DB insert failing: merged file removed,
    // finalize retried from the same chunk set.
    fs.unlinkSync(first.filePath);
    const second = chunkUpload.finalize(uploadId);
    cleanupFiles.push(second.filePath);
    assert.strictEqual(fs.statSync(second.filePath).size, chunkUpload.CHUNK_SIZE + 5);
    chunkUpload.cleanup(uploadId);
    assert.strictEqual(chunkUpload.getSession(uploadId), null);
  });

  await ok('corrupt chunk: finalize removes partial, chunk re-uploadable', () => {
    const { uploadId } = chunkUpload.initSession('small.mp4', 5);
    cleanupSessions.push(uploadId);
    chunkUpload.saveChunk(uploadId, 0, Buffer.from('12345'));
    // Corrupt the stored chunk behind the manager's back.
    const chunkPath = path.join(uploadDir, 'chunks', uploadId, 'chunk_000000');
    fs.writeFileSync(chunkPath, Buffer.from('123'));
    const before = new Set(fs.readdirSync(uploadDir));
    assert.throws(() => chunkUpload.finalize(uploadId), /wrong size/);
    const leftovers = fs.readdirSync(uploadDir).filter((f) => !before.has(f));
    assert.deepStrictEqual(leftovers, [], 'partial merged file left behind');
    // The bad chunk no longer counts as received, so resume re-sends it.
    assert.deepStrictEqual(chunkUpload.getSession(uploadId).receivedChunks, []);
    chunkUpload.saveChunk(uploadId, 0, Buffer.from('12345'));
    const merged = chunkUpload.finalize(uploadId);
    cleanupFiles.push(merged.filePath);
    assert.strictEqual(fs.readFileSync(merged.filePath, 'utf8'), '12345');
    chunkUpload.cleanup(uploadId);
  });

  await ok('wrong-size chunk on disk does not count as received after restart scan', () => {
    const { uploadId } = chunkUpload.initSession('resume.mp4', 5);
    cleanupSessions.push(uploadId);
    chunkUpload.saveChunk(uploadId, 0, Buffer.from('12345'));
    const chunkPath = path.join(uploadDir, 'chunks', uploadId, 'chunk_000000');
    fs.writeFileSync(chunkPath, Buffer.from('12'));
    chunkUpload.reconcileOnBoot(); // rebuilds sessions from disk
    const session = chunkUpload.getSession(uploadId);
    assert.deepStrictEqual(session.receivedChunks, []);
    assert.strictEqual(session.complete, false);
    chunkUpload.cleanup(uploadId);
  });

  await ok('resume banner keeps complete-but-unfinalized sessions', () => {
    const client = fs.readFileSync(path.join(__dirname, '..', 'public/js/videos.js'), 'utf8');
    assert.ok(!client.includes('info.complete) { lsClear()'),
      'client still discards complete sessions');
    assert.ok(client.includes('pendingResume.complete'));
  });

  await ok('picking the resume file re-uploads only the missing chunk', async () => {
    // Behaviour test for the round-2 major: onChange hid the banner
    // via a helper that also nulled pendingResume, so submit saw no
    // resume, opened a fresh session and re-uploaded every chunk.
    const size = 25 * 1024 * 1024; // 3 chunks of 10 MB
    const file = {
      name: 'big.mp4', size, lastModified: 12345,
      slice: (start, end) => ({ size: end - start }),
    };
    const store = new Map([['awanstream:pending_upload', JSON.stringify({
      uploadId: 'up1', totalChunks: 3, title: '', folderId: '',
      file: { name: file.name, size, lastModified: file.lastModified },
    })]]);
    const fetchCalls = [];
    const resp = (j) => ({ ok: true, status: 200, json: async () => j });
    const fetchStub = async (url, opts) => {
      fetchCalls.push({ url: String(url), method: (opts && opts.method) || 'GET' });
      if (String(url).endsWith('/status')) {
        return resp({
          uploadId: 'up1', filename: 'big.mp4', fileSize: size,
          totalChunks: 3, receivedChunks: [0, 2], complete: false,
        });
      }
      if (String(url).startsWith('/videos/disk-check')) return resp({ ok: true });
      if (String(url).endsWith('/finalize')) return resp({ ok: true });
      if (String(url).endsWith('/chunked/init')) {
        return resp({ uploadId: 'fresh-session', totalChunks: 3 });
      }
      throw new Error('unexpected fetch ' + url);
    };
    const xhrCalls = [];
    class FakeXHR {
      constructor() { this.upload = {}; }
      open(method, url) { this.method = method; this.url = url; xhrCalls.push(this); }
      send() {
        this.status = 200; this.readyState = 4;
        this.responseURL = 'http://localhost/videos';
        queueMicrotask(() => this.onload && this.onload());
      }
      abort() {}
    }
    FakeXHR.DONE = 4;

    const progress = fakeEl();
    progress.querySelector = (sel) => (sel.includes('bar') ? fakeEl() : fakeEl());
    const form = fakeEl();
    form.querySelector = (sel) => (sel.includes('title') || sel.includes('folder_id')
      ? fakeEl() : null);
    form.reset = () => {};
    form.requestSubmit = () => form.listeners.submit[0]({ preventDefault() {} });
    const dlg = fakeEl(); dlg.close = () => {};
    const resumeBanner = fakeEl();
    const elements = {
      'upload-form': form, upload: dlg, 'upload-progress': progress,
      'upload-submit': fakeEl(), 'upload-cancel': fakeEl(),
      'upload-file-input': fakeEl(), 'upload-dropzone': fakeEl(),
      'upload-file-list': fakeEl(), 'upload-title-wrap': fakeEl(),
      'resume-banner': resumeBanner, 'resume-banner-info': fakeEl(),
      'resume-banner-resume': fakeEl(), 'resume-banner-discard': fakeEl(),
    };
    let queueOpts = null;
    let items = [];
    let reloaded = false;
    const sandbox = {
      console, setTimeout, clearTimeout, URL, URLSearchParams,
      fetch: fetchStub, XMLHttpRequest: FakeXHR,
      FormData: class { append() {} },
      localStorage: {
        getItem: (k) => (store.has(k) ? store.get(k) : null),
        setItem: (k, v) => store.set(k, v),
        removeItem: (k) => store.delete(k),
      },
      document: {
        getElementById: (id) => elements[id] || null,
        querySelectorAll: () => [],
        addEventListener() {},
        createElement: () => fakeEl(),
      },
      window: {
        location: { pathname: '/videos', search: '', reload() { reloaded = true; } },
        BulkUpload: {
          fmtBytes: (n) => n + ' B',
          create(opts) {
            queueOpts = opts;
            return {
              items: () => items,
              isRunning: () => false,
              reset() {}, cancel() {},
              async run(worker) {
                let okCount = 0; let failed = 0;
                for (const item of items) {
                  try { await worker(item.file, item, () => {}); okCount++; }
                  catch (_) { failed++; }
                }
                return { ok: okCount, failed, cancelled: false };
              },
            };
          },
        },
      },
    };
    runClientScript('public/js/videos.js', sandbox);

    // Open the upload modal: pending session is detected, banner shows.
    dlg.listeners['modal:before-open'][0]();
    await waitFor(() => resumeBanner.style.display === 'flex', 'resume banner');

    // User picks the same file: auto-submit must resume session up1
    // and send only chunk 1 (0 and 2 are already on the server).
    items = [{ file, status: 'pending' }];
    queueOpts.onChange(items);
    await waitFor(() => reloaded, 'reload after resumed finalize');
    assert.ok(!fetchCalls.some((c) => c.url.endsWith('/chunked/init')),
      'resume opened a fresh session: ' + JSON.stringify(fetchCalls));
    assert.deepStrictEqual(xhrCalls.map((x) => x.method + ' ' + x.url),
      ['PUT /videos/chunked/up1/1'],
      'resume must re-upload only the missing chunk');
    assert.ok(fetchCalls.some((c) => c.url === '/videos/chunked/up1/finalize'),
      'resumed session was not finalized');
    assert.strictEqual(store.has('awanstream:pending_upload'), false,
      'pending upload not cleared after finalize');
  });

  // ── 5. Orphan error rows / partial files (fake DB + temp dirs) ─────
  await ok('reconcileOnBoot removes orphan rows + audio/image/root partials', () => {
    const base = path.join(tmpDir, 'reconcile');
    const videoDir = path.join(base, 'videos');
    const audioDir = path.join(base, 'audio');
    const imagesDir = path.join(base, 'images');
    for (const d of [videoDir, audioDir, imagesDir, path.join(videoDir, 'thumbs')]) {
      fs.mkdirSync(d, { recursive: true });
    }
    const files = {
      orphanDl: path.join(videoDir, 'orphan-downloading.mp4'),
      orphanErr: path.join(videoDir, 'orphan-error.mp4'),
      keepVideo: path.join(videoDir, 'keep.mp4'),
      // Crash between rename-to-discovered and the DB filename update:
      // the row still said 'downloading' with the placeholder name, so
      // only the root sweep can see this file.
      renamedOrphan: path.join(videoDir, 'original-name.mp4'),
      rootDotfile: path.join(videoDir, '.gitkeep'),
      thumbKeep: path.join(videoDir, 'thumbs', 'keep.jpg'),
      audioPartial: path.join(audioDir, '123_abc_partial.mp3'),
      audioKeep: path.join(audioDir, 'keep.mp3'),
      audioTmp: path.join(audioDir, 'keep.mp3.norm-tmp.m4a'),
      imagePartial: path.join(imagesDir, '123_abc_partial.png'),
      imageKeep: path.join(imagesDir, 'keep.png'),
      gitkeep: path.join(imagesDir, '.gitkeep'),
    };
    for (const f of Object.values(files)) fs.writeFileSync(f, 'x');
    const deletedIds = [];
    const fakeDb = {
      prepare(sql) {
        // Round 18: reconcile resolves row identity first
        // (sqlite_master + table_xinfo) and deletes by rowid.
        if (sql.includes('sqlite_master')) {
          return { get: () => ({ type: 'table', name: 'videos',
            sql: 'CREATE TABLE videos(id INTEGER, filename TEXT, thumbnail TEXT, status TEXT)' }) };
        }
        if (sql.includes('table_xinfo')) {
          return { all: () => ['id', 'filename', 'thumbnail', 'status']
            .map((name) => ({ name, pk: 0, hidden: 0 })) };
        }
        if (sql.includes('DELETE FROM videos')) {
          return { run: (rid) => deletedIds.push(rid) };
        }
        if (sql.includes('COUNT(*)')) {
          return { get: () => ({ c: 0 }) };
        }
        if (sql.includes('FROM videos')) {
          // Orphan-row query vs the root sweep's referenced-names query
          // (run after those rows are deleted, so only keep.mp4 remains).
          const stmt = { all: () => (sql.includes('status IN') ? [
            { __awan_rid: '1', id: 1, filename: 'orphan-downloading.mp4', thumbnail: null },
            { __awan_rid: '2', id: 2, filename: 'orphan-error.mp4', thumbnail: null },
          ] : [{ filename: 'keep.mp4' }]) };
          stmt.safeIntegers = () => stmt;
          return stmt;
        }
        if (sql.includes('FROM audio_tracks')) {
          return { all: () => [{ filename: 'keep.mp3' }] };
        }
        if (sql.includes('FROM images')) {
          return { all: () => [{ filename: 'keep.png' }] };
        }
        throw new Error('unexpected sql: ' + sql);
      },
    };
    downloader.reconcileOnBoot({ db: fakeDb, uploadDir: videoDir, audioDir, imagesDir });
    // Deleted by physical rowid (text-cast identity), not by id.
    assert.deepStrictEqual(deletedIds, ['1', '2']);
    assert.strictEqual(fs.existsSync(files.orphanDl), false);
    assert.strictEqual(fs.existsSync(files.orphanErr), false);
    assert.strictEqual(fs.existsSync(files.keepVideo), true, 'real video deleted');
    assert.strictEqual(fs.existsSync(files.renamedOrphan), false,
      'renamed-but-unreferenced root file kept');
    assert.strictEqual(fs.existsSync(files.rootDotfile), true, 'root dotfile deleted');
    assert.strictEqual(fs.existsSync(files.thumbKeep), true, 'subdir file swept');
    assert.strictEqual(fs.existsSync(files.audioPartial), false, 'audio partial kept');
    assert.strictEqual(fs.existsSync(files.audioTmp), false, 'dead norm temp kept');
    assert.strictEqual(fs.existsSync(files.audioKeep), true, 'referenced audio deleted');
    assert.strictEqual(fs.existsSync(files.imagePartial), false, 'image partial kept');
    assert.strictEqual(fs.existsSync(files.imageKeep), true, 'referenced image deleted');
    assert.strictEqual(fs.existsSync(files.gitkeep), true, 'dotfile deleted');
  });

  await ok('reconcile leaves a dir alone when its table cannot be read', () => {
    const base = path.join(tmpDir, 'reconcile-broken');
    const audioDir = path.join(base, 'audio');
    const imagesDir = path.join(base, 'images');
    const videoDir = path.join(base, 'videos');
    fs.mkdirSync(audioDir, { recursive: true });
    fs.mkdirSync(imagesDir, { recursive: true });
    fs.mkdirSync(videoDir, { recursive: true });
    const imageFile = path.join(imagesDir, 'maybe-real.png');
    fs.writeFileSync(imageFile, 'x');
    const videoFile = path.join(videoDir, 'maybe-real.mp4');
    fs.writeFileSync(videoFile, 'x');
    const fakeDb = {
      prepare(sql) {
        if (sql.includes('FROM images')) throw new Error('no such table: images');
        // Root sweep query only; the orphan-row query still answers.
        if (sql === 'SELECT filename FROM videos') {
          throw new Error('no such table: videos');
        }
        const stmt = { all: () => [], get: () => null };
        stmt.safeIntegers = () => stmt;
        return stmt;
      },
    };
    downloader.reconcileOnBoot({
      db: fakeDb, uploadDir: videoDir, audioDir, imagesDir,
    });
    assert.strictEqual(fs.existsSync(imageFile), true,
      'deleted files without knowing what is referenced');
    assert.strictEqual(fs.existsSync(videoFile), true,
      'swept uploads root without knowing what is referenced');
  });

  // ── 6. Cancel race after download + kind scoping ────────────────────
  await ok('cancel after download: onComplete never runs, not done', async () => {
    const dest = path.join(tmpDir, 'race-after.mp3');
    fs.writeFileSync(dest, 'x');
    let completed = false;
    const { jobId } = downloader.startFileImport({
      url: 'https://example.com/a.mp3', targetDir: tmpDir, defaultExt: '.mp3',
      maxBytes: 1000, allowedExts: ['.mp3'], kind: 'audio',
      downloadImpl: async () => {
        await sleep(30);
        return { filename: 'a.mp3', destFilename: 'race-after.mp3', destPath: dest, size: 1, title: 'a' };
      },
      onComplete: () => { completed = true; },
    });
    assert.strictEqual(downloader.cancel(jobId, 'audio'), true);
    await waitFor(
      () => downloader.getProgress(jobId, 'audio').status !== 'downloading',
      'job to settle');
    assert.strictEqual(downloader.getProgress(jobId, 'audio').status, 'cancelled');
    assert.strictEqual(completed, false, 'registered despite cancel');
    assert.strictEqual(fs.existsSync(dest), false, 'downloaded file left behind');
    assert.strictEqual(downloader.cancel(jobId, 'audio'), false,
      'cancel after settle must be honest');
  });

  await ok('cancel during onComplete: undo runs, not done', async () => {
    const dest = path.join(tmpDir, 'race-during.mp3');
    fs.writeFileSync(dest, 'x');
    let started = false;
    let undone = false;
    const { jobId } = downloader.startFileImport({
      url: 'https://example.com/b.mp3', targetDir: tmpDir, defaultExt: '.mp3',
      maxBytes: 1000, allowedExts: ['.mp3'], kind: 'audio',
      downloadImpl: async () => ({
        filename: 'b.mp3', destFilename: 'race-during.mp3', destPath: dest, size: 1, title: 'b',
      }),
      onComplete: async () => {
        started = true;
        await sleep(40);
        return () => { undone = true; };
      },
    });
    await waitFor(() => started, 'onComplete to start');
    assert.strictEqual(downloader.cancel(jobId, 'audio'), true);
    await waitFor(
      () => downloader.getProgress(jobId, 'audio').status !== 'downloading',
      'job to settle');
    assert.strictEqual(downloader.getProgress(jobId, 'audio').status, 'cancelled');
    assert.strictEqual(undone, true, 'registration not undone');
    assert.strictEqual(fs.existsSync(dest), false, 'downloaded file left behind');
  });

  await ok('progress/cancel are kind-scoped', async () => {
    const { jobId } = downloader.startFileImport({
      url: 'https://example.com/c.mp3', targetDir: tmpDir, defaultExt: '.mp3',
      maxBytes: 1000, allowedExts: ['.mp3'], kind: 'audio',
      downloadImpl: (_url, _dir, _ext, options) => new Promise((_, reject) => {
        options.signal.addEventListener('abort',
          () => reject(new Error('Import dibatalkan oleh pengguna.')), { once: true });
      }),
      onComplete: () => { throw new Error('must not complete'); },
    });
    assert.strictEqual(downloader.getProgress(jobId, 'image'), null);
    assert.strictEqual(downloader.getProgress(jobId, 'video'), null);
    assert.ok(downloader.getProgress(jobId, 'audio'));
    assert.strictEqual(downloader.cancel(jobId, 'image'), false);
    assert.strictEqual(downloader.getProgress(jobId, 'audio').status, 'downloading',
      'wrong-kind cancel killed the job');
    assert.strictEqual(downloader.cancel(jobId, 'audio'), true);
    await waitFor(
      () => downloader.getProgress(jobId, 'audio').status === 'cancelled',
      'job to cancel');
  });

  await ok('routes pass their kind to progress/cancel; undo wired', () => {
    const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
    assert.ok(read('src/routes/audio.js').includes("getProgress(req.params.jobId, 'audio')"));
    assert.ok(read('src/routes/audio.js').includes("cancel(req.params.jobId, 'audio')"));
    assert.ok(read('src/routes/audio.js').includes('audioManager.remove(id)'));
    assert.ok(read('src/routes/images.js').includes("getProgress(req.params.jobId, 'image')"));
    assert.ok(read('src/routes/images.js').includes("cancel(req.params.jobId, 'image')"));
    assert.ok(read('src/routes/images.js').includes('DELETE FROM images WHERE id=?'));
    assert.ok(read('src/routes/videos.js').includes("getProgress(req.params.jobId, 'video')"));
    assert.ok(read('src/routes/videos.js').includes("cancel(req.params.jobId, 'video')"));
    // Video path checks abort before rename/probe/final update.
    const dl = read('src/downloader.js');
    const videoStart = dl.indexOf('async function start(');
    const videoBody = dl.slice(videoStart);
    assert.ok(videoBody.indexOf('throwIfAborted(linked.signal)') <
      videoBody.indexOf('renameToDiscovered(uploadDir'));
    assert.ok(videoBody.indexOf('throwIfAborted(linked.signal);', videoBody.indexOf('probeVideoInfo')) >
      videoBody.indexOf('probeVideoInfo'));
  });

  await ok('import UI queues a cancel clicked before the jobId exists', () => {
    const client = fs.readFileSync(
      path.join(__dirname, '..', 'public/js/import-url.js'), 'utf8');
    assert.ok(client.includes('pendingCancel = true'),
      'pre-jobId cancel is still dropped');
    assert.ok(client.includes('cancelUrl = null'),
      'stale cancel URL from a previous import is reused');
    assert.ok(!client.includes('if (!cancelUrl) return;'));
  });

  await ok('import modal cannot close while running; failed cancel can retry', async () => {
    const dlg = fakeEl();
    const appended = [];
    const form = fakeEl({ action: '/videos/import-url' });
    form.querySelector = () => fakeEl(); // submit button
    form.closest = (sel) => (sel === 'dialog' ? dlg : null);
    form.appendChild = (el) => appended.push(el);
    let pollFn = null;
    let cancelAttempts = 0;
    const resp = (j) => ({ ok: true, status: 200, json: async () => j });
    const sandbox = {
      console, URLSearchParams,
      setInterval: (fn) => { pollFn = fn; return 1; },
      clearInterval: () => {},
      FormData: class {
        [Symbol.iterator]() { return [['url', 'https://example.com/v.mp4']][Symbol.iterator](); }
      },
      document: {
        querySelectorAll: (sel) => (sel.includes('data-import-form') ? [form] : []),
        createElement: () => fakeEl(),
      },
      window: { location: { reload() {} } },
      fetch: async (url) => {
        if (String(url).endsWith('/import-url')) {
          return resp({ ok: true, cancelUrl: '/cancel', progressUrl: '/progress' });
        }
        if (String(url) === '/cancel') {
          cancelAttempts++;
          if (cancelAttempts === 1) throw new Error('network down');
          return resp({ ok: true });
        }
        if (String(url) === '/progress') return resp({ status: 'cancelled' });
        throw new Error('unexpected fetch ' + url);
      },
    };
    runClientScript('public/js/import-url.js', sandbox);
    const [statusEl, , cancelBtn] = appended;
    assert.ok(statusEl && cancelBtn, 'status/cancel UI not appended');

    form.listeners.submit[0]({ preventDefault() {} });
    await waitFor(() => pollFn, 'polling to start');

    const closeAttempt = (target) => {
      const ev = {
        target, prevented: false, stopped: false,
        preventDefault() { ev.prevented = true; },
        stopPropagation() { ev.stopped = true; },
      };
      return ev;
    };
    // X button, backdrop and ESC are all blocked while running.
    let ev = closeAttempt({ closest: () => ({}) });
    dlg.listeners.click[0](ev);
    assert.ok(ev.prevented && ev.stopped, 'close button not blocked while running');
    ev = closeAttempt(dlg);
    dlg.listeners.click[0](ev);
    assert.ok(ev.prevented && ev.stopped, 'backdrop click not blocked while running');
    ev = closeAttempt(dlg);
    dlg.listeners.cancel[0](ev);
    assert.ok(ev.prevented && ev.stopped, 'ESC not blocked while running');

    // First cancel request dies on the network: button must come back
    // for a retry instead of staying disabled on "Membatalkan…".
    cancelBtn.listeners.click[0]();
    assert.strictEqual(cancelBtn.disabled, true);
    await waitFor(() => cancelBtn.disabled === false, 'cancel button re-enabled');
    assert.ok(statusEl.textContent.includes('mencoba lagi'),
      'failed cancel not explained: ' + statusEl.textContent);
    cancelBtn.listeners.click[0]();
    await waitFor(() => cancelAttempts === 2, 'cancel retried');
    assert.strictEqual(cancelBtn.disabled, true, 'retry cancel not in flight');

    // Job settles as cancelled: UI stops running, modal may close again.
    pollFn();
    await waitFor(() => cancelBtn.style.display === 'none', 'running UI to settle');
    ev = closeAttempt({ closest: () => ({}) });
    dlg.listeners.click[0](ev);
    assert.ok(!ev.prevented && !ev.stopped, 'modal still blocked after import ended');
    ev = closeAttempt(dlg);
    dlg.listeners.cancel[0](ev);
    assert.ok(!ev.prevented && !ev.stopped, 'ESC still blocked after import ended');
  });

  // ── 7. Aggregate disk reservation across parallel imports ───────────
  await ok('parallel imports share one aggregate disk reservation', async () => {
    const hugeStats = diskCheck.getStats;
    // Safe cap = free - 1 GB buffer = 100 bytes, and free drops as the
    // first import writes, like a real filesystem.
    const firstDest = path.join(tmpDir, 'agg1.bin');
    diskCheck.getStats = () => {
      let written = 0;
      try { written = fs.statSync(firstDest).size; } catch (_) {}
      return {
        total: 10 * 1024 ** 3, free: 1024 ** 3 + 100 - written,
        used: 9 * 1024 ** 3, percentUsed: 90,
      };
    };
    const controller = new AbortController();
    try {
      let sent = false;
      const stalled = new Readable({
        read() {
          if (!sent) { sent = true; this.push(Buffer.alloc(10)); }
        },
      });
      const first = downloader.streamToFile(
        stalled, firstDest, 0, null,
        { maxBytes: 100, idleTimeoutMs: 5000, signal: controller.signal });
      first.catch(() => {}); // asserted via abort below
      await sleep(30);
      // First import reserved the whole 100-byte safe space: a second
      // parallel import gets nothing until it finishes.
      await assert.rejects(
        downloader.streamToFile(
          Readable.from([Buffer.alloc(1)]), path.join(tmpDir, 'agg2.bin'),
          0, null, { maxBytes: 100 }),
        /direservasi|disk/);
      controller.abort(new Error('Import dibatalkan oleh pengguna.'));
      await assert.rejects(first, /dibatalkan/);
      // Reservation released: the same import now fits.
      const dest = path.join(tmpDir, 'agg3.bin');
      await downloader.streamToFile(
        Readable.from([Buffer.alloc(50)]), dest, 50, null, { maxBytes: 100 });
      assert.strictEqual(fs.statSync(dest).size, 50);
      fs.unlinkSync(dest);
    } finally {
      diskCheck.getStats = hugeStats;
    }
  });

  await ok('known total shrinks the reservation for parallel imports', async () => {
    const hugeStats = diskCheck.getStats;
    const firstDest = path.join(tmpDir, 'agg4.bin');
    diskCheck.getStats = () => {
      let written = 0;
      try { written = fs.statSync(firstDest).size; } catch (_) {}
      return {
        total: 10 * 1024 ** 3, free: 1024 ** 3 + 100 - written,
        used: 9 * 1024 ** 3, percentUsed: 90,
      };
    };
    const controller = new AbortController();
    try {
      let sent = false;
      const stalled = new Readable({
        read() {
          if (!sent) { sent = true; this.push(Buffer.alloc(10)); }
        },
      });
      // Declared total 40 of a 100 cap: reservation shrinks to 40, so
      // a parallel import can use the freed space: safe cap is now
      // 90 (10 written), minus 30 still reserved = 60, not 0.
      const first = downloader.streamToFile(
        stalled, firstDest, 40, null,
        { maxBytes: 100, idleTimeoutMs: 5000, signal: controller.signal });
      first.catch(() => {});
      await sleep(30);
      const dest = path.join(tmpDir, 'agg5.bin');
      await downloader.streamToFile(
        Readable.from([Buffer.alloc(60)]), dest, 0, null, { maxBytes: 100 });
      assert.strictEqual(fs.statSync(dest).size, 60);
      fs.unlinkSync(dest);
      controller.abort(new Error('Import dibatalkan oleh pengguna.'));
      await assert.rejects(first, /dibatalkan/);
    } finally {
      diskCheck.getStats = hugeStats;
    }
  });

  await ok('reservation downloaded resets when a stream retries', async () => {
    const reservation = downloader.createReservation(100);
    try {
      reservation.setDownloaded(90);
      const dest = path.join(tmpDir, 'agg-retry.bin');
      await downloader.streamToFile(
        Readable.from([Buffer.alloc(10)]), dest, 10, null,
        { maxBytes: 100, reservation });
      assert.strictEqual(reservation.downloaded, 10,
        'stale downloaded count from the failed attempt kept');
      assert.strictEqual(reservation.cap, 10);
      fs.unlinkSync(dest);
    } finally {
      reservation.release();
    }
  });

  // ── 8. Lost chunk from a complete session ───────────────────────────
  await ok('lost chunk drops out of received set and re-uploads', () => {
    const { uploadId } = chunkUpload.initSession('lost.mp4', 5);
    cleanupSessions.push(uploadId);
    chunkUpload.saveChunk(uploadId, 0, Buffer.from('12345'));
    assert.strictEqual(chunkUpload.getSession(uploadId).complete, true);
    const chunkPath = path.join(uploadDir, 'chunks', uploadId, 'chunk_000000');
    // Chunk file vanishes (disk cleanup, partial restore, ...): the
    // session must stop claiming complete, or resume is stuck on a
    // finalize that can never succeed.
    fs.unlinkSync(chunkPath);
    let session = chunkUpload.getSession(uploadId);
    assert.deepStrictEqual(session.receivedChunks, []);
    assert.strictEqual(session.complete, false);
    chunkUpload.saveChunk(uploadId, 0, Buffer.from('12345'));
    assert.strictEqual(chunkUpload.getSession(uploadId).complete, true);
    // Same via finalize itself (no status call in between).
    fs.unlinkSync(chunkPath);
    assert.throws(() => chunkUpload.finalize(uploadId), /missing on disk/);
    session = chunkUpload.getSession(uploadId);
    assert.deepStrictEqual(session.receivedChunks, []);
    chunkUpload.saveChunk(uploadId, 0, Buffer.from('12345'));
    const merged = chunkUpload.finalize(uploadId);
    cleanupFiles.push(merged.filePath);
    assert.strictEqual(fs.readFileSync(merged.filePath, 'utf8'), '12345');
    chunkUpload.cleanup(uploadId);
    // Client resume banner re-checks status after a failed finalize.
    const client = fs.readFileSync(
      path.join(__dirname, '..', 'public/js/videos.js'), 'utf8');
    assert.ok(client.includes("'/status'") || client.includes('"/status"') ||
      client.includes('/status'));
    assert.ok(client.includes('chunk yang hilang'));
  });

  // ── 9. Over-long original filenames ─────────────────────────────────
  await ok('over-long original filename truncated, extension kept', () => {
    const long = 'a'.repeat(300) + '.flac';
    const safe = downloader.sanitizeFilename(long);
    assert.ok(safe.length <= 180, 'sanitized name still over-long: ' + safe.length);
    assert.ok(safe.endsWith('.flac'));
    const truncated = downloader.truncateFilename(long);
    assert.ok(truncated.length <= 200);
    assert.ok(truncated.endsWith('.flac'));
    assert.strictEqual(downloader.truncateFilename('short.mp3'), 'short.mp3');
    // Chunk finalize with an over-long original name fits on disk.
    const { uploadId } = chunkUpload.initSession('b'.repeat(300) + '.mp4', 5);
    cleanupSessions.push(uploadId);
    chunkUpload.saveChunk(uploadId, 0, Buffer.from('12345'));
    const merged = chunkUpload.finalize(uploadId);
    cleanupFiles.push(merged.filePath);
    assert.ok(merged.filename.length <= 210, merged.filename);
    assert.ok(merged.filename.endsWith('.mp4'));
    assert.strictEqual(fs.existsSync(merged.filePath), true);
    chunkUpload.cleanup(uploadId);
  });

  // ── 10. Idle pre-stream, ENOSPC, chunk init validation ──────────────
  await ok('idle timeout covers the pre-stream phase', async () => {
    // Every pre-stream HTTP request (Drive pre-flight, Drive download,
    // direct download) carries the idle timeout as its socket timeout.
    const dl = fs.readFileSync(path.join(__dirname, '..', 'src/downloader.js'), 'utf8');
    const wired = dl.split('timeout: resolveIdleTimeoutMs(opts)').length - 1;
    assert.ok(wired >= 3, 'only ' + wired + ' pre-stream requests idle-bounded');
    assert.strictEqual(downloader.resolveIdleTimeoutMs({ idleTimeoutMs: 42 }), 42);
    assert.ok(downloader.resolveIdleTimeoutMs({}) > 0);
  });

  await ok('ENOSPC stops the Google Drive retry loop', () => {
    const enospc = new Error('ENOSPC: no space left on device, write');
    enospc.code = 'ENOSPC';
    assert.strictEqual(downloader.isFatalDownloadError(enospc), true);
    assert.strictEqual(
      downloader.isFatalDownloadError(new Error('no space left on device')), true);
    assert.strictEqual(
      downloader.isFatalDownloadError(new Error('socket hang up')), false);
    assert.strictEqual(
      downloader.isFatalDownloadError(new Error('Import timeout: x')), true);
    const dl = fs.readFileSync(path.join(__dirname, '..', 'src/downloader.js'), 'utf8');
    assert.ok(dl.includes('if (isFatalDownloadError(err)) throw err;'));
  });

  await ok('chunk init rejects a non-integer fileSize with 400', () => {
    const route = fs.readFileSync(
      path.join(__dirname, '..', 'src/routes/videos.js'), 'utf8');
    const initStart = route.indexOf("router.post('/chunked/init'");
    const initBody = route.slice(initStart, route.indexOf('// Get session status', initStart));
    assert.ok(initBody.includes('Number.isInteger(fileSize)'),
      'fractional fileSize still reaches initSession');
    assert.ok(initBody.includes('res.status(400)'));
    assert.throws(() => chunkUpload.initSession('x.mp4', 1.5), /integer/);
  });

  console.log(`test-import-chunk: OK (${passed} checks)`);
}

main()
  .catch((err) => {
    console.error('test-import-chunk: FAILED');
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => {
    for (const id of cleanupSessions) try { chunkUpload.cleanup(id); } catch (_) {}
    for (const f of cleanupFiles) try { fs.unlinkSync(f); } catch (_) {}
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  });
