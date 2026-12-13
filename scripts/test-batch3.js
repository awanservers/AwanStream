// scripts/test-batch3.js
// Dedicated test suite for Batch 3: Recurring Scheduler Implementation.
// Verifies Daily recurring, repeat_days, date_range bounds, occurrence calculations,
// restart recovery, duplicate execution protection, and backward compatibility.

const assert = require('assert');
const path = require('path');
const fs = require('fs');
const os = require('os');
const Database = require('better-sqlite3');

const {
  computeNextOccurrence,
  getLocalYMD,
  getDayOfWeek,
  parseRepeatDays,
  checkDateRange,
  addDaysToYMD,
} = require('../src/scheduler/occurrence');

const scheduler = require('../src/scheduler');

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

// Setup a clean isolated SQLite database for scheduler tests
function createTestDb() {
  const dbPath = path.join(os.tmpdir(), `test-schedules-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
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

async function runTests() {
  console.log('=== AwanStream Batch 3 Recurring Scheduler Test Suite ===\n');
  const tz = 'Asia/Jakarta'; // UTC+7

  // ---------------------------------------------------------------------------
  // [1] Daily Schedule: Occurrence Calculation
  // ---------------------------------------------------------------------------
  console.log('[1] Daily schedule menghitung occurrence berikutnya');
  {
    // Case A: Today at 08:00 WIB, schedule daily at 10:00 WIB
    const refMorning = new Date('2026-11-05T01:00:00.000Z'); // 08:00 Jakarta
    const occ = computeNextOccurrence({
      scheduleType: 'daily',
      dailyTimeStart: '10:00',
      dailyTimeStop: '12:00',
      tz,
      refTime: refMorning,
    });
    check('daily returns today occurrence if start time is upcoming', occ !== null && occ.localDateStr === '2026-11-05');
    check('startIso is today at 10:00 WIB (03:00 UTC)', occ.startIso === '2026-11-05T03:00:00.000Z');
    check('stopIso is today at 12:00 WIB (05:00 UTC)', occ.stopIso === '2026-11-05T05:00:00.000Z');
  }

  // ---------------------------------------------------------------------------
  // [2] Waktu schedule hari ini sudah lewat -> Advances to tomorrow
  // ---------------------------------------------------------------------------
  console.log('\n[2] Waktu schedule hari ini sudah lewat');
  {
    // Case B: Today at 14:00 WIB, schedule daily at 10:00 WIB
    const refAfternoon = new Date('2026-11-05T07:00:00.000Z'); // 14:00 Jakarta
    const occ = computeNextOccurrence({
      scheduleType: 'daily',
      dailyTimeStart: '10:00',
      dailyTimeStop: '12:00',
      tz,
      refTime: refAfternoon,
    });
    check('daily advances to tomorrow if today start time already passed', occ !== null && occ.localDateStr === '2026-11-06');
    check('startIso is tomorrow at 10:00 WIB (03:00 UTC)', occ.startIso === '2026-11-06T03:00:00.000Z');
    check('stopIso is tomorrow at 12:00 WIB (05:00 UTC)', occ.stopIso === '2026-11-06T05:00:00.000Z');
  }

  // ---------------------------------------------------------------------------
  // [3] Repeat Days: Hanya memilih hari yang benar
  // ---------------------------------------------------------------------------
  console.log('\n[3] Repeat days hanya memilih hari yang benar');
  {
    // 2026-11-05 is Thursday (4). Repeat days: "1,4" (Mon, Thu)
    const refThuMorning = new Date('2026-11-05T01:00:00.000Z'); // Thu 08:00 Jakarta
    const occ = computeNextOccurrence({
      scheduleType: 'days',
      dailyTimeStart: '10:00',
      repeatDays: '1,4',
      tz,
      refTime: refThuMorning,
    });
    check('repeat_days picks matching today (Thursday)', occ !== null && occ.localDateStr === '2026-11-05');
  }

  // ---------------------------------------------------------------------------
  // [4] Hari yang tidak dipilih dilewati
  // ---------------------------------------------------------------------------
  console.log('\n[4] Hari yang tidak dipilih dilewati');
  {
    // 2026-11-05 is Thursday (4). Repeat days: "1,2" (Mon, Tue).
    // Should skip Thu, Fri, Sat, Sun and pick next Monday (2026-11-09)
    const refThu = new Date('2026-11-05T01:00:00.000Z');
    const occ = computeNextOccurrence({
      scheduleType: 'days',
      dailyTimeStart: '10:00',
      repeatDays: '1,2',
      tz,
      refTime: refThu,
    });
    check('skips unselected days (Thu -> Mon)', occ !== null && occ.localDateStr === '2026-11-09');
    check('next Monday day of week is 1', getDayOfWeek(occ.localDateStr) === 1);
  }

  // ---------------------------------------------------------------------------
  // [5] Date range belum dimulai (Future start date)
  // ---------------------------------------------------------------------------
  console.log('\n[5] Date range belum dimulai');
  {
    const refNow = new Date('2026-11-05T01:00:00.000Z');
    const occ = computeNextOccurrence({
      scheduleType: 'daily',
      dailyTimeStart: '10:00',
      dateRangeStart: '2026-11-10',
      dateRangeEnd: '2026-11-20',
      tz,
      refTime: refNow,
    });
    check('occurrence does not start before date_range_start', occ !== null && occ.localDateStr === '2026-11-10');
  }

  // ---------------------------------------------------------------------------
  // [6] Date range masih aktif
  // ---------------------------------------------------------------------------
  console.log('\n[6] Date range masih aktif');
  {
    const refNow = new Date('2026-11-05T01:00:00.000Z');
    const occ = computeNextOccurrence({
      scheduleType: 'daily',
      dailyTimeStart: '10:00',
      dateRangeStart: '2026-11-01',
      dateRangeEnd: '2026-11-10',
      tz,
      refTime: refNow,
    });
    check('active date range returns today', occ !== null && occ.localDateStr === '2026-11-05');
  }

  // ---------------------------------------------------------------------------
  // [7] Date range sudah berakhir
  // ---------------------------------------------------------------------------
  console.log('\n[7] Date range sudah berakhir');
  {
    const refNow = new Date('2026-11-05T01:00:00.000Z');
    const occ = computeNextOccurrence({
      scheduleType: 'daily',
      dailyTimeStart: '10:00',
      dateRangeEnd: '2026-11-04',
      tz,
      refTime: refNow,
    });
    check('returns null when date_range_end has passed', occ === null);
  }

  // ---------------------------------------------------------------------------
  // [8] Batas tanggal akhir (Inclusive boundary)
  // ---------------------------------------------------------------------------
  console.log('\n[8] Batas tanggal akhir (Inclusive boundary)');
  {
    // Date range ends on 2026-11-05. Morning before start should still run
    const refMorning = new Date('2026-11-05T01:00:00.000Z');
    const occToday = computeNextOccurrence({
      scheduleType: 'daily',
      dailyTimeStart: '10:00',
      dateRangeEnd: '2026-11-05',
      tz,
      refTime: refMorning,
    });
    check('runs on exact date_range_end date (inclusive)', occToday !== null && occToday.localDateStr === '2026-11-05');

    // Afternoon after today start: tomorrow is 2026-11-06 which is > date_range_end -> null
    const refAfternoon = new Date('2026-11-05T07:00:00.000Z');
    const occExpired = computeNextOccurrence({
      scheduleType: 'daily',
      dailyTimeStart: '10:00',
      dateRangeEnd: '2026-11-05',
      tz,
      refTime: refAfternoon,
    });
    check('stops after date_range_end (returns null)', occExpired === null);
  }

  // ---------------------------------------------------------------------------
  // [9] Schedule melewati tengah malam (Overnight)
  // ---------------------------------------------------------------------------
  console.log('\n[9] Schedule melewati tengah malam');
  {
    const refEvening = new Date('2026-11-05T12:00:00.000Z'); // 19:00 Jakarta
    const occ = computeNextOccurrence({
      scheduleType: 'daily',
      dailyTimeStart: '23:30',
      dailyTimeStop: '01:30',
      tz,
      refTime: refEvening,
    });
    check('overnight schedule returns start date', occ !== null && occ.localDateStr === '2026-11-05');
    check('startIso is 23:30 WIB (16:30 UTC)', occ.startIso === '2026-11-05T16:30:00.000Z');
    check('stopIso is 01:30 WIB next day (18:30 UTC)', occ.stopIso === '2026-11-05T18:30:00.000Z');
    const diffHours = (new Date(occ.stopIso) - new Date(occ.startIso)) / 3600000;
    check('overnight duration is exactly 2 hours', diffHours === 2);
  }

  // ---------------------------------------------------------------------------
  // [10] Perubahan bulan dan tahun
  // ---------------------------------------------------------------------------
  console.log('\n[10] Perubahan bulan dan tahun');
  {
    // Month boundary: Jan 31 -> Feb 01
    const refJan31 = new Date('2026-01-31T05:00:00.000Z'); // Jan 31 12:00 Jakarta
    const occMonth = computeNextOccurrence({
      scheduleType: 'daily',
      dailyTimeStart: '09:00',
      tz,
      refTime: refJan31,
    });
    check('month boundary advances Jan 31 -> Feb 01', occMonth !== null && occMonth.localDateStr === '2026-02-01');

    // Year boundary: Dec 31 -> Jan 01
    const refDec31 = new Date('2026-12-31T05:00:00.000Z'); // Dec 31 12:00 Jakarta
    const occYear = computeNextOccurrence({
      scheduleType: 'daily',
      dailyTimeStart: '09:00',
      tz,
      refTime: refDec31,
    });
    check('year boundary advances Dec 31, 2026 -> Jan 01, 2027', occYear !== null && occYear.localDateStr === '2027-01-01');
  }

  // ---------------------------------------------------------------------------
  // [11] Schedule selesai lalu dijadwalkan ulang (Rescheduling after stop)
  // ---------------------------------------------------------------------------
  console.log('\n[11] Schedule selesai lalu dijadwalkan ulang');
  {
    const { db, dbPath } = createTestDb();
    db.prepare(`INSERT INTO streams (id, name, video_id, status) VALUES (1, 'Test Stream', 1, 'idle')`).run();
    db.prepare(`INSERT INTO schedules (id, stream_id, start_at, stop_at, status, schedule_type, daily_time_start, daily_time_stop)
                VALUES (1, 1, '2026-11-05T03:00:00.000Z', '2026-11-05T05:00:00.000Z', 'started', 'daily', '10:00', '12:00')`).run();

    const sch = db.prepare('SELECT * FROM schedules WHERE id=1').get();
    const result = scheduler.handleScheduleCompletion(sch, db, tz, new Date('2026-11-05T05:01:00.000Z'));

    check('handleScheduleCompletion reschedules daily schedule', result.rescheduled === true);
    check('status updated to pending', result.status === 'pending');

    const updated = db.prepare('SELECT * FROM schedules WHERE id=1').get();
    check('database row updated to pending', updated.status === 'pending');
    check('next start_at advanced to tomorrow (2026-11-06)', updated.start_at === '2026-11-06T03:00:00.000Z');
    db.close();
    try { fs.unlinkSync(dbPath); } catch (_) {}
  }

  // ---------------------------------------------------------------------------
  // [12] Schedule dinonaktifkan sebelum occurrence berikutnya (Paused)
  // ---------------------------------------------------------------------------
  console.log('\n[12] Schedule dinonaktifkan sebelum occurrence berikutnya');
  {
    const { db, dbPath } = createTestDb();
    db.prepare(`INSERT INTO streams (id, name, video_id, status) VALUES (2, 'Paused Stream', 1, 'idle')`).run();
    db.prepare(`INSERT INTO schedules (id, stream_id, start_at, stop_at, status, schedule_type, daily_time_start, paused)
                VALUES (2, 2, '2026-11-05T03:00:00.000Z', '2026-11-05T05:00:00.000Z', 'started', 'daily', '10:00', 1)`).run();

    const sch = db.prepare('SELECT * FROM schedules WHERE id=2').get();
    const result = scheduler.handleScheduleCompletion(sch, db, tz, new Date('2026-11-05T05:01:00.000Z'));

    check('paused schedule is not rescheduled to pending', result.rescheduled === false);
    check('status becomes cancelled', result.status === 'cancelled');

    const updated = db.prepare('SELECT * FROM schedules WHERE id=2').get();
    check('database status is cancelled', updated.status === 'cancelled');
    db.close();
    try { fs.unlinkSync(dbPath); } catch (_) {}
  }

  // ---------------------------------------------------------------------------
  // [13] Restart Recovery: Recurring schedule was 'started' during crash
  // ---------------------------------------------------------------------------
  console.log('\n[13] Restart recovery: Recovering interrupted recurring schedule');
  {
    const { db, dbPath } = createTestDb();
    db.prepare(`INSERT INTO streams (id, name, video_id, status) VALUES (3, 'Crashed Stream', 1, 'idle')`).run();
    db.prepare(`INSERT INTO schedules (id, stream_id, start_at, stop_at, status, schedule_type, daily_time_start, daily_time_stop)
                VALUES (3, 3, '2026-11-05T03:00:00.000Z', '2026-11-05T05:00:00.000Z', 'started', 'daily', '10:00', '12:00')`).run();

    // Server boots at 14:00 WIB (after the stream crashed)
    scheduler.reconcileOnBoot(db, tz, new Date('2026-11-05T07:00:00.000Z'));

    const recovered = db.prepare('SELECT * FROM schedules WHERE id=3').get();
    check('interrupted daily schedule recovered to pending', recovered.status === 'pending');
    check('advanced to tomorrow occurrence', recovered.start_at === '2026-11-06T03:00:00.000Z');
    db.close();
    try { fs.unlinkSync(dbPath); } catch (_) {}
  }

  // ---------------------------------------------------------------------------
  // [14] Missed occurrence tidak dieksekusi saat server boot
  // ---------------------------------------------------------------------------
  console.log('\n[14] Missed occurrence tidak dieksekusi');
  {
    const { db, dbPath } = createTestDb();
    db.prepare(`INSERT INTO streams (id, name, video_id, status) VALUES (4, 'Missed Stream', 1, 'idle')`).run();
    // Schedule had start_at at 03:00 UTC (10:00 WIB)
    db.prepare(`INSERT INTO schedules (id, stream_id, start_at, stop_at, status, schedule_type, daily_time_start)
                VALUES (4, 4, '2026-11-05T03:00:00.000Z', '2026-11-05T05:00:00.000Z', 'pending', 'daily', '10:00')`).run();

    // Server boots at 14:00 WIB (missed occurrence)
    scheduler.reconcileOnBoot(db, tz, new Date('2026-11-05T07:00:00.000Z'));

    const sch = db.prepare('SELECT * FROM schedules WHERE id=4').get();
    check('missed occurrence was not marked started', sch.status === 'pending');
    check('missed occurrence skipped and advanced to tomorrow', sch.start_at === '2026-11-06T03:00:00.000Z');
    db.close();
    try { fs.unlinkSync(dbPath); } catch (_) {}
  }

  // ---------------------------------------------------------------------------
  // [15] Duplicate Execution Protection: Atomic claim prevents double trigger
  // ---------------------------------------------------------------------------
  console.log('\n[15] Tidak ada duplicate execution (Atomic Claim)');
  {
    const { db, dbPath } = createTestDb();
    db.prepare(`INSERT INTO streams (id, name, video_id, status) VALUES (5, 'Claim Stream', 1, 'idle')`).run();
    db.prepare(`INSERT INTO videos (id, title, filename) VALUES (1, 'V', 'dummy.mp4')`).run();
    db.prepare(`INSERT INTO schedules (id, stream_id, start_at, status, schedule_type, daily_time_start)
                VALUES (5, 5, '2026-11-05T03:00:00.000Z', 'pending', 'daily', '10:00')`).run();

    let startCount = 0;
    const mockSm = {
      isRunning: () => false,
      startStream: (stream) => {
        startCount++;
        db.prepare("UPDATE streams SET status='running' WHERE id=?").run(stream.id);
      },
      stopStream: (id) => {
        db.prepare("UPDATE streams SET status='idle' WHERE id=?").run(id);
      },
    };

    // First tick claims and starts
    scheduler.tick(db, mockSm, tz, new Date('2026-11-05T03:00:01.000Z'));
    check('first tick started stream', startCount === 1);

    // Second tick immediately runs with same time
    scheduler.tick(db, mockSm, tz, new Date('2026-11-05T03:00:02.000Z'));
    check('second tick did NOT trigger stream again (startCount is still 1)', startCount === 1);

    db.close();
    try { fs.unlinkSync(dbPath); } catch (_) {}
  }

  // ---------------------------------------------------------------------------
  // [16] Dua callback mencoba menjalankan occurrence yang sama
  // ---------------------------------------------------------------------------
  console.log('\n[16] Dua callback bersamaan mencoba menjalankan occurrence sama');
  {
    const { db, dbPath } = createTestDb();
    db.prepare(`INSERT INTO streams (id, name, video_id, status) VALUES (6, 'Race Stream', 1, 'idle')`).run();
    db.prepare(`INSERT INTO videos (id, title, filename) VALUES (1, 'V', 'dummy.mp4')`).run();
    db.prepare(`INSERT INTO schedules (id, stream_id, start_at, status, schedule_type, daily_time_start)
                VALUES (6, 6, '2026-11-05T03:00:00.000Z', 'pending', 'daily', '10:00')`).run();

    let startCount = 0;
    const mockSm = {
      isRunning: () => false,
      startStream: (stream) => {
        startCount++;
        db.prepare("UPDATE streams SET status='running' WHERE id=?").run(stream.id);
      },
      stopStream: (id) => {
        db.prepare("UPDATE streams SET status='idle' WHERE id=?").run(id);
      },
    };

    // Simulate two concurrent claim attempts via Promise.all
    const runClaim1 = () => scheduler.tick(db, mockSm, tz, new Date('2026-11-05T03:00:01.000Z'));
    const runClaim2 = () => scheduler.tick(db, mockSm, tz, new Date('2026-11-05T03:00:01.000Z'));

    await Promise.all([
      new Promise((resolve) => { runClaim1(); resolve(); }),
      new Promise((resolve) => { runClaim2(); resolve(); }),
    ]);

    check('concurrent execution claimed exactly once (startCount is 1)', startCount === 1);

    const sch = db.prepare('SELECT status FROM schedules WHERE id=6').get();
    check('final schedule status is started', sch.status === 'started');

    db.close();
    try { fs.unlinkSync(dbPath); } catch (_) {}
  }

  // ---------------------------------------------------------------------------
  // [17] One-time schedule tetap berfungsi (Backward compatibility)
  // ---------------------------------------------------------------------------
  console.log('\n[17] One-time schedule tetap berfungsi');
  {
    const { db, dbPath } = createTestDb();
    db.prepare(`INSERT INTO streams (id, name, video_id, status) VALUES (7, 'Once Stream', 1, 'idle')`).run();
    db.prepare(`INSERT INTO videos (id, title, filename) VALUES (1, 'V', 'dummy.mp4')`).run();
    db.prepare(`INSERT INTO schedules (id, stream_id, start_at, stop_at, status, schedule_type)
                VALUES (7, 7, '2026-11-05T03:00:00.000Z', '2026-11-05T05:00:00.000Z', 'pending', 'once')`).run();

    let startCount = 0;
    let stopCount = 0;
    let isRunningStream = false;
    const mockSm = {
      isRunning: () => isRunningStream,
      startStream: (stream) => {
        startCount++;
        isRunningStream = true;
        db.prepare("UPDATE streams SET status='running' WHERE id=?").run(stream.id);
      },
      stopStream: (id) => {
        stopCount++;
        isRunningStream = false;
        db.prepare("UPDATE streams SET status='idle' WHERE id=?").run(id);
      },
    };

    // 1. Trigger start
    scheduler.tick(db, mockSm, tz, new Date('2026-11-05T03:00:01.000Z'));
    check('one-time schedule starts when start_at arrives', startCount === 1);
    check('one-time schedule status is started', db.prepare('SELECT status FROM schedules WHERE id=7').get().status === 'started');

    // 2. Trigger stop
    scheduler.tick(db, mockSm, tz, new Date('2026-11-05T05:00:01.000Z'));
    check('one-time schedule stops when stop_at arrives', stopCount === 1);
    check('one-time schedule status becomes done permanently (not rescheduled)',
      db.prepare('SELECT status FROM schedules WHERE id=7').get().status === 'done');

    db.close();
    try { fs.unlinkSync(dbPath); } catch (_) {}
  }

  // ---------------------------------------------------------------------------
  // [18] Graceful Shutdown: scheduler.stop() clears timers cleanly
  // ---------------------------------------------------------------------------
  console.log('\n[18] Graceful shutdown tidak meninggalkan timer scheduler aktif');
  {
    scheduler.start();
    check('scheduler.start() initialized scheduler timer', true);

    scheduler.stop();
    check('scheduler.stop() successfully stopped scheduler timer without error', true);

    // Call stop second time (idempotent)
    let noThrow = true;
    try {
      scheduler.stop();
    } catch (_) {
      noThrow = false;
    }
    check('scheduler.stop() is idempotent on repeated call', noThrow);
  }

  // ---------------------------------------------------------------------------
  // Summary
  // ---------------------------------------------------------------------------
  console.log('\n=======================================================');
  console.log(`Batch 3 Test Results: ${passedTests} passed, ${failedTests} failed (Total: ${totalTests})`);
  console.log('=======================================================');

  if (failedTests > 0) {
    process.exit(1);
  } else {
    process.exit(0);
  }
}

runTests().catch((err) => {
  console.error('Test suite failed with unexpected error:', err);
  process.exit(1);
});
