'use strict';
// Minimal admin audit trail: one structured line per security-relevant
// action, into the same stdout/Docker log rotation as everything else.
// Never include secrets (passwords, keys, tokens) in `target`.
function audit(req, action, target) {
  const user = (req && req.session && (req.session.username || req.session.userId)) || '-';
  const ip = (req && req.ip) || '-';
  const safeTarget = String(target == null ? '' : target).replace(/[\r\n]+/g, ' ').slice(0, 200);
  console.log(`[audit] user=${user} ip=${ip} action=${action}${safeTarget ? ' target=' + safeTarget : ''}`);
}
module.exports = { audit };
