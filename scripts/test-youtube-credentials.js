// Regression tests: form kredensial OAuth YouTube di panel.
//   node scripts/test-youtube-credentials.js
// No real Google account / network: googleapis is stubbed, HTTP part
// boots the real app against a throw-away temp DB.
// Covers: simpan terenkripsi (DB bukan plaintext, dekripsi benar),
// secret tidak muncul di HTML/log/audit, validasi ditolak, fallback
// .env, panel menang atas .env, hapus kembali ke fallback, connect
// flow memakai client id panel, perubahan berlaku tanpa restart.

const os = require('os');
const fs = require('fs');
const path = require('path');
const net = require('net');
const Module = require('module');

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'awanstream-yt-cred-'));
const TMP_DB = path.join(TMP_DIR, 'test.db');

process.env.SESSION_SECRET = 'test-session-secret-youtube-credentials';
delete process.env.YOUTUBE_CLIENT_ID;
delete process.env.YOUTUBE_CLIENT_SECRET;
delete process.env.YOUTUBE_REDIRECT_URI;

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

// Capture every console line (audit + morgan + app logs) so the
// suite can prove the secret never lands in a log.
const capturedLogs = [];
for (const level of ['log', 'error', 'warn', 'info']) {
  console[level] = (...args) => {
    capturedLogs.push(args.map((a) => String(a)).join(' '));
  };
}

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  if (cond) { passed++; process.stdout.write('  PASS  ' + name + '\n'); }
  else {
    failed++;
    process.stdout.write('  FAIL  ' + name + (detail ? '  -> ' + detail : '') + '\n');
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Distinctive fake values (never real credentials).
const ENV_ID = '100000-envclient.apps.googleusercontent.com';
const ENV_SECRET = 'GOCSPX-env-secret-value-0001';
const PANEL_ID = '200000-panelclient.apps.googleusercontent.com';
const PANEL_SECRET = 'GOCSPX-panel-secret-value-0002';
const PANEL_ID_2 = '300000-panelclient2.apps.googleusercontent.com';
const PANEL_SECRET_2 = 'GOCSPX-panel-secret-value-0003';
const ALL_SECRETS = [ENV_SECRET, PANEL_SECRET, PANEL_SECRET_2];

// ---------------- fake googleapis ----------------
const oauthInstances = [];
const tokensByCode = {};
const channelByRefresh = {};
class FakeOAuth2 {
  constructor(clientId, clientSecret, redirectUri) {
    this.clientId = clientId;
    this.clientSecret = clientSecret;
    this.redirectUri = redirectUri;
    this.creds = {};
    oauthInstances.push(this);
  }
  setCredentials(c) { this.creds = { ...this.creds, ...c }; }
  on() {}
  generateAuthUrl(opts) {
    return 'https://example.invalid/auth?client_id=' + encodeURIComponent(this.clientId)
      + '&redirect_uri=' + encodeURIComponent(this.redirectUri)
      + '&state=' + encodeURIComponent(opts.state || '');
  }
  async getToken(code) { return { tokens: tokensByCode[code] }; }
  async getAccessToken() { return { token: 'access-for-' + this.creds.refresh_token }; }
  async revokeToken() {}
}
const fakeGoogle = {
  auth: { OAuth2: FakeOAuth2 },
  youtube: ({ auth }) => ({
    channels: {
      list: async () => {
        const ch = channelByRefresh[auth.creds.refresh_token];
        return { data: { items: ch ? [ch] : [] } };
      },
    },
  }),
};
const lastOAuth = () => oauthInstances[oauthInstances.length - 1];

async function main() {
  const { ensureSchema, db } = require('../src/db');
  ensureSchema();
  const { decryptSecret, isEncrypted } = require('../src/secretBox');
  const credentials = require('../src/youtubeCredentials');
  const manager = require('../src/youtubeManager');
  manager._setGoogleForTest(fakeGoogle);
  const keys = credentials._keys;
  const rawSetting = (key) => {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
    return row ? row.value : null;
  };

  // ---------- belum diset ----------
  process.stdout.write('[status] belum diset / fallback .env\n');
  check('tanpa panel & .env: status belum diset',
    credentials.getCredentialsStatus().source === null
    && manager.isConfigured() === false);
  let threwUnset = false;
  try { manager.getAuthUrl('state-x'); } catch (_) { threwUnset = true; }
  check('connect tanpa kredensial ditolak jelas', threwUnset);

  process.env.YOUTUBE_CLIENT_ID = ENV_ID;
  process.env.YOUTUBE_CLIENT_SECRET = ENV_SECRET;
  process.env.YOUTUBE_REDIRECT_URI = 'https://env.example/youtube/callback';
  const envStatus = credentials.getCredentialsStatus();
  check('fallback .env terbaca sebagai sumber env',
    envStatus.source === 'env' && envStatus.configured === true
    && envStatus.redirectUri === 'https://env.example/youtube/callback');
  check('status .env: client id tersamar, bukan utuh',
    !!envStatus.clientIdMasked && !envStatus.clientIdMasked.includes('envclient')
    && envStatus.clientIdMasked.endsWith('.apps.googleusercontent.com'));
  const envAuthUrl = manager.getAuthUrl('state-env');
  check('connect memakai client id .env saat panel kosong',
    envAuthUrl.includes(encodeURIComponent(ENV_ID))
    && lastOAuth().clientSecret === ENV_SECRET);

  // ---------- simpan panel: terenkripsi, menang atas .env ----------
  process.stdout.write('[simpan] panel terenkripsi + menang atas .env\n');
  manager.savePanelCredentials({
    clientId: '  ' + PANEL_ID + '  ',
    clientSecret: PANEL_SECRET,
    redirectUri: 'https://panel.example/youtube/callback',
  });
  const rawSecret = rawSetting(keys.KEY_CLIENT_SECRET);
  check('secret di DB terenkripsi, bukan plaintext',
    isEncrypted(rawSecret) && !String(rawSecret).includes(PANEL_SECRET));
  check('dekripsi secret DB kembali persis',
    decryptSecret(rawSecret) === PANEL_SECRET);
  check('client id & redirect tersimpan (trim)',
    rawSetting(keys.KEY_CLIENT_ID) === PANEL_ID
    && rawSetting(keys.KEY_REDIRECT_URI) === 'https://panel.example/youtube/callback');
  const panelStatus = credentials.getCredentialsStatus();
  check('status sumber panel, client id tersamar',
    panelStatus.source === 'panel' && panelStatus.panelSet === true
    && !panelStatus.clientIdMasked.includes('panelclient'));
  check('status tidak membawa secret dalam bentuk apa pun',
    !JSON.stringify(panelStatus).includes(PANEL_SECRET));
  const panelAuthUrl = manager.getAuthUrl('state-panel');
  check('connect memakai kredensial panel, bukan .env',
    panelAuthUrl.includes(encodeURIComponent(PANEL_ID))
    && lastOAuth().clientSecret === PANEL_SECRET
    && lastOAuth().redirectUri === 'https://panel.example/youtube/callback');

  // ---------- validasi ditolak ----------
  process.stdout.write('[validasi] input salah ditolak tanpa menggemakan secret\n');
  const badInputs = [
    ['client id format salah', {
      clientId: 'bukan-client-id', clientSecret: PANEL_SECRET_2,
      redirectUri: 'https://panel.example/youtube/callback',
    }],
    ['client id kosong', {
      clientId: ' ', clientSecret: PANEL_SECRET_2,
      redirectUri: 'https://panel.example/youtube/callback',
    }],
    ['secret kosong', {
      clientId: PANEL_ID_2, clientSecret: '   ',
      redirectUri: 'https://panel.example/youtube/callback',
    }],
    ['secret mengandung spasi', {
      clientId: PANEL_ID_2, clientSecret: 'ada spasi di tengah',
      redirectUri: 'https://panel.example/youtube/callback',
    }],
    ['secret terlalu panjang', {
      clientId: PANEL_ID_2, clientSecret: 'x'.repeat(513),
      redirectUri: 'https://panel.example/youtube/callback',
    }],
    ['redirect path salah', {
      clientId: PANEL_ID_2, clientSecret: PANEL_SECRET_2,
      redirectUri: 'https://panel.example/callback',
    }],
    ['redirect slash akhir', {
      clientId: PANEL_ID_2, clientSecret: PANEL_SECRET_2,
      redirectUri: 'https://panel.example/youtube/callback/',
    }],
    ['redirect skema ftp', {
      clientId: PANEL_ID_2, clientSecret: PANEL_SECRET_2,
      redirectUri: 'ftp://panel.example/youtube/callback',
    }],
    ['redirect berisi query', {
      clientId: PANEL_ID_2, clientSecret: PANEL_SECRET_2,
      redirectUri: 'https://panel.example/youtube/callback?x=1',
    }],
    ['redirect query kosong (?)', {
      clientId: PANEL_ID_2, clientSecret: PANEL_SECRET_2,
      redirectUri: 'https://panel.example/youtube/callback?',
    }],
    ['redirect segmen titik', {
      clientId: PANEL_ID_2, clientSecret: PANEL_SECRET_2,
      redirectUri: 'https://panel.example/youtube/./callback',
    }],
    ['redirect bukan URL', {
      clientId: PANEL_ID_2, clientSecret: PANEL_SECRET_2,
      redirectUri: 'panel.example/youtube/callback',
    }],
    ['field bukan teks (array)', {
      clientId: [PANEL_ID_2], clientSecret: PANEL_SECRET_2,
      redirectUri: 'https://panel.example/youtube/callback',
    }],
  ];
  for (const [name, input] of badInputs) {
    let err = null;
    try { manager.savePanelCredentials(input); } catch (e) { err = e; }
    check('ditolak: ' + name,
      !!err && !ALL_SECRETS.some((s) => err.message.includes(s)),
      err ? err.message : 'tidak throw');
  }
  check('kredensial tersimpan tidak berubah sesudah penolakan',
    rawSetting(keys.KEY_CLIENT_ID) === PANEL_ID
    && decryptSecret(rawSetting(keys.KEY_CLIENT_SECRET)) === PANEL_SECRET);

  // ---------- ganti tanpa restart + exchange/getAuthedClient ----------
  process.stdout.write('[tanpa restart] ganti kredensial langsung berlaku\n');
  manager.savePanelCredentials({
    clientId: PANEL_ID_2,
    clientSecret: PANEL_SECRET_2,
    redirectUri: 'https://panel2.example/youtube/callback',
  });
  const newAuthUrl = manager.getAuthUrl('state-panel-2');
  check('connect sesudah simpan ulang memakai nilai baru (proses sama)',
    newAuthUrl.includes(encodeURIComponent(PANEL_ID_2))
    && lastOAuth().clientSecret === PANEL_SECRET_2);

  tokensByCode['code-panel'] = {
    access_token: 'access-panel', refresh_token: 'refresh-panel',
    token_type: 'Bearer', scope: manager.SCOPES.join(' '),
    expiry_date: Date.now() + 3600000,
  };
  channelByRefresh['refresh-panel'] = {
    id: 'UC_PANEL', snippet: { title: 'Channel Panel', thumbnails: {} },
    statistics: { subscriberCount: '10', videoCount: '2', viewCount: '99' },
  };
  const exchanged = await manager.exchangeCodeAndStore('code-panel');
  check('callback exchange memakai kredensial panel',
    exchanged.channelId === 'UC_PANEL'
    && oauthInstances.some((o) => o.clientId === PANEL_ID_2
      && o.clientSecret === PANEL_SECRET_2
      && o.redirectUri === 'https://panel2.example/youtube/callback'));
  const authed = manager.getAuthedClient(exchanged.accountId);
  check('getAuthedClient memakai kredensial panel',
    !!authed && authed.clientId === PANEL_ID_2
    && authed.clientSecret === PANEL_SECRET_2);
  check('getAccessToken jalan dengan kredensial panel',
    (await manager.getAccessToken(exchanged.accountId)) === 'access-for-refresh-panel');

  // ---------- regresi mayor 1+2: enc: secret, simpan gagal, cache ----------
  process.stdout.write('[regresi] enc: ditolak, gagal simpan utuh, validasi basi\n');
  const freshStatus = manager.getStatus();
  check('channel segar valid: connected+configured+terverifikasi',
    freshStatus.connected === true && freshStatus.configured === true
    && freshStatus.accounts[0].verified === true);
  const ENC_SECRET = 'enc:v1:AAAA:BBBB:CCCC';
  let encErr = null;
  try {
    manager.savePanelCredentials({
      clientId: PANEL_ID, clientSecret: ENC_SECRET,
      redirectUri: 'https://panel.example/youtube/callback',
    });
  } catch (e) { encErr = e; }
  check('secret berprefix enc:v1: ditolak tanpa menggemakan nilai',
    !!encErr && !encErr.message.includes(ENC_SECRET)
    && !encErr.message.includes('AAAA'));
  check('kredensial lama tetap bekerja sesudah penolakan enc:',
    rawSetting(keys.KEY_CLIENT_ID) === PANEL_ID_2
    && decryptSecret(rawSetting(keys.KEY_CLIENT_SECRET)) === PANEL_SECRET_2
    && manager.getStatus().connected === true
    && manager.getStatus().accounts[0].verified === true);
  // Simpan yang gagal verifikasi (INSERT diabaikan trigger) harus
  // rollback: kredensial lama + cache validasi segar utuh.
  db.exec("CREATE TRIGGER yt_cred_ignore_insert BEFORE INSERT ON settings "
    + "BEGIN SELECT RAISE(IGNORE); END");
  let failErr = null;
  try {
    manager.savePanelCredentials({
      clientId: PANEL_ID, clientSecret: PANEL_SECRET,
      redirectUri: 'https://panel.example/youtube/callback',
    });
  } catch (e) { failErr = e; }
  db.exec('DROP TRIGGER yt_cred_ignore_insert');
  check('simpan gagal verifikasi throw jelas',
    !!failErr && !ALL_SECRETS.some((x) => failErr.message.includes(x)));
  check('simpan gagal tidak merusak kredensial lama (rollback)',
    rawSetting(keys.KEY_CLIENT_ID) === PANEL_ID_2
    && decryptSecret(rawSetting(keys.KEY_CLIENT_SECRET)) === PANEL_SECRET_2
    && manager.isConfigured() === true
    && manager.getStatus().connected === true
    && manager.getStatus().accounts[0].verified === true);
  // Ganti Client ID: validasi channel langsung basi.
  manager.savePanelCredentials({
    clientId: PANEL_ID, clientSecret: PANEL_SECRET,
    redirectUri: 'https://panel.example/youtube/callback',
  });
  const staleStatus = manager.getStatus();
  check('ganti Client ID: validasi basi, tidak connected/terverifikasi',
    staleStatus.connected === false && staleStatus.configured === true
    && staleStatus.accounts[0].verified === false
    && manager.validationIsStale(staleStatus.accounts[0]) === true);
  // Kembalikan kredensial panel2 untuk bagian HTTP di bawah.
  manager.savePanelCredentials({
    clientId: PANEL_ID_2, clientSecret: PANEL_SECRET_2,
    redirectUri: 'https://panel2.example/youtube/callback',
  });

  // ---------- HTTP: form, CSRF, auth, simpan/hapus lewat panel ----------
  process.stdout.write('[http] form panel + CSRF + login wajib\n');
  const bcrypt = require('bcryptjs');
  db.prepare('INSERT INTO users (username, password_hash) VALUES (?, ?)')
    .run('tester', bcrypt.hashSync('secret123', 4));
  const port = await new Promise((resolve) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)); });
  });
  process.env.PORT = String(port);
  require('../app');
  const base = 'http://127.0.0.1:' + port;
  await sleep(300);

  const unauth = await fetch(base + '/youtube', { redirect: 'manual' });
  check('halaman YouTube tanpa login ditolak (redirect login)',
    [302, 303].includes(unauth.status)
    && (unauth.headers.get('location') || '').includes('/login'),
    String(unauth.status));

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

  const pageResp = await fetch(base + '/youtube', { headers: { Cookie: cookie } });
  const html = await pageResp.text();
  csrf = (/name="_csrf" value="([^"]+)"/.exec(html) || [])[1] || csrf;
  check('form kredensial tampil (client id/secret password/redirect)',
    html.includes('action="/youtube/credentials"')
    && html.includes('name="client_id"')
    && html.includes('type="password"') && html.includes('name="client_secret"')
    && html.includes('name="redirect_uri"'));
  check('status panel + client id tersamar tampil',
    html.includes('Aktif dari panel') && html.includes('••••'));
  check('secret & client id utuh tidak ada di HTML',
    !ALL_SECRETS.some((s) => html.includes(s)) && !html.includes(PANEL_ID_2));
  check('redirect URI tersimpan terisi di form',
    html.includes('value="https://panel2.example/youtube/callback"'));
  check('peringatan tautkan ulang tampil (channel sudah terhubung)',
    html.includes('perlu dihubungkan ulang'));
  check('petunjuk .env lama sudah diganti form',
    !html.includes('OAuth credentials belum diset di file'));

  const noCsrf = await fetch(base + '/youtube/credentials', {
    method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookie },
    body: new URLSearchParams({
      client_id: PANEL_ID, client_secret: PANEL_SECRET,
      redirect_uri: 'https://panel.example/youtube/callback',
    }).toString(),
  });
  check('POST kredensial tanpa CSRF ditolak 403', noCsrf.status === 403,
    String(noCsrf.status));
  check('penolakan CSRF tidak mengubah kredensial',
    rawSetting(keys.KEY_CLIENT_ID) === PANEL_ID_2);

  const badPost = await fetch(base + '/youtube/credentials', {
    method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookie },
    body: new URLSearchParams({
      _csrf: csrf, client_id: 'salah-format', client_secret: PANEL_SECRET,
      redirect_uri: 'https://panel.example/youtube/callback',
    }).toString(),
  });
  const badLoc = decodeURIComponent(badPost.headers.get('location') || '');
  check('POST client id salah format ditolak dengan pesan jelas',
    badLoc.includes('error=') && badLoc.includes('Client ID'));
  check('pesan error tidak menggemakan secret',
    !ALL_SECRETS.some((s) => badLoc.includes(s)));

  const savePost = await fetch(base + '/youtube/credentials', {
    method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookie },
    body: new URLSearchParams({
      _csrf: csrf, client_id: PANEL_ID, client_secret: PANEL_SECRET,
      redirect_uri: base + '/youtube/callback',
    }).toString(),
  });
  const saveLoc = decodeURIComponent(savePost.headers.get('location') || '');
  check('POST simpan kredensial panel berhasil',
    saveLoc.includes('notice=') && rawSetting(keys.KEY_CLIENT_ID) === PANEL_ID
    && isEncrypted(rawSetting(keys.KEY_CLIENT_SECRET)));

  const connectResp = await fetch(base + '/youtube/connect', {
    headers: { Cookie: cookie }, redirect: 'manual',
  });
  const connectLoc = connectResp.headers.get('location') || '';
  check('Login dengan YouTube memakai client id panel sesudah disimpan',
    connectLoc.includes(encodeURIComponent(PANEL_ID))
    && lastOAuth().clientSecret === PANEL_SECRET);

  const page2 = await (await fetch(base + '/youtube', { headers: { Cookie: cookie } })).text();
  check('HTML sesudah simpan tetap tanpa secret/client id utuh',
    !ALL_SECRETS.some((s) => page2.includes(s)) && !page2.includes(PANEL_ID));

  // ---------- hapus: kembali ke .env, lalu belum diset ----------
  process.stdout.write('[hapus] kembali ke fallback .env / belum diset\n');
  const delPost = await fetch(base + '/youtube/credentials/delete', {
    method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookie },
    body: new URLSearchParams({ _csrf: csrf }).toString(),
  });
  const delLoc = decodeURIComponent(delPost.headers.get('location') || '');
  check('hapus kredensial panel: notice jujur fallback .env',
    delLoc.includes('.env') && rawSetting(keys.KEY_CLIENT_ID) === null
    && credentials.getCredentialsStatus().source === 'env');
  const connectEnv = await fetch(base + '/youtube/connect', {
    headers: { Cookie: cookie }, redirect: 'manual',
  });
  check('connect sesudah hapus memakai .env lagi',
    (connectEnv.headers.get('location') || '').includes(encodeURIComponent(ENV_ID)));
  const afterDelete = manager.getStatus();
  check('hapus kredensial panel: channel tidak lagi terverifikasi dari cache',
    afterDelete.connected === false
    && afterDelete.accounts[0].verified === false);

  delete process.env.YOUTUBE_CLIENT_ID;
  delete process.env.YOUTUBE_CLIENT_SECRET;
  delete process.env.YOUTUBE_REDIRECT_URI;
  check('panel kosong + .env kosong: belum diset',
    credentials.getCredentialsStatus().source === null
    && manager.isConfigured() === false);
  const unsetStatus = manager.getStatus();
  check('tanpa kredensial sama sekali: tidak connected/configured/terverifikasi',
    unsetStatus.connected === false && unsetStatus.configured === false
    && unsetStatus.accounts[0].verified === false);
  const page3 = await (await fetch(base + '/youtube', { headers: { Cookie: cookie } })).text();
  check('form tampil saat belum diset, redirect terisi dari origin panel',
    page3.includes('Belum diset')
    && page3.includes('value="' + base + '/youtube/callback"'));

  // Hapus total saat channel segar valid: status jujur seketika,
  // bukan connected dari cache TTL (mayor 2).
  manager.savePanelCredentials({
    clientId: PANEL_ID, clientSecret: PANEL_SECRET,
    redirectUri: 'https://panel.example/youtube/callback',
  });
  db.prepare("UPDATE youtube_accounts SET validation_state = 'valid', "
    + 'last_validated_at = CURRENT_TIMESTAMP').run();
  check('sebelum hapus total: channel segar valid connected',
    manager.getStatus().connected === true);
  manager.deletePanelCredentials();
  const deletedStatus = manager.getStatus();
  check('hapus kredensial total: tidak connected/configured/terverifikasi',
    manager.isConfigured() === false
    && deletedStatus.connected === false
    && deletedStatus.configured === false
    && deletedStatus.accounts[0].verified === false
    && manager.validationIsStale(deletedStatus.accounts[0]) === true);

  // Panel rusak (baris parsial) tidak diam-diam fallback ke .env.
  process.env.YOUTUBE_CLIENT_ID = ENV_ID;
  process.env.YOUTUBE_CLIENT_SECRET = ENV_SECRET;
  process.env.YOUTUBE_REDIRECT_URI = 'https://env.example/youtube/callback';
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)')
    .run(keys.KEY_CLIENT_ID, PANEL_ID);
  const broken = credentials.getCredentialsStatus();
  check('kredensial panel parsial: status rusak, tidak fallback diam-diam',
    broken.source === 'panel-broken' && broken.configured === false
    && manager.isConfigured() === false);
  const cleaned = manager.deletePanelCredentials();
  check('hapus kredensial rusak kembali ke .env',
    cleaned.existed === true && cleaned.status.source === 'env');
  // Secret plaintext legacy di settings: rusak jujur, bukan aktif.
  const insSetting = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)');
  insSetting.run(keys.KEY_CLIENT_ID, PANEL_ID);
  insSetting.run(keys.KEY_CLIENT_SECRET, PANEL_SECRET);
  insSetting.run(keys.KEY_REDIRECT_URI, 'https://panel.example/youtube/callback');
  const plainStatus = credentials.getCredentialsStatus();
  check('secret plaintext di settings: status rusak, tidak aktif/fallback',
    plainStatus.source === 'panel-broken' && plainStatus.configured === false
    && manager.isConfigured() === false
    && manager.getStatus().connected === false);
  manager.deletePanelCredentials();
  check('hapus plaintext legacy kembali ke .env',
    credentials.getCredentialsStatus().source === 'env');

  // ---------- secret tidak pernah ke log/audit ----------
  process.stdout.write('[log] secret tidak bocor ke log/audit\n');
  const allLogs = capturedLogs.join('\n');
  check('tidak ada secret di seluruh log yang tertangkap',
    !ALL_SECRETS.some((s) => allLogs.includes(s)));
  check('audit simpan/hapus kredensial tercatat tanpa nilai',
    allLogs.includes('action=youtube.credentials.save')
    && allLogs.includes('action=youtube.credentials.delete'));

  process.stdout.write('\n' + passed + ' passed, ' + failed + ' failed\n');
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  process.stdout.write('FATAL ' + (err && err.stack || err) + '\n');
  process.exit(1);
});
