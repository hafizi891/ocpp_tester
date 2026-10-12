'use strict';

// Staff administration: user accounts, Pi approval, server setup, audit log, labels.

const crypto  = require('crypto');
const express = require('express');
const users   = require('../db/users');
const homes   = require('../db/homes');
const devices = require('../db/devices');
const { getSetting, setSetting, audit, auditList } = require('../db/misc');
const signing = require('../auth/signing');
const { hashPassword, newPassword } = require('../auth/crypto');
const { requireAdmin, requireStaff, homeScope } = require('../auth/access');
const { wrap, intParam, httpError } = require('./util');
const { labelsHtml } = require('./labels');

const USERNAME = /^[A-Za-z0-9._-]{2,32}$/;
const ROLES = ['admin', 'read', 'driver'];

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

  function checkCard(role, idTag) {
    if (idTag && idTag.length > 20) throw httpError(400, 'card ID is at most 20 characters (OCPP limit)');
    if (role === 'driver' && !idTag) throw httpError(400, 'drivers need a charging card ID');
  }

  r.get('/users', requireAdmin, wrap(async (req, res) => res.json(await users.list())));

  r.post('/users', requireAdmin, wrap(async (req, res) => {
    const b = req.body || {};
    const username = String(b.username || '').trim();
    const role = String(b.role || 'driver');
    const idTag = String(b.idTag || '').trim();
    if (!USERNAME.test(username)) throw httpError(400, 'username: 2-32 letters, digits, dot, dash or underscore');
    if (!ROLES.includes(role)) throw httpError(400, 'role must be admin, read or driver');
    checkCard(role, idTag);
    const homeIds = (await homeList(b.homes)) || [];
    if (role === 'driver' && !homeIds.length) throw httpError(400, 'link the driver to at least one home');
    const typed = String(b.password || '');
    if (typed && typed.length < 10) throw httpError(400, 'password: at least 10 characters');
    const password = typed || newPassword();
    await users.create({ username, role, passwordHash: hashPassword(password), idTag, homes: homeIds });
    await audit(req.user.username, 'user.created', { username, role, idTag: idTag || null, homes: homeIds });
    res.status(201).json({ user: await users.get(username), password: typed ? null : password });
  }));

  r.patch('/users/:username', requireAdmin, wrap(async (req, res) => {
    const target = await users.get(req.params.username);
    if (!target) throw httpError(404, 'unknown user');
    const b = req.body || {};
    const role = b.role !== undefined ? String(b.role) : target.role;
    if (!ROLES.includes(role)) throw httpError(400, 'role must be admin, read or driver');
    if (target.username === req.user.username && role !== 'admin') throw httpError(400, 'you cannot remove your own admin role');
    const idTag = b.idTag !== undefined ? String(b.idTag).trim() : target.idTag;
    checkCard(role, idTag);
    const homeIds = await homeList(b.homes);
    if (role === 'driver' && !(homeIds ?? target.homes).length) throw httpError(400, 'link the driver to at least one home');
    await users.update(target.username, { role, idTag, homes: homeIds });
    await audit(req.user.username, 'user.updated', { username: target.username, role, idTag: idTag || null, homes: homeIds });
    res.json({ user: await users.get(target.username) });
  }));

  r.post('/users/:username/password', requireAdmin, wrap(async (req, res) => {
    const target = await users.get(req.params.username);
    if (!target) throw httpError(404, 'unknown user');
    const password = newPassword();
    await users.setPassword(target.username, hashPassword(password));
    await audit(req.user.username, 'user.password_reset', { username: target.username });
    res.json({ password });
  }));

  r.delete('/users/:username', requireAdmin, wrap(async (req, res) => {
    if (req.params.username === req.user.username) throw httpError(400, 'you cannot remove your own account');
    if (!(await users.remove(req.params.username))) throw httpError(404, 'unknown user');
    await audit(req.user.username, 'user.removed', { username: req.params.username });
    res.json({ ok: true });
  }));

  // ------------------------------------------------------------- Raspberry Pis

  const presence = serial => (ctx.remote ? ctx.remote.presence(serial) : null);

  r.get('/devices', requireStaff, wrap(async (req, res) => {
    const rows = await devices.list();
    res.json({
      remote: ctx.remote ? ctx.remote.state() : 'off',
      devices: rows.map(d => ({ ...d, online: ctx.remote ? Boolean(presence(d.serial)?.online) : null, since: presence(d.serial)?.since || null })),
    });
  }));

  // Approve one Pi (serial) or every pending one ('all'). homeId puts it in a home;
  // newHome: true makes a home named after the Pi.
  r.post('/devices/:serial/approve', requireAdmin, wrap(async (req, res) => {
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

  r.patch('/devices/:serial', requireAdmin, wrap(async (req, res) => {
    const homeId = req.body?.homeId === null ? null : intParam(req.body?.homeId, 'homeId');
    if (homeId !== null && !(await homes.get(homeId))) throw httpError(400, 'unknown home');
    if (!(await devices.setHome(req.params.serial, homeId))) throw httpError(404, 'unknown Pi');
    await audit(req.user.username, 'device.moved', { serial: req.params.serial, homeId });
    res.json(await devices.get(req.params.serial));
  }));

  r.delete('/devices/:serial', requireAdmin, wrap(async (req, res) => {
    if (!(await devices.remove(req.params.serial))) throw httpError(404, 'unknown Pi');
    await audit(req.user.username, 'device.removed', { serial: req.params.serial });
    res.json({ ok: true });
  }));

  // Pi commands (pi.health etc.) from the dashboard, through the MQTT link
  r.post('/devices/:serial/commands', requireAdmin, wrap(async (req, res) => {
    if (!ctx.remote) throw httpError(503, 'remote link to the Pis is not set up on this server');
    const d = await devices.get(req.params.serial);
    if (!d || d.status !== 'approved') throw httpError(404, 'unknown Pi');
    const cmd = req.body || {};
    if (typeof cmd.cmd !== 'string' || !/^(pi|wifi)\./.test(cmd.cmd)) throw httpError(400, 'only pi.* and wifi.* commands go to the Pi');
    const { status, body } = await ctx.remote.command(d.serial, { user: req.user.username, role: req.user.role, id_tag: req.user.idTag || '' }, cmd);
    res.status(status).json(body);
  }));

  // ------------------------------------------------------------- setup

  // The file each Pi needs next to ble_wifi/install.sh
  async function backendEnv() {
    return [
      '# Generated by the CPMS server: copy next to ble_wifi/install.sh',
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

  r.get('/setup', requireAdmin, wrap(async (req, res) => {
    res.json({
      publicUrl: ctx.publicUrl,
      ocppUrl: ctx.ocppUrl,
      passHours: await getSetting('pass_hours', 48),
      mqtt: { url: ctx.mqttPublicUrl || '', state: ctx.remote ? ctx.remote.state() : 'off' },
      backendEnv: await backendEnv(),
    });
  }));

  r.patch('/setup', requireAdmin, wrap(async (req, res) => {
    if (req.body?.passHours !== undefined) {
      const h = Number(req.body.passHours);
      if (!Number.isInteger(h) || h < 1 || h > 720) throw httpError(400, 'pass validity: 1 to 720 hours');
      await setSetting('pass_hours', h);
    }
    await audit(req.user.username, 'setup.changed', req.body || {});
    res.json({ passHours: await getSetting('pass_hours', 48) });
  }));

  r.post('/setup/rotate-register-token', requireAdmin, wrap(async (req, res) => {
    await setSetting('register_token', crypto.randomBytes(24).toString('hex'));
    await audit(req.user.username, 'setup.register_token_rotated', {});
    res.json({ backendEnv: await backendEnv() });
  }));

  // ------------------------------------------------------------- audit log

  r.get('/audit', requireStaff, wrap(async (req, res) => {
    let scope = homeScope(req.user);
    if (req.query.homeId) scope = [intParam(req.query.homeId, 'homeId')];
    res.json(await auditList({ homeIds: scope, limit: Number(req.query.limit) || 200 }));
  }));

  // ------------------------------------------------------------- labels

  // The print page opens in a new tab without the bearer token, so it gets a one-time ticket
  const tickets = new Map();
  r.post('/labels', requireAdmin, wrap(async (req, res) => {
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
