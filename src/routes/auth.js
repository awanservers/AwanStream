const express = require('express');
const bcrypt = require('bcryptjs');
const { db } = require('../db');
const { hasAnyUser, sessionUser } = require('../auth');
const rateLimit = require('../rateLimit');
const { audit } = require('../audit');
const { validatePostedFields } = require('../postedFields');
const { verifyPassword } = require('../passwords');

const router = express.Router();

// Rate limiters: protect login + setup from brute-force.
// 5 failures per IP within 15 min → 15 min lockout.
const loginLimiter = rateLimit.middleware('login');
const setupLimiter = rateLimit.middleware('setup');

// --- First-run setup ---------------------------------------------------------
// Kalau belum ada user sama sekali, tampilkan form signup. Setelah user pertama
// dibuat, route ini otomatis redirect ke /login.

router.get('/setup', (req, res) => {
  if (hasAnyUser()) return res.redirect('/login');
  res.render('setup', { error: null, username: '' });
});

router.post('/setup', setupLimiter, (req, res) => {
  if (hasAnyUser()) return res.redirect('/login');

  const body = req.body || {};
  const username = typeof body.username === 'string' ? body.username.trim() : '';
  const password = typeof body.password === 'string' ? body.password : '';
  const confirm = typeof body.confirm === 'string' ? body.confirm : '';

  const renderErr = (msg) => {
    req.rateLimit && req.rateLimit.recordFailure();
    return res.status(400).render('setup', { error: msg, username });
  };
  // Shape only, no DB lookups: setup is unauthenticated, so a
  // filled video_id/folder_id/group id must get the identical
  // answer whether the row exists or not — the full validator
  // turned this form into an existence oracle. A junk field is
  // also not a password failure, so it never feeds the limiter.
  const postedSetup = validatePostedFields(db, body,
    { req, shapeOnly: true, folderType: null });
  if (postedSetup.error) {
    return res.status(400).render('setup', { error: postedSetup.error, username });
  }

  if (username.length < 3) return renderErr('Username minimal 3 karakter.');
  if (!/^[a-zA-Z0-9_.-]+$/.test(username)) {
    return renderErr('Username hanya boleh huruf, angka, _ . -');
  }
  if (password.length < 6) return renderErr('Password minimal 6 karakter.');
  if (password !== confirm) return renderErr('Konfirmasi password tidak cocok.');

  const hash = bcrypt.hashSync(password, 10);
  const info = db.prepare(
    'INSERT INTO users (username, password_hash) VALUES (?, ?)'
  ).run(username, hash);

  // Successful first-run setup — clear any failed attempts from the form.
  if (req.rateLimit) req.rateLimit.reset();
  // Regenerate the session id so a pre-planted cookie cannot be fixated.
  req.session.regenerate((err) => {
    if (err) return res.redirect('/login');
    req.session.userId = info.lastInsertRowid;
    req.session.username = username;
    req.session.sessionVersion = 0;
    res.redirect('/?notice=Admin+user+created');
  });
});

// --- Login / logout ----------------------------------------------------------

router.get('/login', (req, res) => {
  if (!hasAnyUser()) return res.redirect('/setup');
  if (sessionUser(req)) return res.redirect('/');
  res.render('login', { error: null });
});

router.post('/login', loginLimiter, (req, res) => {
  if (!hasAnyUser()) return res.redirect('/setup');
  const body = req.body || {};
  const username = typeof body.username === 'string' ? body.username : '';
  const password = typeof body.password === 'string' ? body.password : '';
  // Shape only, no DB lookups (see setup): wrong password + a
  // real video_id and wrong password + video_id=99999 must be
  // indistinguishable, and junk fields must not count as
  // password failures toward the lockout.
  const postedLogin = validatePostedFields(db, body,
    { req, shapeOnly: true, folderType: null });
  if (postedLogin.error) {
    return res.status(400).render('login', { error: postedLogin.error });
  }
  // Second bucket per username (higher threshold): rotating source IPs
  // must not give unlimited guesses at one account. 10 failures / 15 min.
  const userKey = 'user:' + username.trim().toLowerCase();
  const userStatus = rateLimit.check(userKey, 10);
  if (!userStatus.allowed) {
    const mins = Math.ceil(userStatus.retryAfterSec / 60);
    res.set('Retry-After', String(userStatus.retryAfterSec));
    return res.status(429).render('login', {
      error: `Terlalu banyak percobaan untuk akun ini. Coba lagi dalam ${mins} menit.`,
    });
  }
  // Username comparison is byte-exact (round 20): a legacy
  // username COLLATE NOCASE column would match a case-variant
  // account and check the password against the wrong row, and
  // duplicate usernames must not be guessed between.
  const userRows = db.prepare('SELECT * FROM users WHERE '
    + "typeof(username) = 'text' "
    + 'AND CAST(username AS BLOB) = CAST(? AS BLOB)')
    .all(username.trim());
  if (userRows.length > 1) {
    console.error('[auth] Login ditolak: username yang dimasukkan '
      + 'cocok dengan ' + userRows.length + ' baris users; '
      + 'perbaiki username duplikat itu manual.');
  }
  const user = userRows.length === 1 ? userRows[0] : null;
  // Always bcrypt work totalling at least one cost-10 compare
  // (dummy hash for a ghost username, incl. array/empty password;
  // see src/passwords.js for the accepted cost-11/12 imported-hash
  // timing tradeoff): short-circuiting on !user answered ghosts in
  // 2-3ms vs 84-110ms for a real user, a username-enumeration
  // timing oracle behind the identical 401.
  if (!verifyPassword(password, user ? user.password_hash : null)) {
    rateLimit.recordFailure(userKey, 10);
    const status = req.rateLimit ? req.rateLimit.recordFailure() : null;
    // Audit log: failed attempt with redacted username.
    const safeUser = username.slice(0, 32).replace(/[^\x20-\x7E]/g, '?');
    console.warn(
      `[auth] failed login from ${req.rateLimit ? req.rateLimit.key : '-'} ` +
      `user="${safeUser}"` +
      (status ? ` (${status.remaining} attempts remaining)` : '')
    );
    let msg = 'Invalid username or password.';
    if (status && status.locked) {
      const mins = Math.ceil(status.retryAfterSec / 60);
      msg = `Terlalu banyak percobaan. IP kamu di-lockout selama ${mins} menit.`;
      res.set('Retry-After', String(status.retryAfterSec));
      return res.status(429).render('login', { error: msg });
    }
    return res.status(401).render('login', { error: msg });
  }
  // Successful login — clear failure counters.
  if (req.rateLimit) req.rateLimit.reset();
  rateLimit.reset(userKey);
  // Track last login for the profile page (non-critical — best effort).
  try {
    const ip = req.rateLimit ? req.rateLimit.key
      : (req.ip || req.connection?.remoteAddress || '-').replace(/^::ffff:/, '');
    db.prepare(`UPDATE users
      SET last_login_at=CURRENT_TIMESTAMP, last_login_ip=?
      WHERE id=?`).run(ip, user.id);
  } catch (_) {}
  // Regenerate the session id so a pre-planted cookie cannot be fixated,
  // and remember the password version this session authenticated against.
  req.session.regenerate((err) => {
    if (err) return res.status(500).render('login', { error: 'Login gagal, coba lagi.' });
    req.session.userId = user.id;
    req.session.username = user.username;
    req.session.sessionVersion = user.session_version ?? 0;
    audit(req, 'login.success', user.username);
    res.redirect('/');
  });
});

router.post('/logout', (req, res) => {
  audit(req, 'logout');
  req.session.destroy(() => res.redirect('/login'));
});

module.exports = router;
