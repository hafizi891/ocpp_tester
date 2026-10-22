'use strict';

// Homes and everything that belongs to one: chargers, sessions, cards, car profiles, solar.
// Every handler checks the home against the caller first (auth/access.js).

const express    = require('express');
const homes      = require('../db/homes');
const chargers   = require('../db/chargers');
const sessionsDb = require('../db/sessions');
const tags       = require('../db/tags');
const profiles   = require('../db/profiles');
const devices    = require('../db/devices');
const users      = require('../db/users');
const ocppDb     = require('../db/ocpp');
const { audit }  = require('../db/misc');
const P          = require('../ocpp/profiles');
const { applyLimit } = require('../ocpp/limits');
const { hashPassword, newPassword } = require('../auth/crypto');
const { homeScope, assertHome, ownCardOnly, requirePermission, requirePerson } = require('../auth/access');
const { wrap, intParam, optionalString, httpError } = require('./util');

const TAG_STATUSES = ['Accepted', 'Blocked', 'Expired', 'Invalid', 'ConcurrentTx'];

module.exports = function homeRoutes(ctx) {
  const r = express.Router();
  const { hub, solar } = ctx;

  // ------------------------------------------------------------- helpers

  async function loadHome(req) {
    const id = intParam(req.params.homeId, 'home id');
    assertHome(req.user, id);
    const home = await homes.get(id);
    if (!home) throw httpError(404, 'home not found');
    return home;
  }

  function chargerFor(user, id) {
    const c = hub.get(id);
    if (!c) throw httpError(404, 'charger not found');
    assertHome(user, c.homeId);
    return c;
  }
  const loadCharger = req => chargerFor(req.user, req.params.chargerId);

  // Drivers only ever see sessions of their own card
  const ownTag = user => (ownCardOnly(user) ? user.idTag || '\u0000none' : undefined);

  function homeBody(b, partial) {
    const out = {
      name: optionalString(b.name, 80, 'name'),
      address: optionalString(b.address, 200, 'address'),
      timezone: optionalString(b.timezone, 64, 'timezone'),
      tariffPerKwh: b.tariffPerKwh === undefined ? undefined : Number(b.tariffPerKwh),
      openAuth: b.openAuth === undefined ? undefined : Boolean(b.openAuth),
      leeNumber: homes.normalLeeNumber(b.leeNumber),
    };
    if (out.leeNumber === null) throw httpError(400, 'Lee number: letters and digits, with . _ / - or spaces inside, up to 32');
    if (!partial && !out.name) throw httpError(400, 'name is required');
    if (out.name === '') throw httpError(400, 'name cannot be empty');
    if (out.tariffPerKwh !== undefined && !(out.tariffPerKwh >= 0 && out.tariffPerKwh < 100)) throw httpError(400, 'tariff must be 0 to 100 RM per kWh');
    if (out.timezone) {
      try { new Intl.DateTimeFormat('en', { timeZone: out.timezone }); } catch { throw httpError(400, 'unknown time zone'); }
    }
    return out;
  }

  // ------------------------------------------------------------- homes

  r.get('/homes', wrap(async (req, res) => {
    res.json(await homes.list(homeScope(req.user)));
  }));

  r.get('/homes/:homeId', wrap(async (req, res) => {
    const home = await loadHome(req);
    const [pi] = await devices.list({ homeIds: [home.id], status: 'approved' });
    const p = pi && ctx.remote ? ctx.remote.presence(pi.serial) : null;
    res.json({ ...home, pi: pi ? { serial: pi.serial, name: pi.name, online: p ? p.online : null, since: p?.since || null } : null });
  }));

  // The Lee number belongs to one home only
  async function assertLeeFree(leeNumber, homeId = null) {
    if (!leeNumber) return;
    const other = await homes.getByLeeNumber(leeNumber);
    if (other && other.id !== homeId) throw httpError(409, `Lee number ${leeNumber} is already used by home "${other.name}"`);
  }

  r.post('/homes', requirePermission('homes.manage'), wrap(async (req, res) => {
    const body = homeBody(req.body || {}, false);
    await assertLeeFree(body.leeNumber);
    const home = await homes.create(body);
    await audit(req.user.username, 'home.created', { name: home.name, leeNumber: home.leeNumber || null }, home.id);
    res.status(201).json(home);
  }));

  r.patch('/homes/:homeId', requirePermission('homes.manage'), wrap(async (req, res) => {
    const home = await loadHome(req);
    const body = homeBody(req.body || {}, true);
    await assertLeeFree(body.leeNumber, home.id);
    const updated = await homes.update(home.id, body);
    await audit(req.user.username, 'home.updated', req.body || {}, home.id);
    res.json(updated);
  }));

  // The code homeowners sign up with in the EV Charging app (null = sign-up is off)
  r.get('/homes/:homeId/join-code', requirePermission('homes.join_code'), wrap(async (req, res) => {
    const home = await loadHome(req);
    res.json({ joinCode: await homes.joinCode(home.id) });
  }));

  // A new code (the old one stops working; accounts already made stay), or { off: true }
  r.post('/homes/:homeId/join-code', requirePermission('homes.manage'), requirePerson, wrap(async (req, res) => {
    const home = await loadHome(req);
    const off = req.body?.off === true;
    const joinCode = await homes.setJoinCode(home.id, { off });
    await audit(req.user.username, off ? 'home.join_code_off' : 'home.join_code_new', {}, home.id);
    res.json({ joinCode });
  }));

  r.delete('/homes/:homeId', requirePermission('homes.delete'), wrap(async (req, res) => {
    const home = await loadHome(req);
    const result = await homes.remove(home.id);
    if (!result.ok) throw httpError(409, result.reason);
    await audit(req.user.username, 'home.removed', { name: home.name });
    res.json({ ok: true });
  }));

  // Every visible home with its chargers, Pi and latest activity, for the fleet view
  r.get('/fleet', wrap(async (req, res) => {
    const scope = homeScope(req.user);
    const [homeRows, pis, last] = await Promise.all([
      homes.list(scope), devices.list({ homeIds: scope, status: 'approved' }), sessionsDb.lastPerCharger(scope),
    ]);
    const tag = ownTag(req.user);
    res.json({
      remote: ctx.remote ? ctx.remote.state() : 'off',
      homes: homeRows.map(h => {
        const list = hub.list([h.id]).map(c => {
          const s = last.get(c.id);
          return { ...c, lastSession: s && (!tag || s.idTag === tag) ? s : null };
        });
        const pi = pis.find(d => d.homeId === h.id);
        const p = pi && ctx.remote ? ctx.remote.presence(pi.serial) : null;
        return {
          ...h,
          chargers: list,
          pi: pi ? { serial: pi.serial, name: pi.name, online: p ? p.online : null, since: p?.since || null } : null,
          online: list.filter(c => c.connectionState === 'connected').length,
          faults: list.filter(c => c.status === 'fault').length,
          charging: list.filter(c => c.status === 'active').length,
        };
      }),
    });
  }));

  // ------------------------------------------------------------- chargers

  r.get('/chargers', wrap(async (req, res) => {
    let scope = homeScope(req.user);
    if (req.query.homeId) {
      const id = intParam(req.query.homeId, 'homeId');
      assertHome(req.user, id);
      scope = [id];
    }
    res.json(hub.list(scope));
  }));

  r.get('/chargers/:chargerId', wrap(async (req, res) => {
    res.json(hub.view(loadCharger(req)));
  }));

  // The password is shown once; the charger is configured with it (Basic Auth)
  r.post('/chargers', requirePermission('chargers.manage'), wrap(async (req, res) => {
    const b = req.body || {};
    const id = String(b.id || '').trim();
    if (!/^[A-Za-z0-9._-]{1,48}$/.test(id)) throw httpError(400, 'charger id: 1-48 letters, digits, dot, dash or underscore (the OCPP identity)');
    const homeId = intParam(b.homeId, 'homeId');
    if (!(await homes.get(homeId))) throw httpError(400, 'unknown home');
    const maxKw = b.maxKw === undefined ? ctx.defaultMaxKw : Number(b.maxKw);
    if (!(maxKw > 0 && maxKw <= 350)) throw httpError(400, 'max kW must be between 0 and 350');
    const password = newPassword();
    await chargers.create({ id, homeId, name: optionalString(b.name, 80, 'name') || id, maxKw, passwordHash: hashPassword(password) });
    await hub.reload(id);
    await audit(req.user.username, 'charger.created', { id }, homeId);
    res.status(201).json({ charger: hub.view(hub.get(id)), password, url: `${ctx.ocppUrl}/${id}` });
  }));

  r.patch('/chargers/:chargerId', requirePermission('chargers.manage'), wrap(async (req, res) => {
    const c = loadCharger(req);
    const b = req.body || {};
    const maxKw = b.maxKw === undefined ? undefined : Number(b.maxKw);
    if (maxKw !== undefined && !(maxKw > 0 && maxKw <= 350)) throw httpError(400, 'max kW must be between 0 and 350');
    const homeId = b.homeId === undefined ? undefined : intParam(b.homeId, 'homeId');
    if (homeId !== undefined && !(await homes.get(homeId))) throw httpError(400, 'unknown home');
    await chargers.update(c.id, { name: optionalString(b.name, 80, 'name') || undefined, maxKw, homeId });
    await hub.reload(c.id);
    await audit(req.user.username, 'charger.updated', b, homeId ?? c.homeId);
    res.json(hub.view(hub.get(c.id)));
  }));

  r.post('/chargers/:chargerId/password', requirePermission('chargers.manage'), requirePerson, wrap(async (req, res) => {
    const c = loadCharger(req);
    const password = newPassword();
    await chargers.setPassword(c.id, hashPassword(password));
    await hub.reload(c.id);
    hub.disconnect(c.id);
    await audit(req.user.username, 'charger.password_reset', { id: c.id }, c.homeId);
    res.json({ password, url: `${ctx.ocppUrl}/${c.id}` });
  }));

  r.delete('/chargers/:chargerId', requirePermission('chargers.manage'), wrap(async (req, res) => {
    const c = loadCharger(req);
    await chargers.remove(c.id);
    await hub.reload(c.id);
    await audit(req.user.username, 'charger.removed', { id: c.id }, c.homeId);
    res.json({ ok: true });
  }));

  // Send any OCPP 1.6 command. wait=true waits for the charger's answer (refused while offline);
  // otherwise it is queued and may be delivered when the charger reconnects (within CMD_PENDING_TTL_S).
  r.post('/chargers/:chargerId/commands', requirePermission('chargers.maintain'), wrap(async (req, res) => {
    const c = loadCharger(req);
    const action = String(req.body?.action || '');
    if (!/^[A-Za-z]{3,40}$/.test(action)) throw httpError(400, 'action is required');
    const payload = req.body?.payload && typeof req.body.payload === 'object' ? req.body.payload : {};
    audit(req.user.username, `ocpp.${action}`, { charger: c.id }, c.homeId).catch(() => {});
    if (req.body?.wait) {
      return res.json(await hub.request(c.id, action, payload, { requestedBy: req.user.username }));
    }
    res.status(202).json(hub.send(c.id, action, payload, { requestedBy: req.user.username }));
  }));

  r.get('/chargers/:chargerId/commands', requirePermission('ocpp.log'), wrap(async (req, res) => {
    const c = loadCharger(req);
    res.json(await ocppDb.listCommands([c.id], Number(req.query.limit) || 80));
  }));

  r.get('/chargers/:chargerId/messages', requirePermission('ocpp.log'), wrap(async (req, res) => {
    const c = loadCharger(req);
    res.json(await ocppDb.listMessages([c.id], Number(req.query.limit) || 80));
  }));

  // ------------------------------------------------------------- sessions and energy

  r.get('/sessions', wrap(async (req, res) => {
    let scope = homeScope(req.user);
    if (req.query.homeId) {
      const id = intParam(req.query.homeId, 'homeId');
      assertHome(req.user, id);
      scope = [id];
    }
    if (req.query.chargerId) chargerFor(req.user, String(req.query.chargerId));
    const rows = await sessionsDb.list({
      homeIds: scope, chargerId: req.query.chargerId ? String(req.query.chargerId) : undefined,
      idTag: ownTag(req.user), from: req.query.from || undefined, to: req.query.to || undefined,
      limit: Number(req.query.limit) || 200,
    });
    // Show the driver's name where the card belongs to an account
    const names = new Map();
    for (const h of new Set(rows.map(s => s.homeId))) names.set(h, await users.namesByTag(h));
    res.json(rows.map(s => ({ ...s, user: names.get(s.homeId)?.get(s.idTag) || s.idTag })));
  }));

  r.post('/sessions/:id/force-close', requirePermission('sessions.fix'), wrap(async (req, res) => {
    const s = await sessionsDb.get(intParam(req.params.id, 'session id'));
    if (!s) throw httpError(404, 'session not found');
    assertHome(req.user, s.homeId);
    const done = await hub.forceClose(s.id);
    await audit(req.user.username, 'session.force_closed', { id: s.id, charger: s.chargerId }, s.homeId);
    res.json(done);
  }));

  r.get('/homes/:homeId/stats', wrap(async (req, res) => {
    const home = await loadHome(req);
    const tag = ownTag(req.user);
    const midnight = new Date(P.localMidnightIso(home.timezone));
    const list = hub.list([home.id]);
    const online = list.filter(c => c.connectionState === 'connected');
    let t;
    if (tag) {
      const all = await sessionsDb.list({ homeIds: [home.id], idTag: tag, limit: 2000 });
      const today = all.filter(s => new Date(s.startedAt) >= midnight);
      t = {
        kwh_since: today.reduce((x, s) => x + s.energyKwh, 0), amount_since: today.reduce((x, s) => x + s.amount, 0),
        kwh_all: all.reduce((x, s) => x + s.energyKwh, 0), amount_all: all.reduce((x, s) => x + s.amount, 0),
        active: all.filter(s => s.status === 'charging').length,
      };
    } else {
      t = await sessionsDb.totals([home.id], midnight);
    }
    res.json({
      activeSessions: t.active,
      totalKwhToday: +t.kwh_since.toFixed(1),
      costToday: +t.amount_since.toFixed(2),
      totalKwhAllTime: +t.kwh_all.toFixed(1),
      costAllTime: +t.amount_all.toFixed(2),
      chargers: list.length,
      online: online.length,
      faults: list.filter(c => c.status === 'fault').length,
    });
  }));

  r.get('/homes/:homeId/energy', wrap(async (req, res) => {
    const home = await loadHome(req);
    const days = Math.max(1, Math.min(400, Number(req.query.days) || 30));
    res.json({ timezone: home.timezone, tariffPerKwh: home.tariffPerKwh, days: await sessionsDb.daily(home.id, home.timezone, days, ownTag(req.user) || null) });
  }));

  // ------------------------------------------------------------- RFID cards

  r.get('/homes/:homeId/id-tags', requirePermission('cards.view'), wrap(async (req, res) => {
    res.json(await tags.list((await loadHome(req)).id));
  }));

  r.put('/homes/:homeId/id-tags/:idTag', requirePermission('cards.manage'), wrap(async (req, res) => {
    const home = await loadHome(req);
    const idTag = String(req.params.idTag).trim();
    const b = req.body || {};
    if (!idTag || idTag.length > 20) throw httpError(400, 'card ID must be 1-20 characters (OCPP limit)');
    const status = b.status || 'Accepted';
    if (!TAG_STATUSES.includes(status)) throw httpError(400, `status must be one of ${TAG_STATUSES.join(', ')}`);
    const tag = await tags.upsert(home.id, {
      idTag, status, expiryDate: b.expiryDate || null,
      parentIdTag: optionalString(b.parentIdTag, 20, 'parent card') || null, note: optionalString(b.note, 200, 'note') || '',
    });
    await audit(req.user.username, 'card.saved', { idTag, status }, home.id);
    await ctx.cardSync?.homeChanged(home.id);
    res.json(tag);
  }));

  r.delete('/homes/:homeId/id-tags/:idTag', requirePermission('cards.manage'), wrap(async (req, res) => {
    const home = await loadHome(req);
    if (!(await tags.remove(home.id, req.params.idTag))) throw httpError(404, 'card not found');
    await audit(req.user.username, 'card.removed', { idTag: req.params.idTag }, home.id);
    await ctx.cardSync?.homeChanged(home.id);
    res.json({ ok: true });
  }));

  // ------------------------------------------------------------- car profiles

  function carBody(b) {
    const name = optionalString(b.name, 60, 'name');
    const maxKw = Number(b.maxKw);
    if (!name) throw httpError(400, 'name is required');
    if (!(maxKw > 0 && maxKw <= 350)) throw httpError(400, 'max kW must be between 0 and 350');
    const schedule = b.schedule || { type: 'always' };
    if (!['always', 'daily', 'once'].includes(schedule.type)) throw httpError(400, "schedule type must be 'always', 'daily' or 'once'");
    if (schedule.type === 'daily' && !(/^\d{2}:\d{2}$/.test(schedule.start) && /^\d{2}:\d{2}$/.test(schedule.end))) {
      throw httpError(400, 'daily schedule needs start and end as HH:MM');
    }
    if (schedule.type === 'once' && !(Date.parse(schedule.from) && Date.parse(schedule.to))) {
      throw httpError(400, 'one-off schedule needs from and to dates');
    }
    return { name, maxKw, phases: Number(b.phases) === 1 ? 1 : 3, color: optionalString(b.color, 20, 'color') || null, schedule };
  }

  async function loadCarProfile(req, home) {
    const p = await profiles.getCar(intParam(req.params.profileId, 'profile id'));
    if (!p || p.homeId !== home.id) throw httpError(404, 'car profile not found');
    return p;
  }

  r.get('/homes/:homeId/car-profiles', requirePermission('profiles.view'), wrap(async (req, res) => {
    res.json(await profiles.listCar((await loadHome(req)).id));
  }));

  r.post('/homes/:homeId/car-profiles', requirePermission('profiles.manage'), wrap(async (req, res) => {
    const home = await loadHome(req);
    const p = await profiles.insertCar(home.id, carBody(req.body || {}));
    await audit(req.user.username, 'car_profile.created', { name: p.name }, home.id);
    res.status(201).json(p);
  }));

  r.put('/homes/:homeId/car-profiles/:profileId', requirePermission('profiles.manage'), wrap(async (req, res) => {
    const home = await loadHome(req);
    const p = await loadCarProfile(req, home);
    res.json(await profiles.updateCar(p.id, carBody(req.body || {})));
  }));

  r.delete('/homes/:homeId/car-profiles/:profileId', requirePermission('profiles.manage'), wrap(async (req, res) => {
    const home = await loadHome(req);
    const p = await loadCarProfile(req, home);
    await profiles.deleteCar(p.id);
    await audit(req.user.username, 'car_profile.removed', { name: p.name }, home.id);
    res.json({ ok: true });
  }));

  r.post('/homes/:homeId/car-profiles/:profileId/apply', requirePermission('profiles.apply'), wrap(async (req, res) => {
    const home = await loadHome(req);
    const p = await loadCarProfile(req, home);
    const list = hub.list([home.id]);
    const chargerId = req.body?.chargerId || (list.length === 1 ? list[0].id : null);
    if (!chargerId) throw httpError(400, 'chargerId is required when the home has more than one charger');
    const c = list.find(x => x.id === chargerId);
    if (!c) throw httpError(404, 'charger not found in this home');
    const problem = P.carProfileProblem(p);
    if (problem) throw httpError(400, problem);
    // For new sessions and for the session charging now (ocpp/limits.js)
    const result = await applyLimit(hub, c.id, P.carProfilePayload(p, home.timezone), { requestedBy: req.user.username });
    await audit(req.user.username, 'car_profile.applied', { name: p.name, charger: c.id }, home.id);
    res.json({ reply: { status: result.status }, running: result.running });
  }));

  // ------------------------------------------------------------- solar

  r.get('/homes/:homeId/solar', requirePermission('solar.view'), wrap(async (req, res) => {
    res.json(solar.get((await loadHome(req)).id));
  }));

  r.post('/homes/:homeId/solar', requirePermission('solar.manage'), wrap(async (req, res) => {
    const home = await loadHome(req);
    const result = await solar.update(home.id, req.body || {});
    await audit(req.user.username, 'solar.updated', req.body || {}, home.id);
    res.json(result);
  }));

  r.post('/homes/:homeId/solar/manual', requirePermission('solar.manage'), wrap(async (req, res) => {
    res.json(await solar.setManual((await loadHome(req)).id, req.body?.kw));
  }));

  r.post('/homes/:homeId/solar/clear', requirePermission('solar.manage'), wrap(async (req, res) => {
    const home = await loadHome(req);
    await audit(req.user.username, 'solar.cleared', {}, home.id);
    res.json(await solar.clear(home.id));
  }));

  return r;
};
