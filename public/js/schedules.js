// Real-time WIB Clock in Modal Header
function updateSchModalClock() {
  const el = document.getElementById('sh-sched-clock-text');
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
setInterval(updateSchModalClock, 1000);
updateSchModalClock();

// Switch Live Source (Video vs Playlist)
function schSetSource(source) {
  const cardVideo = document.getElementById('sch-card-video');
  const cardPlaylist = document.getElementById('sch-card-playlist');
  const secVideo = document.getElementById('sch-video-section');
  const secPlaylist = document.getElementById('sch-playlist-section');
  const inputType = document.getElementById('sch-source-type-val');
  const selectVideo = document.getElementById('sch-select-video');
  const selectPlaylist = document.getElementById('sch-select-playlist');

  inputType.value = source;

  if (source === 'playlist') {
    cardVideo.classList.remove('blue-active');
    cardPlaylist.classList.add('blue-active');
    secVideo.style.display = 'none';
    secPlaylist.style.display = 'block';
    if (selectVideo) {
      selectVideo.disabled = true;
      selectVideo.required = false;
    }
    if (selectPlaylist) {
      selectPlaylist.disabled = false;
      selectPlaylist.required = true;
      if (selectPlaylist.value) {
        schHandlePlaylistSelected(selectPlaylist.value);
      }
    }
  } else {
    cardPlaylist.classList.remove('blue-active');
    cardVideo.classList.add('blue-active');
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

// Handle Playlist Selection & Pola Cepat (StreamHib style)
function schHandlePlaylistSelected(playlistId) {
  const configBox = document.getElementById('sch-playlist-config-box');
  if (!configBox) return;
  if (playlistId) {
    configBox.style.display = 'block';
  } else {
    configBox.style.display = 'none';
  }
}

function schSelectPolaCepat(pola) {
  const card1 = document.getElementById('sch-pola-1v1a');
  const card2 = document.getElementById('sch-pola-1vall');
  const card3 = document.getElementById('sch-pola-random');
  const valInput = document.getElementById('sch-pola-cepat-val');

  const modeVideo = document.getElementById('sch-mode-video');
  const modeAudio = document.getElementById('sch-mode-audio');
  const subsetVideo = document.getElementById('sch-subset-video');
  const subsetAudio = document.getElementById('sch-subset-audio');
  const subsetMode = document.getElementById('sch-subset-mode');

  if (card1) card1.classList.remove('active');
  if (card2) card2.classList.remove('active');
  if (card3) card3.classList.remove('active');

  if (valInput) valInput.value = pola;

  if (pola === '1_video_1_audio') {
    if (card1) card1.classList.add('active');
    if (modeVideo) modeVideo.value = 'sequential';
    if (modeAudio) modeAudio.value = 'sequential';
    if (subsetVideo) subsetVideo.value = '1';
    if (subsetAudio) subsetAudio.value = '1';
    if (subsetMode) subsetMode.value = 'sequential';
  } else if (pola === '1_video_all_audio') {
    if (card2) card2.classList.add('active');
    if (modeVideo) modeVideo.value = 'sequential';
    if (modeAudio) modeAudio.value = 'sequential';
    if (subsetVideo) subsetVideo.value = '1';
    if (subsetAudio) subsetAudio.value = '0';
    if (subsetMode) subsetMode.value = 'sequential';
  } else if (pola === 'all_random') {
    if (card3) card3.classList.add('active');
    if (modeVideo) modeVideo.value = 'random';
    if (modeAudio) modeAudio.value = 'random';
    if (subsetVideo) subsetVideo.value = '0';
    if (subsetAudio) subsetAudio.value = '0';
    if (subsetMode) subsetMode.value = 'random';
  }
}

function schOnManualPolaChange() {
  const card1 = document.getElementById('sch-pola-1v1a');
  const card2 = document.getElementById('sch-pola-1vall');
  const card3 = document.getElementById('sch-pola-random');
  const valInput = document.getElementById('sch-pola-cepat-val');
  if (card1) card1.classList.remove('active');
  if (card2) card2.classList.remove('active');
  if (card3) card3.classList.remove('active');
  if (valInput) valInput.value = 'manual';
}

// Set Loop for Single Video
function schSetVideoLoop(isLoop) {
  const btnOn = document.getElementById('sch-btn-loop-on');
  const btnOff = document.getElementById('sch-btn-loop-off');
  const inputLoop = document.getElementById('sch-loop-video-val');

  if (isLoop) {
    btnOn.classList.add('blue-active');
    btnOff.classList.remove('blue-active');
    inputLoop.value = '1';
  } else {
    btnOff.classList.add('blue-active');
    btnOn.classList.remove('blue-active');
    inputLoop.value = '0';
  }
}

// Set Playlist Pattern (Putar semua vs 1 video/hari bergilir)
function schSetPlaylistPattern(pattern) {
  const btnAll = document.getElementById('sch-pattern-all');
  const btnDaily = document.getElementById('sch-pattern-daily');
  const input = document.getElementById('sch-playlist-pattern-val');

  btnAll.classList.remove('blue-active');
  btnDaily.classList.remove('blue-active');

  if (pattern === 'one_per_day') {
    btnDaily.classList.add('blue-active');
  } else {
    btnAll.classList.add('blue-active');
  }
  input.value = pattern;
}

// Set Mode for Playlist (Urut | Acak | Tanpa Loop)
function schSetPlaylistMode(mode) {
  const btnUrut = document.getElementById('sch-pl-mode-urut');
  const btnAcak = document.getElementById('sch-pl-mode-acak');
  const btnNoLoop = document.getElementById('sch-pl-mode-noloop');
  const inputMode = document.getElementById('sch-playlist-mode-val');

  btnUrut.classList.remove('blue-active');
  btnAcak.classList.remove('blue-active');
  btnNoLoop.classList.remove('blue-active');

  if (mode === 'acak') {
    btnAcak.classList.add('blue-active');
  } else if (mode === 'tanpa_loop') {
    btnNoLoop.classList.add('blue-active');
  } else {
    btnUrut.classList.add('blue-active');
  }
  inputMode.value = mode;
}

// Set Schedule Type (once | daily | days)
function schSetScheduleType(type) {
  const btnOnce = document.getElementById('sch-type-once');
  const btnDaily = document.getElementById('sch-type-daily');
  const btnDays = document.getElementById('sch-type-days');
  const wrapDaily = document.getElementById('sch-time-daily-wrap');
  const wrapOnce = document.getElementById('sch-time-once-wrap');
  const wrapDays = document.getElementById('sch-time-days-wrap');
  const inputVal = document.getElementById('sch-schedule-type-val');

  btnOnce.classList.remove('blue-active');
  btnDaily.classList.remove('blue-active');
  btnDays.classList.remove('blue-active');

  inputVal.value = type;

  if (type === 'once') {
    btnOnce.classList.add('blue-active');
    wrapOnce.style.display = 'block';
    wrapDaily.style.display = 'none';
    wrapDays.style.display = 'none';
  } else if (type === 'days') {
    btnDays.classList.add('blue-active');
    wrapOnce.style.display = 'none';
    wrapDaily.style.display = 'block';
    wrapDays.style.display = 'block';
  } else {
    // daily
    btnDaily.classList.add('blue-active');
    wrapOnce.style.display = 'none';
    wrapDaily.style.display = 'block';
    wrapDays.style.display = 'none';
  }
}

// Set Duration Submode (Jam Stop vs Durasi Jam)
function schSetDurationSubMode(mode) {
  const btnJamStop = document.getElementById('sch-btn-mode-jamstop');
  const btnDurasi = document.getElementById('sch-btn-mode-durasi');
  const wrapStop = document.getElementById('sch-stop-input-wrap');
  const wrapDurasi = document.getElementById('sch-duration-input-wrap');
  const inputMode = document.getElementById('sch-mode-duration-val');

  inputMode.value = mode;
  if (mode === 'duration') {
    btnDurasi.classList.add('blue-active');
    btnJamStop.classList.remove('blue-active');
    wrapDurasi.style.display = 'block';
    wrapStop.style.display = 'none';
  } else {
    btnJamStop.classList.add('blue-active');
    btnDurasi.classList.remove('blue-active');
    wrapStop.style.display = 'block';
    wrapDurasi.style.display = 'none';
  }
}

function schHandleDurationModeChange(val) {
  schSetDurationSubMode(val);
}

// Toggle Days (Sen, Sel, Rab, ...)
function schToggleDay(btn) {
  btn.classList.toggle('active');
  const activeBtns = document.querySelectorAll('.sh-day-btn.active');
  const selectedDays = Array.from(activeBtns).map(b => b.dataset.day);
  document.getElementById('sch-repeat-days-val').value = selectedDays.join(',');
}

// Toggle YouTube Event (Feature currently disabled pending YouTube Live API)
function schToggleYtEvent(isChecked) {
  const details = document.getElementById('sch-yt-event-details');
  const keyGroup = document.getElementById('sch-stream-key-group');
  const keyInput = document.getElementById('sch-stream-key');

  if (details) details.style.display = 'none';
  if (keyGroup) keyGroup.style.display = 'block';
  if (keyInput) keyInput.required = true;
}

// Toggle Asset Rotation inside YouTube Event (Screenshot 4)
function schToggleAssetRotation(isChecked) {
  const card = document.getElementById('sch-asset-card');
  const rotFields = document.getElementById('sch-rotation-fields');
  const manualFields = document.getElementById('sch-manual-metadata-fields');

  if (isChecked) {
    if (card) card.classList.add('active-card');
    if (rotFields) rotFields.style.display = 'flex';
    if (manualFields) manualFields.style.display = 'none';
  } else {
    if (card) card.classList.remove('active-card');
    if (rotFields) rotFields.style.display = 'none';
    if (manualFields) manualFields.style.display = 'flex';
  }
}

// Live Character Counters (0/100, 0/5000, 0/500)
function schUpdateCounter(inputId, counterId, maxLen) {
  const input = document.getElementById(inputId);
  const counter = document.getElementById(counterId);
  if (!input || !counter) return;
  counter.textContent = (input.value ? input.value.length : 0) + '/' + maxLen;
}

// Channel Dropdown Functions (Screenshot 1 & 2)
function schToggleChannelDropdown(e) {
  if (e) e.stopPropagation();
  const menu = document.getElementById('sch-channel-menu');
  const trigger = document.querySelector('.sh-channel-trigger');
  if (!menu) return;
  const isOpen = menu.style.display === 'block';
  menu.style.display = isOpen ? 'none' : 'block';
  if (trigger) {
    if (isOpen) trigger.classList.remove('open');
    else trigger.classList.add('open');
  }
}

function schSelectChannel(name, code, color) {
  const nameEl = document.getElementById('sch-curr-channel-name');
  if (nameEl) nameEl.textContent = name;
  const avatar = document.getElementById('sch-curr-avatar');
  if (avatar) {
    avatar.textContent = code;
    avatar.style.background = color;
  }
  const valInput = document.getElementById('sch-channel-name-val');
  if (valInput) valInput.value = name;
  
  // update selected class
  document.querySelectorAll('.sh-channel-item').forEach(item => {
    const span = item.querySelector('span');
    if (span && span.textContent.trim() === name) {
      item.classList.add('selected');
    } else {
      item.classList.remove('selected');
    }
  });

  const menu = document.getElementById('sch-channel-menu');
  if (menu) menu.style.display = 'none';
  const trigger = document.querySelector('.sh-channel-trigger');
  if (trigger) trigger.classList.remove('open');
}

// Close channel menu on outside click
document.addEventListener('click', function(e) {
  const dropdown = document.getElementById('sch-channel-dropdown');
  if (dropdown && !dropdown.contains(e.target)) {
    const menu = document.getElementById('sch-channel-menu');
    if (menu) menu.style.display = 'none';
    const trigger = document.querySelector('.sh-channel-trigger');
    if (trigger) trigger.classList.remove('open');
  }
});

// Handle Platform Change
function schHandlePlatformChange(val) {
  const rtmpVal = document.getElementById('sch-rtmp-url-val');
  const customWrap = document.getElementById('sch-custom-rtmp-wrap');
  const customInput = document.getElementById('sch-custom-rtmp-input');
  const ytEventBox = document.getElementById('sch-yt-event-box');

  if (val === 'custom') {
    customWrap.style.display = 'block';
    ytEventBox.style.display = 'none';
    rtmpVal.value = customInput.value || '';
    customInput.required = true;
  } else {
    customWrap.style.display = 'none';
    customInput.required = false;
    if (PLATFORM_PRESETS[val] && PLATFORM_PRESETS[val].url) {
      rtmpVal.value = PLATFORM_PRESETS[val].url;
    }
    if (val === 'youtube') {
      ytEventBox.style.display = 'block';
    } else {
      ytEventBox.style.display = 'none';
    }
  }
}

// Delete/channel items carry values in data attributes (EJS-escaped)
// instead of inline onclick strings, so names can never break out into JS.
document.querySelectorAll('.js-delete-schedule').forEach(function (btn) {
  btn.addEventListener('click', function () {
    confirmDeleteSchedule(btn.getAttribute('data-schedule-id'), btn.getAttribute('data-stream-name') || '');
  });
});
document.querySelectorAll('.js-channel-item').forEach(function (item) {
  item.addEventListener('click', function () {
    schSelectChannel(
      item.getAttribute('data-channel-name') || '',
      item.getAttribute('data-channel-code') || '',
      item.getAttribute('data-channel-color') || '#ef4444'
    );
  });
});

// Delete Confirmation
function confirmDeleteSchedule(id, name) {
  Swal.fire({
    title: 'Hapus Jadwal?',
    text: 'Yakin ingin menghapus jadwal live "' + name + '"?',
    icon: 'warning',
    showCancelButton: true,
    confirmButtonColor: '#ef4444',
    cancelButtonColor: '#233148',
    confirmButtonText: 'Ya, Hapus',
    cancelButtonText: 'Batal',
    background: '#162032',
    color: '#f8fafc',
  }).then((result) => {
    if (result.isConfirmed) {
      const f = document.createElement('form');
      f.method = 'POST';
      f.action = '/schedules/' + id + '/delete';
      document.body.appendChild(f);
      f.submit();
    }
  });
}

// View Switcher (Grid, List, Compact)
function setScheduleViewMode(mode) {
  const container = document.getElementById('schedule-cards-container');
  const btnGrid = document.getElementById('btn-view-grid');
  const btnList = document.getElementById('btn-view-list');
  const btnCompact = document.getElementById('btn-view-compact');

  btnGrid.classList.remove('active');
  btnList.classList.remove('active');
  btnCompact.classList.remove('active');

  if (!container) return;
  container.classList.remove('list-view', 'compact-view');

  if (mode === 'list') {
    btnList.classList.add('active');
    container.classList.add('list-view');
  } else if (mode === 'compact') {
    btnCompact.classList.add('active');
    container.classList.add('compact-view');
  } else {
    btnGrid.classList.add('active');
  }
}

// Search, Filter by Mode, and Sorting
(function() {
  const searchInput = document.getElementById('schedule-search-input');
  const modeFilter = document.getElementById('schedule-mode-filter');
  const sortFilter = document.getElementById('schedule-sort-filter');
  const cardsContainer = document.getElementById('schedule-cards-container');
  const counterEl = document.getElementById('schedule-active-counter');

  function applyFilters() {
    if (!cardsContainer) return;
    const cards = Array.from(cardsContainer.querySelectorAll('.schedule-card'));
    const q = (searchInput ? searchInput.value : '').toLowerCase().trim();
    const m = modeFilter ? modeFilter.value : 'all';
    const s = sortFilter ? sortFilter.value : 'nearest';

    let visibleCount = 0;

    cards.forEach(card => {
      const name = card.dataset.name || '';
      const type = card.dataset.type || 'daily';

      let matchesSearch = !q || name.includes(q);
      let matchesMode = (m === 'all') || (type === m);

      if (matchesSearch && matchesMode) {
        card.style.display = '';
        visibleCount++;
      } else {
        card.style.display = 'none';
      }
    });

    // Sort
    const sorted = cards.slice().sort((a, b) => {
      const startA = Number(a.dataset.start) || 0;
      const startB = Number(b.dataset.start) || 0;
      const nameA = a.dataset.name || '';
      const nameB = b.dataset.name || '';

      if (s === 'furthest') return startB - startA;
      if (s === 'az') return nameA.localeCompare(nameB);
      return startA - startB; // nearest
    });

    sorted.forEach(c => cardsContainer.appendChild(c));
    if (counterEl) {
      counterEl.textContent = 'Sesi Terjadwal (' + visibleCount + ')';
    }
  }

  if (searchInput) searchInput.addEventListener('input', applyFilters);
  if (modeFilter) modeFilter.addEventListener('change', applyFilters);
  if (sortFilter) sortFilter.addEventListener('change', applyFilters);
})();

function openScheduleEditModal(id) {
  const modal = document.getElementById('modal-schedule-new');
  if (modal && typeof modal.showModal === 'function') {
    modal.showModal();
  }
}

