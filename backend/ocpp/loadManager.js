'use strict';

// Site load management, one controller per home (docs: "Dynamic EV Charger Load Management over
// OCPP"). The home has a fixed site limit. The chargers report their own power live (MeterValues);
// the building meter is read late (FusionSolar, a gateway with a meter key, or typed in). So the
// only guess is the building's own load:
//
//   building  = meter total at its time - the chargers' power at that same time
//   cushion   = the biggest rise of the building load in any 5 minutes seen (at least minCushionKw)
//   spare     = site limit - latest building load - cushion
//
// Every LOAD_CONTROL_S the spare power is shared by the chargers with a car charging (oldest
// session first; cars that would get less than 6 A are paused), and each charger gets it as a
// charger-wide maximum (ChargePointMaxProfile), so a charger still obeys a lower solar or session
// limit. Down at once, up at most UP_STEP_KW per round. Each maximum expires after three rounds;
// under it a permanent floor (fallbackKw shared by the home's chargers) stays on every charger, so
// a stopped server leaves the chargers at the safe floor, not at the last limit.
// With no meter reading, or one older than staleAfterMin, the chargers share fallbackKw.

const profilesDb = require('../db/profiles');
const config = require('../config');
const { ampsFor, minKw, phasesFromMeter } = require('./profiles');
const { httpError } = require('../auth/crypto');

const DEFAULTS = {
  enabled: false, siteLimitKw: 0, fallbackKw: 6, minCushionKw: 2, staleAfterMin: 15,
  // Read from FusionSolar (ocpp/fusionSolar.js) when fusionMeterId is set
  fusionMeterId: '', fusionDevTypeId: 17, fusionUnit: 'W', fusionExportPositive: true,
};
const FIELDS = Object.keys(DEFAULTS);
const WINDOW_MS = 5 * 60_000;
const KEEP_MS = 60 * 60_000;     // history kept for the cushion and the time-matched subtraction
const READING_GAP_MS = 10_000;        // readings closer than this replace each other
const MAX_READINGS = 400;             // an hour at a reading every 10 s, with room to spare
const READING_TICK_GAP_MS = 5_000;    // a reading triggers a round at most this often
const UP_STEP_KW = 1;
const DEADBAND_KW = 0.2;
const FLOOR_PROFILE_ID = 30;     // stack 1, no expiry: the safe floor
const LIMIT_PROFILE_ID = 31;     // stack 2, expires: the live share

// ------------------------------------------------------------- pure parts (tested on their own)

// The chargers' total power at a moment: the last sample at or before it
function kwAt(samples, at) {
  let kw = samples.length ? samples[0].kw : 0;
  for (const s of samples) { if (s.at <= at) kw = s.kw; else break; }
  return kw;
}

// Biggest rise of the building load within any WINDOW_MS (readings oldest first)
function worstRise(readings) {
  let worst = 0;
  for (let i = 0; i < readings.length; i++) {
    for (let j = i + 1; j < readings.length && readings[j].at - readings[i].at <= WINDOW_MS; j++) {
      worst = Math.max(worst, readings[j].kw - readings[i].kw);
    }
  }
  return worst;
}

// What the cars may share now. mode: 'active', or 'no reading' / 'stale' (then the fallback)
function spareFor(cfg, readings, now = Date.now()) {
  const last = readings[readings.length - 1];
  if (!last) return { mode: 'no reading', spareKw: cfg.fallbackKw, buildingKw: null, cushionKw: null };
  if (now - last.at > cfg.staleAfterMin * 60_000) return { mode: 'stale', spareKw: cfg.fallbackKw, buildingKw: last.kw, cushionKw: null };
  const cushionKw = Math.max(cfg.minCushionKw, worstRise(readings));
  return { mode: 'active', spareKw: Math.max(0, cfg.siteLimitKw - last.kw - cushionKw), buildingKw: last.kw, cushionKw };
}

// Share spareKw: cars in priority order [{ id, minKw, maxKw }] -> { id: kw }. Cars run while their
// minimums fit (the rest get 0, paused); what is left above the minimums is spread evenly, each
// car capped at its maximum.
function share(spareKw, cars) {
  const plan = {};
  let left = spareKw;
  const running = [];
  for (const c of cars) {
    if (left + 1e-6 >= c.minKw) { running.push(c); plan[c.id] = c.minKw; left -= c.minKw; } else plan[c.id] = 0;
  }
  let open = running.filter(c => plan[c.id] < c.maxKw);
  while (left > 1e-6 && open.length) {
    const each = left / open.length;
    for (const c of open) {
      const add = Math.min(each, c.maxKw - plan[c.id]);
      plan[c.id] += add;
      left -= add;
    }
    open = open.filter(c => plan[c.id] < c.maxKw - 1e-6);
  }
  return plan;
}

// Fast down, slow up. old null: first limit for this charger
function step(target, old, carMinKw) {
  if (old == null || target <= old) return target;
  if (target - old < DEADBAND_KW) return old;
  return Math.min(target, Math.max(old + UP_STEP_KW, carMinKw));
}

// ------------------------------------------------------------- payloads

function maxPayload(id, stackLevel, kw, phases, durationS = null, now = new Date()) {
  const amps = ampsFor(Math.max(0, kw), phases);
  return {
    connectorId: 0,
    csChargingProfiles: {
      chargingProfileId: id, stackLevel, chargingProfilePurpose: 'ChargePointMaxProfile', chargingProfileKind: 'Absolute',
      chargingSchedule: {
        startSchedule: now.toISOString(), ...(durationS ? { duration: durationS } : {}), chargingRateUnit: 'A',
        // Under 6 A a charger cannot run: 0 pauses it instead of a value it would ignore
        chargingSchedulePeriod: [{ startPeriod: 0, limit: amps >= 6 ? amps : 0, numberPhases: phases }],
      },
    },
  };
}

// ------------------------------------------------------------- controller

class LoadManager {
  constructor(hub, log = console.log, { intervalS = config.loadControlS } = {}) {
    this.hub = hub;
    this.log = log;
    this.intervalS = intervalS;
    // homeId -> { cfg, readings: [{ at, kw, totalKw }], cars: [{ at, kw }], sent: Map(id -> kw), floored: Set, status }
    // shortcut: readings and history live in memory and start empty after a restart (the fallback
    // applies until the next reading); store them once a real meter feeds them.
    this.homes = new Map();
    hub.on('boot', view => this.homes.get(view.homeId)?.floored.delete(view.id));
  }

  async init() {
    for (const { home_id: homeId, config: cfg } of await profilesDb.loadConfigs()) this._home(homeId).cfg = { ...DEFAULTS, ...cfg };
    this.timer = setInterval(() => this.tickAll(), this.intervalS * 1000);
    this.timer.unref?.();
  }

  _home(homeId) {
    if (!this.homes.has(homeId)) {
      this.homes.set(homeId, { cfg: { ...DEFAULTS }, readings: [], cars: [], sent: new Map(), floored: new Set(), status: { mode: 'off' } });
    }
    return this.homes.get(homeId);
  }

  get(homeId) {
    const h = this._home(homeId);
    const last = h.readings[h.readings.length - 1];
    return {
      config: { ...h.cfg },
      status: {
        ...h.status, fusion: h.fusion || null,
        reading: last ? { kw: last.totalKw, buildingKw: last.kw, at: new Date(last.at).toISOString() } : null,
      },
    };
  }

  // Homes switched on that read their meter from FusionSolar
  fusionHomes() {
    return [...this.homes].filter(([, h]) => h.cfg.enabled && h.cfg.fusionMeterId).map(([homeId, h]) => ({
      homeId, meterId: h.cfg.fusionMeterId, devTypeId: h.cfg.fusionDevTypeId, unit: h.cfg.fusionUnit, exportPositive: h.cfg.fusionExportPositive,
    }));
  }

  // The last FusionSolar result for a home: { raw, kw } or { error }, shown on the dashboard
  fusionResult(homeId, result) {
    this._home(homeId).fusion = { ...result, at: new Date().toISOString() };
  }

  async update(homeId, partial) {
    const h = this._home(homeId);
    const next = { ...h.cfg };
    for (const k of FIELDS) {
      if (partial?.[k] === undefined) continue;
      const kind = typeof DEFAULTS[k];
      next[k] = kind === 'boolean' ? Boolean(partial[k]) : kind === 'string' ? String(partial[k]).trim() : Number(partial[k]);
      if (kind === 'number' && !Number.isFinite(next[k])) throw httpError(400, `${k} must be a number`);
    }
    if (next.fusionMeterId && !/^\d{1,20}$/.test(next.fusionMeterId)) throw httpError(400, 'FusionSolar meter: its device ID (digits)');
    if (![17, 47].includes(next.fusionDevTypeId)) throw httpError(400, 'FusionSolar device type: 17 (grid meter) or 47 (power sensor)');
    if (!['W', 'kW'].includes(next.fusionUnit)) throw httpError(400, "FusionSolar unit: 'W' or 'kW'");
    if (next.enabled && !(next.siteLimitKw > 0 && next.siteLimitKw <= 10000)) throw httpError(400, 'site limit: more than 0 and at most 10000 kW');
    if (!(next.fallbackKw >= 0 && next.fallbackKw <= Math.max(next.siteLimitKw, 0))) throw httpError(400, 'fallback: 0 up to the site limit');
    if (!(next.minCushionKw >= 0 && next.minCushionKw <= Math.max(next.siteLimitKw, 0))) throw httpError(400, 'cushion: 0 up to the site limit');
    if (!(next.staleAfterMin >= 5 && next.staleAfterMin <= 60)) throw httpError(400, 'reading too old after: 5 to 60 minutes');
    const wasOn = h.cfg.enabled;
    h.cfg = next;
    await profilesDb.saveLoad(homeId, next);
    h.floored.clear();   // the floor may have changed
    if (wasOn && !next.enabled) this._clear(homeId);
    else this.tick(homeId);
    return this.get(homeId);
  }

  // A building meter reading: grid import in kW, chargers included, taken at `at` (ms), at most an
  // hour ago. Negative while the site feeds solar into the grid: the building then leaves more room.
  addReading(homeId, totalKw, at = Date.now()) {
    const kw = Number(totalKw);
    if (!(kw >= -10000 && kw <= 10000)) throw httpError(400, 'meter reading: -10000 to 10000 kW (negative: exporting)');
    if (!Number.isFinite(at) || at > Date.now() + 60_000 || at < Date.now() - KEEP_MS) {
      throw httpError(400, 'reading time: within the last hour, not in the future (check the clock)');
    }
    const h = this._home(homeId);
    this._sampleCars(homeId);
    const building = kw - kwAt(h.cars, at);
    // Bounded however fast readings arrive (a leaked meter key must not be able to fill memory or
    // keep the server busy): one reading per READING_GAP_MS replaces the other, and at most
    // MAX_READINGS are kept
    const near = h.readings.findIndex(r => Math.abs(r.at - at) < READING_GAP_MS);
    if (near >= 0) h.readings[near] = { at, kw: building, totalKw: kw };
    else h.readings.push({ at, kw: building, totalKw: kw });
    h.readings.sort((a, b) => a.at - b.at);
    if (h.readings.length > MAX_READINGS) h.readings.splice(0, h.readings.length - MAX_READINGS);
    this._prune(h);
    // A reading acts at once (a jump in the building load cuts the cars straight away), but at most
    // every READING_TICK_GAP_MS; the regular round takes any later one
    if (!h.readingTickAt || Date.now() - h.readingTickAt >= READING_TICK_GAP_MS) {
      h.readingTickAt = Date.now();
      this.tick(homeId);
    }
    return this.get(homeId);
  }

  _sampleCars(homeId) {
    const h = this._home(homeId);
    const kw = this.hub.list([homeId]).reduce((t, c) => t + (c.connectionState === 'connected' ? Number(c.kw) || 0 : 0), 0);
    // At most one sample a second: a burst of readings updates the last one instead of piling up
    const last = h.cars[h.cars.length - 1];
    if (last && Date.now() - last.at < 1000) last.kw = kw;
    else h.cars.push({ at: Date.now(), kw });
    this._prune(h);
  }

  _prune(h) {
    const cut = Date.now() - KEEP_MS;
    h.readings = h.readings.filter(r => r.at >= cut);
    h.cars = h.cars.filter((s, i, all) => s.at >= cut || all[i + 1]?.at >= cut);   // keep the sample in force at the cut
  }

  tickAll() {
    for (const [homeId, h] of this.homes) if (h.cfg.enabled) this.tick(homeId);
  }

  tick(homeId) {
    const h = this._home(homeId);
    if (!h.cfg.enabled) { h.status = { mode: 'off' }; return; }
    this._sampleCars(homeId);
    const all = this.hub.list([homeId]);
    const online = all.filter(c => c.connectionState === 'connected');
    const phasesOf = c => phasesFromMeter(this.hub.get(c.id)?.meter) || c.phases || 3;

    // The floor: a share of the fallback for every charger of the home, never above its own maximum
    const floorKw = all.length ? h.cfg.fallbackKw / all.length : 0;
    for (const c of online) {
      if (h.floored.has(c.id)) continue;
      this.hub.send(c.id, 'SetChargingProfile', maxPayload(FLOOR_PROFILE_ID, 1, Math.min(floorKw, c.maxKw), phasesOf(c)), { requestedBy: 'load', auto: true });
      h.floored.add(c.id);
    }

    const { mode, spareKw, buildingKw, cushionKw } = spareFor(h.cfg, h.readings);
    // Cars charging now, oldest session first. shortcut: a charger with no session gets 0, so a
    // newly plugged-in car waits up to one round before it gets a share.
    const startedAt = c => Math.min(...this.hub.activeSessions(c.id).map(s => new Date(s.startedAt).getTime()));
    const cars = online.filter(c => this.hub.activeSessions(c.id).length)
      .sort((a, b) => startedAt(a) - startedAt(b))
      .map(c => ({ id: c.id, minKw: minKw(phasesOf(c)), maxKw: c.maxKw }));
    const plan = share(spareKw, cars);

    const chargers = [];
    for (const c of online) {
      const car = cars.find(x => x.id === c.id);
      const kw = Math.round(step(plan[c.id] ?? 0, h.sent.get(c.id) ?? null, car?.minKw ?? 0) * 10) / 10;
      h.sent.set(c.id, kw);
      // Sent every round, even unchanged: it expires after three rounds
      this.hub.send(c.id, 'SetChargingProfile', maxPayload(LIMIT_PROFILE_ID, 2, kw, phasesOf(c), this.intervalS * 3), { requestedBy: 'load', auto: true });
      chargers.push({ id: c.id, name: c.name || c.id, limitKw: kw, nowKw: Number(c.kw) || 0, charging: Boolean(car), paused: Boolean(car) && kw < car.minKw });
    }
    for (const id of h.sent.keys()) if (!online.some(c => c.id === id)) h.sent.delete(id);

    h.status = {
      mode, spareKw: round(spareKw), buildingKw: buildingKw == null ? null : round(buildingKw), cushionKw: cushionKw == null ? null : round(cushionKw),
      carsKw: round(h.cars[h.cars.length - 1]?.kw || 0), floorKw: round(floorKw), chargers, lastRun: new Date().toISOString(),
    };
  }

  _clear(homeId) {
    const h = this._home(homeId);
    // shortcut: chargers offline at this moment keep the floor until someone clears it on the charger page
    for (const c of this.hub.list([homeId]).filter(x => x.connectionState === 'connected')) {
      for (const id of [LIMIT_PROFILE_ID, FLOOR_PROFILE_ID]) this.hub.send(c.id, 'ClearChargingProfile', { id }, { requestedBy: 'load', auto: true });
    }
    h.sent.clear();
    h.floored.clear();
    h.status = { mode: 'off' };
  }

  close() { clearInterval(this.timer); }
}

const round = kw => Math.round(kw * 10) / 10;

module.exports = { LoadManager, FIELDS, kwAt, worstRise, spareFor, share, step, maxPayload, FLOOR_PROFILE_ID, LIMIT_PROFILE_ID };
