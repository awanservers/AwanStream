const express = require('express');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const multer = require('multer');
const { db } = require('../db');
const videoProbe = require('../videoProbe');
const aiService = require('../aiService');
const diskCheck = require('../diskCheck');
const { terminateProcess } = require('../processUtils');

const router = express.Router();
const activeProcesses = new Set();
let isShuttingDown = false;

const uploadDir = path.join(__dirname, '..', '..', 'public', 'uploads');
const clipperDir = path.join(uploadDir, 'clipper');

// Ensure clipper directory exists
if (!fs.existsSync(clipperDir)) {
  fs.mkdirSync(clipperDir, { recursive: true });
}

// Multer storage configuration for direct clipper upload
const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, uploadDir),
  filename: (_req, file, cb) => {
    const safe = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
    cb(null, `clipper_${Date.now()}_${safe}`);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 2 * 1024 * 1024 * 1024 }, // 2 GB limit
  fileFilter: (_req, file, cb) => {
    if (!/\.(mp4|mkv|mov|flv|ts|webm)$/i.test(file.originalname)) {
      return cb(new Error('Unsupported video format'));
    }
    cb(null, true);
  },
});

// Helper to generate a unique title in the database
function uniqueTitle(raw) {
  let title = raw;
  let counter = 1;
  while (true) {
    const exists = db.prepare('SELECT id FROM videos WHERE title=?').get(title);
    if (!exists) break;
    title = `${raw} (${counter++})`;
  }
  return title;
}


// Axios errors embed the request URL/headers, which can carry the AI API
// key (?key=... for Gemini, Authorization: Bearer ... elsewhere). Never log
// or return the raw error object/message — redact key material first.
function redactErrorMessage(err) {
  const msg = err && err.message ? String(err.message) : String(err || 'Unknown error');
  return msg
    .replace(/([?&](?:key|api_key|apikey|access_token)=)[^&\s"']+/gi, '$1[REDACTED]')
    .replace(/(Authorization:\s*Bearer\s+)[^\s"']+/gi, '$1[REDACTED]')
    .replace(/(x-goog-api-key:\s*)[^\s"']+/gi, '$1[REDACTED]');
}

const STDERR_TAIL_BYTES = 64 * 1024;

// Helper to run FFmpeg command in a promise wrapper
function runFFmpeg(args) {
  if (isShuttingDown) {
    return Promise.reject(new Error('Clipper is shutting down'));
  }
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', args);
    activeProcesses.add(child);
    let stderr = '';
    child.stderr.on('data', (data) => {
      // Keep only the tail — a chatty/corrupt input must not grow RAM
      // without bound. The tail is for server-side logs only.
      stderr = (stderr + data.toString()).slice(-STDERR_TAIL_BYTES);
    });
    child.on('close', (code) => {
      activeProcesses.delete(child);
      if (code === 0) {
        resolve();
      } else {
        const err = new Error(`FFmpeg failed with code ${code}`);
        err.stderrTail = stderr;
        reject(err);
      }
    });
    child.on('error', (err) => {
      activeProcesses.delete(child);
      reject(err);
    });
  });
}

// Helper to convert HH:MM:SS or MM:SS to seconds
function parseTimestampToSeconds(ts) {
  if (typeof ts === 'number') return ts;
  if (!ts) return 0;
  const str = String(ts).trim();
  if (!isNaN(str)) return parseFloat(str);
  
  const parts = str.split(':').map(Number);
  if (parts.some(isNaN)) return 0;
  
  if (parts.length === 3) {
    return parts[0] * 3600 + parts[1] * 60 + parts[2];
  } else if (parts.length === 2) {
    return parts[0] * 60 + parts[1];
  }
  return 0;
}

// Render the Clipper view
router.get('/', (req, res) => {
  const videos = db.prepare("SELECT * FROM videos WHERE status='ready' ORDER BY created_at DESC").all();
  const folders = db.prepare("SELECT * FROM folders WHERE type='video' ORDER BY name ASC").all();
  res.render('video-clipper', {
    title: 'Video Clipper Studio',
    activeNav: 'video-clipper',
    pageTitle: 'Video Clipper Studio',
    pageSubtitle: 'Ubah video widescreen (16:9) menjadi format vertikal (9:16) untuk TikTok/Shorts.',
    videos,
    folders,
    error: req.query.error || null,
    notice: req.query.notice || null
  });
});

// Serve clipped preview files securely
router.get('/preview/:filename', (req, res) => {
  const safeName = path.basename(String(req.params.filename || ''));
  if (!safeName) return res.status(400).send('Invalid filename');
  const filePath = path.join(clipperDir, safeName);
  if (!fs.existsSync(filePath)) {
    return res.status(404).send('Preview file not found');
  }
  res.sendFile(filePath);
});

// Upload and register video to library first
router.post('/upload', (req, res, next) => {
  // Pre-check disk before letting multer drain up to 2 GB to disk
  // (same pattern as the video/audio upload routes).
  const cl = Number(req.headers['content-length']) || 0;
  try { diskCheck.ensureSpace(cl, 'Clipper upload'); }
  catch (e) { return res.status(507).json({ success: false, error: e.message }); }
  upload.single('videoFile')(req, res, (err) => {
    if (err) return res.status(400).json({ success: false, error: err.message });
    next();
  });
}, (req, res) => {
  if (!req.file) {
    return res.status(400).json({ success: false, error: 'Tidak ada file video yang diunggah.' });
  }

  const rawTitle = (req.body.title || req.file.originalname).trim();
  const title = uniqueTitle(rawTitle);
  const folderId = req.body.folder_id ? Number(req.body.folder_id) : null;
  const filePath = path.join(uploadDir, req.file.filename);

  try {
    const result = db.prepare(`INSERT INTO videos
      (title, filename, size_bytes, status, folder_id)
      VALUES (?, ?, ?, 'uploaded', ?)`)
      .run(title, req.file.filename, req.file.size, folderId);
    
    const videoId = result.lastInsertRowid;

    // Probe in background, but immediately return ID to client
    setImmediate(() => {
      try {
        const info = videoProbe.probeVideoInfo(filePath);
        if (info.duration || info.width || info.height || info.fps) {
          db.prepare(`UPDATE videos SET duration_seconds=?, src_width=?, src_height=?, src_fps=?, has_audio=?,
            gop_seconds=?, video_bitrate_kbps=?, video_codec=?, audio_codec=? WHERE id=?`)
            .run(info.duration, info.width, info.height, info.fps,
              info.audioCodec ? 1 : 0, info.gopSeconds, info.videoBitrateKbps,
              info.videoCodec, info.audioCodec, videoId);
        }
        db.prepare("UPDATE videos SET status='ready' WHERE id=?").run(videoId);
      } catch (_) {}
      try {
        const thumb = videoProbe.generateThumbnail(filePath, videoId);
        if (thumb) db.prepare('UPDATE videos SET thumbnail=? WHERE id=?').run(thumb, videoId);
      } catch (_) {}
    });

    res.json({ success: true, video: { id: videoId, title, duration: 0 } });
  } catch (err) {
    console.error('[clipper] Upload DB insert failed:', redactErrorMessage(err));
    res.status(500).json({ success: false, error: 'Gagal memasukkan video ke database.' });
  }
});

// AI Analyze video highlights via extracted audio track
router.post('/analyze', express.json(), async (req, res) => {
  const { videoId } = req.body;
  if (!videoId) {
    return res.status(400).json({ success: false, error: 'Video ID harus disertakan.' });
  }

  const video = db.prepare('SELECT * FROM videos WHERE id=?').get(videoId);
  if (!video) {
    return res.status(404).json({ success: false, error: 'Video tidak ditemukan.' });
  }

  const videoPath = path.join(uploadDir, video.filename);
  if (!fs.existsSync(videoPath)) {
    return res.status(404).json({ success: false, error: 'File video fisik tidak ditemukan.' });
  }

  // Extract audio as mono MP3
  const tempAudioFilename = `audio_${Date.now()}_${videoId}.mp3`;
  const tempAudioPath = path.join(uploadDir, tempAudioFilename);

  try {
    const ffmpegArgs = [
      '-y',
      '-i', videoPath,
      '-vn',
      '-ar', '16000',
      '-ac', '1',
      '-ab', '64k',
      '-f', 'mp3',
      tempAudioPath
    ];

    await runFFmpeg(ffmpegArgs);

    // Call Gemini highlight detection service
    const analysis = await aiService.analyzeVideoHighlights(tempAudioPath, video.title);
    
    // Clean up temporary audio file
    try { fs.unlinkSync(tempAudioPath); } catch (_) {}

    res.json({
      success: true,
      highlights: analysis.highlights || []
    });

  } catch (err) {
    try { fs.unlinkSync(tempAudioPath); } catch (_) {}
    console.error('[clipper] AI analyze failed:', redactErrorMessage(err));
    if (err.stderrTail) console.error('[clipper] ffmpeg stderr tail:', err.stderrTail);
    res.status(500).json({ success: false, error: redactErrorMessage(err) || 'Gagal menganalisis video dengan AI.' });
  }
});

// Process video clips (cut + crop to 9:16)
router.post('/process', express.json(), async (req, res) => {
  const { videoId, start, end, cropSetting, title } = req.body;
  if (!videoId || start === undefined || end === undefined) {
    return res.status(400).json({ success: false, error: 'Parameter tidak lengkap.' });
  }

  const video = db.prepare('SELECT * FROM videos WHERE id=?').get(videoId);
  if (!video) {
    return res.status(404).json({ success: false, error: 'Video tidak ditemukan.' });
  }

  const videoPath = path.join(uploadDir, video.filename);
  if (!fs.existsSync(videoPath)) {
    return res.status(404).json({ success: false, error: 'File video tidak ditemukan.' });
  }

  const startSec = parseTimestampToSeconds(start);
  const endSec = parseTimestampToSeconds(end);
  const duration = Math.max(1, endSec - startSec);

  const cleanTitle = (title || 'Klip').replace(/[^a-zA-Z0-9]/g, '_');
  const clipFilename = `clip_${Date.now()}_${cleanTitle}.mp4`;
  const clipPath = path.join(clipperDir, clipFilename);

  try {
    const ffmpegArgs = [
      '-y',
      '-ss', String(startSec),
      '-t', String(duration),
      '-i', videoPath,
    ];

    if (cropSetting === '916blur') {
      // Safe math-correct split/scale/crop/overlay blurred background vertical format
      ffmpegArgs.push('-vf', 'split[bg_src][fg_src];[bg_src]scale=trunc(1920*a/2)*2:1920,crop=1080:1920,boxblur=luma_radius=20:luma_power=2[bg];[fg_src]scale=1080:trunc(1080/a/2)*2[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2');
    } else if (cropSetting === '916') {
      // Dynamic vertical crop (center 9:16) with even dimensions constraint
      ffmpegArgs.push('-vf', 'crop=trunc(ih*9/16/2)*2:trunc(ih/2)*2:(iw-ow)/2:0');
    }

    ffmpegArgs.push(
      '-c:v', 'libx264',
      '-preset', 'veryfast',
      '-crf', '23',
      '-c:a', 'aac',
      '-b:a', '128k',
      clipPath
    );

    await runFFmpeg(ffmpegArgs);

    res.json({
      success: true,
      filename: clipFilename,
      url: `/videos/clipper/preview/${clipFilename}`,
      duration: duration
    });

  } catch (err) {
    console.error('[clipper] Process clip failed:', redactErrorMessage(err));
    if (err.stderrTail) console.error('[clipper] ffmpeg stderr tail:', err.stderrTail);
    res.status(500).json({ success: false, error: 'Gagal memotong/crop video.' });
  }
});

// Save clip permanently to user's video library
router.post('/save-library', express.json(), async (req, res) => {
  const { filename, title } = req.body;
  if (!filename || !title) {
    return res.status(400).json({ success: false, error: 'Nama berkas dan judul klip harus diisi.' });
  }

  const safeFilename = path.basename(String(filename));
  if (!safeFilename) {
    return res.status(400).json({ success: false, error: 'Nama berkas tidak valid.' });
  }

  const srcPath = path.join(clipperDir, safeFilename);
  if (!fs.existsSync(srcPath)) {
    return res.status(404).json({ success: false, error: 'File klip asal tidak ditemukan.' });
  }

  const libraryFilename = `library_${safeFilename}`;
  const destPath = path.join(uploadDir, libraryFilename);

  try {
    // Copy file to main uploads directory
    fs.copyFileSync(srcPath, destPath);

    // Probe clip metadata
    const info = videoProbe.probeVideoInfo(destPath);
    const finalTitle = uniqueTitle(title);

    const result = db.prepare(`INSERT INTO videos
      (title, filename, size_bytes, duration_seconds, src_width, src_height, src_fps, status, has_audio,
       gop_seconds, video_bitrate_kbps, video_codec, audio_codec)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'ready', ?, ?, ?, ?, ?)`)
      .run(finalTitle, libraryFilename, fs.statSync(destPath).size, info.duration || null,
        info.width || null, info.height || null, info.fps || null, info.audioCodec ? 1 : 0,
        info.gopSeconds, info.videoBitrateKbps, info.videoCodec, info.audioCodec);

    const videoId = result.lastInsertRowid;

    // Generate thumbnail in background
    setImmediate(() => {
      try {
        const thumb = videoProbe.generateThumbnail(destPath, videoId);
        if (thumb) db.prepare('UPDATE videos SET thumbnail=? WHERE id=?').run(thumb, videoId);
      } catch (_) {}
    });

    res.json({
      success: true,
      videoId: videoId,
      title: finalTitle
    });

  } catch (err) {
    console.error('[clipper] Save library failed:', redactErrorMessage(err));
    res.status(500).json({ success: false, error: 'Gagal menyimpan klip ke library.' });
  }
});

router.shutdown = async function shutdown() {
  if (isShuttingDown) return;
  isShuttingDown = true;
  const procs = Array.from(activeProcesses);
  await Promise.allSettled(procs.map(async (proc) => {
    try {
      await terminateProcess(proc, { sigtermTimeout: 2000, sigkillTimeout: 1000 });
    } catch (_) {}
    finally {
      activeProcesses.delete(proc);
    }
  }));
};

module.exports = router;
