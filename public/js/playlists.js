// Escape user-controlled text before interpolating it into innerHTML /
// SweetAlert `html:` strings. Titles/names come from the DB (possibly set by
// another admin or imported metadata), so they must never be parsed as HTML.
function escapeHtml(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}

(function () {
  // Wire up dynamic data before edit dialog shows
  document.addEventListener('modal:before-open', function (e) {
    var id = e.detail.id;
    var trigger = e.detail.trigger;
    if (!trigger) return;

    if (id === 'edit-playlist') {
      var pId = trigger.getAttribute('data-playlist-id');
      var name = trigger.getAttribute('data-playlist-name') || '';
      var loop = trigger.getAttribute('data-playlist-loop') === '1';
      var shuffle = trigger.getAttribute('data-playlist-shuffle') === '1';
      var form = document.getElementById('edit-playlist-form');
      var nameInput = document.getElementById('edit-playlist-name');
      var loopInput = document.getElementById('edit-playlist-loop');
      var shuffleInput = document.getElementById('edit-playlist-shuffle');

      if (form) form.action = '/playlists/' + pId + '/settings';
      if (nameInput) nameInput.value = name;
      if (loopInput) loopInput.checked = loop;
      if (shuffleInput) shuffleInput.checked = shuffle;
    }
  });

  // Instant Search filter
  var searchInput = document.getElementById('playlist-search-input');
  if (searchInput) {
    searchInput.addEventListener('input', function (e) {
      var query = e.target.value.toLowerCase().trim();
      document.querySelectorAll('.streamhib-playlist-card, .videos-table tbody tr').forEach(function (el) {
        var text = (el.dataset.title || el.textContent || '').toLowerCase();
        el.style.display = (!query || text.includes(query)) ? '' : 'none';
      });
    });
  }

  // View switchers (Grid vs List)
  var btnGrid = document.getElementById('btn-view-grid');
  var btnList = document.getElementById('btn-view-list');
  var gridView = document.getElementById('asset-grid-view');
  var listView = document.getElementById('asset-list-view');

  if (btnGrid && btnList) {
    btnGrid.addEventListener('click', function () {
      btnGrid.classList.add('active');
      btnList.classList.remove('active');
      if (gridView) gridView.style.display = 'grid';
      if (listView) listView.style.display = 'none';
    });
    btnList.addEventListener('click', function () {
      btnList.classList.add('active');
      btnGrid.classList.remove('active');
      if (gridView) gridView.style.display = 'none';
      if (listView) listView.style.display = 'block';
    });
  }

  // Delete Playlist button handler
  document.querySelectorAll('.sh-playlist-delete-btn').forEach(function (btn) {
    btn.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      var id = btn.getAttribute('data-playlist-id');
      var name = btn.getAttribute('data-playlist-name') || 'Playlist';
      var isUsed = btn.getAttribute('data-used') === '1';

      if (isUsed) {
        if (window.Swal) {
          Swal.fire({
            icon: 'error',
            title: 'Tidak Dapat Dihapus',
            html: 'Playlist <b>"' + escapeHtml(name) + '"</b> sedang digunakan dalam menu Live dan tidak dapat dihapus.<br><span style="font-size: 0.84rem; color: #94a3b8; display: block; margin-top: 8px;">Hentikan atau hapus stream yang menggunakan playlist ini di menu Live terlebih dahulu.</span>',
            background: '#182438',
            color: '#ffffff',
            confirmButtonColor: '#ef4444'
          });
        } else {
          alert('Playlist "' + name + '" sedang digunakan dalam menu Live dan tidak dapat dihapus.');
        }
        return;
      }

      var doDelete = function () {
        fetch('/playlists/' + id + '/delete', {
          method: 'POST',
          headers: { 'Accept': 'application/json', 'Content-Type': 'application/json' },
          body: JSON.stringify({ redirect: window.location.href })
        }).then(function (res) {
          return res.json().catch(function() { return {}; }).then(function(data) {
            if (!res.ok || (data && data.ok === false)) {
              var errMsg = (data && data.error) ? data.error : 'Gagal menghapus playlist.';
              if (window.Swal) {
                Swal.fire({
                  icon: 'error',
                  title: 'Gagal Menghapus',
                  text: errMsg,
                  background: '#182438',
                  color: '#ffffff',
                  confirmButtonColor: '#ef4444'
                });
              } else {
                alert(errMsg);
              }
              return;
            }
            if (window.Swal) {
              Swal.fire({
                icon: 'success',
                title: 'Berhasil',
                text: 'Playlist "' + name + '" berhasil dihapus',
                timer: 1000,
                showConfirmButton: false,
                background: '#182438',
                color: '#ffffff'
              }).then(function () {
                window.location.reload();
              });
            } else {
              window.location.reload();
            }
          });
        }).catch(function () {
          window.location.reload();
        });
      };

      if (window.Swal) {
        Swal.fire({
          title: 'Hapus Playlist?',
          html: 'Apakah Anda yakin ingin menghapus playlist <b>"' + escapeHtml(name) + '"</b>?',
          icon: 'warning',
          showCancelButton: true,
          confirmButtonColor: '#ef4444',
          cancelButtonColor: '#334155',
          confirmButtonText: 'Ya, Hapus',
          cancelButtonText: 'Batal',
          background: '#182438',
          color: '#ffffff'
        }).then(function (result) {
          if (result.isConfirmed) {
            doDelete();
          }
        });
      } else {
        if (confirm('Hapus playlist "' + name + '"?')) {
          doDelete();
        }
      }
    });
  });
})();

  // ── Playlist Judul JavaScript Interactions ──
  (function() {
    // Edit Title Group Name Button Click Handlers
    document.querySelectorAll('.btn-edit-title-group').forEach(function(btn) {
      btn.addEventListener('click', function(e) {
        e.preventDefault();
        e.stopPropagation();
        var id = btn.getAttribute('data-id');
        var name = btn.getAttribute('data-name');
        var modal = document.getElementById('edit-title-group-dialog');
        var form = document.getElementById('form-edit-title-group');
        var input = document.getElementById('edit-title-group-name');
        if (form) form.action = '/playlists/' + id + '/settings';
        if (input) input.value = name;
        if (modal && typeof modal.showModal === 'function') modal.showModal();
      });
    });

    // Character Counters for Tambah/Edit Judul Manual
    function bindCounter(inputEl, counterEl, max) {
      if (!inputEl || !counterEl) return;
      function update() {
        counterEl.textContent = (inputEl.value || '').length + '/' + max;
      }
      inputEl.addEventListener('input', update);
      update();
    }
    var titleInp = document.getElementById('input-title-text');
    var descInp = document.getElementById('input-desc-text');
    var tagsInp = document.getElementById('input-tags-text');
    bindCounter(titleInp, document.getElementById('counter-title'), 100);
    bindCounter(descInp, document.getElementById('counter-desc'), 5000);
    bindCounter(tagsInp, document.getElementById('counter-tags'), 500);

    // Edit Title Button Click Handlers
    var editBtns = document.querySelectorAll('.btn-edit-title');
    var modalManual = document.getElementById('new-title-manual');
    var formManual = document.getElementById('form-title-manual');
    var headingManual = document.getElementById('title-manual-modal-heading');

    editBtns.forEach(function(btn) {
      btn.addEventListener('click', function(e) {
        e.preventDefault();
        var id = btn.getAttribute('data-id');
        var t = btn.getAttribute('data-title') || '';
        var d = btn.getAttribute('data-description') || '';
        var tg = btn.getAttribute('data-tags') || '';

        if (titleInp) { titleInp.value = t; titleInp.dispatchEvent(new Event('input')); }
        if (descInp) { descInp.value = d; descInp.dispatchEvent(new Event('input')); }
        if (tagsInp) { tagsInp.value = tg; tagsInp.dispatchEvent(new Event('input')); }

        if (headingManual) headingManual.textContent = 'Edit Judul';
        if (formManual) {
          var originalAction = formManual.getAttribute('action') || '';
          var baseAction = originalAction.split('/titles')[0];
          formManual.setAttribute('action', baseAction + '/titles/' + id + '/edit');
        }

        if (modalManual && typeof modalManual.showModal === 'function') {
          modalManual.showModal();
        }
      });
    });

    // Reset Form when Add Manual clicked
    var addManualBtn = document.querySelector('.btn-tambah-manual');
    if (addManualBtn) {
      addManualBtn.addEventListener('click', function() {
        if (titleInp) { titleInp.value = ''; titleInp.dispatchEvent(new Event('input')); }
        if (descInp) { descInp.value = ''; descInp.dispatchEvent(new Event('input')); }
        if (tagsInp) { tagsInp.value = ''; tagsInp.dispatchEvent(new Event('input')); }
        if (headingManual) headingManual.textContent = 'Tambah Judul Manual';
        if (formManual) {
          var action = formManual.getAttribute('action') || '';
          var baseAction = action.split('/titles')[0];
          formManual.setAttribute('action', baseAction + '/titles');
        }
      });
    }

    // Delete Title Group button handler with SweetAlert2
    document.querySelectorAll('.btn-delete-title-group').forEach(function(btn) {
      btn.addEventListener('click', function(e) {
        e.preventDefault();
        e.stopPropagation();
        var id = btn.getAttribute('data-id');
        var name = btn.getAttribute('data-name') || 'Grup Judul';
        var isUsed = btn.getAttribute('data-used') === '1';

        if (isUsed) {
          if (window.Swal) {
            Swal.fire({
              icon: 'error',
              title: 'Tidak Dapat Dihapus',
              html: 'Grup judul <b>"' + escapeHtml(name) + '"</b> sedang digunakan dalam menu Live dan tidak dapat dihapus.<br><span style="font-size: 0.84rem; color: #94a3b8; display: block; margin-top: 8px;">Lepaskan atau hapus stream yang menggunakan playlist ini di menu Live terlebih dahulu.</span>',
              background: '#1e293b',
              color: '#ffffff',
              confirmButtonColor: '#ef4444'
            });
          } else {
            alert('Grup judul "' + name + '" sedang digunakan dalam menu Live dan tidak dapat dihapus.');
          }
          return;
        }

        var executeDelete = function() {
          fetch('/playlists/' + id + '/delete', {
            method: 'POST',
            headers: { 'Accept': 'application/json', 'Content-Type': 'application/json' },
            body: JSON.stringify({ redirect: window.location.href })
          }).then(function(res) {
            return res.json().catch(function() { return {}; }).then(function(data) {
              if (!res.ok || (data && data.ok === false)) {
                var errMsg = (data && data.error) ? data.error : 'Gagal menghapus grup judul.';
                if (window.Swal) {
                  Swal.fire({
                    icon: 'error',
                    title: 'Gagal Menghapus',
                    text: errMsg,
                    background: '#1e293b',
                    color: '#ffffff',
                    confirmButtonColor: '#ef4444'
                  });
                } else {
                  alert(errMsg);
                }
                return;
              }
              if (window.Swal) {
                Swal.fire({
                  icon: 'success',
                  title: 'Berhasil Dihapus',
                  text: 'Grup judul "' + name + '" berhasil dihapus',
                  timer: 1200,
                  showConfirmButton: false,
                  background: '#1e293b',
                  color: '#ffffff'
                }).then(function() {
                  window.location.reload();
                });
              } else {
                window.location.reload();
              }
            });
          }).catch(function() {
            window.location.reload();
          });
        };

        if (window.Swal) {
          Swal.fire({
            title: 'Hapus Grup Judul?',
            html: 'Apakah Anda yakin ingin menghapus grup <b>"' + escapeHtml(name) + '"</b> beserta seluruh judul di dalamnya?<br><span style="font-size: 0.84rem; color: #94a3b8; display: block; margin-top: 8px;">Tindakan ini tidak dapat dibatalkan.</span>',
            icon: 'warning',
            showCancelButton: true,
            confirmButtonColor: '#ef4444',
            cancelButtonColor: '#2d394b',
            confirmButtonText: 'Ya, Hapus',
            cancelButtonText: 'Batal',
            background: '#1e293b',
            color: '#ffffff',
            reverseButtons: true,
            focusCancel: true
          }).then(function(result) {
            if (result.isConfirmed) {
              executeDelete();
            }
          });
        } else {
          if (confirm('Hapus grup judul "' + name + '" beserta seluruh judul di dalamnya?')) {
            executeDelete();
          }
        }
      });
    });

    // Delete Single Title Item button handler with SweetAlert2
    document.querySelectorAll('.btn-delete-single-title').forEach(function(btn) {
      btn.addEventListener('click', function(e) {
        e.preventDefault();
        e.stopPropagation();
        var groupId = btn.getAttribute('data-group-id');
        var titleId = btn.getAttribute('data-title-id');
        var titleName = btn.getAttribute('data-title') || 'Judul';

        var executeDelete = function() {
          fetch('/playlists/' + groupId + '/titles/' + titleId + '/delete', {
            method: 'POST',
            headers: { 'Accept': 'application/json', 'Content-Type': 'application/json' }
          }).then(function() {
            if (window.Swal) {
              Swal.fire({
                icon: 'success',
                title: 'Berhasil Dihapus',
                text: 'Judul berhasil dihapus',
                timer: 1000,
                showConfirmButton: false,
                background: '#1e293b',
                color: '#ffffff'
              }).then(function() {
                window.location.reload();
              });
            } else {
              window.location.reload();
            }
          }).catch(function() {
            var form = document.createElement('form');
            form.method = 'POST';
            form.action = '/playlists/' + groupId + '/titles/' + titleId + '/delete';
            document.body.appendChild(form);
            form.submit();
          });
        };

        if (window.Swal) {
          Swal.fire({
            title: 'Hapus Judul Video?',
            html: 'Apakah Anda yakin ingin menghapus judul <b>"' + escapeHtml(titleName) + '"</b>?',
            icon: 'warning',
            showCancelButton: true,
            confirmButtonColor: '#ef4444',
            cancelButtonColor: '#2d394b',
            confirmButtonText: 'Ya, Hapus',
            cancelButtonText: 'Batal',
            background: '#1e293b',
            color: '#ffffff',
            reverseButtons: true,
            focusCancel: true
          }).then(function(result) {
            if (result.isConfirmed) {
              executeDelete();
            }
          });
        } else {
          if (confirm('Hapus judul "' + titleName + '"?')) {
            executeDelete();
          }
        }
      });
    });

  // ── Playlist Thumbnail JavaScript Interactions ──
  (function() {
    // Edit Thumbnail Group Name Button Click Handlers
    document.querySelectorAll('.btn-edit-thumbnail-group').forEach(function(btn) {
      btn.addEventListener('click', function(e) {
        e.preventDefault();
        e.stopPropagation();
        var id = btn.getAttribute('data-id');
        var name = btn.getAttribute('data-name');
        var modal = document.getElementById('edit-thumbnail-group-dialog');
        var form = document.getElementById('form-edit-thumbnail-group');
        var input = document.getElementById('edit-thumbnail-group-name');
        if (form) form.action = '/playlists/' + id + '/settings';
        if (input) input.value = name;
        if (modal && typeof modal.showModal === 'function') modal.showModal();
      });
    });

    // Delete Thumbnail Group button handler with SweetAlert2
    document.querySelectorAll('.btn-delete-thumbnail-group').forEach(function(btn) {
      btn.addEventListener('click', function(e) {
        e.preventDefault();
        e.stopPropagation();
        var id = btn.getAttribute('data-id');
        var name = btn.getAttribute('data-name') || 'Grup Thumbnail';
        var isUsed = btn.getAttribute('data-used') === '1';

        if (isUsed) {
          if (window.Swal) {
            Swal.fire({
              icon: 'error',
              title: 'Tidak Dapat Dihapus',
              html: 'Grup thumbnail <b>"' + escapeHtml(name) + '"</b> sedang digunakan dalam menu Live dan tidak dapat dihapus.<br><span style="font-size: 0.84rem; color: #94a3b8; display: block; margin-top: 8px;">Lepaskan atau hapus stream yang menggunakan playlist ini di menu Live terlebih dahulu.</span>',
              background: '#1e293b',
              color: '#ffffff',
              confirmButtonColor: '#ef4444'
            });
          } else {
            alert('Grup thumbnail "' + name + '" sedang digunakan dalam menu Live dan tidak dapat dihapus.');
          }
          return;
        }

        var executeDelete = function() {
          fetch('/playlists/' + id + '/delete', {
            method: 'POST',
            headers: { 'Accept': 'application/json', 'Content-Type': 'application/json' },
            body: JSON.stringify({ redirect: window.location.href })
          }).then(function(res) {
            return res.json().catch(function() { return {}; }).then(function(data) {
              if (!res.ok || (data && data.ok === false)) {
                var errMsg = (data && data.error) ? data.error : 'Gagal menghapus grup thumbnail.';
                if (window.Swal) {
                  Swal.fire({
                    icon: 'error',
                    title: 'Gagal Menghapus',
                    text: errMsg,
                    background: '#1e293b',
                    color: '#ffffff',
                    confirmButtonColor: '#ef4444'
                  });
                } else {
                  alert(errMsg);
                }
                return;
              }
              if (window.Swal) {
                Swal.fire({
                  icon: 'success',
                  title: 'Berhasil Dihapus',
                  text: 'Grup thumbnail "' + name + '" berhasil dihapus',
                  timer: 1200,
                  showConfirmButton: false,
                  background: '#1e293b',
                  color: '#ffffff'
                }).then(function() {
                  window.location.reload();
                });
              } else {
                window.location.reload();
              }
            });
          }).catch(function() {
            window.location.reload();
          });
        };

        if (window.Swal) {
          Swal.fire({
            title: 'Hapus Grup Thumbnail?',
            html: 'Apakah Anda yakin ingin menghapus grup <b>"' + escapeHtml(name) + '"</b> beserta seluruh thumbnail di dalamnya?<br><span style="font-size: 0.84rem; color: #94a3b8; display: block; margin-top: 8px;">Tindakan ini tidak dapat dibatalkan.</span>',
            icon: 'warning',
            showCancelButton: true,
            confirmButtonColor: '#ef4444',
            cancelButtonColor: '#2d394b',
            confirmButtonText: 'Ya, Hapus',
            cancelButtonText: 'Batal',
            background: '#1e293b',
            color: '#ffffff',
            reverseButtons: true,
            focusCancel: true
          }).then(function(result) {
            if (result.isConfirmed) {
              executeDelete();
            }
          });
        } else {
          if (confirm('Hapus grup thumbnail "' + name + '" beserta seluruh thumbnail di dalamnya?')) {
            executeDelete();
          }
        }
      });
    });

    // Delete Single Thumbnail Item button handler with SweetAlert2
    document.querySelectorAll('.btn-delete-thumb-item').forEach(function(btn) {
      btn.addEventListener('click', function(e) {
        e.preventDefault();
        e.stopPropagation();
        var groupId = btn.getAttribute('data-group-id');
        var itemId = btn.getAttribute('data-item-id');
        var itemTitle = btn.getAttribute('data-title') || 'Thumbnail';

        var executeDelete = function() {
          fetch('/playlists/' + groupId + '/thumbnails/' + itemId + '/delete', {
            method: 'POST',
            headers: { 'Accept': 'application/json', 'Content-Type': 'application/json' }
          }).then(function() {
            if (window.Swal) {
              Swal.fire({
                icon: 'success',
                title: 'Berhasil Dihapus',
                text: 'Thumbnail berhasil dihapus dari grup',
                timer: 1000,
                showConfirmButton: false,
                background: '#1e293b',
                color: '#ffffff'
              }).then(function() {
                window.location.reload();
              });
            } else {
              window.location.reload();
            }
          }).catch(function() {
            var form = document.createElement('form');
            form.method = 'POST';
            form.action = '/playlists/' + groupId + '/thumbnails/' + itemId + '/delete';
            document.body.appendChild(form);
            form.submit();
          });
        };

        if (window.Swal) {
          Swal.fire({
            title: 'Hapus Gambar?',
            html: 'Apakah Anda yakin ingin menghapus gambar ini dari grup thumbnail?',
            icon: 'warning',
            showCancelButton: true,
            confirmButtonColor: '#ef4444',
            cancelButtonColor: '#2d394b',
            confirmButtonText: 'Ya, Hapus',
            cancelButtonText: 'Batal',
            background: '#1e293b',
            color: '#ffffff',
            reverseButtons: true,
            focusCancel: true
          }).then(function(result) {
            if (result.isConfirmed) {
              executeDelete();
            }
          });
        } else {
          if (confirm('Hapus thumbnail dari grup?')) {
            executeDelete();
          }
        }
      });
    });

    // Search filter for Thumbnail Playlists (Card view & Items)
    var searchInput = document.getElementById('playlist-search-input');
    if (searchInput) {
      searchInput.addEventListener('input', function() {
        var query = searchInput.value.toLowerCase().trim();
        var cards = document.querySelectorAll('.thumbnail-playlist-card, .sh-thumbnail-item-card');
        cards.forEach(function(card) {
          var title = (card.getAttribute('data-title') || '').toLowerCase();
          if (!query || title.includes(query)) {
            card.style.display = '';
          } else {
            card.style.display = 'none';
          }
        });
      });
    }
  })();

    // Search filter for Title & Muxing Playlists (Card view & Items list)
    var searchInput = document.getElementById('playlist-search-input');
    if (searchInput) {
      searchInput.addEventListener('input', function() {
        var query = searchInput.value.toLowerCase().trim();
        var cards = document.querySelectorAll('.title-playlist-card, .title-item-card, .streamhib-muxing-card');
        cards.forEach(function(card) {
          var title = (card.getAttribute('data-title') || '').toLowerCase();
          if (!query || title.includes(query)) {
            card.style.display = '';
          } else {
            card.style.display = 'none';
          }
        });
      });
    }
  })();

  // ── Playlist Muxing JavaScript Interactions (Create & Edit Modal) ──
  (function() {
    var muxModal = document.getElementById('new-playlist-muxing');
    var muxForm = document.getElementById('bpm-playlist-form');
    if (!muxModal || !muxForm) return;

    var modalTitleEl = document.getElementById('bpm-modal-title');
    var submitBtnEl = document.getElementById('bpm-submit-btn');
    var nameInputEl = document.getElementById('bpm-playlist-name');
    var loopInputEl = document.getElementById('bpm-loop-input');
    var shuffleInputEl = document.getElementById('bpm-shuffle-input');
    var modeButtons = muxModal.querySelectorAll('[data-mux-mode]');
    var hiddenContainer = document.getElementById('bpm-hidden-inputs');

    var videoCountEl = document.getElementById('bpm-video-count');
    var selectedVideoCountEl = document.getElementById('bpm-selected-video-count');
    var videoEmptyEl = document.getElementById('bpm-video-empty');
    var videoSelectedListEl = document.getElementById('bpm-video-selected-list');
    var videoSearchEl = document.getElementById('bpm-video-search');
    var videoStatusEl = document.getElementById('bpm-video-status');
    var videoFolderEl = document.getElementById('bpm-video-folder');
    var btnSelectAllVideo = document.getElementById('bpm-btn-select-all-video');

    var audioCountEl = document.getElementById('bpm-audio-count');
    var selectedAudioCountEl = document.getElementById('bpm-selected-audio-count');
    var audioEmptyEl = document.getElementById('bpm-audio-empty');
    var audioSelectedListEl = document.getElementById('bpm-audio-selected-list');
    var audioSearchEl = document.getElementById('bpm-audio-search');
    var audioStatusEl = document.getElementById('bpm-audio-status');
    var audioFolderEl = document.getElementById('bpm-audio-folder');
    var btnSelectAllAudio = document.getElementById('bpm-btn-select-all-audio');

    var selectedVideos = []; // [{ id: number, title: string }]
    var selectedAudios = []; // [{ id: number, title: string }]
    var isEditingMuxing = false;

    function setMuxMode(mode) {
      modeButtons.forEach(function(btn) {
        btn.classList.toggle('active', btn.getAttribute('data-mux-mode') === mode);
      });
      if (mode === 'shuffle') {
        if (loopInputEl) loopInputEl.value = '1';
        if (shuffleInputEl) shuffleInputEl.value = '1';
      } else if (mode === 'once') {
        if (loopInputEl) loopInputEl.value = '0';
        if (shuffleInputEl) shuffleInputEl.value = '0';
      } else {
        if (loopInputEl) loopInputEl.value = '1';
        if (shuffleInputEl) shuffleInputEl.value = '0';
      }
    }

    modeButtons.forEach(function(btn) {
      btn.addEventListener('click', function() {
        setMuxMode(btn.getAttribute('data-mux-mode') || 'loop');
      });
    });

    function getVideoTitleById(id) {
      var cb = muxModal.querySelector('.bpm-video-cb[value="' + id + '"]');
      return cb ? (cb.getAttribute('data-title') || ('Video #' + id)) : ('Video #' + id);
    }

    function getAudioTitleById(id) {
      var cb = muxModal.querySelector('.bpm-audio-cb[value="' + id + '"]');
      return cb ? (cb.getAttribute('data-title') || ('Audio #' + id)) : ('Audio #' + id);
    }

    function renderSelectedList(items, listEl, emptyEl, badgeType, onMoveUp, onMoveDown, onRemove) {
      if (!listEl || !emptyEl) return;
      listEl.innerHTML = '';
      if (items.length === 0) {
        emptyEl.style.display = 'flex';
        listEl.style.display = 'none';
        return;
      }
      emptyEl.style.display = 'none';
      listEl.style.display = 'flex';

      items.forEach(function(item, idx) {
        var row = document.createElement('div');
        row.className = 'bpm-selected-item';

        var left = document.createElement('div');
        left.style.cssText = 'display:flex; align-items:center; gap:0.55rem; min-width:0; flex:1;';

        var badge = document.createElement('span');
        badge.className = 'bpm-selected-badge ' + badgeType;
        badge.textContent = String(idx + 1);

        var nameSpan = document.createElement('span');
        nameSpan.className = 'bpm-selected-name';
        nameSpan.title = item.title;
        nameSpan.textContent = item.title;

        left.appendChild(badge);
        left.appendChild(nameSpan);

        var actions = document.createElement('div');
        actions.className = 'bpm-selected-actions';

        if (idx > 0) {
          var upBtn = document.createElement('button');
          upBtn.type = 'button';
          upBtn.className = 'bp-action-btn';
          upBtn.title = 'Pindah ke atas';
          upBtn.innerHTML = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><polyline points="18 15 12 9 6 15"/></svg>';
          upBtn.addEventListener('click', function() { onMoveUp(idx); });
          actions.appendChild(upBtn);
        }

        if (idx < items.length - 1) {
          var downBtn = document.createElement('button');
          downBtn.type = 'button';
          downBtn.className = 'bp-action-btn';
          downBtn.title = 'Pindah ke bawah';
          downBtn.innerHTML = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>';
          downBtn.addEventListener('click', function() { onMoveDown(idx); });
          actions.appendChild(downBtn);
        }

        var rmBtn = document.createElement('button');
        rmBtn.type = 'button';
        rmBtn.className = 'bp-action-btn bp-remove-btn';
        rmBtn.title = 'Hapus dari urutan';
        rmBtn.innerHTML = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>';
        rmBtn.addEventListener('click', function() { onRemove(item.id); });
        actions.appendChild(rmBtn);

        row.appendChild(left);
        row.appendChild(actions);
        listEl.appendChild(row);
      });
    }

    function syncMuxingState() {
      var videoIndexMap = new Map();
      selectedVideos.forEach(function(v, i) { videoIndexMap.set(Number(v.id), i + 1); });
      var audioIndexMap = new Map();
      selectedAudios.forEach(function(a, i) { audioIndexMap.set(Number(a.id), i + 1); });

      muxModal.querySelectorAll('.bpm-video-item').forEach(function(label) {
        var cb = label.querySelector('.bpm-video-cb');
        if (!cb) return;
        var id = Number(cb.value);
        var orderNum = videoIndexMap.get(id);
        var checked = !!orderNum;
        cb.checked = checked;
        label.classList.toggle('active', checked);
        var pill = label.querySelector('[data-order-pill]');
        if (pill) {
          pill.style.display = checked ? 'inline-flex' : 'none';
          pill.textContent = checked ? ('#' + orderNum) : '';
        }
      });

      muxModal.querySelectorAll('.bpm-audio-item').forEach(function(label) {
        var cb = label.querySelector('.bpm-audio-cb');
        if (!cb) return;
        var id = Number(cb.value);
        var orderNum = audioIndexMap.get(id);
        var checked = !!orderNum;
        cb.checked = checked;
        label.classList.toggle('active', checked);
        var pill = label.querySelector('[data-order-pill]');
        if (pill) {
          pill.style.display = checked ? 'inline-flex' : 'none';
          pill.textContent = checked ? ('#' + orderNum) : '';
        }
      });

      if (videoCountEl) videoCountEl.textContent = selectedVideos.length + ' dipilih';
      if (selectedVideoCountEl) selectedVideoCountEl.textContent = selectedVideos.length + ' video';
      if (audioCountEl) audioCountEl.textContent = selectedAudios.length + ' dipilih';
      if (selectedAudioCountEl) selectedAudioCountEl.textContent = selectedAudios.length + ' audio';

      renderSelectedList(
        selectedVideos,
        videoSelectedListEl,
        videoEmptyEl,
        'video',
        function(idx) {
          var tmp = selectedVideos[idx - 1];
          selectedVideos[idx - 1] = selectedVideos[idx];
          selectedVideos[idx] = tmp;
          syncMuxingState();
        },
        function(idx) {
          var tmp = selectedVideos[idx + 1];
          selectedVideos[idx + 1] = selectedVideos[idx];
          selectedVideos[idx] = tmp;
          syncMuxingState();
        },
        function(id) {
          selectedVideos = selectedVideos.filter(function(v) { return Number(v.id) !== Number(id); });
          syncMuxingState();
        }
      );

      renderSelectedList(
        selectedAudios,
        audioSelectedListEl,
        audioEmptyEl,
        'audio',
        function(idx) {
          var tmp = selectedAudios[idx - 1];
          selectedAudios[idx - 1] = selectedAudios[idx];
          selectedAudios[idx] = tmp;
          syncMuxingState();
        },
        function(idx) {
          var tmp = selectedAudios[idx + 1];
          selectedAudios[idx + 1] = selectedAudios[idx];
          selectedAudios[idx] = tmp;
          syncMuxingState();
        },
        function(id) {
          selectedAudios = selectedAudios.filter(function(a) { return Number(a.id) !== Number(id); });
          syncMuxingState();
        }
      );

      if (hiddenContainer) {
        hiddenContainer.innerHTML = '';
        selectedVideos.forEach(function(v) {
          var inp = document.createElement('input');
          inp.type = 'hidden';
          inp.name = 'video_ids';
          inp.value = String(v.id);
          hiddenContainer.appendChild(inp);
        });
        selectedAudios.forEach(function(a) {
          var inp = document.createElement('input');
          inp.type = 'hidden';
          inp.name = 'audio_ids';
          inp.value = String(a.id);
          hiddenContainer.appendChild(inp);
        });
      }
    }

    // Bind checkboxes
    muxModal.querySelectorAll('.bpm-video-cb').forEach(function(cb) {
      cb.addEventListener('change', function() {
        var id = Number(cb.value);
        var title = cb.getAttribute('data-title') || ('Video #' + id);
        if (cb.checked) {
          if (!selectedVideos.some(function(v) { return Number(v.id) === id; })) {
            selectedVideos.push({ id: id, title: title });
          }
        } else {
          selectedVideos = selectedVideos.filter(function(v) { return Number(v.id) !== id; });
        }
        syncMuxingState();
      });
    });

    muxModal.querySelectorAll('.bpm-audio-cb').forEach(function(cb) {
      cb.addEventListener('change', function() {
        var id = Number(cb.value);
        var title = cb.getAttribute('data-title') || ('Audio #' + id);
        if (cb.checked) {
          if (!selectedAudios.some(function(a) { return Number(a.id) === id; })) {
            selectedAudios.push({ id: id, title: title });
          }
        } else {
          selectedAudios = selectedAudios.filter(function(a) { return Number(a.id) !== id; });
        }
        syncMuxingState();
      });
    });

    // Filtering functions
    function filterVideoList() {
      var q = (videoSearchEl ? videoSearchEl.value : '').toLowerCase().trim();
      var st = videoStatusEl ? videoStatusEl.value : 'all';
      var fl = videoFolderEl ? videoFolderEl.value : 'all';
      muxModal.querySelectorAll('.bpm-video-item').forEach(function(item) {
        var title = (item.getAttribute('data-title') || '').toLowerCase();
        var itemSt = item.getAttribute('data-status') || 'ready';
        var itemFl = item.getAttribute('data-folder') || 'unfiled';
        var matchQ = !q || title.includes(q);
        var matchSt = st === 'all' || itemSt === st;
        var matchFl = fl === 'all' || String(itemFl) === String(fl);
        item.style.display = (matchQ && matchSt && matchFl) ? '' : 'none';
      });
    }

    function filterAudioList() {
      var q = (audioSearchEl ? audioSearchEl.value : '').toLowerCase().trim();
      var st = audioStatusEl ? audioStatusEl.value : 'all';
      var fl = audioFolderEl ? audioFolderEl.value : 'all';
      muxModal.querySelectorAll('.bpm-audio-item').forEach(function(item) {
        var title = (item.getAttribute('data-title') || '').toLowerCase();
        var itemSt = item.getAttribute('data-status') || 'uploaded';
        var itemFl = item.getAttribute('data-folder') || 'unfiled';
        var matchQ = !q || title.includes(q);
        var matchSt = st === 'all' || itemSt === st || (st === 'ready' && itemSt === 'uploaded');
        var matchFl = fl === 'all' || String(itemFl) === String(fl);
        item.style.display = (matchQ && matchSt && matchFl) ? '' : 'none';
      });
    }

    if (videoSearchEl) videoSearchEl.addEventListener('input', filterVideoList);
    if (videoStatusEl) videoStatusEl.addEventListener('change', filterVideoList);
    if (videoFolderEl) videoFolderEl.addEventListener('change', filterVideoList);

    if (audioSearchEl) audioSearchEl.addEventListener('input', filterAudioList);
    if (audioStatusEl) audioStatusEl.addEventListener('change', filterAudioList);
    if (audioFolderEl) audioFolderEl.addEventListener('change', filterAudioList);

    // Select All visible videos toggle
    if (btnSelectAllVideo) {
      btnSelectAllVideo.addEventListener('click', function() {
        var visibleItems = Array.from(muxModal.querySelectorAll('.bpm-video-item')).filter(function(el) {
          return el.style.display !== 'none';
        });
        var allChecked = visibleItems.length > 0 && visibleItems.every(function(el) {
          var cb = el.querySelector('.bpm-video-cb');
          return cb && cb.checked;
        });
        visibleItems.forEach(function(el) {
          var cb = el.querySelector('.bpm-video-cb');
          if (!cb) return;
          var id = Number(cb.value);
          var title = cb.getAttribute('data-title') || ('Video #' + id);
          if (allChecked) {
            selectedVideos = selectedVideos.filter(function(v) { return Number(v.id) !== id; });
          } else {
            if (!selectedVideos.some(function(v) { return Number(v.id) === id; })) {
              selectedVideos.push({ id: id, title: title });
            }
          }
        });
        syncMuxingState();
      });
    }

    // Select All visible audios toggle
    if (btnSelectAllAudio) {
      btnSelectAllAudio.addEventListener('click', function() {
        var visibleItems = Array.from(muxModal.querySelectorAll('.bpm-audio-item')).filter(function(el) {
          return el.style.display !== 'none';
        });
        var allChecked = visibleItems.length > 0 && visibleItems.every(function(el) {
          var cb = el.querySelector('.bpm-audio-cb');
          return cb && cb.checked;
        });
        visibleItems.forEach(function(el) {
          var cb = el.querySelector('.bpm-audio-cb');
          if (!cb) return;
          var id = Number(cb.value);
          var title = cb.getAttribute('data-title') || ('Audio #' + id);
          if (allChecked) {
            selectedAudios = selectedAudios.filter(function(a) { return Number(a.id) !== id; });
          } else {
            if (!selectedAudios.some(function(a) { return Number(a.id) === id; })) {
              selectedAudios.push({ id: id, title: title });
            }
          }
        });
        syncMuxingState();
      });
    }

    function resetForCreate() {
      isEditingMuxing = false;
      muxForm.action = '/playlists';
      if (modalTitleEl) modalTitleEl.textContent = 'Buat Playlist Muxing';
      if (submitBtnEl) submitBtnEl.textContent = 'BUAT PLAYLIST';
      if (nameInputEl) nameInputEl.value = '';
      setMuxMode('loop');
      if (videoSearchEl) videoSearchEl.value = '';
      if (videoStatusEl) videoStatusEl.value = 'all';
      if (videoFolderEl) videoFolderEl.value = 'all';
      if (audioSearchEl) audioSearchEl.value = '';
      if (audioStatusEl) audioStatusEl.value = 'all';
      if (audioFolderEl) audioFolderEl.value = 'all';
      selectedVideos = [];
      selectedAudios = [];
      filterVideoList();
      filterAudioList();
      syncMuxingState();
    }

    // Reset when clicking + BUAT MUXING
    document.querySelectorAll('[data-open-modal="new-playlist-muxing"]').forEach(function(btn) {
      btn.addEventListener('click', function() {
        resetForCreate();
      });
    });

    // Edit Muxing buttons
    document.querySelectorAll('[data-edit-muxing]').forEach(function(btn) {
      btn.addEventListener('click', function(e) {
        e.preventDefault();
        e.stopPropagation();
        var playlistId = btn.getAttribute('data-edit-muxing');
        if (!playlistId) return;

        fetch('/playlists/' + playlistId + '/state.json', {
          headers: { 'Accept': 'application/json' }
        })
          .then(function(res) {
            if (!res.ok) throw new Error('Gagal memuat data playlist muxing');
            return res.json();
          })
          .then(function(data) {
            isEditingMuxing = true;
            muxForm.action = '/playlists/' + playlistId + '/edit';
            if (modalTitleEl) modalTitleEl.textContent = 'Edit Playlist Muxing';
            if (submitBtnEl) submitBtnEl.textContent = 'SIMPAN PERUBAHAN';
            if (nameInputEl) nameInputEl.value = (data.playlist && data.playlist.name) ? data.playlist.name : '';

            var pLoop = data.playlist ? Number(data.playlist.loop_playlist) : 1;
            var pShuffle = data.playlist ? Number(data.playlist.shuffle) : 0;
            if (!pLoop) setMuxMode('once');
            else if (pShuffle) setMuxMode('shuffle');
            else setMuxMode('loop');

            if (videoSearchEl) videoSearchEl.value = '';
            if (videoStatusEl) videoStatusEl.value = 'all';
            if (videoFolderEl) videoFolderEl.value = 'all';
            if (audioSearchEl) audioSearchEl.value = '';
            if (audioStatusEl) audioStatusEl.value = 'all';
            if (audioFolderEl) audioFolderEl.value = 'all';
            filterVideoList();
            filterAudioList();

            var vIds = Array.isArray(data.itemIds) ? data.itemIds : [];
            var aIds = Array.isArray(data.audioIds) ? data.audioIds : [];

            selectedVideos = vIds.map(function(id) {
              return { id: Number(id), title: getVideoTitleById(id) };
            });
            selectedAudios = aIds.map(function(id) {
              return { id: Number(id), title: getAudioTitleById(id) };
            });

            syncMuxingState();
            if (typeof muxModal.showModal === 'function') {
              muxModal.showModal();
            }
          })
          .catch(function(err) {
            if (window.Swal) {
              Swal.fire({
                icon: 'error',
                title: 'Gagal Memuat Playlist',
                text: err.message || 'Terjadi kesalahan saat memuat data playlist.',
                background: '#162032',
                color: '#ffffff',
                confirmButtonColor: '#ef4444'
              });
            } else {
              alert(err.message || 'Gagal memuat data playlist');
            }
          });
      });
    });

    // Validate before submit
    muxForm.addEventListener('submit', function(e) {
      syncMuxingState();
      var nameVal = (nameInputEl ? nameInputEl.value : '').trim();
      if (!nameVal) {
        e.preventDefault();
        if (window.Swal) {
          Swal.fire({
            icon: 'warning',
            title: 'Nama Playlist Kosong',
            text: 'Masukkan nama untuk Playlist Muxing terlebih dahulu.',
            background: '#162032',
            color: '#ffffff',
            confirmButtonColor: '#ec4899'
          });
        } else {
          alert('Masukkan nama untuk Playlist Muxing terlebih dahulu.');
        }
        return;
      }
      if (selectedVideos.length === 0 || selectedAudios.length === 0) {
        e.preventDefault();
        var msg = selectedVideos.length === 0 && selectedAudios.length === 0
          ? 'Pilih minimal 1 video visual dan 1 track audio.'
          : (selectedVideos.length === 0 ? 'Pilih minimal 1 video untuk visual loop.' : 'Pilih minimal 1 track audio untuk urutan pemutaran.');
        if (window.Swal) {
          Swal.fire({
            icon: 'warning',
            title: 'Pilihan Belum Lengkap',
            text: msg,
            background: '#162032',
            color: '#ffffff',
            confirmButtonColor: '#ec4899'
          });
        } else {
          alert(msg);
        }
      }
    });

    syncMuxingState();
  })();

