'use strict';

// Password verification with no username-existence timing oracle.
//
// Login used to short-circuit: `!user || !bcrypt.compareSync(...)`
// answered a ghost username in 2-3ms and a real username with a
// wrong password in 84-110ms (one bcrypt cost-10 compare), so an
// unauthenticated caller could enumerate admin usernames by timing
// alone even though the 401 body was identical. Every verification
// here therefore runs a real cost-10 compare: against the stored
// hash when there is one, against this dummy hash (random
// plaintext, cost 10, same as every hash the app creates) when the
// user does not exist or the stored hash is malformed. A
// non-string password (repeated/array/object form field) is
// coerced to '' first — bcryptjs throws on those, and the compare
// must still run so the shape leaks nothing either.
const bcrypt = require('bcryptjs');

const DUMMY_HASH =
  '$2a$10$jLjrgqsRePYPuvrD7GQipezz1zM4SmtmAPH/98FJm4SAU9/Md89Ue';
const BCRYPT_HASH_RE = /^\$2[aby]\$(\d{2})\$[./A-Za-z0-9]{53}$/;

// Returns true only when `password` matches a well-formed stored
// hash. Always performs at least one cost-10 bcrypt compare, so
// ghost user / malformed hash / empty / array password all cost
// the same coarse time as a real user with a wrong password. A
// legacy stored hash below cost 10 gets a dummy cost-10 compare
// on top, so its total work is not visibly cheaper than a ghost.
function verifyPassword(password, storedHash) {
  const candidate = typeof password === 'string' ? password : '';
  const match = typeof storedHash === 'string'
    ? BCRYPT_HASH_RE.exec(storedHash) : null;
  if (!match) {
    bcrypt.compareSync(candidate, DUMMY_HASH);
    return false;
  }
  const ok = bcrypt.compareSync(candidate, storedHash);
  if (Number(match[1]) < 10) bcrypt.compareSync(candidate, DUMMY_HASH);
  return ok;
}

module.exports = { verifyPassword, DUMMY_HASH };
