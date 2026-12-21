// Regression tests: halaman publik /about, /privacy, /terms (Branding
// OAuth Google) + panduan Google Auth Platform di halaman YouTube.
//   node scripts/test-public-pages.js
// Boots the real app against a throw-away temp DB (main + sessions).
// Covers: halaman publik 200 tanpa login (termasuk sebelum setup
// pertama), isi/tautan kunci tiap halaman, route privat tetap
// redirect login/setup, dan URL Branding persis dari origin request
// tampil di bantuan halaman YouTube (panduan lama Testing/test user
// sudah tidak ada).

const os = require('os');
const fs = require('fs');
const path = require('path');
const net = require('net');
const http = require('http');
const Module = require('module');

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'awanstream-public-'));
const TMP_DB = path.join(TMP_DIR, 'test.db');
const TMP_SESSIONS = path.join(TMP_DIR, 'sessions.db');

process.env.SESSION_SECRET = 'test-public-pages-secret-0123456789abcdef';
delete process.env.YOUTUBE_CLIENT_ID;
delete process.env.YOUTUBE_CLIENT_SECRET;
delete process.env.YOUTUBE_REDIRECT_URI;

const origLoad = Module._load;
Module._load = function patchedLoad(request) {
  const mod = origLoad.apply(this, arguments);
  if (request === 'better-sqlite3') {
    const Real = mod;
    function PatchedDatabase(file, opts) {
      let target = file;
      if (file && String(file).endsWith('awanstream.db')) target = TMP_DB;
      else if (file && String(file).endsWith('sessions.db')) target = TMP_SESSIONS;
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
  if (cond) { passed++; process.stdout.write('  PASS  ' + name + '\n'); }
  else {
    failed++;
    process.stdout.write('  FAIL  ' + name + (detail ? '  -> ' + detail : '') + '\n');
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function rawGet(port, urlPath, headers) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: urlPath, method: 'GET', headers },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { body += c; });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
      });
    req.on('error', reject);
    req.end();
  });
}

async function main() {
  const port = await new Promise((resolve) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)); });
  });
  process.env.PORT = String(port);
  require('../app');
  const base = 'http://127.0.0.1:' + port;
  await sleep(300);

  // ---------- sebelum setup pertama (belum ada admin) ----------
  process.stdout.write('[publik] terbuka tanpa login, sebelum setup\n');
  for (const p of ['/about', '/privacy', '/terms']) {
    const r = await fetch(base + p, { redirect: 'manual' });
    check(p + ' 200 tanpa login (belum ada admin)', r.status === 200, String(r.status));
  }
  const rootNoUser = await fetch(base + '/', { redirect: 'manual' });
  check('route privat / tetap redirect setup sebelum ada admin',
    [302, 303].includes(rootNoUser.status)
    && (rootNoUser.headers.get('location') || '').includes('/setup'),
    String(rootNoUser.status) + ' ' + rootNoUser.headers.get('location'));

  // ---------- isi + tautan kunci ----------
  const about = await (await fetch(base + '/about')).text();
  check('/about menyebut nama + fungsi live RTMP terjadwal',
    about.includes('AwanStream') && about.includes('live streaming')
    && about.includes('RTMP') && about.includes('jadwal'));
  check('/about menjelaskan integrasi YouTube',
    about.includes('Integrasi YouTube') && about.includes('event live'));
  check('/about menautkan /privacy, /terms, dan tombol masuk panel',
    about.includes('href="/privacy"') && about.includes('href="/terms"')
    && about.includes('href="/login"') && about.includes('Masuk Panel'));
  check('/about bukan halaman login (tidak ada form password)',
    !about.includes('type="password"'));

  const privacy = await (await fetch(base + '/privacy')).text();
  check('/privacy menjelaskan self-hosted di server operator',
    privacy.includes('self-hosted') && privacy.includes('server operator'));
  check('/privacy merinci ketiga scope Google',
    privacy.includes('youtube.upload') && privacy.includes('youtube.readonly')
    && privacy.includes('youtube.force-ssl'));
  check('/privacy: token terenkripsi, tidak dijual/dibagikan',
    privacy.includes('terenkripsi') && privacy.includes('tidak dijual'));
  check('/privacy: putuskan koneksi menghapus/mencabut token',
    privacy.includes('Memutuskan koneksi') && privacy.includes('mencabut token'));
  check('/privacy: kontak operator/support email layar persetujuan, tanpa email karangan',
    privacy.includes('support email') && privacy.includes('layar')
    && !/[\w.+-]+@[\w-]+\.[\w.]+/.test(privacy));
  check('/privacy menautkan /about dan /terms',
    privacy.includes('href="/about"') && privacy.includes('href="/terms"'));

  const terms = await (await fetch(base + '/terms')).text();
  check('/terms: tanggung jawab operator atas konten/kredensial',
    terms.includes('Tanggung jawab operator') && terms.includes('konten')
    && terms.includes('kredensial'));
  check('/terms: tanpa jaminan + tautan privacy/about',
    terms.includes('Tanpa jaminan') && terms.includes('href="/privacy"')
    && terms.includes('href="/about"'));

  // ---------- sesudah ada admin: privat tetap terkunci ----------
  process.stdout.write('[privat] route panel tetap redirect login\n');
  const { db } = require('../src/db');
  const bcrypt = require('bcryptjs');
  db.prepare('INSERT INTO users (username, password_hash) VALUES (?, ?)')
    .run('tester', bcrypt.hashSync('secret123', 4));

  for (const p of ['/', '/youtube', '/videos']) {
    const r = await fetch(base + p, { redirect: 'manual' });
    check(p + ' tanpa login redirect /login',
      [302, 303].includes(r.status)
      && (r.headers.get('location') || '').includes('/login'),
      String(r.status) + ' ' + r.headers.get('location'));
  }
  for (const p of ['/about', '/privacy', '/terms']) {
    const r = await fetch(base + p, { redirect: 'manual' });
    check(p + ' tetap 200 tanpa login sesudah ada admin', r.status === 200, String(r.status));
  }

  // ---------- panduan OAuth di halaman YouTube (login) ----------
  process.stdout.write('[panduan] Google Auth Platform + Branding dari origin\n');
  const loginPage = await fetch(base + '/login', { redirect: 'manual' });
  const loginHtml = await loginPage.text();
  let cookie = (loginPage.headers.get('set-cookie') || '').split(';')[0];
  const csrf = (/name="_csrf" value="([^"]+)"/.exec(loginHtml) || [])[1] || '';
  const loginResp = await fetch(base + '/login', {
    method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookie },
    body: new URLSearchParams({ username: 'tester', password: 'secret123', _csrf: csrf }).toString(),
  });
  const setCookie = loginResp.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';')[0];
  check('login works', [200, 302, 303].includes(loginResp.status), String(loginResp.status));

  // Origin publik di belakang proxy tepercaya (loopback): Host +
  // X-Forwarded-Proto harus menghasilkan URL Branding persis domain itu.
  const yt = await rawGet(port, '/youtube', {
    Cookie: cookie,
    Host: 'panel.example.com',
    'X-Forwarded-Proto': 'https',
  });
  check('halaman YouTube 200 sesudah login', yt.status === 200, String(yt.status));
  check('panduan versi Google Auth Platform (Get started/Data access/Clients)',
    yt.body.includes('Google Auth Platform') && yt.body.includes('Get started')
    && yt.body.includes('Data access') && yt.body.includes('Create Client'));
  check('panduan menyebut secret tampil sekali + scope + Update',
    yt.body.includes('hanya ditampilkan sekali') && yt.body.includes('youtube.force-ssl')
    && yt.body.includes('Update'));
  check('URL Branding persis dari origin request',
    yt.body.includes('https://panel.example.com/about')
    && yt.body.includes('https://panel.example.com/privacy')
    && yt.body.includes('https://panel.example.com/terms')
    && yt.body.includes('<code>panel.example.com</code>'));
  check('panduan: verifikasi domain Search Console owner/editor',
    yt.body.includes('Search Console') && yt.body.includes('owner/editor'));
  check('panduan: Publish sesudah Branding + peringatan Testing 7 hari',
    yt.body.includes('Publish app') && yt.body.includes('Testing')
    && yt.body.includes('7 hari'));
  check('panduan lama Testing/test user + menu Credentials sudah hilang',
    !yt.body.includes('tambahkan email Anda sebagai test user')
    && !yt.body.includes('(menu Credentials)'));

  process.stdout.write('\n' + passed + ' passed, ' + failed + ' failed\n');
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  process.stdout.write('FATAL ' + (err && err.stack || err) + '\n');
  process.exit(1);
});
