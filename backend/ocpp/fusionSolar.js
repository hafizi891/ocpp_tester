'use strict';

// Building meter readings from Huawei FusionSolar (Northbound "thirdData" API), for site load
// management (ocpp/loadManager.js). One company account (FUSIONSOLAR_* in .env) reads every home's
// grid meter in one batched call every FUSIONSOLAR_POLL_S: the API allows about one call a minute
// per endpoint and one login session per account, and refreshes its data about every 5 minutes.
//
// Per home (load config): fusionMeterId (the meter's devId), fusionDevTypeId (17 grid meter or
// 47 power sensor), fusionUnit (W or kW: the docs say kW, meters have been seen sending W) and
// fusionExportPositive (Huawei meters count power fed into the grid as positive, so grid import is
// the negative of active_power). The dashboard shows the raw value next to the result to check both.

const config = require('../config');

const RELOGIN = new Set([305, 306]);   // session expired or ended

class FusionSolar {
  constructor({ load, log = console.log, fetchFn = globalThis.fetch }) {
    this.load = load;
    this.log = log;
    this.fetch = fetchFn;
    this.cfg = config.fusionSolar;
    this.token = null;
    this.meterCache = null;   // { at, meters }
    this.lastPoll = { at: null, error: null };
  }

  enabled() { return Boolean(this.cfg.url && this.cfg.user && this.cfg.systemCode); }

  start() {
    if (!this.enabled()) return this;
    this.log(`FusionSolar: reading meters from ${this.cfg.url} every ${this.cfg.pollS} s`);
    this.timer = setInterval(() => this.poll().catch(err => this._failed(err)), this.cfg.pollS * 1000);
    this.timer.unref?.();
    setTimeout(() => this.poll().catch(err => this._failed(err)), 5000).unref?.();
    return this;
  }

  close() { clearInterval(this.timer); }

  _failed(err) {
    this.lastPoll = { at: new Date().toISOString(), error: err.message };
    this.log(`FusionSolar: ${err.message}`);
  }

  async _login() {
    const res = await this.fetch(`${this.cfg.url}/thirdData/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userName: this.cfg.user, systemCode: this.cfg.systemCode }),
      signal: AbortSignal.timeout(15_000),
    });
    const body = await res.json().catch(() => ({}));
    if (!body.success) throw new Error(`login refused (failCode ${body.failCode ?? res.status}${body.message ? `: ${body.message}` : ''})`);
    // Clients in the wild read it from a response header or from the XSRF-TOKEN cookie: take either
    const cookie = /XSRF-TOKEN=([^;]+)/i.exec(res.headers.get('set-cookie') || '');
    this.token = res.headers.get('xsrf-token') || (cookie && cookie[1]);
    if (!this.token) throw new Error('login gave no session token');
  }

  async call(path, body = {}, retried = false) {
    if (!this.token) await this._login();
    const res = await this.fetch(`${this.cfg.url}/thirdData/${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'XSRF-TOKEN': this.token },
      body: JSON.stringify(body), signal: AbortSignal.timeout(20_000),
    });
    const out = await res.json().catch(() => ({ success: false, failCode: res.status }));
    if (!out.success && RELOGIN.has(out.failCode) && !retried) {
      this.token = null;
      return this.call(path, body, true);
    }
    if (out.failCode === 407) throw new Error(`${path}: FusionSolar says too many requests; raise FUSIONSOLAR_POLL_S`);
    if (!out.success) throw new Error(`${path} failed (failCode ${out.failCode}${out.message ? `: ${out.message}` : ''})`);
    return out.data;
  }

  // Every grid meter / power sensor the account can see, for picking one per home (cached 10 min)
  async meters() {
    if (this.meterCache && Date.now() - this.meterCache.at < 10 * 60_000) return this.meterCache.meters;
    let stations;
    try {
      stations = (await this.call('getStationList')).map(s => ({ code: s.stationCode, name: s.stationName }));
    } catch (err) {
      // Newer accounts only have the paged station list
      if (!/failCode 401/.test(err.message)) throw err;
      stations = ((await this.call('stations', { pageNo: 1 }))?.list || []).map(s => ({ code: s.plantCode, name: s.plantName }));
    }
    const meters = [];
    // The device list takes up to 100 stations at a time
    for (let i = 0; i < stations.length; i += 100) {
      const part = stations.slice(i, i + 100);
      for (const d of await this.call('getDevList', { stationCodes: part.map(s => s.code).join(',') }) || []) {
        if (![17, 47].includes(Number(d.devTypeId))) continue;
        const station = part.find(s => s.code === d.stationCode);
        meters.push({ devId: String(d.id), devName: d.devName || '', devTypeId: Number(d.devTypeId), stationCode: d.stationCode, stationName: station?.name || '' });
      }
    }
    this.meterCache = { at: Date.now(), meters };
    return meters;
  }

  // One round: every home with a FusionSolar meter gets a reading
  async poll() {
    const homes = this.load.fusionHomes();
    if (!homes.length) return;
    const byType = new Map();
    for (const h of homes) byType.set(h.devTypeId, [...(byType.get(h.devTypeId) || []), h]);
    for (const [devTypeId, list] of byType) {
      for (let i = 0; i < list.length; i += 100) {
        const part = list.slice(i, i + 100);
        const data = await this.call('getDevRealKpi', { devIds: [...new Set(part.map(h => h.meterId))].join(','), devTypeId });
        for (const h of part) {
          const item = (data || []).find(d => String(d.devId) === h.meterId);
          const raw = Number(item?.dataItemMap?.active_power);
          if (!item || !Number.isFinite(raw)) {
            this.load.fusionResult(h.homeId, { error: `no active_power for meter ${h.meterId}` });
            continue;
          }
          const kw = (h.unit === 'kW' ? raw : raw / 1000) * (h.exportPositive ? -1 : 1);
          // shortcut: the API gives no measuring time, so the reading counts as now although it can
          // be up to ~5 minutes old; the cushion covers that. Use a time from the data if one appears.
          try {
            this.load.addReading(h.homeId, kw);
            this.load.fusionResult(h.homeId, { raw, kw });
          } catch (err) {
            this.load.fusionResult(h.homeId, { raw, error: err.message });
          }
        }
      }
    }
    this.lastPoll = { at: new Date().toISOString(), error: null };
  }

  status() {
    return { configured: this.enabled(), url: this.cfg.url || '', pollS: this.cfg.pollS, ...this.lastPoll };
  }
}

module.exports = { FusionSolar };
