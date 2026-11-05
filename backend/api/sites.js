'use strict';

// The apps' "online" path: list the sites (homes) a user may reach and run commands on them.
// A site is named by the home's code.

const express  = require('express');
const homes    = require('../db/homes');
const commands = require('../sites/commands');
const { homeScope, canSeeHome } = require('../auth/access');
const { wrap, httpError } = require('./util');

module.exports = function siteRoutes(ctx) {
  const r = express.Router();

  r.get('/sites', wrap(async (req, res) => {
    const sites = (await homes.list(homeScope(req.user))).map(home => {
      const points = ctx.hub.list([home.id]);
      return {
        serial: home.code,
        name: home.name,
        home_id: home.id,
        // Commands run on the server, so a home is reachable while any of its chargers is connected
        online: points.some(c => c.connectionState === 'connected'),
        // For the technician's site list
        lee_number: home.leeNumber || '',
        address: home.address || '',
        chargers: points.map(c => ({ id: c.id, name: c.name || '', online: c.connectionState === 'connected' })),
      };
    });
    res.json({ sites });
  }));

  r.post('/sites/:serial/commands', wrap(async (req, res) => {
    const serial = req.params.serial;
    if (!/^[0-9A-Za-z]{4,32}$/.test(serial)) throw httpError(400, 'bad site id');
    const home = await homes.getByCode(serial);
    // Same answer for "does not exist" and "not yours": no probing for other homes
    if (!home || !canSeeHome(req.user, home.id)) throw httpError(403, 'you have no access to this site');
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    if (typeof body.cmd !== 'string') throw httpError(400, 'cmd is required');
    const { status, body: reply } = await commands.run({
      user: req.user, home, hub: ctx.hub, solar: ctx.solar,
      cardSync: ctx.cardSync, publicUrl: ctx.publicUrl, ocppUrl: ctx.ocppUrl,
    }, body);
    ctx.log(`site ${req.user.username} -> ${serial}: ${body.cmd} => ${reply.ok === false ? `failed (${reply.msg})` : status}`);
    res.status(status).json(reply);
  }));

  return r;
};
