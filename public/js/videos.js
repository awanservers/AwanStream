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

// Upload video: bulk queue, satu file per satu file. File besar memakai
// chunked upload dengan resume + retry per chunk, file kecil XHR biasa.
// Kegagalan satu file tidak menghentikan file lain.
(function () {
  const form = document.getElementById('upload-form');
  if (!form || !window.BulkUpload) return;
  const dlg = document.getElementById('upload');
  const progress = document.getElementById('upload-progress');
  const bar = progress.querySelector('.progress-bar');
  const label = progress.querySelector('.progress-label');
  const submitBtn = document.getElementById('upload-submit');
  const cancelBtn = document.getElementById('upload-cancel');
  const fileInput = document.getElementById('upload-file-input');

  const CHUNK_SIZE = 10 * 1024 * 1024;
  const CHUNKED_THRESHOLD = 50 * 1024 * 1024;
  const MAX_RETRIES_PER_CHUNK = 5;
  const RETRY_BASE_DELAY = 2000;
  const LS_KEY = 'awanstream:pending_upload';

  function lsGet() {
    try {
      const v = JSON.parse(localStorage.getItem(LS_KEY) || 'null');
      return v && v.uploadId ? v : null;
    } catch (_) { return null; }
  }
  function lsSet(v) { try { localStorage.setItem(LS_KEY, JSON.stringify(v)); } catch (_) {} }
  function lsClear() { try { localStorage.removeItem(LS_KEY); } catch (_) {} }
  function fileMatches(saved, file) {
    return saved && file && saved.name === file.name &&
      saved.size === file.size && saved.lastModified === file.lastModified;
  }
  function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

  let activeXhr = null;
  let cancelled = false;
  let pendingResume = null;

  const queue = window.BulkUpload.create({
    input: fileInput,
    dropzone: document.getElementById('upload-dropzone'),
    list: document.getElementById('upload-file-list'),
    overall: progress,
    overallBar: bar,
    overallLabel: label,
    titleWrap: document.getElementById('upload-title-wrap'),
    maxSize: 5 * 1024 * 1024 * 1024,
    acceptExt: ['mp4', 'mkv', 'mov', 'flv', 'ts', 'webm'],
    onChange: function (items) {
      // File cocok dengan resume: langsung jalan sebagai resume.
      // Banner disembunyikan saja, pendingResume JANGAN dikosongkan di
      // sini — handler submit yang memakainya untuk tahu chunk mana
      // yang sudah ada di server. Mengosongkannya sebelum submit
      // membuat resume mulai sesi baru dan upload ulang semua chunk.
      if (pendingResume && items.length === 1 &&
          fileMatches(pendingResume.savedFile, items[0].file)) {
        hideResumeBanner();
        setTimeout(() => form.requestSubmit(), 0);
      }
    },
  });

  const resumeBanner = document.getElementById('resume-banner');
  const resumeBannerInfo = document.getElementById('resume-banner-info');
  const resumeBtn = document.getElementById('resume-banner-resume');
  const discardBtn = document.getElementById('resume-banner-discard');

  // Visual only: pendingResume stays until the submit handler consumes
  // it (or clearPendingResume below drops it for good).
  function hideResumeBanner() {
    if (resumeBanner) resumeBanner.style.display = 'none';
  }
  function clearPendingResume() {
    hideResumeBanner();
    pendingResume = null;
  }

  async function checkPendingUpload() {
    clearPendingResume();
    const saved = lsGet();
    if (!saved) return;
    let info;
    try {
      const r = await fetch('/videos/chunked/' + encodeURIComponent(saved.uploadId) + '/status');
      if (!r.ok) { lsClear(); return; }
      info = await r.json();
    } catch (_) { return; }
    if (!info) { lsClear(); return; }
    pendingResume = {
      uploadId: info.uploadId,
      filename: info.filename,
      fileSize: info.fileSize,
      totalChunks: info.totalChunks,
      receivedChunks: info.receivedChunks || [],
      complete: !!info.complete,
      savedFile: saved.file || null,
      title: saved.title || '',
      folderId: saved.folderId || '',
    };
    const pct = Math.round((pendingResume.receivedChunks.length / pendingResume.totalChunks) * 100);
    if (resumeBannerInfo) {
      resumeBannerInfo.textContent = pendingResume.complete
        ? pendingResume.filename + ' · ' +
          window.BulkUpload.fmtBytes(pendingResume.fileSize) +
          ' · 100% terkirim, penyelesaian (finalize) belum berhasil. ' +
          'Klik Lanjutkan untuk menyelesaikan tanpa upload ulang.'
        : pendingResume.filename + ' · ' +
          window.BulkUpload.fmtBytes(pendingResume.fileSize) + ' · ' + pct + '% selesai. ' +
          'Pilih file yang sama untuk melanjutkan.';
    }
    if (resumeBanner) resumeBanner.style.display = 'flex';
  }

  if (discardBtn) {
    discardBtn.addEventListener('click', async () => {
      if (!pendingResume) { clearPendingResume(); return; }
      try {
        await fetch('/videos/chunked/' + encodeURIComponent(pendingResume.uploadId), { method: 'DELETE' });
      } catch (_) {}
      lsClear();
      clearPendingResume();
    });
  }
  if (resumeBtn) {
    resumeBtn.addEventListener('click', async () => {
      if (!pendingResume) return;
      const resume = pendingResume;
      if (!resume.complete) { fileInput.click(); return; }
      // All chunks are already on the server: retry finalize directly,
      // no file pick and no re-upload needed.
      resumeBtn.disabled = true;
      try {
        const finRes = await fetch('/videos/chunked/' + resume.uploadId + '/finalize', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: resume.title || '',
            folder_id: resume.folderId || null,
          }),
        });
        if (!finRes.ok) {
          const err = await finRes.json().catch(() => ({ error: 'HTTP ' + finRes.status }));
          throw new Error(err.error || 'finalize gagal');
        }
        lsClear();
        clearPendingResume();
        window.location.reload();
      } catch (err) {
        // Re-check the session: if a chunk turned out missing/corrupt
        // the server dropped it from the received set, so this is no
        // longer finalize-only — the same file must be picked again to
        // re-upload just the missing chunk(s). Without this the banner
        // would retry a finalize that can never succeed.
        let stillComplete = true;
        try {
          const st = await fetch('/videos/chunked/' + resume.uploadId + '/status');
          if (st.ok) {
            const info = await st.json();
            resume.receivedChunks = info.receivedChunks || [];
            resume.complete = !!info.complete;
            stillComplete = resume.complete;
          }
        } catch (_) { /* keep finalize-retry wording */ }
        if (resumeBannerInfo) {
          resumeBannerInfo.textContent = stillComplete
            ? 'Finalize gagal: ' + err.message +
              ' Chunk tetap tersimpan di server, klik Lanjutkan untuk mencoba lagi.'
            : 'Finalize gagal: ' + err.message +
              ' Ada chunk yang hilang di server. Klik Lanjutkan lalu pilih file yang sama untuk mengupload ulang chunk yang hilang saja.';
        }
      } finally {
        resumeBtn.disabled = false;
      }
    });
  }

  function uploadSimple(file, title, folderId, onProgress) {
    return new Promise((resolve, reject) => {
      const data = new FormData();
      data.append('video', file);
      if (title) data.append('title', title);
      if (folderId) data.append('folder_id', folderId);
      const csrf = form.querySelector('input[name="_csrf"]');
      if (csrf) data.append('_csrf', csrf.value);

      const xhr = new XMLHttpRequest();
      activeXhr = xhr;
      xhr.open('POST', '/videos/upload');
      xhr.upload.onprogress = (ev) => {
        if (ev.lengthComputable) onProgress(ev.loaded / ev.total);
      };
      xhr.onload = () => {
        activeXhr = null;
        if (xhr.status >= 200 && xhr.status < 400) {
          // Redirect ke ?error= berarti server menolak file ini.
          try {
            const u = new URL(xhr.responseURL);
            if (u.searchParams.has('error')) {
              reject(new Error(u.searchParams.get('error')));
              return;
            }
          } catch (_) {}
          resolve();
        } else {
          reject(new Error('HTTP ' + xhr.status));
        }
      };
      xhr.onerror = () => { activeXhr = null; reject(new Error('koneksi gagal')); };
      xhr.onabort = () => { activeXhr = null; reject(new Error('aborted')); };
      xhr.send(data);
    });
  }

  function sendChunk(uploadId, index, blob, onProgress) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      activeXhr = xhr;
      xhr.open('PUT', '/videos/chunked/' + uploadId + '/' + index);
      xhr.upload.onprogress = (ev) => {
        if (ev.lengthComputable) onProgress(ev.loaded);
      };
      xhr.onload = () => {
        activeXhr = null;
        if (xhr.status >= 200 && xhr.status < 400) resolve();
        else {
          let msg = 'HTTP ' + xhr.status;
          try {
            const j = JSON.parse(xhr.responseText);
            if (j && j.error) msg = j.error;
          } catch (_) {}
          reject(new Error(msg));
        }
      };
      xhr.onerror = () => { activeXhr = null; reject(new Error('koneksi gagal')); };
      xhr.onabort = () => { activeXhr = null; reject(new Error('aborted')); };
      xhr.send(blob);
    });
  }

  async function uploadChunked(file, title, folderId, existing, onProgress) {
    let uploadId, totalChunks;
    let receivedSet = new Set();
    if (existing) {
      uploadId = existing.uploadId;
      totalChunks = existing.totalChunks;
      receivedSet = existing.receivedSet || new Set();
    } else {
      const initRes = await fetch('/videos/chunked/init', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename: file.name, fileSize: file.size }),
      });
      if (!initRes.ok) {
        const err = await initRes.json().catch(() => ({ error: 'HTTP ' + initRes.status }));
        throw new Error(err.error || 'init gagal');
      }
      const init = await initRes.json();
      uploadId = init.uploadId;
      totalChunks = init.totalChunks;
      lsSet({
        uploadId, totalChunks,
        title: title || '',
        folderId: folderId || '',
        file: { name: file.name, size: file.size, lastModified: file.lastModified },
        startedAt: Date.now(),
      });
    }

    let bytesUploaded = Math.min(receivedSet.size * CHUNK_SIZE, file.size);
    onProgress(file.size ? bytesUploaded / file.size : 0);

    for (let i = 0; i < totalChunks; i++) {
      if (cancelled) throw new Error('aborted');
      if (receivedSet.has(i)) continue;
      const start = i * CHUNK_SIZE;
      const blob = file.slice(start, Math.min(start + CHUNK_SIZE, file.size));
      let attempt = 0;
      while (true) {
        if (cancelled) throw new Error('aborted');
        try {
          await sendChunk(uploadId, i, blob, (loaded) => {
            onProgress(Math.min(0.99, (bytesUploaded + loaded) / file.size));
          });
          break;
        } catch (err) {
          if (cancelled) throw new Error('aborted');
          attempt++;
          if (attempt > MAX_RETRIES_PER_CHUNK) {
            throw new Error('chunk ' + (i + 1) + ' gagal: ' + err.message);
          }
          await sleep(Math.min(30000, RETRY_BASE_DELAY * Math.pow(2, attempt - 1)));
        }
      }
      bytesUploaded += blob.size;
      receivedSet.add(i);
      onProgress(Math.min(0.99, bytesUploaded / file.size));
    }

    if (cancelled) throw new Error('aborted');
    const finRes = await fetch('/videos/chunked/' + uploadId + '/finalize', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: title || '', folder_id: folderId || null }),
    });
    if (!finRes.ok) {
      const err = await finRes.json().catch(() => ({ error: 'HTTP ' + finRes.status }));
      throw new Error(err.error || 'finalize gagal');
    }
    lsClear();
  }

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const items = queue.items();
    if (items.length === 0) {
      fileInput.click();
      return;
    }
    const titleInput = form.querySelector('input[name="title"]');
    const title = items.length === 1 && titleInput ? titleInput.value.trim() : '';
    const folderField = form.querySelector('[name="folder_id"]');
    const folderId = folderField ? folderField.value : '';

    cancelled = false;
    submitBtn.disabled = true;
    submitBtn.textContent = 'Mengupload…';
    cancelBtn.textContent = 'Batalkan upload';

    // Cek ruang disk untuk total file yang belum selesai.
    const pendingBytes = items
      .filter(i => i.status !== 'done' && i.status !== 'invalid')
      .reduce((sum, i) => sum + i.file.size, 0);
    try {
      const r = await fetch('/videos/disk-check?bytes=' + pendingBytes, { cache: 'no-store' });
      if (r.ok) {
        const dc = await r.json();
        if (!dc.ok) {
          label.textContent = 'Disk hampir penuh, ruang bebas ' +
            (dc.stats ? window.BulkUpload.fmtBytes(dc.stats.free) : '?') + '.';
          submitBtn.disabled = false;
          submitBtn.textContent = 'Upload';
          cancelBtn.textContent = 'Batal';
          return;
        }
      }
    } catch (_) { /* backend tetap menolak bila memang penuh */ }

    const result = await queue.run(async (file, item, onProgress) => {
      let existing = null;
      if (pendingResume && fileMatches(pendingResume.savedFile, file)) {
        existing = {
          uploadId: pendingResume.uploadId,
          totalChunks: pendingResume.totalChunks,
          receivedSet: new Set(pendingResume.receivedChunks),
        };
        pendingResume = null;
      }
      if (file.size <= CHUNKED_THRESHOLD && !existing) {
        await uploadSimple(file, title, folderId, onProgress);
      } else {
        await uploadChunked(file, title, folderId, existing, onProgress);
      }
    });

    submitBtn.disabled = false;
    cancelBtn.textContent = 'Batal';
    if (result.cancelled) {
      submitBtn.textContent = 'Upload';
      label.textContent = 'Upload dibatalkan. File besar yang terputus bisa dilanjutkan dari banner resume.';
      checkPendingUpload();
      return;
    }
    if (result.failed === 0) {
      label.textContent = 'Selesai, memuat ulang daftar…';
      try { dlg.close(); } catch (_) {}
      window.location.reload();
    } else {
      submitBtn.textContent = 'Upload ulang yang gagal';
      label.textContent = result.ok + ' selesai, ' + result.failed +
        ' gagal. Perbaiki penyebabnya lalu upload ulang, atau tutup modal untuk melihat yang sudah masuk.';
      checkPendingUpload();
    }
  });

  cancelBtn.addEventListener('click', (e) => {
    if (!queue.isRunning()) return;
    e.preventDefault();
    e.stopPropagation();
    cancelled = true;
    queue.cancel();
    if (activeXhr && activeXhr.readyState !== XMLHttpRequest.DONE) {
      try { activeXhr.abort(); } catch (_) {}
      activeXhr = null;
    }
  }, true);

  dlg.addEventListener('cancel', (e) => {
    // stopPropagation too: the global modal controller listens for
    // 'cancel' on document and would close the dialog anyway.
    if (queue.isRunning()) { e.preventDefault(); e.stopPropagation(); }
  });
  dlg.addEventListener('click', (e) => {
    if (!queue.isRunning()) return;
    if (e.target.closest('[data-close-modal]') || e.target === dlg) {
      e.preventDefault();
      e.stopPropagation();
    }
  }, true);

  dlg.addEventListener('modal:before-open', () => {
    if (queue.isRunning()) return;
    queue.reset();
    form.reset();
    submitBtn.disabled = false;
    submitBtn.textContent = 'Upload';
    cancelBtn.textContent = 'Batal';
    cancelled = false;
    activeXhr = null;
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
  const templateEl = document.getElementById('yt-upload-template');

  // Choosing a template fills description/tags/category/privacy/AI
  // declaration; the user can still edit every field afterwards and
  // what is in the form is exactly what gets sent.
  if (templateEl) {
    templateEl.addEventListener('change', () => {
      const opt = templateEl.selectedOptions && templateEl.selectedOptions[0];
      if (!opt || !opt.value) { resetTemplateFields(); return; }
      const desc = document.getElementById('yt-upload-description');
      const tags = document.getElementById('yt-upload-tags');
      const privacy = document.getElementById('yt-upload-privacy');
      const category = document.getElementById('yt-upload-category');
      const ai = document.getElementById('yt-upload-ai');
      if (desc) desc.value = opt.dataset.description || '';
      if (tags) tags.value = opt.dataset.tags || '';
      if (privacy && opt.dataset.privacy) privacy.value = opt.dataset.privacy;
      if (category && opt.dataset.categoryId) category.value = opt.dataset.categoryId;
      if (ai) ai.checked = opt.dataset.isAiContent === '1';
    });
  }

  let currentVideoId = null;
  let currentJobId = null;
  let pollTimer = null;
  let resumeMode = false; // true if reopened to track an in-flight upload

  // Explicit defaults for a fresh upload form. Every field is reset
  // when the modal opens for another video, so channel/template/
  // description/tags/privacy/category/AI choices never leak across
  // videos. (resetModal below only resets progress UI — it also runs
  // on submit, where wiping the fields would destroy the user's input.)
  const YT_DEFAULTS = { privacy: 'unlisted', categoryId: '10' };
  function resetTemplateFields() {
    const desc = document.getElementById('yt-upload-description');
    const tags = document.getElementById('yt-upload-tags');
    const privacy = document.getElementById('yt-upload-privacy');
    const category = document.getElementById('yt-upload-category');
    const ai = document.getElementById('yt-upload-ai');
    if (desc) desc.value = '';
    if (tags) tags.value = '';
    if (privacy) privacy.value = YT_DEFAULTS.privacy;
    if (category) category.value = YT_DEFAULTS.categoryId;
    if (ai) ai.checked = false;
  }
  function resetUploadFields() {
    const account = document.getElementById('yt-upload-account');
    if (account) {
      // Sole valid channel is preselected; with 0 or >1 the explicit
      // placeholder ("— Pilih channel —") is the default again.
      const values = Array.from(account.options).map((o) => o.value).filter(Boolean);
      account.value = values.length === 1 ? values[0] : '';
    }
    if (templateEl) templateEl.value = '';
    resetTemplateFields();
  }

  function resetModal() {
    progressDiv.style.display = 'none';
    progressBar.style.width = '0%';
    statusEl.textContent = '';
    errEl.style.display = 'none';
    errEl.textContent = '';
    doneEl.style.display = 'none';
    doneEl.innerHTML = '';
    const accountEl = document.getElementById('yt-upload-account');
    const hasValidChannel = !!accountEl && !accountEl.disabled
      && Array.from(accountEl.options).some((o) => o.value);
    submitBtn.disabled = !hasValidChannel;
    submitBtn.textContent = 'Start upload';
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
    currentJobId = null;
    resetUploadFields();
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
          (j.warning ? '⚠ ' + j.warning.replace(/</g, '&lt;') + '<br>' : '') +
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

    // Urlencoded, NOT FormData/multipart: the server parses urlencoded
    // bodies, and multipart fields used to vanish silently (title /
    // privacy / category / channel never arrived).
    const body = new URLSearchParams(new FormData(form));
    try {
      const r = await fetch('/youtube/upload/' + currentVideoId, {
        method: 'POST',
        headers: {
          'Accept': 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: body.toString(),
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
    if (!confirm('Cancel upload? Sesi resumable di YouTube juga dibatalkan.')) return;
    cancelBtn.disabled = true;
    try {
      await fetch('/youtube/upload/' + currentJobId + '/cancel', {
        method: 'POST',
        headers: { 'Accept': 'application/json' },
      });
    } catch (_) {}
    cancelBtn.disabled = false;
  });

  // Resume an interrupted upload from its stored resumable session.
  document.querySelectorAll('[data-yt-resume-upload]').forEach((el) => {
    el.addEventListener('click', async () => {
      el.disabled = true;
      try {
        const r = await fetch('/youtube/uploads/' + el.dataset.ytResumeUpload + '/resume', {
          method: 'POST',
          headers: { 'Accept': 'application/json' },
        });
        const j = await r.json().catch(() => ({}));
        if (!r.ok || !j.ok) throw new Error(j.error || 'Gagal melanjutkan upload');
        window.location.reload();
      } catch (e) {
        el.disabled = false;
        alert('Gagal melanjutkan upload: ' + e.message);
      }
    });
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

