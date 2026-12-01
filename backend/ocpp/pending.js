'use strict';

// Chargers that connect with an ID SolGrid does not know yet. They are let in on hold: their
// BootNotification is answered Pending (OCPP 1.6: stay connected, do not operate) and SolGrid
// records what they report, so staff can approve them into a home from the dashboard.
//
// Trust on first use: the Basic Auth password the charger sent first is kept (hashed) and becomes
// its password when it is approved, so nobody has to type a new one into the charger. A charger
// that sends no password cannot be approved. A later connection with another password (or none)
// is refused and flags the ID: someone else may be using it, so a flagged ID cannot be approved;
// staff reject it and add the charger by hand. A rejected ID stays refused.

const EventEmitter = require('events');
const pendingDb  = require('../db/pendingChargers');
const chargersDb = require('../db/chargers');
const config     = require('../config');
const { hashPasswordAsync, checkPasswordAsync, clientIp, httpError } = require('../auth/crypto');

const ID = /^[A-Za-z0-9._-]{1,48}$/;
const MAX_WAITING = 200;           // rows; beyond this new IDs are refused
const MAX_WAITING_PER_IP = 10;     // so one address cannot fill the list for everyone
const MAX_SOCKETS = 100;           // open on-hold connections at once
const MAX_SOCKETS_PER_IP = 5;
const BOOT_INTERVAL_S = 60;        // how often a held charger sends BootNotification again
const IDLE_MS = BOOT_INTERVAL_S * 3 * 1000;   // a held socket that sends nothing for this long is dropped
const BOOT_MIN_GAP_MS = 30_000;    // BootNotifications faster than this are answered but not stored

function basicAuth(request, id) {
  const m = /^Basic (.+)$/i.exec(request.headers.authorization || '');
  if (!m) return null;
  const decoded = Buffer.from(m[1], 'base64').toString('utf8');
  const sep = decoded.indexOf(':');
  // OCPP 1.6 Security Profile: the username is the charge point identity
  if (sep < 0 || decoded.slice(0, sep) !== id || !decoded.slice(sep + 1)) return null;
  return decoded.slice(sep + 1);
}

class PendingChargers extends EventEmitter {
  constructor({ hub, log = console.log }) {
    super();
    this.hub = hub;
    this.log = log;
    this.sockets = new Map();   // id -> ws
  }

  // For an upgrade the hub refused as unknown: resolves true when the charger may wait on hold.
  // The first password an ID sends is the one it keeps. A later connection with another password
  // (or none) is refused and flags the ID, so whoever connected first cannot be displaced, and an
  // impostor cannot replace the real charger's details or socket either.
  async admit(request, id) {
    if (!ID.test(id) || this.hub.get(id)) return false;
    const ip = clientIp(request);
    const row = await pendingDb.get(id);
    if (row?.status === 'rejected') return false;
    if (!row && (await pendingDb.countWaiting()) >= MAX_WAITING) return false;
    if (!row && (await pendingDb.countWaitingFrom(ip)) >= MAX_WAITING_PER_IP) return false;
    if (!this.sockets.has(id)) {
      if (this.sockets.size >= MAX_SOCKETS) return false;
      if ([...this.sockets.values()].filter(ws => ws.solgridIp === ip).length >= MAX_SOCKETS_PER_IP) return false;
    }
    const password = basicAuth(request, id);
    if (row?.passwordHash) {
      if (!password || !(await checkPasswordAsync(password, row.passwordHash))) {
        await pendingDb.markConflict(id);
        this._changed();
        return false;
      }
      await pendingDb.seen(id, { passwordHash: null, remoteAddress: ip });
    } else {
      // At most one hash per attempt, and never blocking the server
      await pendingDb.seen(id, { passwordHash: password ? await hashPasswordAsync(password) : null, remoteAddress: ip });
    }
    request.solgridIp = ip;
    return true;
  }

  attach(ws, id, request) {
    ws.solgridIp = request?.solgridIp || '';
    this.sockets.get(id)?.close(4000, 'replaced by a new connection');
    this.sockets.set(id, ws);
    let idle;
    const awake = () => { clearTimeout(idle); idle = setTimeout(() => ws.terminate(), IDLE_MS); idle.unref?.(); };
    awake();
    ws.on('close', () => { clearTimeout(idle); if (this.sockets.get(id) === ws) this.sockets.delete(id); });
    ws.on('error', () => {});
    ws.on('message', raw => { awake(); this._onMessage(ws, id, raw).catch(err => this.log(`pending ${id}: ${err.message}`)); });
    this.log(`charger ${id} is not known: on hold until approved`);
    this._changed();
  }

  async _onMessage(ws, id, raw) {
    let frame;
    try { frame = JSON.parse(raw); } catch { return; }
    if (!Array.isArray(frame) || frame[0] !== 2) return;
    const [, uniqueId, action] = frame;
    const p = frame[3] && typeof frame[3] === 'object' ? frame[3] : {};
    const now = new Date().toISOString();
    if (action === 'BootNotification') {
      // Stored (and shown to staff) at most every BOOT_MIN_GAP_MS; faster ones are only answered
      if (!ws.solgridBootAt || Date.now() - ws.solgridBootAt >= BOOT_MIN_GAP_MS) {
        ws.solgridBootAt = Date.now();
        await pendingDb.saveBoot(id, {
          vendor: String(p.chargePointVendor || '').slice(0, 40), model: String(p.chargePointModel || '').slice(0, 40),
          serialNumber: String(p.chargePointSerialNumber || p.chargeBoxSerialNumber || '').slice(0, 40),
          firmware: String(p.firmwareVersion || '').slice(0, 40),
        });
        this._changed();
      }
      ws.send(JSON.stringify([3, uniqueId, { status: 'Pending', currentTime: now, interval: BOOT_INTERVAL_S }]));
    } else if (action === 'Heartbeat') {
      ws.send(JSON.stringify([3, uniqueId, { currentTime: now }]));
    } else if (action === 'StatusNotification') {
      ws.send(JSON.stringify([3, uniqueId, {}]));
    } else {
      ws.send(JSON.stringify([4, uniqueId, 'SecurityError', 'this charger is not approved yet', {}]));
    }
  }

  // Waiting IDs, except any that became a charger in the meantime (added by hand)
  async list() {
    return (await pendingDb.listWaiting()).filter(p => !this.hub.get(p.id)).map(p => ({ ...p, connected: this.sockets.has(p.id) }));
  }

  // A charger added by hand: its waiting entry (and any first-seen password) is dropped, so it can
  // never be approved later with an old password should the charger be deleted again
  async forget(id) {
    await pendingDb.remove(id);
    this.sockets.get(id)?.close(4002, 'added: connect again');
    this._changed();
  }

  // Into a home, with the password it already uses; it reconnects and is accepted
  async approve(id, homeId, { name, maxKw = config.defaultChargerMaxKw, phases = 3 } = {}) {
    const p = await pendingDb.get(id);
    if (!p || p.status !== 'waiting') throw httpError(404, 'no charger waiting with this ID');
    if (this.hub.get(id)) throw httpError(409, 'a charger with this ID already exists');
    if (!p.passwordHash) {
      throw httpError(409, 'this charger sent no password: set an OCPP password on the charger (any), wait for it to reconnect, then approve it');
    }
    if (p.passwordConflict) {
      throw httpError(409, 'this ID has connected with different passwords, so it may not be the real charger: reject it, then add the charger by hand on its home (that gives it a new password)');
    }
    await chargersDb.create({ id, homeId, name: name || id, maxKw, phases, passwordHash: p.passwordHash });
    await pendingDb.remove(id);
    await this.hub.reload(id);
    this.sockets.get(id)?.close(4002, 'approved: connect again');
    this._changed();
    return this.hub.view(this.hub.get(id));
  }

  async reject(id) {
    const p = await pendingDb.get(id);
    if (!p || p.status !== 'waiting') throw httpError(404, 'no charger waiting with this ID');
    await pendingDb.setStatus(id, 'rejected');
    this.sockets.get(id)?.close(4003, 'rejected');
    this._changed();
  }

  _changed() {
    this.emit('changed');
  }

  close() {
    for (const ws of this.sockets.values()) ws.close(1001, 'server stopping');
  }
}

module.exports = { PendingChargers };
