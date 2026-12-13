// Escape user-controlled text before interpolating it into innerHTML /
// SweetAlert `html:` strings. Titles/names come from the DB (possibly set by
// another admin or imported metadata), so they must never be parsed as HTML.
function escapeHtml(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}

(function () {
  var gridBtn = document.getElementById('btn-view-grid');
  var listBtn = document.getElementById('btn-view-list');
  var gridWrap = document.getElementById('asset-grid-view');
  var listWrap = document.getElementById('asset-list-view');

  function setView(mode) {
    if (mode === 'list') {
      if (gridWrap) gridWrap.style.display = 'none';
      if (listWrap) listWrap.style.display = 'block';
      if (gridBtn) gridBtn.classList.remove('active');
      if (listBtn) listBtn.classList.add('active');
    } else {
      if (gridWrap) gridWrap.style.display = 'grid';
      if (listWrap) listWrap.style.display = 'none';
      if (gridBtn) gridBtn.classList.add('active');
      if (listBtn) listBtn.classList.remove('active');
    }
    localStorage.setItem('awanstream_asset_view', mode);
  }

  var saved = localStorage.getItem('awanstream_asset_view') || 'grid';
  setView(saved);

  if (gridBtn) gridBtn.addEventListener('click', function () { setView('grid'); });
  if (listBtn) listBtn.addEventListener('click', function () { setView('list'); });

  // Instant Search filter
  var searchInput = document.getElementById('video-search-input');
  if (searchInput) {
    searchInput.addEventListener('input', function (e) {
      var query = e.target.value.toLowerCase().trim();
      document.querySelectorAll('.streamhib-video-card, .videos-table tbody tr').forEach(function (el) {
        var text = (el.dataset.title || el.textContent || '').toLowerCase();
        el.style.display = (!query || text.includes(query)) ? '' : 'none';
      });
    });
  }

  // Drag & drop support for Breadcrumb Bar & Folder Cards (dragdrop_dropzone_listener)
  function moveVideo(videoId, targetFolderId) {
    if (!videoId) return;
    
    // Quick sweetalert feedback if available
    if (window.Swal) {
      Swal.fire({
        title: 'Memindahkan video...',
        text: 'Mohon tunggu sebentar',
        allowOutsideClick: false,
        didOpen: function () { Swal.showLoading(); },
        background: '#1e293b',
        color: '#fff'
      });
    }

    var params = new URLSearchParams();
    params.append('folder_id', (targetFolderId !== undefined && targetFolderId !== null) ? targetFolderId : '');
    params.append('back', window.location.pathname + window.location.search);

    fetch('/videos/' + videoId + '/move-folder', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Accept': 'application/json'
      },
      body: params.toString()
    })
    .then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      window.location.reload();
    })
    .catch(function (err) {
      console.warn('Fetch failed, executing standard POST fallback:', err);
      var form = document.createElement('form');
      form.method = 'POST';
      form.action = '/videos/' + videoId + '/move-folder';
      
      var inpFolder = document.createElement('input');
      inpFolder.type = 'hidden';
      inpFolder.name = 'folder_id';
      inpFolder.value = (targetFolderId !== undefined && targetFolderId !== null) ? targetFolderId : '';
      
      var inpBack = document.createElement('input');
      inpBack.type = 'hidden';
      inpBack.name = 'back';
      inpBack.value = window.location.pathname + window.location.search;
      
      form.appendChild(inpFolder);
      form.appendChild(inpBack);
      document.body.appendChild(form);
      form.submit();
    });
  }

  // 1. Breadcrumb dropzone (untuk mengeluarkan dari folder)
  var breadcrumbDrop = document.getElementById('asset-breadcrumb-dropzone');
  if (breadcrumbDrop) {
    breadcrumbDrop.addEventListener('dragenter', function (e) {
      e.preventDefault();
      breadcrumbDrop.classList.add('drag-over');
    });
    breadcrumbDrop.addEventListener('dragover', function (e) {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      if (!breadcrumbDrop.classList.contains('drag-over')) {
        breadcrumbDrop.classList.add('drag-over');
      }
    });
    breadcrumbDrop.addEventListener('dragleave', function (e) {
      if (!breadcrumbDrop.contains(e.relatedTarget)) {
        breadcrumbDrop.classList.remove('drag-over');
      }
    });
    breadcrumbDrop.addEventListener('drop', function (e) {
      e.preventDefault();
      e.stopPropagation();
      breadcrumbDrop.classList.remove('drag-over');
      var videoId = e.dataTransfer.getData('text/plain');
      if (videoId) {
        moveVideo(videoId, '');
      }
    });
  }

  // 2. Folder Cards dropzones (untuk memasukkan ke folder)
  document.querySelectorAll('.asset-folder-card').forEach(function (folderCard) {
    var targetFolderId = folderCard.dataset.folderId;

    folderCard.addEventListener('dragenter', function (e) {
      e.preventDefault();
      folderCard.classList.add('drag-over');
    });

    folderCard.addEventListener('dragover', function (e) {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      if (!folderCard.classList.contains('drag-over')) {
        folderCard.classList.add('drag-over');
      }
    });

    folderCard.addEventListener('dragleave', function (e) {
      if (!folderCard.contains(e.relatedTarget)) {
        folderCard.classList.remove('drag-over');
      }
    });

    folderCard.addEventListener('drop', function (e) {
      e.preventDefault();
      e.stopPropagation();
      folderCard.classList.remove('drag-over');
      var videoId = e.dataTransfer.getData('text/plain');
      if (videoId) {
        moveVideo(videoId, targetFolderId);
      }
    });
  });

  // 3. Make video cards draggable
  document.querySelectorAll('.streamhib-video-card').forEach(function (card) {
    card.setAttribute('draggable', 'true');
    card.addEventListener('dragstart', function (e) {
      if (e.target.closest('button, a, input, select')) {
        e.preventDefault();
        return;
      }
      var videoId = card.dataset.id;
      e.dataTransfer.setData('text/plain', videoId);
      e.dataTransfer.effectAllowed = 'move';
      card.classList.add('is-dragging');
    });
    card.addEventListener('dragend', function () {
      card.classList.remove('is-dragging');
      document.querySelectorAll('.asset-folder-card, #asset-breadcrumb-dropzone').forEach(function (el) {
        el.classList.remove('drag-over');
      });
    });
  });

  // Sort select
  var sortSelect = document.getElementById('video-sort-select');
  if (sortSelect) {
    sortSelect.addEventListener('change', function () {
      var val = sortSelect.value;
      var container = document.getElementById('asset-grid-view');
      if (!container) return;
      var cards = Array.from(container.children);
      cards.sort(function (a, b) {
        if (val === 'az') return (a.dataset.title || '').localeCompare(b.dataset.title || '');
        if (val === 'za') return (b.dataset.title || '').localeCompare(a.dataset.title || '');
        if (val === 'size') return (Number(b.dataset.size) || 0) - (Number(a.dataset.size) || 0);
        if (val === 'oldest') return (Number(a.dataset.time) || 0) - (Number(b.dataset.time) || 0);
        return (Number(b.dataset.time) || 0) - (Number(a.dataset.time) || 0);
      });
      cards.forEach(function (c) { container.appendChild(c); });
    });
  }
})();

// Delete folder button click handler
document.querySelectorAll('.btn-delete-folder').forEach(function (btn) {
  btn.addEventListener('click', function (e) {
    e.preventDefault();
    e.stopPropagation();
    var folderId = btn.getAttribute('data-folder-id');
    var folderName = btn.getAttribute('data-folder-name') || 'Folder';
    var isAudio = window.location.pathname.startsWith('/audio');
    var postUrl = isAudio ? ('/audio/folders/' + folderId + '/delete') : ('/videos/folders/' + folderId + '/delete');

    var doDelete = function () {
      fetch(postUrl, {
        method: 'POST',
        headers: { 'Accept': 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({ redirect: window.location.pathname })
      }).then(function (res) {
        if (res.ok) {
          if (window.Swal) {
            Swal.fire({
              icon: 'success',
              title: 'Berhasil',
              text: 'Folder ' + folderName + ' berhasil dihapus',
              timer: 1000,
              showConfirmButton: false,
              background: '#182438',
              color: '#ffffff'
            }).then(function () {
              window.location.href = window.location.pathname;
            });
          } else {
            window.location.href = window.location.pathname;
          }
        } else {
          // Form fallback
          var form = document.createElement('form');
          form.method = 'POST';
          form.action = postUrl;
          var redir = document.createElement('input');
          redir.type = 'hidden';
          redir.name = 'redirect';
          redir.value = window.location.pathname;
          form.appendChild(redir);
          document.body.appendChild(form);
          form.submit();
        }
      }).catch(function () {
        var form = document.createElement('form');
        form.method = 'POST';
        form.action = postUrl;
        document.body.appendChild(form);
        form.submit();
      });
    };

    if (window.Swal) {
      Swal.fire({
        title: 'Hapus Folder?',
        html: 'Folder <b>' + escapeHtml(folderName) + '</b> akan dihapus.<br><small style="color:#94a3b8">File di dalamnya akan dipindahkan keluar folder (tidak ikut terhapus).</small>',
        icon: 'warning',
        showCancelButton: true,
        confirmButtonColor: '#ef4444',
        cancelButtonColor: '#334155',
        confirmButtonText: 'Ya, Hapus Folder',
        cancelButtonText: 'Batal',
        background: '#182438',
        color: '#ffffff'
      }).then(function (result) {
        if (result.isConfirmed) {
          doDelete();
        }
      });
    } else {
      if (confirm('Hapus folder "' + folderName + '"? File di dalamnya akan dipindahkan keluar folder.')) {
        doDelete();
      }
    }
  });
});

// Workspace Filter dropdown listener
const workspaceFilterSelect = document.getElementById('workspace-filter-select');
if (workspaceFilterSelect) {
  workspaceFilterSelect.addEventListener('change', (e) => {
    const val = e.target.value;
    if (val) {
      window.location.href = '/videos?folder=' + val;
    } else {
      window.location.href = '/videos';
    }
  });
}

// Upload — chunked with auto-resume and retry per chunk.
// Falls back to single XHR for files <= 50 MB (overhead not worth it).
(function () {
  // Tab switching for upload modal.
  const tabs = document.querySelectorAll('.modal-tabs .tab');
  tabs.forEach((tab) => {
    tab.addEventListener('click', () => {
      const target = tab.dataset.tab;
      tab.closest('.modal-card').querySelectorAll('.tab-panel').forEach(p => p.classList.remove('active'));
      tab.closest('.modal-tabs').querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
      tab.classList.add('active');
      const panel = document.getElementById(target);
      if (panel) panel.classList.add('active');
    });
  });

  const form = document.getElementById('upload-form');
  if (!form) return;
  const dlg = document.getElementById('upload');
  const progress = document.getElementById('upload-progress');
  const bar = progress.querySelector('.progress-bar');
  const label = progress.querySelector('.progress-label');
  const submitBtn = document.getElementById('upload-submit');
  const cancelBtn = document.getElementById('upload-cancel');

  // Tunables — kept in sync with src/chunkUpload.js (CHUNK_SIZE = 10 MB).
  const CHUNK_SIZE = 10 * 1024 * 1024;
  const CHUNKED_THRESHOLD = 50 * 1024 * 1024;   // <= 50 MB: simple XHR
  const MAX_RETRIES_PER_CHUNK = 5;
  const RETRY_BASE_DELAY = 2000;                 // 2s, doubles each attempt
  const LS_KEY = 'awanstream:pending_upload';   // localStorage key for resume

  // -------- Resume state (localStorage) --------
  function lsGet() {
    try {
      const raw = localStorage.getItem(LS_KEY);
      if (!raw) return null;
      const v = JSON.parse(raw);
      if (!v || !v.uploadId) return null;
      return v;
    } catch (_) { return null; }
  }
  function lsSet(v) {
    try { localStorage.setItem(LS_KEY, JSON.stringify(v)); } catch (_) {}
  }
  function lsClear() {
    try { localStorage.removeItem(LS_KEY); } catch (_) {}
  }
  // File identity check — same name, size, lastModified means very likely
  // the same file. Not 100% guaranteed (could rename + edit), but good enough
  // and avoids hashing 400 MB on every modal open.
  function fileMatches(savedFile, file) {
    if (!savedFile || !file) return false;
    return savedFile.name === file.name
      && savedFile.size === file.size
      && savedFile.lastModified === file.lastModified;
  }

  function fmtBytes(n) {
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
    return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB';
  }
  function fmtEta(sec) {
    if (!Number.isFinite(sec) || sec < 0) return '—';
    const m = Math.floor(sec / 60), s = Math.floor(sec % 60);
    if (m >= 60) {
      const h = Math.floor(m / 60), mm = m % 60;
      return h + 'h ' + mm + 'm';
    }
    return m + 'm ' + s + 's';
  }
  function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

  let activeXhr = null;
  let cancelled = false;

  // Resume banner state — populated when modal opens with a pending upload.
  let pendingResume = null;     // { uploadId, totalChunks, receivedChunks[], filename, fileSize, title, folderId }
  const resumeBanner = document.getElementById('resume-banner');
  const resumeBannerInfo = document.getElementById('resume-banner-info');
  const resumeBtn = document.getElementById('resume-banner-resume');
  const discardBtn = document.getElementById('resume-banner-discard');

  function hideResumeBanner() {
    if (resumeBanner) resumeBanner.style.display = 'none';
    pendingResume = null;
  }

  async function checkPendingUpload() {
    hideResumeBanner();
    const saved = lsGet();
    if (!saved || !saved.uploadId) return;
    // Ask server if session still exists & is incomplete.
    let info;
    try {
      const r = await fetch('/videos/chunked/' + encodeURIComponent(saved.uploadId) + '/status');
      if (!r.ok) { lsClear(); return; }
      info = await r.json();
    } catch (_) { return; }
    if (!info || info.complete) { lsClear(); return; }
    pendingResume = {
      uploadId: info.uploadId,
      filename: info.filename,
      fileSize: info.fileSize,
      totalChunks: info.totalChunks,
      receivedChunks: info.receivedChunks || [],
      savedFile: saved.file || null,
      title: saved.title || '',
      folderId: saved.folderId || '',
    };
    const pct = Math.round((pendingResume.receivedChunks.length / pendingResume.totalChunks) * 100);
    if (resumeBannerInfo) {
      resumeBannerInfo.textContent = pendingResume.filename
        + ' · ' + fmtBytes(pendingResume.fileSize)
        + ' · ' + pct + '% done (' + pendingResume.receivedChunks.length + '/' + pendingResume.totalChunks + ' chunks)';
    }
    if (resumeBanner) resumeBanner.style.display = 'flex';
  }

  if (discardBtn) {
    discardBtn.addEventListener('click', async () => {
      if (!pendingResume) { hideResumeBanner(); return; }
      try {
        await fetch('/videos/chunked/' + encodeURIComponent(pendingResume.uploadId), { method: 'DELETE' });
      } catch (_) {}
      lsClear();
      hideResumeBanner();
    });
  }

  if (resumeBtn) {
    resumeBtn.addEventListener('click', () => {
      if (!pendingResume) return;
      // User must re-select the same file (browsers don't keep file handles across reloads).
      const fileInput = form.querySelector('input[type=file]');
      fileInput.click();
      // Once user picks a file, the change handler below will validate it
      // matches and trigger the resumed upload automatically.
      fileInput.dataset.pendingResume = '1';
    });
  }

  // When user picks a file with a pending resume, validate match.
  const fileInputForResume = form.querySelector('input[type=file]');
  if (fileInputForResume) {
    fileInputForResume.addEventListener('change', () => {
      if (!fileInputForResume.dataset.pendingResume || !pendingResume) return;
      delete fileInputForResume.dataset.pendingResume;
      const f = fileInputForResume.files && fileInputForResume.files[0];
      if (!f) return;
      if (!fileMatches(pendingResume.savedFile, f)) {
        if (!confirm('File yang dipilih beda dengan upload sebelumnya (nama/ukuran/tanggal modifikasi).\n\nLanjut sebagai upload baru? (Upload lama akan di-discard)')) {
          fileInputForResume.value = '';
          return;
        }
        // Discard old session, treat as fresh upload.
        fetch('/videos/chunked/' + encodeURIComponent(pendingResume.uploadId), { method: 'DELETE' }).catch(() => {});
        lsClear();
        hideResumeBanner();
        return;
      }
      // File matches — auto-submit to trigger resumed upload.
      hideResumeBanner();
      // Defer submit so the change event finishes first.
      setTimeout(() => form.requestSubmit(), 0);
    });
  }

  // ---- Single-XHR fallback (for small files) ----
  function uploadSimple(file, title, folderId) {
    return new Promise((resolve, reject) => {
      const data = new FormData();
      data.append('video', file);
      if (title) data.append('title', title);
      if (folderId) data.append('folder_id', folderId);

      const xhr = new XMLHttpRequest();
      activeXhr = xhr;
      xhr.open('POST', '/videos/upload');

      const started = Date.now();
      xhr.upload.onprogress = (ev) => {
        if (!ev.lengthComputable) return;
        const pct = Math.min(100, Math.round((ev.loaded / ev.total) * 100));
        bar.style.width = pct + '%';
        const elapsed = (Date.now() - started) / 1000;
        const speed = ev.loaded / Math.max(1, elapsed);
        const eta = speed > 0 ? (ev.total - ev.loaded) / speed : null;
        label.textContent = [
          pct + '%',
          fmtBytes(ev.loaded) + ' / ' + fmtBytes(ev.total),
          fmtBytes(speed) + '/s',
          'eta ' + fmtEta(eta),
        ].join(' · ');
      };
      xhr.onload = () => {
        activeXhr = null;
        if (xhr.status >= 200 && xhr.status < 400) resolve();
        else reject(new Error('HTTP ' + xhr.status));
      };
      xhr.onerror = () => { activeXhr = null; reject(new Error('Network error')); };
      xhr.onabort = () => { activeXhr = null; reject(new Error('aborted')); };
      xhr.send(data);
    });
  }

  // ---- Chunked upload with per-chunk retry ----
  // If `existing` is provided ({uploadId, totalChunks, receivedSet}), we skip
  // init and resume from where we left off.
  async function uploadChunked(file, title, folderId, existing) {
    let uploadId, totalChunks;
    let receivedSet = new Set();

    if (existing) {
      uploadId = existing.uploadId;
      totalChunks = existing.totalChunks;
      receivedSet = existing.receivedSet || new Set();
      label.textContent = 'resuming (' + receivedSet.size + '/' + totalChunks + ' chunks done)…';
    } else {
      label.textContent = 'preparing chunks…';
      const initRes = await fetch('/videos/chunked/init', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename: file.name, fileSize: file.size }),
      });
      if (!initRes.ok) {
        const err = await initRes.json().catch(() => ({ error: 'HTTP ' + initRes.status }));
        throw new Error(err.error || 'init failed');
      }
      const init = await initRes.json();
      uploadId = init.uploadId;
      totalChunks = init.totalChunks;
      // Persist for resume.
      lsSet({
        uploadId, totalChunks,
        title: title || '',
        folderId: folderId || '',
        file: { name: file.name, size: file.size, lastModified: file.lastModified },
        startedAt: Date.now(),
      });
    }

    // Start counters reflect already-uploaded chunks (resume).
    let bytesUploaded = receivedSet.size * CHUNK_SIZE;
    if (bytesUploaded > file.size) bytesUploaded = file.size; // last chunk smaller
    const startedAt = Date.now();
    let lastSpeedSampleTs = startedAt;
    let lastSpeedSampleBytes = bytesUploaded;
    let smoothedSpeed = 0;

    for (let i = 0; i < totalChunks; i++) {
      if (cancelled) throw new Error('aborted');
      if (receivedSet.has(i)) continue; // already on server

      const start = i * CHUNK_SIZE;
      const end = Math.min(start + CHUNK_SIZE, file.size);
      const blob = file.slice(start, end);

      let attempt = 0;
      while (true) {
        if (cancelled) throw new Error('aborted');
        try {
          await sendChunk(uploadId, i, blob, (chunkLoaded) => {
            const totalLoaded = bytesUploaded + chunkLoaded;
            const pct = Math.min(99, Math.round((totalLoaded / file.size) * 100));
            bar.style.width = pct + '%';
            const now = Date.now();
            const dt = (now - lastSpeedSampleTs) / 1000;
            if (dt >= 1) {
              const inst = (totalLoaded - lastSpeedSampleBytes) / dt;
              smoothedSpeed = smoothedSpeed === 0 ? inst : smoothedSpeed * 0.7 + inst * 0.3;
              lastSpeedSampleTs = now;
              lastSpeedSampleBytes = totalLoaded;
            }
            const eta = smoothedSpeed > 0 ? (file.size - totalLoaded) / smoothedSpeed : null;
            label.textContent = [
              pct + '%',
              fmtBytes(totalLoaded) + ' / ' + fmtBytes(file.size),
              (smoothedSpeed > 0 ? fmtBytes(smoothedSpeed) + '/s' : '…'),
              'eta ' + fmtEta(eta),
              'chunk ' + (i + 1) + '/' + totalChunks + (attempt > 0 ? ' (retry ' + attempt + ')' : ''),
            ].join(' · ');
          });
          break; // success
        } catch (err) {
          if (cancelled) throw new Error('aborted');
          attempt++;
          if (attempt > MAX_RETRIES_PER_CHUNK) {
            throw new Error('Chunk ' + (i + 1) + ' failed after ' + MAX_RETRIES_PER_CHUNK + ' retries: ' + err.message);
          }
          const delay = Math.min(30000, RETRY_BASE_DELAY * Math.pow(2, attempt - 1));
          label.textContent = 'chunk ' + (i + 1) + '/' + totalChunks + ' failed (' + err.message + '), retry in ' + Math.round(delay / 1000) + 's…';
          await sleep(delay);
        }
      }
      bytesUploaded += blob.size;
      receivedSet.add(i);
    }

    // 3. Finalize: server merges chunks, creates video row.
    if (cancelled) throw new Error('aborted');
    label.textContent = 'finalizing…';
    bar.style.width = '99%';
    const finRes = await fetch('/videos/chunked/' + uploadId + '/finalize', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: title || '', folder_id: folderId || null }),
    });
    if (!finRes.ok) {
      const err = await finRes.json().catch(() => ({ error: 'HTTP ' + finRes.status }));
      throw new Error(err.error || 'finalize failed');
    }
    bar.style.width = '100%';
    lsClear();
    return uploadId;
  }

  // Send a single chunk via XHR so we get upload progress events.
  function sendChunk(uploadId, index, blob, onProgress) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      activeXhr = xhr;
      xhr.open('PUT', '/videos/chunked/' + uploadId + '/' + index);
      xhr.upload.onprogress = (ev) => {
        if (ev.lengthComputable && onProgress) onProgress(ev.loaded);
      };
      xhr.onload = () => {
        activeXhr = null;
        if (xhr.status >= 200 && xhr.status < 400) {
          resolve();
        } else {
          let msg = 'HTTP ' + xhr.status;
          try {
            const j = JSON.parse(xhr.responseText);
            if (j && j.error) msg = j.error;
          } catch (_) {}
          reject(new Error(msg));
        }
      };
      xhr.onerror = () => { activeXhr = null; reject(new Error('network error')); };
      xhr.onabort = () => { activeXhr = null; reject(new Error('aborted')); };
      xhr.ontimeout = () => { activeXhr = null; reject(new Error('timeout')); };
      // No xhr.timeout — chunk size keeps requests bounded; rely on retry on stall.
      xhr.send(blob);
    });
  }

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fileInput = form.querySelector('input[type=file]');
    if (!fileInput.files || fileInput.files.length === 0) return;

    const file = fileInput.files[0];
    const title = form.querySelector('input[name="title"]').value.trim();
    const folderField = form.querySelector('[name="folder_id"]');
    const folderId = folderField ? folderField.value : '';

    cancelled = false;
    progress.style.display = 'block';
    bar.style.width = '0%';
    label.textContent = 'starting…';
    submitBtn.disabled = true;
    submitBtn.textContent = 'Uploading…';
    cancelBtn.textContent = 'Batalkan upload';

    // If a resume is in progress and the picked file matches, resume.
    let existing = null;
    if (pendingResume && fileMatches(pendingResume.savedFile, file)) {
      existing = {
        uploadId: pendingResume.uploadId,
        totalChunks: pendingResume.totalChunks,
        receivedSet: new Set(pendingResume.receivedChunks),
      };
    }

    // Disk pre-check (skip for resume — server already accepted earlier).
    if (!existing) {
      try {
        const r = await fetch('/videos/disk-check?bytes=' + file.size, { cache: 'no-store' });
        if (r.ok) {
          const dc = await r.json();
          if (!dc.ok) {
            const free = dc.stats ? fmtBytes(dc.stats.free) : '?';
            label.textContent = 'disk hampir penuh: free ' + free + ' (' + (dc.reason || 'tidak cukup') + ')';
            submitBtn.disabled = false;
            submitBtn.textContent = 'Upload';
            cancelBtn.textContent = 'Batal';
            return;
          }
        }
      } catch (_) { /* server unreachable — let backend reject if needed */ }
    }

    try {
      if (file.size <= CHUNKED_THRESHOLD && !existing) {
        await uploadSimple(file, title, folderId);
      } else {
        await uploadChunked(file, title, folderId, existing);
      }
      label.textContent = 'done, reloading…';
      try { dlg.close(); } catch (_) {}
      window.location.href = '/videos';
    } catch (err) {
      if (err && err.message === 'aborted') {
        label.textContent = 'upload dibatalkan (chunks kept on server, refresh untuk Resume)';
        bar.style.width = '0%';
      } else {
        label.textContent = 'upload failed: ' + (err && err.message ? err.message : err);
      }
      submitBtn.disabled = false;
      submitBtn.textContent = 'Upload';
      cancelBtn.textContent = 'Batal';
    }
  });

  cancelBtn.addEventListener('click', (e) => {
    if (!submitBtn.disabled) return; // not uploading, default close
    e.preventDefault();
    e.stopPropagation();
    cancelled = true;
    if (activeXhr && activeXhr.readyState !== XMLHttpRequest.DONE) {
      try { activeXhr.abort(); } catch (_) {}
      activeXhr = null;
    }
  }, true);

  // Prevent closing the modal when upload is in progress (ESC key)
  dlg.addEventListener('cancel', (e) => {
    if (submitBtn.disabled) {
      e.preventDefault();
    }
  });

  // Prevent closing the modal when upload is in progress (backdrop click or 'x' button)
  dlg.addEventListener('click', (e) => {
    if (submitBtn.disabled) {
      const closeBtn = e.target.closest('[data-close-modal]');
      if (closeBtn || e.target === dlg) {
        e.preventDefault();
        e.stopPropagation();
      }
    }
  }, true);

  dlg.addEventListener('modal:before-open', () => {
    progress.style.display = 'none';
    bar.style.width = '0%';
    label.textContent = 'starting…';
    submitBtn.disabled = false;
    submitBtn.textContent = 'Upload';
    cancelBtn.textContent = 'Batal';
    cancelled = false;
    activeXhr = null;
    form.reset();
    // Check for pending upload to offer resume.
    checkPendingUpload();
  });
})();

// Video preview player modal
(function() {
  const dlg = document.getElementById('video-preview');
  if (!dlg) return;
  const player = document.getElementById('preview-player');
  const titleEl = document.getElementById('preview-title');
  const infoEl = document.getElementById('preview-info');
  const errorEl = document.getElementById('preview-error');
  const captureBtn = document.getElementById('preview-capture-thumb');
  const downloadBtn = document.getElementById('preview-download-thumb');
  const statusEl = document.getElementById('preview-thumb-status');
  let currentVideoId = null;

  document.addEventListener('modal:before-open', (e) => {
    if (e.detail.id !== 'video-preview') return;
    const btn = e.detail.trigger;
    if (!btn) return;
    const src = btn.dataset.videoSrc || '';
    currentVideoId = btn.dataset.videoId || null;
    titleEl.textContent = btn.dataset.videoTitle || 'Preview';
    infoEl.textContent = btn.dataset.videoInfo || '';
    errorEl.style.display = 'none';
    player.style.display = 'block';
    player.src = src;
    player.load();
    statusEl.textContent = '';
    if (currentVideoId) {
      downloadBtn.href = '/videos/' + currentVideoId + '/thumb/download';
      downloadBtn.style.display = 'inline-flex';
      captureBtn.style.display = 'inline-flex';
    } else {
      downloadBtn.style.display = 'none';
      captureBtn.style.display = 'none';
    }
  });

  player.addEventListener('error', () => {
    player.style.display = 'none';
    errorEl.style.display = 'block';
  });

  dlg.addEventListener('close', () => {
    player.pause();
    player.removeAttribute('src');
    player.load(); // release memory
    currentVideoId = null;
  });

  if (captureBtn) {
    captureBtn.addEventListener('click', async () => {
      if (!currentVideoId) return;
      const t = player.currentTime;
      if (!Number.isFinite(t)) {
        statusEl.textContent = 'Player belum siap.';
        return;
      }
      captureBtn.disabled = true;
      statusEl.textContent = `⏳ Capturing frame at ${t.toFixed(1)}s…`;
      try {
        const fd = new FormData();
        fd.append('at_second', t.toFixed(3));
        const r = await fetch('/videos/' + currentVideoId + '/regen-thumb', {
          method: 'POST',
          headers: { 'Accept': 'application/json' },
          body: fd,
        });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const j = await r.json();
        if (!j.ok) throw new Error(j.error || 'Failed');
        statusEl.textContent = `✓ Thumbnail updated (frame at ${t.toFixed(1)}s). Refresh library untuk lihat.`;
        // Bust cache on thumbnail images for this video in any open tab.
        document.querySelectorAll('img[src^="/videos/' + currentVideoId + '/thumb"]').forEach(img => {
          img.src = '/videos/' + currentVideoId + '/thumb?v=' + Date.now();
        });
      } catch (err) {
        statusEl.textContent = '✗ Gagal: ' + err.message;
      } finally {
        captureBtn.disabled = false;
      }
    });
  }
})();

// Populate edit-video modal with current data.
document.addEventListener('modal:before-open', (e) => {
  if (e.detail.id !== 'edit-video') return;
  const btn = e.detail.trigger;
  if (!btn || !btn.dataset.videoId) return;
  document.getElementById('edit-video-form').action = '/videos/' + btn.dataset.videoId + '/edit';
  document.getElementById('edit-video-title').value = btn.dataset.videoTitle || '';
  document.getElementById('edit-video-folder').value = btn.dataset.folderId || '';
});

// YouTube Upload Modal
(function() {
  const form = document.getElementById('upload-youtube-form');
  if (!form) return;
  const titleEl = document.getElementById('yt-upload-title');
  const submitBtn = document.getElementById('yt-upload-submit-btn');
  const closeBtn = document.getElementById('yt-upload-close-btn');
  const cancelBtn = document.getElementById('yt-upload-cancel-btn');
  const progressDiv = document.getElementById('yt-upload-progress');
  const progressBar = document.getElementById('yt-upload-bar');
  const statusEl = document.getElementById('yt-upload-status');
  const errEl = document.getElementById('yt-upload-error');
  const doneEl = document.getElementById('yt-upload-done');

  let currentVideoId = null;
  let currentJobId = null;
  let pollTimer = null;
  let resumeMode = false; // true if reopened to track an in-flight upload

  function resetModal() {
    progressDiv.style.display = 'none';
    progressBar.style.width = '0%';
    statusEl.textContent = '';
    errEl.style.display = 'none';
    errEl.textContent = '';
    doneEl.style.display = 'none';
    doneEl.innerHTML = '';
    submitBtn.disabled = false;
    submitBtn.style.display = '';
    cancelBtn.style.display = 'none';
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    resumeMode = false;
  }

  function fmtBytes(b) {
    if (!b) return '0 B';
    if (b < 1024) return b + ' B';
    if (b < 1024*1024) return (b/1024).toFixed(1) + ' KB';
    if (b < 1024*1024*1024) return (b/(1024*1024)).toFixed(1) + ' MB';
    return (b/(1024*1024*1024)).toFixed(2) + ' GB';
  }

  document.addEventListener('modal:before-open', (e) => {
    if (e.detail.id !== 'upload-youtube') return;
    const btn = e.detail.trigger;
    if (!btn) return;
    currentVideoId = btn.dataset.videoId;
    titleEl.value = btn.dataset.videoTitle || '';
    resetModal();
  });

  document.getElementById('upload-youtube').addEventListener('close', () => {
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  });

  async function pollProgress() {
    if (!currentJobId) return;
    try {
      const r = await fetch('/youtube/upload/' + currentJobId + '/progress', { cache: 'no-store' });
      if (!r.ok) {
        if (r.status === 404) {
          // Job expired from memory, assume done — reload to show new state.
          clearInterval(pollTimer); pollTimer = null;
          window.location.reload();
        }
        return;
      }
      const j = await r.json();
      if (!j.ok) return;
      progressBar.style.width = (j.percent || 0) + '%';
      const sent = fmtBytes(j.bytesSent);
      const total = fmtBytes(j.totalBytes);
      statusEl.textContent = (j.status === 'pending' ? 'Preparing…' : 'Uploading') +
        ' — ' + (j.percent || 0) + '% (' + sent + ' / ' + total + ')';

      if (j.status === 'done') {
        clearInterval(pollTimer); pollTimer = null;
        cancelBtn.style.display = 'none';
        doneEl.style.display = 'block';
        const ytId = encodeURIComponent(j.youtubeVideoId || '');
        doneEl.innerHTML =
          '✓ Upload selesai!<br>' +
          '<a href="https://studio.youtube.com/video/' + ytId + '/edit" target="_blank" rel="noopener" class="btn btn-primary" style="margin-top:8px;">Open in YouTube Studio</a> ' +
          '<a href="https://www.youtube.com/watch?v=' + ytId + '" target="_blank" rel="noopener" class="btn" style="margin-top:8px;">View on YouTube</a>';
        statusEl.textContent = '';
      } else if (j.status === 'error') {
        clearInterval(pollTimer); pollTimer = null;
        cancelBtn.style.display = 'none';
        errEl.style.display = 'block';
        errEl.textContent = '✗ Upload gagal: ' + (j.error || 'unknown error');
        statusEl.textContent = '';
      } else if (j.status === 'cancelled') {
        clearInterval(pollTimer); pollTimer = null;
        cancelBtn.style.display = 'none';
        errEl.style.display = 'block';
        errEl.textContent = 'Upload cancelled.';
        statusEl.textContent = '';
      }
    } catch (e) { /* network blip — keep polling */ }
  }

  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (resumeMode) return; // don't submit again — already uploading
    if (!currentVideoId) return;
    resetModal();
    submitBtn.disabled = true;
    submitBtn.textContent = 'Starting…';

    const fd = new FormData(form);
    try {
      const r = await fetch('/youtube/upload/' + currentVideoId, {
        method: 'POST',
        headers: { 'Accept': 'application/json' },
        body: fd,
      });
      const j = await r.json();
      submitBtn.textContent = 'Start upload';
      if (!r.ok || !j.ok) {
        errEl.style.display = 'block';
        errEl.textContent = j.error || 'Failed to start upload';
        submitBtn.disabled = false;
        return;
      }
      currentJobId = j.jobId;
      submitBtn.style.display = 'none';
      cancelBtn.style.display = '';
      progressDiv.style.display = 'block';
      statusEl.textContent = 'Uploading — 0%';
      // Start polling.
      pollTimer = setInterval(pollProgress, 2000);
      pollProgress();
    } catch (e) {
      errEl.style.display = 'block';
      errEl.textContent = 'Network error: ' + e.message;
      submitBtn.disabled = false;
      submitBtn.textContent = 'Start upload';
    }
  });

  cancelBtn.addEventListener('click', async () => {
    if (!currentJobId) return;
    if (!confirm('Cancel upload? Progress yang sudah dikirim akan hilang.')) return;
    cancelBtn.disabled = true;
    try {
      await fetch('/youtube/upload/' + currentJobId + '/cancel', {
        method: 'POST',
        headers: { 'Accept': 'application/json' },
      });
    } catch (_) {}
    cancelBtn.disabled = false;
  });

  // Watch active jobs in the table (kalau modal closed tapi job masih running).
  // Update percent badge on YouTube icon every 3s.
  document.querySelectorAll('[data-yt-watch-job]').forEach((el) => {
    const jobId = el.dataset.ytWatchJob;
    if (!jobId) return;

    // Click handler: re-open modal in "resume mode" to show full progress detail.
    el.addEventListener('click', (ev) => {
      ev.preventDefault();
      currentJobId = jobId;
      currentVideoId = el.dataset.ytWatchVideo || null;
      resumeMode = true;
      // Pre-fill UI to "uploading" view immediately.
      resetModal();
      resumeMode = true; // resetModal clears it, set again
      titleEl.value = el.dataset.videoTitle || '(uploading)';
      submitBtn.style.display = 'none';
      cancelBtn.style.display = '';
      progressDiv.style.display = 'block';
      const pct = el.querySelector('.yt-pct');
      if (pct) statusEl.textContent = 'Reconnecting to upload — ' + pct.textContent;
      else statusEl.textContent = 'Reconnecting to upload…';
      // Open modal manually (not via data-open-modal to avoid the modal:before-open
      // event resetting state).
      const dlg = document.getElementById('upload-youtube');
      if (dlg && !dlg.open) dlg.showModal();
      // Start polling immediately.
      pollProgress();
      if (pollTimer) clearInterval(pollTimer);
      pollTimer = setInterval(pollProgress, 2000);
    });

    setInterval(async () => {
      try {
        const r = await fetch('/youtube/upload/' + jobId + '/progress', { cache: 'no-store' });
        if (!r.ok) {
          if (r.status === 404) window.location.reload(); // job done/expired
          return;
        }
        const j = await r.json();
        if (!j.ok) return;
        const pctEl = el.querySelector('.yt-pct');
        if (pctEl) pctEl.textContent = (j.percent || 0) + '%';
        el.title = 'Uploading to YouTube — ' + (j.percent || 0) + '% — klik untuk lihat detail';
        if (j.status === 'done' || j.status === 'error' || j.status === 'cancelled') {
          window.location.reload();
        }
      } catch (_) {}
    }, 3000);
  });
})();

