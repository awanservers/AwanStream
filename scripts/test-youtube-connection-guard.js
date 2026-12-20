// Regression tests: penjaga koneksi YouTube (cek latar 6 jam).
//   node scripts/test-youtube-connection-guard.js
// No real YouTube account: googleapis stubbed via _setGoogleForTest,
// DB is a throw-away temp file pre-seeded with the OLD youtube_accounts
// schema (tanpa kolom connection_*) to prove the migration + backfill.
// Covers: valid, invalid_grant, invalid_client (kredensial berubah),
// jaringan gagal, kuota, 5xx (sesaat tidak menandai mati / tidak
// menghapus status mati), tidak ada channel, kredensial belum diset
// (diam, tanpa API/log), lonceng muncul/hilang, halaman YouTube badge
// dari sumber yang sama, timer unref + idempotent, anti tumpang
// tindih, dan status persisten dibaca proses lain dari file DB.

const os = require('os');
const fs = require('fs');
const path = require('path');
const Module = require('module');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'awanstream-yt-guard-'));
const TMP_DB = path.join(TMP_DIR, 'test.db');

process.env.SESSION_SECRET = 'test-secret-guard-0123456789abcdef';
process.env.YOUTUBE_CLIENT_ID = 'fake-client-id';
process.env.YOUTUBE_CLIENT_SECRET = 'fake-client-secret';
process.env.YOUTUBE_REDIRECT_URI = 'http://localhost/youtube/callback';

// DB lama: youtube_accounts tanpa kolom connection_* + dua baris
// (satu invalid, satu valid) untuk migrasi + backfill.
{
  const Real = require('better-sqlite3');
  const old = new Real(TMP_DB);
  old.exec(`CREATE TABLE youtube_accounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    channel_id TEXT, channel_title TEXT,
    access_token TEXT, refresh_token TEXT NOT NULL,
    token_type TEXT DEFAULT 'Bearer', scope TEXT, expiry_date INTEGER,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    thumbnail_url TEXT, subscriber_count INTEGER NOT NULL DEFAULT 0,
    video_count INTEGER NOT NULL DEFAULT 0,
    view_count INTEGER NOT NULL DEFAULT 0, custom_url TEXT,
    validation_state TEXT DEFAULT 'unknown',
    last_validated_at DATETIME, validation_error TEXT,
    hidden_subscriber_count INTEGER NOT NULL DEFAULT 0
  )`);
  old.prepare(`INSERT INTO youtube_accounts
    (channel_id, channel_title, access_token, refresh_token,
     validation_state, last_validated_at, validation_error)
    VALUES ('UC_OLD_DEAD', 'Channel Lama Mati', 'x', 'y',
            'invalid', '2026-12-19 10:00:00', 'invalid_grant: token revoked')`).run();
  old.prepare(`INSERT INTO youtube_accounts
    (channel_id, channel_title, access_token, refresh_token,
     validation_state, last_validated_at)
    VALUES ('UC_OLD_OK', 'Channel Lama Sehat', 'x', 'y',
            'valid', '2026-12-19 11:00:00')`).run();
  old.close();
}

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

// ---- fake googleapis: perilaku per refresh token bisa diganti ----
let apiCalls = 0;
let behavior = null; // function(refreshToken) -> channel | throw
let hangMs = 0;
class FakeOAuth2 {
  constructor() { this.creds = {}; }
  setCredentials(c) { this.creds = { ...this.creds, ...c }; }
  on() {}
  async revokeToken() {}
}
const fakeGoogle = {
  auth: { OAuth2: FakeOAuth2 },
  youtube: ({ auth }) => ({
    channels: {
      list: async () => {
        apiCalls++;
        if (hangMs) await sleep(hangMs);
        const ch = behavior(auth.creds.refresh_token);
        return { data: { items: ch ? [ch] : [] } };
      },
    },
  }),
};
function channel(id, title) {
  return {
    id,
    snippet: { title, customUrl: '@' + title.replace(/\s+/g, ''), thumbnails: {} },
    statistics: { hiddenSubscriberCount: false, subscriberCount: '10', videoCount: '2', viewCount: '100' },
  };
}
function apiErr(status, message) {
  const e = new Error(message);
  e.code = status;
  return e;
}

(async () => {
  const { db, ensureSchema } = require(path.join(ROOT, 'src', 'db'));
  ensureSchema();
  const manager = require(path.join(ROOT, 'src', 'youtubeManager'));
  const { encryptSecret } = require(path.join(ROOT, 'src', 'secretBox'));
  const notifications = require(path.join(ROOT, 'src', 'notifications'));
  manager._setGoogleForTest(fakeGoogle);

  // ---------- migrasi DB lama + backfill ----------
  console.log('[migrasi] kolom connection_* + backfill dari validation_state');
  const cols = db.prepare('PRAGMA table_info(youtube_accounts)').all().map((c) => c.name);
  check('kolom connection_state/checked_at/error ada',
    ['connection_state', 'connection_checked_at', 'connection_error']
      .every((c) => cols.includes(c)), cols.join(','));
  const oldDead = db.prepare(
    "SELECT * FROM youtube_accounts WHERE channel_id='UC_OLD_DEAD'").get();
  const oldOk = db.prepare(
    "SELECT * FROM youtube_accounts WHERE channel_id='UC_OLD_OK'").get();
  check('backfill: invalid lama -> dead + waktu cek + alasan generik',
    oldDead.connection_state === 'dead'
    && oldDead.connection_checked_at === '2026-12-19 10:00:00'
    && /tautkan ulang/.test(oldDead.connection_error || '')
    && !(oldDead.connection_error || '').includes('invalid_grant'),
    JSON.stringify(oldDead));
  check('backfill: valid lama -> ok tanpa alasan',
    oldOk.connection_state === 'ok' && oldOk.connection_error === null
    && oldOk.connection_checked_at === '2026-12-19 11:00:00');
  let notif = notifications.getNotifications();
  check('lonceng langsung memuat channel mati lama (badge+item)',
    notif.badge >= 1
    && notif.items.some((i) => i.title.includes('Channel Lama Mati')
      && i.title.includes('perlu tautkan ulang') && i.href === '/youtube'),
    JSON.stringify(notif));
  db.prepare('DELETE FROM youtube_accounts').run();
  notifications._resetCacheForTest();

  // ---------- tidak ada channel: diam ----------
  console.log('[diam] tidak ada channel / kredensial belum diset');
  const logs = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...a) => logs.push(a.join(' '));
  console.error = (...a) => logs.push(a.join(' '));
  apiCalls = 0;
  const noChan = await manager.checkConnectionsNow();
  console.log = origLog; console.error = origErr;
  check('tidak ada channel: tanpa API call, tanpa log',
    noChan.checked === 0 && apiCalls === 0 && logs.length === 0,
    JSON.stringify({ noChan, apiCalls, logs }));

  function seed(channelId, title, refresh) {
    const info = db.prepare(`INSERT INTO youtube_accounts
      (channel_id, channel_title, access_token, refresh_token, scope,
       validation_state, last_validated_at)
      VALUES (?, ?, ?, ?, ?, 'unknown', NULL)`)
      .run(channelId, title, encryptSecret('access-' + refresh),
        encryptSecret(refresh), manager.SCOPES.join(' '));
    return Number(info.lastInsertRowid);
  }
  const accA = seed('UC_A', 'Channel A', 'refresh-A');
  const rowA = () => db.prepare('SELECT * FROM youtube_accounts WHERE id=?').get(accA);
  const bellHasA = () => notifications.getNotifications().items
    .some((i) => i.title.includes('Channel A') && i.title.includes('perlu tautkan ulang'));

  // Kredensial belum diset: diam walau ada channel.
  const savedCreds = {
    id: process.env.YOUTUBE_CLIENT_ID,
    secret: process.env.YOUTUBE_CLIENT_SECRET,
    redirect: process.env.YOUTUBE_REDIRECT_URI,
  };
  delete process.env.YOUTUBE_CLIENT_ID;
  delete process.env.YOUTUBE_CLIENT_SECRET;
  delete process.env.YOUTUBE_REDIRECT_URI;
  logs.length = 0;
  console.log = (...a) => logs.push(a.join(' '));
  console.error = (...a) => logs.push(a.join(' '));
  apiCalls = 0;
  behavior = () => { throw apiErr(401, 'invalid_grant: token revoked'); };
  const noCreds = await manager.checkConnectionsNow();
  console.log = origLog; console.error = origErr;
  process.env.YOUTUBE_CLIENT_ID = savedCreds.id;
  process.env.YOUTUBE_CLIENT_SECRET = savedCreds.secret;
  process.env.YOUTUBE_REDIRECT_URI = savedCreds.redirect;
  check('kredensial belum diset: tanpa API call, tanpa log, tanpa tanda mati',
    noCreds.checked === 0 && apiCalls === 0 && logs.length === 0
    && rowA().connection_state === null && !bellHasA(),
    JSON.stringify({ noCreds, apiCalls, logs, state: rowA().connection_state }));

  // ---------- valid ----------
  console.log('[valid] cek latar menandai ok, tanpa alarm');
  behavior = () => channel('UC_A', 'Channel A');
  apiCalls = 0;
  const rValid = await manager.checkConnectionsNow();
  check('valid: 1 API call, connection_state=ok, checked_at terisi, error kosong',
    rValid.checked === 1 && apiCalls === 1
    && rowA().connection_state === 'ok' && !!rowA().connection_checked_at
    && rowA().connection_error === null && rowA().validation_state === 'valid',
    JSON.stringify(rowA()));
  check('valid: lonceng bersih', !bellHasA()
    && notifications.getNotifications().badge === 0);
  check('getAccounts mengekspos status koneksi (sumber halaman YouTube)',
    manager.getAccounts().find((a) => Number(a.id) === accA).connection_state === 'ok');

  // ---------- gangguan sesaat dari ok: tidak menandai mati ----------
  console.log('[sesaat] jaringan/kuota/5xx dari ok tidak alarm');
  const transientCases = [
    ['jaringan gagal', () => { const e = new Error('fetch failed'); e.code = 'ECONNRESET'; throw e; }],
    ['kuota', () => { throw apiErr(403, 'quotaExceeded: quota habis'); }],
    ['5xx', () => { throw apiErr(503, 'backendError: backend error'); }],
    ['429 rate limit', () => { throw apiErr(429, 'rateLimitExceeded'); }],
  ];
  for (const [label, fn] of transientCases) {
    behavior = fn;
    db.prepare("UPDATE youtube_accounts SET connection_checked_at='2020-01-01 00:00:00' WHERE id=?").run(accA);
    await manager.checkConnectionsNow();
    check(label + ': tetap ok, tanpa alarm, waktu cek diperbarui',
      rowA().connection_state === 'ok' && !bellHasA()
      && rowA().connection_checked_at !== '2020-01-01 00:00:00'
      && rowA().validation_state === 'unknown',
      JSON.stringify(rowA()));
  }

  // ---------- invalid_grant: mati + lonceng ----------
  console.log('[mati] invalid_grant -> dead + lonceng muncul');
  behavior = () => { throw apiErr(400, 'invalid_grant: Token has been expired or revoked.'); };
  await manager.checkConnectionsNow();
  check('invalid_grant: connection_state=dead, alasan ringkas tanpa secret',
    rowA().connection_state === 'dead'
    && /dicabut atau kedaluwarsa/.test(rowA().connection_error || '')
    && !(rowA().connection_error || '').includes('refresh-A')
    && rowA().validation_state === 'invalid',
    JSON.stringify(rowA()));
  notif = notifications.getNotifications();
  check('lonceng muncul: item perlu tautkan ulang + badge',
    bellHasA() && notif.badge >= 1, JSON.stringify(notif));
  const accDeadView = manager.getAccounts().find((a) => Number(a.id) === accA);
  check('halaman YouTube sumber sama: dead + tidak verified',
    accDeadView.connection_state === 'dead' && accDeadView.verified === false
    && manager.getStatus().connected === false);

  // Halaman YouTube render badge dari connection_state.
  const ejs = require('ejs');
  const html = await ejs.renderFile(path.join(ROOT, 'views', 'youtube.ejs'), {
    title: 'YouTube API', activeNav: 'youtube', activePath: 'youtube',
    pageTitle: 'YouTube API', error: null, notice: null,
    configured: true, status: manager.getStatus(),
    accounts: manager.getAccounts(), templates: [],
    credentials: manager.getCredentialsStatus(),
    defaultRedirectUri: 'http://localhost/youtube/callback',
    user: { username: 'admin' }, notifications: notif,
    formatTime: (v) => String(v || ''), csrfField: '',
  });
  check('render halaman YouTube: badge PERLU TAUTKAN ULANG + alasan',
    html.includes('PERLU TAUTKAN ULANG')
    && html.includes('Token dicabut atau kedaluwarsa'));

  // ---------- gangguan sesaat dari dead: status mati dipertahankan ----------
  console.log('[sesaat dari mati] alarm tidak hilang karena jaringan/kuota/5xx');
  for (const [label, fn] of transientCases) {
    behavior = fn;
    await manager.checkConnectionsNow();
    check(label + ' sesudah mati: tetap dead, lonceng tetap ada',
      rowA().connection_state === 'dead' && bellHasA()
      && /dicabut atau kedaluwarsa/.test(rowA().connection_error || ''),
      JSON.stringify(rowA()));
  }

  // ---------- valid lagi: lonceng hilang ----------
  console.log('[pulih] valid lagi -> ok, lonceng hilang');
  behavior = () => channel('UC_A', 'Channel A');
  await manager.checkConnectionsNow();
  check('valid lagi: ok, alasan bersih, lonceng hilang, badge 0',
    rowA().connection_state === 'ok' && rowA().connection_error === null
    && !bellHasA() && notifications.getNotifications().badge === 0);

  // ---------- invalid_client: kredensial berubah = mati ----------
  console.log('[mati] invalid_client (kredensial berubah) -> dead');
  behavior = () => { throw apiErr(401, 'invalid_client: The OAuth client was not found.'); };
  await manager.checkConnectionsNow();
  check('invalid_client: dead dengan alasan kredensial, lonceng muncul',
    rowA().connection_state === 'dead'
    && /Kredensial OAuth berubah/.test(rowA().connection_error || '')
    && bellHasA(),
    JSON.stringify(rowA()));

  // ---------- persisten sesudah restart (file DB, proses lain) ----------
  console.log('[persisten] status mati dibaca proses baru dari file DB');
  const childOut = execFileSync(process.execPath, ['-e',
    'const D=require(' + JSON.stringify(path.join(ROOT, 'node_modules', 'better-sqlite3')) + ');'
    + 'const db=new D(process.argv[1],{readonly:true});'
    + 'const r=db.prepare("SELECT connection_state,connection_checked_at,connection_error FROM youtube_accounts WHERE channel_id=?").get("UC_A");'
    + 'console.log(JSON.stringify(r));',
    TMP_DB], { encoding: 'utf8' });
  const persisted = JSON.parse(childOut.trim());
  check('proses lain membaca dead + waktu cek + alasan dari file DB',
    persisted.connection_state === 'dead'
    && !!persisted.connection_checked_at
    && /Kredensial OAuth/.test(persisted.connection_error || ''),
    childOut);

  // ---------- anti tumpang tindih ----------
  console.log('[overlap] siklus bersamaan dilewati');
  behavior = () => channel('UC_A', 'Channel A');
  hangMs = 120;
  const first = manager.checkConnectionsNow();
  const second = await manager.checkConnectionsNow();
  await first;
  hangMs = 0;
  check('siklus kedua saat pertama jalan: skipped',
    second.skipped === true && rowA().connection_state === 'ok');

  // ---------- timer: jeda boot, interval, unref, idempotent ----------
  console.log('[timer] startConnectionGuard unref + jalan berkala');
  check('konstanta interval 6 jam, jeda boot 60 detik',
    manager.CONNECTION_GUARD_INTERVAL_MS === 6 * 60 * 60 * 1000
    && manager.CONNECTION_GUARD_BOOT_DELAY_MS === 60 * 1000);
  apiCalls = 0;
  const handle = manager.startConnectionGuard({ initialDelayMs: 20, intervalMs: 60 });
  const handle2 = manager.startConnectionGuard({ initialDelayMs: 20, intervalMs: 60 });
  check('start idempotent (handle sama)', handle === handle2);
  check('kedua timer unref (tidak menahan proses keluar)',
    handle.initialTimer.hasRef() === false
    && handle.intervalTimer.hasRef() === false);
  await sleep(220);
  manager.stopConnectionGuard();
  const callsAfterStop = apiCalls;
  await sleep(150);
  check('timer menjalankan cek berkala lalu berhenti sesudah stop',
    callsAfterStop >= 2 && apiCalls === callsAfterStop,
    'calls=' + apiCalls + ' afterStop=' + callsAfterStop);

  manager._setGoogleForTest(null);
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error('TEST CRASH:', err && err.stack || err);
  process.exit(1);
});
