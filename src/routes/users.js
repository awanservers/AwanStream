// User management — list, add, delete, reset-password for other admins.
// All users have equal admin privileges (multi-admin model, no RBAC).
const express = require('express');
const bcrypt = require('bcryptjs');
const { db } = require('../db');
const { audit } = require('../audit');
const { guardNumericParams } = require('../inputUtils');
const { validatePostedFields } = require('../postedFields');
const { verifyPassword } = require('../passwords');

const router = express.Router();
// Path ids digit-only: /users/1e3/delete must not target user 1000.
guardNumericParams(router, ['id'], { back: '/users', label: 'User' });

function validateUsername(name) {
  if (!name || name.length < 3) return 'Username minimal 3 karakter.';
  if (name.length > 32) return 'Username maksimal 32 karakter.';
  if (!/^[a-zA-Z0-9_.-]+$/.test(name)) {
    return 'Username hanya boleh huruf, angka, _ . -';
  }
  return null;
}

router.get('/', (req, res) => {
  const users = db.prepare(
    'SELECT id, username, created_at FROM users ORDER BY created_at ASC'
  ).all();
  const totalUsers = users.length;
  res.render('users', {
    users,
    totalUsers,
    error: req.query.error || null,
    notice: req.query.notice || null,
  });
});

// --- Self-service routes — managed inline from the users table ---

// Edit own username.
router.post('/me', (req, res) => {
  const newUsername = (typeof req.body.username === 'string' ? req.body.username : '').trim();
  const back = (msg, isError = false) =>
    res.redirect('/users?' + (isError ? 'error=' : 'notice=') + encodeURIComponent(msg));
  const postedMe = validatePostedFields(db, req.body || {}, { req });
  if (postedMe.error) return back(postedMe.error, true);

  const err = validateUsername(newUsername);
  if (err) return back(err, true);

  const current = db.prepare('SELECT username FROM users WHERE id=?').get(req.session.userId);
  if (!current) return res.redirect('/logout');
  if (current.username === newUsername) return back('Tidak ada perubahan.');

  const taken = db.prepare(
    'SELECT 1 FROM users WHERE username=? AND id<>?'
  ).get(newUsername, req.session.userId);
  if (taken) return back('Username sudah dipakai user lain.', true);

  db.prepare('UPDATE users SET username=? WHERE id=?').run(newUsername, req.session.userId);
  req.session.username = newUsername; // keep sidebar in sync immediately
  return back('Username diperbarui.');
});

// Change own password (must verify current).
router.post('/me/password', (req, res) => {
  audit(req, 'user.change-own-password');
  const current = typeof req.body.current_password === 'string' ? req.body.current_password : '';
  const next = typeof req.body.new_password === 'string' ? req.body.new_password : '';
  const confirm = typeof req.body.confirm_password === 'string' ? req.body.confirm_password : '';

  const back = (msg, isError = false) =>
    res.redirect('/users?' + (isError ? 'error=' : 'notice=') + encodeURIComponent(msg));
  const postedPw = validatePostedFields(db, req.body || {}, { req });
  if (postedPw.error) return back(postedPw.error, true);

  if (!current || !next) return back('Isi semua field password.', true);
  if (next.length < 6)   return back('Password baru minimal 6 karakter.', true);
  if (next !== confirm)  return back('Konfirmasi password tidak cocok.', true);
  if (current === next)  return back('Password baru harus berbeda dari yang lama.', true);

  const user = db.prepare(
    'SELECT id, password_hash FROM users WHERE id=?'
  ).get(req.session.userId);
  if (!user) return res.redirect('/logout');

  if (!verifyPassword(current, user.password_hash)) {
    return back('Password sekarang salah.', true);
  }

  const hash = bcrypt.hashSync(next, 10);
  db.prepare(
    'UPDATE users SET password_hash=?, session_version=session_version+1 WHERE id=?'
  ).run(hash, user.id);
  // This session stays logged in; the user's other sessions are revoked.
  const fresh = db.prepare('SELECT session_version FROM users WHERE id=?').get(user.id);
  req.session.sessionVersion = fresh.session_version;
  return back('Password berhasil diubah. Sesi lain sudah dikeluarkan.');
});

// --- Admin actions on other users ---

// Create a new admin user.
router.post('/', (req, res) => {
  audit(req, 'user.create', req.body && req.body.username);
  const username = (typeof req.body.username === 'string' ? req.body.username : '').trim();
  const password = typeof req.body.password === 'string' ? req.body.password : '';
  const confirm  = typeof req.body.confirm_password === 'string' ? req.body.confirm_password : '';

  const back = (msg, isError = false) =>
    res.redirect('/users?' + (isError ? 'error=' : 'notice=') + encodeURIComponent(msg));
  const postedCreate = validatePostedFields(db, req.body || {}, { req });
  if (postedCreate.error) return back(postedCreate.error, true);

  const usernameErr = validateUsername(username);
  if (usernameErr) return back(usernameErr, true);
  if (password.length < 6) return back('Password minimal 6 karakter.', true);
  if (password !== confirm) return back('Konfirmasi password tidak cocok.', true);

  const taken = db.prepare('SELECT 1 FROM users WHERE username=?').get(username);
  if (taken) return back('Username sudah dipakai.', true);

  const hash = bcrypt.hashSync(password, 10);
  db.prepare('INSERT INTO users (username, password_hash) VALUES (?, ?)')
    .run(username, hash);
  return back(`User '${username}' dibuat.`);
});

// Reset another user's password. We require the acting user to confirm
// their OWN current password — same trust check as changing your own pw.
router.post('/:id/reset-password', (req, res) => {
  audit(req, 'user.reset-password', 'id=' + req.params.id);
  const targetId = Number(req.params.id);
  const newPassword = typeof req.body.new_password === 'string' ? req.body.new_password : '';
  const confirm     = typeof req.body.confirm_password === 'string' ? req.body.confirm_password : '';
  const myPassword  = typeof req.body.my_password === 'string' ? req.body.my_password : '';

  const back = (msg, isError = false) =>
    res.redirect('/users?' + (isError ? 'error=' : 'notice=') + encodeURIComponent(msg));
  const postedReset = validatePostedFields(db, req.body || {}, { req });
  if (postedReset.error) return back(postedReset.error, true);

  if (newPassword.length < 6) return back('Password baru minimal 6 karakter.', true);
  if (newPassword !== confirm) return back('Konfirmasi password tidak cocok.', true);
  if (!myPassword) return back('Konfirmasi password kamu sendiri.', true);

  const me = db.prepare('SELECT password_hash FROM users WHERE id=?').get(req.session.userId);
  if (!verifyPassword(myPassword, me ? me.password_hash : null)) {
    return back('Password kamu (untuk konfirmasi) salah.', true);
  }

  const target = db.prepare('SELECT id, username FROM users WHERE id=?').get(targetId);
  if (!target) return back('User tidak ditemukan.', true);

  const hash = bcrypt.hashSync(newPassword, 10);
  db.prepare(
    'UPDATE users SET password_hash=?, session_version=session_version+1 WHERE id=?'
  ).run(hash, targetId);
  if (targetId === req.session.userId) {
    const fresh = db.prepare('SELECT session_version FROM users WHERE id=?').get(targetId);
    req.session.sessionVersion = fresh.session_version;
  }
  return back(`Password '${target.username}' direset. Sesi user tersebut sudah dikeluarkan.`);
});

// Delete user. Cannot delete yourself or the last remaining user.
router.post('/:id/delete', (req, res) => {
  audit(req, 'user.delete', 'id=' + req.params.id);
  const targetId = Number(req.params.id);
  const myPassword = typeof req.body.my_password === 'string' ? req.body.my_password : '';

  const back = (msg, isError = false) =>
    res.redirect('/users?' + (isError ? 'error=' : 'notice=') + encodeURIComponent(msg));

  const postedDel = validatePostedFields(db, req.body || {}, { req });
  if (postedDel.error) return back(postedDel.error, true);
  if (targetId === req.session.userId) {
    return back('Tidak bisa hapus akun sendiri. Logout dulu kalau mau hapus, minta admin lain.', true);
  }

  const me = db.prepare('SELECT password_hash FROM users WHERE id=?').get(req.session.userId);
  if (!verifyPassword(myPassword, me ? me.password_hash : null)) {
    return back('Password kamu (untuk konfirmasi) salah.', true);
  }

  const target = db.prepare('SELECT id, username FROM users WHERE id=?').get(targetId);
  if (!target) return back('User tidak ditemukan.', true);

  // Defensive: never let the table go empty.
  const total = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  if (total <= 1) {
    return back('Minimal harus ada 1 admin tersisa.', true);
  }

  db.prepare('DELETE FROM users WHERE id=?').run(targetId);
  return back(`User '${target.username}' dihapus.`);
});

module.exports = router;
