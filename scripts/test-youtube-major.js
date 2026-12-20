// Regression tests: YouTube major QA fixes (2026-12-18).
//   node scripts/test-youtube-major.js
// No real YouTube account is used: googleapis and fetch are stubbed.
// Covers: modal trigger + urlencoded/multipart form fields reaching the
// server, exact privacy, template/metadata/AI declaration applied,
// selected (not last) channel, multi-channel disconnect revoking each
// token, validated connected status, OAuth exchange without ghost
// account, real resumable protocol (session URI, chunks, resume from
// server-confirmed offset after a drop and after "restart"), quota
// error mapping without retry, log-stream errors not crashing, cancel
// deleting the session, and honest analytics (no invented hours/Rp).
// HTTP part boots the real app against a throw-away temp DB.

const os = require('os');
const fs = require('fs');
const path = require('path');
const net = require('net');
const Module = require('module');
const { PassThrough } = require('stream');

const ROOT = path.join(__dirname, '..');
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'awanstream-yt-major-'));
const TMP_DB = path.join(TMP_DIR, 'test.db');

process.env.SESSION_SECRET = 'test-session-secret-youtube-major-0123456789';
process.env.YOUTUBE_CLIENT_ID = 'fake-client-id';
process.env.YOUTUBE_CLIENT_SECRET = 'fake-client-secret';
process.env.YOUTUBE_REDIRECT_URI = 'http://localhost/youtube/callback';

const origLoad = Module._load;
Module._load = function patchedLoad(request) {
  const mod = origLoad.apply(this, arguments);
  if (request === 'better-sqlite3') {
    const Real = mod;
    function PatchedDatabase(file, opts) {
      const target = file && String(file).endsWith('awanstream.db') ? TMP_DB : file;
      return new Real(target, opts);
    }
    Object.assign(PatchedDatabase, Real);
    PatchedDatabase.prototype = Real.prototype;
    return PatchedDatabase;
  }
  return mod;
};

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  if (cond) { passed++; console.log('  PASS  ' + name); }
  else { failed++; console.log('  FAIL  ' + name + (detail ? '  -> ' + detail : '')); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitJob(uploader, jobId) {
  for (let i = 0; i < 200; i++) {
    const p = uploader.getProgress(jobId);
    if (p && ['done', 'error', 'cancelled'].includes(p.status)) return p;
    await sleep(10);
  }
  throw new Error('job did not finish: ' + jobId);
}

// ---------------- fakes ----------------
const revoked = [];
const revokeFailures = new Set();
const channelByRefresh = {};
const accessByRefresh = {};
const tokensByCode = {};
function channel(id, title, stats = {}) {
  return {
    id,
    snippet: { title, customUrl: '@' + title.replace(/\s+/g, ''), thumbnails: {} },
    statistics: {
      hiddenSubscriberCount: !!stats.hidden,
      subscriberCount: String(stats.subs ?? 100),
      videoCount: String(stats.videos ?? 5),
      viewCount: String(stats.views ?? 1234567),
    },
  };
}
class FakeOAuth2 {
  constructor() { this.creds = {}; }
  setCredentials(c) { this.creds = { ...this.creds, ...c }; }
  on() {}
  generateAuthUrl(opts) { return 'https://example.invalid/auth?state=' + opts.state; }
  async getToken(code) { return { tokens: tokensByCode[code] }; }
  async getAccessToken() {
    return { token: accessByRefresh[this.creds.refresh_token] || ('access-for-' + this.creds.refresh_token) };
  }
  async refreshAccessToken() {
    return { credentials: { access_token: (accessByRefresh[this.creds.refresh_token] || 'access') + '-refreshed', expiry_date: Date.now() + 3600000 } };
  }
  async revokeToken(token) {
    revoked.push(token);
    if (revokeFailures.has(token)) {
      const e = new Error('network down'); e.code = 503; throw e;
    }
  }
}
let validationCalls = 0;
const fakeGoogle = {
  auth: { OAuth2: FakeOAuth2 },
  youtube: ({ auth }) => ({
    channels: {
      list: async () => {
        validationCalls++;
        const ch = channelByRefresh[auth.creds.refresh_token];
        if (ch instanceof Error) throw ch;
        return { data: { items: ch ? [ch] : [] } };
      },
    },
  }),
};

function fakeResponse(status, { headers = {}, body = '' } = {}) {
  const lower = {};
  for (const [k, v] of Object.entries(headers)) lower[k.toLowerCase()] = v;
  return {
    status,
    headers: { get: (n) => lower[String(n).toLowerCase()] ?? null },
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

// Programmable fetch stub for the resumable protocol.
let fetchCalls = [];
let fetchHandler = null;
async function fakeFetch(url, options = {}) {
  const call = { url: String(url), method: options.method || 'GET', headers: options.headers || {}, body: options.body };
  fetchCalls.push(call);
  if (!fetchHandler) throw new Error('no fetchHandler set');
  return fetchHandler(call, options);
}
function sessionOk(metadataCapture) {
  return (call) => {
    if (call.method === 'POST') {
      metadataCapture.meta = JSON.parse(call.body);
      metadataCapture.auth = call.headers.Authorization;
      metadataCapture.uploadLength = call.headers['X-Upload-Content-Length'];
      return fakeResponse(200, { headers: { Location: 'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=abc' } });
    }
    return null;
  };
}

async function main() {
  const { ensureSchema, db } = require('../src/db');
  ensureSchema();
  const { encryptSecret } = require('../src/secretBox');
  const manager = require('../src/youtubeManager');
  const uploader = require('../src/youtubeUploader');
  manager._setGoogleForTest(fakeGoogle);
  uploader._setDepsForTest({ fetchImpl: fakeFetch, chunkSize: 4, sleepImpl: async () => {} });

  // Video file fixture (10 bytes) in the real uploads dir, removed after.
  const uploadDir = path.join(ROOT, 'public', 'uploads');
  fs.mkdirSync(uploadDir, { recursive: true });
  const filename = `yt-major-test-${process.pid}.mp4`;
  const filePath = path.join(uploadDir, filename);
  fs.writeFileSync(filePath, '0123456789');
  const videoId = Number(db.prepare(
    "INSERT INTO videos (title, filename, size_bytes, status) VALUES ('Video Uji', ?, 10, 'ready')"
  ).run(filename).lastInsertRowid);

  try {
    // ---------- OAuth exchange: success, then no ghost accounts ----------
    console.log('[oauth] exchange + ghost prevention');
    tokensByCode['code-good'] = { access_token: 'access-new', refresh_token: 'refresh-new', token_type: 'Bearer' };
    channelByRefresh['refresh-new'] = channel('UC_NEW', 'Channel Baru');
    accessByRefresh['refresh-new'] = 'access-new';
    const exchanged = await manager.exchangeCodeAndStore('code-good');
    check('exchange stores validated account', exchanged.channelId === 'UC_NEW'
      && manager.getStatus().connected === true);
    const countAfterGood = db.prepare('SELECT COUNT(*) AS c FROM youtube_accounts').get().c;

    tokensByCode['code-bad'] = { access_token: 'access-bad', refresh_token: 'refresh-bad' };
    channelByRefresh['refresh-bad'] = Object.assign(new Error('quotaExceeded: quota'), { code: 403 });
    let threw = false;
    try { await manager.exchangeCodeAndStore('code-bad'); } catch (_) { threw = true; }
    check('channel fetch failure throws', threw);
    check('no ghost row after channel fetch failure',
      db.prepare('SELECT COUNT(*) AS c FROM youtube_accounts').get().c === countAfterGood);
    check('orphaned token revoked after failed exchange', revoked.includes('refresh-bad'));

    tokensByCode['code-nochan'] = { access_token: 'access-nc', refresh_token: 'refresh-nochan' };
    let threw2 = false;
    try { await manager.exchangeCodeAndStore('code-nochan'); } catch (_) { threw2 = true; }
    check('no-channel account rejected without ghost row', threw2
      && db.prepare('SELECT COUNT(*) AS c FROM youtube_accounts').get().c === countAfterGood
      && revoked.includes('refresh-nochan'));

    // ---------- validated status ----------
    console.log('[status] connected is validated, not a bare row');
    db.prepare("UPDATE youtube_accounts SET validation_state='unknown', last_validated_at=NULL").run();
    check('unknown row is not "connected"', manager.getStatus().connected === false);
    const v = await manager.validateAccount(exchanged.accountId);
    check('validateAccount succeeds against API stub', v.ok && v.state === 'valid');
    check('connected after validation', manager.getStatus().connected === true);
    db.prepare("UPDATE youtube_accounts SET last_validated_at=datetime('now','-1 hour')").run();
    check('stale validation is not "connected"', manager.getStatus().connected === false);
    await manager.refreshValidationIfStale();
    check('refreshValidationIfStale revalidates', manager.getStatus().connected === true);
    check('validation refreshes real statistics',
      manager.getAccount(exchanged.accountId).view_count === 1234567);

    // ---------- multi-channel disconnect ----------
    console.log('[disconnect] per-channel revoke');
    function seedAccount(channelId, title, refresh, access) {
      channelByRefresh[refresh] = channel(channelId, title);
      accessByRefresh[refresh] = access;
      const info = db.prepare(`INSERT INTO youtube_accounts
        (channel_id, channel_title, access_token, refresh_token, validation_state, last_validated_at)
        VALUES (?, ?, ?, ?, 'valid', CURRENT_TIMESTAMP)`)
        .run(channelId, title, encryptSecret(access), encryptSecret(refresh));
      return Number(info.lastInsertRowid);
    }
    const accB = seedAccount('UC_B', 'Channel B', 'refresh-B', 'access-B');
    revoked.length = 0;
    const d1 = await manager.disconnect(exchanged.accountId);
    check('disconnect one revokes only its token',
      d1.ok && revoked.join(',') === 'refresh-new'
      && !!manager.getAccount(accB) && !manager.getAccount(exchanged.accountId));

    const accC = seedAccount('UC_C', 'Channel C', 'refresh-C', 'access-C');
    revokeFailures.add('refresh-B');
    revoked.length = 0;
    const dAll = await manager.disconnect();
    check('disconnect-all revokes every channel token',
      revoked.includes('refresh-B') && revoked.includes('refresh-C'));
    check('failed revoke keeps that row (token stays revocable), other removed',
      !dAll.ok && !!manager.getAccount(accB) && !manager.getAccount(accC));
    revokeFailures.delete('refresh-B');
    const dRetry = await manager.disconnect(accB);
    check('retry disconnect succeeds', dRetry.ok && !manager.getAccount(accB));

    // ---------- upload: selected channel, template, exact privacy ----------
    console.log('[upload] selected channel + template + privacy persis');
    const accA = seedAccount('UC_A', 'Channel A', 'refresh-A', 'access-A');
    const accLast = seedAccount('UC_LAST', 'Channel Terakhir', 'refresh-LAST', 'access-LAST');
    const templateId = Number(db.prepare(`INSERT INTO youtube_templates
      (title, description, tags, category_id, privacy, is_ai_content)
      VALUES ('Template Musik', 'Deskripsi template', 'lofi, chill', '24', 'private', 1)`)
      .run().lastInsertRowid);

    const cap1 = {};
    const ranges1 = [];
    fetchCalls = [];
    fetchHandler = (call) => {
      const s = sessionOk(cap1)(call);
      if (s) return s;
      ranges1.push(call.headers['Content-Range']);
      if (call.headers['Content-Range'] === 'bytes 0-3/10') return fakeResponse(308, { headers: { Range: 'bytes=0-3' } });
      if (call.headers['Content-Range'] === 'bytes 4-7/10') return fakeResponse(308, { headers: { Range: 'bytes=0-7' } });
      return fakeResponse(201, { body: { id: 'ytvid1', snippet: { channelId: 'UC_A' }, status: { privacyStatus: 'private' } } });
    };
    const job1 = uploader.start(videoId, { accountId: accA, templateId, title: 'Judul Pilihan' });
    const done1 = await waitJob(uploader, job1.jobId);
    check('upload to selected channel A (not last), token A used',
      done1.status === 'done' && cap1.auth === 'Bearer access-A' && done1.channelId === 'UC_A',
      JSON.stringify(done1));
    check('template metadata applied (description/tags/category)',
      cap1.meta.snippet.description === 'Deskripsi template'
      && cap1.meta.snippet.tags.join(',') === 'lofi,chill'
      && cap1.meta.snippet.categoryId === '24'
      && cap1.meta.snippet.title === 'Judul Pilihan');
    check('privacy private sent exactly (not unlisted) + AI declaration true',
      cap1.meta.status.privacyStatus === 'private'
      && cap1.meta.status.containsSyntheticMedia === true);
    check('chunked with Content-Range', ranges1.join(' ') === 'bytes 0-3/10 bytes 4-7/10 bytes 8-9/10', ranges1.join(' '));
    const row1 = db.prepare('SELECT * FROM youtube_uploads WHERE id=?').get(job1.uploadId);
    check('DB row records account/channel/privacy/AI/template',
      row1.account_id === accA && row1.channel_id === 'UC_A' && row1.privacy === 'private'
      && row1.is_ai_content === 1 && row1.template_id === templateId && row1.status === 'done');

    // Explicit choices override template; public publishes; AI off.
    const cap2 = {};
    fetchHandler = (call) => {
      const s = sessionOk(cap2)(call);
      if (s) return s;
      if (call.headers['Content-Range'] === 'bytes 0-3/10') return fakeResponse(308, { headers: { Range: 'bytes=0-3' } });
      if (call.headers['Content-Range'] === 'bytes 4-7/10') return fakeResponse(308, { headers: { Range: 'bytes=0-7' } });
      return fakeResponse(201, { body: { id: 'ytvid2', snippet: { channelId: 'UC_A' }, status: { privacyStatus: 'public' } } });
    };
    const job2 = uploader.start(videoId, {
      accountId: accA, templateId, title: 'Publik', privacy: 'public',
      description: '', tags: '', categoryId: '10', isAiContent: false,
    });
    const done2 = await waitJob(uploader, job2.jobId);
    check('explicit public + AI off override template',
      done2.status === 'done' && cap2.meta.status.privacyStatus === 'public'
      && cap2.meta.status.containsSyntheticMedia === false
      && cap2.meta.snippet.description === '' && cap2.meta.snippet.categoryId === '10');

    let invalidPrivacyThrew = false;
    try { uploader.start(videoId, { accountId: accA, privacy: 'friends-only' }); }
    catch (_) { invalidPrivacyThrew = true; }
    check('invalid privacy rejected, not silently defaulted', invalidPrivacyThrew);

    let multiThrew = false;
    try { uploader.start(videoId, {}); } catch (e) { multiThrew = /pilih channel/i.test(e.message); }
    check('multiple channels without selection rejected (no last-channel fallback)', multiThrew);

    // ---------- resumable after drop ----------
    console.log('[resumable] resume from server-confirmed offset');
    const cap3 = {};
    const ranges3 = [];
    let dropped = false;
    fetchHandler = (call) => {
      const s = sessionOk(cap3)(call);
      if (s) return s;
      ranges3.push(call.headers['Content-Range']);
      const range = call.headers['Content-Range'];
      if (range === 'bytes 0-3/10') return fakeResponse(308, { headers: { Range: 'bytes=0-3' } });
      if (range === 'bytes 4-7/10' && !dropped) { dropped = true; throw new Error('socket hang up'); }
      if (range === 'bytes */10') return fakeResponse(308, { headers: { Range: 'bytes=0-5' } }); // server kept 6 bytes
      if (range === 'bytes 6-9/10') {
        return fakeResponse(201, { body: { id: 'ytvid3', snippet: { channelId: 'UC_A' }, status: { privacyStatus: 'unlisted' } } });
      }
      return fakeResponse(500, { body: 'unexpected ' + range });
    };
    const job3 = uploader.start(videoId, { accountId: accA, title: 'Resume', privacy: 'unlisted' });
    const done3 = await waitJob(uploader, job3.jobId);
    check('resumes at confirmed offset 6 after drop (not from zero)',
      done3.status === 'done' && ranges3.includes('bytes */10') && ranges3.includes('bytes 6-9/10')
      && ranges3.filter((r) => r === 'bytes 0-3/10').length === 1,
      ranges3.join(' '));

    // Resume after restart: stored session + reconcileOnBoot.
    const restartRow = db.prepare(`INSERT INTO youtube_uploads
      (video_id, account_id, channel_id, title, privacy, category_id, status,
       bytes_sent, total_bytes, resumable_session_enc)
      VALUES (?, ?, 'UC_A', 'Restart', 'private', '10', 'uploading', 4, 10, ?)`)
      .run(videoId, accA, encryptSecret('https://www.googleapis.com/upload/youtube/v3/videos?upload_id=restart'));
    const ranges4 = [];
    fetchHandler = (call) => {
      ranges4.push(call.headers['Content-Range']);
      const range = call.headers['Content-Range'];
      if (range === 'bytes */10') return fakeResponse(308, { headers: { Range: 'bytes=0-3' } });
      if (range === 'bytes 4-7/10') return fakeResponse(308, { headers: { Range: 'bytes=0-7' } });
      return fakeResponse(201, { body: { id: 'ytvid4', snippet: { channelId: 'UC_A' }, status: { privacyStatus: 'private' } } });
    };
    uploader.reconcileOnBoot();
    await sleep(100);
    const restartDone = db.prepare('SELECT * FROM youtube_uploads WHERE id=?').get(Number(restartRow.lastInsertRowid));
    check('restart resumes stored session from offset 4',
      restartDone.status === 'done' && restartDone.youtube_video_id === 'ytvid4'
      && ranges4[0] === 'bytes */10' && ranges4.includes('bytes 4-7/10'),
      JSON.stringify(restartDone) + ' ' + ranges4.join(' '));

    // ---------- quota ----------
    console.log('[quota] mapped, not retried');
    let sessionPosts = 0;
    fetchHandler = (call) => {
      if (call.method === 'POST') {
        sessionPosts++;
        return fakeResponse(403, { body: { error: { code: 403, message: 'quota', errors: [{ reason: 'quotaExceeded' }] } } });
      }
      return fakeResponse(500, { body: 'should not be called' });
    };
    const jobQ = uploader.start(videoId, { accountId: accA, title: 'Kuota', privacy: 'private' });
    const doneQ = await waitJob(uploader, jobQ.jobId);
    check('quota error clear + single attempt',
      doneQ.status === 'error' && /kuota/i.test(doneQ.error) && sessionPosts === 1, doneQ.error);
    check('uploadLimitExceeded mapped',
      /batas jumlah upload/i.test(uploader._mapApiError(403, JSON.stringify({ error: { errors: [{ reason: 'uploadLimitExceeded' }] } })).message));
    check('rateLimitExceeded mapped',
      /rate limit/i.test(uploader._mapApiError(403, JSON.stringify({ error: { errors: [{ reason: 'rateLimitExceeded' }] } })).message));

    // 308 without progress must terminate, not loop forever.
    const capStall = {};
    fetchHandler = (call) => {
      const s = sessionOk(capStall)(call);
      if (s) return s;
      return fakeResponse(308, { headers: { Range: 'bytes=0-3' } });
    };
    const jobStall = uploader.start(videoId, { accountId: accA, title: 'Stall', privacy: 'private' });
    const doneStall = await waitJob(uploader, jobStall.jobId);
    check('stalled 308 terminates with honest error, session kept for resume',
      doneStall.status === 'error' && /tidak maju/i.test(doneStall.error)
      && !!db.prepare('SELECT resumable_session_enc FROM youtube_uploads WHERE id=?').get(jobStall.uploadId).resumable_session_enc);

    // ---------- log stream error + cancel ----------
    console.log('[robustness] log error handler + cancel');
    uploader._setDepsForTest({
      fetchImpl: fakeFetch, chunkSize: 4, sleepImpl: async () => {},
      logStreamFactory: () => {
        const s = new PassThrough();
        s.resume();
        setImmediate(() => s.emit('error', new Error('disk full (simulated)')));
        return s;
      },
    });
    const cap5 = {};
    fetchHandler = (call) => {
      const s = sessionOk(cap5)(call);
      if (s) return s;
      if (call.headers['Content-Range'] === 'bytes 0-3/10') return fakeResponse(308, { headers: { Range: 'bytes=0-3' } });
      if (call.headers['Content-Range'] === 'bytes 4-7/10') return fakeResponse(308, { headers: { Range: 'bytes=0-7' } });
      return fakeResponse(201, { body: { id: 'ytvid5', snippet: { channelId: 'UC_A' }, status: { privacyStatus: 'unlisted' } } });
    };
    const job5 = uploader.start(videoId, { accountId: accA, title: 'LogError', privacy: 'unlisted' });
    const done5 = await waitJob(uploader, job5.jobId);
    check('log stream error does not crash/fail upload', done5.status === 'done');

    uploader._setDepsForTest({ fetchImpl: fakeFetch, chunkSize: 4, sleepImpl: async () => {} });
    const cap6 = {};
    let deleteCalled = false;
    fetchHandler = (call, options) => {
      const s = sessionOk(cap6)(call);
      if (s) return s;
      if (call.method === 'DELETE') { deleteCalled = true; return fakeResponse(204); }
      // Chunk PUT hangs until aborted.
      return new Promise((_, reject) => {
        options.signal.addEventListener('abort', () => {
          const e = new Error('aborted'); e.name = 'AbortError'; reject(e);
        }, { once: true });
      });
    };
    const job6 = uploader.start(videoId, { accountId: accA, title: 'Cancel', privacy: 'private' });
    await sleep(50);
    check('cancel accepted', uploader.cancel(job6.jobId) === true);
    const done6 = await waitJob(uploader, job6.jobId);
    check('cancelled + session DELETE sent', done6.status === 'cancelled' && deleteCalled);


    // ---------- review M1: TTL for invalid/unknown, no page blocking ----------
    console.log('[review M1] validation TTL all states');
    db.prepare("UPDATE youtube_accounts SET validation_state='invalid', last_validated_at=CURRENT_TIMESTAMP WHERE id=?").run(accLast);
    let callsBefore = validationCalls;
    await manager.refreshValidationIfStale();
    check('fresh invalid is NOT revalidated on refresh (TTL)', validationCalls === callsBefore,
      'calls ' + callsBefore + '->' + validationCalls);
    const cachedInvalid = await manager.validateAccount(accLast, { ifStale: true });
    check('validateAccount ifStale returns cached invalid without API call',
      !cachedInvalid.ok && cachedInvalid.state === 'invalid' && validationCalls === callsBefore);
    db.prepare("UPDATE youtube_accounts SET validation_state='unknown', last_validated_at=CURRENT_TIMESTAMP WHERE id=?").run(accLast);
    await manager.refreshValidationIfStale();
    check('fresh unknown is NOT revalidated on refresh (TTL)', validationCalls === callsBefore);
    db.prepare("UPDATE youtube_accounts SET last_validated_at=datetime('now','-1 hour') WHERE id=?").run(accLast);
    await manager.refreshValidationIfStale();
    check('stale unknown IS revalidated after TTL', validationCalls > callsBefore
      && manager.getAccount(accLast).validation_state === 'valid');
    const videosRouteSrc = fs.readFileSync(path.join(ROOT, 'src/routes/videos.js'), 'utf8');
    const profileRouteSrc = fs.readFileSync(path.join(ROOT, 'src/routes/profile.js'), 'utf8');
    const youtubeRouteSrc = fs.readFileSync(path.join(ROOT, 'src/routes/youtube.js'), 'utf8');
    check('assets/profile pages never block on YouTube validation',
      !videosRouteSrc.includes('refreshValidationIfStale')
      && !profileRouteSrc.includes('refreshValidationIfStale'));
    check('forced validation only via explicit YouTube button route + resume audit',
      youtubeRouteSrc.includes("router.post('/validate/:id'")
      && youtubeRouteSrc.includes("audit(req, 'youtube.resume'"));

    // ---------- review M2: latest row wins over old done ----------
    console.log('[review M2] latest upload row + warning surface');
    const oldDone = Number(db.prepare(`INSERT INTO youtube_uploads
      (video_id, account_id, status, youtube_video_id, last_error, total_bytes)
      VALUES (?, ?, 'done', 'oldvid', 'peringatan lama', 10)`).run(videoId, accA).lastInsertRowid);
    const newErr = Number(db.prepare(`INSERT INTO youtube_uploads
      (video_id, account_id, status, last_error, total_bytes, resumable_session_enc)
      VALUES (?, ?, 'error', 'putus di tengah', 10, ?)`)
      .run(videoId, accA, encryptSecret('https://www.googleapis.com/upload/youtube/v3/videos?upload_id=m2')).lastInsertRowid);
    const latest = uploader.getLatestUploadForVideo(videoId);
    check('newer error-resumable beats older done (Lanjutkan can appear)',
      latest.id === newErr && latest.status === 'error' && latest.has_resumable_session === true
      && latest.last_error === 'putus di tengah', JSON.stringify(latest));
    db.prepare('DELETE FROM youtube_uploads WHERE id IN (?, ?)').run(oldDone, newErr);

    // ---------- review M5: disconnect undecryptable tokens ----------
    console.log('[review M5] disconnect undecryptable / access-only');
    const badEnc = 'enc:v1:AAAAAAAAAAAAAAAA:AAAAAAAAAAAAAAAAAAAAAA==:AAAA';
    const accX1 = Number(db.prepare(`INSERT INTO youtube_accounts
      (channel_id, channel_title, access_token, refresh_token, validation_state, last_validated_at)
      VALUES ('UC_X1', 'X1', ?, ?, 'unknown', CURRENT_TIMESTAMP)`)
      .run(encryptSecret('access-X1'), badEnc).lastInsertRowid);
    revoked.length = 0;
    const dX1 = await manager.disconnect(accX1);
    check('undecryptable refresh: row kept, failure reported, access revoked',
      !dX1.ok && !!manager.getAccount(accX1) && revoked.includes('access-X1')
      && /tidak bisa didekripsi/.test(dX1.revokeError || ''), JSON.stringify(dX1));
    const accX2 = Number(db.prepare(`INSERT INTO youtube_accounts
      (channel_id, channel_title, access_token, refresh_token, validation_state, last_validated_at)
      VALUES ('UC_X2', 'X2', ?, ?, 'unknown', CURRENT_TIMESTAMP)`)
      .run(badEnc, badEnc).lastInsertRowid);
    const dX2 = await manager.disconnect(accX2);
    check('all tokens undecryptable: row kept, not reported success',
      !dX2.ok && !!manager.getAccount(accX2));
    const accX3 = Number(db.prepare(`INSERT INTO youtube_accounts
      (channel_id, channel_title, access_token, refresh_token, validation_state, last_validated_at)
      VALUES ('UC_X3', 'X3', ?, '', 'unknown', CURRENT_TIMESTAMP)`)
      .run(encryptSecret('access-X3')).lastInsertRowid);
    revoked.length = 0;
    const dX3 = await manager.disconnect(accX3);
    check('access-only token is revoked and row removed',
      dX3.ok && !manager.getAccount(accX3) && revoked.includes('access-X3'));
    db.prepare("UPDATE youtube_accounts SET validation_state='valid', last_validated_at=CURRENT_TIMESTAMP WHERE id=?").run(accX1);
    db.prepare("UPDATE youtube_accounts SET validation_state='invalid', last_validated_at=CURRENT_TIMESTAMP WHERE id IN (?, ?)").run(accA, accLast);
    check('fresh valid but undecryptable token is not "connected"',
      manager.getStatus().connected === false);
    await manager.validateAccount(accA);
    await manager.validateAccount(accLast);
    db.prepare('DELETE FROM youtube_accounts WHERE id IN (?, ?)').run(accX1, accX2);

    // ---------- minor: exchange DB failure revokes new token ----------
    console.log('[review minor] exchange insert failure + hidden subs + allowlist');
    db.exec(`CREATE TRIGGER fail_yt_insert BEFORE INSERT ON youtube_accounts
      WHEN NEW.channel_id='UC_FAILDB' BEGIN SELECT RAISE(ABORT, 'db fail simulasi'); END`);
    tokensByCode['code-faildb'] = { access_token: 'access-faildb', refresh_token: 'refresh-faildb' };
    channelByRefresh['refresh-faildb'] = channel('UC_FAILDB', 'FailDB');
    revoked.length = 0;
    let failDbThrew = false;
    try { await manager.exchangeCodeAndStore('code-faildb'); } catch (_) { failDbThrew = true; }
    db.exec('DROP TRIGGER fail_yt_insert');
    check('exchange INSERT failure revokes new token, no row',
      failDbThrew && revoked.includes('refresh-faildb')
      && !db.prepare("SELECT id FROM youtube_accounts WHERE channel_id='UC_FAILDB'").get());

    const accHidden = seedAccount('UC_HIDDEN', 'Channel Sembunyi', 'refresh-H', 'access-H');
    channelByRefresh['refresh-H'] = channel('UC_HIDDEN', 'Channel Sembunyi', { hidden: true, subs: 0 });
    await manager.validateAccount(accHidden);
    check('hiddenSubscriberCount stored as flag',
      manager.getAccount(accHidden).hidden_subscriber_count === 1);
    await manager.disconnect(accHidden);

    check('session URI allowlist https googleapis only',
      uploader._isAllowedSessionUri('https://www.googleapis.com/upload/youtube/v3/videos?upload_id=x')
      && uploader._isAllowedSessionUri('https://upload.googleapis.com/upload?upload_id=x')
      && !uploader._isAllowedSessionUri('http://www.googleapis.com/upload?upload_id=x')
      && !uploader._isAllowedSessionUri('https://evil.example/session')
      && !uploader._isAllowedSessionUri('https://www.googleapis.com.evil.example/session')
      && !uploader._isAllowedSessionUri('https://user:pass@www.googleapis.com/session')
      && !uploader._isAllowedSessionUri('https://www.googleapis.com:8443/session'));

    // Evil session URI from create: never PUT to it, never stored.
    fetchCalls = [];
    fetchHandler = (call) => {
      if (call.method === 'POST') {
        return fakeResponse(200, { headers: { Location: 'https://evil.example/session/steal' } });
      }
      return fakeResponse(500, { body: 'must not be called' });
    };
    const jobEvil = uploader.start(videoId, { accountId: accA, title: 'Evil', privacy: 'private' });
    const doneEvil = await waitJob(uploader, jobEvil.jobId);
    check('non-googleapis session URI rejected, no PUT, not stored',
      doneEvil.status === 'error' && /tidak valid/.test(doneEvil.error)
      && fetchCalls.every((c) => c.method === 'POST')
      && !db.prepare('SELECT resumable_session_enc FROM youtube_uploads WHERE id=?').get(jobEvil.uploadId).resumable_session_enc,
      doneEvil.error);

    // ---------- review M4: create/query transient retry, 401 once ----------
    console.log('[review M4] transient retry create/query, quota/auth no retry');
    let createPosts = 0;
    const capRetry = {};
    fetchHandler = (call) => {
      if (call.method === 'POST') {
        createPosts++;
        if (createPosts <= 2) return fakeResponse(503, { body: 'backend error' });
      }
      const s = sessionOk(capRetry)(call);
      if (s) return s;
      if (call.headers['Content-Range'] === 'bytes 0-3/10') return fakeResponse(308, { headers: { Range: 'bytes=0-3' } });
      if (call.headers['Content-Range'] === 'bytes 4-7/10') return fakeResponse(308, { headers: { Range: 'bytes=0-7' } });
      return fakeResponse(201, { body: { id: 'ytretry', snippet: { channelId: 'UC_A' }, status: { privacyStatus: 'private' } } });
    };
    const jobRetry = uploader.start(videoId, { accountId: accA, title: 'RetryCreate', privacy: 'private' });
    const doneRetry = await waitJob(uploader, jobRetry.jobId);
    check('createSession 503 retried with backoff then succeeds',
      doneRetry.status === 'done' && createPosts === 3, 'posts=' + createPosts);

    const resumeRow2 = Number(db.prepare(`INSERT INTO youtube_uploads
      (video_id, account_id, channel_id, title, privacy, category_id, status, bytes_sent, total_bytes, resumable_session_enc)
      VALUES (?, ?, 'UC_A', 'ResumeQuery', 'private', '10', 'error', 4, 10, ?)`)
      .run(videoId, accA, encryptSecret('https://www.googleapis.com/upload/youtube/v3/videos?upload_id=q')).lastInsertRowid);
    let queryCalls = 0;
    fetchHandler = (call) => {
      const range = call.headers['Content-Range'];
      if (range === 'bytes */10') {
        queryCalls++;
        if (queryCalls === 1) return fakeResponse(500, { body: 'oops' });
        if (queryCalls === 2) return fakeResponse(429, { body: 'slow down' });
        return fakeResponse(308, { headers: { Range: 'bytes=0-3' } });
      }
      if (range === 'bytes 4-7/10') return fakeResponse(308, { headers: { Range: 'bytes=0-7' } });
      return fakeResponse(201, { body: { id: 'ytq', snippet: { channelId: 'UC_A' }, status: { privacyStatus: 'private' } } });
    };
    const resumed2 = await uploader.resume(resumeRow2);
    const doneResume2 = await waitJob(uploader, resumed2.jobId);
    check('query offset 500/429 retried then resume succeeds',
      doneResume2.status === 'done' && queryCalls === 3, 'queries=' + queryCalls);

    let authPosts = 0;
    const capAuth = {};
    fetchHandler = (call) => {
      if (call.method === 'POST') {
        authPosts++;
        if (authPosts === 1) {
          return fakeResponse(401, { body: { error: { errors: [{ reason: 'authError' }], message: 'unauthorized' } } });
        }
        capAuth.auth = call.headers.Authorization;
      }
      const s = sessionOk(capAuth)(call);
      if (s) return s;
      if (call.headers['Content-Range'] === 'bytes 0-3/10') return fakeResponse(308, { headers: { Range: 'bytes=0-3' } });
      if (call.headers['Content-Range'] === 'bytes 4-7/10') return fakeResponse(308, { headers: { Range: 'bytes=0-7' } });
      return fakeResponse(201, { body: { id: 'ytauth', snippet: { channelId: 'UC_A' }, status: { privacyStatus: 'private' } } });
    };
    const jobAuth = uploader.start(videoId, { accountId: accA, title: 'AuthRefresh', privacy: 'private' });
    const doneAuth = await waitJob(uploader, jobAuth.jobId);
    check('create 401 refreshes token once and retries',
      doneAuth.status === 'done' && authPosts === 2 && capAuth.auth === 'Bearer access-A-refreshed',
      capAuth.auth);

    // Resume re-validates account: dead token blocks, session kept.
    const accDead = seedAccount('UC_DEAD', 'Channel Mati', 'refresh-DEAD', 'access-DEAD');
    channelByRefresh['refresh-DEAD'] = Object.assign(new Error('invalid_grant: token revoked'), { code: 401 });
    const deadRow = Number(db.prepare(`INSERT INTO youtube_uploads
      (video_id, account_id, channel_id, title, privacy, category_id, status, total_bytes, resumable_session_enc)
      VALUES (?, ?, 'UC_DEAD', 'Dead', 'private', '10', 'error', 10, ?)`)
      .run(videoId, accDead, encryptSecret('https://www.googleapis.com/upload/youtube/v3/videos?upload_id=dead')).lastInsertRowid);
    fetchCalls = [];
    let resumeDeadThrew = false;
    try { await uploader.resume(deadRow); } catch (e) { resumeDeadThrew = /belum terverifikasi/.test(e.message); }
    const deadAfter = db.prepare('SELECT * FROM youtube_uploads WHERE id=?').get(deadRow);
    check('resume re-validates account, dead token blocks, session kept, no fetch',
      resumeDeadThrew && deadAfter.status === 'error' && !!deadAfter.resumable_session_enc
      && fetchCalls.length === 0);
    await manager.disconnect(accDead);

    // ---------- review M3: chunk timeout -> query offset -> resume ----------
    console.log('[review M3] per-request timeout');
    check('chunk timeout scales with chunk size',
      uploader._timeoutForChunkBytes(8 * 1024 * 1024) > uploader._timeoutForChunkBytes(256 * 1024)
      && uploader._timeoutForChunkBytes(8 * 1024 * 1024) >= 120000);
    uploader._setDepsForTest({ fetchImpl: fakeFetch, chunkSize: 4, sleepImpl: async () => {}, requestTimeoutMs: 30 });
    const capTimeout = {};
    let chunkAttempts = 0;
    fetchHandler = (call, options) => {
      const s = sessionOk(capTimeout)(call);
      if (s) return s;
      const range = call.headers['Content-Range'];
      if (range === 'bytes */10') return fakeResponse(308, {}); // nothing confirmed
      chunkAttempts++;
      if (chunkAttempts === 1) {
        // Hung chunk: only the per-request timeout can save us.
        return new Promise((_, reject) => {
          options.signal.addEventListener('abort', () => {
            const e = new Error('aborted'); e.name = 'AbortError'; reject(e);
          }, { once: true });
        });
      }
      if (range === 'bytes 0-3/10') return fakeResponse(308, { headers: { Range: 'bytes=0-3' } });
      if (range === 'bytes 4-7/10') return fakeResponse(308, { headers: { Range: 'bytes=0-7' } });
      return fakeResponse(201, { body: { id: 'yttimeout', snippet: { channelId: 'UC_A' }, status: { privacyStatus: 'private' } } });
    };
    const jobTimeout = uploader.start(videoId, { accountId: accA, title: 'Timeout', privacy: 'private' });
    const doneTimeout = await waitJob(uploader, jobTimeout.jobId);
    check('hung chunk times out, queries offset, resumes and finishes',
      doneTimeout.status === 'done' && chunkAttempts >= 2, JSON.stringify(doneTimeout));
    uploader._setDepsForTest({ fetchImpl: fakeFetch, chunkSize: 4, sleepImpl: async () => {} });

    // Modal reset between videos (static: fields + explicit defaults).
    const videosJs = fs.readFileSync(path.join(ROOT, 'public/js/videos.js'), 'utf8');
    check('modal resets channel/template/desc/tags/privacy/category/AI per video',
      videosJs.includes('resetUploadFields()')
      && videosJs.includes("privacy: 'unlisted'")
      && videosJs.includes("categoryId: '10'")
      && videosJs.includes('ai.checked = false')
      && videosJs.includes("templateEl.value = ''")
      && videosJs.includes('values.length === 1'));

    // ---------- honest analytics render ----------
    console.log('[analytics] no invented hours/revenue');
    const ejs = require('ejs');
    const html = await ejs.renderFile(path.join(ROOT, 'views', 'youtube.ejs'), {
      formatTime: (v) => String(v || '-'), appVersion: 'test', error: null, notice: null,
      currentUser: { id: 1, username: 'admin' }, configured: true,
      status: { connected: true, configured: true },
      accounts: [{
        id: accA, channel_id: 'UC_A', channel_title: 'Channel A', thumbnail_url: null,
        subscriber_count: 0, hidden_subscriber_count: 1, video_count: 5, view_count: 1234567,
        validation_state: 'valid', validation_error: null,
        last_validated_at: new Date().toISOString(), created_at: '2026-01-01',
      }, {
        id: 999, channel_id: 'UC_BAD', channel_title: 'Channel Invalid', thumbnail_url: null,
        subscriber_count: 999999, hidden_subscriber_count: 0, video_count: 999, view_count: 999999999,
        validation_state: 'invalid', validation_error: 'token mati',
        last_validated_at: new Date().toISOString(), created_at: '2026-01-01',
      }, {
        id: 998, channel_id: 'UC_STALE', channel_title: 'Channel Stale', thumbnail_url: null,
        subscriber_count: 888888, hidden_subscriber_count: 0, video_count: 888, view_count: 888888888,
        validation_state: 'valid', validation_error: null,
        last_validated_at: new Date(Date.now() - 3600000).toISOString(), created_at: '2026-01-01',
      }],
      templates: [],
    });
    const analyticsHtml = html.slice(html.indexOf('tab-content-analytics'));
    check('analytics sums only valid+fresh, no Rp fabrication',
      analyticsHtml.includes('1.234.567') && analyticsHtml.includes('Views')
      && !/Rp\s*[0-9]/.test(analyticsHtml)
      && !analyticsHtml.includes('999') && !analyticsHtml.includes('888'));
    check('hidden subscribers shown as disembunyikan, not misleading 0',
      html.includes('Subs disembunyikan') && html.includes('Disembunyikan'));
    check('invalid channel not labeled verified, valid one is',
      html.includes('TIDAK VALID') && html.includes('>TERVERIFIKASI<'));
    check('explicit validate button rendered per channel',
      html.includes('/youtube/validate/' + accA));

    // ---------- HTTP: modal + form encoding ----------
    console.log('[http] modal trigger + urlencoded & multipart form');
    const bcrypt = require('bcryptjs');
    db.prepare('INSERT INTO users (username, password_hash) VALUES (?, ?)')
      .run('tester', bcrypt.hashSync('secret123', 4));
    await manager.validateAccount(accA);
    await manager.validateAccount(accLast);
    const port = await new Promise((resolve) => {
      const srv = net.createServer();
      srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)); });
    });
    process.env.PORT = String(port);
    require('../app');
    const base = 'http://127.0.0.1:' + port;
    await sleep(300);

    const loginPage = await fetch(base + '/login', { redirect: 'manual' });
    const loginHtml = await loginPage.text();
    let cookie = (loginPage.headers.get('set-cookie') || '').split(';')[0];
    let csrf = (/name="_csrf" value="([^"]+)"/.exec(loginHtml) || [])[1] || '';
    const loginResp = await fetch(base + '/login', {
      method: 'POST', redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookie },
      body: new URLSearchParams({ username: 'tester', password: 'secret123', _csrf: csrf }).toString(),
    });
    const setCookie = loginResp.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';')[0];
    check('login works', [200, 302, 303].includes(loginResp.status), String(loginResp.status));

    const videosResp = await fetch(base + '/videos', { headers: { Cookie: cookie } });
    const videosHtml = await videosResp.text();
    csrf = (/name="csrf-token" content="([^"]+)"/.exec(videosHtml) || [])[1] || csrf;
    check('video card has upload-youtube modal trigger',
      videosHtml.includes('data-open-modal="upload-youtube"')
      && videosHtml.includes('id="upload-youtube"'));
    check('modal offers channel + template + AI declaration choices',
      videosHtml.includes('name="account_id"') && videosHtml.includes('Channel A')
      && videosHtml.includes('name="template_id"') && videosHtml.includes('name="is_ai_content"'));

    async function postUpload(body, headers) {
      const r = await fetch(base + '/youtube/upload/' + videoId, {
        method: 'POST',
        headers: { Cookie: cookie, Accept: 'application/json', 'x-csrf-token': csrf, ...headers },
        body,
      });
      const j = await r.json().catch(() => ({}));
      return { status: r.status, j };
    }

    const capHttp = {};
    fetchHandler = (call) => {
      const s = sessionOk(capHttp)(call);
      if (s) return s;
      if (call.headers['Content-Range'] === 'bytes 0-3/10') return fakeResponse(308, { headers: { Range: 'bytes=0-3' } });
      if (call.headers['Content-Range'] === 'bytes 4-7/10') return fakeResponse(308, { headers: { Range: 'bytes=0-7' } });
      return fakeResponse(201, { body: { id: 'ythttp1', snippet: { channelId: 'UC_A' }, status: { privacyStatus: 'private' } } });
    };
    const form = new URLSearchParams({
      _csrf: csrf, account_id: String(accA), template_id: String(templateId),
      title: 'Dari Form', description: 'Deskripsi form', tags: 'satu,dua',
      privacy: 'private', category_id: '27',
      is_ai_content_present: '1', is_ai_content: '1',
    });
    const http1 = await postUpload(form.toString(), { 'Content-Type': 'application/x-www-form-urlencoded' });
    check('urlencoded form accepted', http1.status === 200 && http1.j.ok, JSON.stringify(http1));
    const httpDone1 = await waitJob(uploader, http1.j.jobId);
    check('form title/privacy/category/channel/AI all applied',
      httpDone1.status === 'done' && capHttp.meta.snippet.title === 'Dari Form'
      && capHttp.meta.status.privacyStatus === 'private'
      && capHttp.meta.snippet.categoryId === '27'
      && capHttp.meta.snippet.description === 'Deskripsi form'
      && capHttp.meta.status.containsSyntheticMedia === true
      && capHttp.auth === 'Bearer access-A',
      JSON.stringify(capHttp.meta));

    // Stale cached page sending multipart FormData must also work.
    const capMp = {};
    fetchHandler = (call) => {
      const s = sessionOk(capMp)(call);
      if (s) return s;
      if (call.headers['Content-Range'] === 'bytes 0-3/10') return fakeResponse(308, { headers: { Range: 'bytes=0-3' } });
      if (call.headers['Content-Range'] === 'bytes 4-7/10') return fakeResponse(308, { headers: { Range: 'bytes=0-7' } });
      return fakeResponse(201, { body: { id: 'ythttp2', snippet: { channelId: 'UC_LAST' }, status: { privacyStatus: 'public' } } });
    };
    const fd = new FormData();
    fd.set('_csrf', csrf);
    fd.set('account_id', String(accLast));
    fd.set('title', 'Dari Multipart');
    fd.set('privacy', 'public');
    fd.set('category_id', '20');
    fd.set('is_ai_content_present', '1');
    const http2 = await postUpload(fd, {});
    check('multipart form accepted', http2.status === 200 && http2.j.ok, JSON.stringify(http2));
    const httpDone2 = await waitJob(uploader, http2.j.jobId);
    check('multipart fields applied to chosen channel',
      httpDone2.status === 'done' && capMp.meta.snippet.title === 'Dari Multipart'
      && capMp.meta.status.privacyStatus === 'public'
      && capMp.meta.snippet.categoryId === '20'
      && capMp.meta.status.containsSyntheticMedia === false
      && capMp.auth === 'Bearer access-LAST',
      JSON.stringify(capMp.meta));

    // M2 render: newer error-resumable + done warning visible on rows.
    const warnVideoId = Number(db.prepare(
      "INSERT INTO videos (title, filename, size_bytes, status) VALUES ('Video Peringatan', 'peringatan.mp4', 10, 'ready')"
    ).run().lastInsertRowid);
    db.prepare(`INSERT INTO youtube_uploads
      (video_id, account_id, status, youtube_video_id, last_error, total_bytes)
      VALUES (?, ?, 'done', 'warnvid', 'YouTube menerapkan privasi "private", bukan "public" yang dipilih.', 10)`)
      .run(warnVideoId, accA);
    const resumableRowId = Number(db.prepare(`INSERT INTO youtube_uploads
      (video_id, account_id, status, last_error, total_bytes, resumable_session_enc)
      VALUES (?, ?, 'error', 'Sesi terputus uji M2', 10, ?)`)
      .run(videoId, accA, encryptSecret('https://www.googleapis.com/upload/youtube/v3/videos?upload_id=m2http')).lastInsertRowid);
    const videosResp2 = await fetch(base + '/videos', { headers: { Cookie: cookie } });
    const videosHtml2 = await videosResp2.text();
    check('row shows Lanjutkan for newer resumable error after reload',
      videosHtml2.includes('data-yt-resume-upload="' + resumableRowId + '"'));
    check('row renders last_error after reload (not only modal)',
      videosHtml2.includes('Upload YouTube gagal: Sesi terputus uji M2'));
    check('row renders applied-privacy warning after reload',
      videosHtml2.includes('YouTube menerapkan privasi'));

    const validateResp = await fetch(base + '/youtube/validate/' + accA, {
      method: 'POST', redirect: 'manual',
      headers: { Cookie: cookie, 'x-csrf-token': csrf, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ _csrf: csrf }).toString(),
    });
    check('explicit validate route works',
      [302, 303].includes(validateResp.status)
      && decodeURIComponent(validateResp.headers.get('location') || '').includes('terverifikasi'),
      validateResp.headers.get('location'));

  } finally {
    try { fs.unlinkSync(filePath); } catch (_) {}
    try {
      for (const f of fs.readdirSync(path.join(ROOT, 'logs'))) {
        if (/^youtube-upload-\d+\.log$/.test(f)) {
          // Only remove logs this run created (temp DB ids are small);
          // keep it simple: leave production logs untouched by mtime.
          const p = path.join(ROOT, 'logs', f);
          if (Date.now() - fs.statSync(p).mtimeMs < 5 * 60 * 1000) fs.unlinkSync(p);
        }
      }
    } catch (_) {}
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error('FATAL', err && err.stack || err);
  process.exit(1);
});
