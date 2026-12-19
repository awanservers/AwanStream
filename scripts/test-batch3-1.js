// scripts/test-batch3-1.js
// Dedicated verification test suite for Batch 3.1: Scheduler Hardening.
// Tests:
// 1. One-time schedule with expired stop_at is not executed after restart (reconcileOnBoot).
// 2. One-time schedule with unexpired stop_at still runs.
// 3. One-time schedule with NULL stop_at remains compatible.
// 4. Expired one-time schedule never calls startStream (Layer B tick protection).
// 5. Transient 'stopping' status recovered on boot.
// 6. Transient 'finishing' status recovered on boot.
// 7. Interrupted recurring schedule advances to next occurrence on boot.
// 8. Paused schedule is not restarted or rescheduled to pending on boot.
// 9. Error recurring without stop_at retains error for 30 mins (no instant wipe).
// 10. Normal recurring completion still reschedules.
// 11. Atomic claim prevents duplicate execution under race conditions.
// 12. Normal one-time schedule completes to 'done' without rescheduling.

const assert = require('assert');
const path = require('path');
const fs = require('fs');
const os = require('os');
const Database = require('better-sqlite3');

const scheduler = require('../src/scheduler');
const { computeNextOccurrence } = require('../src/scheduler/occurrence');

let totalTests = 0;
let passedTests = 0;
let failedTests = 0;

function check(label, condition, detail = '') {
  totalTests++;
  if (condition) {
    passedTests++;
    console.log(`  PASS  ${label}`);
  } else {
    failedTests++;
    console.error(`  FAIL  ${label}${detail ? ' -> ' + detail : ''}`);
  }
}

function createTestDb() {
  const dbPath = path.join(os.tmpdir(), `test-schedules-h-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');

  db.exec(`
    CREATE TABLE IF NOT EXISTS streams (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      video_id INTEGER,
      platform TEXT DEFAULT 'youtube',
      rtmp_url TEXT DEFAULT 'rtmp://127.0.0.1/live',
      stream_key TEXT DEFAULT 'testkey',
      loop_video INTEGER DEFAULT 1,
      status TEXT DEFAULT 'idle',
      audio_id INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS videos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      filename TEXT NOT NULL,
      status TEXT DEFAULT 'ready'
    );

    CREATE TABLE IF NOT EXISTS schedules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      stream_id INTEGER NOT NULL,
      start_at DATETIME NOT NULL,
      stop_at DATETIME,
      status TEXT NOT NULL DEFAULT 'pending',
      last_error TEXT,
      schedule_type TEXT NOT NULL DEFAULT 'daily',
      daily_time_start TEXT,
      daily_time_stop TEXT,
      mode_duration TEXT DEFAULT 'fixed',
      duration_hours REAL,
      repeat_days TEXT,
      date_range_start TEXT,
      date_range_end TEXT,
      playlist_pattern TEXT DEFAULT 'all',
      paused INTEGER NOT NULL DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);

  return { db, dbPath };
}

function createMockStreamManager(db) {
  let startCount = 0;
  let stopCount = 0;
  const running = new Set();

  return {
    get startCount() { return startCount; },
    get stopCount() { return stopCount; },
    isRunning: (id) => running.has(id),
    startStream: (stream, videoPath) => {
      startCount++;
      running.add(stream.id);
      db.prepare("UPDATE streams SET status='running' WHERE id=?").run(stream.id);
    },
    stopStream: (id) => {
      stopCount++;
      running.delete(id);
      db.prepare("UPDATE streams SET status='idle' WHERE id=?").run(id);
    },
  };
}

async function runTests() {
  console.log('=== AwanStream Batch 3.1 Scheduler Hardening Test Suite ===\n');
  const tz = 'Asia/Jakarta';

  // ---------------------------------------------------------------------------
  // [1] One-time schedule yang stop_at-nya sudah lewat tidak dijalankan setelah restart
  // ---------------------------------------------------------------------------
  console.log('[1] One-time schedule dengan expired stop_at tidak dijalankan setelah restart');
  {
    const { db, dbPath } = createTestDb();
    const mockSm = createMockStreamManager(db);

    db.prepare("INSERT INTO videos (id, title, filename) VALUES (1, 'V1', 'v1.mp4')").run();
    db.prepare("INSERT INTO streams (id, name, video_id) VALUES (1, 'S1', 1)").run();

    // Past schedule: start 2 hours ago, stop 1 hour ago
    const startIso = new Date('2026-11-05T01:00:00.000Z').toISOString();
    const stopIso = new Date('2026-11-05T02:00:00.000Z').toISOString();
    const nowIso = new Date('2026-11-05T03:00:00.000Z'); // 10:00 WIB

    db.prepare(`
      INSERT INTO schedules (id, stream_id, start_at, stop_at, status, schedule_type)
      VALUES (1, 1, ?, ?, 'pending', 'once')
    `).run(startIso, stopIso);

    // Boot reconciliation
    scheduler.reconcileOnBoot(db, tz, nowIso);

    const row = db.prepare('SELECT * FROM schedules WHERE id=1').get();
    check('reconcileOnBoot marks expired pending one-time schedule as done', row.status === 'done');
    check('records missed scheduled window in last_error', row.last_error === 'missed scheduled window during server downtime');

    // Run tick to verify it is NOT started
    scheduler.tick(db, mockSm, tz, nowIso);
    check('mockSm.startCount remains 0', mockSm.startCount === 0);

    db.close();
    try { fs.unlinkSync(dbPath); } catch (_) {}
  }

  // ---------------------------------------------------------------------------
  // [2] One-time schedule yang belum melewati stop_at tetap berjalan
  // ---------------------------------------------------------------------------
  console.log('\n[2] One-time schedule yang belum melewati stop_at tetap berjalan');
  {
    const { db, dbPath } = createTestDb();
    const mockSm = createMockStreamManager(db);

    db.prepare("INSERT INTO videos (id, title, filename) VALUES (1, 'V1', 'v1.mp4')").run();
    db.prepare("INSERT INTO streams (id, name, video_id) VALUES (1, 'S1', 1)").run();

    // Start 10 mins ago, stop in 50 mins
    const startIso = new Date('2026-11-05T02:50:00.000Z').toISOString();
    const stopIso = new Date('2026-11-05T03:50:00.000Z').toISOString();
    const now = new Date('2026-11-05T03:00:00.000Z');

    db.prepare(`
      INSERT INTO schedules (id, stream_id, start_at, stop_at, status, schedule_type)
      VALUES (1, 1, ?, ?, 'pending', 'once')
    `).run(startIso, stopIso);

    scheduler.reconcileOnBoot(db, tz, now);
    const afterBoot = db.prepare('SELECT * FROM schedules WHERE id=1').get();
    check('unexpired pending schedule remains pending after boot', afterBoot.status === 'pending');

    scheduler.tick(db, mockSm, tz, now);
    const afterTick = db.prepare('SELECT * FROM schedules WHERE id=1').get();
    check('tick starts the unexpired schedule', afterTick.status === 'started');
    check('mockSm.startCount is 1', mockSm.startCount === 1);

    db.close();
    try { fs.unlinkSync(dbPath); } catch (_) {}
  }

  // ---------------------------------------------------------------------------
  // [3] One-time schedule tanpa stop_at tetap kompatibel
  // ---------------------------------------------------------------------------
  console.log('\n[3] One-time schedule tanpa stop_at tetap kompatibel');
  {
    const { db, dbPath } = createTestDb();
    const mockSm = createMockStreamManager(db);

    db.prepare("INSERT INTO videos (id, title, filename) VALUES (1, 'V1', 'v1.mp4')").run();
    db.prepare("INSERT INTO streams (id, name, video_id) VALUES (1, 'S1', 1)").run();

    const startIso = new Date('2026-11-05T02:55:00.000Z').toISOString();
    const now = new Date('2026-11-05T03:00:00.000Z');

    db.prepare(`
      INSERT INTO schedules (id, stream_id, start_at, stop_at, status, schedule_type)
      VALUES (1, 1, ?, NULL, 'pending', 'once')
    `).run(startIso);

    scheduler.reconcileOnBoot(db, tz, now);
    const afterBoot = db.prepare('SELECT * FROM schedules WHERE id=1').get();
    check('schedule with null stop_at remains pending after boot', afterBoot.status === 'pending');

    scheduler.tick(db, mockSm, tz, now);
    const afterTick = db.prepare('SELECT * FROM schedules WHERE id=1').get();
    check('tick starts the schedule with null stop_at', afterTick.status === 'started');
    check('mockSm.startCount is 1', mockSm.startCount === 1);

    db.close();
    try { fs.unlinkSync(dbPath); } catch (_) {}
  }

  // ---------------------------------------------------------------------------
  // [4] Expired one-time schedule tidak pernah memanggil startStream (Layer B)
  // ---------------------------------------------------------------------------
  console.log('\n[4] Expired one-time schedule tidak pernah memanggil startStream (Layer B)');
  {
    const { db, dbPath } = createTestDb();
    const mockSm = createMockStreamManager(db);

    db.prepare("INSERT INTO videos (id, title, filename) VALUES (1, 'V1', 'v1.mp4')").run();
    db.prepare("INSERT INTO streams (id, name, video_id) VALUES (1, 'S1', 1)").run();

    // Expired schedule sitting in DB (skipping reconcileOnBoot to test tick directly)
    const startIso = new Date('2026-11-05T01:00:00.000Z').toISOString();
    const stopIso = new Date('2026-11-05T02:00:00.000Z').toISOString();
    const now = new Date('2026-11-05T03:00:00.000Z');

    db.prepare(`
      INSERT INTO schedules (id, stream_id, start_at, stop_at, status, schedule_type)
      VALUES (1, 1, ?, ?, 'pending', 'once')
    `).run(startIso, stopIso);

    scheduler.tick(db, mockSm, tz, now);
    check('tick Layer B rejects expired schedule (startCount == 0)', mockSm.startCount === 0);
    const row = db.prepare('SELECT * FROM schedules WHERE id=1').get();
    // Expired pending windows are closed by tick (done), never left as a
    // zombie 'pending' and never claimed as started.
    check('schedule was never claimed as started (closed as done)', row.status === 'done');

    db.close();
    try { fs.unlinkSync(dbPath); } catch (_) {}
  }

  // ---------------------------------------------------------------------------
  // [5] Status stopping dipulihkan saat boot
  // ---------------------------------------------------------------------------
  console.log('\n[5] Status stopping dipulihkan saat boot');
  {
    const { db, dbPath } = createTestDb();

    db.prepare("INSERT INTO videos (id, title, filename) VALUES (1, 'V1', 'v1.mp4')").run();
    db.prepare("INSERT INTO streams (id, name, video_id) VALUES (1, 'S1', 1)").run();
    db.prepare("INSERT INTO streams (id, name, video_id) VALUES (2, 'S2', 1)").run();

    const now = new Date('2026-11-05T05:00:00.000Z'); // 12:00 WIB

    // 1. One-time left in 'stopping'
    db.prepare(`
      INSERT INTO schedules (id, stream_id, start_at, stop_at, status, schedule_type)
      VALUES (1, 1, '2026-11-05T03:00:00.000Z', '2026-11-05T05:00:00.000Z', 'stopping', 'once')
    `).run();

    // 2. Recurring daily left in 'stopping'
    db.prepare(`
      INSERT INTO schedules (id, stream_id, start_at, stop_at, status, schedule_type, daily_time_start, daily_time_stop)
      VALUES (2, 2, '2026-11-05T03:00:00.000Z', '2026-11-05T05:00:00.000Z', 'stopping', 'daily', '10:00', '12:00')
    `).run();

    scheduler.reconcileOnBoot(db, tz, now);

    const sch1 = db.prepare('SELECT * FROM schedules WHERE id=1').get();
    const sch2 = db.prepare('SELECT * FROM schedules WHERE id=2').get();

    check('one-time in stopping transitions to error on boot', sch1.status === 'error');
    check('recurring in stopping reschedules to pending on boot', sch2.status === 'pending');
    check('recurring start_at advanced to next day (Nov 6)', sch2.start_at.includes('2026-11-06'));

    db.close();
    try { fs.unlinkSync(dbPath); } catch (_) {}
  }

  // ---------------------------------------------------------------------------
  // [6] Status finishing dipulihkan saat boot
  // ---------------------------------------------------------------------------
  console.log('\n[6] Status finishing dipulihkan saat boot');
  {
    const { db, dbPath } = createTestDb();

    db.prepare("INSERT INTO videos (id, title, filename) VALUES (1, 'V1', 'v1.mp4')").run();
    db.prepare("INSERT INTO streams (id, name, video_id) VALUES (1, 'S1', 1)").run();
    db.prepare("INSERT INTO streams (id, name, video_id) VALUES (2, 'S2', 1)").run();

    const now = new Date('2026-11-05T05:00:00.000Z');

    // 1. One-time left in 'finishing'
    db.prepare(`
      INSERT INTO schedules (id, stream_id, start_at, stop_at, status, schedule_type)
      VALUES (1, 1, '2026-11-05T03:00:00.000Z', '2026-11-05T05:00:00.000Z', 'finishing', 'once')
    `).run();

    // 2. Recurring daily left in 'finishing'
    db.prepare(`
      INSERT INTO schedules (id, stream_id, start_at, stop_at, status, schedule_type, daily_time_start, daily_time_stop)
      VALUES (2, 2, '2026-11-05T03:00:00.000Z', '2026-11-05T05:00:00.000Z', 'finishing', 'daily', '10:00', '12:00')
    `).run();

    scheduler.reconcileOnBoot(db, tz, now);

    const sch1 = db.prepare('SELECT * FROM schedules WHERE id=1').get();
    const sch2 = db.prepare('SELECT * FROM schedules WHERE id=2').get();

    check('one-time in finishing transitions to error on boot', sch1.status === 'error');
    check('recurring in finishing reschedules to pending on boot', sch2.status === 'pending');
    check('recurring start_at advanced to next day (Nov 6)', sch2.start_at.includes('2026-11-06'));

    db.close();
    try { fs.unlinkSync(dbPath); } catch (_) {}
  }

  // ---------------------------------------------------------------------------
  // [7] Recurring schedule yang terinterupsi menghitung occurrence berikutnya
  // ---------------------------------------------------------------------------
  console.log('\n[7] Recurring schedule yang terinterupsi menghitung occurrence berikutnya');
  {
    const { db, dbPath } = createTestDb();

    db.prepare("INSERT INTO videos (id, title, filename) VALUES (1, 'V1', 'v1.mp4')").run();
    db.prepare("INSERT INTO streams (id, name, video_id) VALUES (1, 'S1', 1)").run();

    const now = new Date('2026-11-05T04:00:00.000Z'); // 11:00 WIB (mid-stream)

    // Daily schedule 10:00 - 12:00 was 'started' when crash occurred
    db.prepare(`
      INSERT INTO schedules (id, stream_id, start_at, stop_at, status, schedule_type, daily_time_start, daily_time_stop)
      VALUES (1, 1, '2026-11-05T03:00:00.000Z', '2026-11-05T05:00:00.000Z', 'started', 'daily', '10:00', '12:00')
    `).run();

    scheduler.reconcileOnBoot(db, tz, now);

    const sch = db.prepare('SELECT * FROM schedules WHERE id=1').get();
    check('recurring schedule recovered to pending', sch.status === 'pending');
    check('start_at advanced to tomorrow 10:00 WIB (03:00 UTC Nov 6)', sch.start_at === '2026-11-06T03:00:00.000Z');

    db.close();
    try { fs.unlinkSync(dbPath); } catch (_) {}
  }

  // ---------------------------------------------------------------------------
  // [8] Paused schedule tidak dijalankan kembali
  // ---------------------------------------------------------------------------
  console.log('\n[8] Paused schedule tidak dijalankan kembali');
  {
    const { db, dbPath } = createTestDb();
    const mockSm = createMockStreamManager(db);

    db.prepare("INSERT INTO videos (id, title, filename) VALUES (1, 'V1', 'v1.mp4')").run();
    db.prepare("INSERT INTO streams (id, name, video_id) VALUES (1, 'S1', 1)").run();

    const now = new Date('2026-11-05T04:00:00.000Z');

    // Paused schedule in status 'cancelled'
    db.prepare(`
      INSERT INTO schedules (id, stream_id, start_at, stop_at, status, schedule_type, daily_time_start, daily_time_stop, paused)
      VALUES (1, 1, '2026-11-05T03:00:00.000Z', '2026-11-05T05:00:00.000Z', 'cancelled', 'daily', '10:00', '12:00', 1)
    `).run();

    scheduler.reconcileOnBoot(db, tz, now);
    const sch = db.prepare('SELECT * FROM schedules WHERE id=1').get();
    check('paused schedule remains cancelled after boot', sch.status === 'cancelled');

    scheduler.tick(db, mockSm, tz, now);
    check('mockSm.startCount is 0 for paused schedule', mockSm.startCount === 0);

    db.close();
    try { fs.unlinkSync(dbPath); } catch (_) {}
  }

  // ---------------------------------------------------------------------------
  // [9] Error recurring tanpa stop_at tidak langsung dihapus (Retention Policy)
  // ---------------------------------------------------------------------------
  console.log('\n[9] Error recurring tanpa stop_at tidak langsung dihapus (Retention Policy)');
  {
    const { db, dbPath } = createTestDb();

    db.prepare("INSERT INTO videos (id, title, filename) VALUES (1, 'V1', 'v1.mp4')").run();
    db.prepare("INSERT INTO streams (id, name, video_id) VALUES (1, 'S1', 1)").run();

    // Start was at 10:00:00 WIB (03:00:00 UTC). Error occurred.
    const startIso = '2026-11-05T03:00:00.000Z';
    db.prepare(`
      INSERT INTO schedules (id, stream_id, start_at, stop_at, status, schedule_type, daily_time_start, last_error)
      VALUES (1, 1, ?, NULL, 'error', 'daily', '10:00', 'RTMP Connection Refused')
    `).run(startIso);

    // Tick 15 seconds after error (10:00:15 WIB)
    const tick15s = new Date('2026-11-05T03:00:15.000Z');
    scheduler.tick(db, null, tz, tick15s);

    let row = db.prepare('SELECT * FROM schedules WHERE id=1').get();
    check('status remains error after 15s', row.status === 'error');
    check('last_error is retained after 15s', row.last_error === 'RTMP Connection Refused');

    // Tick 15 minutes after error (10:15:00 WIB)
    const tick15m = new Date('2026-11-05T03:15:00.000Z');
    scheduler.tick(db, null, tz, tick15m);

    row = db.prepare('SELECT * FROM schedules WHERE id=1').get();
    check('status remains error after 15 minutes', row.status === 'error');
    check('last_error is retained after 15 minutes', row.last_error === 'RTMP Connection Refused');

    // Tick 31 minutes after error (10:31:00 WIB - past 30 min retention window)
    const tick31m = new Date('2026-11-05T03:31:00.000Z');
    scheduler.tick(db, null, tz, tick31m);

    row = db.prepare('SELECT * FROM schedules WHERE id=1').get();
    check('status advances to pending after 30 min retention window', row.status === 'pending');
    check('start_at advanced to next day (Nov 6)', row.start_at === '2026-11-06T03:00:00.000Z');
    check('last_error cleared upon rescheduling', row.last_error === null);

    db.close();
    try { fs.unlinkSync(dbPath); } catch (_) {}
  }

  // ---------------------------------------------------------------------------
  // [10] Normal recurring completion tetap melakukan reschedule
  // ---------------------------------------------------------------------------
  console.log('\n[10] Normal recurring completion tetap melakukan reschedule');
  {
    const { db, dbPath } = createTestDb();
    const mockSm = createMockStreamManager(db);

    db.prepare("INSERT INTO videos (id, title, filename) VALUES (1, 'V1', 'v1.mp4')").run();
    db.prepare("INSERT INTO streams (id, name, video_id, status) VALUES (1, 'S1', 1, 'running')").run();

    // Scheduled 10:00 - 12:00, started and now stop_at arrives
    const stopTime = new Date('2026-11-05T05:00:00.000Z'); // 12:00 WIB
    db.prepare(`
      INSERT INTO schedules (id, stream_id, start_at, stop_at, status, schedule_type, daily_time_start, daily_time_stop)
      VALUES (1, 1, '2026-11-05T03:00:00.000Z', '2026-11-05T05:00:00.000Z', 'started', 'daily', '10:00', '12:00')
    `).run();

    scheduler.tick(db, mockSm, tz, stopTime);

    check('mockSm.stopStream was called on stop_at', mockSm.stopCount === 1);
    const sch = db.prepare('SELECT * FROM schedules WHERE id=1').get();
    check('schedule status is pending for next occurrence', sch.status === 'pending');
    check('start_at advanced to tomorrow', sch.start_at === '2026-11-06T03:00:00.000Z');
    check('stop_at advanced to tomorrow', sch.stop_at === '2026-11-06T05:00:00.000Z');

    db.close();
    try { fs.unlinkSync(dbPath); } catch (_) {}
  }

  // ---------------------------------------------------------------------------
  // [11] Atomic claim tetap mencegah duplicate execution
  // ---------------------------------------------------------------------------
  console.log('\n[11] Atomic claim tetap mencegah duplicate execution');
  {
    const { db, dbPath } = createTestDb();
    const mockSm = createMockStreamManager(db);

    db.prepare("INSERT INTO videos (id, title, filename) VALUES (1, 'V1', 'v1.mp4')").run();
    db.prepare("INSERT INTO streams (id, name, video_id) VALUES (1, 'S1', 1)").run();

    const now = new Date('2026-11-05T03:00:00.000Z');
    db.prepare(`
      INSERT INTO schedules (id, stream_id, start_at, stop_at, status, schedule_type)
      VALUES (1, 1, '2026-11-05T03:00:00.000Z', '2026-11-05T05:00:00.000Z', 'pending', 'once')
    `).run();

    // Call tick twice in sequence with the same timestamp
    scheduler.tick(db, mockSm, tz, now);
    scheduler.tick(db, mockSm, tz, now);

    check('startStream called exactly once (no duplicate claim)', mockSm.startCount === 1);

    db.close();
    try { fs.unlinkSync(dbPath); } catch (_) {}
  }

  // ---------------------------------------------------------------------------
  // [12] One-time schedule tetap berjalan normal
  // ---------------------------------------------------------------------------
  console.log('\n[12] One-time schedule tetap berjalan normal');
  {
    const { db, dbPath } = createTestDb();
    const mockSm = createMockStreamManager(db);

    db.prepare("INSERT INTO videos (id, title, filename) VALUES (1, 'V1', 'v1.mp4')").run();
    db.prepare("INSERT INTO streams (id, name, video_id) VALUES (1, 'S1', 1)").run();

    const startTime = new Date('2026-11-05T03:00:00.000Z');
    const stopTime = new Date('2026-11-05T05:00:00.000Z');

    db.prepare(`
      INSERT INTO schedules (id, stream_id, start_at, stop_at, status, schedule_type)
      VALUES (1, 1, '2026-11-05T03:00:00.000Z', '2026-11-05T05:00:00.000Z', 'pending', 'once')
    `).run();

    // 1. Tick at start time -> starts
    scheduler.tick(db, mockSm, tz, startTime);
    let sch = db.prepare('SELECT * FROM schedules WHERE id=1').get();
    check('one-time schedule starts when start_at arrives', sch.status === 'started');
    check('mockSm.startCount is 1', mockSm.startCount === 1);

    // 2. Tick at stop time -> stops and permanently marks done
    scheduler.tick(db, mockSm, tz, stopTime);
    sch = db.prepare('SELECT * FROM schedules WHERE id=1').get();
    check('one-time schedule stops when stop_at arrives', sch.status === 'done');
    check('mockSm.stopCount is 1', mockSm.stopCount === 1);

    // 3. Tick after stop time -> remains done, never reschedules
    const laterTime = new Date('2026-11-05T06:00:00.000Z');
    scheduler.tick(db, mockSm, tz, laterTime);
    sch = db.prepare('SELECT * FROM schedules WHERE id=1').get();
    check('one-time schedule remains done permanently', sch.status === 'done');

    db.close();
    try { fs.unlinkSync(dbPath); } catch (_) {}
  }

  // ---------------------------------------------------------------------------
  // Summary
  // ---------------------------------------------------------------------------
  console.log('\n=======================================================');
  console.log(`Batch 3.1 Test Results: ${passedTests} passed, ${failedTests} failed (Total: ${totalTests})`);
  console.log('=======================================================');

  if (failedTests > 0) {
    process.exit(1);
  }
}

runTests().catch((err) => {
  console.error('Unhandled test runner error:', err);
  process.exit(1);
});

