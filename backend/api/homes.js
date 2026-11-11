'use strict';

// Homes and everything that belongs to one: chargers, sessions, cards, car profiles, site limit.
// Every handler checks the home against the caller first (auth/access.js).

const express    = require('express');
const homes      = require('../db/homes');
const chargers   = require('../db/chargers');
const sessionsDb = require('../db/sessions');
const tags       = require('../db/tags');
const profiles   = require('../db/profiles');
const users      = require('../db/users');
const ocppDb     = require('../db/ocpp');
const { audit }  = require('../db/misc');
const P          = require('../ocpp/profiles');
const { applyLimit } = require('../ocpp/limits');
const { applyPlan } = require('../ocpp/planService');
const { hashPassword, newPassword, randomToken, sha256 } = require('../auth/crypto');
const apiKeys    = require('../db/apiKeys');
const { API_KEY_PREFIX } = require('../auth/sessions');
const { homeScope, assertHome, ownCardOnly, requirePermission, requirePerson, seesAllHomes } = require('../auth/access');
const { wrap, intParam, optionalString, httpError, sendCsv } = require('./util');
const commissioning = require('../ocpp/commissioning');

const TAG_STATUSES = ['Accepted', 'Blocked', 'Expired', 'Invalid', 'ConcurrentTx'];

module.exports = function homeRoutes(ctx) {
  const r = express.Router();
  const { hub } = ctx;

  // ------------------------------------------------------------- helpers

  // The phases a charger is wired for: 1 or 3 (undefined: not given)
  function phasesParam(v) {
    if (v === undefined || v === null || v === '') return undefined;
    if (![1, 3].includes(Number(v))) throw httpError(400, 'phases must be 1 or 3');
    return Number(v);
  }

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
  const ownTag = user => (ownCardOnly(user) ? user.idTag || null : undefined);

  function homeBody(b, partial) {
    const out = {
      name: optionalString(b.name, 80, 'name'),
      address: optionalString(b.address, 200, 'address'),
      timezone: optionalString(b.timezone, 64, 'timezone'),
      tariffPerKwh: b.tariffPerKwh === undefined ? undefined : Number(b.tariffPerKwh),
      openAuth: b.openAuth === undefined ? undefined : Boolean(b.openAuth),
      leeNumber: homes.normalLeeNumber(b.leeNumber),
      stationCode: b.stationCode === undefined ? undefined : String(b.stationCode ?? '').trim(),
    };
    if (out.stationCode && !/^[A-Za-z0-9=_.:-]{1,64}$/.test(out.stationCode)) throw httpError(400, 'station code: letters, digits and = _ . : - (e.g. NE=103103854)');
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
    res.json(await loadHome(req));
  }));

  // The Lee number belongs to one home only
  // One station, one home: a second home on the same station would read the same meter
  async function assertStationFree(stationCode, homeId = null) {
    if (!stationCode) return;
    const other = await homes.getByStationCode(stationCode);
    if (other && other.id !== homeId) throw httpError(409, `station ${stationCode} already belongs to home "${other.name}"`);
  }

  async function assertLeeFree(leeNumber, homeId = null) {
    if (!leeNumber) return;
    const other = await homes.getByLeeNumber(leeNumber);
    if (other && other.id !== homeId) throw httpError(409, `Lee number ${leeNumber} is already used by home "${other.name}"`);
  }

  r.post('/homes', requirePermission('homes.manage'), wrap(async (req, res) => {
    const body = homeBody(req.body || {}, false);
    await assertLeeFree(body.leeNumber);
    await assertStationFree(body.stationCode);
    const home = await homes.create(body);
    await audit(req.user.username, 'home.created', { name: home.name, leeNumber: home.leeNumber || null, stationCode: home.stationCode || null }, home.id);
    res.status(201).json(home);
  }));

  r.patch('/homes/:homeId', requirePermission('homes.manage'), wrap(async (req, res) => {
    const home = await loadHome(req);
    const body = homeBody(req.body || {}, true);
    await assertLeeFree(body.leeNumber, home.id);
    await assertStationFree(body.stationCode, home.id);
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

  // Every visible home with its chargers and latest activity, for the fleet view
  r.get('/fleet', wrap(async (req, res) => {
    const scope = homeScope(req.user);
    const [homeRows, last] = await Promise.all([homes.list(scope), sessionsDb.lastPerCharger(scope)]);
    const tag = ownTag(req.user);
    res.json({
      homes: homeRows.map(h => {
        const list = hub.list([h.id]).map(c => {
          const s = last.get(c.id);
          return { ...c, lastSession: s && (!ownCardOnly(req.user) || (tag && s.idTag === tag)) ? s : null };
        });
        return {
          ...h,
          chargers: list,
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

  // Waiting chargers belong to no home yet, so only callers who see every home may list or reject
  // them (not an API key limited to some homes)
  const allHomesOnly = (req, res, next) => (seesAllHomes(req.user) ? next() : res.status(403).json({ error: 'your account is not allowed to do this' }));

  // Chargers that connected with an unknown ID, waiting for approval (ocpp/pending.js)
  r.get('/pending-chargers', requirePermission('chargers.manage'), allHomesOnly, wrap(async (req, res) => {
    res.json(await ctx.pending.list());
  }));

  // Into a home: it keeps the password it already uses and is accepted when it reconnects
  r.post('/pending-chargers/:chargerId/approve', requirePermission('chargers.manage'), wrap(async (req, res) => {
    const b = req.body || {};
    const homeId = intParam(b.homeId, 'homeId');
    assertHome(req.user, homeId);
    if (!(await homes.get(homeId))) throw httpError(400, 'unknown home');
    const maxKw = b.maxKw === undefined ? ctx.defaultMaxKw : Number(b.maxKw);
    if (!(maxKw > 0 && maxKw <= 350)) throw httpError(400, 'max kW must be between 0 and 350');
    const charger = await ctx.pending.approve(req.params.chargerId, homeId, { name: optionalString(b.name, 80, 'name'), maxKw, phases: phasesParam(b.phases) ?? 3 });
    await audit(req.user.username, 'charger.approved', { id: charger.id }, homeId);
    res.status(201).json(charger);
  }));

  r.post('/pending-chargers/:chargerId/reject', requirePermission('chargers.manage'), allHomesOnly, wrap(async (req, res) => {
    await ctx.pending.reject(req.params.chargerId);
    await audit(req.user.username, 'charger.rejected', { id: req.params.chargerId });
    res.json({ ok: true });
  }));

  // The password is shown once; the charger is configured with it (Basic Auth)
  r.post('/chargers', requirePermission('chargers.manage'), wrap(async (req, res) => {
    const b = req.body || {};
    const id = String(b.id || '').trim();
    if (!/^[A-Za-z0-9._-]{1,48}$/.test(id)) throw httpError(400, 'charger id: 1-48 letters, digits, dot, dash or underscore (the OCPP identity)');
    const homeId = intParam(b.homeId, 'homeId');
    assertHome(req.user, homeId);
    if (!(await homes.get(homeId))) throw httpError(400, 'unknown home');
    const maxKw = b.maxKw === undefined ? ctx.defaultMaxKw : Number(b.maxKw);
    if (!(maxKw > 0 && maxKw <= 350)) throw httpError(400, 'max kW must be between 0 and 350');
    const phases = phasesParam(b.phases) ?? 3;
    const password = newPassword();
    await chargers.create({ id, homeId, name: optionalString(b.name, 80, 'name') || id, maxKw, phases, passwordHash: hashPassword(password) });
    await hub.reload(id);
    await ctx.pending.forget(id);   // a waiting entry for this ID (and its first-seen password) is no longer valid
    await audit(req.user.username, 'charger.created', { id }, homeId);
    res.status(201).json({ charger: hub.view(hub.get(id)), password, url: `${ctx.ocppUrl}/${id}` });
  }));

  r.patch('/chargers/:chargerId', requirePermission('chargers.manage'), wrap(async (req, res) => {
    const c = loadCharger(req);
    const b = req.body || {};
    const maxKw = b.maxKw === undefined ? undefined : Number(b.maxKw);
    if (maxKw !== undefined && !(maxKw > 0 && maxKw <= 350)) throw httpError(400, 'max kW must be between 0 and 350');
    const homeId = b.homeId === undefined ? undefined : intParam(b.homeId, 'homeId');
    if (homeId !== undefined) assertHome(req.user, homeId);
    if (homeId !== undefined && !(await homes.get(homeId))) throw httpError(400, 'unknown home');
    const phases = phasesParam(b.phases);
    await chargers.update(c.id, { name: optionalString(b.name, 80, 'name') || undefined, maxKw, phases, homeId });
    await hub.reload(c.id);
    if (maxKw !== undefined || phases !== undefined) {
      // A manual maximum saved for the old circuit is dropped (it could be above the new one), and
      // the new safety maximum goes to the charger now, not at its next boot
      await profiles.forget(c.id, 'ChargePointMaxProfile');
      hub.sendSafetyMax(c.id);
    }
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

  // Commissioning step 1: every OCPP command the charger must answer, with a verdict each
  r.post('/chargers/:chargerId/commissioning', requirePermission('chargers.maintain'), wrap(async (req, res) => {
    const c = loadCharger(req);
    audit(req.user.username, 'ocpp.commissioning', { charger: c.id }, c.homeId).catch(() => {});
    res.json(await commissioning.runOcppChecks(hub, c.id, req.user.username));
  }));

  r.get('/chargers/:chargerId/commands', requirePermission('ocpp.log'), wrap(async (req, res) => {
    const c = loadCharger(req);
    res.json(await ocppDb.listCommands([c.id], Number(req.query.limit) || 80));
  }));

  r.get('/chargers/:chargerId/messages', requirePermission('ocpp.log'), wrap(async (req, res) => {
    const c = loadCharger(req);
    const rows = await ocppDb.listMessages([c.id], Number(req.query.limit) || 80);
    if (req.query.format === 'csv') return sendCsv(res, `messages-${c.id}`, rows);
    res.json(rows);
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
    if (ownCardOnly(req.user) && !req.user.idTag) return res.json([]);
    const rows = await sessionsDb.list({
      homeIds: scope, chargerId: req.query.chargerId ? String(req.query.chargerId) : undefined,
      idTag: ownTag(req.user), from: req.query.from || undefined, to: req.query.to || undefined,
      limit: Number(req.query.limit) || 200,
    });
    // Show the driver's name where the card belongs to an account
    const names = new Map();
    for (const h of new Set(rows.map(s => s.homeId))) names.set(h, await users.namesByTag(h));
    const out = rows.map(s => ({ ...s, user: names.get(s.homeId)?.get(s.idTag) || s.idTag }));
    if (req.query.format === 'csv') return sendCsv(res, 'sessions', out);
    res.json(out);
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
    if (ownCardOnly(req.user) && !tag) {
      t = {active:0,kwh_since:0,amount_since:0,kwh_all:0,amount_all:0};
    } else if (tag) {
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
    if (ownCardOnly(req.user) && !req.user.idTag) return res.json({timezone:home.timezone,tariffPerKwh:home.tariffPerKwh,days:[]});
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
    let schedule;
    try { schedule=P.normalizeSchedule(b.schedule); } catch(e) { throw httpError(400,e.message); }
    if (![1,3].includes(Number(b.phases))) throw httpError(400,'phases must be 1 or 3');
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
    const problem = P.carProfileProblem(p,c);
    if (problem) throw httpError(400, problem);
    // For new sessions and for the session charging now (ocpp/limits.js)
    const result = await applyPlan({hub,home,user:req.user,charger:c,profile:p});
    await audit(req.user.username, 'car_profile.applied', { name: p.name, charger: c.id }, home.id);
    res.json(result);
  }));

  // ------------------------------------------------------------- site load management

  r.get('/homes/:homeId/load', requirePermission('load.view'), wrap(async (req, res) => {
    res.json({ ...ctx.load.get((await loadHome(req)).id), feed: ctx.feed.status() });
  }));

  r.get('/homes/:homeId/load/history', requirePermission('load.view'), wrap(async (req, res) => {
    const home = await loadHome(req);
    const rows = await require('../db/load').history(home.id, req.query.limit);
    if (req.query.format !== 'csv') return res.json(rows);
    // One line per charger per control round: the proof of what the controller saw and sent
    sendCsv(res, `load-history-${home.id}`, rows.flatMap(({ at, status: st }) => (st.chargers?.length ? st.chargers : [{}]).map(c => ({
      at, mode: st.mode, buildingKw: st.buildingKw, cushionKw: st.cushionKw, spareKw: st.spareKw, reserveKw: st.reserveKw, carsKw: st.carsKw, floorKw: st.floorKw,
      charger: c.id, requestedKw: c.requestedKw, limitKw: c.limitKw, nowKw: c.nowKw, charging: c.charging, paused: c.paused,
      predictiveState: st.predictive?.state, predictiveKw: st.predictive?.chargers?.find(p => p.id === c.id)?.kw,
      alerts: (st.alerts || []).map(a => a.message).join('; '),
    }))));
  }));

  // Commissioning step 2: is load balancing working, with every number behind the answer
  r.get('/homes/:homeId/load/check', requirePermission('load.view'), wrap(async (req, res) => {
    const home = await loadHome(req);
    res.json(commissioning.loadCheck({ home, load: ctx.load.get(home.id), chargers: hub.list([home.id]), feed: ctx.feed.status() }));
  }));

  // Stations in api_solar, to link a home to its FusionSolar station (smart meter), or make a home from one
  r.get('/api-solar/stations', requirePermission('load.manage'), requirePerson, wrap(async (req, res) => {
    if (!ctx.feed.enabled()) throw httpError(503, 'api_solar is not connected on this server');
    try {
      const found = await ctx.feed.stations(String(req.query.search || '').slice(0, 80));
      const linked = await Promise.all(found.map(s => homes.getByStationCode(s.stationCode)));
      res.json(found.map((s, i) => ({ ...s, homeId: linked[i]?.id ?? null, homeName: linked[i]?.name ?? null })));
    } catch (err) {
      throw httpError(502, `api_solar: ${err.message}`);
    }
  }));

  r.post('/homes/:homeId/load', requirePermission('load.manage'), wrap(async (req, res) => {
    const home = await loadHome(req);
    const result = await ctx.load.update(home.id, req.body || {});
    await audit(req.user.username, 'load.updated', req.body || {}, home.id);
    res.json(result);
  }));

  // A building meter reading: from the dashboard (typed in), or pushed by a gateway or a script
  // that reads the inverter's API, with a meter key. Body: the site total, chargers included, as
  // kw or watts; when it was measured as at (ISO time or Unix seconds), or minutesAgo; default now.
  r.post('/homes/:homeId/load/reading', requirePermission('load.reading'), wrap(async (req, res) => {
    const home = await loadHome(req);
    const b = req.body || {};
    const kw = b.kw !== undefined ? b.kw : b.watts !== undefined ? Number(b.watts) / 1000 : undefined;
    if (kw === undefined) throw httpError(400, 'send kw or watts: the site total, chargers included');
    const at = b.at !== undefined ? (typeof b.at === 'number' ? b.at * 1000 : Date.parse(b.at))
      : Date.now() - (Number(b.minutesAgo) || 0) * 60_000;
    ctx.load.addReading(home.id, kw, at, b.phaseKw ?? null);
    await ctx.load.tick(home.id);
    const result = ctx.load.get(home.id);
    // A meter key learns nothing about the chargers
    res.json(req.user.apiKey ? { ok: true, at: new Date(at).toISOString(), mode: result.status.mode } : result);
  }));

  // Meter keys: for a gateway or script that sends this home's meter readings, and nothing else
  const meterKeys = async homeId => (await apiKeys.list())
    .filter(k => k.scope === 'meter' && !k.revokedAt && k.homes?.length === 1 && Number(k.homes[0]) === homeId)
    .map(({ id, name, prefix, createdBy, createdAt, lastUsedAt }) => ({ id, name, prefix, createdBy, createdAt, lastUsedAt }));

  r.get('/homes/:homeId/load/keys', requirePermission('load.manage'), requirePerson, wrap(async (req, res) => {
    res.json(await meterKeys((await loadHome(req)).id));
  }));

  r.post('/homes/:homeId/load/keys', requirePermission('load.manage'), requirePerson, wrap(async (req, res) => {
    const home = await loadHome(req);
    const name = String(req.body?.name ?? '').trim() || `meter ${home.name}`.slice(0, 60);
    if (name.length > 60) throw httpError(400, 'name: at most 60 characters');
    const key = `${API_KEY_PREFIX}${randomToken()}`;
    const made = await apiKeys.create({
      name, prefix: key.slice(0, 12), keyHash: sha256(key), scope: 'meter', homes: [home.id], createdBy: req.user.username,
    });
    await audit(req.user.username, 'load.meter_key_created', { id: made.id, name }, home.id);
    res.status(201).json({ id: made.id, name, key });   // shown once
  }));

  r.delete('/homes/:homeId/load/keys/:keyId', requirePermission('load.manage'), requirePerson, wrap(async (req, res) => {
    const home = await loadHome(req);
    const id = intParam(req.params.keyId, 'key id');
    if (!(await meterKeys(home.id)).some(k => Number(k.id) === id)) throw httpError(404, 'unknown meter key');
    await apiKeys.revoke(id);
    await audit(req.user.username, 'load.meter_key_revoked', { id }, home.id);
    res.json({ ok: true });
  }));

  return r;
};
