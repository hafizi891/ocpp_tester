'use strict';

const store = require('./db/operations');

function category(c) {
  if (c.connectionState !== 'connected') return 'offline';
  if (c.status === 'fault') return 'faulted';
  const states = Object.values(c.connectors || {}).map(s => s.status);
  if (states.some(s => ['SuspendedEV', 'SuspendedEVSE'].includes(s)) && !states.includes('Charging')) return 'paused';
  if (states.includes('Charging') || c.status === 'active') return 'charging';
  if (states.includes('Preparing') || states.includes('Finishing') || states.includes('Reserved')) return 'occupied';
  if (states.includes('Unavailable')) return 'unavailable';
  return 'available';
}

class Operations {
  constructor({ hub, load, log = console.log }) { Object.assign(this, { hub, load, log }); }

  start() {
    this.timer = setInterval(() => this.refresh().catch(e => this.log(`operations: ${e.message}`)), 30_000);
    this.pruneTimer = setInterval(() => store.prune().catch(e => this.log(`operations retention: ${e.message}`)), 3600_000);
    this.timer.unref?.(); this.pruneTimer.unref?.();
    return this;
  }

  refresh() {
    if (this.running) return this.running;
    this.running = this._refresh().finally(() => { this.running = null; });
    return this.running;
  }

  async _refresh() {
    const alerts = [], samples = [];
    const add = (homeId, chargerId, code, severity, message) => alerts.push({
      homeId, chargerId, code, severity, message, fingerprint: JSON.stringify([homeId, chargerId || '', code]),
    });
    const all = this.hub.list();
    for (const c of all) {
      if (category(c) === 'offline') add(c.homeId, c.id, 'offline', 'warning', c.lastSeen ? 'Charger disconnected; remote commands unavailable' : 'Charger has never connected');
      if (c.status === 'fault') {
        const errors = Object.entries(c.connectors || {}).filter(([, s]) => s.status === 'Faulted').map(([id, s]) => `connector ${id}: ${s.errorCode || 'unspecified error'}`);
        add(c.homeId, c.id, 'fault', 'critical', errors.join('; ') || 'Charger reported a fault');
      }
      const expiry = this.load.get(c.homeId).config.chargerStaleAfterS;
      const age = Date.now() - Date.parse(c.powerAt || '');
      if (c.connectionState === 'connected' && this.hub.activeSessions(c.id).length && (!Number.isFinite(age) || age > expiry * 1000)) {
        add(c.homeId, c.id, 'stale power', 'warning', 'Active session has no recent charger power reading');
      }
      if (category(c) === 'charging' && Number.isFinite(age) && age <= expiry * 1000 && c.kw < 0.1 &&
        this.hub.activeSessions(c.id).some(s => Date.now() - Date.parse(s.startedAt) > 10 * 60_000)) {
        add(c.homeId, c.id, 'zero power', 'warning', 'Session is over 10 minutes old and currently reports no charging power; check the car and charger');
      }
      if (c.powerAt && Number.isFinite(c.kw) && Number.isFinite(age) && age >= -5000 && age <= expiry * 1000) {
        samples.push({ id: c.id, homeId: c.homeId, at: c.powerAt, kw: c.kw });
      }
    }
    for (const homeId of new Set(all.map(c => c.homeId))) {
      const { config, status } = this.load.get(homeId);
      if (!config.enabled) continue;
      for (const a of status.alerts || []) add(homeId, a.chargerId, `load:${a.code}`, a.code === 'not following' ? 'critical' : 'warning', a.message);
      if (!status.reading) add(homeId, null, 'meter', 'warning', 'Site sharing has no building-meter reading');
      else if (Date.now() - Date.parse(status.reading.at) > config.staleAfterMin * 60_000) add(homeId, null, 'meter', 'warning', 'Building-meter reading is too old for site sharing');
    }
    await store.reconcile(alerts, samples);
    await require('./db/homeownerNotifications').recordFaults();
  }

  async close() { clearInterval(this.timer); clearInterval(this.pruneTimer); await this.running; }
}

module.exports = { Operations, category };
