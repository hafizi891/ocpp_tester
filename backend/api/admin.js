'use strict';

// Staff administration: user accounts, server setup, audit log.

const express = require('express');
const users   = require('../db/users');
const homes   = require('../db/homes');
const { audit, auditList, auditCount, getSetting, setSetting } = require('../db/misc');
const { hashPassword, newPassword } = require('../auth/crypto');
const { requirePermission, requirePerson, homeScope, assertHome } = require('../auth/access');
const { ROLES, ROLE_LABELS, canManageRole } = require('../auth/permissions');
const { wrap, intParam, httpError } = require('./util');
const mail = require('../mail');

const USERNAME = /^[A-Za-z0-9._-]{2,32}$/;

module.exports = function adminRoutes(ctx) {
  const r = express.Router();

  // users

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

  // setup

  r.get('/setup', requirePermission('setup.manage'), requirePerson, wrap(async (req, res) => {
    res.json({
      publicUrl: ctx.publicUrl,
      ocppUrl: ctx.ocppUrl,
      mail: mail.status(),
      meterTestTools: await getSetting('meter_test_tools', false) === true,
    });
  }));

  // Meter keys and typed-in readings on the Site limit tab: off by default, they are for testing
  r.patch('/setup', requirePermission('setup.manage'), requirePerson, wrap(async (req, res) => {
    const on = req.body?.meterTestTools;
    if (typeof on !== 'boolean') throw httpError(400, 'meterTestTools must be true or false');
    await setSetting('meter_test_tools', on);
    await audit(req.user.username, 'setup.meter_test_tools', { on });
    res.json({ meterTestTools: on });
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

  // audit log

  // Kinds of activity for the filter (action key prefixes)
  const AUDIT_KINDS = {
    signin: ['login', 'password.', 'signup.'],
    accounts: ['user.'],
    homes: ['home.'],
    chargers: ['charger.', 'session.'],
    commands: ['ocpp.', 'cpms.', 'driver.'],
    cards: ['card.', 'user.card_'],
    profiles: ['car_profile.'],
    sitelimit: ['load.'],
    setup: ['setup.'],
  };
  // An exact time from the browser (it knows the person's time zone, so "today" starts at their midnight)
  const time = (v, name) => {
    if (!v) return null;
    const t = Date.parse(String(v));
    if (!Number.isFinite(t)) throw httpError(400, `${name}: a date and time, e.g. 2026-11-05T16:00:00.000Z`);
    return new Date(t).toISOString();
  };

  // The same filters for the list and its count, from the query string
  function auditQuery(req) {
    let scope = homeScope(req.user);
    if (req.query.homeId) {
      const id = intParam(req.query.homeId, 'homeId');
      assertHome(req.user, id);
      scope = [id];
    }
    const kind = req.query.kind ? String(req.query.kind) : null;
    if (kind && !AUDIT_KINDS[kind]) throw httpError(400, `kind: one of ${Object.keys(AUDIT_KINDS).join(', ')}`);
    return {
      homeIds: scope,
      prefixes: kind ? AUDIT_KINDS[kind] : null,
      actor: req.query.actor ? String(req.query.actor).slice(0, 64) : null,
      from: time(req.query.from, 'from'),
      to: time(req.query.to, 'to'),
      q: req.query.q ? String(req.query.q).trim().slice(0, 80) || null : null,
    };
  }
  r.get('/audit', requirePermission('audit.view'), wrap(async (req, res) => {
    const before = req.query.before ? intParam(req.query.before, 'before') : null;
    const offset = req.query.offset === undefined || req.query.offset === '0' ? 0 : intParam(req.query.offset, 'offset');
    res.json(await auditList({ ...auditQuery(req), limit: Number(req.query.limit) || 200, before, offset }));
  }));
  r.get('/audit/count', requirePermission('audit.view'), wrap(async (req, res) => {
    res.json({ total: await auditCount(auditQuery(req)) });
  }));

  return r;
};
