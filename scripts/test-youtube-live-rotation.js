// Fase 2 regression tests: rotasi grup judul/thumbnail + event
// otomatis YouTube (liveBroadcasts/liveStreams/bind/thumbnail/
// transition/complete) dengan googleapis stub — tanpa akun asli.
//   node scripts/test-youtube-live-rotation.js
const os = require('os');
const fs = require('fs');
const path = require('path');
const net = require('net');
const Module = require('module');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'awanstream-yt-live-'));
const TMP_DB = path.join(TMP_DIR, 'test.db');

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

process.env.SESSION_SECRET = 'test-secret-yt-live-rotation';
process.env.YOUTUBE_CLIENT_ID = 'fake-client-id';
process.env.YOUTUBE_CLIENT_SECRET = 'fake-client-secret';
process.env.YOUTUBE_REDIRECT_URI = 'http://localhost/youtube/callback';
process.env.TZ = 'Asia/Jakarta';

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  if (cond) { passed++; console.log('  PASS  ' + name); }
  else { failed++; console.log('  FAIL  ' + name + (detail ? '  -> ' + detail : '')); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------- googleapis stub ----------------
const calls = [];
const failures = new Map(); // method -> [err,...]
const channelByRefresh = {};
let broadcastSeq = 0;
let streamSeq = 0;
const broadcastState = new Map(); // id -> lifeCycleStatus
let streamStatusQueue = []; // statuses for liveStreams.list
let hangMethod = null;
const INGEST_SECRET = 'INGEST-SECRET-KEY-12345';

function apiError(status, reason, message) {
  const e = new Error(message || reason);
  e.code = status;
  e.response = { status, data: { error: { message: message || reason, errors: [{ reason }] } } };
  return e;
}
async function maybeFail(method) {
  calls.push(method);
  if (hangMethod === method) return new Promise(() => {});
  const q = failures.get(method);
  if (q && q.length) throw q.shift();
}
function failNext(method, err, times = 1) {
  const q = failures.get(method) || [];
  for (let i = 0; i < times; i++) q.push(err);
  failures.set(method, q);
}
const countCalls = (m) => calls.filter((c) => c === m).length;

class FakeOAuth2 {
  constructor() { this.creds = {}; }
  setCredentials(c) { this.creds = { ...this.creds, ...c }; }
  on() {}
  generateAuthUrl(opts) {
    FakeOAuth2.lastAuthOpts = opts;
    return 'https://example.invalid/auth?state=' + opts.state;
  }
  async getAccessToken() { return { token: 'access-' + this.creds.refresh_token }; }
  async revokeToken() {}
}
function fakeYoutube(auth) {
  const refresh = auth && auth.creds && auth.creds.refresh_token;
  return {
    channels: {
      list: async () => {
        await maybeFail('channels.list');
        const ch = channelByRefresh[refresh];
        return { data: { items: ch ? [ch] : [] } };
      },
    },
    liveBroadcasts: {
      insert: async (params) => {
        await maybeFail('liveBroadcasts.insert');
        const id = 'bc-' + (++broadcastSeq);
        broadcastState.set(id, 'created');
        FakeOAuth2.lastBroadcastInsert = params;
        return { data: { id, snippet: params.requestBody.snippet, status: params.requestBody.status } };
      },
      bind: async (params) => {
        await maybeFail('liveBroadcasts.bind');
        broadcastState.set(params.id, 'ready');
        FakeOAuth2.lastBind = params;
        return { data: { id: params.id } };
      },
      transition: async (params) => {
        await maybeFail('liveBroadcasts.transition');
        broadcastState.set(params.id, params.broadcastStatus);
        (FakeOAuth2.transitions = FakeOAuth2.transitions || []).push(params.broadcastStatus);
        return { data: { id: params.id, status: { lifeCycleStatus: params.broadcastStatus } } };
      },
      list: async (params) => {
        await maybeFail('liveBroadcasts.list');
        return { data: { items: [{ id: params.id, status: { lifeCycleStatus: broadcastState.get(params.id) || 'created' } }] } };
      },
      delete: async (params) => {
        await maybeFail('liveBroadcasts.delete');
        broadcastState.set(params.id, 'deleted');
        return { data: {} };
      },
    },
    liveStreams: {
      insert: async (params) => {
        await maybeFail('liveStreams.insert');
        const id = 'ls-' + (++streamSeq);
        FakeOAuth2.lastStreamInsert = params;
        return {
          data: {
            id,
            cdn: {
              ingestionInfo: {
                ingestionAddress: 'rtmp://a.rtmp.youtube.com/live2',
                rtmpsIngestionAddress: 'rtmps://a.rtmps.youtube.com/live2',
                streamName: INGEST_SECRET,
              },
            },
            status: { streamStatus: 'inactive' },
          },
        };
      },
      list: async () => {
        await maybeFail('liveStreams.list');
        const st = streamStatusQueue.length ? streamStatusQueue.shift() : 'active';
        return { data: { items: [{ id: 'ls-x', status: { streamStatus: st } }] } };
      },
    },
    videos: {
      update: async (params) => {
        await maybeFail('videos.update');
        FakeOAuth2.lastVideoUpdate = params;
        return { data: { id: params.requestBody.id } };
      },
    },
    thumbnails: {
      set: async (params) => {
        await maybeFail('thumbnails.set');
        FakeOAuth2.lastThumbnailSet = { videoId: params.videoId, mimeType: params.media && params.media.mimeType };
        if (params.media && params.media.body && params.media.body.resume) params.media.body.resume();
        return { data: {} };
      },
    },
  };
}
const fakeGoogle = {
  auth: { OAuth2: FakeOAuth2 },
  youtube: ({ auth }) => fakeYoutube(auth),
};

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)); });
    srv.on('error', reject);
  });
}

async function main() {
  const { ensureSchema, db } = require('../src/db');
  ensureSchema();
  const { encryptSecret, decryptSecret } = require('../src/secretBox');
  const manager = require('../src/youtubeManager');
  manager._setGoogleForTest(fakeGoogle);
  const live = require('../src/youtubeLive');
  live._setDepsForTest({
    sleepImpl: async () => {},
    pollIntervalMs: 1,
    maxPollAttempts: 5,
    apiTimeoutMs: 200,
    retryDelayMs: 1,
  });

  // ---------- schema ----------
  console.log('[schema]');
  const schCols = db.prepare('PRAGMA table_info(schedules)').all().map((c) => c.name);
  for (const col of ['youtube_account_id', 'rotation_title_playlist_id',
    'rotation_thumbnail_playlist_id', 'youtube_category',
    'rotation_title_cursor', 'rotation_thumbnail_cursor',
    'rotation_last_title_item_id', 'rotation_last_thumbnail_item_id']) {
    check('schedules.' + col + ' exists', schCols.includes(col));
  }
  const runCols = db.prepare('PRAGMA table_info(youtube_live_runs)').all().map((c) => c.name);
  for (const col of ['schedule_id', 'broadcast_id', 'live_stream_id',
    'ingestion_key_enc', 'status', 'occurrence_start']) {
    check('youtube_live_runs.' + col + ' exists', runCols.includes(col));
  }

  // ---------- migration DB lama ----------
  console.log('[migration]');
  const oldDb = path.join(TMP_DIR, 'old.db');
  {
    const Database = require('better-sqlite3');
    // Bypass the patch: create the legacy file directly via a child
    // that uses the real module path from the main repo node_modules.
    const script = `
      const Database = require(${JSON.stringify(path.join(ROOT, 'node_modules', 'better-sqlite3'))});
      const d = new Database(${JSON.stringify(oldDb)});
      d.exec("CREATE TABLE schedules (id INTEGER PRIMARY KEY AUTOINCREMENT, stream_id INTEGER NOT NULL, start_at DATETIME NOT NULL, stop_at DATETIME, status TEXT NOT NULL DEFAULT 'pending', last_error TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP)");
      d.prepare("INSERT INTO schedules (stream_id, start_at) VALUES (1, '2099-01-01T00:00:00.000Z')").run();
      d.close();
    `;
    try { execFileSync(process.execPath, ['-e', script], { stdio: 'pipe' }); } catch (_) {
      // Worktree may lack node_modules; fall back to NODE_PATH resolution.
      execFileSync(process.execPath, ['-e', script.replace(
        JSON.stringify(path.join(ROOT, 'node_modules', 'better-sqlite3')),
        JSON.stringify(require.resolve('better-sqlite3')))], { stdio: 'pipe' });
    }
    void Database;
  }
  const migScript = `
    const Module = require('module');
    const orig = Module._load;
    Module._load = function (req) {
      const mod = orig.apply(this, arguments);
      if (req === 'better-sqlite3') {
        const Real = mod;
        function P(file, opts) {
          return new Real(file && String(file).endsWith('awanstream.db') ? ${JSON.stringify(oldDb)} : file, opts);
        }
        Object.assign(P, Real); P.prototype = Real.prototype; return P;
      }
      return mod;
    };
    process.env.SESSION_SECRET = 'x';
    const { ensureSchema, db } = require(${JSON.stringify(path.join(ROOT, 'src', 'db'))});
    ensureSchema();
    const cols = db.prepare('PRAGMA table_info(schedules)').all().map(c => c.name);
    const row = db.prepare('SELECT * FROM schedules').get();
    const runs = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='youtube_live_runs'").get();
    console.log(JSON.stringify({ cols, row, runs: !!runs }));
  `;
  const migOut = execFileSync(process.execPath, ['-e', migScript], {
    encoding: 'utf8',
    env: { ...process.env, NODE_PATH: process.env.NODE_PATH || '' },
  });
  const mig = JSON.parse(migOut.trim().split('\n').pop());
  check('legacy DB gains youtube_account_id + rotation columns',
    mig.cols.includes('youtube_account_id')
    && mig.cols.includes('rotation_title_playlist_id')
    && mig.cols.includes('rotation_title_cursor'));
  check('legacy schedule row preserved, auto event off by default',
    mig.row && mig.row.start_at === '2099-01-01T00:00:00.000Z'
    && (mig.row.auto_youtube_event === 0 || mig.row.auto_youtube_event == null));
  check('legacy DB gains youtube_live_runs table', mig.runs === true);

  // ---------- seed ----------
  const bcrypt = require('bcryptjs');
  db.prepare('INSERT INTO users (username, password_hash) VALUES (?, ?)')
    .run('tester', bcrypt.hashSync('secret123', 4));
  const V = Number(db.prepare(
    "INSERT INTO videos (title, filename, status) VALUES ('Vid','v.mp4','ready')").run().lastInsertRowid);
  const imagesDir = path.join(ROOT, 'public', 'uploads', 'images');
  fs.mkdirSync(imagesDir, { recursive: true });
  const thumbFiles = [];
  const imgIds = [];
  for (let i = 1; i <= 3; i++) {
    const fn = `yt-live-test-${process.pid}-${i}.jpg`;
    fs.writeFileSync(path.join(imagesDir, fn), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    thumbFiles.push(path.join(imagesDir, fn));
    imgIds.push(Number(db.prepare(
      "INSERT INTO images (title, filename, status, mime_type) VALUES (?, ?, 'uploaded', 'image/jpeg')")
      .run('Thumb ' + i, fn).lastInsertRowid));
  }
  const titleGroup = Number(db.prepare(
    "INSERT INTO playlists (name, type) VALUES ('Judul Rotasi','title')").run().lastInsertRowid);
  const titleItemIds = [];
  [['Judul Satu', 'Desc satu', 'tag1, tag2'], ['Judul Dua', '', ''], ['Judul Tiga', 'Desc tiga', 'tag3']]
    .forEach(([t, d, tg], i) => {
      titleItemIds.push(Number(db.prepare(
        'INSERT INTO playlist_title_items (playlist_id, title, description, tags, position) VALUES (?,?,?,?,?)')
        .run(titleGroup, t, d, tg, i + 1).lastInsertRowid));
    });
  const thumbGroup = Number(db.prepare(
    "INSERT INTO playlists (name, type) VALUES ('Thumb Rotasi','thumbnail')").run().lastInsertRowid);
  const thumbItemIds = imgIds.map((img, i) => Number(db.prepare(
    'INSERT INTO playlist_thumbnail_items (playlist_id, image_id, position) VALUES (?,?,?)')
    .run(thumbGroup, img, i + 1).lastInsertRowid));
  const emptyTitleGroup = Number(db.prepare(
    "INSERT INTO playlists (name, type) VALUES ('Judul Kosong','title')").run().lastInsertRowid);
  const videoGroup = Number(db.prepare(
    "INSERT INTO playlists (name, type) VALUES ('Video Group','video')").run().lastInsertRowid);

  const LIVE_SCOPE = 'https://www.googleapis.com/auth/youtube.force-ssl';
  const baseScopes = 'https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly';
  function seedAccount(channelId, title, scope) {
    const refresh = 'refresh-' + channelId;
    channelByRefresh[refresh] = {
      id: channelId,
      snippet: { title, thumbnails: {} },
      statistics: { subscriberCount: '1', videoCount: '1', viewCount: '1' },
    };
    return Number(db.prepare(`INSERT INTO youtube_accounts
      (channel_id, channel_title, access_token, refresh_token, scope,
       validation_state, last_validated_at)
      VALUES (?, ?, ?, ?, ?, 'valid', CURRENT_TIMESTAMP)`)
      .run(channelId, title, encryptSecret('access-' + channelId),
        encryptSecret(refresh), scope).lastInsertRowid);
  }
  const accLive = seedAccount('UC_LIVE', 'Channel Live', baseScopes + ' ' + LIVE_SCOPE);
  const accOld = seedAccount('UC_OLD', 'Channel Lama', baseScopes);

  // ---------- OAuth scope ----------
  console.log('[scope]');
  check('SCOPES includes youtube.force-ssl',
    manager.SCOPES.includes(LIVE_SCOPE), manager.SCOPES.join(' '));
  manager.getAuthUrl('state-x');
  check('auth URL requests force-ssl scope',
    FakeOAuth2.lastAuthOpts.scope.includes(LIVE_SCOPE));
  check('hasLiveScope true for new token', live.hasLiveScope(baseScopes + ' ' + LIVE_SCOPE));
  check('hasLiveScope false for old token', !live.hasLiveScope(baseScopes));
  const accounts = manager.getAccounts();
  check('getAccounts flags liveReady per scope',
    accounts.find((a) => a.id === accLive).liveReady === true
    && accounts.find((a) => a.id === accOld).liveReady === false);

  // ---------- channel resolution / validation ----------
  console.log('[channel]');
  check('>1 channel without explicit choice rejected',
    !!live.resolveAccountId(db, null).error);
  check('explicit channel accepted',
    live.resolveAccountId(db, accLive).accountId === accLive);
  let v = await live.validateChannelForLive(accOld);
  check('old-scope channel rejected with relink message',
    !v.ok && /tautkan ulang|hubungkan ulang/i.test(v.error), v.error);
  v = await live.validateChannelForLive(accLive);
  check('live-scope channel validates fresh', v.ok === true, v.error);
  check('ghost channel rejected', !(await live.validateChannelForLive(99999)).ok);

  // ---------- config validation ----------
  console.log('[config]');
  const goodConfig = {
    autoYoutubeEvent: 1, useAssetRotation: 1, assetRotationMode: 'sequential',
    youtubeAccountId: accLive, rotationTitlePlaylistId: titleGroup,
    rotationThumbnailPlaylistId: thumbGroup, defaultDescription: 'Desc default',
    defaultTags: 'defaulttag', youtubeTitle: '', youtubeDescription: '',
    youtubeTags: '', youtubeCategory: 'Music', privacy: 'public',
    isAiContent: 1, youtubeTemplate: null,
  };
  check('good rotation config valid', !live.validateEventConfig(db, goodConfig).error,
    live.validateEventConfig(db, goodConfig).error);
  check('empty title group rejected', !!live.validateEventConfig(db,
    { ...goodConfig, rotationTitlePlaylistId: emptyTitleGroup }).error);
  check('wrong-type title group rejected', !!live.validateEventConfig(db,
    { ...goodConfig, rotationTitlePlaylistId: videoGroup }).error);
  check('wrong-type thumbnail group rejected', !!live.validateEventConfig(db,
    { ...goodConfig, rotationThumbnailPlaylistId: titleGroup }).error);
  check('rotation without groups rejected', !!live.validateEventConfig(db,
    { ...goodConfig, rotationTitlePlaylistId: null, rotationThumbnailPlaylistId: null }).error);
  check('old-scope channel in config rejected', !!live.validateEventConfig(db,
    { ...goodConfig, youtubeAccountId: accOld }).error);
  check('manual config valid', !live.validateEventConfig(db, {
    ...goodConfig, useAssetRotation: 0, youtubeTitle: 'Judul Manual',
  }).error);
  check('manual title too long rejected', !!live.validateEventConfig(db, {
    ...goodConfig, useAssetRotation: 0, youtubeTitle: 'x'.repeat(101),
  }).error);

  // ---------- metadata resolution / rotation selection ----------
  console.log('[rotation selection]');
  function seedStream(name, key) {
    return Number(db.prepare(`INSERT INTO streams
      (name, video_id, platform, rtmp_url, stream_key, loop_video, status)
      VALUES (?, ?, 'youtube', 'rtmps://a.rtmps.youtube.com/live2', ?, 1, 'idle')`)
      .run(name, V, key ? encryptSecret(key) : '').lastInsertRowid);
  }
  function seedSchedule(streamId, over = {}) {
    const cols = {
      start_at: '2099-01-01T00:00:00.000Z', stop_at: '2099-01-01T02:00:00.000Z',
      status: 'pending', schedule_type: 'once', paused: 0,
      auto_youtube_event: 1, use_asset_rotation: 1,
      asset_rotation_mode: 'sequential', youtube_account_id: accLive,
      rotation_title_playlist_id: titleGroup,
      rotation_thumbnail_playlist_id: thumbGroup,
      default_description: 'Desc default', default_tags: 'defaulttag',
      youtube_category: 'Music', privacy: 'unlisted', is_ai_content: 1,
      ...over,
    };
    const names = Object.keys(cols);
    const id = Number(db.prepare(
      `INSERT INTO schedules (stream_id, ${names.join(',')}) VALUES (?, ${names.map(() => '?').join(',')})`)
      .run(streamId, ...names.map((n) => cols[n])).lastInsertRowid);
    return db.prepare('SELECT * FROM schedules WHERE id=?').get(id);
  }
  const stream1 = seedStream('Sesi Rotasi', 'MANUAL-KEY-1');
  const sch1 = seedSchedule(stream1);
  const streamRow1 = db.prepare('SELECT * FROM streams WHERE id=?').get(stream1);
  let meta = live.resolveEventMetadata(db, sch1, streamRow1);
  check('sequential picks first title+thumbnail',
    meta.title === 'Judul Satu' && meta.titleItemId === titleItemIds[0]
    && meta.thumbnailItemId === thumbItemIds[0], JSON.stringify(meta));
  check('item description/tags win over defaults',
    meta.description === 'Desc satu' && meta.tags.join(',') === 'tag1,tag2');
  check('category/privacy/AI carried', meta.categoryId === '10'
    && meta.privacy === 'unlisted' && meta.isAiContent === true);
  db.prepare('UPDATE schedules SET rotation_title_cursor=1, rotation_thumbnail_cursor=1 WHERE id=?').run(sch1.id);
  meta = live.resolveEventMetadata(db,
    db.prepare('SELECT * FROM schedules WHERE id=?').get(sch1.id), streamRow1);
  check('sequential cursor picks second, defaults fill empty desc/tags',
    meta.title === 'Judul Dua' && meta.description === 'Desc default'
    && meta.tags.join(',') === 'defaulttag');
  db.prepare('UPDATE schedules SET rotation_title_cursor=3, rotation_thumbnail_cursor=5 WHERE id=?').run(sch1.id);
  meta = live.resolveEventMetadata(db,
    db.prepare('SELECT * FROM schedules WHERE id=?').get(sch1.id), streamRow1);
  check('sequential wraps at end', meta.title === 'Judul Satu'
    && meta.thumbnailItemId === thumbItemIds[2]);
  db.prepare('UPDATE schedules SET rotation_title_cursor=0, rotation_thumbnail_cursor=0 WHERE id=?').run(sch1.id);

  // random: never repeat last when >1
  const schRand = seedSchedule(seedStream('Sesi Acak', 'K2'), {
    asset_rotation_mode: 'random',
    rotation_last_title_item_id: titleItemIds[0],
    rotation_last_thumbnail_item_id: thumbItemIds[0],
  });
  let randomOk = true;
  for (let i = 0; i < 30; i++) {
    const m = live.resolveEventMetadata(db, schRand, streamRow1);
    if (m.titleItemId === titleItemIds[0] || m.thumbnailItemId === thumbItemIds[0]) randomOk = false;
  }
  check('random avoids immediate repeat (30 draws)', randomOk);

  // manual metadata
  const schManual = seedSchedule(seedStream('Sesi Manual', 'K3'), {
    use_asset_rotation: 0, youtube_title: 'Judul Manual X',
    youtube_description: 'Desc manual', youtube_tags: 'a,b',
    youtube_category: 'Gaming', privacy: 'private', is_ai_content: 0,
  });
  meta = live.resolveEventMetadata(db, schManual, streamRow1);
  check('manual metadata resolved', meta.title === 'Judul Manual X'
    && meta.description === 'Desc manual' && meta.categoryId === '20'
    && meta.privacy === 'private' && meta.isAiContent === false
    && !meta.thumbnailPath);

  // ---------- event creation flow ----------
  console.log('[event flow]');
  calls.length = 0;
  const prepared = await live.prepareRun({
    schedule: sch1, stream: streamRow1, occurrenceStart: sch1.start_at,
  });
  check('prepareRun creates broadcast+stream+bind',
    !!prepared.run.broadcast_id && !!prepared.run.live_stream_id
    && countCalls('liveBroadcasts.insert') === 1
    && countCalls('liveStreams.insert') === 1
    && countCalls('liveBroadcasts.bind') === 1, JSON.stringify(prepared.run));
  check('ingestion address is rtmps, key returned server-side only',
    prepared.ingestion.address === 'rtmps://a.rtmps.youtube.com/live2'
    && prepared.ingestion.key === INGEST_SECRET);
  const runRow = db.prepare('SELECT * FROM youtube_live_runs WHERE id=?').get(prepared.run.id);
  check('ingestion key stored encrypted, not plaintext',
    runRow.ingestion_key_enc !== INGEST_SECRET
    && decryptSecret(runRow.ingestion_key_enc) === INGEST_SECRET);
  check('broadcast insert carries title/description/schedule/privacy',
    FakeOAuth2.lastBroadcastInsert.requestBody.snippet.title === 'Judul Satu'
    && FakeOAuth2.lastBroadcastInsert.requestBody.snippet.scheduledStartTime === sch1.start_at
    && FakeOAuth2.lastBroadcastInsert.requestBody.status.privacyStatus === 'unlisted');
  check('videos.update carries tags/category/AI declaration',
    FakeOAuth2.lastVideoUpdate.requestBody.snippet.categoryId === '10'
    && FakeOAuth2.lastVideoUpdate.requestBody.snippet.tags.join(',') === 'tag1,tag2'
    && FakeOAuth2.lastVideoUpdate.requestBody.status.containsSyntheticMedia === true);
  check('thumbnails.set called with broadcast id',
    FakeOAuth2.lastThumbnailSet.videoId === prepared.run.broadcast_id
    && FakeOAuth2.lastThumbnailSet.mimeType === 'image/jpeg');
  check('cursor not advanced before live',
    db.prepare('SELECT rotation_title_cursor c FROM schedules WHERE id=?').get(sch1.id).c === 0);

  // idempotent prepare for same occurrence
  const again = await live.prepareRun({
    schedule: sch1, stream: streamRow1, occurrenceStart: sch1.start_at,
  });
  check('prepareRun idempotent per occurrence (no double event)',
    again.run.id === prepared.run.id && countCalls('liveBroadcasts.insert') === 1);

  // transition to live after ingestion active
  streamStatusQueue = ['inactive', 'active'];
  FakeOAuth2.transitions = [];
  await live.transitionToLive(prepared.run.id);
  check('transition testing -> live after ingestion active',
    FakeOAuth2.transitions.join(',') === 'testing,live', FakeOAuth2.transitions.join(','));
  check('run marked live + cursor advanced after success',
    db.prepare('SELECT status FROM youtube_live_runs WHERE id=?').get(prepared.run.id).status === 'live'
    && db.prepare('SELECT rotation_title_cursor c FROM schedules WHERE id=?').get(sch1.id).c === 1
    && db.prepare('SELECT rotation_last_title_item_id v FROM schedules WHERE id=?').get(sch1.id).v === titleItemIds[0]);

  // complete
  FakeOAuth2.transitions = [];
  await live.completeRun(prepared.run.id);
  check('completeRun transitions live broadcast to complete',
    FakeOAuth2.transitions.includes('complete')
    && db.prepare('SELECT status FROM youtube_live_runs WHERE id=?').get(prepared.run.id).status === 'complete');
  await live.completeRun(prepared.run.id);
  check('completeRun idempotent', FakeOAuth2.transitions.filter((t) => t === 'complete').length === 1);

  // manual path uses same service
  calls.length = 0;
  const prepManual = await live.prepareRun({
    schedule: schManual, stream: streamRow1, occurrenceStart: schManual.start_at,
  });
  check('manual metadata event via same service',
    FakeOAuth2.lastBroadcastInsert.requestBody.snippet.title === 'Judul Manual X'
    && countCalls('thumbnails.set') === 0
    && FakeOAuth2.lastVideoUpdate.requestBody.status.containsSyntheticMedia === false);
  await live.completeRun(prepManual.run.id);
  check('never-live broadcast cleaned up (delete), recorded',
    broadcastState.get(prepManual.run.broadcast_id) === 'deleted'
    && ['deleted', 'complete'].includes(
      db.prepare('SELECT status FROM youtube_live_runs WHERE id=?').get(prepManual.run.id).status));

  // ---------- failures: quota / transient / timeout ----------
  console.log('[failures]');
  const schFail = seedSchedule(seedStream('Sesi Gagal', 'K4'));
  failNext('liveBroadcasts.insert', apiError(403, 'quotaExceeded', 'quota habis'));
  const beforeQuota = countCalls('liveBroadcasts.insert');
  let err = null;
  try {
    await live.prepareRun({ schedule: schFail, stream: streamRow1, occurrenceStart: schFail.start_at });
  } catch (e) { err = e; }
  check('quota error mapped clearly, not retried',
    !!err && /kuota/i.test(err.message)
    && countCalls('liveBroadcasts.insert') === beforeQuota + 1, err && err.message);
  check('failed run recorded, cursor not advanced',
    db.prepare("SELECT COUNT(*) c FROM youtube_live_runs WHERE schedule_id=? AND status='failed'").get(schFail.id).c >= 1
    && db.prepare('SELECT rotation_title_cursor c FROM schedules WHERE id=?').get(schFail.id).c === 0);
  check('ingestion secret not in error message',
    !(err && err.message.includes(INGEST_SECRET)));

  const schRetry = seedSchedule(seedStream('Sesi Retry', 'K5'));
  failNext('liveBroadcasts.insert', apiError(503, 'backendError', 'backend error'), 2);
  const prepRetry = await live.prepareRun({
    schedule: schRetry, stream: streamRow1, occurrenceStart: schRetry.start_at,
  });
  check('transient 503 retried bounded then succeeds', !!prepRetry.run.broadcast_id);
  await live.completeRun(prepRetry.run.id);

  const schTimeout = seedSchedule(seedStream('Sesi Timeout', 'K6'));
  hangMethod = 'liveBroadcasts.insert';
  err = null;
  try {
    await live.prepareRun({ schedule: schTimeout, stream: streamRow1, occurrenceStart: schTimeout.start_at });
  } catch (e) { err = e; } finally { hangMethod = null; }
  check('API call timeout bounded + clear error', !!err && /timeout/i.test(err.message),
    err && err.message);

  // thumbnail failure cleans up broadcast, cursor stays
  const schThumbFail = seedSchedule(seedStream('Sesi Thumb Gagal', 'K7'));
  failNext('thumbnails.set', apiError(400, 'invalidThumbnail', 'thumbnail ditolak'));
  err = null;
  try {
    await live.prepareRun({ schedule: schThumbFail, stream: streamRow1, occurrenceStart: schThumbFail.start_at });
  } catch (e) { err = e; }
  const failedRun = db.prepare(
    'SELECT * FROM youtube_live_runs WHERE schedule_id=? ORDER BY id DESC').get(schThumbFail.id);
  check('thumbnail failure fails event + cleans broadcast + cursor stays',
    !!err && failedRun.status === 'failed'
    && broadcastState.get(failedRun.broadcast_id) === 'deleted'
    && db.prepare('SELECT rotation_title_cursor c FROM schedules WHERE id=?').get(schThumbFail.id).c === 0);

  // ---------- scheduler integration ----------
  console.log('[scheduler]');
  const scheduler = require('../src/scheduler');
  const startedWith = [];
  const runningStreams = new Set();
  const fakeSm = {
    isRunning: (id) => runningStreams.has(id),
    startStream: (stream, videoPath, audioPath, opts) => {
      startedWith.push({ stream, opts });
      runningStreams.add(stream.id);
    },
    stopStream: (id) => { runningStreams.delete(id); return true; },
  };
  const now = new Date('2026-12-20T12:00:00.000Z');
  const schDue = seedSchedule(seedStream('Sesi Due', 'MANUAL-DUE'), {
    start_at: '2026-12-20T11:59:00.000Z', stop_at: '2026-12-20T13:00:00.000Z',
  });
  streamStatusQueue = ['active'];
  calls.length = 0;
  scheduler.tick(db, fakeSm, 'Asia/Jakarta', now);
  await scheduler._whenEventIdle();
  check('scheduler creates event then starts RTMP to ingestion (not manual key)',
    startedWith.length === 1
    && startedWith[0].opts && startedWith[0].opts.rtmpOverride
    && startedWith[0].opts.rtmpOverride.key === INGEST_SECRET
    && startedWith[0].opts.rtmpOverride.url === 'rtmps://a.rtmps.youtube.com/live2',
    JSON.stringify(startedWith.map((s) => s.opts)));
  check('scheduler schedule started + run live',
    db.prepare('SELECT status FROM schedules WHERE id=?').get(schDue.id).status === 'started'
    && db.prepare('SELECT status FROM youtube_live_runs WHERE schedule_id=?').get(schDue.id).status === 'live');
  // second tick must not double-create
  const insertsBefore = countCalls('liveBroadcasts.insert');
  scheduler.tick(db, fakeSm, 'Asia/Jakarta', now);
  await scheduler._whenEventIdle();
  check('second tick no double event', countCalls('liveBroadcasts.insert') === insertsBefore);

  // event failure: RTMP never starts, no manual fallback
  const schDueFail = seedSchedule(seedStream('Sesi Due Gagal', 'MANUAL-FAIL'), {
    start_at: '2026-12-20T11:59:30.000Z', stop_at: '2026-12-20T13:00:00.000Z',
  });
  failNext('liveBroadcasts.insert', apiError(403, 'quotaExceeded', 'quota habis'));
  const startsBefore = startedWith.length;
  scheduler.tick(db, fakeSm, 'Asia/Jakarta', now);
  await scheduler._whenEventIdle();
  const failSch = db.prepare('SELECT * FROM schedules WHERE id=?').get(schDueFail.id);
  check('event failure: schedule error, RTMP not started, no manual fallback',
    failSch.status === 'error' && /kuota/i.test(failSch.last_error || '')
    && startedWith.length === startsBefore, JSON.stringify(failSch));

  // stop time completes broadcast
  FakeOAuth2.transitions = [];
  scheduler.tick(db, fakeSm, 'Asia/Jakarta', new Date('2026-12-20T13:00:01.000Z'));
  await scheduler._whenEventIdle();
  check('timed stop completes broadcast + schedule done',
    FakeOAuth2.transitions.includes('complete')
    && db.prepare('SELECT status FROM youtube_live_runs WHERE schedule_id=?').get(schDue.id).status === 'complete'
    && db.prepare('SELECT status FROM schedules WHERE id=?').get(schDue.id).status === 'done');

  // reconcile: live run left by restart is completed, not duplicated
  const schOrphan = seedSchedule(seedStream('Sesi Orphan', 'K8'), {
    start_at: '2026-12-20T10:00:00.000Z', stop_at: '2026-12-20T11:00:00.000Z',
    status: 'started',
  });
  const prepOrphan = await live.prepareRun({
    schedule: schOrphan, stream: streamRow1, occurrenceStart: schOrphan.start_at,
  });
  streamStatusQueue = ['active'];
  await live.transitionToLive(prepOrphan.run.id);
  const insertsOrphan = countCalls('liveBroadcasts.insert');
  await live.reconcileOnBoot();
  check('reconcile completes orphaned live broadcast, creates none',
    db.prepare('SELECT status FROM youtube_live_runs WHERE id=?').get(prepOrphan.run.id).status === 'complete'
    && countCalls('liveBroadcasts.insert') === insertsOrphan);

  // cleanup schedules so app boot tick does not fire them
  db.prepare("UPDATE schedules SET status='done', paused=1 WHERE status IN ('pending','started','error')").run();

  // ---------- HTTP routes + UI ----------
  console.log('[http]');
  const port = await freePort();
  process.env.PORT = String(port);
  process.env.NODE_ENV = 'test';
  const base = 'http://127.0.0.1:' + port;
  require(path.join(ROOT, 'app.js'));
  await sleep(300);
  let csrfToken = '';
  const cookiesOf = (r) => r.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  const form = (pairs) => new URLSearchParams(pairs).toString();
  const loginPage = await fetch(base + '/login', { redirect: 'manual' });
  const loginHtml = await loginPage.text();
  csrfToken = (/name="_csrf" value="([^"]+)"/.exec(loginHtml) || [])[1] || '';
  const anon = cookiesOf(loginPage);
  const loginRes = await fetch(base + '/login', {
    method: 'POST', redirect: 'manual',
    headers: { cookie: anon, 'content-type': 'application/x-www-form-urlencoded' },
    body: form([['username', 'tester'], ['password', 'secret123'], ['_csrf', csrfToken]]),
  });
  await loginRes.text();
  const cookie = cookiesOf(loginRes) || anon;
  const home = await fetch(base + '/', { headers: { cookie }, redirect: 'manual' });
  csrfToken = (/name="csrf-token" content="([^"]+)"/.exec(await home.text()) || [])[1] || csrfToken;
  const get = async (p) => {
    const r = await fetch(base + p, { headers: { cookie }, redirect: 'manual' });
    return { status: r.status, text: await r.text() };
  };
  const post = async (p, pairs) => {
    const r = await fetch(base + p, {
      method: 'POST', redirect: 'manual',
      headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: form([...pairs, ['_csrf', csrfToken]]),
    });
    await r.text();
    return { status: r.status, location: decodeURIComponent(r.headers.get('location') || '') };
  };

  const page = await get('/schedules');
  check('schedules UI: event checkbox enabled (no Belum Tersedia on it)',
    /id="sch-check-yt-event"[^>]*>/.test(page.text)
    && !/id="sch-check-yt-event"[^>]*disabled/.test(page.text));
  check('schedules UI: channel select with explicit account ids',
    page.text.includes('name="youtube_account_id"')
    && page.text.includes('value="' + accLive + '"'));
  check('schedules UI: old-scope channel marked perlu tautkan ulang',
    /tautkan ulang/i.test(page.text));
  check('schedules UI: pola cepat still Belum Tersedia + disabled',
    /id="sch-pola-1v1a"[^>]*disabled/.test(page.text) && page.text.includes('Belum Tersedia'));
  check('ingestion secret never in schedules page', !page.text.includes(INGEST_SECRET));

  const basePairs = [
    ['name', 'HTTP Rotasi'], ['video_id', String(V)], ['platform', 'youtube'],
    ['schedule_type', 'daily'], ['daily_time_start', '23:59'], ['daily_time_stop', '23:59'],
    ['mode_duration', 'fixed'], ['schedule_tz', 'Asia/Jakarta'],
  ];
  // >1 channel, no explicit choice -> rejected, nothing stored
  let before = db.prepare('SELECT COUNT(*) c FROM schedules').get().c;
  let r = await post('/schedules', [...basePairs,
    ['auto_youtube_event', '1'], ['use_asset_rotation', '1'],
    ['rotation_title_playlist_id', String(titleGroup)],
    ['rotation_thumbnail_playlist_id', String(thumbGroup)],
    ['asset_rotation_mode', 'sequential'], ['privacy', 'public'],
    ['youtube_category', 'Music'], ['is_ai_content', '1']]);
  check('create >1 channel without explicit channel rejected',
    /error=/.test(r.location) && /channel/i.test(r.location)
    && db.prepare('SELECT COUNT(*) c FROM schedules').get().c === before, r.location);
  // old scope channel -> relink message
  r = await post('/schedules', [...basePairs,
    ['auto_youtube_event', '1'], ['youtube_account_id', String(accOld)],
    ['use_asset_rotation', '1'],
    ['rotation_title_playlist_id', String(titleGroup)],
    ['rotation_thumbnail_playlist_id', String(thumbGroup)],
    ['privacy', 'public'], ['youtube_category', 'Music'], ['is_ai_content', '1']]);
  check('create with old-scope channel rejected with relink message',
    /tautkan ulang|hubungkan ulang/i.test(r.location)
    && db.prepare('SELECT COUNT(*) c FROM schedules').get().c === before, r.location);
  // empty group -> rejected
  r = await post('/schedules', [...basePairs,
    ['auto_youtube_event', '1'], ['youtube_account_id', String(accLive)],
    ['use_asset_rotation', '1'],
    ['rotation_title_playlist_id', String(emptyTitleGroup)],
    ['rotation_thumbnail_playlist_id', String(thumbGroup)],
    ['privacy', 'public'], ['youtube_category', 'Music'], ['is_ai_content', '1']]);
  check('create with empty title group rejected',
    /error=/.test(r.location)
    && db.prepare('SELECT COUNT(*) c FROM schedules').get().c === before, r.location);
  // good rotation create, no manual stream key needed
  r = await post('/schedules', [...basePairs,
    ['auto_youtube_event', '1'], ['youtube_account_id', String(accLive)],
    ['use_asset_rotation', '1'],
    ['rotation_title_playlist_id', String(titleGroup)],
    ['rotation_thumbnail_playlist_id', String(thumbGroup)],
    ['asset_rotation_mode', 'random'], ['default_description', 'DD'],
    ['default_tags', 'dt'], ['privacy', 'unlisted'],
    ['youtube_category', 'Gaming'], ['is_ai_content', '0']]);
  const created = db.prepare(
    "SELECT sc.* FROM schedules sc JOIN streams st ON st.id=sc.stream_id WHERE st.name='HTTP Rotasi'").get();
  check('create rotation schedule stored explicitly, no manual key needed',
    /notice=/.test(r.location) && !!created
    && created.auto_youtube_event === 1 && created.use_asset_rotation === 1
    && created.youtube_account_id === accLive
    && created.rotation_title_playlist_id === titleGroup
    && created.asset_rotation_mode === 'random'
    && created.youtube_category === 'Gaming' && created.privacy === 'unlisted'
    && created.is_ai_content === 0, r.location + ' ' + JSON.stringify(created));
  // manual metadata create
  r = await post('/schedules',
    [...basePairs.filter(([k]) => k !== 'name'), ['name', 'HTTP Manual'],
    ['auto_youtube_event', '1'], ['youtube_account_id', String(accLive)],
    ['youtube_title', 'Manual HTTP'], ['youtube_description', 'DM'],
    ['youtube_tags', 'x,y'], ['privacy', 'private'],
    ['youtube_category', 'Music'], ['is_ai_content', '1']]);
  const createdManual = db.prepare(
    "SELECT sc.* FROM schedules sc JOIN streams st ON st.id=sc.stream_id WHERE st.name='HTTP Manual'").get();
  check('create manual metadata schedule stored',
    /notice=/.test(r.location) && !!createdManual
    && createdManual.use_asset_rotation === 0
    && createdManual.youtube_title === 'Manual HTTP',
    r.location + ' ' + JSON.stringify(createdManual));
  // auto event on unrelated endpoint still rejected (not swallowed)
  r = await post('/streams', [['name', 'Junk'], ['video_id', String(V)],
    ['platform', 'youtube'], ['stream_key', 'abc'], ['auto_youtube_event', '1']]);
  check('auto_youtube_event=1 on stream create rejected, not swallowed',
    /error=/.test(r.location), r.location);

  for (const f of thumbFiles) { try { fs.unlinkSync(f); } catch (_) {} }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  console.log(`\n${passed} passed, ${failed + 1} failed (crash)`);
  process.exit(1);
});
