'use strict';

// The apps' "online" path: list the sites (homes) a user may reach and run commands on them.
// A site is named by its Pi's serial, or by the home's code when the home has no Pi.

const express  = require('express');
const homes    = require('../db/homes');
const devices  = require('../db/devices');
const commands = require('../sites/commands');
const vpn      = require('../vpn');
const { homeScope, canSeeHome } = require('../auth/access');
const { can } = require('../auth/permissions');
const { wrap, httpError } = require('./util');

module.exports = function siteRoutes(ctx) {
  const r = express.Router();

  // serial -> { home, device }
  async function resolve(serial) {
    const device = await devices.get(serial);
    if (device) {
      if (device.status !== 'approved' || !device.homeId) return null;
      return { home: await homes.get(device.homeId), device };
    }
    const home = await homes.getByCode(serial);
    if (!home) return null;
    const [pi] = await devices.list({ homeIds: [home.id], status: 'approved' });
    return { home, device: pi || null };
  }

  r.get('/sites', wrap(async (req, res) => {
    const scope = homeScope(req.user);
    // VPN details (addresses for IT's SSH access) are for technicians, not homeowners or viewers
    const showVpn = can(req.user, 'pis.claim');
    const [homeRows, pis, vpnNodes] = await Promise.all([
      homes.list(scope), devices.list({ homeIds: scope, status: 'approved' }), showVpn ? vpn.piNodes() : null,
    ]);
    const sites = homeRows.map(home => {
      const pi = pis.find(d => d.homeId === home.id);
      // null: no VPN on this server, or Headscale not reachable; joined false: not on it yet
      const node = pi && vpnNodes ? vpnNodes.get(pi.hostname) : undefined;
      const piVpn = !pi || !vpnNodes ? null
        : node ? { joined: true, online: node.online, ip: node.ip, last_seen: node.lastSeen }
          : { joined: false, online: false, ip: '', last_seen: null };
      const piPresence = pi && ctx.remote ? ctx.remote.presence(pi.serial) : null;
      const points = ctx.hub.list([home.id]);
      const chargersOnline = points.some(c => c.connectionState === 'connected');
      return {
        serial: pi ? pi.serial : home.code,
        name: home.name,
        model: pi?.model || '',
        home_id: home.id,
        // Commands run on the server, so a home is reachable while any of its chargers is connected
        online: chargersOnline || Boolean(piPresence?.online),
        pi_online: piPresence ? piPresence.online : null,
        since: piPresence?.since || null,
        // For the technician's site list
        lee_number: home.leeNumber || '',
        address: home.address || '',
        pi: pi ? { serial: pi.serial, hostname: pi.hostname || '', name: pi.name || '', vpn: piVpn } : null,
        chargers: points.map(c => ({ id: c.id, name: c.name || '', online: c.connectionState === 'connected' })),
      };
    });
    res.json({ remote: ctx.remote ? ctx.remote.state() : 'off', sites });
  }));

  r.post('/sites/:serial/commands', wrap(async (req, res) => {
    const serial = req.params.serial;
    if (!/^[0-9A-Za-z]{4,32}$/.test(serial)) throw httpError(400, 'bad site id');
    const site = await resolve(serial);
    // Same answer for "does not exist" and "not yours": no probing for other homes
    if (!site || !canSeeHome(req.user, site.home.id)) throw httpError(403, 'you have no access to this site');
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    if (typeof body.cmd !== 'string') throw httpError(400, 'cmd is required');
    const { status, body: reply } = await commands.run({
      user: req.user, home: site.home, device: site.device, hub: ctx.hub, solar: ctx.solar, remote: ctx.remote,
      cardSync: ctx.cardSync, publicUrl: ctx.publicUrl, ocppUrl: ctx.ocppUrl,
    }, body);
    ctx.log(`site ${req.user.username} -> ${serial}: ${body.cmd} => ${reply.ok === false ? `failed (${reply.msg})` : status}`);
    res.status(status).json(reply);
  }));

  return r;
};
