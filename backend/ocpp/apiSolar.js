'use strict';

// Building meter readings from the company's api_solar service, for site load management
// (ocpp/loadManager.js). api_solar already syncs Huawei FusionSolar into its database with the
// company's Northbound account; reading through it (not from Huawei directly) means SolGrid never
// takes that account's single login session away from the sync.
//
//   POST /login {email, password}          -> { token } (JWT, 1 hour)
//   GET  /stations?search=&limit=          -> { data: [{ station_code, station_name, ... }] }
//   GET  /overview?station_code=&source_system=fusionsolar
//        -> realtimeInfo.powerData[0] = { collect_time, grid, pv, load }
//
// grid is the station's smart meter (power sensor) in kW, positive while exporting (api_solar
// computes load = pv - grid), so the site's grid import is -grid. collect_time is when the meter
// was read, which the site limit uses to line the reading up with the chargers' power.

const config = require('../config');

const TOKEN_LIFE_MS = 50 * 60_000;   // the JWT lasts an hour: log in again a little before

class ApiSolar {
  constructor({ load, log = console.log, fetchFn = globalThis.fetch }) {
    this.load = load;
    this.log = log;
    this.fetch = fetchFn;
    this.cfg = config.apiSolar;
    this.token = null;
    this.tokenAt = 0;
    this.lastPoll = { at: null, error: null };
    this.seen = new Map();   // homeId -> collect_time already passed on
  }

  enabled() { return Boolean(this.cfg.url && this.cfg.email && this.cfg.password); }

  start() {
    if (!this.enabled()) return this;
    this.log(`api_solar: reading smart meters from ${this.cfg.url} every ${this.cfg.pollS} s`);
    this.timer = setInterval(() => this.poll().catch(err => this._failed(err)), this.cfg.pollS * 1000);
    this.timer.unref?.();
    setTimeout(() => this.poll().catch(err => this._failed(err)), 5000).unref?.();
    return this;
  }

  close() { clearInterval(this.timer); }

  _failed(err) {
    this.lastPoll = { at: new Date().toISOString(), error: err.message };
    this.log(`api_solar: ${err.message}`);
  }

  async _login() {
    const res = await this.fetch(`${this.cfg.url}/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: this.cfg.email, password: this.cfg.password }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`api_solar refused the login (${res.status}); check API_SOLAR_EMAIL and API_SOLAR_PASSWORD`);
    const body = await res.json();
    if (!body.token) throw new Error('api_solar login gave no token');
    this.token = body.token;
    this.tokenAt = Date.now();
  }

  async get(path, retried = false) {
    if (!this.token || Date.now() - this.tokenAt > TOKEN_LIFE_MS) await this._login();
    const res = await this.fetch(`${this.cfg.url}${path}`, {
      headers: { Authorization: `Bearer ${this.token}` }, signal: AbortSignal.timeout(20_000),
    });
    if (res.status === 401 && !retried) { this.token = null; return this.get(path, true); }
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`api_solar ${path.split('?')[0]} answered ${res.status}`);
    return res.json();
  }

  // Stations to link a home to (by name or code)
  async stations(search = '') {
    const body = await this.get(`/stations?limit=50&search=${encodeURIComponent(search)}`);
    return (body?.data || []).map(s => ({
      stationCode: String(s.station_code), name: s.station_name || '', brand: s.schema_name || s.brand || '',
      address: s.station_address || '',
    }));
  }

  // One home's latest meter reading: { kw (grid import), at (ms), raw (api_solar grid) }
  async reading(stationCode) {
    const body = await this.get(`/overview?station_code=${encodeURIComponent(stationCode)}&source_system=fusionsolar`);
    if (!body) throw new Error(`api_solar does not know station ${stationCode}`);
    const p = body.realtimeInfo?.powerData?.[0];
    const grid = p?.grid;
    if (grid === null || grid === undefined || !Number.isFinite(Number(grid)) || !p.collect_time) {
      throw new Error(`station ${stationCode} has no smart meter reading in api_solar`);
    }
    let at = Date.parse(p.collect_time);
    let note = null;
    // A meter time in the future means a time zone mix-up somewhere: use the arrival time instead
    if (!Number.isFinite(at) || at > Date.now() + 60_000) {
      note = `meter time ${p.collect_time} is unusable, so the arrival time is used`;
      at = Date.now();
    }
    return { kw: -Number(grid), at, raw: Number(grid), collectTime: p.collect_time, note };
  }

  // One round: every home linked to a station gets its newest reading (a reading seen before is skipped)
  async poll() {
    for (const h of this.load.feedHomes()) {
      try {
        const r = await this.reading(h.stationCode);
        const result = { raw: r.raw, kw: r.kw, meterAt: new Date(r.at).toISOString(), note: r.note };
        if (this.seen.get(h.homeId) === r.collectTime) { this.load.feedResult(h.homeId, { ...result, unchanged: true }); continue; }
        this.load.addReading(h.homeId, r.kw, r.at);
        this.seen.set(h.homeId, r.collectTime);
        this.load.feedResult(h.homeId, result);
      } catch (err) {
        this.load.feedResult(h.homeId, { error: err.message });
      }
    }
    this.lastPoll = { at: new Date().toISOString(), error: null };
  }

  status() {
    return { configured: this.enabled(), url: this.cfg.url || '', pollS: this.cfg.pollS, ...this.lastPoll };
  }
}

module.exports = { ApiSolar };
