const { db } = require('./db');
const { getNotifications } = require('./notifications');

function hasAnyUser() {
  const row = db.prepare('SELECT COUNT(*) AS n FROM users').get();
  return row.n > 0;
}

// Resolve the session to a live user row. Returns null when there is no
// session, the user was deleted, or the password changed since login
// (session_version bumped) — in all those cases the session must die,
// not live on until the cookie expires.
function sessionUser(req) {
  if (!req.session || !req.session.userId) return null;
  const user = db.prepare(
    'SELECT id, username, session_version FROM users WHERE id = ?'
  ).get(req.session.userId);
  if (!user) return null;
  // Sessions created before session_version existed have no stored version;
  // treat them as version 0 so an upgrade does not log everyone out. A
  // password change bumps the DB version past 0 and still revokes them.
  const sessionVersion = req.session.sessionVersion ?? 0;
  if (sessionVersion !== (user.session_version ?? 0)) return null;
  return user;
}

function requireAuth(req, res, next) {
  // First-run: no admin exists yet → force user ke /setup
  if (!hasAnyUser()) {
    if (req.accepts('html')) return res.redirect('/setup');
    return res.status(401).json({ error: 'setup required' });
  }
  const user = sessionUser(req);
  if (user) {
    req.session.username = user.username; // keep sidebar in sync on rename
    return next();
  }
  if (req.session && req.session.userId) {
    // Stale/revoked session — destroy it instead of letting it linger.
    return req.session.destroy(() => {
      if (req.accepts('html')) return res.redirect('/login');
      return res.status(401).json({ error: 'unauthorized' });
    });
  }
  if (req.accepts('html')) return res.redirect('/login');
  return res.status(401).json({ error: 'unauthorized' });
}

function injectUser(req, res, next) {
  const user = sessionUser(req);
  res.locals.currentUser = user
    ? { id: user.id, username: user.username }
    : null;
  // Lonceng notifikasi topbar; gagal query tidak boleh menjatuhkan halaman.
  try {
    res.locals.notifications = user ? getNotifications() : { items: [], badge: 0 };
  } catch (_) {
    res.locals.notifications = { items: [], badge: 0 };
  }
  next();
}

module.exports = { requireAuth, injectUser, hasAnyUser, sessionUser };
