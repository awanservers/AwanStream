// Notifikasi topbar dari data nyata: channel YouTube yang koneksinya
// mati (penjaga koneksi, status persisten connection_state='dead'),
// stream yang sedang live, riwayat stream terakhir (selesai/gagal),
// dan jadwal terdekat. Tidak ada tabel notifikasi tersendiri; query
// kecil + cache 15 detik supaya render layout di semua halaman tetap
// ringan. Cache dibatalkan youtubeManager tiap status koneksi berubah
// supaya item mati muncul/hilang tanpa menunggu cache kedaluwarsa.
const { db } = require('./db');
const {
  parseScheduleTime, sortByScheduleStart,
} = require('./scheduleTime');
const { parseExactId, normalizeRow } = require('./exactId');

const CACHE_MS = 15 * 1000;
let cache = { at: 0, value: { items: [], badge: 0 } };

function invalidateNotifications() {
  cache = { at: 0, value: { items: [], badge: 0 } };
}

// Round 21: satu definisi waktu tersimpan (scheduleTime):
// space/no-zone = UTC, offset dihormati, date-only = tengah
// malam UTC, tanggal mustahil (Feb 30) = null. Parser lama
// menormalisasi Feb 30 ke Maret dan date-only jadi kosong.
function parseDbTime(value) {
  return parseScheduleTime(value);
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

  // Channel YouTube mati menurut penjaga koneksi: paling atas dan
  // ikut badge selama mati (bukan hanya 24 jam seperti kegagalan
  // stream). Sumber yang sama dengan badge halaman YouTube
  // (connection_state). Query dibungkus sendiri: DB eksotis tanpa
  // kolom itu tidak boleh menjatuhkan notifikasi lain.
  let deadChannels = [];
  try {
    deadChannels = db.prepare(`
      SELECT channel_title, channel_id, connection_checked_at
      FROM youtube_accounts
      WHERE connection_state = 'dead'
      ORDER BY connection_checked_at ASC, id ASC
    `).all();
  } catch (_) {
    deadChannels = [];
  }
  for (const ch of deadChannels) {
    const name = ch.channel_title || ch.channel_id || 'YouTube';
    items.push({
      kind: 'error',
      title: 'Channel YouTube "' + name + '" perlu tautkan ulang',
      time: relativeTime(parseDbTime(ch.connection_checked_at), now),
      href: '/youtube',
    });
  }

  // Sedang live sekarang.
  const running = db.prepare(`
    SELECT id, name, started_at FROM streams
    WHERE status = 'running'
  `).safeIntegers(true).all().map(normalizeRow)
    .sort((a, b) => {
      const am = parseDbTime(a.started_at);
      const bm = parseDbTime(b.started_at);
      if (am === null && bm === null) return 0;
      if (am === null) return 1;
      if (bm === null) return -1;
      return am - bm;
    }).slice(0, 3);
  for (const s of running) {
    items.push({
      kind: 'live',
      title: s.name + ' sedang live',
      time: relativeTime(parseDbTime(s.started_at), now),
      href: '/streams',
    });
  }

  // Jadwal terdekat yang masih pending: epoch, bukan urutan
  // teks start_at (offset/space kalah-menang secara leksikal).
  // Start tidak terbaca tidak dipilih/dinormalisasi. Baris
  // stream duplikat dengan id sama tidak menggandakan jadwal.
  const joined = db.prepare(`
    SELECT sc.id, sc.stream_id, sc.start_at, sc.stop_at,
           sc.status, s.name AS stream_name
    FROM schedules sc JOIN streams s ON s.id = sc.stream_id
    WHERE sc.status = 'pending'
  `).safeIntegers(true).all().map(normalizeRow);
  const seenSchedule = new Set();
  const deduped = joined.filter((sc) => {
    const id = parseExactId(sc.id);
    const sid = parseExactId(sc.stream_id);
    const key = (id === null ? 'x' + String(sc.id) : id.toString())
      + ':' + (sid === null ? 'x' : sid.toString())
      + ':' + String(sc.start_at);
    if (seenSchedule.has(key)) return false;
    seenSchedule.add(key);
    return true;
  });
  const schedules = sortByScheduleStart(
    deduped.filter((sc) => parseDbTime(sc.start_at) !== null))
    .slice(0, 3);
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
      time: relativeTime(parseDbTime(h.stopped_at) ?? parseDbTime(h.started_at), now),
      href: '/streams',
    });
  }

  // Badge hanya untuk kegagalan 24 jam terakhir plus channel
  // YouTube yang masih mati, bukan angka hiasan. Epoch di JS:
  // perbandingan teks lama salah untuk format space/offset dan
  // menormalisasi tanggal mustahil.
  const badge = deadChannels.length + db.prepare(`
    SELECT stopped_at, started_at FROM stream_history
    WHERE status = 'error'
  `).all().filter((h) => {
    const ms = parseDbTime(h.stopped_at) ?? parseDbTime(h.started_at);
    return ms !== null && ms >= now - 86400000;
  }).length;

  cache = { at: now, value: { items: items.slice(0, 8), badge } };
  return cache.value;
}

module.exports = {
  getNotifications,
  invalidateNotifications,
  _parseDbTime: parseDbTime,
  _resetCacheForTest: invalidateNotifications,
};
