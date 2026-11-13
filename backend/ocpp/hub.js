'use strict';

// OCPP 1.6J central system for every home on this server.
//
// - Chargers connect to /ocpp/<id> with HTTP Basic Auth (Security Profile 2 behind TLS).
// - State is kept per charger; nothing is shared between chargers or homes.
// - Outbound calls go one at a time per charger, as OCPP requires: the next CALL waits
//   for the previous answer (or its timeout).
// - Emits 'charger', 'session', 'command', 'message' and 'boot' events; every payload
//   carries homeId so the live layer can send it only to that home's viewers.

const EventEmitter = require('events');
const { meterReading, powerKw } = require('./meter');
const { maxCurrentPayload, ampsFor } = require('./profiles');
const crypto       = require('crypto');
const config       = require('../config');
const chargersDb   = require('../db/chargers');
const sessionsDb   = require('../db/sessions');
const ocppDb       = require('../db/ocpp');
const homesDb      = require('../db/homes');
const tagsDb       = require('../db/tags');
const usersDb      = require('../db/users');
const reservationsDb = require('../db/reservations');
const profilesDb   = require('../db/profiles');
const tariffs      = require('./tariffs');
const { checkPasswordAsync, clientIp, httpError } = require('../auth/crypto');

// A charger that never answers must not block its queue for long
const INFLIGHT_TIMEOUT_MS = (config.commandReplyTimeoutS + 5) * 1000;
const ACTIVE_STATUSES = new Set(['Charging', 'SuspendedEV', 'SuspendedEVSE']);

// The charger ID in /ocpp/<id>. '' when the path holds a malformed %-escape (e.g. /ocpp/%FF): from
// the internet, so it must never throw (an exception here once took the whole server down)
function chargerIdFromPath(pathname) {
  try {
    return decodeURIComponent(pathname.replace(/^\/ocpp\/?/, '').split('/')[0] || '').trim();
  } catch {
    return '';
  }
}

class OcppHub extends EventEmitter {
  constructor({ log = console.log } = {}) {
    super();
    this.log      = log;
    this.chargers = new Map();   // id -> charger (DB fields + live state)
    this.active   = new Map();   // charger id -> Map(connectorId -> charging session)
    this.waiters  = new Map();   // command id -> { resolve, reject, timer }
  }

  async init() {
    await ocppDb.failUnfinished();
    for (const c of await chargersDb.listAll()) this.chargers.set(c.id, this._withLive(c));
    for (const s of await sessionsDb.active()) this._setActive(s);
    this.expiryTimer = setInterval(() => this._expireQueued(), 30_000);
  }

  _withLive(c) {
    return Object.assign(c, {
      ws: null, connectionState: 'disconnected', lastSeen: c.lastSeenDb, lastMessage: null,
      protocol: 'ocpp1.6', remoteAddress: null, ocppStatus: null, connectors: {},
      firmwareStatus: null, diagnosticsStatus: null, outbox: [], inflight: null,
    });
  }

  // ------------------------------------------------------------- charger registry

  get(id) { return this.chargers.get(id) || null; }

  list(homeIds = null) {
    const all = [...this.chargers.values()];
    return (homeIds ? all.filter(c => homeIds.includes(c.homeId)) : all).map(c => this.view(c));
  }

  // The charge point as the API returns it (no socket, no secrets)
  view(c) {
    return {
      id: c.id, ocppIdentity: c.id, homeId: c.homeId, name: c.name, station: c.name,
      maxKw: c.maxKw, phases: c.phases, status: c.status, kw: c.kw, ocppStatus: c.ocppStatus, connectors: c.connectors,
      vendor: c.vendor, model: c.model, serialNumber: c.serialNumber, firmware: c.firmware,
      hasPassword: c.hasPassword, protocol: c.protocol,
      connectionState: c.connectionState, lastSeen: c.lastSeen, lastBoot: c.lastBoot, lastMessage: c.lastMessage,
      firmwareStatus: c.firmwareStatus, diagnosticsStatus: c.diagnosticsStatus,
      meter: c.meter || null,   // latest MeterValues per phase (ocpp/meter.js), for the live meter
      powerAt: c.powerAt ? new Date(c.powerAt).toISOString() : null,
      endpoint: `/ocpp/${c.id}`, pendingCommands: c.outbox.length + (c.inflight ? 1 : 0),
    };
  }

  // Called after the admin API changes a charger row
  async reload(id) {
    const row = await chargersDb.get(id);
    const old = this.chargers.get(id);
    if (!row) {
      if (old?.ws) old.ws.close(4001, 'charger removed');
      this.chargers.delete(id);
      return;
    }
    if (old) {
      Object.assign(old, { name: row.name, station: row.name, maxKw: row.maxKw, phases: row.phases, homeId: row.homeId, hasPassword: row.hasPassword });
    } else {
      this.chargers.set(id, this._withLive(row));
    }
    this._emitCharger(this.chargers.get(id));
  }

  // Drop the live connection, e.g. after a password reset
  disconnect(id, reason = 'credentials changed') {
    this.chargers.get(id)?.ws?.close(4001, reason);
  }

  // ------------------------------------------------------------- connections

  // Checks the upgrade request. Returns the charger, or throws httpError(401/404).
  async authenticate(request, pathname) {
    const id = chargerIdFromPath(pathname);
    const charger = id && this.chargers.get(id);
    if (!charger) throw httpError(404, 'unknown charge point');
    const m = /^Basic (.+)$/i.exec(request.headers.authorization || '');
    if (!m) throw httpError(401, 'Basic Auth required');
    const decoded = Buffer.from(m[1], 'base64').toString('utf8');
    const sep = decoded.indexOf(':');
    const user = sep >= 0 ? decoded.slice(0, sep) : decoded;
    const pass = sep >= 0 ? decoded.slice(sep + 1) : '';
    const hash = await chargersDb.passwordHash(id);
    // OCPP 1.6 Security Profile: the username is the charge point identity
    if (user !== id || !hash || !(await checkPasswordAsync(pass, hash))) throw httpError(401, 'wrong charge point credentials');
    return charger;
  }

  attach(ws, charger, request) {
    if (charger.ws && charger.ws !== ws) {
      // The same charger reconnecting (old socket half-open): the new connection wins
      charger.ws.close(4000, 'replaced by a new connection');
    }
    Object.assign(charger, {
      ws, connectionState: 'connected', lastSeen: new Date().toISOString(), lastMessage: 'WebSocketConnect',
      protocol: ws.protocol || 'ocpp1.6',
      remoteAddress: clientIp(request),
    });
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    ws.on('message', raw => {
      this._handleFrame(charger, ws, raw).catch(err => this.log(`OCPP ${charger.id}: ${err.message}`));
    });
    ws.on('close', () => this._onClose(charger, ws));
    ws.on('error', err => this._logMessage(charger, 'error', 'WebSocketError', { message: err.message }));
    this._logMessage(charger, 'system', 'WebSocketConnect', { protocol: charger.protocol, from: charger.remoteAddress });
    chargersDb.saveLive(charger.id, {}).catch(() => {});
    this._emitCharger(charger);
    this._pump(charger);
  }

  _onClose(charger, ws) {
    if (charger.ws !== ws) return;   // an older, replaced socket
    charger.ws = null;
    charger.connectionState = 'disconnected';
    charger.lastMessage = 'WebSocketClose';
    if (charger.inflight) this._finish(charger, charger.inflight, 'failed', { error: 'charger disconnected before answering' });
    this._logMessage(charger, 'system', 'WebSocketClose', {});
    this._emitCharger(charger);
  }

  // Ping every socket; terminate the ones that did not answer the last ping
  heartbeat() {
    for (const c of this.chargers.values()) {
      if (!c.ws) continue;
      if (!c.ws.isAlive) { c.ws.terminate(); continue; }
      c.ws.isAlive = false;
      try { c.ws.ping(); } catch { /* closing */ }
    }
  }

  // ------------------------------------------------------------- inbound

  async _handleFrame(charger, ws, raw) {
    if (charger.ws !== ws) return;
    charger.lastSeen = new Date().toISOString();
    let frame;
    try { frame = JSON.parse(raw.toString()); } catch {
      return this._logMessage(charger, 'inbound', 'InvalidJson', { raw: raw.toString().slice(0, 500) });
    }
    if (!Array.isArray(frame) || typeof frame[1] !== 'string') {
      return this._logMessage(charger, 'inbound', 'InvalidFrame', { frame });
    }
    const [type, uniqueId, a, b] = frame;
    if (type === 2 && typeof a === 'string') return this._handleCall(charger, ws, uniqueId, a, b || {});
    if (type === 3) return this._handleResult(charger, uniqueId, 'accepted', a);
    if (type === 4) return this._handleResult(charger, uniqueId, 'failed', { errorCode: a, errorDescription: b, details: frame[4] });
    this._logMessage(charger, 'inbound', 'UnsupportedMessageType', { frame });
  }

  async _handleCall(charger, ws, uniqueId, action, payload) {
    charger.lastMessage = action;
    this._logMessage(charger, 'inbound', action, payload);
    let response;
    try {
      response = await this._respond(charger, action, payload);
    } catch (err) {
      this.log(`OCPP ${charger.id} ${action}: ${err.message}`);
      response = null;
    }
    if (response === undefined) {
      const err = [4, uniqueId, 'NotImplemented', `${action} is not supported`, {}];
      ws.send(JSON.stringify(err));
      this._logMessage(charger, 'outbound', `${action}.error`, { errorCode: 'NotImplemented' });
      return;
    }
    if (response === null) {
      ws.send(JSON.stringify([4, uniqueId, 'InternalError', 'the server could not process this message', {}]));
      this._logMessage(charger, 'outbound', `${action}.error`, { errorCode: 'InternalError' });
      return;
    }
    ws.send(JSON.stringify([3, uniqueId, response]));
    this._logMessage(charger, 'outbound', `${action}.conf`, response);
    this._emitCharger(charger);

    if (action === 'BootNotification') {
      this.sendSafetyMax(charger.id);
      // Many chargers keep limits only in RAM: send back what the user set
      setTimeout(() => this._restoreProfiles(charger).catch(err => this.log(`restore ${charger.id}: ${err.message}`)), 2000);
      this.emit('boot', this.view(charger));
    }
  }

  // Returns the CALLRESULT payload, or undefined for an action we do not implement
  async _respond(charger, action, p) {
    const now = new Date().toISOString();
    switch (action) {
      case 'BootNotification':
        Object.assign(charger, {
          vendor: p.chargePointVendor || '', model: p.chargePointModel || '',
          serialNumber: p.chargePointSerialNumber || p.chargeBoxSerialNumber || '', firmware: p.firmwareVersion || '',
          lastBoot: now,
        });
        await chargersDb.saveBoot(charger.id, charger);
        await require('./planService').beginBoot(charger.id);
        return { status: 'Accepted', currentTime: now, interval: config.heartbeatInterval };

      case 'Heartbeat':
        return { currentTime: now };

      case 'StatusNotification':
        await this._status(charger, p);
        return {};

      case 'Authorize':
        return { idTagInfo: await this.resolveIdTag(charger.homeId, p.idTag) };

      case 'StartTransaction':
        return this._startTransaction(charger, p);

      case 'StopTransaction':
        return this._stopTransaction(charger, p);

      case 'MeterValues':
        await this._meterValues(charger, p);
        return {};

      case 'DataTransfer':
        return { status: 'Accepted' };

      case 'FirmwareStatusNotification':
        charger.firmwareStatus = p.status || null;
        return {};

      case 'DiagnosticsStatusNotification':
        charger.diagnosticsStatus = p.status || null;
        return {};

      default:
        return undefined;
    }
  }

  async _status(charger, p) {
    const connectorId = Number(p.connectorId) || 0;
    charger.connectors = { ...charger.connectors, [connectorId]: { status: p.status, errorCode: p.errorCode, info: p.info || '' } };
    // Connector 0 is the charger as a whole: it can report a fault but never charges
    const plugs = Object.entries(charger.connectors).filter(([k]) => k !== '0').map(([, v]) => v.status);
    const status = [charger.connectors[0]?.status, ...plugs].includes('Faulted') ? 'fault'
      : plugs.some(s => ACTIVE_STATUSES.has(s)) ? 'active' : 'idle';
    charger.ocppStatus = p.status;
    if (status !== 'active') charger.kw = 0;
    charger.status = status;
    await chargersDb.saveLive(charger.id, { status, kw: charger.kw });
  }

  // Accepted / Blocked / Expired / Invalid for a card at this home
  async resolveIdTag(homeId, idTag) {
    if (!idTag) return { status: 'Invalid' };
    try {
      const tag = await tagsDb.get(homeId, idTag);
      if (tag) {
        if (tag.status === 'Accepted' && tag.expiryDate && new Date(tag.expiryDate) < new Date()) return { status: 'Expired' };
        return {
          status: tag.status,
          ...(tag.expiryDate ? { expiryDate: new Date(tag.expiryDate).toISOString() } : {}),
          ...(tag.parentIdTag ? { parentIdTag: tag.parentIdTag } : {}),
        };
      }
      // A driver account's card is valid at the homes the driver belongs to
      if ((await usersDb.namesByTag(homeId)).has(idTag)) return { status: 'Accepted' };
      const home = await homesDb.get(homeId);
      return { status: home?.openAuth ? 'Accepted' : 'Invalid' };
    } catch (err) {
      // Never block charging at home because the database is briefly unavailable
      this.log(`resolveIdTag ${homeId}/${idTag}: ${err.message}`);
      return { status: 'Accepted' };
    }
  }

  async _startTransaction(charger, p) {
    const connectorId = Number(p.connectorId) || 1;
    const idTagInfo = await this.resolveIdTag(charger.homeId, p.idTag);
    const startedAt = validTime(p.timestamp) || new Date().toISOString();

    // A repeated StartTransaction (the charger missed our answer) gets the same transaction back
    const existing = this.active.get(charger.id)?.get(connectorId);
    if (existing && existing.idTag === (p.idTag || '') && new Date(existing.startedAt).getTime() === new Date(startedAt).getTime()) {
      return { transactionId: existing.transactionId, idTagInfo };
    }

    const transactionId = await sessionsDb.nextTransactionId();
    if (idTagInfo.status !== 'Accepted') return { transactionId, idTagInfo };

    if (existing) {
      // The charger started a new transaction on a connector we thought was busy: close the old one
      await this._closeSession(existing, { meterStop: null, reason: 'Other', stoppedAt: startedAt });
    }
    const session = await sessionsDb.insert({
      homeId: charger.homeId, chargerId: charger.id, connectorId, transactionId,
      idTag: p.idTag || '', startedAt, meterStart: Number(p.meterStart) || 0,
    });
    this._setActive(session);
    // The home's tariff at the start prices the whole session, even if it is edited meanwhile
    await tariffs.capture(session);
    // Load control: 0 kW until the first MeterValues; expires like any sample, so a silent charger shows as stale
    this.emit('power', { homeId: charger.homeId, id: charger.id, at: Date.parse(startedAt), kw: 0 });
    if (p.reservationId != null) reservationsDb.setStatus(Number(p.reservationId), 'used').catch(() => {});
    charger.status = 'active';
    charger.kw = 0;
    await chargersDb.saveLive(charger.id, { status: 'active', kw: 0 });
    this.emit('session', session);
    return { transactionId, idTagInfo };
  }

  async _stopTransaction(charger, p) {
    const transactionId = Number(p.transactionId);
    const session = this._findActiveByTx(charger.id, transactionId) || await sessionsDb.byTransaction(transactionId, charger.id);
    if (session && session.status === 'charging') {
      await this._closeSession(session, {
        meterStop: p.meterStop, reason: p.reason || 'Local', stoppedAt: validTime(p.timestamp) || new Date().toISOString(),
      });
    } else if (!session) {
      this.log(`StopTransaction ${charger.id}: no session for transaction ${transactionId}`);
    }
    if (![...(this.active.get(charger.id)?.values() || [])].length) {
      charger.status = charger.status === 'fault' ? 'fault' : 'idle';
      charger.kw = 0;
      await chargersDb.saveLive(charger.id, { status: charger.status, kw: 0 });
    }
    return p.idTag ? { idTagInfo: await this.resolveIdTag(charger.homeId, p.idTag) } : {};
  }

  async _closeSession(session, { meterStop, reason, stoppedAt }) {
    const stopWh = meterStop != null && Number.isFinite(Number(meterStop)) ? Number(meterStop) : null;
    const energyKwh = stopWh != null ? Math.max(0, +((stopWh - session.meterStart) / 1000).toFixed(3)) : session.energyKwh;
    const home = await homesDb.get(session.homeId);
    const amount = await tariffs.cost(session, energyKwh, stoppedAt) ?? +(energyKwh * (home?.tariffPerKwh || 0)).toFixed(2);
    const done = await sessionsDb.stop(session.id, { energyKwh, amount, meterStop: stopWh, stopReason: reason, stoppedAt });
    this.active.get(session.chargerId)?.delete(session.connectorId);
    // Load control: an idle charger draws 0 kW however long it sends no MeterValues
    if (!this.active.get(session.chargerId)?.size) {
      this.emit('power', { homeId: session.homeId, id: session.chargerId, at: Date.parse(stoppedAt), kw: 0, idle: true });
    }
    if (done) this.emit('session', done);
    return done;
  }

  // Admin action: mark a session finished without telling the charger
  async forceClose(sessionId) {
    const s = await sessionsDb.get(sessionId);
    if (!s) throw httpError(404, 'session not found');
    if (s.status !== 'charging') throw httpError(400, 'session is not active');
    const active = this._findActiveByTx(s.chargerId, s.transactionId) || s;
    const done = await this._closeSession(active, { meterStop: null, reason: 'Local', stoppedAt: new Date().toISOString() });
    const c = this.chargers.get(s.chargerId);
    if (c && ![...(this.active.get(c.id)?.values() || [])].length) {
      c.status = c.status === 'fault' ? 'fault' : 'idle';
      c.kw = 0;
      await chargersDb.saveLive(c.id, { status: c.status, kw: 0 });
      this._emitCharger(c);
    }
    return done;
  }

  async _meterValues(charger, p) {
    const connectorId = Number(p.connectorId) || 1;
    const values = Array.isArray(p.meterValue) ? p.meterValue : [];
    const samples = values.length ? values[values.length - 1].sampledValue || [] : [];
    // In memory only: the technician's live meter shows the last reading since the server started
    const latestAt = Date.parse(values[values.length - 1]?.timestamp);
    if (Number.isFinite(latestAt) && latestAt >= Date.parse(charger.meter?.at || '1970-01-01') && latestAt <= Date.now() + 5000) {
      charger.meter = meterReading(samples, values[values.length - 1].timestamp);
    }
    // A reading for an unknown transaction must not be counted toward another session (energy goals stop on it)
    const session = p.transactionId != null ? this._findActiveByTx(charger.id, Number(p.transactionId))
      : this.active.get(charger.id)?.get(connectorId);

    // Default measurand is Energy.Active.Import.Register (Wh unless unit says kWh)
    const energy = samples.find(s => (!s.measurand || s.measurand === 'Energy.Active.Import.Register' || s.measurand === 'Energy.Active.Import') && !s.phase);
    // Only readings from this session, in time order, and not from the future move its energy
    if (energy && session && Number.isFinite(latestAt) && latestAt >= +new Date(session.startedAt)
        && latestAt >= (session.energyAt || 0) && latestAt <= Date.now() + 5000) {
      const wh = Number(energy.value) * (String(energy.unit).toLowerCase() === 'kwh' ? 1000 : 1);
      if (Number.isFinite(wh)) {
        const kwh = Math.max(session.energyKwh || 0, +((wh - session.meterStart) / 1000).toFixed(3));
        session.energyAt = latestAt;
        session.amount = await tariffs.cost(session, kwh, new Date(latestAt).toISOString()) ?? session.amount;
        if (kwh !== session.energyKwh) {
          session.energyKwh = kwh;
          await sessionsDb.updateEnergy(session.id, kwh);
          this.emit('session', session);
        }
      }
    }

    for (const value of values) {
      const kw = powerKw(value.sampledValue || []);
      const at = Date.parse(value.timestamp);
      if (kw === null || !Number.isFinite(kw) || kw < 0 || kw > 10000) continue;
      if (Number.isFinite(at) && at <= Date.now() + 5000) {
        // Zero power outside a session (a triggered reading) is idle, so it never goes stale for load control
        const idle = kw < 0.1 && !this.active.get(charger.id)?.size;
        this.emit('power', { homeId: charger.homeId, id: charger.id, at, kw, idle });
      }
      if (Number.isFinite(at) && at <= Date.now() + 5000 && at >= (charger.powerAt || 0)) {
        charger.powerAt = at;
        charger.meter = meterReading(value.sampledValue || [], value.timestamp);
        charger.kw = Math.round(kw * 1000) / 1000;
        await chargersDb.saveLive(charger.id, { kw: charger.kw });
      }
    }
  }

  _setActive(session) {
    if (!this.active.has(session.chargerId)) this.active.set(session.chargerId, new Map());
    this.active.get(session.chargerId).set(session.connectorId, session);
  }

  _findActiveByTx(chargerId, transactionId) {
    for (const s of this.active.get(chargerId)?.values() || []) if (s.transactionId === transactionId) return s;
    return null;
  }

  activeSessions(chargerId) {
    return [...(this.active.get(chargerId)?.values() || [])];
  }

  // ------------------------------------------------------------- outbound

  // Queue a command. Commands for an offline charger wait up to CMD_PENDING_TTL_S, then fail.
  send(chargerId, action, payload = {}, { requestedBy = '', auto = false, waiter = null } = {}) {
    const charger = this.chargers.get(chargerId);
    if (!charger) throw httpError(404, 'unknown charge point');
    const now = new Date().toISOString();
    const command = {
      id: `cmd-${crypto.randomBytes(8).toString('hex')}`,
      ocppMessageId: crypto.randomUUID(),
      chargePointId: chargerId, homeId: charger.homeId, action, payload,
      status: 'pending', requestedBy, auto, createdAt: now, sentAt: null, responseAt: null, response: null,
    };
    charger.outbox.push(command);
    if (waiter) {
      // Waiting in the queue behind a stuck command counts too, but never longer than one in-flight timeout
      const queued = setTimeout(() => this._rejectWaiter(command.id, `${chargerId} is busy and did not take ${action} in time`), INFLIGHT_TIMEOUT_MS + waiter.timeoutS * 1000);
      this.waiters.set(command.id, { ...waiter, action, timer: queued });
    }
    ocppDb.insertCommand(command).catch(err => this.log(`insertCommand: ${err.message}`));
    this.emit('command', publicCommand(command));
    this._pump(charger);
    return command;
  }

  // Send and wait for the answer. Refused while the charger is offline: a queued Reset
  // or start must not fire hours later when it reconnects.
  request(chargerId, action, payload = {}, { requestedBy = '', timeoutS = config.commandReplyTimeoutS, auto = false } = {}) {
    const charger = this.chargers.get(chargerId);
    if (!charger) return Promise.reject(httpError(404, 'unknown charge point'));
    if (charger.connectionState !== 'connected') {
      return Promise.reject(httpError(409, `${chargerId} is offline, so nothing was sent`));
    }
    return new Promise((resolve, reject) => {
      this.send(chargerId, action, payload, { requestedBy, auto, waiter: { resolve, reject, timeoutS } });
    });
  }

  _rejectWaiter(commandId, message) {
    const w = this.waiters.get(commandId);
    if (!w) return;
    clearTimeout(w.timer);
    this.waiters.delete(commandId);
    w.reject(httpError(504, message));
  }

  _pump(charger) {
    if (charger.inflight || !charger.ws || charger.ws.readyState !== 1) return;
    const command = charger.outbox.shift();
    if (!command) return;
    if (isStale(command)) {
      this._finish(charger, command, 'failed', { error: `Expired: charger was offline for more than ${config.cmdPendingTtlS} s, not sent` });
      return this._pump(charger);
    }
    charger.inflight = command;
    command.status = 'sent';
    command.sentAt = new Date().toISOString();
    charger.ws.send(JSON.stringify([2, command.ocppMessageId, command.action, command.payload]));
    command.timer = setTimeout(() => {
      if (charger.inflight === command) this._finish(charger, command, 'failed', { error: 'no answer from the charger' });
    }, INFLIGHT_TIMEOUT_MS);
    // The reply timeout of a waiting request starts now that the charger has the command
    const w = this.waiters.get(command.id);
    if (w) {
      clearTimeout(w.timer);
      w.timer = setTimeout(() => this._rejectWaiter(command.id, `${charger.id} did not answer ${command.action} within ${w.timeoutS} s`), w.timeoutS * 1000);
    }
    ocppDb.markSent(command.id, command.sentAt).catch(err => this.log(`markSent: ${err.message}`));
    this._logMessage(charger, 'outbound', command.action, command.payload);
    this.emit('command', publicCommand(command));
  }

  _handleResult(charger, uniqueId, status, payload) {
    const command = charger.inflight;
    if (!command || command.ocppMessageId !== uniqueId) {
      return this._logMessage(charger, 'inbound', status === 'accepted' ? 'CALLRESULT' : 'CALLERROR', { uniqueId, payload });
    }
    this._logMessage(charger, 'inbound', `${command.action}.${status === 'accepted' ? 'conf' : 'error'}`, payload);
    this._finish(charger, command, status, payload || {});
  }

  _finish(charger, command, status, response) {
    clearTimeout(command.timer);
    if (charger.inflight === command) charger.inflight = null;
    charger.outbox = charger.outbox.filter(c => c !== command);
    command.status = status;
    command.responseAt = new Date().toISOString();
    command.response = response;
    require('./planService').observeRestore(charger.id,command,status,response).catch(err=>this.log(`plan restore: ${err.message}`));
    ocppDb.markResult(command.id, status, command.responseAt, response).catch(err => this.log(`markResult: ${err.message}`));
    if (status === 'accepted') this._sideEffects(charger, command).catch(err => this.log(`side effect ${command.action}: ${err.message}`));
    if (status === 'failed' && command.sentAt === null) {
      this._logMessage(charger, 'system', `${command.action}.expired`, response);
    }
    const waiter = this.waiters.get(command.id);
    if (waiter) {
      clearTimeout(waiter.timer);
      this.waiters.delete(command.id);
      if (status === 'accepted') waiter.resolve({ command: publicCommand(command), reply: response });
      else waiter.reject(httpError(502, `${charger.id} returned an error: ${JSON.stringify(response).slice(0, 150)}`));
    }
    this.emit('command', publicCommand(command));
    this._emitCharger(charger);
    setImmediate(() => this._pump(charger));
  }

  async _sideEffects(charger, command) {
    const p = command.payload || {};
    const ok = command.response?.status === 'Accepted';
    if (command.action === 'ReserveNow' && ok) {
      await reservationsDb.insert({
        reservationId: p.reservationId, homeId: charger.homeId, chargerId: charger.id,
        connectorId: p.connectorId, idTag: p.idTag, expiryDate: p.expiryDate,
      });
    }
    if (command.action === 'CancelReservation' && ok) {
      await reservationsDb.setStatus(p.reservationId, 'cancelled');
    }
    if (command.action === 'SetChargingProfile' && ok && !command.auto) {
      const purpose = p.csChargingProfiles?.chargingProfilePurpose;
      // A TxProfile belongs to one transaction, which a reboot ends: not re-sent after boot
      if (purpose && purpose !== 'TxProfile') await profilesDb.save(charger.id, purpose, p);
    }
    if (command.action === 'ClearChargingProfile' && ok && !command.auto) {
      if (!Object.keys(p).length) return profilesDb.forget(charger.id);
      if (p.chargingProfilePurpose) await profilesDb.forget(charger.id, p.chargingProfilePurpose);
      if (p.id != null) {
        for (const s of await profilesDb.saved(charger.id)) {
          if (s.payload?.csChargingProfiles?.chargingProfileId === p.id) await profilesDb.forget(charger.id, s.purpose);
        }
      }
    }
  }

  // The safety maximum: the charger never draws more than its Max kW (its circuit), whatever
  // else is set. ChargePointMaxProfile id 1, in amps for its phases; a saved manual maximum
  // (ocpp.set_max_current, never above this) replaces it right after, when restored.
  sendSafetyMax(chargerId) {
    const c = this.chargers.get(chargerId);
    if (!c || c.connectionState !== 'connected') return;
    const phases = c.phases || 3;
    this.send(c.id, 'SetChargingProfile', maxCurrentPayload(ampsFor(c.maxKw, phases), phases), { requestedBy: 'safety-max', auto: true });
  }

  async _restoreProfiles(charger) {
    const safeAmps = ampsFor(charger.maxKw, charger.phases || 3);
    for (const { purpose, payload } of await profilesDb.saved(charger.id)) {
      // A saved maximum above the safety maximum (set before Max kW was lowered, or sent as a raw
      // command) would undo it at every boot: not re-sent
      const periods = payload?.csChargingProfiles?.chargingSchedule?.chargingSchedulePeriod || [];
      const unit = payload?.csChargingProfiles?.chargingSchedule?.chargingRateUnit;
      if (purpose === 'ChargePointMaxProfile' && periods.some(p => (unit === 'W' ? p.limit / (230 * (p.numberPhases || charger.phases || 3)) : p.limit) > safeAmps + 0.05)) {
        this.log(`${charger.id}: saved maximum is above its Max kW, not re-sent`);
        continue;
      }
      this.send(charger.id, 'SetChargingProfile', payload, { requestedBy: 'boot-restore', auto: true });
      this.log(`${charger.id}: re-sent saved ${purpose} after boot`);
    }
  }

  _expireQueued() {
    for (const c of this.chargers.values()) {
      for (const cmd of c.outbox.filter(isStale)) {
        this._finish(c, cmd, 'failed', { error: `Expired: charger was offline for more than ${config.cmdPendingTtlS} s, not sent` });
      }
    }
  }

  // ------------------------------------------------------------- events

  _logMessage(charger, direction, action, payload) {
    const msg = { ts: new Date().toISOString(), chargePointId: charger.id, homeId: charger.homeId, direction, action, payload };
    ocppDb.insertMessage(msg).catch(err => this.log(`insertMessage: ${err.message}`));
    this.emit('message', msg);
  }

  _emitCharger(charger) {
    this.emit('charger', this.view(charger));
  }

  close() {
    clearInterval(this.expiryTimer);
    for (const c of this.chargers.values()) c.ws?.close(1001, 'server shutting down');
  }
}

function isStale(command) {
  return command.status === 'pending' && Date.now() - new Date(command.createdAt).getTime() > config.cmdPendingTtlS * 1000;
}

function validTime(value) {
  const t = value ? new Date(value) : null;
  // Reject missing and absurd charger clocks (before 2020, or more than a day ahead)
  return t && !Number.isNaN(t.getTime()) && t.getFullYear() >= 2020 && t.getTime() < Date.now() + 86400e3 ? t.toISOString() : null;
}

function publicCommand(c) {
  const { timer, auto, ...rest } = c;
  return rest;
}

module.exports = { OcppHub, chargerIdFromPath };
