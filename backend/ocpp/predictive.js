'use strict';

// Predictive load balancing in shadow mode (brief: predictive_ev_load_balancing.md, docs/LOAD_MANAGEMENT.md).
// Every control round works out what a per-phase predictive controller would allow, from the same
// time-matched building load as the live controller plus up to 14 days of meter history
// (api_solar /meters/history). It sends nothing to the chargers: the result is only shown next to
// what the live controller sends, so the two can be compared before the prediction is trusted.

const PHASES = ['L1', 'L2', 'L3'];
const WINDOW_MS = 5 * 60_000;
// The brief's illustrative thresholds (its section 10), measured from the meter's collect_time
const DEGRADED_MS = 6 * 60_000;   // no increases
const FALLBACK_MS = 10 * 60_000;  // the safe fallback only

const round = kw => (kw == null ? null : Math.round(kw * 10) / 10);
const roundPhases = p => (p ? Object.fromEntries(PHASES.map(k => [k, round(p[k])])) : null);
const amps = (kw, phases) => Math.floor((kw * 1000 / (230 * phases) + 1e-8) * 10) / 10;

// Charger power split onto supply phases: [{ kw, phases, phase }] -> { L1, L2, L3 }, or null when a
// drawing single-phase charger has no configured supply phase
function splitPhases(items) {
  const out = { L1: 0, L2: 0, L3: 0 };
  for (const { kw, phases, phase } of items) {
    if (!kw) continue;
    if (phases !== 1) for (const p of PHASES) out[p] += kw / 3;
    else if (phase) out[phase] += kw;
    else return null;
  }
  return out;
}

// Grid readings minus the chargers' power at each reading's time, from stored charger samples.
// points [{ at, kw, phaseKw }] (grid), samples Map(chargerId -> [{ at, kw }] oldest first).
// No sample within staleMs before a reading counts as 0 kW: samples are only stored while a charger
// reports power, so a gap is normally an idle charger.
// shortcut: a charger that charged without reporting is counted as building load (a bigger, not a
// smaller, reserve); store explicit idle markers if that ever matters.
function buildingHistory(points, samples, chargers, staleMs) {
  const next = new Map(chargers.map(c => [c.id, 0]));
  return points.map(pt => {
    const ev = chargers.map(c => {
      const list = samples.get(c.id) || [];
      let i = next.get(c.id);
      while (i < list.length && list[i].at <= pt.at) i++;
      next.set(c.id, i);
      const s = list[i - 1];
      return { ...c, kw: s && pt.at - s.at <= staleMs ? s.kw : 0 };
    });
    const evPhase = splitPhases(ev);
    return {
      at: pt.at, kw: pt.kw - ev.reduce((sum, c) => sum + c.kw, 0),
      phaseKw: pt.phaseKw && evPhase ? Object.fromEntries(PHASES.map(p => [p, pt.phaseKw[p] - evPhase[p]])) : null,
    };
  });
}

// What a per-phase predictive controller would do now. Inputs:
//   cfg       the home's load config
//   points    building-only history [{ at, kw, phaseKw }] oldest first, the latest reading last
//   latest    { at, gridKw, gridPhaseKw, evKw, evPhaseKw, kw, phaseKw } at the newest meter reading, or null
//   cars      charging cars in priority order [{ id, minKw, maxKw, phases, phase }]
//   chargers  all the home's chargers [{ id, phases, phase }]
//   liveKw    { chargerId: kw } the live controller's accepted limits
//   floorKw   the safe fallback share per charger
//   reserved  { kw, phaseKw } kept for offline chargers
//   failing   a charger did not accept or follow its last limit
function predict({ cfg, points, latest, cars, chargers, liveKw, floorKw, reserved, failing, now = Date.now() }) {
  const { worstRise, share } = require('./loadManager');   // required here: loadManager requires this file
  const phased = Boolean(cfg.phaseLimitsKw);
  const reasons = [];
  const known = points.filter(p => p.kw != null);
  const out = {
    shadow: true,
    thresholdsMin: { degraded: DEGRADED_MS / 60_000, fallback: FALLBACK_MS / 60_000 },
    measuredAt: latest ? new Date(latest.at).toISOString() : null,
    ageS: latest ? Math.round((now - latest.at) / 1000) : null,
    grid: latest ? { kw: round(latest.gridKw), phaseKw: roundPhases(latest.gridPhaseKw) } : null,
    ev: latest ? { kw: round(latest.evKw), phaseKw: roundPhases(latest.evPhaseKw) } : null,
    nonEv: latest ? { kw: round(latest.kw), phaseKw: roundPhases(latest.phaseKw) } : null,
    history: { from: known.length ? new Date(known[0].at).toISOString() : null, readings: known.length },
    reserve: null, budget: null,
  };
  const finish = (state, plan) => ({
    ...out, state, reasons,
    chargers: cars.map(c => ({
      id: c.id, phases: c.phases, liveKw: liveKw[c.id] ?? null,
      kw: plan ? round(plan[c.id]) : null, amps: plan ? amps(plan[c.id], c.phases) : null,
    })),
  });
  const fallback = () => Object.fromEntries(cars.map(c => {
    const kw = Math.min(floorKw, c.maxKw);
    return [c.id, kw >= c.minKw ? kw : 0];
  }));

  if (!cfg.enabled || !(cfg.siteLimitKw > 0)) { reasons.push('The site limit is off'); return finish('DISABLED', null); }
  if (phased && chargers.some(c => c.phases === 1 && !c.phase)) {
    reasons.push('A single-phase charger has no supply phase set');
    return finish('DISABLED', null);
  }
  if (!latest) { reasons.push('No meter reading yet'); return finish('FALLBACK', fallback()); }
  const age = now - latest.at;
  if (age > FALLBACK_MS) { reasons.push(`The meter reading is ${Math.round(age / 60_000)} min old`); return finish('FALLBACK', fallback()); }
  if (latest.kw == null) { reasons.push('Charger power at the meter reading time is unknown'); return finish('FALLBACK', fallback()); }
  if (phased && !latest.phaseKw) { reasons.push('Phase limits are set, but the reading has no usable L1/L2/L3 power'); return finish('FALLBACK', fallback()); }
  if (failing) { reasons.push('A charger did not accept or follow its last limit'); return finish('FALLBACK', fallback()); }
  if (!phased) reasons.push('No phase limits set, so only the total is checked');

  // Persistence forecast: the building stays at its latest level. The reserve covers the biggest rise
  // seen over the reading's age (at least 5 minutes), measured in elapsed time, not reading count.
  const windowMs = Math.max(WINDOW_MS, age);
  const reserveKw = Math.max(cfg.minCushionKw, worstRise(known, windowMs));
  const phaseReserve = phased ? Object.fromEntries(PHASES.map(p => [p, Math.max(cfg.minCushionKw,
    worstRise(points.filter(x => x.phaseKw).map(x => ({ at: x.at, kw: x.phaseKw[p] })), windowMs))])) : null;
  const totalKw = Math.max(0, cfg.siteLimitKw - latest.kw - reserveKw - reserved.kw);
  const phaseBudget = phased ? Object.fromEntries(PHASES.map(p => [p,
    Math.max(0, cfg.phaseLimitsKw[p] - latest.phaseKw[p] - phaseReserve[p] - reserved.phaseKw[p])])) : null;
  out.reserve = { kw: round(reserveKw), phaseKw: roundPhases(phaseReserve) };
  out.budget = { kw: round(totalKw), phaseKw: roundPhases(phaseBudget) };

  let plan = share(totalKw, cars);
  if (phased) {
    // Joint allocation: each car takes its share out of every phase it draws from
    const left = { ...phaseBudget };
    for (const c of cars) {
      const on = c.phases === 1 ? [c.phase] : PHASES;
      const kw = Math.min(plan[c.id], ...on.map(p => left[p] * on.length));
      plan[c.id] = kw >= c.minKw ? kw : 0;
      for (const p of on) left[p] -= plan[c.id] / on.length;
    }
  }
  if (age > DEGRADED_MS) {
    reasons.push(`The meter reading is ${Math.round(age / 60_000)} min old, so no limit goes up`);
    for (const c of cars) plan[c.id] = Math.min(plan[c.id], liveKw[c.id] ?? 0);
    return finish('DEGRADED', plan);
  }
  return finish('PREDICTIVE', plan);
}

module.exports = { predict, buildingHistory, splitPhases, PHASES, DEGRADED_MS, FALLBACK_MS };
