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
    var hiddenContainer = document.getElementById('bpm-hidden-inputs');

    var videoCountEl = document.getElementById('bpm-video-count');
    var videoSearchEl = document.getElementById('bpm-video-search');
    var audioCountEl = document.getElementById('bpm-audio-count');
    var audioSearchEl = document.getElementById('bpm-audio-search');
    var videoFolderEl = document.getElementById('bpm-video-folder');
    var audioFolderEl = document.getElementById('bpm-audio-folder');
    var videoEmptyEl = document.getElementById('bpm-video-empty');
    var audioEmptyEl = document.getElementById('bpm-audio-empty');
    var videoOrderEl = document.getElementById('bpm-video-order');
    var audioOrderEl = document.getElementById('bpm-audio-order');
    var videoOrderEmptyEl = document.getElementById('bpm-video-order-empty');
    var audioOrderEmptyEl = document.getElementById('bpm-audio-order-empty');
    var videoSelectAllEl = document.getElementById('bpm-video-select-all');
    var audioSelectAllEl = document.getElementById('bpm-audio-select-all');

    var selectedVideos = []; // [{ id: number, title: string }]
    var selectedAudios = []; // [{ id: number, title: string }]
    var isEditingMuxing = false;

    function getVideoTitleById(id) {
      var cb = muxModal.querySelector('.bpm-video-cb[value="' + id + '"]');
      return cb ? (cb.getAttribute('data-title') || ('Video #' + id)) : ('Video #' + id);
    }

    function getAudioTitleById(id) {
      var cb = muxModal.querySelector('.bpm-audio-cb[value="' + id + '"]');
      return cb ? (cb.getAttribute('data-title') || ('Audio #' + id)) : ('Audio #' + id);
    }

    // Panel urutan di bawah tiap kolom: nomor, judul, naik/turun/hapus.
    function renderOrder(listEl, emptyEl, selected, kind) {
      if (!listEl) return;
      listEl.innerHTML = '';
      selected.forEach(function(item, i) {
        var li = document.createElement('li');
        li.className = 'mux-order-row';
        var num = document.createElement('span');
        num.className = 'mux-order-num';
        num.textContent = String(i + 1);
        var name = document.createElement('span');
        name.className = 'mux-order-name';
        name.textContent = item.title;
        name.title = item.title;
        li.appendChild(num);
        li.appendChild(name);
        [['-1', 'Naikkan urutan ', 'M18 15l-6-6-6 6'], ['1', 'Turunkan urutan ', 'M6 9l6 6 6-6'], ['0', 'Hapus dari urutan ', 'M18 6L6 18M6 6l12 12']].forEach(function(spec) {
          var btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'mux-move-btn';
          btn.setAttribute('data-order-action', spec[0]);
          btn.setAttribute('data-order-kind', kind);
          btn.setAttribute('data-order-id', String(item.id));
          btn.setAttribute('aria-label', spec[1] + item.title);
          btn.title = spec[0] === '0' ? 'Hapus' : (spec[0] === '-1' ? 'Naik' : 'Turun');
          btn.disabled = (spec[0] === '-1' && i === 0) || (spec[0] === '1' && i === selected.length - 1);
          btn.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="' + spec[2] + '"/></svg>';
          li.appendChild(btn);
        });
        listEl.appendChild(li);
      });
      if (emptyEl) emptyEl.hidden = selected.length !== 0;
    }

    function syncSelectAll(el, itemSelector, cbSelector) {
      if (!el) return;
      var visible = 0, checkedVisible = 0;
      muxModal.querySelectorAll(itemSelector).forEach(function(item) {
        if (item.style.display === 'none') return;
        visible++;
        var cb = item.querySelector(cbSelector);
        if (cb && cb.checked) checkedVisible++;
      });
      el.checked = visible > 0 && checkedVisible === visible;
      el.indeterminate = checkedVisible > 0 && checkedVisible < visible;
      el.disabled = visible === 0;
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
      });

      muxModal.querySelectorAll('.bpm-audio-item').forEach(function(label) {
        var cb = label.querySelector('.bpm-audio-cb');
        if (!cb) return;
        var id = Number(cb.value);
        var orderNum = audioIndexMap.get(id);
        var checked = !!orderNum;
        cb.checked = checked;
        label.classList.toggle('active', checked);
      });

      if (videoCountEl) videoCountEl.textContent = selectedVideos.length + ' dipilih';
      if (audioCountEl) audioCountEl.textContent = selectedAudios.length + ' dipilih';
      renderOrder(videoOrderEl, videoOrderEmptyEl, selectedVideos, 'video');
      renderOrder(audioOrderEl, audioOrderEmptyEl, selectedAudios, 'audio');
      syncSelectAll(videoSelectAllEl, '.bpm-video-item', '.bpm-video-cb');
      syncSelectAll(audioSelectAllEl, '.bpm-audio-item', '.bpm-audio-cb');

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

    // Pencarian + filter folder per bagian. Hanya menyembunyikan baris;
    // centang dan urutan terpilih (selectedVideos/selectedAudios) tidak
    // disentuh, jadi pilihan tetap utuh saat filter berubah.
    function filterList(searchEl, folderEl, emptyEl, itemSelector) {
      var q = (searchEl ? searchEl.value : '').toLowerCase().trim();
      var folder = folderEl ? folderEl.value : '';
      var visible = 0;
      muxModal.querySelectorAll(itemSelector).forEach(function(item) {
        var title = (item.getAttribute('data-title') || '').toLowerCase();
        var matchTitle = !q || title.includes(q);
        var matchFolder = !folder || item.getAttribute('data-folder-id') === folder;
        var show = matchTitle && matchFolder;
        item.style.display = show ? '' : 'none';
        if (show) visible++;
      });
      if (emptyEl) emptyEl.hidden = visible !== 0;
    }
    function filterVideoList() { filterList(videoSearchEl, videoFolderEl, videoEmptyEl, '.bpm-video-item'); syncSelectAll(videoSelectAllEl, '.bpm-video-item', '.bpm-video-cb'); }
    function filterAudioList() { filterList(audioSearchEl, audioFolderEl, audioEmptyEl, '.bpm-audio-item'); syncSelectAll(audioSelectAllEl, '.bpm-audio-item', '.bpm-audio-cb'); }
    if (videoSearchEl) videoSearchEl.addEventListener('input', filterVideoList);
    if (audioSearchEl) audioSearchEl.addEventListener('input', filterAudioList);
    if (videoFolderEl) videoFolderEl.addEventListener('change', filterVideoList);
    if (audioFolderEl) audioFolderEl.addEventListener('change', filterAudioList);

    // Naik/turun/hapus di panel urutan.
    muxModal.addEventListener('click', function(e) {
      var btn = e.target.closest('[data-order-action]');
      if (!btn) return;
      e.preventDefault();
      var kind = btn.getAttribute('data-order-kind');
      var id = Number(btn.getAttribute('data-order-id'));
      var dir = Number(btn.getAttribute('data-order-action'));
      var selected = kind === 'video' ? selectedVideos : selectedAudios;
      var idx = selected.findIndex(function(x) { return Number(x.id) === id; });
      if (idx < 0) return;
      if (dir === 0) {
        selected.splice(idx, 1);
      } else {
        var target = idx + dir;
        if (target < 0 || target >= selected.length) return;
        var tmp = selected[target];
        selected[target] = selected[idx];
        selected[idx] = tmp;
      }
      syncMuxingState();
    });

    // Pilih semua: hanya baris yang sedang terlihat (hasil filter).
    function bindSelectAll(el, itemSelector, cbSelector, isVideo) {
      if (!el) return;
      el.addEventListener('change', function() {
        muxModal.querySelectorAll(itemSelector).forEach(function(item) {
          if (item.style.display === 'none') return;
          var cb = item.querySelector(cbSelector);
          if (!cb) return;
          var id = Number(cb.value);
          var selected = isVideo ? selectedVideos : selectedAudios;
          if (el.checked) {
            if (!selected.some(function(x) { return Number(x.id) === id; })) {
              selected.push({ id: id, title: cb.getAttribute('data-title') || ('#' + id) });
            }
          } else if (isVideo) {
            selectedVideos = selectedVideos.filter(function(x) { return Number(x.id) !== id; });
          } else {
            selectedAudios = selectedAudios.filter(function(x) { return Number(x.id) !== id; });
          }
        });
        syncMuxingState();
      });
    }
    bindSelectAll(videoSelectAllEl, '.bpm-video-item', '.bpm-video-cb', true);
    bindSelectAll(audioSelectAllEl, '.bpm-audio-item', '.bpm-audio-cb', false);

    function resetForCreate() {
      isEditingMuxing = false;
      muxForm.action = '/playlists';
      if (modalTitleEl) modalTitleEl.textContent = 'Buat Playlist Muxing';
      if (submitBtnEl) submitBtnEl.textContent = 'Buat Playlist';
      if (nameInputEl) nameInputEl.value = '';
      if (videoSearchEl) videoSearchEl.value = '';
      if (audioSearchEl) audioSearchEl.value = '';
      if (videoFolderEl) videoFolderEl.value = '';
      if (audioFolderEl) audioFolderEl.value = '';
      selectedVideos = [];
      selectedAudios = [];
      filterVideoList();
      filterAudioList();
      syncMuxingState();
    }

    // Reset saat tombol Buat Muxing diklik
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
            if (submitBtnEl) submitBtnEl.textContent = 'Simpan Perubahan';
            if (nameInputEl) nameInputEl.value = (data.playlist && data.playlist.name) ? data.playlist.name : '';


            if (videoSearchEl) videoSearchEl.value = '';
            if (audioSearchEl) audioSearchEl.value = '';
            if (videoFolderEl) videoFolderEl.value = '';
            if (audioFolderEl) audioFolderEl.value = '';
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
            confirmButtonColor: '#0d9488'
          });
        } else {
          alert('Masukkan nama untuk Playlist Muxing terlebih dahulu.');
        }
        return;
      }
      if (selectedVideos.length === 0 || selectedAudios.length === 0) {
        e.preventDefault();
        var msg = selectedVideos.length === 0 && selectedAudios.length === 0
          ? 'Pilih minimal 1 video dan 1 audio.'
          : (selectedVideos.length === 0 ? 'Pilih minimal 1 video.' : 'Pilih minimal 1 audio untuk urutan pemutaran.');
        if (window.Swal) {
          Swal.fire({
            icon: 'warning',
            title: 'Pilihan Belum Lengkap',
            text: msg,
            background: '#162032',
            color: '#ffffff',
            confirmButtonColor: '#0d9488'
          });
        } else {
          alert(msg);
        }
      }
    });

    syncMuxingState();
  })();

