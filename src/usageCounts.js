'use strict';
// Hitung pemakaian file oleh jadwal aktif dan stream yang sedang jalan.
// Jadwal selesai/dibatalkan tidak dihitung; jadwal pause tetap dihitung
// karena file-nya masih terikat. Referensi bisa langsung di streams
// (video_id/audio_id) atau lewat playlist yang dipakai stream.
const { db } = require('./db');

const KINDS = {
  video: {
    direct: 's.video_id',
    viaPlaylist: `EXISTS (SELECT 1 FROM playlist_items pi
      WHERE pi.playlist_id = s.playlist_id AND pi.video_id = ?)`,
  },
  audio: {
    direct: 's.audio_id',
    viaPlaylist: `EXISTS (SELECT 1 FROM playlist_audio_items pai
      WHERE pai.playlist_id = s.playlist_id AND pai.audio_id = ?)`,
  },
};

function countFor(kind, id) {
  const k = KINDS[kind];
  const match = `(${k.direct} = ? OR ${k.viaPlaylist})`;
  const schedules = db.prepare(`
    SELECT COUNT(DISTINCT sc.id) AS c
    FROM schedules sc JOIN streams s ON s.id = sc.stream_id
    WHERE sc.status NOT IN ('done', 'cancelled') AND ${match}
  `).get(id, id).c;
  const running = db.prepare(`
    SELECT COUNT(*) AS c FROM streams s
    WHERE s.status = 'running' AND ${match}
  `).get(id, id).c;
  return { schedules, running };
}

// Tambahkan usage_schedule_count + usage_running_count ke tiap baris.
function annotateUsage(kind, rows) {
  for (const row of rows || []) {
    try {
      const c = countFor(kind, row.id);
      row.usage_schedule_count = c.schedules;
      row.usage_running_count = c.running;
    } catch (_) {
      row.usage_schedule_count = 0;
      row.usage_running_count = 0;
    }
  }
  return rows;
}

module.exports = { annotateUsage };
