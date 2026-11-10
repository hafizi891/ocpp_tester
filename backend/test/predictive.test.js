'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { predict, buildingHistory } = require('../ocpp/predictive');
const { phaseKw } = require('../ocpp/apiSolar');

const MIN = 60_000;
const now = Date.now();
const cfg = { enabled: true, siteLimitKw: 40, minCushionKw: 2, phaseLimitsKw: null };
const car = { id: 'C0', minKw: 4.2, maxKw: 11, phases: 3, phase: null };
const base = { cfg, cars: [car], chargers: [car], liveKw: { C0: 6 }, floorKw: 6, reserved: { kw: 0, phaseKw: { L1: 0, L2: 0, L3: 0 } }, failing: false, now };
const latest = (at, kw, phaseKw = null) => ({ at, gridKw: kw, gridPhaseKw: phaseKw, evKw: 0, evPhaseKw: null, kw, phaseKw });

test('history subtracts the charger power at each meter time; a gap counts as idle', () => {
  const points = [{ at: 0, kw: 10, phaseKw: { L1: 4, L2: 3, L3: 3 } }, { at: 300_000, kw: 16, phaseKw: { L1: 6, L2: 5, L3: 5 } }, { at: 900_000, kw: 9, phaseKw: null }];
  const samples = new Map([['C0', [{ at: 290_000, kw: 6 }]]]);
  const out = buildingHistory(points, samples, [{ id: 'C0', phases: 3, phase: null }], 120_000);
  assert.deepEqual(out.map(p => p.kw), [10, 10, 9]);
  assert.deepEqual(out[1].phaseKw, { L1: 4, L2: 3, L3: 3 });
});

test('the reserve is the biggest rise in elapsed time, taken from the whole history', () => {
  const points = [
    { at: now - 3 * 24 * 60 * MIN, kw: 10 }, { at: now - 3 * 24 * 60 * MIN + 5 * MIN, kw: 15 },   // 5 kW in 5 min, 3 days ago
    { at: now - 60 * MIN, kw: 10 }, { at: now - 40 * MIN, kw: 19 },                                // 9 kW, but over 20 min
    { at: now - 2 * MIN, kw: 18 },
  ];
  const r = predict({ ...base, points, latest: latest(now - 2 * MIN, 18) });
  assert.equal(r.state, 'PREDICTIVE');
  assert.equal(r.reserve.kw, 5);
  assert.equal(r.budget.kw, 17);
  assert.equal(r.chargers[0].kw, 11);
  assert.equal(r.chargers[0].amps, 15.9);
});

test('per-phase budgets limit a three-phase car to three times the tightest phase', () => {
  const phased = { ...cfg, phaseLimitsKw: { L1: 10, L2: 10, L3: 10 } };
  const ph = { L1: 6, L2: 2, L3: 2 };
  const r = predict({ ...base, cfg: phased, points: [{ at: now - MIN, kw: 10, phaseKw: ph }], latest: latest(now - MIN, 10, ph) });
  assert.equal(r.budget.phaseKw.L1, 2);   // 10 - 6 - 2 cushion
  assert.equal(r.chargers[0].kw, 6);       // 2 kW on each of the three phases
});

test('old, missing or unsafe data changes the state, never the limits upward', () => {
  const pts = at => [{ at, kw: 10 }];
  const degraded = predict({ ...base, points: pts(now - 7 * MIN), latest: latest(now - 7 * MIN, 10) });
  assert.equal(degraded.state, 'DEGRADED');
  assert.equal(degraded.chargers[0].kw, 6, 'held at the live limit');
  const fallback = predict({ ...base, points: pts(now - 11 * MIN), latest: latest(now - 11 * MIN, 10) });
  assert.equal(fallback.state, 'FALLBACK');
  assert.equal(fallback.chargers[0].kw, 6);
  assert.equal(predict({ ...base, points: [], latest: null }).state, 'FALLBACK');
  assert.equal(predict({ ...base, points: pts(now - MIN), latest: { ...latest(now - MIN, 10), kw: null } }).state, 'FALLBACK');
  assert.equal(predict({ ...base, failing: true, points: pts(now - MIN), latest: latest(now - MIN, 10) }).state, 'FALLBACK');
  const phased = { ...cfg, phaseLimitsKw: { L1: 10, L2: 10, L3: 10 } };
  assert.equal(predict({ ...base, cfg: phased, points: pts(now - MIN), latest: latest(now - MIN, 10) }).state, 'FALLBACK');
  const single = { id: 'S1', phases: 1, phase: null };
  assert.equal(predict({ ...base, cfg: phased, chargers: [car, single], points: pts(now - MIN), latest: latest(now - MIN, 10) }).state, 'DISABLED');
  assert.equal(predict({ ...base, cfg: { ...cfg, enabled: false }, points: [], latest: null }).state, 'DISABLED');
});

test('api_solar phase readings are used only when all three add up to the total', () => {
  const phases = { a: { active_power_w: 1000 }, b: { active_power_w: 2000 }, c: { active_power_w: 3000 } };
  assert.deepEqual(phaseKw(phases, 6, 1), { L1: 1, L2: 2, L3: 3 });
  assert.deepEqual(phaseKw(phases, -6, -1), { L1: -1, L2: -2, L3: -3 });
  assert.equal(phaseKw(phases, 9, 1), null);
  assert.equal(phaseKw({ ...phases, c: { active_power_w: null } }, 3, 1), null);
});
