'use strict';

// Password verification with no username-existence timing oracle.
//
// Login used to short-circuit: `!user || !bcrypt.compareSync(...)`
// answered a ghost username in 2-3ms and a real username with a
// wrong password in 84-110ms (one bcrypt cost-10 compare), so an
// unauthenticated caller could enumerate admin usernames by timing
// alone even though the 401 body was identical. Every verification
// here therefore runs real bcrypt work totalling one cost-10
// compare: against the stored hash when there is a usable one,
// against this dummy hash (random plaintext, cost 10, same as every
// hash the app creates) when the user does not exist or the stored
// hash is malformed. A non-string password (repeated/array/object
// form field) is coerced to '' first — bcryptjs throws on those,
// and the compare must still run so the shape leaks nothing either.
//
// Round 9: a bcrypt-SHAPED hash whose cost is outside 4..12 is
// malformed, never compared directly. $2a$03$ / $2a$32$ used to
// pass the shape regex and then make compareSync throw "Illegal
// number of rounds" — an instant 500 instead of the dummy-compare
// 401, i.e. both a crash and a timing oracle; a cost 20..31 hash
// would instead hang the login for minutes/hours. Any compare
// error at all (corrupt salt/body in some other shape) likewise
// falls back to the dummy compare + false, so no stored-hash shape
// can 500 or answer faster than a ghost.
//
// A legacy hash below cost 10 is padded with dummy compares whose
// costs sum (in 2^cost work units) to exactly the remainder up to
// cost 10 — e.g. cost 9 + dummy cost 9, cost 8 + dummy 9 + dummy 8
// — instead of a full extra cost-10 dummy, which made cost-9
// logins measurably SLOWER than ghost/real cost-10 (117ms vs
// ~80ms) and fingerprintable that way.
//
// ACCEPTED TRADEOFF (round 10, deliberate — do not "fix" silently):
// a stored hash ABOVE cost 10 (cost 11/12) is NOT padded down and
// cannot be: bcrypt verify cost is set by the stored hash, so such
// a login takes ~2x/~4x the cost-10 ghost/real time and IS
// fingerprintable by timing (it reveals that this username exists
// AND carries an imported/manually-set hash). The app itself only
// ever creates cost-10 hashes (setup, user create/change, reset
// CLI), so cost 11/12 can only arrive via a hash imported or
// hand-written into the DB. The alternatives were rejected: locking
// those passwords out (breaking a valid credential) or raising
// every ghost/real login to cost-12 dummy work (4x CPU on every
// login attempt, including unauthenticated floods). Anyone who
// imported a cost-11/12 hash and cares about the fingerprint can
// re-set that password in the panel, which stores cost 10 again.
const bcrypt = require('bcryptjs');

const DUMMY_HASH =
  '$2a$10$jLjrgqsRePYPuvrD7GQipezz1zM4SmtmAPH/98FJm4SAU9/Md89Ue';
// Dummy hashes (random plaintexts) at every padding cost below 10.
const DUMMY_BY_COST = {
  4: '$2a$04$i5Up2Xb2yZthUiZSOw6Vzeega9X1Wk/NU3in3tQHB4YsWZXZJFoVa',
  5: '$2a$05$eA3mAwUykyU.WuCt/nhuJunx80TFh0QnAyQbiqn4ZFkt0IxLsyfsO',
  6: '$2a$06$ZHowN/r2PyLfH4pJaRRrQu4Y41obBCzrOt2p/tsHcey8B7RpMgJ/C',
  7: '$2a$07$To2qqfoCgnZ1BuhHwqkca.N/kmH8vbNCq.B.aGvSUgvLg4t4wPizC',
  8: '$2a$08$wGOCCang9.Ouw4c.rFdG6OxuEu0UJ/OBrvwUYviJp5tNNzgyAA2AK',
  9: '$2a$09$yjm5/GFCiZbk9meBYtba6uC1O.lW7nCTVYlDFjY3ULHrQhhTYW9Xm',
  10: DUMMY_HASH,
};
const BCRYPT_HASH_RE = /^\$2[aby]\$(\d{2})\$[./A-Za-z0-9]{53}$/;
const MIN_COST = 4;
const MAX_COST = 12;
const TARGET_COST = 10;

function dummyCompare(candidate) {
  try { bcrypt.compareSync(candidate, DUMMY_HASH); } catch (_) { /* known-good hash */ }
}

// Pad a below-target compare up to TARGET_COST total work: the
// remainder 2^TARGET - 2^cost decomposed into powers of two, one
// dummy compare per bit (cost 9 -> [9], cost 4 -> [9,8,7,6,5,4]).
function padToTarget(candidate, cost) {
  let remainder = (1 << TARGET_COST) - (1 << cost);
  for (let c = TARGET_COST - 1; c >= MIN_COST && remainder > 0; c--) {
    if (remainder >= (1 << c)) {
      remainder -= (1 << c);
      try { bcrypt.compareSync(candidate, DUMMY_BY_COST[c]); } catch (_) { /* known-good hash */ }
    }
  }
}

// Returns true only when `password` matches a well-formed stored
// hash with an accepted cost. Always performs bcrypt work totalling
// at least one cost-10 compare, so ghost user / malformed or
// out-of-range-cost hash / empty / array password all cost the same
// coarse time as a real user with a wrong password, and a legacy
// below-cost-10 hash totals the same instead of more.
function verifyPassword(password, storedHash) {
  const candidate = typeof password === 'string' ? password : '';
  const match = typeof storedHash === 'string'
    ? BCRYPT_HASH_RE.exec(storedHash) : null;
  const cost = match ? Number(match[1]) : NaN;
  if (!match || cost < MIN_COST || cost > MAX_COST) {
    dummyCompare(candidate);
    return false;
  }
  let ok;
  try {
    ok = bcrypt.compareSync(candidate, storedHash);
  } catch (_) {
    // Corrupt in a way the shape regex cannot see: same answer and
    // same coarse timing as a ghost, never a 500.
    dummyCompare(candidate);
    return false;
  }
  if (cost < TARGET_COST) padToTarget(candidate, cost);
  return ok;
}

module.exports = { verifyPassword, DUMMY_HASH, DUMMY_BY_COST };
