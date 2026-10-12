'use strict';

// The server's ECDSA P-256 signing key. Pis trust passes and remote commands signed with it,
// so it lives as a file in CPMS_DATA_DIR (backed up with the database), never in the database.

const crypto = require('crypto');
const fs     = require('fs');
const path   = require('path');
const config = require('../config');
const { publicKeyRaw } = require('./crypto');

const KEY_FILE = path.join(config.dataDir, 'signing-key.pem');

let privateKey = null;

function load(log = console.log) {
  if (fs.existsSync(KEY_FILE)) {
    privateKey = crypto.createPrivateKey(fs.readFileSync(KEY_FILE));
  } else {
    fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
    const pair = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    fs.writeFileSync(KEY_FILE, pair.privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 });
    privateKey = pair.privateKey;
    log(`Created a new signing key in ${KEY_FILE}. Back it up: Pis trust only this key.`);
  }
  return privateKey;
}

function key() {
  if (!privateKey) throw new Error('signing key not loaded');
  return privateKey;
}

// Raw r||s signature, the format the Pi and the apps verify
function sign(bytes) {
  return crypto.sign('sha256', bytes, { key: key(), dsaEncoding: 'ieee-p1363' });
}

function publicKeyBase64() {
  return publicKeyRaw(crypto.createPublicKey(key())).toString('base64');
}

module.exports = { load, key, sign, publicKeyBase64, KEY_FILE };
