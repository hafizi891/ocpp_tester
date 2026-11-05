'use strict';

// Solar charging, one controller per home. The available power (solar minus house load)
// is split across the home's connected chargers, in amps per phase, in its own slots (id 20 for
// new sessions, id 21 for the session charging now; stack level 1), so it never overwrites the
// user's session limit or maximum. Under 6 A per phase a charger pauses (limit 0). Each limit
// expires (SOLAR_TTL_S), so the last one is sent again every REFRESH_S, in both modes.

const dns   = require('dns').promises;
const net   = require('net');
const profilesDb = require('../db/profiles');
const { solarPayload, phasesFromMeter, SOLAR_PROFILE_ID, SOLAR_TX_PROFILE_ID, SOLAR_TTL_S } = require('./profiles');
const { pushLimit } = require('./limits');
const { httpError } = require('../auth/crypto');

const DEFAULTS = {
  mode: 'manual', manualKw: 0, autoUrl: '', autoField: 'power', autoUnit: 'W', autoInterval: 60, houseKw: 0, enabled: false,
};
const FIELDS = Object.keys(DEFAULTS);
const REFRESH_S = SOLAR_TTL_S / 3;   // two missed refreshes still leave the limit in force

class SolarManager {
  constructor(hub, log = console.log) {
    this.hub = hub;
    this.log = log;
    this.homes = new Map();   // homeId -> { cfg, status, timer }
    hub.on('boot', view => {
      // A rebooted charger forgot the solar limit: send the last one again
      const h = this.homes.get(view.homeId);
      if (h?.cfg.enabled && h.status.lastUpdate) this._push(view.homeId, h.status.availableKw);
    });
  }

  async init() {
    for (const { home_id: homeId, config } of await profilesDb.solarConfigs()) {
      this._home(homeId).cfg = { ...DEFAULTS, ...config };
      this._start(homeId);
    }
  }

  _home(homeId) {
    if (!this.homes.has(homeId)) {
      this.homes.set(homeId, { cfg: { ...DEFAULTS }, status: { solarKw: 0, availableKw: 0, lastUpdate: null, error: null, polling: false }, timer: null });
    }
    return this.homes.get(homeId);
  }

  get(homeId) {
    const h = this._home(homeId);
    return { config: { ...h.cfg }, status: { ...h.status } };
  }

  async update(homeId, partial) {
    const changes = Object.fromEntries(Object.entries(partial || {}).filter(([k]) => FIELDS.includes(k)));
    if (changes.mode && !['manual', 'auto'].includes(changes.mode)) throw httpError(400, "mode must be 'manual' or 'auto'");
    if (changes.autoUrl) await assertPublicUrl(changes.autoUrl);
    const h = this._home(homeId);
    h.cfg = { ...h.cfg, ...changes };
    await profilesDb.saveSolar(homeId, h.cfg);
    if (!h.cfg.enabled) this._clear(homeId);
    this._start(homeId);
    return this.get(homeId);
  }

  async setManual(homeId, kw) {
    const value = Number(kw);
    if (!Number.isFinite(value) || value < 0 || value > 1000) throw httpError(400, 'kW must be between 0 and 1000');
    const h = this._home(homeId);
    h.cfg.manualKw = value;
    await profilesDb.saveSolar(homeId, h.cfg);
    if (h.cfg.mode === 'manual' && h.cfg.enabled) this._apply(homeId, value);
    return this.get(homeId);
  }

  async clear(homeId) {
    const h = this._home(homeId);
    h.cfg.enabled = false;
    await profilesDb.saveSolar(homeId, h.cfg);
    this._stop(homeId);
    this._clear(homeId);
    return this.get(homeId);
  }

  _start(homeId) {
    const h = this._home(homeId);
    this._stop(homeId);
    if (!h.cfg.enabled) return;
    h.refresh = setInterval(() => {
      if (h.status.lastUpdate) this._push(homeId, h.status.availableKw);
    }, REFRESH_S * 1000);
    h.refresh.unref?.();
    if (h.cfg.mode === 'manual') return this._apply(homeId, h.cfg.manualKw);
    if (!h.cfg.autoUrl) return;
    h.status.polling = true;
    const poll = () => this._poll(homeId).catch(err => { h.status = { ...h.status, error: err.message, lastUpdate: new Date().toISOString() }; });
    poll();
    h.timer = setInterval(poll, Math.max(30, Number(h.cfg.autoInterval) || 60) * 1000);
  }

  _stop(homeId) {
    const h = this._home(homeId);
    if (h.timer) clearInterval(h.timer);
    if (h.refresh) clearInterval(h.refresh);
    h.timer = h.refresh = null;
    h.status.polling = false;
  }

  async _poll(homeId) {
    const h = this._home(homeId);
    await assertPublicUrl(h.cfg.autoUrl);
    const res = await fetch(h.cfg.autoUrl, { signal: AbortSignal.timeout(8000), redirect: 'error' });
    if (!res.ok) throw new Error(`inverter answered ${res.status}`);
    let value = await res.json();
    for (const part of String(h.cfg.autoField || 'power').split('.')) value = value?.[part];
    let kw = Number(value) || 0;
    if (h.cfg.autoUnit === 'W') kw /= 1000;
    this._apply(homeId, kw);
  }

  _apply(homeId, solarKw) {
    const h = this._home(homeId);
    const available = Math.max(0, solarKw - (Number(h.cfg.houseKw) || 0));
    h.status = { solarKw, availableKw: available, lastUpdate: new Date().toISOString(), error: null, polling: Boolean(h.timer) };
    this._push(homeId, available);
  }

  _push(homeId, availableKw) {
    const online = this.hub.list([homeId]).filter(c => c.connectionState === 'connected');
    if (!online.length) return;
    const share = availableKw / online.length;
    for (const c of online) {
      // The phases the charger is using, from its last meter reading; until then the phases it is wired for
      const phases = phasesFromMeter(this.hub.get(c.id)?.meter) || c.phases || 3;
      pushLimit(this.hub, c.id, solarPayload(Math.min(share, c.maxKw), phases), { requestedBy: 'solar' });
    }
  }

  _clear(homeId) {
    const h = this._home(homeId);
    h.status = { ...h.status, solarKw: 0, availableKw: 0 };
    for (const c of this.hub.list([homeId]).filter(x => x.connectionState === 'connected')) {
      this.hub.send(c.id, 'ClearChargingProfile', { id: SOLAR_PROFILE_ID }, { requestedBy: 'solar', auto: true });
      this.hub.send(c.id, 'ClearChargingProfile', { id: SOLAR_TX_PROFILE_ID }, { requestedBy: 'solar', auto: true });
    }
  }

  close() {
    for (const id of this.homes.keys()) this._stop(id);
  }
}

// The server must not be used to reach its own network (database, broker, cloud metadata)
async function assertPublicUrl(url) {
  let u;
  try { u = new URL(url); } catch { throw httpError(400, 'solar URL is not a valid address'); }
  if (!['http:', 'https:'].includes(u.protocol)) throw httpError(400, 'solar URL must start with http:// or https://');
  const addrs = net.isIP(u.hostname) ? [{ address: u.hostname }] : await dns.lookup(u.hostname, { all: true }).catch(() => []);
  if (!addrs.length) throw httpError(400, `cannot resolve ${u.hostname}`);
  if (addrs.some(a => isPrivate(a.address))) throw httpError(400, 'solar URL must be a public internet address');
}

function isPrivate(ip) {
  if (net.isIPv6(ip)) {
    const v = ip.toLowerCase();
    if (v.startsWith('::ffff:')) return isPrivate(v.slice(7));
    return v === '::1' || v === '::' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80');
  }
  const [a, b] = ip.split('.').map(Number);
  return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
}

module.exports = { SolarManager, FIELDS: FIELDS };
