// Notifikasi topbar dari data nyata: stream yang sedang live, riwayat
// stream terakhir (selesai/gagal), dan jadwal terdekat. Tidak ada tabel
// notifikasi tersendiri; tiga query kecil LIMIT + cache 15 detik supaya
// render layout di semua halaman tetap ringan.
const { db } = require('./db');

const CACHE_MS = 15 * 1000;
let cache = { at: 0, value: { items: [], badge: 0 } };

// Timestamp DB campuran: CURRENT_TIMESTAMP ("YYYY-MM-DD HH:MM:SS", UTC)
// dan ISO dengan Z (jadwal). Samakan ke epoch ms.
function parseDbTime(value) {
  if (!value) return null;
  const s = String(value);
  const iso = s.includes('T') ? s : s.replace(' ', 'T') + 'Z';
  const ms = new Date(iso).getTime();
  return Number.isNaN(ms) ? null : ms;
}

function relativeTime(ms, now) {
  if (ms == null) return '';
  const diffSec = Math.round((ms - now) / 1000);
  const abs = Math.abs(diffSec);
  let text;
  if (abs < 60) text = 'baru saja';
  else if (abs < 3600) text = Math.round(abs / 60) + ' menit';
  else if (abs < 86400) text = Math.round(abs / 3600) + ' jam';
  else text = Math.round(abs / 86400) + ' hari';
  if (text === 'baru saja') return text;
  return diffSec > 0 ? 'dalam ' + text : text + ' lalu';
}

function getNotifications() {
  const now = Date.now();
  if (now - cache.at < CACHE_MS) return cache.value;

  const items = [];

  // Sedang live sekarang.
  const running = db.prepare(`
    SELECT id, name, started_at FROM streams
    WHERE status = 'running'
    ORDER BY started_at ASC LIMIT 3
  `).all();
  for (const s of running) {
    items.push({
      kind: 'live',
      title: s.name + ' sedang live',
      time: relativeTime(parseDbTime(s.started_at), now),
      href: '/streams',
    });
  }

  // Jadwal terdekat yang masih pending.
  const schedules = db.prepare(`
    SELECT sc.start_at, s.name AS stream_name
    FROM schedules sc JOIN streams s ON s.id = sc.stream_id
    WHERE sc.status = 'pending'
    ORDER BY sc.start_at ASC LIMIT 3
  `).all();
  for (const sc of schedules) {
    items.push({
      kind: 'schedule',
      title: 'Jadwal: ' + sc.stream_name,
      time: relativeTime(parseDbTime(sc.start_at), now),
      href: '/schedules',
    });
  }

  // Kejadian stream terakhir dari riwayat.
  const history = db.prepare(`
    SELECT stream_name, status, stopped_at, started_at FROM stream_history
    ORDER BY id DESC LIMIT 6
  `).all();
  for (const h of history) {
    const failed = h.status === 'error';
    items.push({
      kind: failed ? 'error' : 'done',
      title: h.stream_name + (failed ? ' gagal' : ' selesai'),
      time: relativeTime(parseDbTime(h.stopped_at || h.started_at), now),
      href: '/streams',
    });
  }

  // Badge hanya untuk kegagalan 24 jam terakhir, bukan angka hiasan.
  const badge = db.prepare(`
    SELECT COUNT(*) AS c FROM stream_history
    WHERE status = 'error'
      AND COALESCE(stopped_at, started_at) >= datetime('now', '-1 day')
  `).get().c;

  cache = { at: now, value: { items: items.slice(0, 8), badge } };
  return cache.value;
}

module.exports = { getNotifications };
