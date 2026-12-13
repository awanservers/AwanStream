/* AwanStream alert — pengganti lokal SweetAlert2 (tanpa CDN).
 * Kompatibel subset yang dipakai app: Swal.fire(title, text, icon) dan
 * Swal.fire({title, text|html, icon, showCancelButton, confirmButtonText,
 * cancelButtonText, confirmButtonColor, timer, showConfirmButton,
 * allowOutsideClick, focusCancel, reverseButtons, toast, position, didOpen})
 * -> Promise<{isConfirmed, isDismissed}>, plus Swal.showLoading()/close().
 * html dipercaya apa adanya (pemanggil wajib escape data user, seperti dulu);
 * title/text selalu di-escape. */
(function () {
  'use strict';
  var ICONS = {
    success: ['✓', '#22c55e'],
    error: ['×', '#ef4444'],
    warning: ['!', '#f59e0b'],
    info: ['i', '#38bdf8'],
    question: ['?', '#38bdf8']
  };
  var styleInjected = false;
  function injectStyle() {
    if (styleInjected) return;
    styleInjected = true;
    var s = document.createElement('style');
    s.textContent =
      '.aw-alert-backdrop{position:fixed;inset:0;background:rgba(2,6,17,.62);z-index:9990;display:flex;align-items:center;justify-content:center;padding:16px}' +
      '.aw-alert{background:#161b2c;color:#f0f3f8;border:1px solid rgba(148,163,184,.25);border-radius:14px;max-width:420px;width:100%;padding:26px 24px 20px;text-align:center;box-shadow:0 24px 60px rgba(0,0,0,.5);font-family:inherit}' +
      '.aw-alert-icon{width:58px;height:58px;margin:0 auto 14px;border-radius:50%;border:3px solid;display:flex;align-items:center;justify-content:center;font-size:30px;font-weight:700;line-height:1}' +
      '.aw-alert-title{font-size:1.15rem;font-weight:700;margin:0 0 8px;color:#fff}' +
      '.aw-alert-body{font-size:.92rem;color:#cbd5e1;line-height:1.55;word-break:break-word}' +
      '.aw-alert-actions{display:flex;gap:10px;justify-content:center;margin-top:20px;flex-wrap:wrap}' +
      '.aw-alert-btn{border:0;border-radius:9px;padding:10px 22px;font-size:.92rem;font-weight:600;cursor:pointer;color:#fff;background:#0ea5e9}' +
      '.aw-alert-btn:hover{filter:brightness(1.12)}' +
      '.aw-alert-btn-cancel{background:#2d394b}' +
      '.aw-alert-spinner{width:44px;height:44px;margin:6px auto 14px;border-radius:50%;border:4px solid rgba(148,163,184,.3);border-top-color:#38bdf8;animation:aw-spin .8s linear infinite}' +
      '@keyframes aw-spin{to{transform:rotate(360deg)}}' +
      '.aw-toast-wrap{position:fixed;top:16px;right:16px;z-index:9991;display:flex;flex-direction:column;gap:8px}' +
      '.aw-toast{background:#161b2c;color:#f0f3f8;border:1px solid rgba(148,163,184,.3);border-left:4px solid #38bdf8;border-radius:10px;padding:12px 16px;font-size:.9rem;box-shadow:0 12px 32px rgba(0,0,0,.45);max-width:340px}';
    document.head.appendChild(s);
  }
  function esc(v) {
    return String(v == null ? '' : v)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  var current = null; // {backdrop, resolve, timerId}
  function close(result) {
    if (!current) return;
    var c = current;
    current = null;
    if (c.timerId) clearTimeout(c.timerId);
    if (c.backdrop && c.backdrop.parentNode) c.backdrop.parentNode.removeChild(c.backdrop);
    document.removeEventListener('keydown', c.onKey, true);
    c.resolve(result || { isConfirmed: false, isDismissed: true });
  }
  function fire(a, b, c) {
    injectStyle();
    var opts = (a && typeof a === 'object') ? a : { title: a, text: b, icon: c };
    if (opts.toast) {
      var wrap = document.querySelector('.aw-toast-wrap');
      if (!wrap) { wrap = document.createElement('div'); wrap.className = 'aw-toast-wrap'; document.body.appendChild(wrap); }
      var t = document.createElement('div');
      t.className = 'aw-toast';
      var ic = ICONS[opts.icon];
      if (ic) t.style.borderLeftColor = ic[1];
      t.innerHTML = '<strong>' + esc(opts.title || '') + '</strong>' +
        (opts.text ? '<div>' + esc(opts.text) + '</div>' : '') + (opts.html || '');
      wrap.appendChild(t);
      return new Promise(function (resolve) {
        setTimeout(function () {
          if (t.parentNode) t.parentNode.removeChild(t);
          resolve({ isConfirmed: false, isDismissed: true, dismiss: 'timer' });
        }, opts.timer || 2500);
      });
    }
    close({ isConfirmed: false, isDismissed: true, dismiss: 'replaced' });
    return new Promise(function (resolve) {
      var backdrop = document.createElement('div');
      backdrop.className = 'aw-alert-backdrop';
      var icon = ICONS[opts.icon];
      var showConfirm = opts.showConfirmButton !== false;
      var confirmText = opts.confirmButtonText || 'OK';
      var cancelText = opts.cancelButtonText || 'Batal';
      var confirmBtn = showConfirm
        ? '<button type="button" class="aw-alert-btn aw-alert-confirm"' +
          (opts.confirmButtonColor ? ' style="background:' + esc(opts.confirmButtonColor) + '"' : '') +
          '>' + esc(confirmText) + '</button>' : '';
      var cancelBtn = opts.showCancelButton
        ? '<button type="button" class="aw-alert-btn aw-alert-btn-cancel aw-alert-cancel">' + esc(cancelText) + '</button>' : '';
      var actions = opts.reverseButtons ? cancelBtn + confirmBtn : confirmBtn + cancelBtn;
      backdrop.innerHTML =
        '<div class="aw-alert" role="alertdialog" aria-modal="true">' +
          '<div class="aw-alert-loading" style="display:none"><div class="aw-alert-spinner"></div></div>' +
          (icon ? '<div class="aw-alert-icon" style="color:' + icon[1] + ';border-color:' + icon[1] + '">' + icon[0] + '</div>' : '') +
          (opts.title ? '<div class="aw-alert-title">' + esc(opts.title) + '</div>' : '') +
          '<div class="aw-alert-body">' + (opts.html || esc(opts.text || '')) + '</div>' +
          (actions ? '<div class="aw-alert-actions">' + actions + '</div>' : '') +
        '</div>';
      document.body.appendChild(backdrop);
      var entry = { backdrop: backdrop, resolve: resolve, timerId: null, onKey: null };
      entry.onKey = function (e) {
        if (e.key === 'Escape' && opts.allowEscapeKey !== false && opts.allowOutsideClick !== false) {
          close({ isConfirmed: false, isDismissed: true, dismiss: 'esc' });
        } else if (e.key === 'Enter' && showConfirm && !opts.showCancelButton) {
          close({ isConfirmed: true, isDismissed: false });
        }
      };
      document.addEventListener('keydown', entry.onKey, true);
      current = entry;
      var cBtn = backdrop.querySelector('.aw-alert-confirm');
      var xBtn = backdrop.querySelector('.aw-alert-cancel');
      if (cBtn) cBtn.addEventListener('click', function () { close({ isConfirmed: true, isDismissed: false }); });
      if (xBtn) xBtn.addEventListener('click', function () { close({ isConfirmed: false, isDismissed: true, dismiss: 'cancel' }); });
      backdrop.addEventListener('mousedown', function (e) {
        if (e.target === backdrop && opts.allowOutsideClick !== false) {
          close({ isConfirmed: false, isDismissed: true, dismiss: 'backdrop' });
        }
      });
      var focusEl = (opts.focusCancel && xBtn) ? xBtn : cBtn;
      if (focusEl) setTimeout(function () { focusEl.focus(); }, 30);
      if (opts.timer) {
        entry.timerId = setTimeout(function () {
          close({ isConfirmed: false, isDismissed: true, dismiss: 'timer' });
        }, opts.timer);
      }
      if (typeof opts.didOpen === 'function') {
        try { opts.didOpen(backdrop.querySelector('.aw-alert')); } catch (e) { /* abaikan */ }
      }
    });
  }
  window.Swal = {
    fire: fire,
    showLoading: function () {
      if (!current) return;
      var l = current.backdrop.querySelector('.aw-alert-loading');
      if (l) l.style.display = 'block';
      var icon = current.backdrop.querySelector('.aw-alert-icon');
      if (icon) icon.style.display = 'none';
    },
    close: function () { close({ isConfirmed: false, isDismissed: true, dismiss: 'close' }); },
    isVisible: function () { return !!current; }
  };
})();
