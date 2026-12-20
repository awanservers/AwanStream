// Real-time WIB Clock in Modal Header
function updateShModalClock() {
  const el = document.getElementById('sh-modal-clock-text');
  if (!el) return;
  const now = new Date();
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
  const day = String(now.getDate()).padStart(2, '0');
  const month = months[now.getMonth()];
  const year = now.getFullYear();
  const hours = String(now.getHours()).padStart(2, '0');
  const minutes = String(now.getMinutes()).padStart(2, '0');
  const seconds = String(now.getSeconds()).padStart(2, '0');
  el.textContent = day + ' ' + month + ' ' + year + ', ' + hours + ':' + minutes + ':' + seconds;
}
setInterval(updateShModalClock, 1000);
updateShModalClock();

// Switch Live Source (Video vs Playlist)
function shSetSource(source) {
  const cardVideo = document.getElementById('sh-source-card-video');
  const cardPlaylist = document.getElementById('sh-source-card-playlist');
  const secVideo = document.getElementById('sh-video-section');
  const secPlaylist = document.getElementById('sh-playlist-section');
  const inputType = document.getElementById('sh-source-type-val');
  const selectVideo = document.getElementById('sh-select-video');
  const selectPlaylist = document.getElementById('sh-select-playlist');

  inputType.value = source;

  if (source === 'playlist') {
    cardVideo.classList.remove('active');
    cardPlaylist.classList.add('active');
    secVideo.style.display = 'none';
    secPlaylist.style.display = 'block';
    if (selectVideo) {
      selectVideo.disabled = true;
      selectVideo.required = false;
    }
    if (selectPlaylist) {
      selectPlaylist.disabled = false;
      selectPlaylist.required = true;
    }
  } else {
    cardPlaylist.classList.remove('active');
    cardVideo.classList.add('active');
    secPlaylist.style.display = 'none';
    secVideo.style.display = 'block';
    if (selectPlaylist) {
      selectPlaylist.disabled = true;
      selectPlaylist.required = false;
    }
    if (selectVideo) {
      selectVideo.disabled = false;
      selectVideo.required = true;
    }
  }
}

// Set Loop for Single Video
function shSetVideoLoop(isLoop) {
  const btnOn = document.getElementById('sh-btn-loop-on');
  const btnOff = document.getElementById('sh-btn-loop-off');
  const inputLoop = document.getElementById('sh-loop-video-val');

  if (isLoop) {
    btnOn.classList.add('active');
    btnOff.classList.remove('active');
    inputLoop.value = '1';
  } else {
    btnOff.classList.add('active');
    btnOn.classList.remove('active');
    inputLoop.value = '0';
  }
}

// Set Mode for Playlist (Urut | Acak | Tanpa Loop)
function shSetPlaylistMode(mode) {
  const btnUrut = document.getElementById('sh-pl-mode-urut');
  const btnAcak = document.getElementById('sh-pl-mode-acak');
  const btnNoLoop = document.getElementById('sh-pl-mode-noloop');
  const inputMode = document.getElementById('sh-playlist-mode-val');

  btnUrut.classList.remove('active');
  btnAcak.classList.remove('active');
  btnNoLoop.classList.remove('active');

  if (mode === 'acak') {
    btnAcak.classList.add('active');
  } else if (mode === 'tanpa_loop') {
    btnNoLoop.classList.add('active');
  } else {
    btnUrut.classList.add('active');
  }
  inputMode.value = mode;
}

// Platform Change Handler
function shHandlePlatformChange(val) {
  const rtmpVal = document.getElementById('sh-rtmp-url-val');
  const customWrap = document.getElementById('sh-custom-rtmp-wrap');
  const customInput = document.getElementById('sh-custom-rtmp-input');
  const ytApiWrap = document.getElementById('sh-yt-api-wrap');

  if (val === 'custom') {
    customWrap.style.display = 'block';
    ytApiWrap.style.display = 'none';
    rtmpVal.value = customInput.value || '';
    customInput.required = true;
  } else {
    customWrap.style.display = 'none';
    customInput.required = false;
    if (typeof PLATFORM_PRESETS !== 'undefined' && PLATFORM_PRESETS[val] && PLATFORM_PRESETS[val].url) {
      rtmpVal.value = PLATFORM_PRESETS[val].url;
    }
    if (val === 'youtube') {
      ytApiWrap.style.display = 'block';
    } else {
      ytApiWrap.style.display = 'none';
    }
  }
}

// YouTube API Checkbox Toggle
function shToggleYtApi(checked) {
  const content = document.getElementById('sh-yt-api-content');
  const streamKeyInput = document.getElementById('sh-stream-key');
  if (content) {
    content.style.display = checked ? 'block' : 'none';
  }
}

// Saved-stream key reuse. The raw stream key is never sent to the browser, so
// "Muat Dari Stream Tersimpan" records the chosen stream id in a hidden field
// and the server copies the saved key when the key input is left empty.
function shResetReuseStreamKey() {
  const keyInput = document.getElementById('sh-stream-key');
  const reuseInput = document.getElementById('sh-reuse-stream-id');
  if (reuseInput) reuseInput.value = '';
  if (keyInput) {
    keyInput.required = true;
    keyInput.placeholder = 'xxxx-xxxx-xxxx-xxxx';
  }
}

(function () {
  const keyInput = document.getElementById('sh-stream-key');
  if (!keyInput) return;
  keyInput.addEventListener('input', function () {
    if (keyInput.value) shResetReuseStreamKey();
  });
})();

// Load existing stream settings into form
function shLoadExistingStream(streamId) {
  if (!streamId) { shResetReuseStreamKey(); return; }
  const select = document.getElementById('sh-load-saved-stream');
  const opt = select.querySelector('option[value="' + streamId + '"]');
  if (!opt) return;

  const name = opt.dataset.name;
  const platform = opt.dataset.platform;
  const rtmp = opt.dataset.rtmp;
  const keyMasked = opt.dataset.keyMasked;
  const videoId = opt.dataset.videoid;
  const playlistId = opt.dataset.playlistid;

  if (name) document.getElementById('sh-session-name').value = name;
  const keyInput = document.getElementById('sh-stream-key');
  const reuseInput = document.getElementById('sh-reuse-stream-id');
  if (keyInput && reuseInput) {
    keyInput.value = '';
    keyInput.required = false;
    keyInput.placeholder = 'Memakai stream key tersimpan' + (keyMasked ? ' (' + keyMasked + ')' : '');
    reuseInput.value = String(streamId);
  }
  if (platform) {
    const platSelect = document.getElementById('sh-platform-select');
    platSelect.value = platform;
    shHandlePlatformChange(platform);
  }
  if (rtmp) {
    document.getElementById('sh-rtmp-url-val').value = rtmp;
    const customInput = document.getElementById('sh-custom-rtmp-input');
    if (customInput) customInput.value = rtmp;
  }

  if (playlistId) {
    shSetSource('playlist');
    const plSelect = document.getElementById('sh-select-playlist');
    if (plSelect) plSelect.value = playlistId;
  } else if (videoId) {
    shSetSource('video');
    const vidSelect = document.getElementById('sh-select-video');
    if (vidSelect) vidSelect.value = videoId;
  }
}

// Stop buttons carry id/name in data attributes (EJS-escaped) instead of an
// inline onclick string, so a stream name can never break out into JS.
document.querySelectorAll('.js-stop-stream').forEach(function (btn) {
  btn.addEventListener('click', function () {
    confirmStopStream(btn.getAttribute('data-stream-id'), btn.getAttribute('data-stream-name') || '');
  });
});

function confirmStopStream(streamId, streamName) {
  Swal.fire({
    title: 'Hentikan Live?',
    text: 'Hentikan sesi live "' + streamName + '"?',
    icon: 'warning',
    showCancelButton: true,
    confirmButtonColor: '#ef4444',
    cancelButtonColor: '#334155',
    confirmButtonText: 'Ya, Hentikan',
    cancelButtonText: 'Batal',
    background: '#182234',
    color: '#f8fafc',
  }).then((result) => {
    if (result.isConfirmed) {
      const f = document.createElement('form');
      f.method = 'POST';
      f.action = '/streams/' + streamId + '/stop';
      document.body.appendChild(f);
      f.submit();
    }
  });
}

// Filtering, Searching, and Sorting (/streams)
(function() {
  const searchInput = document.getElementById('live-search-input');
  const typeFilter = document.getElementById('live-type-filter');
  const sortFilter = document.getElementById('live-sort-filter');
  const cardsContainer = document.getElementById('live-cards-container');
  const counterEl = document.getElementById('live-active-counter');
  const emptyMsg = document.getElementById('live-empty-message');

  const btnGrid = document.getElementById('btn-grid-view');
  const btnList = document.getElementById('btn-list-view');
  const btnCompact = document.getElementById('btn-compact-view');

  function applyFilterAndSort() {
    if (!cardsContainer) return;
    const q = (searchInput ? searchInput.value : '').toLowerCase().trim();
    const type = (typeFilter ? typeFilter.value : '');
    const sort = (sortFilter ? sortFilter.value : 'recent');

    const cards = Array.from(cardsContainer.querySelectorAll('.live-card'));
    let visibleCount = 0;

    cards.forEach(card => {
      const cType = card.dataset.type || '';
      const cName = card.dataset.name || '';
      const cTitle = card.dataset.title || '';
      const cChannel = card.dataset.channel || '';
      const cKey = card.dataset.key || '';

      const matchesQuery = !q || cName.includes(q) || cTitle.includes(q) || cChannel.includes(q) || cKey.includes(q);
      const matchesType = !type || cType === type;

      if (matchesQuery && matchesType) {
        card.style.display = '';
        visibleCount++;
      } else {
        card.style.display = 'none';
      }
    });

    const visibleCards = cards.filter(c => c.style.display !== 'none');
    visibleCards.sort((a, b) => {
      if (sort === 'name') {
        return (a.dataset.name || '').localeCompare(b.dataset.name || '');
      } else if (sort === 'oldest') {
        return Number(a.dataset.started || 0) - Number(b.dataset.started || 0);
      } else {
        return Number(b.dataset.started || 0) - Number(a.dataset.started || 0);
      }
    });

    visibleCards.forEach(c => cardsContainer.appendChild(c));

    if (counterEl) counterEl.textContent = visibleCount;
    if (emptyMsg) {
      emptyMsg.style.display = (visibleCount === 0 && cards.length === 0) ? '' : 'none';
    }
  }

  if (searchInput) searchInput.addEventListener('input', applyFilterAndSort);
  if (typeFilter) typeFilter.addEventListener('change', applyFilterAndSort);
  if (sortFilter) sortFilter.addEventListener('change', applyFilterAndSort);

  if (btnGrid && btnList && btnCompact && cardsContainer) {
    btnGrid.addEventListener('click', () => {
      cardsContainer.className = 'live-cards-grid';
      btnGrid.classList.add('active');
      btnList.classList.remove('active');
      btnCompact.classList.remove('active');
    });
    btnList.addEventListener('click', () => {
      cardsContainer.className = 'live-cards-grid list-view';
      btnGrid.classList.remove('active');
      btnList.classList.add('active');
      btnCompact.classList.remove('active');
    });
    btnCompact.addEventListener('click', () => {
      cardsContainer.className = 'live-cards-grid compact-view';
      btnGrid.classList.remove('active');
      btnList.classList.remove('active');
      btnCompact.classList.add('active');
    });
  }
})();

// New Single Video Stream modal (/streams/single)
(function(){
  const sel = document.getElementById('platform-select');
  const url = document.getElementById('rtmp-url');
  if (sel && url) sel.addEventListener('change', () => { const u = sel.options[sel.selectedIndex].dataset.url; if (u) url.value = u; });
  const videoSelect = document.getElementById('new-single-video-select');
  const videoThumb = document.getElementById('new-single-video-thumb');
  const videoEmpty = document.getElementById('new-single-video-empty');
  function syncVideoPreview() {
    if (!videoSelect || !videoThumb || !videoEmpty) return;
    const opt = videoSelect.options[videoSelect.selectedIndex];
    const thumb = opt ? opt.dataset.thumb : '';
    if (thumb) {
      videoThumb.src = thumb;
      videoThumb.style.display = '';
      videoEmpty.style.display = 'none';
    } else {
      videoThumb.removeAttribute('src');
      videoThumb.style.display = 'none';
      videoEmpty.style.display = 'flex';
    }
  }
  if (videoSelect) {
    videoSelect.addEventListener('change', syncVideoPreview);
    syncVideoPreview();
  }
  const modal = document.getElementById('new-stream');
  if (modal) {
    modal.querySelectorAll('.modal-tabs .tab').forEach((tab) => {
      tab.addEventListener('click', () => {
        const target = tab.dataset.tab;
        modal.querySelectorAll('.tab-panel').forEach(p => p.classList.remove('active'));
        modal.querySelectorAll('.modal-tabs .tab').forEach(t => t.classList.remove('active'));
        tab.classList.add('active');
        const panel = document.getElementById(target);
        if (panel) panel.classList.add('active');
      });
    });
  }
  const scheduleToggle = document.querySelector('[data-schedule-toggle="new-single"]');
  const scheduleFields = document.querySelectorAll('[data-schedule-field="new-single"]');
  function syncScheduleFields() {
    scheduleFields.forEach((field) => {
      field.disabled = !scheduleToggle.checked;
      if (!scheduleToggle.checked) field.value = '';
    });
  }
  if (scheduleToggle) {
    scheduleToggle.addEventListener('change', syncScheduleFields);
    syncScheduleFields();
  }
})();

// Edit Single Video Stream modal (/streams/single)
(function() {
  const platSel = document.getElementById('edit-stream-platform');
  const rtmpInput = document.getElementById('edit-stream-rtmp');
  if (platSel && rtmpInput) {
    platSel.addEventListener('change', () => {
      const u = platSel.options[platSel.selectedIndex].dataset.url;
      if (u) rtmpInput.value = u;
    });
  }

  const videoSelect = document.getElementById('edit-stream-video');
  const videoThumb = document.getElementById('edit-single-video-thumb');
  const videoEmpty = document.getElementById('edit-single-video-empty');
  function syncVideoPreview() {
    if (!videoSelect || !videoThumb || !videoEmpty) return;
    const opt = videoSelect.options[videoSelect.selectedIndex];
    const thumb = opt ? opt.dataset.thumb : '';
    if (thumb) {
      videoThumb.src = thumb;
      videoThumb.style.display = '';
      videoEmpty.style.display = 'none';
    } else {
      videoThumb.removeAttribute('src');
      videoThumb.style.display = 'none';
      videoEmpty.style.display = 'flex';
    }
  }
  if (videoSelect) {
    videoSelect.addEventListener('change', syncVideoPreview);
  }


  // Honest schedule-tab note (round 22): garbage start/stop
  // prefill blank but are NOT "no schedule"; saving unrelated
  // fields keeps them, changing times here replaces this one
  // schedule with a one-time schedule.
  window.__awanScheduleNote = function (btn) {
    var parts = [];
    if (btn.dataset.streamScheduleStartInvalid === '1') {
      parts.push('Waktu mulai jadwal tersimpan tidak terbaca, jadi kolom Start kosong. Menyimpan perubahan lain tidak menghapus jadwal ini; isi Start baru hanya kalau memang mau mengganti waktunya.');
    }
    if (btn.dataset.streamScheduleStopInvalid === '1') {
      parts.push('Waktu berhenti jadwal tersimpan tidak terbaca, jadi kolom Stop kosong. Menyimpan perubahan lain tidak mengubahnya jadi tanpa batas.');
    }
    var type = btn.dataset.streamScheduleType || '';
    if (type && type !== 'once') {
      parts.push('Jadwal ini berulang (' + type + '). Mengubah waktu di sini menggantinya jadi jadwal sekali jalan; pola berulang diubah di halaman Jadwal.');
    } else if (btn.dataset.streamScheduled === '1') {
      parts.push('Mengubah waktu di sini hanya mengubah jadwal yang ditampilkan ini.');
    }
    return parts.join(' ');
  }
  const modal = document.getElementById('edit-stream');
  if (modal) {
    modal.querySelectorAll('.modal-tabs .tab').forEach((tab) => {
      tab.addEventListener('click', () => {
        const target = tab.dataset.tab;
        modal.querySelectorAll('.tab-panel').forEach(p => p.classList.remove('active'));
        modal.querySelectorAll('.modal-tabs .tab').forEach(t => t.classList.remove('active'));
        tab.classList.add('active');
        const panel = document.getElementById(target);
        if (panel) panel.classList.add('active');
      });
    });
  }

  const scheduleToggle = document.getElementById('edit-stream-schedule-enabled');
  const scheduleFields = document.querySelectorAll('[data-schedule-field="edit-single"]');
  function syncScheduleFields() {
    scheduleFields.forEach((field) => {
      field.disabled = !scheduleToggle.checked;
      if (!scheduleToggle.checked) field.value = '';
    });
  }
  if (scheduleToggle) {
    scheduleToggle.addEventListener('change', syncScheduleFields);
  }
  document.addEventListener('modal:before-open', (e) => {
    if (e.detail.id !== 'edit-stream') return;
    const btn = e.detail.trigger;
    if (!btn) return;
    const editForm = document.getElementById('edit-stream-form');
    if (!editForm) return;
    editForm.action = '/streams/' + btn.dataset.streamId + '/edit';
    document.getElementById('edit-stream-name').value = btn.dataset.streamName || '';
    document.getElementById('edit-stream-video').value = btn.dataset.streamVideoId || '';
    syncVideoPreview();
    document.getElementById('edit-stream-platform').value = btn.dataset.streamPlatform || 'custom';
    document.getElementById('edit-stream-rtmp').value = btn.dataset.streamRtmpUrl || '';
    const keyInput = document.getElementById('edit-stream-key');
    keyInput.value = '';
    keyInput.type = 'password';
    const keyToggle = document.querySelector('[data-toggle-input="edit-stream-key"]');
    if (keyToggle) {
      const showIcon = keyToggle.querySelector('.eye-show');
      const hideIcon = keyToggle.querySelector('.eye-hide');
      if (showIcon) showIcon.style.display = '';
      if (hideIcon) hideIcon.style.display = 'none';
    }
    document.getElementById('edit-stream-loop').checked = btn.dataset.streamLoop === '1';
    document.getElementById('edit-re-encode').value = btn.dataset.streamReEncode || '0';
    const singleTitleSelect = document.getElementById('edit-single-title-playlist');
    if (singleTitleSelect) singleTitleSelect.value = btn.dataset.streamTitlePlaylistId || '';
    const singleThumbSelect = document.getElementById('edit-single-thumbnail-playlist');
    if (singleThumbSelect) singleThumbSelect.value = btn.dataset.streamThumbnailPlaylistId || '';
    document.getElementById('edit-stream-audio-id').value = btn.dataset.streamAudioId || '';
    document.getElementById('edit-stream-audio-volume').value = btn.dataset.streamAudioVolume || '0.3';
    document.getElementById('edit-stream-audio-mode').value = btn.dataset.streamAudioMode || 'mix';
    const isScheduled = btn.dataset.streamScheduled === '1';
    if (scheduleToggle) scheduleToggle.checked = isScheduled;
    document.getElementById('edit-stream-start-at').value = btn.dataset.streamStartAt || '';
    document.getElementById('edit-stream-stop-at').value = btn.dataset.streamStopAt || '';
    document.getElementById('edit-stream-schedule-token').value = btn.dataset.streamScheduleToken || '';
    document.getElementById('edit-stream-schedule-note').textContent = window.__awanScheduleNote(btn);
    if (scheduleToggle) syncScheduleFields();

    if (modal) {
      modal.querySelectorAll('.tab-panel').forEach(p => p.classList.remove('active'));
      modal.querySelectorAll('.modal-tabs .tab').forEach(t => t.classList.remove('active'));
      const defaultTab = modal.querySelector('.modal-tabs .tab[data-tab="edit-single-stream-tab"]');
      if (defaultTab) defaultTab.classList.add('active');
      const defaultPanel = document.getElementById('edit-single-stream-tab');
      if (defaultPanel) defaultPanel.classList.add('active');
    }
  });
})();

// New Playlist Stream modal (/streams/playlist)
(function(){
  const sel = document.getElementById('platform-select-pl');
  const url = document.getElementById('rtmp-url-pl');
  if (sel && url) sel.addEventListener('change', () => { const u = sel.options[sel.selectedIndex].dataset.url; if (u) url.value = u; });
  const modal = document.getElementById('new-stream-pl');
  if (modal) {
    modal.querySelectorAll('.modal-tabs .tab').forEach((tab) => {
      tab.addEventListener('click', () => {
        const target = tab.dataset.tab;
        modal.querySelectorAll('.tab-panel').forEach(p => p.classList.remove('active'));
        modal.querySelectorAll('.modal-tabs .tab').forEach(t => t.classList.remove('active'));
        tab.classList.add('active');
        const panel = document.getElementById(target);
        if (panel) panel.classList.add('active');
      });
    });
  }
  const scheduleToggle = document.querySelector('[data-schedule-toggle="new-playlist"]');
  const scheduleFields = document.querySelectorAll('[data-schedule-field="new-playlist"]');
  function syncScheduleFields() {
    scheduleFields.forEach((field) => {
      field.disabled = !scheduleToggle.checked;
      if (!scheduleToggle.checked) field.value = '';
    });
  }
  if (scheduleToggle) {
    scheduleToggle.addEventListener('change', syncScheduleFields);
    syncScheduleFields();
  }
})();

// Edit Playlist Stream modal (/streams/playlist)
(function() {
  const platSel = document.getElementById('edit-pl-stream-platform');
  const rtmpInput = document.getElementById('edit-pl-stream-rtmp');
  if (platSel && rtmpInput) {
    platSel.addEventListener('change', () => {
      const u = platSel.options[platSel.selectedIndex].dataset.url;
      if (u) rtmpInput.value = u;
    });
  }

  const plModal = document.getElementById('edit-stream-pl');
  if (plModal) {
    plModal.querySelectorAll('.modal-tabs .tab').forEach((tab) => {
      tab.addEventListener('click', () => {
        const target = tab.dataset.tab;
        plModal.querySelectorAll('.tab-panel').forEach(p => p.classList.remove('active'));
        plModal.querySelectorAll('.modal-tabs .tab').forEach(t => t.classList.remove('active'));
        tab.classList.add('active');
        const panel = document.getElementById(target);
        if (panel) panel.classList.add('active');
      });
    });
  }

  const plScheduleToggle = document.getElementById('edit-pl-stream-schedule-enabled');
  const plScheduleFields = document.querySelectorAll('[data-schedule-field="edit-playlist"]');
  function syncPlScheduleFields() {
    plScheduleFields.forEach((field) => {
      field.disabled = !plScheduleToggle.checked;
      if (!plScheduleToggle.checked) field.value = '';
    });
  }
  if (plScheduleToggle) {
    plScheduleToggle.addEventListener('change', syncPlScheduleFields);
  }
  document.addEventListener('modal:before-open', (e) => {
    if (e.detail.id !== 'edit-stream-pl') return;
    const btn = e.detail.trigger;
    if (!btn) return;
    const editPlForm = document.getElementById('edit-stream-pl-form');
    if (!editPlForm) return;
    editPlForm.action = '/streams/' + btn.dataset.streamId + '/edit';
    document.getElementById('edit-pl-stream-name').value = btn.dataset.streamName || '';
    document.getElementById('edit-pl-stream-playlist').value = btn.dataset.streamPlaylistId || '';
    document.getElementById('edit-pl-stream-platform').value = btn.dataset.streamPlatform || 'custom';
    document.getElementById('edit-pl-stream-rtmp').value = btn.dataset.streamRtmpUrl || '';
    const keyInput = document.getElementById('edit-pl-stream-key');
    keyInput.value = '';
    keyInput.type = 'password';
    const keyToggle = document.querySelector('[data-toggle-input="edit-pl-stream-key"]');
    if (keyToggle) {
      const showIcon = keyToggle.querySelector('.eye-show');
      const hideIcon = keyToggle.querySelector('.eye-hide');
      if (showIcon) showIcon.style.display = '';
      if (hideIcon) hideIcon.style.display = 'none';
    }
    const modeSelect = document.getElementById('edit-pl-stream-mode');
    if (modeSelect) modeSelect.value = btn.dataset.streamPlaylistMode || 'urut';
    document.getElementById('edit-pl-re-encode').value = btn.dataset.streamReEncode || '0';
    const plTitleSelect = document.getElementById('edit-pl-title-playlist');
    if (plTitleSelect) plTitleSelect.value = btn.dataset.streamTitlePlaylistId || '';
    const plThumbSelect = document.getElementById('edit-pl-thumbnail-playlist');
    if (plThumbSelect) plThumbSelect.value = btn.dataset.streamThumbnailPlaylistId || '';
    document.getElementById('edit-pl-stream-audio-id').value = btn.dataset.streamAudioId || '';
    document.getElementById('edit-pl-stream-audio-volume').value = btn.dataset.streamAudioVolume || '0.3';
    document.getElementById('edit-pl-stream-audio-mode').value = btn.dataset.streamAudioMode || 'mix';
    const isScheduled = btn.dataset.streamScheduled === '1';
    if (plScheduleToggle) plScheduleToggle.checked = isScheduled;
    document.getElementById('edit-pl-stream-start-at').value = btn.dataset.streamStartAt || '';
    document.getElementById('edit-pl-stream-stop-at').value = btn.dataset.streamStopAt || '';
    document.getElementById('edit-pl-stream-schedule-token').value = btn.dataset.streamScheduleToken || '';
    document.getElementById('edit-pl-stream-schedule-note').textContent = window.__awanScheduleNote ? window.__awanScheduleNote(btn) : '';
    if (plScheduleToggle) syncPlScheduleFields();

    if (plModal) {
      plModal.querySelectorAll('.tab-panel').forEach(p => p.classList.remove('active'));
      plModal.querySelectorAll('.modal-tabs .tab').forEach(t => t.classList.remove('active'));
      const defaultTab = plModal.querySelector('.modal-tabs .tab[data-tab="edit-playlist-stream-tab"]');
      if (defaultTab) defaultTab.classList.add('active');
      const defaultPanel = document.getElementById('edit-playlist-stream-tab');
      if (defaultPanel) defaultPanel.classList.add('active');
    }
  });
})();

// Stream log modal (/streams/single & /streams/playlist)
(function() {
  const dlg = document.getElementById('stream-log');
  if (!dlg) return;
  const nameEl = document.getElementById('stream-log-name');
  const statusEl = document.getElementById('stream-log-status');
  const linesEl = document.getElementById('stream-log-lines');
  const contentEl = document.getElementById('stream-log-content');
  const autoscrollEl = document.getElementById('stream-log-autoscroll');
  const refreshBtn = document.getElementById('stream-log-refresh');
  const copyBtn = document.getElementById('stream-log-copy');
  const TAIL_LINES = 80;
  let currentStreamId = null;
  let pollTimer = null;
  let isRunning = false;

  async function fetchLog() {
    if (!currentStreamId) return;
    try {
      const r = await fetch('/streams/' + currentStreamId + '/log?lines=' + TAIL_LINES, { cache: 'no-store' });
      if (!r.ok) {
        statusEl.textContent = 'Failed to load log (' + r.status + ')';
        return;
      }
      const text = await r.text();
      const wasAtBottom = contentEl.scrollHeight - contentEl.scrollTop - contentEl.clientHeight < 20;
      contentEl.textContent = text || '(log empty)';
      const lineCount = text ? text.split('\n').filter(Boolean).length : 0;
      linesEl.textContent = 'Showing last ' + lineCount + ' line' + (lineCount === 1 ? '' : 's');
      if (autoscrollEl.checked && (wasAtBottom || contentEl.textContent === '(log empty)')) {
        contentEl.scrollTop = contentEl.scrollHeight;
      }
      statusEl.textContent = isRunning
        ? '🔴 Live · auto-refresh 3s'
        : 'Last log (stream idle)';
    } catch (err) {
      statusEl.textContent = 'Network error';
    }
  }

  document.addEventListener('modal:before-open', (e) => {
    if (e.detail.id !== 'stream-log') return;
    const btn = e.detail.trigger;
    if (!btn) return;
    currentStreamId = btn.dataset.streamId;
    nameEl.textContent = btn.dataset.streamName || '';
    isRunning = btn.dataset.streamStatus === 'running';
    statusEl.textContent = 'Loading…';
    contentEl.textContent = 'Loading…';
    linesEl.textContent = '—';
    fetchLog();
    if (pollTimer) clearInterval(pollTimer);
    if (isRunning) pollTimer = setInterval(fetchLog, 3000);
  });

  dlg.addEventListener('close', () => {
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    currentStreamId = null;
  });

  refreshBtn.addEventListener('click', fetchLog);

  copyBtn.addEventListener('click', () => {
    const text = contentEl.textContent || '';
    if (!text || text === '(log empty)' || text === 'Loading…') return;
    const original = copyBtn.textContent;
    // Select text inside <pre> element and copy via Selection API (works on HTTP).
    const range = document.createRange();
    range.selectNodeContents(contentEl);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (_) {}
    sel.removeAllRanges();
    if (!ok) {
      // Last resort: try Clipboard API (only works on HTTPS/localhost).
      try { navigator.clipboard.writeText(text); ok = true; } catch (_) {}
    }
    copyBtn.textContent = ok ? '✓ Copied' : '✗ Failed';
    setTimeout(() => { copyBtn.textContent = original; }, 1500);
  });
})();

// Live duration timer for running streams (/streams/single & /streams/playlist)
(function () {
  function fmtDuration(sec) {
    const d = Math.floor(sec / 86400);
    const h = Math.floor((sec % 86400) / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = Math.floor(sec % 60);
    if (d > 0) return d + 'd ' + h + 'h ' + m + 'm';
    if (h > 0) return h + 'h ' + m + 'm ' + s + 's';
    return m + 'm ' + s + 's';
  }
  function update() {
    document.querySelectorAll('.stream-timer[data-started-at]').forEach(el => {
      const raw = el.dataset.startedAt;
      if (!raw) return;
      const iso = raw.includes('T') ? raw : raw.replace(' ', 'T') + 'Z';
      const startMs = new Date(iso).getTime();
      if (Number.isNaN(startMs)) return;
      const elapsed = Math.max(0, Math.floor((Date.now() - startMs) / 1000));
      el.innerHTML = '🔴 <strong>' + fmtDuration(elapsed) + '</strong>';
    });
  }
  if (document.querySelectorAll('.stream-timer').length > 0) {
    update();
    setInterval(update, 1000);
  }
})();

