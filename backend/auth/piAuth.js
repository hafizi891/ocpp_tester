'use strict';

// A Pi proves who it is with its own device key (the one it registered with), so a Pi can act
// for its home's chargers without any password being typed in or sent to it.
//
//   X-CPMS-Pi: v1 <serial> <unix seconds> <base64 DER ECDSA-SHA256 signature>
//
// The signed text is "cpms-pi-v1|<purpose>|<serial>|<unix seconds>|<subject>", where purpose
// is what the Pi wants ("ocpp" to connect for a charger, "auth-list" for the card list) and
// subject is the charger id or empty. Signatures older or newer than 5 minutes are refused.

const crypto = require('crypto');
const devices = require('../db/devices');
const { httpError } = require('./crypto');

const MAX_SKEW_S = 300;

function publicKeyFromRaw(b64) {
  const raw = Buffer.from(b64, 'base64');
  return crypto.createPublicKey({
    key: { kty: 'EC', crv: 'P-256', x: raw.subarray(1, 33).toString('base64url'), y: raw.subarray(33).toString('base64url') },
    format: 'jwk',
  });
}

// The approved device that signed this request, or throws 401
async function verifyPi(headerValue, purpose, subject = '') {
  const parts = String(headerValue || '').trim().split(/\s+/);
  if (parts.length !== 4 || parts[0] !== 'v1') throw httpError(401, 'bad Pi signature header');
  const [, serial, tsText, sigB64] = parts;
  const ts = Number(tsText);
  if (!/^[0-9A-Za-z]{4,32}$/.test(serial) || !Number.isInteger(ts)) throw httpError(401, 'bad Pi signature header');
  if (Math.abs(Date.now() / 1000 - ts) > MAX_SKEW_S) throw httpError(401, 'Pi signature expired (check the Pi clock)');
  const device = await devices.get(serial);
  if (!device || device.status !== 'approved' || !device.homeId) throw httpError(401, 'unknown or unapproved Pi');
  const message = Buffer.from(`cpms-pi-v1|${purpose}|${serial}|${ts}|${subject}`);
  let ok = false;
  try {
    ok = crypto.verify('sha256', message, publicKeyFromRaw(device.publicKey), Buffer.from(sigB64, 'base64'));
  } catch {
    ok = false;
  }
  if (!ok) throw httpError(401, 'bad Pi signature');
  return device;
}

module.exports = { verifyPi, MAX_SKEW_S };
