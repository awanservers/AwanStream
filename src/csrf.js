'use strict';
// CSRF protection: synchronizer token per session.
// sameSite=lax alone does not stop a cross-site form POST in every
// browser/flow, so every state-changing request must carry the token
// either as the `_csrf` body field (urlencoded forms), the `_csrf`
// query parameter (multipart forms, whose body is not parsed yet when
// this middleware runs), or the `x-csrf-token` header (fetch/XHR,
// added globally by public/js/csrf.js).
const crypto = require('crypto');

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function ensureToken(req) {
  if (!req.session) return '';
  if (!req.session.csrfToken) {
    req.session.csrfToken = crypto.randomBytes(32).toString('hex');
  }
  return req.session.csrfToken;
}

function tokensMatch(expected, given) {
  if (!expected || !given || typeof given !== 'string') return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function csrfProtection(req, res, next) {
  const token = ensureToken(req);
  res.locals.csrfToken = token;
  res.locals.csrfField = `<input type="hidden" name="_csrf" value="${token}">`;
  if (SAFE_METHODS.has(req.method)) return next();
  const given =
    req.headers['x-csrf-token'] ||
    (req.body && req.body._csrf) ||
    req.query._csrf;
  if (tokensMatch(token, given)) return next();
  // Reject without leaking anything; JSON for API-ish callers, plain
  // text page for form posts (the browser lands here only on a forged
  // or stale-tab submit — reloading the form gets a fresh token).
  if (req.accepts('json') && !req.accepts('html')) {
    return res.status(403).json({ error: 'Token keamanan tidak valid. Muat ulang halaman lalu coba lagi.' });
  }
  return res.status(403).type('text/plain').send(
    '403 — Token keamanan tidak valid atau kedaluwarsa. Muat ulang halaman lalu coba lagi.'
  );
}

module.exports = { csrfProtection, ensureToken };
