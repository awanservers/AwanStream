// Real-time clock in the APP timezone (APP_TZ from the view), not the
// browser's local zone.
function updateSchModalClock() {
  const el = document.getElementById('sh-sched-clock-text');
  if (!el) return;
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: (typeof APP_TZ !== 'undefined' && APP_TZ) ? APP_TZ : 'Asia/Jakarta',
      hourCycle: 'h23', day: '2-digit', month: '2-digit', year: 'numeric',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    }).formatToParts(new Date()).reduce(function (acc, part) {
      if (part.type !== 'literal') acc[part.type] = part.value;
      return acc;
    }, {});
    el.textContent = parts.day + ' ' + months[Number(parts.month) - 1] + ' ' + parts.year +
      ', ' + parts.hour + ':' + parts.minute + ':' + parts.second;
  } catch (_) {
    el.textContent = '-- --- ----, --:--:--';
  }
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

// Set Schedule Type (once | daily | days)
function schSyncRequired() {
  var typeEl = document.getElementById('sch-schedule-type-val');
  var modeEl = document.getElementById('sch-mode-duration-val');
  var type = typeEl ? typeEl.value : 'daily';
  var mode = modeEl ? modeEl.value : 'fixed';
  var setReq = function (id, req) { var el = document.getElementById(id); if (el) el.required = !!req; };
  setReq('sch-start-at', type === 'once');
  setReq('sch-daily-start', type !== 'once');
  setReq('sch-daily-stop', type !== 'once' && mode === 'fixed');
  setReq('sch-duration-hours', type !== 'once' && mode === 'duration');
}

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
  schSyncRequired();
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
  schSyncRequired();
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

// Toggle YouTube Event: detail event tampil dan stream key manual
// disembunyikan (tidak dipakai, tidak wajib) saat event otomatis aktif.
function schToggleYtEvent(isChecked) {
  const details = document.getElementById('sch-yt-event-details');
  const keyGroup = document.getElementById('sch-stream-key-group');
  const keyInput = document.getElementById('sch-stream-key');

  if (details) details.style.display = isChecked ? 'block' : 'none';
  if (keyGroup) keyGroup.style.display = isChecked ? 'none' : 'block';
  if (keyInput) keyInput.required = !isChecked;
}

// Toggle event/rotasi di modal edit (field sama dengan form buat).
function editToggleYtEvent(isChecked) {
  const details = document.getElementById('edit-yt-event-details');
  if (details) details.style.display = isChecked ? 'block' : 'none';
}
function editToggleAssetRotation(isChecked) {
  const rotFields = document.getElementById('edit-rotation-details');
  const manualFields = document.getElementById('edit-manual-details');
  if (rotFields) rotFields.style.display = isChecked ? 'block' : 'none';
  if (manualFields) manualFields.style.display = isChecked ? 'none' : 'block';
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

// Handle Platform Change
function schHandlePlatformChange(val) {
  const rtmpVal = document.getElementById('sch-rtmp-url-val');
  const customWrap = document.getElementById('sch-custom-rtmp-wrap');
  const customInput = document.getElementById('sch-custom-rtmp-input');
  const ytEventBox = document.getElementById('sch-yt-event-box');

  if (val === 'custom') {
    customWrap.style.display = 'block';
    ytEventBox.style.display = 'none';
    const ytCheckCustom = document.getElementById('sch-check-yt-event');
    if (ytCheckCustom && ytCheckCustom.checked) {
      ytCheckCustom.checked = false;
      schToggleYtEvent(false);
    }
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
      const ytCheck = document.getElementById('sch-check-yt-event');
      if (ytCheck && ytCheck.checked) {
        ytCheck.checked = false;
        schToggleYtEvent(false);
      }
    }
  }
}

// Delete/channel items carry values in data attributes (EJS-escaped)
// instead of inline onclick strings, so names can never break out into JS.
document.querySelectorAll('.js-delete-schedule').forEach(function (btn) {
  btn.addEventListener('click', function () {
    confirmDeleteSchedule(btn.getAttribute('data-schedule-id'), btn.getAttribute('data-stream-name') || '', btn.getAttribute('data-status') || '', btn.getAttribute('data-schedule-token') || '', btn.getAttribute('data-stop-failed') === '1');
  });
});
// Delete Confirmation
function confirmDeleteSchedule(id, name, status, scheduleToken, stopFailed) {
  var liveNote = stopFailed
    ? ' Stream jadwal ini gagal dihentikan dan mungkin masih live: penghapusan akan mencoba menghentikannya lagi, dan jadwal tidak dihapus kalau stream belum berhenti.'
    : (status === 'started'
      ? ' Jadwal ini sedang LIVE: stream akan dihentikan.'
      : '');
  Swal.fire({
    title: 'Hapus Jadwal?',
    text: 'Yakin ingin menghapus jadwal live "' + name + '"?' + liveNote,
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
      f.action = '/schedules/by-token/delete';
      var tokenInput = document.createElement('input');
      tokenInput.type = 'hidden';
      tokenInput.name = 'schedule_token';
      tokenInput.value = scheduleToken || '';
      f.appendChild(tokenInput);
      var tzInput = document.createElement('input');
      tzInput.type = 'hidden';
      tzInput.name = 'schedule_tz';
      tzInput.value = (typeof APP_TZ !== 'undefined' && APP_TZ) ? APP_TZ : 'Asia/Jakarta';
      f.appendChild(tzInput);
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

// ---- Real schedule edit ---------------------------------------------------
// Prefills the edit modal from the card's data attributes and posts to
// /schedules/:id/edit. (Previously Edit just opened the blank "new" modal.)
function editSyncSections() {
  var type = document.getElementById('edit-schedule-type').value;
  var mode = document.getElementById('edit-mode-duration').value;
  document.getElementById('edit-once-wrap').style.display = type === 'once' ? 'block' : 'none';
  document.getElementById('edit-recurring-wrap').style.display = type === 'once' ? 'none' : 'block';
  document.getElementById('edit-days-wrap').style.display = type === 'days' ? 'block' : 'none';
  document.getElementById('edit-stop-wrap').style.display = mode === 'fixed' ? 'block' : 'none';
  document.getElementById('edit-duration-wrap').style.display = mode === 'duration' ? 'block' : 'none';
  // Round 24 minor: no browser required/step/min/max gate on
  // the edit form. A garbage stored value prefills blank or
  // out-of-range (blank start/stop, duration 0.3/200/-5,
  // seconds times) and required/step/min/max blocked even an
  // untouched no-op save, forcing the user to change a field
  // they did not touch. The server validates every field the
  // user actually changes, strictly; unchanged prefill is a
  // byte-exact no-op. The form also carries novalidate.
  ['edit-start-at', 'edit-daily-start', 'edit-daily-stop',
    'edit-duration-hours'].forEach(function (id) {
    document.getElementById(id).required = false;
  });
  var days = Array.from(document.querySelectorAll('.edit-day-btn.active')).map(function (b) { return b.dataset.day; });
  document.getElementById('edit-repeat-days-val').value = days.join(',');
}

// Honest garbage note (round 23): stored values the browser
// cannot show prefill blank/default/subset, but saving
// untouched does not clean/convert them; blank stop here is
// not "manual stop" when the stored stop is unreadable.
function scheduleEditNote(btn) {
  var parts = [];
  var attr = function (n) { return btn.getAttribute(n) || ''; };
  var badTime = function (v) { return v && !/^([01]\d|2[0-3]):[0-5]\d$/.test(v); };
  var badDate = function (v) {
    if (!v) return false;
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
    if (!m) return true;
    var d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
    return d.getUTCFullYear() !== +m[1]
      || d.getUTCMonth() !== +m[2] - 1 || d.getUTCDate() !== +m[3];
  };
  if (attr('data-type-invalid') === '1') parts.push('Tipe jadwal tersimpan tidak terbaca, jadi kolom tipe kosong.');
  if (attr('data-mode-invalid') === '1') parts.push('Mode durasi tersimpan tidak terbaca, jadi kolom mode kosong.');
  if (badTime(attr('data-daily-time-start'))) parts.push('Jam mulai harian tersimpan tidak terbaca sebagai HH:MM.');
  if (badTime(attr('data-daily-time-stop'))) parts.push('Jam stop harian tersimpan tidak terbaca sebagai HH:MM.');
  var dur = attr('data-duration-hours');
  if (dur && !(Number(dur) > 0 && Number(dur) <= 168)) parts.push('Durasi tersimpan tidak terbaca/valid.');
  var repeat = attr('data-repeat-days');
  if (repeat && repeat.split(',').some(function (t) { return !/^[0-6]$/.test(t); })) parts.push('Pilihan hari tersimpan mengandung nilai tidak terbaca; hanya hari valid yang ditandai.');
  if (badDate(attr('data-date-range-start')) || badDate(attr('data-date-range-end'))) parts.push('Rentang tanggal tersimpan tidak terbaca, jadi tampil kosong (bukan tanpa batas).');
  if (attr('data-start-invalid') === '1') parts.push('Waktu mulai tersimpan tidak terbaca, jadi kolom mulai kosong.');
  if (attr('data-stop-invalid') === '1') parts.push('Waktu berhenti tersimpan tidak terbaca, jadi kolom selesai kosong (bukan stop manual).');
  if (!parts.length) return '';
  return parts.join(' ') + ' Menyimpan tanpa mengubah tidak '
    + 'menghapus/mengubah nilai itu; isi atau pilih nilai baru '
    + 'untuk memperbaikinya. Perubahan lain bisa ditolak sampai '
    + 'field tidak terbaca itu diperbaiki.';
}

function openScheduleEditModal(btn) {
  var modal = document.getElementById('modal-schedule-edit');
  var form = document.getElementById('form-schedule-edit');
  if (!modal || !form || !btn) return;
  form.action = '/schedules/by-token/edit';
  document.getElementById('edit-schedule-token').value = btn.getAttribute('data-schedule-token') || '';
  document.getElementById('edit-schedule-name').textContent = btn.getAttribute('data-stream-name') || '';
  var noteEl = document.getElementById('edit-schedule-note');
  if (noteEl) noteEl.textContent = scheduleEditNote(btn);
  document.getElementById('edit-schedule-type').value = btn.getAttribute('data-schedule-type') || 'daily';
  document.getElementById('edit-daily-start').value = btn.getAttribute('data-daily-time-start') || '';
  document.getElementById('edit-daily-stop').value = btn.getAttribute('data-daily-time-stop') || '';
  document.getElementById('edit-mode-duration').value = btn.getAttribute('data-mode-duration') || 'fixed';
  document.getElementById('edit-duration-hours').value = btn.getAttribute('data-duration-hours') || '';
  document.getElementById('edit-date-range-start').value = btn.getAttribute('data-date-range-start') || '';
  document.getElementById('edit-date-range-end').value = btn.getAttribute('data-date-range-end') || '';
  document.getElementById('edit-start-at').value = btn.getAttribute('data-start-local') || '';
  document.getElementById('edit-stop-at').value = btn.getAttribute('data-stop-local') || '';
  // Konfigurasi event otomatis/rotasi dari data attributes kartu.
  var attr = function (n) { return btn.getAttribute(n) || ''; };
  var setVal = function (id, v) {
    var el = document.getElementById(id);
    if (el) el.value = v;
  };
  var autoEvent = attr('data-auto-youtube-event') === '1';
  var rotation = attr('data-use-asset-rotation') === '1';
  var ytCheck = document.getElementById('edit-check-yt-event');
  if (ytCheck) ytCheck.checked = autoEvent;
  var rotCheck = document.getElementById('edit-check-asset-rotation');
  if (rotCheck) rotCheck.checked = rotation;
  setVal('edit-youtube-account-id', attr('data-youtube-account-id'));
  setVal('edit-title-playlist-id', attr('data-rotation-title-playlist-id'));
  setVal('edit-thumbnail-playlist-id', attr('data-rotation-thumbnail-playlist-id'));
  setVal('edit-rotation-mode', attr('data-asset-rotation-mode') || 'sequential');
  setVal('edit-default-desc', attr('data-default-description'));
  setVal('edit-default-tags', attr('data-default-tags'));
  setVal('edit-yt-template-select', attr('data-youtube-template'));
  setVal('edit-yt-title-input', attr('data-youtube-title'));
  setVal('edit-yt-desc-input', attr('data-youtube-description'));
  setVal('edit-yt-tags-input', attr('data-youtube-tags'));
  setVal('edit-yt-category-select', attr('data-youtube-category'));
  setVal('edit-yt-privacy-select', attr('data-privacy'));
  syncTemplateFollowLabels('edit-yt-template-select', 'edit-yt-category-select', 'edit-yt-privacy-select');
  var aiYes = document.getElementById('edit-ai-yes');
  var aiNo = document.getElementById('edit-ai-no');
  if (aiYes) aiYes.checked = attr('data-is-ai-content') === '1';
  if (aiNo) aiNo.checked = attr('data-is-ai-content') !== '1';
  editToggleYtEvent(autoEvent);
  editToggleAssetRotation(rotation);
  var repeat = (btn.getAttribute('data-repeat-days') || '').split(',').filter(Boolean);
  document.querySelectorAll('.edit-day-btn').forEach(function (b) {
    b.classList.toggle('active', repeat.indexOf(b.dataset.day) !== -1);
  });
  editSyncSections();
  if (typeof modal.showModal === 'function') modal.showModal();
}

// Kategori/privasi kosong = ikut template terpilih (atau default
// People & Blogs/Public tanpa template). Label opsi kosong
// diperbarui supaya nilai template yang akan dipakai terlihat;
// pilihan eksplisit user di select tetap menang.
function syncTemplateFollowLabels(templateId, categoryId, privacyId) {
  var tpl = document.getElementById(templateId);
  var opt = tpl && tpl.options[tpl.selectedIndex];
  var category = opt ? (opt.getAttribute('data-template-category') || '') : '';
  var privacy = opt ? (opt.getAttribute('data-template-privacy') || '') : '';
  var privacyLabel = { public: 'Public', unlisted: 'Unlisted', private: 'Private' }[privacy] || '';
  var catSelect = document.getElementById(categoryId);
  var privSelect = document.getElementById(privacyId);
  var catFollow = catSelect && catSelect.querySelector('option[data-template-follow]');
  var privFollow = privSelect && privSelect.querySelector('option[data-template-follow]');
  if (catFollow) {
    catFollow.textContent = category
      ? 'Ikut template (' + category + ')'
      : 'Ikut template / default (People & Blogs)';
  }
  if (privFollow) {
    privFollow.textContent = privacyLabel
      ? 'Ikut template (' + privacyLabel + ')'
      : 'Ikut template / default (Public)';
  }
}
[['sch-select-template', 'sch-yt-category-select', 'sch-yt-privacy-select'],
 ['edit-yt-template-select', 'edit-yt-category-select', 'edit-yt-privacy-select']]
  .forEach(function (ids) {
    var tpl = document.getElementById(ids[0]);
    if (tpl) {
      tpl.addEventListener('change', function () {
        syncTemplateFollowLabels(ids[0], ids[1], ids[2]);
      });
    }
  });

document.querySelectorAll('.js-edit-schedule').forEach(function (btn) {
  btn.addEventListener('click', function () { openScheduleEditModal(btn); });
});
document.querySelectorAll('.edit-day-btn').forEach(function (btn) {
  btn.addEventListener('click', function () { btn.classList.toggle('active'); editSyncSections(); });
});
['edit-schedule-type', 'edit-mode-duration'].forEach(function (id) {
  var el = document.getElementById(id);
  if (el) el.addEventListener('change', editSyncSections);
});
schSyncRequired();
