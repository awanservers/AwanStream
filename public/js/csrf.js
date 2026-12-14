// Attach the CSRF token to every same-origin fetch/XHR and multipart
// form submit. Urlencoded forms already carry the hidden _csrf field
// rendered by the server; multipart bodies are not parsed before the
// CSRF middleware runs, so those forms get the token as a query param.
(function () {
  var meta = document.querySelector('meta[name="csrf-token"]');
  var token = meta ? meta.getAttribute('content') : '';
  if (!token) return;

  var origFetch = window.fetch;
  window.fetch = function (input, init) {
    init = init || {};
    var method = (init.method || (input && input.method) || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
      var headers = new Headers(init.headers || (input && input.headers) || {});
      if (!headers.has('x-csrf-token')) headers.set('x-csrf-token', token);
      init.headers = headers;
    }
    return origFetch.call(this, input, init);
  };

  var origOpen = XMLHttpRequest.prototype.open;
  var origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url) {
    this._csrfMethod = String(method || 'GET').toUpperCase();
    return origOpen.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function () {
    if (this._csrfMethod && this._csrfMethod !== 'GET' && this._csrfMethod !== 'HEAD') {
      try { this.setRequestHeader('x-csrf-token', token); } catch (e) { /* already sent */ }
    }
    return origSend.apply(this, arguments);
  };

  document.addEventListener('submit', function (ev) {
    var form = ev.target;
    if (!form || form.tagName !== 'FORM') return;
    if ((form.method || 'get').toLowerCase() !== 'post') return;
    if ((form.enctype || '').indexOf('multipart') === -1) return;
    var action = form.getAttribute('action') || window.location.pathname;
    if (action.indexOf('_csrf=') !== -1) return;
    form.setAttribute('action', action + (action.indexOf('?') === -1 ? '?' : '&') + '_csrf=' + encodeURIComponent(token));
  }, true);
})();
