'use strict';

// Password hashing and random tokens. The hash format matches ble_backend.

const crypto = require('crypto');

function hashPassword(password, salt = crypto.randomBytes(16)) {
  const hash = crypto.scryptSync(password, salt, 32);
  return `scrypt:${salt.toString('hex')}:${hash.toString('hex')}`;
}

function checkPassword(password, stored) {
  const [kind, saltHex, hashHex] = String(stored || '').split(':');
  if (kind !== 'scrypt' || !saltHex || !hashHex) return false;
  const actual = crypto.scryptSync(String(password), Buffer.from(saltHex, 'hex'), 32);
  const expected = Buffer.from(hashHex, 'hex');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');

// 9 random bytes = 12 characters, easy to type from a screen
const newPassword = () => crypto.randomBytes(9).toString('base64url');

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

module.exports = { hashPassword, checkPassword, randomToken, sha256, newPassword, httpError };
