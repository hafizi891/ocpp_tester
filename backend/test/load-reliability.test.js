'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const { LoadManager, kwAt, spareFor, maxPayload, FLOOR_PROFILE_ID, LIMIT_PROFILE_ID } = require('../ocpp/loadManager');
const profilesDb = require('../db/profiles');
const { powerKw } = require('../ocpp/meter');

function fixture(t, count = 1) {
  const hub = new EventEmitter();
  const chargers = Array.from({ length: count }, (_, i) => ({ id: `C${i}`, homeId: 1, maxKw: 22, phases: 3,
    connectionState: 'connected', kw: 0 }));
  hub.list = ids => chargers.filter(c => !ids || ids.includes(c.homeId));
  hub.get = id => chargers.find(c => c.id === id);
  hub.activeSessions = () => [{ startedAt: new Date(Date.now() - 60_000).toISOString() }];
  const calls = [], snapshots = [], audits = [];
  hub.request = async (id, action, payload) => {
    calls.push({ id, action, payload });
    return { reply: { status: 'Accepted' } };
  };
  const store = {
    restore: async () => [], save: async (homeId, state, status) => snapshots.push(structuredClone({ homeId, state, status })), prune: async () => {},
  };
  const manager = new LoadManager(hub, () => {}, { store, auditFn: async (...args) => audits.push(args) });
  const h = manager._home(1);
  Object.assign(h.cfg, { enabled: true, siteLimitKw: 40, minCushionKw: 2 });
  for (const c of chargers) manager.recordPower({ homeId: 1, id: c.id, at: Date.now() - 1000, kw: 0 });
  t.after(() => manager.close());
  return { manager, hub, h, chargers, calls, snapshots, store, audits };
}

test('a reading before the first power sample or beyond its freshness is unknown', () => {
  assert.equal(kwAt([{ at: 100, kw: 7 }], 99), null);
  assert.equal(kwAt([{ at: 100, kw: 7 }], 301, 200), null);
  assert.equal(kwAt([{ at: 100, kw: 7 }], 300, 200), 7);
});

test('missing historical EV power uses fallback without subtracting current power', async t => {
  const { manager, h, hub } = fixture(t);
  hub.activeSessions = () => [{ startedAt: new Date(Date.now() - 10 * 60_000).toISOString() }];
  manager.addReading(1, 30, Date.now() - 5 * 60_000);
  await manager.tick(1);
  assert.equal(h.status.mode, 'missing history');
  assert.equal(h.readings[0].kw, null);
  assert.equal(h.status.spareKw, 6);
});

test('an idle charger with no samples counts as 0 kW, not missing history', async t => {
  const { manager, h, hub } = fixture(t, 2);
  h.power.delete('C1');
  hub.activeSessions = id => id === 'C0' ? [{ startedAt: new Date(Date.now() - 30 * 60_000).toISOString() }] : [];
  for (let s = 20 * 60; s >= 0; s -= 60) manager.recordPower({ homeId: 1, id: 'C0', at: Date.now() - s * 1000, kw: 7 });
  manager.addReading(1, 25, Date.now() - 5 * 60_000);
  await manager.tick(1);
  assert.equal(h.status.mode, 'active');
  assert.equal(h.readings[0].kw, 18);
});

test('after a session ends the charger stays 0 kW past the freshness limit', async t => {
  const { manager, h, hub } = fixture(t);
  hub.activeSessions = () => [];
  const stop = Date.now() - 20 * 60_000;
  manager.recordPower({ homeId: 1, id: 'C0', at: stop - 30_000, kw: 7 });
  manager.recordPower({ homeId: 1, id: 'C0', at: stop, kw: 0, idle: true });
  h.power.set('C0', h.power.get('C0').filter(s => s.at <= stop));
  manager.addReading(1, 12, Date.now() - 5 * 60_000);
  assert.equal(h.readings[0].kw, 12);
  // a session that started after the stop, with no MeterValues yet, is still stale
  hub.activeSessions = () => [{ startedAt: new Date(Date.now() - 60_000).toISOString() }];
  await manager.tick(1);
  assert.equal(h.status.mode, 'stale chargers');
});

test('each round adds a predictive shadow status from the meter history and sends nothing more', async t => {
  const { manager, h, calls } = fixture(t);
  const day = Date.now() - 24 * 3600_000;
  manager.setHistory(1, [{ at: day, kw: 10, phaseKw: null }, { at: day + 300_000, kw: 17, phaseKw: null }], new Map());
  manager.addReading(1, 12, Date.now() - 60_000);
  await manager.tick(1);
  const before = calls.length;
  await manager.tick(1);
  const p = h.status.predictive;
  assert.equal(p.state, 'PREDICTIVE');
  assert.equal(p.reserve.kw, 7, 'the 7 kW jump from yesterday sets the reserve');
  assert.equal(p.history.readings, 3);
  assert.ok(calls.slice(before).every(c => c.payload.csChargingProfiles?.chargingProfileId !== undefined), 'only the live controller profiles');
  assert.equal(calls.length - before <= 1, true);
});

test('a late charger sample completes the matching delayed building reading', async t => {
  const { manager, h } = fixture(t);
  const at = Date.now() - 5 * 60_000;
  manager.addReading(1, 30, at);
  manager.recordPower({ homeId: 1, id: 'C0', at, kw: 7 });
  await manager.tick(1);
  assert.equal(h.readings[0].kw, 23);
  assert.equal(h.status.mode, 'active');
});

test('out-of-order EV samples are sorted and newer samples cannot fill older gaps', async t => {
  const { manager, h } = fixture(t);
  const at = Date.now();
  manager.recordPower({ homeId: 1, id: 'C0', at: at - 60_000, kw: 3 });
  manager.recordPower({ homeId: 1, id: 'C0', at: at - 30_000, kw: 11 });
  manager.addReading(1, 20, at - 45_000);
  await manager.tick(1);
  assert.equal(h.readings[0].kw, 17);
});

test('rejected floor and live profiles are not marked accepted and are retried', async t => {
  const { manager, hub, h, calls } = fixture(t);
  hub.request = async (id, action, payload) => { calls.push({ id, action, payload }); return { reply: { status: 'Rejected' } }; };
  await manager.tick(1);
  assert.equal(h.floored.size, 0);
  assert.equal(h.applied.size, 0);
  assert.equal(h.status.chargers[0].limitKw, null);
  assert.ok(h.status.alerts.some(a => a.code === 'command'));
  await manager.tick(1);
  assert.equal(calls.filter(c => c.payload.csChargingProfiles.chargingProfileId === FLOOR_PROFILE_ID).length, 2);
});

test('timeouts create alerts without creating an accepted allocation', async t => {
  const { manager, hub, h } = fixture(t);
  hub.request = async () => { throw new Error('timeout'); };
  await manager.tick(1);
  assert.equal(h.applied.size, 0);
  assert.match(h.status.alerts[0].message, /timeout/);
});

test('stale EV readings lower the shared budget and produce an alert', async t => {
  const { manager, h } = fixture(t);
  h.power.set('C0', [{ at: Date.now() - 180_000, kw: 3 }]);
  h.readings = [{ at: Date.now() - 30_000, totalKw: 10, kw: 7 }];
  await manager.tick(1);
  assert.equal(h.status.mode, 'stale chargers');
  assert.equal(h.status.spareKw, 6);
  assert.equal(h.status.carsKw, null);
});

test('an offline charger retains a reservation instead of gifting its allocation to others', async t => {
  const { manager, h, chargers } = fixture(t, 2);
  chargers[0].connectionState = 'disconnected';
  h.floorRates.set('C0', 3);
  h.applied.set('C0', { kw: 10, expiresAt: Date.now() + 60_000 });
  h.readings = [{ at: Date.now(), totalKw: 10, kw: 10 }];
  await manager.tick(1);
  assert.equal(h.status.reserveKw, 10);
  assert.equal(h.status.spareKw, 0);
});

test('a failed reduction prevents another charger from increasing', async t => {
  const { manager, hub, h, calls } = fixture(t, 2);
  h.applied.set('C0', { kw: 15, expiresAt: Date.now() + 60_000, changedAt: Date.now() });
  h.applied.set('C1', { kw: 0, expiresAt: Date.now() + 60_000, changedAt: Date.now() });
  h.readings = [{ at: Date.now(), totalKw: 30, kw: 30 }];
  const original = hub.request;
  hub.request = async (id, action, payload) => {
    const result = await original(id, action, payload);
    if (id === 'C0' && payload.csChargingProfiles?.chargingProfileId === LIMIT_PROFILE_ID) result.reply.status = 'Rejected';
    return result;
  };
  await manager.tick(1);
  const c1 = calls.find(c => c.id === 'C1' && c.payload.csChargingProfiles?.chargingProfileId === LIMIT_PROFILE_ID);
  assert.equal(c1.payload.csChargingProfiles.chargingSchedule.chargingSchedulePeriod[0].limit, 0);
});

test('a charger ignoring its limit has its extra draw taken from the other cars', async t => {
  const { manager, h, calls } = fixture(t, 2);
  h.cfg.siteLimitKw = 20;
  for (const id of ['C0', 'C1']) h.applied.set(id, { kw: 4, expiresAt: Date.now() + 60_000, changedAt: Date.now() - 60_000 });
  manager.recordPower({ homeId: 1, id: 'C0', at: Date.now() - 500, kw: 16 });
  manager.recordPower({ homeId: 1, id: 'C1', at: Date.now() - 500, kw: 4 });
  h.readings = [{ at: Date.now(), totalKw: 25, kw: 5 }];
  await manager.tick(1);
  assert.equal(h.status.spareKw, 1);  // 20 limit - 5 building - 2 cushion - 12 over
  assert.ok(h.status.alerts.some(a => a.code === 'not following' && a.chargerId === 'C0'));
  const c1 = calls.findLast(c => c.id === 'C1' && c.payload.csChargingProfiles?.chargingProfileId === LIMIT_PROFILE_ID);
  assert.equal(c1.payload.csChargingProfiles.chargingSchedule.chargingSchedulePeriod[0].limit, 0);
});

test('rapid rounds cannot repeatedly add 1 kW inside one control interval', async t => {
  const { manager, h } = fixture(t);
  h.readings = [{ at: Date.now(), totalKw: 5, kw: 5 }];
  await manager.tick(1);
  const first = h.applied.get('C0').kw;
  await manager.tick(1);
  assert.equal(h.applied.get('C0').kw, first);
});

test('profiles round down so amp conversion cannot exceed the allocated power', () => {
  for (const phases of [1, 3]) for (const kw of [0, 1.4, 4.2, 6, 7.4, 10, 22]) {
    const p = maxPayload(31, 2, kw, phases).csChargingProfiles.chargingSchedule.chargingSchedulePeriod[0];
    assert.ok(p.limit * 230 * phases / 1000 <= kw + 1e-8);
  }
});

test('phase-only power is summed without double-counting an aggregate', () => {
  const phase = p => ({ measurand: 'Power.Active.Import', unit: 'W', phase: p, value: '2000' });
  assert.equal(powerKw([phase('L1'), phase('L2'), phase('L3')]), 6);
  assert.equal(powerKw([phase('L1'), { measurand: 'Power.Active.Import', unit: 'kW', value: '6' }]), 6);
});

test('a single-phase car on a three-phase charger keeps the circuit amp ceiling', async t => {
  const { manager, chargers, h, calls } = fixture(t);
  chargers[0].meter = { phases: { L1: { current: 16 } } };
  h.readings = [{ at: Date.now(), totalKw: 0, kw: 0 }];
  h.applied.set('C0', { kw: 22, expiresAt: Date.now() + 60_000, changedAt: Date.now() });
  await manager.tick(1);
  const profile = calls.find(c => c.payload.csChargingProfiles?.chargingProfileId === LIMIT_PROFILE_ID);
  assert.ok(profile.payload.csChargingProfiles.chargingSchedule.chargingSchedulePeriod[0].limit <= 22_000 / (230 * 3));
});

test('disabled homes retry profile cleanup when an offline charger reconnects', async t => {
  const { manager, h, chargers, calls } = fixture(t);
  h.cfg.enabled = false;
  h.cleanup.add('C0');
  chargers[0].connectionState = 'disconnected';
  await manager.tick(1);
  assert.ok(h.cleanup.has('C0'));
  chargers[0].connectionState = 'connected';
  manager.hub.emit('boot', chargers[0]);
  await manager.tick(1);
  assert.equal(h.cleanup.size, 0);
  assert.deepEqual(calls.map(c => c.payload.id), [31, 30]);
});

test('runtime history and pending cleanup survive a controller restart', async t => {
  const { manager, h, store, snapshots, hub } = fixture(t);
  h.cfg.enabled = false;
  h.cleanup.add('C0');
  h.readings = [{ at: Date.now() - 1000, totalKw: 10, kw: 7 }];
  await manager._save(1);
  store.restore = async () => [{ home_id: 1, state: snapshots.at(-1).state }];
  t.mock.method(profilesDb, 'loadConfigs', async () => [{ home_id: 1, config: { ...h.cfg } }]);
  const restored = new LoadManager(hub, () => {}, { store, auditFn: async () => {} });
  await restored.init();
  t.after(() => restored.close());
  assert.equal(restored._home(1).readings[0].kw, 7);
  assert.ok(restored._home(1).cleanup.has('C0'));
  assert.equal(restored._home(1).power.get('C0').length, 1);
});

test('phase limits pause charging if phase readings or single-phase wiring are missing', async t => {
  const { manager, h, chargers } = fixture(t);
  h.cfg.phaseLimitsKw = { L1: 10, L2: 10, L3: 10 };
  h.readings = [{ at: Date.now(), totalKw: 5, kw: 5 }];
  await manager.tick(1);
  assert.equal(h.applied.get('C0').kw, 0);
  h.readings[0].phaseKw = { L1: 2, L2: 2, L3: 1 };
  chargers[0].phases = 1;
  await manager.tick(1);
  assert.equal(h.applied.get('C0').kw, 0);
  assert.match(h.status.alerts.find(a => a.code === 'phase data').message, /supply phase/);
});

test('phase allocation respects the most constrained supply phase', async t => {
  const { manager, h } = fixture(t);
  h.cfg.phaseLimitsKw = { L1: 10, L2: 10, L3: 10 };
  h.readings = [{ at: Date.now(), totalKw: 14, kw: 14, phaseKw: { L1: 8, L2: 3, L3: 3 } }];
  await manager.tick(1);
  assert.equal(h.applied.get('C0').kw, 0, 'L1 has no room after the 2 kW cushion');
});

test('prediction reserves a rising trend but never credits a falling trend', () => {
  const now = Date.now();
  const cfg = { siteLimitKw: 40, fallbackKw: 6, minCushionKw: 2, staleAfterMin: 15, predictBuilding: true };
  const rising = [{ at: now - 600_000, kw: 10 }, { at: now - 300_000, kw: 15 }];
  assert.equal(spareFor(cfg, rising, now).buildingKw, 20);
  assert.equal(spareFor(cfg, rising, now).spareKw, 15);
  const falling = [{ at: now - 600_000, kw: 15 }, { at: now - 300_000, kw: 10 }];
  assert.equal(spareFor(cfg, falling, now).buildingKw, 10);
});

test('waiting cars get priority after the running car completes its rotation period', async t => {
  const { manager, h } = fixture(t, 2);
  h.readings = [{ at: Date.now(), totalKw: 33, kw: 33 }];
  const old = Date.now() - 6 * 60_000;
  h.waitSince.set('C0', old);
  h.waitSince.set('C1', old + 1);
  await manager.tick(1);
  assert.ok(h.applied.get('C0').kw >= 4.14);
  await manager.tick(1);
  assert.ok(h.applied.get('C1').kw >= 4.14);
  assert.equal(h.applied.get('C0').kw, 0);
});

test('alerts and recoveries are logged only on state transitions', async t => {
  const { manager, h, audits } = fixture(t);
  await manager.tick(1);
  await manager.tick(1);
  assert.equal(audits.filter(a => a[1] === 'load.alert').length, 1);
  h.readings = [{ at: Date.now(), totalKw: 5, kw: 5 }];
  await manager.tick(1);
  assert.equal(audits.filter(a => a[1] === 'load.recovered').length, 1);
});
