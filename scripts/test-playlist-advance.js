// Regression test: a playlist stream must not resurrect after the user
// stops or deletes it in the ~1s window between one video ending and
// the next one starting (advancePlaylist's delayed startStream).
// Also checks the normal advance still starts the next video.
// Exits non-zero on the first failure so CI actually gates on it.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { db, ensureSchema } = require('../src/db');
const streamManager = require('../src/streamManager');

ensureSchema();

const uploadDir = path.join(__dirname, '..', 'public', 'uploads');
const logsDir = path.join(__dirname, '..', 'logs');
fs.mkdirSync(uploadDir, { recursive: true });
fs.mkdirSync(logsDir, { recursive: true });

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const stamp = `${process.pid}-${Date.now()}`;
const created = { streams: [], playlists: [], videos: [], files: [] };

function makePlaylistStream(label) {
  const videoIds = [1, 2].map((n) => {
    const filename = `test-advance-${stamp}-${label}-${n}.mp4`;
    const filePath = path.join(uploadDir, filename);
    fs.writeFileSync(filePath, 'not-a-real-video');
    created.files.push(filePath);
    const info = db.prepare(
      "INSERT INTO videos (title, filename, status) VALUES (?, ?, 'ready')"
    ).run(`advance ${label} ${n}`, filename);
    const id = Number(info.lastInsertRowid);
    created.videos.push(id);
    return id;
  });
  const playlistInfo = db.prepare(
    "INSERT INTO playlists (name, loop_playlist, shuffle, type) VALUES (?, 0, 0, 'video')"
  ).run(`advance ${label}`);
  const playlistId = Number(playlistInfo.lastInsertRowid);
  created.playlists.push(playlistId);
  videoIds.forEach((videoId, position) => {
    db.prepare(
      'INSERT INTO playlist_items (playlist_id, video_id, position) VALUES (?, ?, ?)'
    ).run(playlistId, videoId, position);
  });
  const streamInfo = db.prepare(`
    INSERT INTO streams (name, video_id, playlist_id, platform, rtmp_url, stream_key, loop_video, status)
    VALUES (?, ?, ?, 'custom', 'rtmp://127.0.0.1:1/live', 'testkey', 0, 'running')
  `).run(`advance ${label}`, videoIds[0], playlistId);
  const streamId = Number(streamInfo.lastInsertRowid);
  created.streams.push(streamId);
  return db.prepare('SELECT * FROM streams WHERE id=?').get(streamId);
}

async function main() {
  console.log('test-playlist-advance');

  // 1. Stop during the advance window: next video must never start.
  const stopped = makePlaylistStream('stop');
  assert.strictEqual(streamManager.advancePlaylist(stopped), true);
  streamManager.stopStream(stopped.id);
  await sleep(1400);
  assert.strictEqual(streamManager.isRunning(stopped.id), false,
    'stream resurrected after stop during playlist advance');
  assert.strictEqual(
    db.prepare('SELECT status FROM streams WHERE id=?').get(stopped.id).status,
    'idle'
  );
  console.log('  ok - stop during advance window does not resurrect');

  // 2. Delete during the advance window: no orphan ffmpeg may start.
  const deleted = makePlaylistStream('delete');
  assert.strictEqual(streamManager.advancePlaylist(deleted), true);
  db.prepare('DELETE FROM streams WHERE id=?').run(deleted.id);
  await sleep(1400);
  assert.strictEqual(streamManager.isRunning(deleted.id), false,
    'orphan stream started after delete during playlist advance');
  console.log('  ok - delete during advance window does not resurrect');

  // 3. Untouched advance still starts the next video.
  const normal = makePlaylistStream('normal');
  assert.strictEqual(streamManager.advancePlaylist(normal), true);
  // File tes bukan video asli, ffmpeg bisa mati sebelum polling melihat
  // running di runner lambat. Bukti advance jalan: video_id pindah ke item
  // berikutnya (atau sempat running).
  let started = false;
  for (let i = 0; i < 200 && !started; i++) {
    await sleep(50);
    const row = db.prepare('SELECT video_id FROM streams WHERE id=?').get(normal.id);
    started = streamManager.isRunning(normal.id) || (row && row.video_id !== normal.video_id);
  }
  assert.strictEqual(started, true, 'normal playlist advance did not start next video');
  streamManager.stopStream(normal.id);
  await sleep(300);
  assert.strictEqual(streamManager.isRunning(normal.id), false);
  console.log('  ok - normal advance still starts the next video');

  console.log('test-playlist-advance: 3 passed');
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => {
    for (const id of created.streams) {
      try { streamManager.stopStream(id); } catch (_) {}
      try { db.prepare('DELETE FROM streams WHERE id=?').run(id); } catch (_) {}
      for (const suffix of ['.log', '.log.old']) {
        try { fs.unlinkSync(path.join(logsDir, `stream-${id}${suffix}`)); } catch (_) {}
      }
    }
    for (const id of created.playlists) {
      try { db.prepare('DELETE FROM playlists WHERE id=?').run(id); } catch (_) {}
    }
    for (const id of created.videos) {
      try { db.prepare('DELETE FROM videos WHERE id=?').run(id); } catch (_) {}
    }
    for (const file of created.files) {
      try { fs.unlinkSync(file); } catch (_) {}
    }
  });
