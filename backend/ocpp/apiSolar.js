'use strict';

// Smart meter readings from the company's api_solar service, for site load management
// (ocpp/loadManager.js). api_solar already syncs Huawei FusionSolar into its database with the
// company's Northbound account; reading through it (not from Huawei directly) means SolGrid never
// takes that account's single login session away from the sync.
//
//   POST /login {email, password}            -> { token } (JWT, 1 hour)
//   GET  /stations?search=&limit=            -> { data: [{ station_code, station_name, station_address, ... }] }
//   GET  /meters/latest?station_code=a,b,..  -> { data: [{ dev_id, station_code, dev_name, collect_time, stale,
//                                                 active_power_w, import_kwh_total, export_kwh_total, phases }] }
//
// A home is linked to its station by its station code (homes.station_code). A station can have two
// meters: with one it is used, with more the home picks the grid meter (load config apiSolarMeter).
//
// Sign: api_solar documents active_power_w > 0 as drawing from the grid, but asks to check it once per
// site. So SolGrid checks it itself, from the meter's own counters: while the import counter rises
// (and export does not) the power's sign is the import direction, and the other way round. Until a
// meter has shown that, its documented sign is used and the dashboard says it is not confirmed yet.

const config = require('../config');
const homesDb = require('../db/homes');
const opsDb = require('../db/operations');

const TOKEN_LIFE_MS = 50 * 60_000;   // the JWT lasts an hour: log in again a little before
const SIGN_MIN_W = 200;              // below this the counters move too slowly to tell the direction
const HISTORY_EVERY_MS = 60 * 60_000; // 14 days of meter history for the predictive status, hourly
const HISTORY_HOURS = 336;

// L1/L2/L3 grid power in kW (phases a/b/c), when all three are reported and add up to the total
// within 0.3 kW (the load manager's own check); otherwise null
function phaseKw(phases, totalKw, importSign) {
  const raw = ['a', 'b', 'c'].map(k => phases?.[k]?.active_power_w);
  if (raw.some(w => w == null || !Number.isFinite(Number(w)))) return null;
  const [L1, L2, L3] = raw.map(w => Number(w) * importSign / 1000);
  return Math.abs(L1 + L2 + L3 - totalKw) <= 0.3 ? { L1, L2, L3 } : null;
}

class ApiSolar {
  constructor({ load, log = console.log, fetchFn = globalThis.fetch }) {
    this.load = load;
    this.log = log;
    this.fetch = fetchFn;
    this.cfg = config.apiSolar;
    this.token = null;
    this.tokenAt = 0;
    this.lastPoll = { at: null, error: null };
    // dev_id -> { importSign: 1 | -1, confirmed, imp, exp, at }
    // shortcut: kept in memory, so after a restart the sign is learned again from the counters (a few
    // minutes of real power flow); store it with the home if restarts make that gap matter.
    this.signs = new Map();
    this.historyAt = new Map();   // homeId -> when its meter history was last fetched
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

  // The meters of some stations, newest reading each
  async meters(stationCodes) {
    const out = [];
    for (let i = 0; i < stationCodes.length; i += 100) {
      const body = await this.get(`/meters/latest?station_code=${encodeURIComponent(stationCodes.slice(i, i + 100).join(','))}`);
      out.push(...(body?.data || []));
    }
    return out;
  }

  // The import direction of a meter's power, learned from its counters (see the top of this file)
  _learnSign(m) {
    const s = this.signs.get(m.dev_id) || { importSign: 1, confirmed: false };
    const imp = Number(m.import_kwh_total), exp = Number(m.export_kwh_total), p = Number(m.active_power_w);
    if (s.at && s.at !== m.collect_time && Number.isFinite(imp) && Number.isFinite(exp) && Math.abs(p) >= SIGN_MIN_W) {
      const dImp = imp - s.imp, dExp = exp - s.exp;
      let sign = null;
      if (dImp > 0 && dExp <= 0) sign = Math.sign(p);
      else if (dExp > 0 && dImp <= 0) sign = -Math.sign(p);
      if (sign) {
        if (sign !== s.importSign) this.log(`api_solar: meter ${m.dev_id} counts grid import as ${sign > 0 ? 'positive' : 'negative'} power`);
        s.importSign = sign;
        s.confirmed = true;
      }
    }
    Object.assign(s, { imp, exp, at: m.collect_time });
    this.signs.set(m.dev_id, s);
    return s;
  }

  // One round: every home with the site limit on and a station gets its meter's newest reading
  async poll() {
    const homeIds = this.load.enabledHomeIds();
    if (!homeIds.length) return;
    const homes = (await homesDb.list(homeIds)).filter(h => h.stationCode);
    if (!homes.length) return;
    const all = await this.meters([...new Set(homes.map(h => h.stationCode))]);
    for (const home of homes) {
      const list = all.filter(m => m.station_code === home.stationCode);
      const choices = list.map(m => ({ devId: m.dev_id, name: m.dev_name || m.dev_id }));
      const wanted = this.load.meterChoice(home.id);
      const m = wanted ? list.find(x => x.dev_id === wanted) : list.length === 1 ? list[0] : null;
      if (!m) {
        this.load.feedResult(home.id, {
          meters: choices,
          error: !list.length ? `station ${home.stationCode} has no smart meter in api_solar`
            : wanted ? `meter ${wanted} is not at station ${home.stationCode}; pick another`
              : `station ${home.stationCode} has ${list.length} meters: pick the grid meter`,
        });
        continue;
      }
      if (m.stale || !m.collect_time || m.active_power_w == null) {
        this.load.feedResult(home.id, { meters: choices, devId: m.dev_id, error: m.collect_time ? `the meter's newest reading in api_solar is ${Math.round((m.age_seconds || 0) / 60)} min old` : 'the meter has no reading yet' });
        continue;
      }
      const sign = this._learnSign(m);
      const kw = (Number(m.active_power_w) * sign.importSign) / 1000;
      const phases = phaseKw(m.phases, kw, sign.importSign);
      const result = { meters: choices, devId: m.dev_id, raw: Number(m.active_power_w), kw, phaseKw: phases, meterAt: new Date(m.collect_time).toISOString(), signConfirmed: sign.confirmed };
      try {
        this.load.addReading(home.id, kw, Date.parse(m.collect_time), phases);
        this.load.feedResult(home.id, result);
      } catch (err) {
        this.load.feedResult(home.id, { ...result, error: err.message });
      }
      if (Date.now() - (this.historyAt.get(home.id) || 0) >= HISTORY_EVERY_MS) {
        this.historyAt.set(home.id, Date.now());
        await this._history(home.id, m.dev_id, sign.importSign);
      }
    }
    this.lastPoll = { at: new Date().toISOString(), error: null };
  }

  // 14 days of one meter's readings, less the chargers' stored power, for the predictive status
  async _history(homeId, devId, importSign) {
    try {
      const body = await this.get(`/meters/history?dev_id=${encodeURIComponent(devId)}&hours=${HISTORY_HOURS}`);
      const points = (body?.data || []).map(r => {
        const at = Date.parse(r.collect_time), w = r.active_power_w;
        if (!Number.isFinite(at) || w == null || !Number.isFinite(Number(w))) return null;
        const kw = Number(w) * importSign / 1000;
        return { at, kw, phaseKw: phaseKw(r.phases, kw, importSign) };
      }).filter(Boolean).sort((a, b) => a.at - b.at);
      const samples = new Map();
      for (const s of await opsDb.samplesSince(homeId, points[0]?.at ?? Date.now())) {
        if (!samples.has(s.charger_id)) samples.set(s.charger_id, []);
        samples.get(s.charger_id).push({ at: new Date(s.measured_at).getTime(), kw: Number(s.kw) });
      }
      this.load.setHistory(homeId, points, samples);
    } catch (err) {
      this.load.setHistory(homeId, null, null, / answered 404$/.test(err.message)
        ? 'api_solar has no /meters/history yet: deploy the api_solar update' : err.message);
    }
  }

  status() {
    return { configured: this.enabled(), url: this.cfg.url || '', pollS: this.cfg.pollS, ...this.lastPoll };
  }
}

module.exports = { ApiSolar, phaseKw };
