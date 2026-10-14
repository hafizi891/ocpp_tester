#!/usr/bin/env node
'use strict';

// One-time import of the stand-in charger backend (ble_backend/data) into this server:
//   node scripts/import-backend.js <path-to-ble_backend/data> [--charger-id <ocpp-id>]
//
// - signing-key.pem is copied, so Pis already in the field keep trusting this server
// - every approved Pi gets its own home (named after the Pi) unless it already has one
// - users keep their password, role and card; a user limited to some Pis is linked to their homes,
//   a driver with no limit is linked to every imported home
// - the registration token and pass validity are kept, so the golden image's backend.env still works
// --charger-id adds an existing charger (by OCPP identity) to the first imported home

const fs   = require('fs');
const path = require('path');
const config  = require('../config');
const { pool, transaction } = require('../db/pool');
const { migrate } = require('../db/migrate');
const { setSetting } = require('../db/misc');
const { hashPassword, newPassword } = require('../auth/crypto');
const signing = require('../auth/signing');

const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
// ble_backend roles: admin installers keep full access as super admins (change them to technician
// or staff in the dashboard afterwards), read becomes viewer, driver stays driver
const ROLE_MAP = { admin: 'superadmin', read: 'viewer', driver: 'driver' };

async function main() {
  const [dir, ...args] = process.argv.slice(2);
  if (!dir || !fs.existsSync(path.join(dir, 'config.json'))) {
    console.log('Usage: node scripts/import-backend.js <path-to-ble_backend/data> [--charger-id <ocpp-id>]');
    process.exitCode = 1;
    return;
  }
  const cfg = read(path.join(dir, 'config.json'));
  const devices = fs.existsSync(path.join(dir, 'devices.json')) ? read(path.join(dir, 'devices.json')) : {};
  const installers = fs.existsSync(path.join(dir, 'installers.json')) ? read(path.join(dir, 'installers.json')) : {};

  // Signing key first: refuse to replace a different key that may already be in use
  const src = path.join(dir, 'signing-key.pem');
  if (fs.existsSync(signing.KEY_FILE) && fs.readFileSync(signing.KEY_FILE, 'utf8') !== fs.readFileSync(src, 'utf8')) {
    throw new Error(`${signing.KEY_FILE} already holds a different key. Move it away first if this server has no Pis yet.`);
  }
  fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  fs.copyFileSync(src, signing.KEY_FILE);
  fs.chmodSync(signing.KEY_FILE, 0o600);

  await migrate();
  const chargerIdx = args.indexOf('--charger-id');
  const chargerId = chargerIdx >= 0 ? args[chargerIdx + 1] : null;
  let chargerPassword = null;

  const summary = await transaction(async c => {
    const homeOf = new Map();   // serial -> home id
    for (const [serial, d] of Object.entries(devices)) {
      const existing = await c.query('SELECT home_id FROM devices WHERE serial = $1', [serial]);
      let homeId = existing.rows[0]?.home_id || null;
      if (!homeId && d.status === 'approved') {
        const code = `H${require('crypto').randomBytes(4).toString('hex').toUpperCase()}`;
        homeId = (await c.query('INSERT INTO homes (code, name) VALUES ($1, $2) RETURNING id', [code, d.name || serial])).rows[0].id;
      }
      await c.query(
        `INSERT INTO devices (serial, home_id, name, public_key, fingerprint, model, hostname, app_version, status, registered_at, last_seen_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         ON CONFLICT (serial) DO UPDATE SET home_id = COALESCE(devices.home_id, EXCLUDED.home_id), status = EXCLUDED.status`,
        [serial, homeId, d.name || '', d.public_key, d.fingerprint || '', d.model || '', d.hostname || '', d.app_version || '',
          d.status === 'approved' ? 'approved' : 'pending', d.registered || new Date().toISOString(), d.last_seen || new Date().toISOString()]);
      if (homeId) homeOf.set(serial, homeId);
    }
    const allHomes = [...new Set(homeOf.values())];

    for (const [username, u] of Object.entries(installers)) {
      await c.query(
        `INSERT INTO users (username, role, password_hash, id_tag, created_at) VALUES ($1, $2, $3, $4, COALESCE($5, now()))
         ON CONFLICT (username) DO NOTHING`, [username, ROLE_MAP[u.role] || 'viewer', u.password, u.id_tag || null, u.created || null]);
      const homes = u.chargers ? u.chargers.map(s => homeOf.get(s)).filter(Boolean) : (u.role === 'driver' ? allHomes : []);
      for (const h of new Set(homes)) {
        await c.query('INSERT INTO user_homes (username, home_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [username, h]);
      }
    }

    if (chargerId && allHomes.length) {
      chargerPassword = newPassword();
      await c.query(
        `INSERT INTO chargers (id, home_id, name, max_kw, password_hash) VALUES ($1, $2, $1, $3, $4)
         ON CONFLICT (id) DO UPDATE SET password_hash = EXCLUDED.password_hash`,
        [chargerId, allHomes[0], config.defaultChargerMaxKw, hashPassword(chargerPassword)]);
    }
    return { pis: Object.keys(devices).length, homes: allHomes.length, users: Object.keys(installers).length };
  });

  if (cfg.register_token) await setSetting('register_token', cfg.register_token);
  if (cfg.pass_hours) await setSetting('pass_hours', cfg.pass_hours);

  console.log(`Imported ${summary.pis} Pis into ${summary.homes} homes and ${summary.users} users. Signing key copied.`);
  if (chargerPassword) {
    console.log(`Charger ${chargerId}: connect to ${config.publicUrl.replace(/^http/, 'ws')}/ocpp/${chargerId}`);
    console.log(`  Basic Auth user ${chargerId}, password ${chargerPassword} (shown once)`);
  }
}

main()
  .catch(err => { console.error('Import failed:', err.message); process.exitCode = 1; })
  .finally(() => pool.end());
