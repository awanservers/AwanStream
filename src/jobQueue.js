'use strict';
// Bounded-concurrency job queue. Heavy ffmpeg/ffprobe work must never run
// unbounded (a bulk upload used to spawn one process per file) and must
// never block the event loop, so every such job goes through a queue like
// this one: at most `concurrency` running, at most `maxQueue` waiting.
// Beyond that, run() rejects with a QUEUE_FULL error so the caller can
// tell the user to retry instead of silently piling up processes.
//
// run(fn, opts):
//   priority  higher runs sooner among WAITING jobs (interactive request
//             work jumps ahead of background upload probes; FIFO within
//             one priority). Running jobs are never preempted.
//   signal    AbortSignal. Aborting while waiting removes the job (fn
//             never runs) and rejects with an AbortError; aborting while
//             running forwards the signal fn received so it can kill its
//             child process.
//   timeoutMs overall budget (waiting + running). On expiry a waiting
//             job is removed and rejected with QUEUE_TIMEOUT; a running
//             job gets its signal aborted and the caller is rejected
//             immediately (the slot frees when fn actually settles).

class QueueFullError extends Error {
  constructor(name) {
    super(`Antrean ${name} penuh, coba lagi sebentar lagi`);
    this.name = 'QueueFullError';
    this.code = 'QUEUE_FULL';
  }
}

class QueueTimeoutError extends Error {
  constructor(name) {
    super(`Antrean ${name} terlalu lama, coba lagi sebentar lagi`);
    this.name = 'QueueTimeoutError';
    this.code = 'QUEUE_TIMEOUT';
  }
}

function abortError() {
  const e = new Error('Job dibatalkan');
  e.name = 'AbortError';
  e.code = 'ABORTED';
  return e;
}

function createQueue({ name = 'job', concurrency = 2, maxQueue = 100 } = {}) {
  const waiting = [];
  let running = 0;
  let maxRunningSeen = 0;
  let seq = 0;

  function pump() {
    while (running < concurrency && waiting.length > 0) {
      // Highest priority first, FIFO within a priority.
      let best = 0;
      for (let i = 1; i < waiting.length; i++) {
        if (waiting[i].priority > waiting[best].priority) best = i;
      }
      const item = waiting.splice(best, 1)[0];
      if (item.settled) continue;
      item.state = 'running';
      running++;
      if (running > maxRunningSeen) maxRunningSeen = running;
      Promise.resolve()
        .then(() => item.fn(item.controller.signal))
        .then(
          (v) => item.settle(null, v),
          (e) => item.settle(e),
        )
        .finally(() => {
          running--;
          pump();
        });
    }
  }

  function run(fn, opts = {}) {
    const { priority = 0, signal = null, timeoutMs = null } = opts || {};
    if (signal && signal.aborted) return Promise.reject(abortError());
    if (running >= concurrency && waiting.length >= maxQueue) {
      return Promise.reject(new QueueFullError(name));
    }
    return new Promise((resolve, reject) => {
      const controller = new AbortController();
      const item = {
        fn,
        priority: Number(priority) || 0,
        seq: seq++,
        state: 'waiting',
        settled: false,
        controller,
        timer: null,
        settle(err, value) {
          if (item.settled) return;
          item.settled = true;
          if (item.timer) clearTimeout(item.timer);
          if (signal) signal.removeEventListener('abort', item.onAbort);
          if (err) reject(err); else resolve(value);
        },
        onAbort() {
          // Forward to the running fn (kill its child) and, if the job
          // is still waiting, drop it so it never runs at all.
          try { controller.abort(); } catch (_) {}
          if (item.state === 'waiting') {
            const idx = waiting.indexOf(item);
            if (idx !== -1) waiting.splice(idx, 1);
            item.settle(abortError());
          }
        },
      };
      if (signal) signal.addEventListener('abort', item.onAbort, { once: true });
      if (timeoutMs && Number(timeoutMs) > 0) {
        item.timer = setTimeout(() => {
          try { controller.abort(); } catch (_) {}
          if (item.state === 'waiting') {
            const idx = waiting.indexOf(item);
            if (idx !== -1) waiting.splice(idx, 1);
          }
          item.settle(new QueueTimeoutError(name));
        }, Number(timeoutMs));
        // Not unref'd: a caller awaiting only this job must not let
        // the process exit before the timeout fires.
      }
      waiting.push(item);
      pump();
    });
  }

  function stats() {
    return {
      name, concurrency, maxQueue,
      running, waiting: waiting.length, maxRunningSeen,
    };
  }

  return { run, stats };
}

module.exports = { createQueue, QueueFullError, QueueTimeoutError, abortError };
