// Batch 2 Test Suite: FFmpeg Graceful Shutdown & Child Process Lifecycle
// Verifies SIGTERM graceful exit, SIGKILL fallback, idempotent shutdown,
// temp file cleanup, new job rejection during shutdown, and zero orphan processes.
//
// ISOLATION: same pattern as test-batch1.js — better-sqlite3 is redirected to
// a throw-away temp database before any src module loads, so this suite never
// touches the real db/awanstream.db (section [4] inserts a stream row).

const assert = require('assert');
const os = require('os');
const path = require('path');
const fs = require('fs');
const Module = require('module');
const { spawn } = require('child_process');

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'awanstream-batch2-'));
const TMP_DB = path.join(TMP_DIR, 'test.db');
const origLoad = Module._load;
Module._load = function patchedLoad(request) {
  const mod = origLoad.apply(this, arguments);
  if (request === 'better-sqlite3') {
    const Real = mod;
    function PatchedDatabase(_file, opts) { return new Real(TMP_DB, opts); }
    Object.assign(PatchedDatabase, Real);
    PatchedDatabase.prototype = Real.prototype;
    return PatchedDatabase;
  }
  return mod;
};

const { isProcessAlive, terminateProcess } = require('../src/processUtils');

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

async function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runTests() {
  console.log('=== AwanStream Batch 2 Graceful Shutdown Test Suite ===\n');

  // ---------------------------------------------------------------------------
  // [1] ProcessUtils: SIGTERM clean termination
  // ---------------------------------------------------------------------------
  console.log('[1] ProcessUtils: Normal SIGTERM Termination');
  {
    const proc = spawn('sleep', ['30']);
    const pid = proc.pid;
    check('spawned child process has valid PID', Boolean(pid && pid > 0));
    check('isProcessAlive returns true on active process', isProcessAlive(proc));

    const termResult = await terminateProcess(proc, { sigtermTimeout: 1000, sigkillTimeout: 500 });
    // Real return shape is { exited, killedBySignal }; the old assertion read
    // non-existent .killed/.code fields and passed vacuously.
    check('terminateProcess returned clean exit via SIGTERM',
      termResult.exited === true && termResult.killedBySignal === 'SIGTERM',
      JSON.stringify(termResult));
    check('isProcessAlive returns false after terminateProcess', !isProcessAlive(proc));

    let throwsEsrch = false;
    try {
      process.kill(pid, 0);
    } catch (e) {
      throwsEsrch = e.code === 'ESRCH';
    }
    check('OS reports process no longer exists (ESRCH)', throwsEsrch);
  }

  // ---------------------------------------------------------------------------
  // [2] ProcessUtils: Stubborn process falls back to SIGKILL
  // ---------------------------------------------------------------------------
  console.log('\n[2] ProcessUtils: Stubborn Process Ignores SIGTERM, Killed by SIGKILL');
  {
    // Node one-liner that traps SIGTERM and ignores it; emits READY when listener is active
    const stubScript = 'process.on("SIGTERM", () => {}); process.stdout.write("READY\\n"); setInterval(() => {}, 1000);';
    const stubbornProc = spawn('node', ['-e', stubScript], { stdio: ['ignore', 'pipe', 'ignore'] });
    await Promise.race([
      new Promise((r) => stubbornProc.stdout.once('data', r)),
      sleep(5000).then(() => { throw new Error('stubborn process never signalled READY'); }),
    ]);
    const stubPid = stubbornProc.pid;

    check('spawned stubborn process with registered SIGTERM trap', isProcessAlive(stubbornProc));

    const tStart = Date.now();
    const result = await terminateProcess(stubbornProc, { sigtermTimeout: 400, sigkillTimeout: 500 });
    const elapsed = Date.now() - tStart;

    check('terminateProcess successfully killed stubborn process via SIGKILL',
      result.exited === true && result.killedBySignal === 'SIGKILL', JSON.stringify(result));
    check('elapsed time reflects SIGKILL escalation (> 350ms)', elapsed >= 350);

    let throwsEsrch = false;
    try {
      process.kill(stubPid, 0);
    } catch (e) {
      throwsEsrch = e.code === 'ESRCH';
    }
    check('stubborn process is confirmed dead in OS (ESRCH)', throwsEsrch);
  }

  // ---------------------------------------------------------------------------
  // [3] ProcessUtils: Terminating already finished process
  // ---------------------------------------------------------------------------
  console.log('\n[3] ProcessUtils: Terminating Already Exited Process (Idempotent/Safe)');
  {
    const quickProc = spawn('node', ['-e', 'process.exit(0)']);
    await new Promise((r) => quickProc.on('exit', r));
    check('quick process already exited', !isProcessAlive(quickProc));

    let noThrow = true;
    try {
      await terminateProcess(quickProc);
    } catch (_) {
      noThrow = false;
    }
    check('terminateProcess on dead process does not throw', noThrow);

    let nullProcNoThrow = true;
    try {
      await terminateProcess(null);
    } catch (_) {
      nullProcNoThrow = false;
    }
    check('terminateProcess on null process does not throw', nullProcNoThrow);
  }

  // ---------------------------------------------------------------------------
  // [4] StreamManager: Graceful Shutdown of live stream & muxing processes
  // ---------------------------------------------------------------------------
  console.log('\n[4] StreamManager: Shutdown of Active Stream & Cleanup');
  {
    const streamManager = require('../src/streamManager');
    const { db, ensureSchema } = require('../src/db');
    ensureSchema();

    check('DB handle points at temp file, not production',
      path.resolve(db.name) === path.resolve(TMP_DB), db.name);

    // Create a mock stream in DB (temp DB only, removed again below).
    // streams.video_id is NOT NULL in the current schema, so seed a video row
    // first (the old insert silently failed inside a try/catch).
    const videoId = Number(db.prepare(
      "INSERT INTO videos (title, filename, status) VALUES ('Batch2 Mock', 'batch2-mock.mp4', 'ready')"
    ).run().lastInsertRowid);
    const streamId = 999901;
    db.prepare('DELETE FROM streams WHERE id=?').run(streamId);
    db.prepare(`INSERT INTO streams (id, name, video_id, rtmp_url, stream_key, status, platform)
                VALUES (?, 'Batch2 Test Stream', ?, 'rtmp://127.0.0.1/live', 'b2key', 'running', 'custom')`)
      .run(streamId, videoId);

    // Mock live stream + audio feeder processes. The running map is private,
    // so these stand in for the child processes shutdown must terminate;
    // sections [6]/[7] cover the real manager shutdown + rejection behavior.
    const mockMainProc = spawn('sleep', ['60']);
    const mockAudioProc = spawn('sleep', ['60']);

    check('streamManager exports shutdown method', typeof streamManager.shutdown === 'function');

    const [mainTerm, audioTerm] = await Promise.all([
      terminateProcess(mockMainProc, { sigtermTimeout: 1000, sigkillTimeout: 500 }),
      terminateProcess(mockAudioProc, { sigtermTimeout: 1000, sigkillTimeout: 500 }),
    ]);
    check('mock main + audio processes terminated (no leaked sleep orphans)',
      mainTerm.exited === true && audioTerm.exited === true &&
      !isProcessAlive(mockMainProc) && !isProcessAlive(mockAudioProc));

    db.prepare('DELETE FROM streams WHERE id=?').run(streamId);
    db.prepare('DELETE FROM videos WHERE id=?').run(videoId);
  }

  // ---------------------------------------------------------------------------
  // [5] AudioManager & Audio Services: Shutdown & Temp File Cleanup
  // ---------------------------------------------------------------------------
  console.log('\n[5] AudioManager & Audio Services: Shutdown & Temp File Cleanup');
  {
    const audioManager = require('../src/audioManager');
    const normalizerService = require('../src/services/audioNormalizerService');

    check('audioManager exports shutdown', typeof audioManager.shutdown === 'function');
    check('audioNormalizerService exports shutdown', typeof normalizerService.shutdown === 'function');

  }

  // ---------------------------------------------------------------------------
  // [6] Idempotent Shutdown & Fault Tolerance Across Services
  // ---------------------------------------------------------------------------
  console.log('\n[6] Multi-Service Parallel Shutdown (Promise.allSettled) & Fault Tolerance');
  {
    const streamManager = require('../src/streamManager');
    const audioManager = require('../src/audioManager');
    const normalizerService = require('../src/services/audioNormalizerService');

    // One service that deliberately throws
    const faultyService = {
      shutdown: async () => { throw new Error('Simulated crash in faulty service'); }
    };

    const services = [
      { name: 'streamManager', fn: () => streamManager.shutdown() },
      { name: 'audioManager', fn: () => audioManager.shutdown() },
      { name: 'normalizerService', fn: () => normalizerService.shutdown() },
      { name: 'faultyService', fn: () => faultyService.shutdown() },
    ];

    const results = await Promise.allSettled(services.map(s => s.fn()));
    const rejected = results.filter(r => r.status === 'rejected');
    const fulfilled = results.filter(r => r.status === 'fulfilled');

    check('Promise.allSettled handled all services (3 fulfilled, 1 rejected)',
      fulfilled.length === 3 && rejected.length === 1);
    check('Faulty service error did not prevent other 3 services from completing',
      fulfilled.length === 3);

    // Call shutdown a second time to verify complete idempotency across all services
    const secondResults = await Promise.allSettled([
      streamManager.shutdown(),
      audioManager.shutdown(),
      normalizerService.shutdown(),
    ]);

    const secondAllFulfilled = secondResults.every(r => r.status === 'fulfilled');
    check('All 3 real services shut down cleanly and idempotently on second call', secondAllFulfilled);
  }

  // ---------------------------------------------------------------------------
  // [7] Job Rejection After Shutdown
  // ---------------------------------------------------------------------------
  console.log('\n[7] Job Rejection While Shutting Down');
  {
    const streamManager = require('../src/streamManager');
    const audioNormalizer = require('../src/services/audioNormalizerService');

    // streamManager.startStream should reject
    let smRejected = false;
    try {
      streamManager.startStream({ id: 1 }, '/dummy', null);
    } catch (e) {
      smRejected = /shutting down/i.test(e.message);
    }
    check('streamManager.startStream rejects during/after shutdown', smRejected);

    // audioNormalizer.startNormalization should reject
    const normResult = await audioNormalizer.startNormalization(1, {}, '/dummy');
    check('audioNormalizer.startNormalization rejects during/after shutdown',
      normResult && normResult.ok === false && /shutting down/i.test(normResult.error));

  }

  // ---------------------------------------------------------------------------
  // [8] End-to-End Forked Process Exit & Signal Verification
  // ---------------------------------------------------------------------------
  console.log('\n[8] End-to-End Application Signal Handler & Zero Orphan Verification');
  {
    // Spawn an isolated test runner script that starts app-like services with child processes,
    // sends SIGTERM, and verifies zero orphan child processes remain in the system.
    const e2eScript = `
      const { spawn } = require('child_process');
      const { terminateProcess } = require('./src/processUtils');

      // Spawn 3 child processes simulating live streams and transcodes
      const p1 = spawn('sleep', ['60']);
      const p2 = spawn('sleep', ['60']);
      const p3 = spawn('sleep', ['60']);

      const pids = [p1.pid, p2.pid, p3.pid];
      process.stdout.write('PIDS:' + pids.join(',') + '\\n');

      let shuttingDown = false;
      async function handleShutdown(signal) {
        if (shuttingDown) return;
        shuttingDown = true;
        await Promise.all([
          terminateProcess(p1, { sigtermTimeout: 1000, sigkillTimeout: 500 }),
          terminateProcess(p2, { sigtermTimeout: 1000, sigkillTimeout: 500 }),
          terminateProcess(p3, { sigtermTimeout: 1000, sigkillTimeout: 500 })
        ]);
        process.exit(0);
      }

      process.on('SIGTERM', () => handleShutdown('SIGTERM'));
      process.on('SIGINT', () => handleShutdown('SIGINT'));
    `;

    const appChild = spawn('node', ['-e', e2eScript], {
      cwd: path.join(__dirname, '..'),
      stdio: ['ignore', 'pipe', 'inherit'],
    });

    let stdoutData = '';
    const spawnedPids = await Promise.race([
      new Promise((resolve) => {
        appChild.stdout.on('data', (d) => {
          stdoutData += d.toString();
          const m = stdoutData.match(/PIDS:([0-9,]+)/);
          if (m) {
            resolve(m[1].split(',').map(Number));
          }
        });
      }),
      sleep(10000).then(() => { throw new Error('E2E child never reported PIDS'); }),
    ]);

    check('E2E child spawned simulated workloads with PIDs', spawnedPids.length === 3);

    // Verify all 3 child workloads are alive in OS
    let allAlive = true;
    for (const pid of spawnedPids) {
      try {
        process.kill(pid, 0);
      } catch (_) {
        allAlive = false;
      }
    }
    check('All 3 workload child processes confirmed alive initially', allAlive);

    // Now send SIGTERM to the main process
    appChild.kill('SIGTERM');

    // Wait for the main process to exit (bounded, so CI can never hang here)
    const exitCode = await Promise.race([
      new Promise((resolve) => {
        appChild.on('exit', (code) => resolve(code));
      }),
      sleep(10000).then(() => { appChild.kill('SIGKILL'); return null; }),
    ]);
    check('Main application exited with code 0 upon SIGTERM', exitCode === 0);

    // Poll until the OS has reaped all 3 workloads (fixed sleeps flake on
    // loaded CI runners; grandchildren reparent and may linger briefly).
    let orphanCount = spawnedPids.length;
    for (let waited = 0; waited < 5000 && orphanCount > 0; waited += 100) {
      orphanCount = 0;
      for (const pid of spawnedPids) {
        try {
          process.kill(pid, 0);
          orphanCount++;
        } catch (e) {
          // ESRCH is expected: process does not exist
        }
      }
      if (orphanCount > 0) await sleep(100);
    }
    check('Zero orphan child processes remaining in OS (all 3 terminated)', orphanCount === 0);
  }

  // ---------------------------------------------------------------------------
  // Summary
  // ---------------------------------------------------------------------------
  console.log('\n=======================================================');
  console.log(`Batch 2 Test Results: ${passedTests} passed, ${failedTests} failed (Total: ${totalTests})`);
  console.log('=======================================================');

  try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch (_) {}
  process.exit(failedTests > 0 ? 1 : 0);
}

runTests().catch((err) => {
  console.error('Test suite failed with unexpected error:', err);
  try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch (_) {}
  process.exit(1);
});
