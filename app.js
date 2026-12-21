require('dotenv').config();
const express = require('express');
const session = require('express-session');
const { createSessionStore } = require('./src/sessionStore');
const morgan = require('morgan');
const path = require('path');
const fs = require('fs');

const { ensureSchema, db } = require('./src/db');
const streamManager = require('./src/streamManager');
const downloader = require('./src/downloader');
const scheduler = require('./src/scheduler');
const audioManager = require('./src/audioManager');
const audioNormalizerService = require('./src/services/audioNormalizerService');
const youtubeManager = require('./src/youtubeManager');
const youtubeUploader = require('./src/youtubeUploader');
const youtubeLive = require('./src/youtubeLive');
const chunkUpload = require('./src/chunkUpload');
const bandwidthManager = require('./src/bandwidthManager');
const { requireAuth, injectUser } = require('./src/auth');
const { csrfProtection } = require('./src/csrf');
const { migrateSecrets } = require('./src/secretBox');
const { toClientStream } = require('./src/streamKeyMask');

const authRoutes = require('./src/routes/auth');
const publicPageRoutes = require('./src/routes/publicPages');
const videoRoutes = require('./src/routes/videos');
const streamRoutes = require('./src/routes/streams');
const scheduleRoutes = require('./src/routes/schedules');
const playlistRoutes = require('./src/routes/playlists');
const historyRoutes = require('./src/routes/history');
const audioRoutes = require('./src/routes/audio');
const imageRoutes = require('./src/routes/images');
const youtubeRoutes = require('./src/routes/youtube');
const profileRoutes = require('./src/routes/profile');
const userRoutes = require('./src/routes/users');

// Round 16/17: a legacy schema object that is not a plain table
// (view/virtual/index named like a known table) or an odd legacy
// table (STRICT, aborting trigger) must not crash boot in
// ensureSchema or a reconcile step. Each step is isolated and
// logged; the related feature fails honestly until fixed.
const bootStep = (label, fn) => {
  try { fn(); } catch (err) {
    console.error('[boot] ' + label + ' gagal: '
      + (err && err.message ? err.message : String(err))
      + '. Fitur terkait bisa gagal sampai skema diperbaiki manual.');
  }
};
bootStep('ensureSchema', () => ensureSchema());
bootStep('migrateSecrets', () => migrateSecrets(db)); // encrypt legacy plaintext stream keys/tokens/API key at rest
bootStep('streamManager.reconcileOnBoot', () => streamManager.reconcileOnBoot());
bootStep('downloader.reconcileOnBoot', () => downloader.reconcileOnBoot());
bootStep('scheduler.reconcileOnBoot', () => scheduler.reconcileOnBoot());
bootStep('audioManager.reconcileOnBoot', () => audioManager.reconcileOnBoot());
bootStep('youtubeManager.reconcileOnBoot', () => youtubeManager.reconcileOnBoot());
bootStep('youtubeUploader.reconcileOnBoot', () => youtubeUploader.reconcileOnBoot());
// Run event aktif sisa proses lama diselesaikan (broadcast tidak
// menggantung, tidak dibuat ulang); async + tercatat di run.
youtubeLive.reconcileOnBoot().catch((err) => {
  console.error('[boot] youtubeLive.reconcileOnBoot gagal: ' + err.message);
});
bootStep('chunkUpload.reconcileOnBoot', () => chunkUpload.reconcileOnBoot());
if (imageRoutes.reconcileOnBoot) {
  bootStep('imageRoutes.reconcileOnBoot', () => imageRoutes.reconcileOnBoot());
}
scheduler.start();
// Penjaga koneksi YouTube: cek channel tertaut di latar (pertama
// sesudah jeda boot 60 detik, lalu tiap 6 jam; timer unref, tidak
// menghalangi startup/keluar). Channel mati muncul di lonceng.
bootStep('youtubeManager.startConnectionGuard',
  () => youtubeManager.startConnectionGuard());

const app = express();
const PORT = Number(process.env.PORT) || 8080;

// Which peers may speak for the real client via X-Forwarded-For.
// Default 'loopback': a reverse proxy on the same host (nginx/caddy per
// docs/deployment.md) is trusted, but a client connecting directly to
// the app port cannot spoof its IP past the login rate limiter.
// Behind Docker/a tunnel where the proxy arrives from another address,
// set TRUST_PROXY to that hop count (e.g. 1), subnet, or 'loopback' list
// — only when the app port itself is NOT reachable directly.
(function configureTrustProxy() {
  const raw = (process.env.TRUST_PROXY || '').trim();
  if (!raw) return app.set('trust proxy', 'loopback');
  if (/^\d+$/.test(raw)) return app.set('trust proxy', Number(raw));
  if (raw === 'true' || raw === 'false') return app.set('trust proxy', raw === 'true');
  return app.set('trust proxy', raw.split(',').map((s) => s.trim()).filter(Boolean));
})();

if (!process.env.SESSION_SECRET || process.env.SESSION_SECRET === 'insecure-dev-secret') {
  if (process.env.NODE_ENV === 'production') {
    console.error('FATAL: SESSION_SECRET belum diset (atau masih nilai default) di production. ' +
      'Set SESSION_SECRET acak yang panjang di .env (lihat generate-secret.js), lalu restart.');
    process.exit(1);
  }
  console.warn('WARN: SESSION_SECRET not set. Run `node generate-secret.js` first.');
}

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.disable('x-powered-by');

// Security headers. CSP compromise: the panel uses inline <script>
// blocks and inline styles throughout the EJS views, so script-src /
// style-src must allow 'unsafe-inline' until those are extracted;
// everything else is locked to same-origin (no external CDNs remain).
// HSTS only over HTTPS (behind the tunnel/proxy req.secure is true
// when TRUST_PROXY is set; direct HTTP installs must not get HSTS).
app.use((req, res, next) => {
  res.set({
    'Content-Security-Policy': [
      "default-src 'self'",
      "script-src 'self' 'unsafe-inline'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob: https:",
      "media-src 'self' blob:",
      "connect-src 'self'",
      "font-src 'self' data:",
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self'",
      "frame-ancestors 'none'",
    ].join('; '),
    'X-Frame-Options': 'DENY',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'same-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  });
  if (req.secure) {
    res.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
});
app.use(express.urlencoded({ extended: true, limit: '1mb' }));

// HTTP request logger — NestJS-style format.
// Example: [AwanStream] - 05/11/2026, 08:30:22 PM   LOG  GET /videos 200 - 13ms - IP: 127.0.0.1
(function setupMorgan() {
  // Custom tokens.
  morgan.token('awanstream-date', () => {
    const d = new Date();
    const opts = {
      month: '2-digit', day: '2-digit', year: 'numeric',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
      hour12: true,
    };
    return d.toLocaleString('en-US', opts).replace(',', ',');
  });
  morgan.token('latency-int', (req, res) => {
    const t = morgan['response-time'](req, res, 0);
    return t ? Math.round(Number(t)).toString() : '0';
  });
  morgan.token('client-ip', (req) => {
    // req.ip already honours X-Forwarded-For only from trusted proxies.
    return (req.ip || req.connection?.remoteAddress || '-').replace(/^::ffff:/, '');
  });

  // ANSI colors.
  const y = '\x1b[33m', g = '\x1b[32m', c = '\x1b[36m', r = '\x1b[31m', gray = '\x1b[90m', reset = '\x1b[0m';

  app.use(morgan((tokens, req, res) => {
    const status = res.statusCode;
    const statusColor = status >= 500 ? r : status >= 400 ? y : status >= 300 ? c : c;
    return [
      y + '[AwanStream]' + reset + gray + ' - ' + reset +
      tokens['awanstream-date'](req, res) + '   ' +
      g + 'LOG' + reset + '  ' +
      tokens.method(req, res) + ' ' +
      String(tokens.url(req, res) || '').split('?')[0] + ' ' +
      statusColor + status + reset + ' - ' +
      tokens['latency-int'](req, res) + 'ms' + gray + ' - IP: ' + reset +
      r + tokens['client-ip'](req, res) + reset
    ].join('');
  }, {
    skip: (req) => /\.(css|js|png|jpg|jpeg|gif|svg|ico|woff2?|ttf|map)(\?.*)?$/i.test(req.path),
  }));
})();

// Serve CSS/JS assets publicly (no auth needed for styling).
// NOTE: we deliberately do NOT serve `public/uploads` via static middleware.
// Uploads (videos, thumbnails, audio) require authentication — accessed via
// protected routes like /videos/:id/file, /videos/:id/thumb, /audio/:id/download.
//
// /css/app.css is ONE bundle concatenated from the modules at boot (the old
// @import chain made the browser fetch 7 files serially, and the header
// linked it with ?v=<timestamp> so it was never cached — every menu switch
// re-downloaded ~290 KB of CSS). The header now links ?v=<release version>,
// so the bundle can be cached immutably; pre-gzipped once at boot.
const cssBundle = (() => {
  const dir = path.join(__dirname, 'public', 'css', 'modules');
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.css')).sort();
  const css = files.map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('\n');
  return { css, gz: require('zlib').gzipSync(css, { level: 9 }) };
})();
app.get('/css/app.css', (req, res) => {
  res.set('Cache-Control', 'public, max-age=31536000, immutable');
  res.type('text/css');
  if (/\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
    res.set('Content-Encoding', 'gzip');
    return res.send(cssBundle.gz);
  }
  return res.send(cssBundle.css);
});
const staticOpts = { maxAge: '7d', immutable: true };
app.use('/css', express.static(path.join(__dirname, 'public', 'css'), staticOpts));
app.use('/js', express.static(path.join(__dirname, 'public', 'js'), staticOpts));

const dbDir = path.join(__dirname, 'db');
if (!fs.existsSync(dbDir)) fs.mkdirSync(dbDir, { recursive: true });

app.use(session({
  store: createSessionStore(session, { db: 'sessions.db', dir: dbDir }),
  secret: process.env.SESSION_SECRET || 'insecure-dev-secret',
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    maxAge: 7 * 24 * 60 * 60 * 1000,
  },
}));

// CSRF: every state-changing request needs the per-session token
// (hidden form field, x-csrf-token header, or _csrf query for
// multipart). OAuth callback is a GET, so it is unaffected.
app.use(csrfProtection);

// Format any UTC-ish timestamp string (SQLite "YYYY-MM-DD HH:MM:SS") into the
// configured timezone. Only TZ comes from .env (default Asia/Jakarta); the
// short label (WIB/WITA/WIT/UTC offset) is derived from it.
const { tzLabel, dayKeyInTz } = require('./src/timezone');
const {
  parseScheduleTime, scheduleTimeIso, pickNextSchedule,
} = require('./src/scheduleTime');
const { parseExactId, normalizeRow } = require('./src/exactId');
let TZ = process.env.TZ || 'Asia/Jakarta';
let tzLabelText = tzLabel(TZ);
let wibFormatter;
try {
  wibFormatter = new Intl.DateTimeFormat('id-ID', {
    timeZone: TZ,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hour12: false,
  });
} catch (e) {
  console.warn(`WARN: invalid TZ="${TZ}", falling back to Asia/Jakarta`);
  TZ = 'Asia/Jakarta';
  tzLabelText = tzLabel(TZ);
  wibFormatter = new Intl.DateTimeFormat('id-ID', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hour12: false,
  });
}
app.locals.formatTime = (value) => {
  // One stored-time definition (round 21): space/no-zone =
  // UTC, offset honoured, date-only = midnight UTC, and an
  // impossible date renders '-' instead of the normalised
  // different day Date.parse used to produce.
  const ms = parseScheduleTime(value);
  if (ms === null) return '-';
  return `${wibFormatter.format(new Date(ms))} ${tzLabelText}`;
};

// Short format: "11/05 14.46 WIB" — for table cells where space is tight.
app.locals.formatTimeShort = (value) => {
  const ms = parseScheduleTime(value);
  if (ms === null) return '-';
  const d = new Date(ms);
  const shortFmt = new Intl.DateTimeFormat('id-ID', {
    timeZone: TZ,
    month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit',
    hour12: false,
  });
  return `${shortFmt.format(d)} ${tzLabelText}`;
};

const { formatUTCToLocalInput } = require('./src/timezone');
app.locals.formatUTCToLocalInput = (value) => formatUTCToLocalInput(value, TZ);

// Build/version info — surfaced in the UI sidebar so you can verify which
// release is actually serving the request. The panel shows the release
// version (package.json, or the semver tag CI baked into APP_VERSION) plus
// the short commit when known: "v0.2.1 · abc1234".
function resolveAppVersion() {
  const env = (process.env.APP_VERSION || '').trim().replace(/^v/, '');
  // A bare git SHA is not a version — fall back to package.json for display
  // and keep the SHA as the commit marker instead.
  if (/^\d+\.\d+\.\d+/.test(env)) return env;
  return readPackageVersion() || env || 'dev';
}
function resolveAppCommit() {
  const raw = (process.env.APP_COMMIT || process.env.APP_VERSION || '').trim();
  return /^[0-9a-f]{7,40}$/i.test(raw) ? raw.slice(0, 7) : null;
}
function readVersionFile() {
  try { return fs.readFileSync(path.join(__dirname, 'VERSION'), 'utf8').trim(); }
  catch (_) { return null; }
}
function readPackageVersion() {
  try { return require('./package.json').version || null; }
  catch (_) { return null; }
}
app.locals.appVersion = resolveAppVersion();
app.locals.appCommit = resolveAppCommit();
app.locals.appBootedAt = new Date().toISOString();
console.log(`AwanStream version: v${app.locals.appVersion}` +
  (app.locals.appCommit ? ` (${app.locals.appCommit})` : ''));

app.use(injectUser);

app.use('/', authRoutes);
// Halaman publik tanpa login (/about, /privacy, /terms) untuk
// Branding OAuth Google; harus terbuka juga sebelum setup pertama.
app.use('/', publicPageRoutes);

app.get('/', requireAuth, (req, res) => {
  const videoCount   = db.prepare('SELECT COUNT(*) c FROM videos').get().c;
  const readyCount   = db.prepare("SELECT COUNT(*) c FROM videos WHERE status='ready'").get().c;
  const streamCount  = db.prepare('SELECT COUNT(*) c FROM streams').get().c;
  const runningCount = db.prepare("SELECT COUNT(*) c FROM streams WHERE status='running'").get().c;
  const idleCount    = db.prepare("SELECT COUNT(*) c FROM streams WHERE status='idle'").get().c;
  const pendingSchedules = db.prepare("SELECT COUNT(*) c FROM schedules WHERE status='pending'").get().c;
  const historyCount = db.prepare('SELECT COUNT(*) c FROM stream_history').get().c;
  const audioCount   = db.prepare('SELECT COUNT(*) c FROM audio_tracks').get().c;
  const playlistCount = db.prepare('SELECT COUNT(*) c FROM playlists').get().c;

  // Total disk usage of uploaded files (sum of size_bytes).
  const totalBytes = db.prepare('SELECT COALESCE(SUM(size_bytes),0) s FROM videos').get().s;

  const recentStreams = db.prepare(`
    SELECT s.*, v.title AS video_title, v.thumbnail AS video_thumb,
           p.name AS playlist_name
    FROM streams s
    LEFT JOIN videos v ON v.id=s.video_id
    LEFT JOIN playlists p ON p.id=s.playlist_id
  `).safeIntegers(true).all().map((r) => toClientStream(normalizeRow(r)))
    .sort((a, b) => {
      const am = parseScheduleTime(a.created_at);
      const bm = parseScheduleTime(b.created_at);
      if (am === null && bm === null) return 0;
      if (am === null) return 1;
      if (bm === null) return -1;
      return bm - am;
    }).slice(0, 5); // never hand the raw stream_key to a view

  // Streams live right now, for the dashboard status bar. Select only the
  // columns the view needs — stream_key never leaves the server.
  const runningStreams = db.prepare(`
    SELECT s.id, s.name, s.platform, s.started_at, s.playlist_id,
           v.title AS video_title, p.name AS playlist_name
    FROM streams s
    LEFT JOIN videos v ON v.id=s.video_id
    LEFT JOIN playlists p ON p.id=s.playlist_id
    WHERE s.status='running'
  `).safeIntegers(true).all().map(normalizeRow)
    .sort((a, b) => {
      const am = parseScheduleTime(a.started_at);
      const bm = parseScheduleTime(b.started_at);
      if (am === null && bm === null) return 0;
      if (am === null) return 1;
      if (bm === null) return -1;
      return am - bm;
    });
  for (const s of runningStreams) {
    s.started_at = scheduleTimeIso(s.started_at);
  }

  // Live hours per day, last 14 days grouped by the app timezone's
  // calendar day (started_at is stored in UTC; grouping by UTC day made
  // the axis end on local "yesterday" for WIB mornings).
  const activityRows = db.prepare(`
    SELECT started_at, COALESCE(duration_seconds, 0) AS seconds
    FROM stream_history
    WHERE started_at IS NOT NULL
  `).all();
  const secondsByDay = new Map();
  for (const r of activityRows) {
    const startedMs = parseScheduleTime(r.started_at);
    if (startedMs === null
      || startedMs < Date.now() - 15 * 86400000) continue;
    const started = new Date(startedMs);
    const day = dayKeyInTz(started, TZ);
    secondsByDay.set(day, (secondsByDay.get(day) || 0) + r.seconds);
  }
  const activity14 = [];
  for (let i = 13; i >= 0; i--) {
    const day = dayKeyInTz(new Date(Date.now() - i * 86400000), TZ);
    activity14.push({ day, hours: (secondsByDay.get(day) || 0) / 3600 });
  }

  // Next pending schedule by epoch (round 21), never text
  // order; unreadable starts are not picked/normalised and
  // duplicate stream rows do not duplicate the schedule.
  const nextCandidates = db.prepare(`
    SELECT sc.id, sc.stream_id, sc.start_at, sc.stop_at,
           sc.status, s.name AS stream_name
    FROM schedules sc JOIN streams s ON s.id=sc.stream_id
    WHERE sc.status='pending'
  `).safeIntegers(true).all().map(normalizeRow);
  const seenNext = new Set();
  const nextPicked = pickNextSchedule(nextCandidates.filter((sc) => {
    const id = parseExactId(sc.id);
    const key = (id === null ? 'x' + String(sc.id) : id.toString())
      + ':' + String(sc.start_at);
    if (seenNext.has(key)) return false;
    seenNext.add(key);
    return true;
  }));
  const nextSchedule = nextPicked ? {
    start_at: scheduleTimeIso(nextPicked.start_at),
    stream_name: nextPicked.stream_name,
  } : null;

  // System monitor.
  const os = require('os');
  const cpus = os.cpus();
  const cpuCount = cpus.length;
  const loadAvg = os.loadavg(); // [1min, 5min, 15min]
  const cpuPercent = Math.min(100, Math.round((loadAvg[0] / cpuCount) * 100));
  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  const usedMem = totalMem - freeMem;
  const memPercent = Math.round((usedMem / totalMem) * 100);
  const uptime = os.uptime();

  // Disk usage for uploads directory.
  let disk = { total: 0, used: 0, free: 0, percent: 0 };
  try {
    const uploadsPath = path.join(__dirname, 'public', 'uploads');
    const st = fs.statfsSync(uploadsPath);
    const total = st.blocks * st.bsize;
    const free = st.bfree * st.bsize;
    const used = total - free;
    disk = {
      total, used, free,
      percent: total > 0 ? Math.round((used / total) * 100) : 0,
    };
  } catch (_) {}
  const bandwidth = bandwidthManager.getMonthlyUsage();

  res.render('dashboard', {
    videoCount, readyCount, streamCount, runningCount, idleCount,
    pendingSchedules, historyCount, totalBytes, recentStreams, nextSchedule,
    runningStreams, activity14,
    audioCount, playlistCount,
    system: { cpuPercent, cpuCount, loadAvg, totalMem, usedMem, memPercent, uptime, disk, bandwidth },
  });
});

// Real-time system stats — accurate CPU via /proc/stat delta (like htop).
let prevCpuIdle = 0, prevCpuTotal = 0;
function readCpuUsage() {
  try {
    const stat = fs.readFileSync('/proc/stat', 'utf8');
    const line = stat.split('\n')[0]; // "cpu  user nice system idle iowait irq softirq steal"
    const parts = line.trim().split(/\s+/).slice(1).map(Number);
    const idle = parts[3] + (parts[4] || 0); // idle + iowait
    const total = parts.reduce((a, b) => a + b, 0);
    const diffIdle = idle - prevCpuIdle;
    const diffTotal = total - prevCpuTotal;
    prevCpuIdle = idle;
    prevCpuTotal = total;
    if (diffTotal === 0) return 0;
    return Math.round(((diffTotal - diffIdle) / diffTotal) * 100);
  } catch (_) {
    // Fallback for non-Linux (e.g., macOS dev)
    const os = require('os');
    return Math.min(100, Math.round((os.loadavg()[0] / os.cpus().length) * 100));
  }
}
// Prime the first sample so first real read has a delta.
readCpuUsage();

let lastNetSample = null;
app.get('/api/system', requireAuth, (req, res) => {
  const os = require('os');
  const cpuCount = os.cpus().length;
  const cpuPercent = readCpuUsage();
  const loadAvg = os.loadavg();
  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  const usedMem = totalMem - freeMem;
  const memPercent = Math.round((usedMem / totalMem) * 100);
  const uptime = os.uptime();

  let disk = { total: 0, used: 0, free: 0, percent: 0 };
  try {
    const uploadsPath = path.join(__dirname, 'public', 'uploads');
    const st = fs.statfsSync(uploadsPath);
    const total = st.blocks * st.bsize;
    const free = st.bfree * st.bsize;
    const used = total - free;
    disk = {
      total, used, free,
      percent: total > 0 ? Math.round((used / total) * 100) : 0,
    };
  } catch (_) {}

  // Network throughput delta.
  let net = { upload: 0, download: 0, available: false };
  try {
    const netData = fs.readFileSync('/proc/net/dev', 'utf8');
    const lines = netData.split('\n').slice(2);
    let rxBytes = 0, txBytes = 0;
    for (const line of lines) {
      const parts = line.trim().split(/\s+/);
      if (!parts[0]) continue;
      const iface = parts[0].replace(':', '');
      if (iface === 'lo') continue;
      rxBytes += Number(parts[1]) || 0;
      txBytes += Number(parts[9]) || 0;
    }
    const current = { rxBytes, txBytes, ts: Date.now() };
    if (lastNetSample) {
      const elapsed = (current.ts - lastNetSample.ts) / 1000;
      if (elapsed > 0) {
        net = {
          download: Math.round(Math.max(0, current.rxBytes - lastNetSample.rxBytes) / elapsed),
          upload: Math.round(Math.max(0, current.txBytes - lastNetSample.txBytes) / elapsed),
          available: true,
        };
      }
    }
    lastNetSample = current;
  } catch (_) {}

  const bandwidth = bandwidthManager.getMonthlyUsage();

  res.json({
    cpuPercent, cpuCount, loadAvg,
    totalMem, usedMem, memPercent,
    uptime, disk, net, bandwidth,
    serverTime: new Date().toISOString(),
  });
});

// SSE endpoint — push system stats every 2 seconds. Same auth as
// /api/system: a forged cookie must not unlock server statistics.
app.get('/api/events', requireAuth, (req, res) => {

  res.set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();

  // Per-connection state for network throughput delta calculation.
  let lastNet = null;

  function readNetBytes() {
    try {
      const netData = fs.readFileSync('/proc/net/dev', 'utf8');
      const lines = netData.split('\n').slice(2); // skip header
      let rxBytes = 0, txBytes = 0;
      for (const line of lines) {
        const parts = line.trim().split(/\s+/);
        if (!parts[0]) continue;
        const iface = parts[0].replace(':', '');
        if (iface === 'lo') continue; // skip loopback
        rxBytes += Number(parts[1]) || 0;
        txBytes += Number(parts[9]) || 0;
      }
      return { rxBytes, txBytes, ts: Date.now() };
    } catch (_) {
      return null;
    }
  }

  function getStats() {
    const os = require('os');
    const cpuCount = os.cpus().length;
    const cpuPercent = readCpuUsage();
    const loadAvg = os.loadavg();
    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const usedMem = totalMem - freeMem;
    const memPercent = Math.round((usedMem / totalMem) * 100);
    const uptime = os.uptime();

    let disk = { total: 0, used: 0, free: 0, percent: 0 };
    try {
      const uploadsPath = path.join(__dirname, 'public', 'uploads');
      const st = fs.statfsSync(uploadsPath);
      const total = st.blocks * st.bsize;
      const free = st.bfree * st.bsize;
      const used = total - free;
      disk = { total, used, free, percent: total > 0 ? Math.round((used / total) * 100) : 0 };
    } catch (_) {}

    // Network throughput: calculate delta from last sample.
    let net = { upload: 0, download: 0, available: false };
    const current = readNetBytes();
    if (current && lastNet) {
      const elapsedSec = (current.ts - lastNet.ts) / 1000;
      if (elapsedSec > 0) {
        const rxDelta = Math.max(0, current.rxBytes - lastNet.rxBytes);
        const txDelta = Math.max(0, current.txBytes - lastNet.txBytes);
        net = {
          download: Math.round(rxDelta / elapsedSec), // bytes/sec
          upload: Math.round(txDelta / elapsedSec),
          available: true,
        };
      }
    }
    if (current) lastNet = current;

    const bandwidth = bandwidthManager.getMonthlyUsage();

    return { cpuPercent, cpuCount, loadAvg, totalMem, usedMem, memPercent, uptime, disk, net, bandwidth };
  }

  // SSE payload allowlist. This channel carries system metrics only — no
  // stream rows, and therefore never a stream_key. Anything not listed here is
  // dropped before it is written to the wire, so a future change to getStats()
  // cannot accidentally leak extra fields to the browser.
  const SSE_ALLOWED_FIELDS = [
    'cpuPercent', 'cpuCount', 'loadAvg', 'totalMem', 'usedMem', 'memPercent',
    'uptime', 'disk', 'net', 'bandwidth',
  ];
  function send(data) {
    const safe = {};
    for (const k of SSE_ALLOWED_FIELDS) {
      if (data && Object.prototype.hasOwnProperty.call(data, k)) safe[k] = data[k];
    }
    try { res.write(`data: ${JSON.stringify(safe)}\n\n`); } catch (_) {}
  }

  // Send immediately (first sample has no net delta yet — will populate on 2nd tick).
  send(getStats());
  const interval = setInterval(() => send(getStats()), 2000);

  // Heartbeat every 20s to keep alive through proxies.
  const heartbeat = setInterval(() => {
    try { res.write(': ping\n\n'); } catch (_) {}
  }, 20000);

  req.on('close', () => {
    clearInterval(interval);
    clearInterval(heartbeat);
  });
});

app.use('/videos', requireAuth, videoRoutes);
app.use('/streams', requireAuth, streamRoutes);
app.use('/schedules', requireAuth, scheduleRoutes);
app.use('/playlists', requireAuth, playlistRoutes);
app.use('/history', requireAuth, historyRoutes);
app.use('/audio', requireAuth, audioRoutes);
app.use('/images', requireAuth, imageRoutes);
app.use('/youtube', requireAuth, youtubeRoutes);
app.use('/profile', requireAuth, profileRoutes);
app.use('/users', requireAuth, userRoutes);

app.use((err, req, res, _next) => {
  console.error('Error:', err && err.stack ? err.stack : err);
  // Never leak stack traces or filesystem paths to the browser.
  const message = process.env.NODE_ENV === 'production'
    ? 'Terjadi kesalahan di server. Cek log untuk detailnya.'
    : (err && err.message) || 'Internal error';
  if (res.headersSent) return;
  res.status(500).render('error', { message });
});

const server = app.listen(PORT, () => {
  console.log(`AwanStream running on http://localhost:${PORT}`);
});

// Disable per-request timeouts so slow uploads (e.g. 400 MB on 1 Mbps =
// ~50 minutes) don't get killed mid-flight. Chunked upload sends 10 MB per
// request so individual chunks are quick, but legacy single-XHR upload for
// small files still benefits from generous limits.
//
// Defaults (Node 18+):
//   server.requestTimeout = 300000  (5 min) — kills active uploads on slow links
//   server.headersTimeout = 60000   (60 s)  — fine, keep default-ish
//   server.keepAliveTimeout = 5000  (5 s)
//
// We disable requestTimeout entirely; chunked upload protects against
// genuinely stuck connections at the application layer (per-chunk retry).
server.requestTimeout = 0;            // disable; chunked upload handles stalls
server.headersTimeout = 120 * 1000;   // 2 min for slow first byte
server.keepAliveTimeout = 75 * 1000;  // 75 s — beats most reverse proxies' 60 s

// Graceful shutdown: stop scheduler, stop HTTP server, cleanly terminate all
// FFmpeg child processes across services, close SQLite database, and exit.
let isAppShuttingDown = false;
async function shutdown(signal) {
  if (isAppShuttingDown) return;
  isAppShuttingDown = true;
  console.log(`\n[${signal}] Initiating graceful shutdown...`);

  // Hard exit fallback if shutdown takes too long (10s)
  const forceExitTimer = setTimeout(() => {
    console.warn('[shutdown] Shutdown timeout (10s), forcing process.exit(1)');
    process.exit(1);
  }, 10000);
  if (typeof forceExitTimer.unref === 'function') forceExitTimer.unref();

  // 1. Stop scheduler interval
  try {
    if (scheduler && typeof scheduler.stop === 'function') {
      scheduler.stop();
    }
  } catch (err) {
    console.error('[shutdown] Error stopping scheduler:', err);
  }

  // 2. Stop accepting new HTTP connections
  await new Promise((resolve) => {
    server.close((err) => {
      if (err) console.error('[shutdown] server.close error:', err);
      resolve();
    });
  });

  // 3. Gracefully stop all child processes across all services
  const serviceShutdowns = [
    { name: 'streamManager', fn: () => streamManager.shutdown && streamManager.shutdown() },
    { name: 'audioManager', fn: () => audioManager.shutdown && audioManager.shutdown() },
    { name: 'audioNormalizerService', fn: () => audioNormalizerService.shutdown && audioNormalizerService.shutdown() },
  ];

  await Promise.allSettled(serviceShutdowns.map(async ({ name, fn }) => {
    try {
      if (typeof fn === 'function') {
        await fn();
      }
    } catch (err) {
      console.error(`[shutdown] Error shutting down ${name}:`, err);
    }
  }));

  // 4. Safely close database connection
  try {
    if (db && typeof db.close === 'function') {
      db.close();
    }
  } catch (err) {
    console.error('[shutdown] Error closing database:', err);
  }

  clearTimeout(forceExitTimer);
  console.log('[shutdown] Graceful shutdown completed cleanly.');
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT',  () => shutdown('SIGINT'));
