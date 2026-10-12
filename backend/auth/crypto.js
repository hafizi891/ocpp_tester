'use strict';

// Password hashing and the P-256 key helpers shared with the Pis and the apps.
// Formats match ble_backend, so imported passwords and keys keep working.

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

function safeEqual(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');

// 9 random bytes = 12 characters, easy to type from a screen
const newPassword = () => crypto.randomBytes(9).toString('base64url');

// Uncompressed P-256 point (65 bytes, 0x04 || x || y) as used on the Pi and in the apps
function publicKeyRaw(keyObject) {
  const jwk = keyObject.export({ format: 'jwk' });
  return Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]);
}

// Validates an uncompressed P-256 point from base64 (rejects points not on the curve)
function parsePublicKey(b64) {
  const raw = Buffer.from(String(b64 || ''), 'base64');
  if (raw.length !== 65 || raw[0] !== 4) throw httpError(400, 'public key must be a 65-byte uncompressed P-256 point');
  try {
    crypto.createPublicKey({
      key: { kty: 'EC', crv: 'P-256', x: raw.subarray(1, 33).toString('base64url'), y: raw.subarray(33).toString('base64url') },
      format: 'jwk',
    });
  } catch {
    throw httpError(400, 'public key is not a valid P-256 point');
  }
  return raw;
}

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

module.exports = {
  hashPassword, checkPassword, safeEqual, randomToken, sha256, newPassword,
  publicKeyRaw, parsePublicKey, httpError,
};
