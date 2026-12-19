'use strict';
// Video probe + stream-readiness checks only. AwanStream does not re-encode
// library videos: uploads are checked (H.264 + AAC + GOP) and either marked
// ready as-is or left 'uploaded' with the reasons shown in the UI.
//
// All probing/thumbnail work is ASYNC through the bounded mediaProbe queue
// (2 concurrent). The old spawnSync versions froze the whole server for up
// to 30s per upload; there are deliberately no sync variants left.
const path = require('path');
const fs = require('fs');
const { probeQueue, runProcess, probeMediaRaw, isAttachedPic, PRIORITY } = require('./mediaProbe');

// Build the cached-info shape from a mediaProbe probe result.
function infoFromProbe(probe) {
  const out = {
    width: null, height: null, fps: null, duration: null,
    videoCodec: null, audioCodec: null,
    videoBitrateKbps: null, gopSeconds: null,
  };
  if (!probe || !probe.ok) return out;
  const streams = probe.streams || [];
  const v = streams.find((s) => s.codec_type === 'video' && !isAttachedPic(s));
  const a = streams.find((s) => s.codec_type === 'audio');
  if (v) {
    out.width = v.width || null;
    out.height = v.height || null;
    out.videoCodec = v.codec_name || null;
    if (v.bit_rate) {
      const br = Number(v.bit_rate);
      if (Number.isFinite(br) && br > 0) out.videoBitrateKbps = Math.round(br / 1000);
    }
    const rate = v.r_frame_rate || v.avg_frame_rate;
    if (rate) {
      const [num, den] = String(rate).split('/').map(Number);
      if (den && den > 0) {
        const fps = num / den;
        out.fps = Number.isFinite(fps) && fps > 0 ? Math.round(fps * 100) / 100 : null;
      }
    }
  }
  if (a) out.audioCodec = a.codec_name || null;
  out.duration = probe.duration || null;
  if (!out.videoBitrateKbps && probe.format && probe.format.bit_rate) {
    const br = Number(probe.format.bit_rate);
    if (Number.isFinite(br) && br > 0) out.videoBitrateKbps = Math.round(br / 1000);
  }
  return out;
}

// Largest gap between consecutive keyframes in the first ~30 seconds.
// Packet metadata only, no decode. Null when fewer than 2 keyframes.
async function measureGopRaw(filePath, signal) {
  const r = await runProcess('ffprobe', [
    '-v', 'error', '-protocol_whitelist', 'file',
    '-read_intervals', '%+30',
    '-select_streams', 'v:0',
    '-show_entries', 'packet=pts_time,flags',
    '-of', 'csv=print_section=0',
    filePath,
  ], { timeout: 30000, signal });
  if (r.status !== 0) return null;
  const keyframeTimes = [];
  for (const line of r.stdout.split('\n')) {
    const parts = line.split(',');
    if (parts.length < 2) continue;
    const t = parseFloat(parts[0]);
    if (Number.isFinite(t) && /K/.test(parts[1] || '')) keyframeTimes.push(t);
  }
  if (keyframeTimes.length < 2) return null;
  let maxGap = 0;
  for (let i = 1; i < keyframeTimes.length; i++) {
    const gap = keyframeTimes[i] - keyframeTimes[i - 1];
    if (gap > maxGap) maxGap = gap;
  }
  return maxGap > 0 ? Math.round(maxGap * 100) / 100 : null;
}

function measureGopSecondsAsync(filePath, opts = {}) {
  return probeQueue.run((signal) => measureGopRaw(filePath, signal), opts);
}

// Probe width/height/fps/duration/codecs/GOP. Pass an existing mediaProbe
// result (e.g. from validateContent) to avoid probing the file twice.
// Rejects with QueueFullError when the probe queue is full.
function probeVideoInfoAsync(filePath, existingProbe, opts = {}) {
  return probeQueue.run(async (signal) => {
    const probe = existingProbe && existingProbe.ok
      ? existingProbe
      : await probeMediaRaw(filePath, signal);
    const info = infoFromProbe(probe);
    if (info.videoCodec) info.gopSeconds = await measureGopRaw(filePath, signal);
    return info;
  }, opts);
}

async function probeDurationAsync(filePath, opts = {}) {
  const probe = await probeQueue.run((signal) => probeMediaRaw(filePath, signal), opts);
  return probe.duration;
}

// Validate whether a video file is stream-ready (H.264 + AAC).
// Resolves { ok, issues[], info }.
async function validateCodecAsync(filePath, opts = {}) {
  const info = await probeVideoInfoAsync(filePath, null, opts);
  const issues = [];
  if (!info.videoCodec) {
    issues.push('Tidak bisa detect video codec. File mungkin corrupt.');
  } else if (info.videoCodec !== 'h264') {
    issues.push(`Video codec "${info.videoCodec}" — butuh H.264 — konversi ke H.264 + AAC, GOP 2 detik dulu di luar panel.`);
  }
  if (info.audioCodec && info.audioCodec !== 'aac') {
    issues.push(`Audio codec "${info.audioCodec}" — butuh AAC — konversi ke H.264 + AAC, GOP 2 detik dulu di luar panel.`);
  }
  return { ok: issues.length === 0, issues, info };
}

// A clip no longer than the max GOP (2.5s) only needs its opening
// keyframe: there is no second keyframe to measure, and that is fine.
const SHORT_CLIP_MAX_SECONDS = 2.5;

function gopOk(info) {
  if (!info) return false;
  if (info.gopSeconds != null) return info.gopSeconds <= SHORT_CLIP_MAX_SECONDS;
  return Number(info.duration) > 0 && Number(info.duration) <= SHORT_CLIP_MAX_SECONDS;
}

// Single source of truth for auto-ready (upload, chunked, import).
function isAutoReady(info) {
  return !!info
    && info.videoCodec === 'h264'
    && (!info.audioCodec || info.audioCodec === 'aac')
    && gopOk(info);
}

/**
 * Assess stream-readiness from cached probe columns (no disk I/O).
 * Levels: 'ready' | 'ok' | 'not-ready' | 'unknown' | 'error'.
 */
function assessStreamReadiness(video) {
  if (!video) return { level: 'unknown', reasons: ['data tidak tersedia'] };
  if (video.status === 'error') {
    return { level: 'error', reasons: [video.last_error || 'file error'] };
  }
  if (video.status === 'unverified') {
    return { level: 'unknown', reasons: [video.last_error || 'file belum terverifikasi, menunggu probe ulang'] };
  }

  const noProbe = !video.duration_seconds && video.gop_seconds == null && !video.video_codec;
  if (noProbe) return { level: 'unknown', reasons: ['belum di-probe'] };

  const reasons = [];
  let level = 'ready';

  if (video.video_codec && video.video_codec !== 'h264') {
    level = 'not-ready';
    reasons.push(`video codec "${video.video_codec}" — butuh H.264, konversi ke H.264 + AAC, GOP 2 detik dulu`);
  }
  if (video.audio_codec && video.audio_codec !== 'aac') {
    level = 'not-ready';
    reasons.push(`audio codec "${video.audio_codec}" — butuh AAC, konversi ke H.264 + AAC, GOP 2 detik dulu`);
  }
  if (!video.video_codec) {
    level = 'unknown';
    reasons.push('codec belum terdeteksi (video lama, upload ulang untuk dicek)');
  }

  const gop = Number(video.gop_seconds);
  const duration = Number(video.duration_seconds);
  if (!(Number.isFinite(gop) && gop > 0) && video.video_codec) {
    if (Number.isFinite(duration) && duration > SHORT_CLIP_MAX_SECONDS) {
      // No second keyframe in a clip longer than the allowed GOP: the
      // keyframe interval exceeds the limit. (Previously this only
      // flagged >4s clips, so 2.5–4s clips got a lying 'ready' badge
      // while never being marked ready for streaming.)
      level = 'not-ready';
      reasons.push('keyframe interval terlalu panjang (tidak ada keyframe kedua, butuh ≤ 2s untuk YouTube/Twitch)');
    } else if (Number.isFinite(duration) && duration > 0) {
      reasons.push('klip pendek, keyframe awal cukup');
    }
  }
  if (Number.isFinite(gop) && gop > 0) {
    if (gop > 4) {
      level = 'not-ready';
      reasons.push(`keyframe interval ${gop}s (butuh ≤ 2s untuk YouTube/Twitch)`);
    } else if (gop > SHORT_CLIP_MAX_SECONDS) {
      if (level === 'ready') level = 'ok';
      reasons.push(`keyframe interval ${gop}s (suboptimal, ideal 2s)`);
    }
  }

  const br = Number(video.video_bitrate_kbps);
  if (Number.isFinite(br) && br > 0) {
    if (br > 15000) {
      if (level === 'ready') level = 'ok';
      reasons.push(`bitrate ${br}k (over-encoded, bandwidth waste)`);
    } else if (br < 1000) {
      if (level === 'ready') level = 'ok';
      reasons.push(`bitrate ${br}k (very low, kualitas kurang)`);
    }
  }

  if (reasons.length === 0) reasons.push('codec H.264 + AAC, keyframe ok');
  return { level, reasons };
}

/**
 * Generate a 1280×720 thumbnail asynchronously via the probe queue.
 * opts.atSecond: explicit capture time; opts.duration: known duration
 * (avoids a probe). Resolves thumbnail filename or null.
 * Rejects with QueueFullError when the queue is full.
 */
function generateThumbnailAsync(videoPath, videoId, opts = {}) {
  const { priority, timeoutMs, signal, ...thumbOpts } = opts;
  return probeQueue.run(async (queueSignal) => {
    const thumbsDir = path.join(__dirname, '..', 'public', 'uploads', 'thumbs');
    await fs.promises.mkdir(thumbsDir, { recursive: true });

    let duration = Number(thumbOpts.duration) > 0 ? Number(thumbOpts.duration) : null;
    if (!duration) {
      const probe = await probeMediaRaw(videoPath, queueSignal);
      duration = probe.duration;
    }
    let seekSec;
    if (Number.isFinite(thumbOpts.atSecond) && thumbOpts.atSecond >= 0) {
      seekSec = duration ? Math.min(thumbOpts.atSecond, Math.max(0, duration - 0.1)) : thumbOpts.atSecond;
    } else if (duration) {
      // 10% of duration, but never seek past a short clip's end.
      seekSec = Math.min(Math.max(0, duration - 0.1),
        Math.max(1, Math.min(30, Math.round(duration * 0.1))));
      if (duration <= 1) seekSec = 0;
    } else {
      seekSec = 2;
    }

    const thumbFilename = `thumb_${videoId}.jpg`;
    const thumbPath = path.join(thumbsDir, thumbFilename);
    const vf = 'scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2:black';

    const attempt = async (seek) => {
      const args = ['-v', 'error'];
      if (seek != null) args.push('-ss', String(seek));
      args.push(
        '-protocol_whitelist', 'file', '-i', videoPath,
        '-frames:v', '1', '-vf', vf, '-q:v', '3', '-y', thumbPath,
      );
      const r = await runProcess('ffmpeg', args, { timeout: 20000, signal: queueSignal });
      return r.status === 0 && fs.existsSync(thumbPath);
    };

    if (await attempt(seekSec)) return thumbFilename;
    // Fallback: first frame (very short video / bad seek).
    if (seekSec !== 0 && await attempt(0)) return thumbFilename;
    return null;
  }, {
    priority: priority != null ? priority : PRIORITY.thumbnail,
    timeoutMs, signal,
  });
}

module.exports = {
  probeDurationAsync, probeVideoInfoAsync, validateCodecAsync,
  generateThumbnailAsync, assessStreamReadiness, measureGopSecondsAsync,
  infoFromProbe, isAutoReady, gopOk, SHORT_CLIP_MAX_SECONDS,
};
