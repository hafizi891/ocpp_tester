'use strict';

// Staff administration: user accounts, Pi approval, server setup, audit log, labels.

const crypto  = require('crypto');
const express = require('express');
const users   = require('../db/users');
const homes   = require('../db/homes');
const devices = require('../db/devices');
const { getSetting, setSetting, audit, auditList } = require('../db/misc');
const { transaction } = require('../db/pool');
const signing = require('../auth/signing');
const { hashPassword, newPassword } = require('../auth/crypto');
const { requirePermission, requirePerson, homeScope, canSeeHome, assertHome } = require('../auth/access');
const { ROLES, ROLE_LABELS, can, canManageRole, piRole } = require('../auth/permissions');
const { wrap, intParam, httpError } = require('./util');
const { labelsHtml } = require('./labels');
const mail = require('../mail');
const config = require('../config');
const terminal = require('../terminal');

const USERNAME = /^[A-Za-z0-9._-]{2,32}$/;

module.exports = function adminRoutes(ctx) {
  const r = express.Router();

  // ------------------------------------------------------------- users

  async function homeList(value) {
    if (value === undefined) return undefined;
    if (!Array.isArray(value)) throw httpError(400, 'homes must be a list of home ids');
    const ids = [...new Set(value.map(v => intParam(v, 'home id')))];
    const known = new Set((await homes.list(ids)).map(h => h.id));
    if (ids.some(id => !known.has(id))) throw httpError(400, 'unknown home in homes');
    return ids;
  }

  function checkRole(user, role) {
    if (!ROLES.includes(role)) throw httpError(400, `role must be one of ${ROLES.join(', ')}`);
    if (!canManageRole(user, role)) throw httpError(403, `your account cannot manage ${ROLE_LABELS[role]} accounts`);
  }

  // Optional; empty clears it
  function emailParam(value) {
    if (value === undefined) return undefined;
    const email = String(value || '').trim();
    if (email && !mail.isEmail(email)) throw httpError(400, 'email: not a valid address');
    return email;
  }

  // Emails sign-in details when the account has an address; reports the outcome, never throws
  async function sendDetails(by, user, message) {
    if (!user.email || !mail.enabled()) return { emailed: false, emailError: user.email ? 'email is not set up on this server' : null };
    const r = await mail.send({ to: user.email, ...message });
    await audit(by, r.sent ? 'user.emailed' : 'user.email_failed', { username: user.username, subject: message.subject, ...(r.error ? { error: r.error } : {}) });
    return { emailed: r.sent, emailError: r.error || null };
  }

  // Anyone who may manage some kind of account; each change is checked per role below
  const managesUsers = (req, res, next) => (
    ROLES.some(role => canManageRole(req.user, role)) ? next() : res.status(403).json({ error: 'your account is not allowed to do this' }));

  r.get('/roles', (req, res) => res.json(ROLES.map(role => ({
    role, label: ROLE_LABELS[role], canManage: canManageRole(req.user, role), allHomes: ['superadmin', 'staff', 'viewer'].includes(role),
  }))));

  r.get('/users', requirePerson, managesUsers, wrap(async (req, res) => res.json(await users.list())));

  r.post('/users', requirePerson, managesUsers, wrap(async (req, res) => {
    const b = req.body || {};
    const username = String(b.username || '').trim();
    const role = String(b.role || 'driver');
    if (!USERNAME.test(username)) throw httpError(400, 'username: 2-32 letters, digits, dot, dash or underscore');
    checkRole(req.user, role);
    const homeIds = (await homeList(b.homes)) || [];
    if (role === 'driver' && !homeIds.length) throw httpError(400, 'link the homeowner to at least one home');
    const typed = String(b.password || '');
    if (typed && typed.length < 10) throw httpError(400, 'password: at least 10 characters');
    const email = emailParam(b.email) || '';
    const password = typed || newPassword();
    // The card is added by the person in the EV Charging app, not here
    await users.create({ username, role, passwordHash: hashPassword(password), email, homes: homeIds });
    await audit(req.user.username, 'user.created', { username, role, homes: homeIds, email: email || null });
    const user = await users.get(username);
    const sent = await sendDetails(req.user.username, user, mail.accountCreated({ username, password, role, roleLabel: user.roleLabel }));
    res.status(201).json({ user, password: typed ? null : password, ...sent });
  }));

  r.patch('/users/:username', requirePerson, managesUsers, wrap(async (req, res) => {
    const target = await users.get(req.params.username);
    if (!target) throw httpError(404, 'unknown user');
    const b = req.body || {};
    const role = b.role !== undefined ? String(b.role) : target.role;
    checkRole(req.user, target.role);
    checkRole(req.user, role);
    if (target.username === req.user.username && role !== target.role) throw httpError(400, 'you cannot change your own role');
    const homeIds = await homeList(b.homes);
    if (role === 'driver' && !(homeIds ?? target.homes).length) throw httpError(400, 'link the homeowner to at least one home');
    const email = emailParam(b.email);
    await users.update(target.username, { role, idTag: target.idTag, email: email ?? target.email, homes: homeIds });
    await audit(req.user.username, 'user.updated', { username: target.username, role, homes: homeIds, ...(email !== undefined ? { email: email || null } : {}) });
    // Their card now works at other homes: those homes' chargers need a new card list
    if (target.idTag && homeIds) await ctx.cardSync?.homesChanged([...target.homes, ...homeIds]);
    res.json({ user: await users.get(target.username) });
  }));

  r.post('/users/:username/password', requirePerson, managesUsers, wrap(async (req, res) => {
    const target = await users.get(req.params.username);
    if (!target) throw httpError(404, 'unknown user');
    checkRole(req.user, target.role);
    const password = newPassword();
    await users.setPassword(target.username, hashPassword(password));
    await audit(req.user.username, 'user.password_reset', { username: target.username });
    const sent = await sendDetails(req.user.username, target, mail.passwordReset({ username: target.username, password, role: target.role }));
    res.json({ password, ...sent });
  }));

  r.delete('/users/:username', requirePerson, managesUsers, wrap(async (req, res) => {
    if (req.params.username === req.user.username) throw httpError(400, 'you cannot remove your own account');
    const target = await users.get(req.params.username);
    if (!target) throw httpError(404, 'unknown user');
    checkRole(req.user, target.role);
    if (!(await users.remove(req.params.username))) throw httpError(404, 'unknown user');
    await audit(req.user.username, 'user.removed', { username: req.params.username });
    if (target.idTag) await ctx.cardSync?.homesChanged(target.homes);
    res.json({ ok: true });
  }));

  // ------------------------------------------------------------- Raspberry Pis

  const presence = serial => (ctx.remote ? ctx.remote.presence(serial) : null);

  r.get('/devices', requirePermission('pis.view'), wrap(async (req, res) => {
    const scope = homeScope(req.user);
    const rows = (await devices.list()).filter(d => (d.homeId ? canSeeHome(req.user, d.homeId) : can(req.user, 'pis.approve') && scope === null));
    res.json({
      remote: ctx.remote ? ctx.remote.state() : 'off',
      devices: rows.map(d => ({ ...d, online: ctx.remote ? Boolean(presence(d.serial)?.online) : null, since: presence(d.serial)?.since || null })),
    });
  }));

  // Approve one Pi (serial) or every pending one ('all'). homeId puts it in a home;
  // newHome: true makes a home named after the Pi.
  r.post('/devices/:serial/approve', requirePermission('pis.approve'), requirePerson, wrap(async (req, res) => {
    const b = req.body || {};
    const serial = req.params.serial;
    let targets;
    if (serial === 'all') {
      targets = (await devices.list({ status: 'pending' })).map(d => d.serial);
    } else {
      if (!(await devices.get(serial))) throw httpError(404, 'unknown Pi');
      targets = [serial];
    }
    let homeId = b.homeId !== undefined && b.homeId !== null ? intParam(b.homeId, 'homeId') : undefined;
    if (homeId !== undefined && !(await homes.get(homeId))) throw httpError(400, 'unknown home');
    const approved = [];
    for (const s of targets) {
      let target = homeId;
      if (target === undefined && b.newHome) {
        const d = await devices.get(s);
        target = (await homes.create({ name: d.name || s })).id;
      }
      approved.push(...await devices.approve([s], target));
    }
    await audit(req.user.username, 'device.approved', { serials: approved, homeId: homeId ?? null });
    res.json({ approved });
  }));

  // A technician sets up a new Pi at the house, from the EV Charging app over Bluetooth: the home
  // is made from the Lee number (the house's ID in the customer system), the Pi is approved into
  // it, and the home is linked to the technician. Only a Pi still pending and in no home, and
  // only a Lee number no other home uses, so a typo cannot attach a Pi to someone else's home.
  r.post('/devices/:serial/claim', requirePermission('pis.claim'), requirePerson, wrap(async (req, res) => {
    const b = req.body || {};
    const device = await devices.get(req.params.serial);
    if (!device) throw httpError(404, 'unknown Pi');
    if (device.status !== 'pending' || device.homeId) throw httpError(409, 'this Pi is already set up; ask the office to move it');
    const leeNumber = homes.normalLeeNumber(b.leeNumber);
    if (!leeNumber) throw httpError(400, 'enter the Lee number: letters and digits, with . _ / - or spaces inside, up to 32');
    if (await homes.getByLeeNumber(leeNumber)) throw httpError(409, `Lee number ${leeNumber} is already set up; ask the office`);
    const name = String(b.name ?? '').trim() || `Lee ${leeNumber}`;
    const address = String(b.address ?? '').trim();
    if (name.length > 80) throw httpError(400, 'name: at most 80 characters');
    if (address.length > 200) throw httpError(400, 'address: at most 200 characters');

    let home;
    try {
      home = await transaction(async c => {
        const h = await homes.create({ name, address, leeNumber }, c);
        if (!(await devices.claim(device.serial, h.id, c))) throw httpError(409, 'this Pi was just set up by someone else');
        if (homeScope(req.user) !== null) await users.addHome(req.user.username, h.id, c);
        return h;
      });
    } catch (e) {
      // Two claims at once with the same Lee number: the unique index refuses the second
      if (e.code === '23505') throw httpError(409, `Lee number ${leeNumber} is already set up; ask the office`);
      throw e;
    }
    await audit(req.user.username, 'device.claimed', { serial: device.serial, leeNumber }, home.id);
    res.status(201).json({ home, device: await devices.get(device.serial) });
  }));

  r.patch('/devices/:serial', requirePermission('pis.approve'), requirePerson, wrap(async (req, res) => {
    const homeId = req.body?.homeId === null ? null : intParam(req.body?.homeId, 'homeId');
    if (homeId !== null && !(await homes.get(homeId))) throw httpError(400, 'unknown home');
    if (!(await devices.setHome(req.params.serial, homeId))) throw httpError(404, 'unknown Pi');
    await audit(req.user.username, 'device.moved', { serial: req.params.serial, homeId });
    res.json(await devices.get(req.params.serial));
  }));

  r.delete('/devices/:serial', requirePermission('pis.approve'), requirePerson, wrap(async (req, res) => {
    if (!(await devices.remove(req.params.serial))) throw httpError(404, 'unknown Pi');
    await audit(req.user.username, 'device.removed', { serial: req.params.serial });
    res.json({ ok: true });
  }));

  // Pi commands (pi.health etc.) from the dashboard, through the MQTT link
  r.post('/devices/:serial/commands', requirePermission('pis.maintain'), wrap(async (req, res) => {
    if (!ctx.remote) throw httpError(503, 'remote link to the Pis is not set up on this server');
    const d = await devices.get(req.params.serial);
    if (!d || d.status !== 'approved') throw httpError(404, 'unknown Pi');
    const cmd = req.body || {};
    if (typeof cmd.cmd !== 'string' || !/^(pi|wifi)\./.test(cmd.cmd)) throw httpError(400, 'only pi.* and wifi.* commands go to the Pi');
    if (d.homeId) assertHome(req.user, d.homeId);
    const { status, body } = await ctx.remote.command(d.serial, { user: req.user.username, role: piRole(req.user.role), id_tag: req.user.idTag || '' }, cmd);
    res.status(status).json(body);
  }));

  // ------------------------------------------------------------- setup

  // The file each Pi needs next to ble_wifi/install.sh
  async function backendEnv() {
    return [
      '# Generated by the SolGrid server: copy next to ble_wifi/install.sh',
      `BLE_WIFI_BACKEND_PUBKEY="${signing.publicKeyBase64()}"`,
      `BLE_WIFI_REGISTER_URL="${ctx.publicUrl}/api/devices/register"`,
      `BLE_WIFI_REGISTER_TOKEN="${await getSetting('register_token')}"`,
      ...(ctx.mqttPublicUrl ? [
        '# Remote commands over MQTT v5 (the Pi connects out to this broker)',
        `BLE_WIFI_MQTT_URL="${ctx.mqttPublicUrl}"`,
        ...(ctx.mqttPiUsername ? [`BLE_WIFI_MQTT_USERNAME="${ctx.mqttPiUsername}"`, `BLE_WIFI_MQTT_PASSWORD="${ctx.mqttPiPassword}"`] : []),
      ] : []),
      '# Delete the office Wi-Fi profile from each Pi once it has registered:',
      '# BLE_WIFI_FORGET_AFTER_REGISTER="OfficeWiFi"',
      '',
    ].join('\n');
  }

  r.get('/setup', requirePermission('setup.manage'), requirePerson, wrap(async (req, res) => {
    res.json({
      publicUrl: ctx.publicUrl,
      ocppUrl: ctx.ocppUrl,
      passHours: await getSetting('pass_hours', 48),
      mqtt: { url: ctx.mqttPublicUrl || '', state: ctx.remote ? ctx.remote.state() : 'off' },
      mail: mail.status(),
      backendEnv: await backendEnv(),
      terminal: { publicKey: terminal.publicKey(), user: config.terminal.user },
    });
  }));

  r.patch('/setup', requirePermission('setup.manage'), requirePerson, wrap(async (req, res) => {
    if (req.body?.passHours !== undefined) {
      const h = Number(req.body.passHours);
      if (!Number.isInteger(h) || h < 1 || h > 720) throw httpError(400, 'pass validity: 1 to 720 hours');
      await setSetting('pass_hours', h);
    }
    await audit(req.user.username, 'setup.changed', req.body || {});
    res.json({ passHours: await getSetting('pass_hours', 48) });
  }));

  // Proves the SMTP settings work; goes to the address given or the signed-in person's own
  r.post('/setup/test-email', requirePermission('setup.manage'), requirePerson, wrap(async (req, res) => {
    const to = String(req.body?.to || req.user.email || '').trim();
    if (!to) throw httpError(400, 'enter an address to send the test to');
    const r = await mail.send({ to, ...mail.testMessage(req.user.username) });
    await audit(req.user.username, r.sent ? 'setup.test_email_sent' : 'setup.test_email_failed', { to, ...(r.error ? { error: r.error } : {}) });
    if (!r.sent) throw httpError(502, `email not sent: ${r.error}`);
    res.json({ sent: true, to });
  }));

  r.post('/setup/rotate-register-token', requirePermission('setup.manage'), requirePerson, wrap(async (req, res) => {
    await setSetting('register_token', crypto.randomBytes(24).toString('hex'));
    await audit(req.user.username, 'setup.register_token_rotated', {});
    res.json({ backendEnv: await backendEnv() });
  }));

  // ------------------------------------------------------------- audit log

  r.get('/audit', requirePermission('audit.view'), wrap(async (req, res) => {
    let scope = homeScope(req.user);
    if (req.query.homeId) {
      const id = intParam(req.query.homeId, 'homeId');
      assertHome(req.user, id);
      scope = [id];
    }
    res.json(await auditList({ homeIds: scope, limit: Number(req.query.limit) || 200 }));
  }));

  // ------------------------------------------------------------- labels

  // The print page opens in a new tab without the bearer token, so it gets a one-time ticket
  const tickets = new Map();
  r.post('/labels', requirePermission('pis.labels'), requirePerson, wrap(async (req, res) => {
    const serials = Array.isArray(req.body?.serials) ? req.body.serials.map(String) : [];
    const ticket = crypto.randomBytes(18).toString('base64url');
    for (const [k, t] of tickets) if (t.expires < Date.now()) tickets.delete(k);
    tickets.set(ticket, { serials, expires: Date.now() + 60_000 });
    res.json({ url: `/labels?ticket=${ticket}` });
  }));

  const labelsPage = wrap(async (req, res) => {
    const t = tickets.get(String(req.query.ticket || ''));
    tickets.delete(String(req.query.ticket || ''));
    if (!t || t.expires < Date.now()) {
      return res.status(403).type('text/plain').send('This label link has expired. Open it again from the dashboard.');
    }
    const rows = (await devices.list({ status: t.serials.length ? null : 'approved' }))
      .filter(d => !t.serials.length || t.serials.includes(d.serial))
      .map(d => ({ serial: d.serial, name: d.name }));
    res.set({
      'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:",
    }).type('html').send(labelsHtml(rows));
  });

  return { router: r, labelsPage };
};
