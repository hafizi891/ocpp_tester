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

// The same, without blocking the event loop: for the charger connection path, which anyone on the
// internet can call, so a stream of attempts cannot stall every other charger and the API
const scryptAsync = (password, salt) => new Promise((resolve, reject) =>
  crypto.scrypt(password, salt, 32, (err, key) => (err ? reject(err) : resolve(key))));

async function hashPasswordAsync(password, salt = crypto.randomBytes(16)) {
  return `scrypt:${salt.toString('hex')}:${(await scryptAsync(password, salt)).toString('hex')}`;
}

async function checkPasswordAsync(password, stored) {
  const [kind, saltHex, hashHex] = String(stored || '').split(':');
  if (kind !== 'scrypt' || !saltHex || !hashHex) return false;
  const actual = await scryptAsync(String(password), Buffer.from(saltHex, 'hex'));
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

// The client's address as nginx saw it. nginx overwrites X-Real-IP with the real peer, while the
// first X-Forwarded-For entry is whatever the client sent, so it must not be trusted.
const clientIp = request => request.headers['x-real-ip'] || request.socket.remoteAddress || '';

module.exports = { hashPassword, checkPassword, hashPasswordAsync, checkPasswordAsync, clientIp, randomToken, sha256, newPassword, httpError };
