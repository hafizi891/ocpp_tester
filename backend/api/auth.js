'use strict';

// Sign-in and the person's own card. URLs and reply shapes match ble_backend,
// so the Charger Setup and EV Charging apps work unchanged.

const express  = require('express');
const sessions = require('../auth/sessions');
const { audit } = require('../db/misc');
const { requireUser, requirePerson } = require('../auth/access');
const users    = require('../db/users');
const { wrap, httpError } = require('./util');

module.exports = function authRoutes({ cardSync }) {
  const r = express.Router();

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
  // A card belongs to one account only.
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
    // The chargers of this person's homes keep their own card list for when the internet is down
    await cardSync?.homesChanged(req.user.homes);
    res.json({ user: await users.get(req.user.username) });
  }));

  // Kept for the apps released before the Pi was dropped: they fetch a "pass" (once for Bluetooth to
  // the Pi) straight after signing in, and a failure here fails the sign-in. Same reply shape, with
  // no Pis listed and no signature, since no Pi checks it any more.
  // shortcut: remove once every phone runs an app version that no longer calls /api/pass.
  const APP_ROLE = { superadmin: 'admin', staff: 'admin', technician: 'admin', viewer: 'read', driver: 'driver' };
  r.post('/pass', requireUser, requirePerson, (req, res) => {
    const now = Math.floor(Date.now() / 1000);
    const role = APP_ROLE[req.user.role] || 'read';
    const pass = { v: 2, installer: req.user.username, role, iat: now, exp: now + 48 * 3600, ...(req.user.idTag ? { id_tag: req.user.idTag } : {}) };
    res.json({
      pass: Buffer.from(JSON.stringify(pass)).toString('base64'),
      signature: '',
      installer: req.user.username,
      role,
      expires_at: new Date(pass.exp * 1000).toISOString(),
      devices: [],
    });
  });

  return r;
};
