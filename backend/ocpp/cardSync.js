'use strict';

// Keeps each charger's own card list (OCPP local authorization list) the same as the home's list
// in SolGrid: the listed cards with their status, plus the homeowners' own cards. A charger uses
// that list when it cannot reach the Pi, so a blocked card stays blocked and a new card works
// even while the Pi or the internet is down.
//
// Every card change raises the home's card_list_version. A few seconds later (several quick edits
// become one send) each connected charger of the home is asked for its list version and gets the
// full list if it differs. A charger that reconnects, or moves to another home, is checked the
// same way. Chargers without a local list (version -1) are left alone until they boot again.

const homes = require('../db/homes');
const tags = require('../db/tags');
const users = require('../db/users');

const iso = t => (t ? new Date(t).toISOString() : null);

// The list the home's chargers should hold
async function buildList(homeId) {
  const [listed, drivers] = await Promise.all([tags.list(homeId), users.namesByTag(homeId)]);
  const entries = listed.map(t => ({
    idTag: t.idTag,
    idTagInfo: Object.fromEntries(Object.entries({
      status: t.status || 'Accepted', expiryDate: iso(t.expiryDate), parentIdTag: t.parentIdTag,
    }).filter(([, v]) => v)),
  }));
  // A listed entry wins: a homeowner's card that staff blocked stays blocked
  const seen = new Set(entries.map(e => e.idTag));
  for (const idTag of drivers.keys()) {
    if (!seen.has(idTag)) entries.push({ idTag, idTagInfo: { status: 'Accepted' } });
  }
  return entries;
}

class CardSync {
  constructor({ hub, log, delayMs = 30000 }) {
    this.hub = hub;
    this.log = log;
    this.delayMs = delayMs;
    this.timers = new Map();        // homeId -> pending send
    this.unsupported = new Set();   // charger ids that reported no local list
    this.known = new Map();         // charger id -> { homeId, connected }, to see changes
    this.running = new Map();       // charger id -> promise, one sync per charger at a time
  }

  start() {
    this.hub.on('charger', view => this._onCharger(view));
    this.hub.on('boot', view => {
      this.unsupported.delete(view.id);   // new firmware may support it now
      this._later(view.id, 5000);
    });
    return this;
  }

  _onCharger(view) {
    const before = this.known.get(view.id);
    const connected = view.connectionState === 'connected';
    this.known.set(view.id, { homeId: view.homeId, connected });
    if (!connected || !view.homeId) return;
    if (!before || !before.connected || before.homeId !== view.homeId) this._later(view.id, 10000);
  }

  _later(chargerId, ms) {
    const t = setTimeout(() => this.syncCharger(chargerId).catch(err => this.log(`card sync ${chargerId}: ${err.message}`)), ms);
    t.unref?.();
  }

  // After any card change at a home: raise its version, then send to its chargers shortly
  async homeChanged(homeId) {
    if (!homeId) return;
    await homes.bumpCardListVersion(homeId);
    clearTimeout(this.timers.get(homeId));
    const t = setTimeout(() => {
      this.timers.delete(homeId);
      this.syncHome(homeId).catch(err => this.log(`card sync home ${homeId}: ${err.message}`));
    }, this.delayMs);
    t.unref?.();
    this.timers.set(homeId, t);
  }

  // A user's card or homes changed: every home they belong to, before and after
  async homesChanged(homeIds) {
    for (const id of new Set((homeIds || []).filter(Boolean))) await this.homeChanged(id);
  }

  async syncHome(homeId) {
    const ids = this.hub.list([homeId]).filter(c => c.connectionState === 'connected').map(c => c.id);
    const results = {};
    for (const id of ids) results[id] = await this.syncCharger(id).catch(err => `failed: ${err.message}`);
    return results;
  }

  // 'current', 'sent', 'unsupported', 'offline', 'no home', or 'refused: <status>'.
  // force: send even when the charger already reports this version (the app's "Send local list").
  syncCharger(chargerId, { force = false } = {}) {
    const previous = this.running.get(chargerId) || Promise.resolve();
    const next = previous.catch(() => {}).then(() => this._sync(chargerId, force));
    this.running.set(chargerId, next);
    next.finally(() => { if (this.running.get(chargerId) === next) this.running.delete(chargerId); }).catch(() => {});
    return next;
  }

  async _sync(chargerId, force) {
    const charger = this.hub.get(chargerId);
    if (!charger || charger.connectionState !== 'connected') return 'offline';
    if (!charger.homeId) return 'no home';
    if (this.unsupported.has(chargerId) && !force) return 'unsupported';
    const opts = { requestedBy: 'card-sync', auto: true };

    const { reply: have } = await this.hub.request(chargerId, 'GetLocalListVersion', {}, opts);
    if (have?.listVersion === -1) {
      if (!this.unsupported.has(chargerId)) this.log(`card sync ${chargerId}: the charger has no local list, so it checks every card online`);
      this.unsupported.add(chargerId);
      return 'unsupported';
    }
    const version = await homes.cardListVersion(charger.homeId);
    if (!force && have?.listVersion === version) return 'current';

    const list = await buildList(charger.homeId);
    const { reply } = await this.hub.request(chargerId, 'SendLocalList',
      { listVersion: version, updateType: 'Full', localAuthorizationList: list }, opts);
    const status = String(reply?.status ?? '');
    if (status === 'NotSupported') {
      this.unsupported.add(chargerId);
      return 'unsupported';
    }
    if (status !== 'Accepted') {
      this.log(`card sync ${chargerId}: list version ${version} refused (${status || 'no status'})`);
      return `refused: ${status || 'no status'}`;
    }
    this.log(`card sync ${chargerId}: ${list.length} card${list.length === 1 ? '' : 's'}, list version ${version}`);
    return 'sent';
  }
}

module.exports = { CardSync, buildList };
