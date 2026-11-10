'use strict';

// Scriptable OCPP 1.6J charger, used by simulate-charger.js and the tests.

const EventEmitter = require('events');
const WebSocket    = require('ws');

class SimCharger extends EventEmitter {
  constructor({ url, id, password, idTag = 'GUEST', protocols = ['ocpp1.6'] }) {
    super();
    Object.assign(this, { url: `${url.replace(/\/+$/, '')}/${encodeURIComponent(id)}`, id, password, idTag, protocols });
    this.counter = 1;
    this.pending = new Map();
    this.received = [];          // server CALLs: { action, payload }
    this.transactionId = null;
    this.meterWh = 0;
    // Answers to server CALLs; override per test
    this.answers = {
      RemoteStartTransaction: () => ({ status: 'Accepted' }),
      RemoteStopTransaction: p => ({ status: p.transactionId === this.transactionId ? 'Accepted' : 'Rejected' }),
      SetChargingProfile: () => ({ status: 'Accepted' }),
      ClearChargingProfile: () => ({ status: 'Accepted' }),
      GetConfiguration: p => ({ configurationKey: [{ key: 'HeartbeatInterval', value: '60', readonly: false }], unknownKey: [] }),
      ChangeConfiguration: () => ({ status: 'Accepted' }),
      Reset: () => ({ status: 'Accepted' }),
      UnlockConnector: () => ({ status: 'Unlocked' }),
      TriggerMessage: () => ({ status: 'Accepted' }),
      ReserveNow: () => ({ status: 'Accepted' }),
      CancelReservation: () => ({ status: 'Accepted' }),
      GetCompositeSchedule: () => ({ status: 'Accepted', connectorId: 1, chargingSchedule: { chargingRateUnit: 'W', chargingSchedulePeriod: [{ startPeriod: 0, limit: 7400 }] } }),
      GetLocalListVersion: () => ({ listVersion: 0 }),
      SendLocalList: () => ({ status: 'Accepted' }),
      ChangeAvailability: () => ({ status: 'Accepted' }),
      ClearCache: () => ({ status: 'Accepted' }),
      DataTransfer: () => ({ status: 'Accepted' }),
    };
  }

  // Resolves once connected and booted; rejects with the HTTP status if the server refuses
  connect({ boot = true } = {}) {
    const headers = {};
    if (this.password !== undefined) {
      headers.Authorization = `Basic ${Buffer.from(`${this.id}:${this.password}`).toString('base64')}`;
    }
    this.ws = new WebSocket(this.url, this.protocols, { headers });
    this.ws.on('message', raw => this._onMessage(raw));
    this.ws.on('close', (code, reason) => this.emit('close', code, String(reason)));
    return new Promise((resolve, reject) => {
      this.ws.once('unexpected-response', (req, res) => reject(Object.assign(new Error(`refused ${res.statusCode}`), { status: res.statusCode })));
      this.ws.once('error', reject);
      this.ws.once('open', async () => {
        try {
          if (boot) await this.boot();
          resolve(this);
        } catch (err) { reject(err); }
      });
    });
  }

  async boot() {
    const res = await this.call('BootNotification', { chargePointVendor: 'SimVendor', chargePointModel: 'SIM-100', chargePointSerialNumber: this.id, firmwareVersion: '1.0.0' });
    await this.status(0, 'Available');
    await this.status(1, 'Available');
    return res;
  }

  call(action, payload = {}) {
    return new Promise((resolve, reject) => {
      const id = `sim-${this.counter++}`;
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`${action} timed out`)); }, 10_000);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify([2, id, action, payload]));
    });
  }

  status(connectorId, status, errorCode = 'NoError') {
    return this.call('StatusNotification', { connectorId, errorCode, status, timestamp: new Date().toISOString() });
  }

  async startSession(idTag = this.idTag, connectorId = 1) {
    await this.status(connectorId, 'Preparing');
    const res = await this.call('StartTransaction', { connectorId, idTag, meterStart: this.meterWh, timestamp: new Date().toISOString() });
    if (res.idTagInfo?.status === 'Accepted') {
      this.transactionId = res.transactionId;
      await this.status(connectorId, 'Charging');
    } else {
      await this.status(connectorId, 'Available');
    }
    return res;
  }

  async meter(addWh = 500, watts = 2000, at = new Date().toISOString()) {
    this.meterWh += addWh;
    return this.call('MeterValues', {
      connectorId: 1, transactionId: this.transactionId,
      meterValue: [{ timestamp: at, sampledValue: [
        { value: String(this.meterWh), unit: 'Wh', measurand: 'Energy.Active.Import.Register' },
        { value: String(watts), unit: 'W', measurand: 'Power.Active.Import' },
      ] }],
    });
  }

  async stopSession(reason = 'Local') {
    const transactionId = this.transactionId;
    this.transactionId = null;
    const res = await this.call('StopTransaction', { transactionId, meterStop: this.meterWh, reason, timestamp: new Date().toISOString() });
    await this.status(1, 'Available');
    return res;
  }

  // Waits for the server to send a CALL with this action
  waitFor(action, timeoutMs = 5000) {
    const seen = this.received.find(r => r.action === action && !r.claimed);
    if (seen) { seen.claimed = true; return Promise.resolve(seen.payload); }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.off('call', on); reject(new Error(`no ${action} within ${timeoutMs} ms`)); }, timeoutMs);
      const on = r => {
        if (r.action !== action || r.claimed) return;
        r.claimed = true;
        clearTimeout(timer);
        this.off('call', on);
        resolve(r.payload);
      };
      this.on('call', on);
    });
  }

  _onMessage(raw) {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    const [type, id, a, b] = msg;
    if (type === 3 || type === 4) {
      const p = this.pending.get(id);
      if (!p) return;
      this.pending.delete(id);
      clearTimeout(p.timer);
      return type === 3 ? p.resolve(a) : p.reject(new Error(`${a}: ${b}`));
    }
    if (type === 2) {
      const entry = { action: a, payload: b };
      this.received.push(entry);
      const answer = this.answers[a];
      if (answer === null) return;   // simulate a charger that never answers
      this.ws.send(JSON.stringify([3, id, answer ? answer(b) : {}]));
      this.emit('call', entry);
      if (a === 'RemoteStartTransaction' && this.autoStart) setTimeout(() => this.startSession(b.idTag), 50);
      if (a === 'RemoteStopTransaction' && this.autoStart && b.transactionId === this.transactionId) setTimeout(() => this.stopSession('Remote'), 50);
    }
  }

  close() {
    return new Promise(resolve => {
      if (!this.ws || this.ws.readyState === WebSocket.CLOSED) return resolve();
      this.ws.once('close', () => resolve());
      this.ws.close();
    });
  }
}

module.exports = { SimCharger };
