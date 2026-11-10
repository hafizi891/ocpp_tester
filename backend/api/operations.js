'use strict';

const express = require('express');
const homes = require('../db/homes');
const users = require('../db/users');
const store = require('../db/operations');
const { category } = require('../operations');
const { homeScope, assertHome, canSeeHome, requirePermission, requirePerson } = require('../auth/access');
const { can } = require('../auth/permissions');
const { audit } = require('../db/misc');
const { wrap, intParam, httpError } = require('./util');

module.exports = ctx => {
  const r = express.Router();
  r.use('/operations', requirePermission('operations.view'));

  r.get('/operations', wrap(async (req, res) => {
    await ctx.operations.refresh();
    const scope = homeScope(req.user);
    const [homeRows, alerts, energy, totals, people, alertCounts] = await Promise.all([
      homes.list(scope), store.alerts(scope), store.energy(scope), store.totals(scope),
      can(req.user, 'alerts.manage') && !req.user.apiKey ? users.list() : Promise.resolve([]),
      store.alertCounts(scope),
    ]);
    const chargers = ctx.hub.list(scope).map(c => ({ ...c, state: category(c),
      activeSessions: ctx.hub.activeSessions(c.id),
    }));
    const counts = Object.fromEntries(['available', 'charging', 'paused', 'occupied', 'unavailable', 'faulted', 'offline'].map(s => [s, chargers.filter(c => c.state === s).length]));
    const power = chargers.filter(c => c.connectionState === 'connected' && c.powerAt &&
      Date.now() - Date.parse(c.powerAt) <= ctx.load.get(c.homeId).config.chargerStaleAfterS * 1000);
    res.json({ at: new Date().toISOString(), homes: homeRows.map(h => ({ ...h, load: ctx.load.get(h.id) })), chargers,
      alerts, alertCounts, energy, totals, counts, power: { kw: power.reduce((sum, c) => sum + c.kw, 0), reporting: power.length, total: chargers.length },
      assignees: people.filter(u => ['technician', 'staff', 'superadmin'].includes(u.role))
        .map(u => ({ username: u.username, homes: homeRows.filter(h => canSeeHome(u, h.id)).map(h => h.id) }))
        .filter(u => u.homes.length),
    });
  }));

  r.get('/operations/power', wrap(async (req, res) => {
    const id = String(req.query.chargerId || '');
    const c = ctx.hub.get(id);
    if (!c) throw httpError(404, 'charger not found');
    assertHome(req.user, c.homeId);
    const hours = Number(req.query.hours || 1);
    if (![1, 6, 24].includes(hours)) throw httpError(400, 'hours must be 1, 6 or 24');
    res.json({ chargerId: id, hours, samples: await store.series(homeScope(req.user), id, hours) });
  }));

  r.post('/operations/alerts/:id', requirePermission('alerts.manage'), requirePerson, wrap(async (req, res) => {
    const id = intParam(req.params.id, 'alert id');
    const alert = await store.getAlert(id);
    if (!alert) throw httpError(404, 'alert not found');
    assertHome(req.user, alert.home_id);
    const b = req.body || {};
    if (b.acknowledge !== undefined && b.acknowledge !== true) throw httpError(400, 'acknowledge must be true');
    if (b.assignedTo !== undefined && b.assignedTo !== null && typeof b.assignedTo !== 'string') throw httpError(400, 'assignedTo must be a username or null');
    if (b.assignedTo) {
      const person = await users.get(b.assignedTo);
      if (!person || !['technician', 'staff', 'superadmin'].includes(person.role) || !canSeeHome(person, alert.home_id)) {
        throw httpError(400, 'assign a staff member or technician with access to this home');
      }
    }
    const updated = await store.updateAlert(id, req.user.username, b);
    if (!updated) throw httpError(409, 'this alert has already recovered; refresh the list');
    await audit(req.user.username, 'operations.alert_updated', { id, acknowledge: b.acknowledge, assignedTo: b.assignedTo }, alert.home_id);
    res.json(updated);
  }));
  return r;
};
