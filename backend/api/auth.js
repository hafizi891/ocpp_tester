'use strict';

// Sign-in, app passes and Pi registration. URLs and reply shapes match ble_backend,
// so the Charger Setup and EV Charging apps and the Pis work unchanged.

const crypto   = require('crypto');
const express  = require('express');
const sessions = require('../auth/sessions');
const signing  = require('../auth/signing');
const devices  = require('../db/devices');
const { getSetting, audit } = require('../db/misc');
const { requireUser, seesAllHomes, homeScope, requirePerson } = require('../auth/access');
const { piRole, can } = require('../auth/permissions');
const { parsePublicKey, safeEqual } = require('../auth/crypto');
const { verifyPi } = require('../auth/piAuth');
const homes    = require('../db/homes');
const tags     = require('../db/tags');
const users    = require('../db/users');
const { wrap, httpError } = require('./util');
const vpn      = require('../vpn');

module.exports = function authRoutes({ log, hub, cardSync }) {
  const r = express.Router();

  // The Pi proxy's copy of its home's cards, so it can answer Authorize while the internet is down.
  // Signed with the Pi's device key (auth/piAuth.js), no user login.
  r.get('/pi/auth-list', wrap(async (req, res) => {
    const device = await verifyPi(req.headers['x-cpms-pi'], 'auth-list');
    const home = await homes.get(device.homeId);
    const [list, drivers] = await Promise.all([tags.list(home.id), users.namesByTag(home.id)]);
    res.json({
      homeId: home.id,
      openAuth: home.openAuth,
      tags: list.map(t => ({ idTag: t.idTag, status: t.status, expiryDate: t.expiryDate, parentIdTag: t.parentIdTag })),
      driverTags: [...drivers.keys()],
      chargers: hub.list([home.id]).map(c => c.id),
      generatedAt: new Date().toISOString(),
    });
  }));

  // The Pi's single-use VPN key, once it is set up in a home. Signed with its device key, so only
  // that Pi gets it; the golden image carries no VPN identity (vpn.js).
  r.post('/pi/vpn-key', wrap(async (req, res) => {
    const device = await verifyPi(req.headers['x-cpms-pi'], 'vpn-key');
    const authKey = await vpn.keyFor(device.serial);
    await audit('', 'device.vpn_key', { serial: device.serial }, device.homeId);
    log(`vpn key for ${device.serial} (${device.hostname || device.name})`);
    res.json({ loginServer: vpn.loginServer(), authKey });
  }));

  r.post('/login', wrap(async (req, res) => {
    const username = String(req.body?.username || '');
    const { token, expires, user } = await sessions.login(username, String(req.body?.password || ''), req.ip)
      .catch(err => {
        if (err.status === 401) audit(username, 'login.failed', { ip: req.ip }).catch(() => {});
        throw err;
      });
    audit(username, 'login', { ip: req.ip }).catch(() => {});
    res.json({ token, expires_at: expires.toISOString(), installer: user.username, role: user.role, user });
  }));

  r.post('/logout', wrap(async (req, res) => {
    await sessions.logout(sessions.bearer(req));
    res.json({ ok: true });
  }));

  r.get('/me', requireUser, (req, res) => res.json({ user: req.user }));

  // The signed-in person adds, changes or removes their own charging card (from the EV Charging app).
  // A card belongs to one account only. Afterwards the app fetches a new pass, which carries the card.
  r.post('/me/card', requireUser, requirePerson, wrap(async (req, res) => {
    const idTag = String(req.body?.idTag ?? '').trim();
    if (idTag && !/^[\x21-\x7e]{1,20}$/.test(idTag)) {
      throw httpError(400, 'card ID: 1 to 20 letters, digits or symbols, no spaces (OCPP limit)');
    }
    if (idTag) {
      const owner = await users.byTag(idTag);
      if (owner && owner !== req.user.username) throw httpError(409, 'this card is already registered to another account');
    }
    await users.setCard(req.user.username, idTag || null);
    await audit(req.user.username, idTag ? 'user.card_set' : 'user.card_removed', { idTag: idTag || null });
    // The chargers of this person's homes check cards themselves while the Pi is down
    await cardSync?.homesChanged(req.user.homes);
    res.json({ user: await users.get(req.user.username) });
  }));

  // Signed pass for the apps' Bluetooth sessions with the Pis
  r.post('/pass', requireUser, requirePerson, wrap(async (req, res) => {
    const user = req.user;
    const appKey = parsePublicKey(req.body?.app_key);
    const passHours = await getSetting('pass_hours', 48);
    // Technicians (pis.claim) open any Pi over Bluetooth: they work at whichever house they are
    // sent to, and Bluetooth needs them standing at the Pi. Their remote access and site list
    // stay limited to their own homes. Homeowners only reach their own home's Pi.
    const onSite = can(user, 'pis.claim');
    const reachable = await devices.list({ homeIds: onSite ? null : homeScope(user), status: 'approved' });
    // Who sets up new Pis at the house also reaches the ones not set up yet (pending, no home)
    const claimable = onSite ? (await devices.list({ status: 'pending' })).filter(d => !d.homeId) : [];
    const listed = [...reachable.map(d => ({ d, status: 'approved' })), ...claimable.map(d => ({ d, status: 'pending' }))];
    const now = Math.floor(Date.now() / 1000);
    const pass = {
      v: 2,
      installer: user.username,
      role: piRole(user.role),   // the Pi knows admin / read / driver
      iat: now,
      exp: now + passHours * 3600,
      app_key: appKey.toString('base64'),
      jti: crypto.randomBytes(8).toString('hex'),
      // Staff and technicians may open every Pi; homeowners (and viewers limited by an API key's
      // homes) only the Pis listed here
      ...(seesAllHomes(user) || onSite ? {} : { chargers: listed.map(x => x.d.serial) }),
      ...(user.idTag ? { id_tag: user.idTag } : {}),
    };
    const bytes = Buffer.from(JSON.stringify(pass));
    log(`pass ${user.username} (${user.role}) until ${new Date(pass.exp * 1000).toISOString()}, ${reachable.length} Pis` +
      (claimable.length ? `, ${claimable.length} new` : ''));
    res.json({
      pass: bytes.toString('base64'),
      signature: signing.sign(bytes).toString('base64'),
      expires_at: new Date(pass.exp * 1000).toISOString(),
      installer: user.username,
      role: piRole(user.role),
      devices: listed.map(({ d, status }) => ({
        serial: d.serial, name: d.name, public_key: d.publicKey, model: d.model, hostname: d.hostname,
        status, fingerprint: d.fingerprint,
      })),
    });
  }));

  // A Pi registers itself on first boot with the token from backend.env
  r.post('/devices/register', wrap(async (req, res) => {
    const token = await getSetting('register_token');
    if (!token || !safeEqual(sessions.bearer(req), token)) throw httpError(401, 'bad registration token');
    const body = req.body || {};
    const serial = String(body.serial || '');
    if (!/^[0-9A-Za-z]{4,32}$/.test(serial)) throw httpError(400, 'bad serial');
    const raw = parsePublicKey(body.public_key);
    const publicKey = raw.toString('base64');
    const existing = await devices.get(serial);
    if (existing && existing.publicKey !== publicKey) {
      log(`register REFUSED ${serial}: already registered with another key`);
      await audit('', 'device.register_refused', { serial });
      throw httpError(409, 'serial already registered with a different key; remove it on the server first');
    }
    const { device, inserted } = await devices.upsert({
      serial, publicKey,
      name: String(body.name || '').slice(0, 16),
      fingerprint: crypto.createHash('sha256').update(raw).digest('hex').slice(0, 16),
      model: String(body.model || '').slice(0, 80),
      hostname: String(body.hostname || '').slice(0, 64),
      appVersion: String(body.app_version || '').slice(0, 20),
    });
    if (inserted) await audit('', 'device.registered', { serial, name: device.name });
    log(`register ${serial} ${device.name} -> ${device.status}`);
    res.status(inserted ? 201 : 200).json({ status: device.status });
  }));

  return r;
};
