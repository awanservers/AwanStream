// Video probe + stream-readiness checks only. AwanStream does not re-encode
// library videos: uploads are checked (H.264 + AAC + GOP) and either marked
// ready as-is or left 'uploaded' with the reasons shown in the UI.
const path = require('path');
const fs = require('fs');

// Synchronously probe container duration via ffprobe. Returns seconds (float)
// or null on failure. Used at upload time and for thumbnails.
function probeDuration(filePath) {
  const { spawnSync } = require('child_process');
  const r = spawnSync('ffprobe', [
    '-v', 'error', '-protocol_whitelist', 'file',
    '-show_entries', 'format=duration',
    '-of', 'default=noprint_wrappers=1:nokey=1',
    filePath,
  ], { encoding: 'utf8', timeout: 30000 });
  if (r.status !== 0) return null;
  const d = parseFloat(String(r.stdout).trim());
  return Number.isFinite(d) && d > 0 ? d : null;
}

// Probe width, height, fps, and duration in one ffprobe call.
// Returns { width, height, fps, duration } — any field may be null on failure.
function probeVideoInfo(filePath) {
  const { spawnSync } = require('child_process');
  const r = spawnSync('ffprobe', [
    '-v', 'error', '-protocol_whitelist', 'file',
    '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height,r_frame_rate,codec_name,bit_rate',
    '-show_entries', 'format=duration,bit_rate',
    '-of', 'json',
    filePath,
  ], { encoding: 'utf8', timeout: 30000 });

  const out = {
    width: null, height: null, fps: null, duration: null,
    videoCodec: null, audioCodec: null,
    videoBitrateKbps: null, gopSeconds: null,
  };
  if (r.status !== 0) return out;

  try {
    const j = JSON.parse(r.stdout);
    const s = j.streams && j.streams[0];
    if (s) {
      out.width = s.width || null;
      out.height = s.height || null;
      out.videoCodec = s.codec_name || null;
      if (s.bit_rate) {
        const br = Number(s.bit_rate);
        if (Number.isFinite(br) && br > 0) out.videoBitrateKbps = Math.round(br / 1000);
      }
      if (s.r_frame_rate) {
        const [num, den] = s.r_frame_rate.split('/').map(Number);
        if (den && den > 0) {
          const fps = num / den;
          out.fps = Number.isFinite(fps) ? Math.round(fps * 100) / 100 : null;
        }
      }
    }
    if (j.format && j.format.duration) {
      const d = parseFloat(j.format.duration);
      out.duration = Number.isFinite(d) && d > 0 ? d : null;
    }
    // Fallback to format-level bitrate if stream-level was missing.
    if (!out.videoBitrateKbps && j.format && j.format.bit_rate) {
      const br = Number(j.format.bit_rate);
      if (Number.isFinite(br) && br > 0) out.videoBitrateKbps = Math.round(br / 1000);
    }
  } catch (_) {}

  // Probe audio codec separately (select_streams a:0).
  const ra = spawnSync('ffprobe', [
    '-v', 'error', '-protocol_whitelist', 'file',
    '-select_streams', 'a:0',
    '-show_entries', 'stream=codec_name',
    '-of', 'default=noprint_wrappers=1:nokey=1',
    filePath,
  ], { encoding: 'utf8', timeout: 15000 });
  if (ra.status === 0 && ra.stdout.trim()) {
    out.audioCodec = ra.stdout.trim();
  }

  // Measure GOP interval by sampling keyframe positions in the first
  // ~30 seconds of video. Cheap because we read packet metadata only,
  // not decode. Returns the *largest* gap between consecutive keyframes,
  // which is what RTMP platforms use to validate keyframe interval.
  out.gopSeconds = measureGopSeconds(filePath);

  return out;
}

/**
 * Measure the largest gap between consecutive keyframes in the first
 * ~30 seconds of the file. Returns seconds (float) or null if probing
 * fails / can't find at least 2 keyframes.
 */
function measureGopSeconds(filePath) {
  const { spawnSync } = require('child_process');
  const r = spawnSync('ffprobe', [
    '-v', 'error', '-protocol_whitelist', 'file',
    '-read_intervals', '%+30',  // first 30 seconds only
    '-select_streams', 'v:0',
    '-show_entries', 'packet=pts_time,flags',
    '-of', 'csv=print_section=0',
    filePath,
  ], { encoding: 'utf8', timeout: 30000 });
  if (r.status !== 0) return null;

  const keyframeTimes = [];
  for (const line of r.stdout.split('\n')) {
    // Format: "pts_time,flags" e.g. "0.000000,K_" or "1.040000,__"
    const parts = line.split(',');
    if (parts.length < 2) continue;
    const t = parseFloat(parts[0]);
    const flags = parts[1] || '';
    if (Number.isFinite(t) && /K/.test(flags)) {
      keyframeTimes.push(t);
    }
  }
  if (keyframeTimes.length < 2) return null;

  let maxGap = 0;
  for (let i = 1; i < keyframeTimes.length; i++) {
    const gap = keyframeTimes[i] - keyframeTimes[i - 1];
    if (gap > maxGap) maxGap = gap;
  }
  return maxGap > 0 ? Math.round(maxGap * 100) / 100 : null;
}

// Validate whether a video file is stream-ready (H.264 + AAC).
// Returns { ok, issues[] }. If ok=false, issues explains what's wrong.
function validateCodec(filePath) {
  const info = probeVideoInfo(filePath);
  const issues = [];

  if (!info.videoCodec) {
    issues.push('Tidak bisa detect video codec. File mungkin corrupt.');
  } else if (info.videoCodec !== 'h264') {
    issues.push(`Video codec "${info.videoCodec}" — butuh H.264 — konversi ke H.264 + AAC, GOP 2 detik dulu di luar panel.`);
  }

  if (!info.audioCodec) {
    // No audio track is acceptable (some videos are silent).
  } else if (info.audioCodec !== 'aac') {
    issues.push(`Audio codec "${info.audioCodec}" — butuh AAC — konversi ke H.264 + AAC, GOP 2 detik dulu di luar panel.`);
  }

  return { ok: issues.length === 0, issues, info };
}

/**
 * Assess how stream-ready a video is, based on cached probe data from the
 * `videos` table (no disk I/O). Used by the UI to surface a transparent
 * compliance badge so users know whether they can stream as-is.
 *
 * Levels:
 *   'ready'    — fully compliant, can stream in Copy mode without warnings
 *   'ok'       — codec ok but GOP/bitrate suboptimal; will work, may warn
 *   'not-ready' — wrong codec or huge GOP; cannot stream as-is, convert externally
 *   'unknown'  — probe data missing
 *
 * @param {object} video - row from `videos` table
 * @returns {{ level, reasons: string[] }}
 */
function assessStreamReadiness(video) {
  if (!video) return { level: 'unknown', reasons: ['data tidak tersedia'] };

  // No probe data yet (legacy row or upload still in flight).
  const noProbe = !video.duration_seconds && video.gop_seconds == null && !video.video_codec;
  if (noProbe) return { level: 'unknown', reasons: ['belum di-probe'] };

  const reasons = [];
  let level = 'ready';

  // Codec check (columns filled at probe time; legacy rows may lack them).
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

  // GOP check (most-flagged warning by RTMP platforms).
  const gop = Number(video.gop_seconds);
  if (!(Number.isFinite(gop) && gop > 0) && video.video_codec
      && Number(video.duration_seconds) > 4) {
    // No second keyframe found in a >4s clip: the GOP is longer than the
    // clip itself (measureGopSeconds needs 2 keyframes), so it cannot be
    // stream-ready. Say so instead of silently passing the GOP check.
    level = 'not-ready';
    reasons.push('keyframe interval terlalu panjang (tidak ada keyframe kedua, butuh \u2264 2s untuk YouTube/Twitch)');
  }
  if (Number.isFinite(gop) && gop > 0) {
    if (gop > 4) {
      level = 'not-ready';
      reasons.push(`keyframe interval ${gop}s (butuh ≤ 2s untuk YouTube/Twitch)`);
    } else if (gop > 2.5) {
      if (level === 'ready') level = 'ok';
      reasons.push(`keyframe interval ${gop}s (suboptimal, ideal 2s)`);
    }
  }

  // Bitrate sanity check — way too low or way too high.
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
 * Generate a thumbnail image from a video file.
 *
 * @param {string}  videoPath - absolute path to the source video
 * @param {number}  videoId   - video row id (used for output filename)
 * @param {object}  [opts]
 * @param {number}  [opts.atSecond] - explicit time in seconds to capture
 *                                    the frame. If omitted, uses ~10% of
 *                                    the duration (min 1s, max 30s).
 * @returns {string|null} thumbnail filename (in thumbs/) or null on failure.
 */
function generateThumbnail(videoPath, videoId, opts = {}) {
  const { spawnSync } = require('child_process');
  const thumbsDir = path.join(__dirname, '..', 'public', 'uploads', 'thumbs');
  if (!fs.existsSync(thumbsDir)) fs.mkdirSync(thumbsDir, { recursive: true });

  // Determine seek position:
  //   - If opts.atSecond is given, clamp to [0, duration] and use it.
  //   - Otherwise: 10% of duration, min 1s, max 30s.
  const duration = probeDuration(videoPath);
  let seekSec;
  if (Number.isFinite(opts.atSecond) && opts.atSecond >= 0) {
    seekSec = duration ? Math.min(opts.atSecond, Math.max(0, duration - 0.1)) : opts.atSecond;
  } else if (duration) {
    seekSec = Math.max(1, Math.min(30, Math.round(duration * 0.1)));
  } else {
    seekSec = 2;
  }

  const thumbFilename = `thumb_${videoId}.jpg`;
  const thumbPath = path.join(thumbsDir, thumbFilename);

  // Generate 1280×720 thumbnail (YouTube-style). Keep aspect ratio, pad with black if needed.
  const r = spawnSync('ffmpeg', [
    '-v', 'error',
    '-ss', String(seekSec),
    '-protocol_whitelist', 'file', '-i', videoPath,
    '-frames:v', '1',
    '-vf', 'scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2:black',
    '-q:v', '3',
    '-y',
    thumbPath,
  ], { encoding: 'utf8', timeout: 20000 });

  if (r.status === 0 && fs.existsSync(thumbPath)) {
    return thumbFilename;
  }

  // Fallback: try at 0s if seeking failed (very short video).
  const r2 = spawnSync('ffmpeg', [
    '-v', 'error',
    '-protocol_whitelist', 'file', '-i', videoPath,
    '-frames:v', '1',
    '-vf', 'scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2:black',
    '-q:v', '3',
    '-y',
    thumbPath,
  ], { encoding: 'utf8', timeout: 20000 });

  if (r2.status === 0 && fs.existsSync(thumbPath)) {
    return thumbFilename;
  }

  return null;
}

module.exports = {
  probeDuration, probeVideoInfo, validateCodec,
  generateThumbnail, assessStreamReadiness, measureGopSeconds,
};
