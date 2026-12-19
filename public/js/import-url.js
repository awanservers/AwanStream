// URL import (video/audio/image): submit as a background job, poll
// progress inside the modal, offer cancel. Without JS the form still
// posts normally and the server redirects with a "started" notice.
(function () {
  function fmtBytes(n) {
    if (!n || n <= 0) return '0 B';
    var units = ['B', 'KB', 'MB', 'GB'];
    var i = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
    return (n / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1) + ' ' + units[i];
  }

  document.querySelectorAll('form[data-import-form]').forEach(function (form) {
    var submitBtn = form.querySelector('button[type="submit"]');
    var status = document.createElement('div');
    status.className = 'small muted';
    status.style.cssText = 'display:none;margin-top:0.75rem;line-height:1.5;';
    var barWrap = document.createElement('div');
    barWrap.style.cssText = 'display:none;height:8px;border-radius:4px;background:rgba(255,255,255,0.12);margin-top:0.5rem;overflow:hidden;';
    var bar = document.createElement('div');
    bar.style.cssText = 'height:100%;width:0%;background:#0d9488;transition:width 0.3s;';
    barWrap.appendChild(bar);
    var cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'btn btn-sm';
    cancelBtn.textContent = 'Batalkan import';
    cancelBtn.style.cssText = 'display:none;margin-top:0.6rem;';
    form.appendChild(status);
    form.appendChild(barWrap);
    form.appendChild(cancelBtn);

    var pollTimer = null;
    var cancelUrl = null;
    var running = false;
    var dlg = form.closest ? form.closest('dialog') : null;
    // Cancel clicked before the server answered with a jobId (the
    // start request itself can take a while): remember the intent and
    // fire it the moment the job exists, instead of silently doing
    // nothing while the button looks responsive.
    var pendingCancel = false;

    function setRunning(isRunning) {
      running = isRunning;
      if (submitBtn) submitBtn.disabled = isRunning;
      cancelBtn.style.display = isRunning ? 'inline-block' : 'none';
      barWrap.style.display = isRunning ? 'block' : 'none';
      status.style.display = 'block';
    }
    // While an import runs, the modal must not close (X button,
    // backdrop, ESC): closing hides progress + the cancel button while
    // the job keeps downloading server-side. Capture phase +
    // stopPropagation so the global modal controller (document-level
    // click/cancel listeners) never sees the close attempt.
    if (dlg) {
      dlg.addEventListener('cancel', function (e) {
        if (!running) return;
        e.preventDefault();
        e.stopPropagation();
      });
      dlg.addEventListener('click', function (e) {
        if (!running) return;
        var closeBtn = e.target && e.target.closest
          ? e.target.closest('[data-close-modal]') : null;
        if (closeBtn || e.target === dlg) {
          e.preventDefault();
          e.stopPropagation();
        }
      }, true);
    }
    function stopPolling() {
      if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    }
    function fail(message) {
      stopPolling();
      setRunning(false);
      status.textContent = message;
    }

    function sendCancel() {
      fetch(cancelUrl, { method: 'POST', headers: { Accept: 'application/json' } })
        .then(function (r) {
          return r.json().catch(function () { return {}; }).then(function (j) {
            if (!r.ok || j.ok === false) throw new Error('cancel ditolak');
          });
        })
        .catch(function () {
          // A failed cancel must not leave a dead disabled button and
          // a forever "Membatalkan…" while the import keeps running:
          // re-enable so the user can retry. If the job actually
          // finished in the meantime, the next poll settles the UI.
          if (!running) return;
          pendingCancel = false;
          cancelBtn.disabled = false;
          status.textContent = 'Pembatalan gagal terkirim. Klik Batalkan import untuk mencoba lagi.';
        });
    }
    cancelBtn.addEventListener('click', function () {
      cancelBtn.disabled = true;
      status.textContent = 'Membatalkan…';
      if (!cancelUrl) { pendingCancel = true; return; }
      sendCancel();
    });

    form.addEventListener('submit', function (e) {
      e.preventDefault();
      stopPolling();
      // Never reuse the previous import's cancel URL.
      cancelUrl = null;
      pendingCancel = false;
      cancelBtn.disabled = false;
      setRunning(true);
      bar.style.width = '0%';
      status.textContent = 'Memulai import…';

      var body = new URLSearchParams(new FormData(form));
      fetch(form.action, {
        method: 'POST',
        headers: { Accept: 'application/json' },
        body: body,
      }).then(function (r) {
        return r.json().catch(function () { return {}; }).then(function (j) {
          if (!r.ok || !j.ok) throw new Error(j.error || ('HTTP ' + r.status));
          return j;
        });
      }).then(function (j) {
        cancelUrl = j.cancelUrl;
        if (pendingCancel) {
          pendingCancel = false;
          sendCancel();
        } else {
          status.textContent = 'Mengunduh ke server…';
        }
        pollTimer = setInterval(function () {
          fetch(j.progressUrl, { headers: { Accept: 'application/json' }, cache: 'no-store' })
            .then(function (r) { return r.json(); })
            .then(function (p) {
              if (p.status === 'downloading') {
                if (p.percent != null) bar.style.width = p.percent + '%';
                status.textContent = 'Mengunduh ke server… ' +
                  (p.percent != null ? p.percent + '% · ' : '') +
                  fmtBytes(p.downloaded) +
                  (p.total > 0 ? ' / ' + fmtBytes(p.total) : '');
              } else if (p.status === 'done') {
                stopPolling();
                bar.style.width = '100%';
                status.textContent = 'Selesai, memuat ulang daftar…';
                window.location.reload();
              } else if (p.status === 'unverified') {
                stopPolling();
                bar.style.width = '100%';
                status.textContent = 'Selesai diunduh, menunggu verifikasi (probe ulang otomatis)…';
                window.location.reload();
              } else if (p.status === 'cancelled') {
                fail('Import dibatalkan. File parsial sudah dihapus.');
              } else if (p.status === 'error') {
                fail('Import gagal: ' + (p.error || 'tidak diketahui'));
              } else {
                fail('Status import tidak diketahui. Muat ulang halaman untuk mengecek daftar.');
              }
            })
            .catch(function () { /* transient poll failure: keep trying */ });
        }, 1000);
      }).catch(function (err) {
        fail('Import gagal: ' + err.message);
      });
    });
  });
})();
