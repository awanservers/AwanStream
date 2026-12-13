// Process termination utility for graceful child process lifecycle management.
// Used across StreamManager, Transcoder, Looper, AudioManager, and services
// to ensure processes exit cleanly (SIGTERM -> wait -> SIGKILL -> wait).

/**
 * Check whether a child process is still running.
 * @param {import('child_process').ChildProcess} proc
 * @returns {boolean}
 */
function isProcessAlive(proc) {
  if (!proc || typeof proc.kill !== 'function') return false;
  if (proc.exitCode !== null || proc.signalCode !== null) return false;
  if (!proc.pid) return false;
  try {
    // 0 signal checks process existence without killing it
    return process.kill(proc.pid, 0);
  } catch (_) {
    return false;
  }
}

/**
 * Terminate a child process gracefully:
 * 1. If already exited, resolves immediately.
 * 2. Sends SIGTERM.
 * 3. Waits up to sigtermTimeout for exit/close.
 * 4. If not exited, sends SIGKILL.
 * 5. Waits up to sigkillTimeout for exit/close.
 * 6. Always resolves (never hangs shutdown).
 *
 * @param {import('child_process').ChildProcess} proc
 * @param {object} [opts]
 * @param {number} [opts.sigtermTimeout=2000]
 * @param {number} [opts.sigkillTimeout=1000]
 * @returns {Promise<{ exited: boolean, killedBySignal: string|null }>}
 */
function terminateProcess(proc, opts = {}) {
  const sigtermTimeout = opts.sigtermTimeout ?? 2000;
  const sigkillTimeout = opts.sigkillTimeout ?? 1000;

  return new Promise((resolve) => {
    if (!proc || typeof proc.kill !== 'function') {
      return resolve({ exited: true, killedBySignal: null });
    }
    if (proc.exitCode !== null || proc.signalCode !== null) {
      return resolve({ exited: true, killedBySignal: proc.signalCode });
    }

    let done = false;
    let killTimer = null;
    let forceTimer = null;
    let sentSignal = null;

    function finish(exited, signal) {
      if (done) return;
      done = true;
      if (killTimer) { clearTimeout(killTimer); killTimer = null; }
      if (forceTimer) { clearTimeout(forceTimer); forceTimer = null; }
      try { proc.removeListener('exit', onExit); } catch (_) {}
      try { proc.removeListener('close', onExit); } catch (_) {}
      try { proc.removeListener('error', onError); } catch (_) {}
      resolve({ exited, killedBySignal: signal || proc.signalCode || sentSignal });
    }

    function onExit() {
      finish(true, proc.signalCode || sentSignal);
    }

    function onError() {
      finish(true, null);
    }

    proc.once('exit', onExit);
    proc.once('close', onExit);
    proc.once('error', onError);

    // Step 1: Send SIGTERM
    try {
      sentSignal = 'SIGTERM';
      proc.kill('SIGTERM');
    } catch (_) {
      // Process might have just exited or doesn't exist
      return finish(true, null);
    }

    // Step 2: Schedule SIGKILL fallback
    killTimer = setTimeout(() => {
      killTimer = null;
      if (proc.exitCode === null && proc.signalCode === null) {
        try {
          sentSignal = 'SIGKILL';
          proc.kill('SIGKILL');
        } catch (_) {}

        forceTimer = setTimeout(() => {
          forceTimer = null;
          finish(proc.exitCode !== null || proc.signalCode !== null, sentSignal);
        }, sigkillTimeout);
        if (typeof forceTimer.unref === 'function') forceTimer.unref();
      } else {
        finish(true, sentSignal);
      }
    }, sigtermTimeout);
    if (typeof killTimer.unref === 'function') killTimer.unref();
  });
}

module.exports = {
  isProcessAlive,
  terminateProcess,
};

