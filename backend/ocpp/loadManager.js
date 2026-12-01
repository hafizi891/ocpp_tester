'use strict';

// Site load management, one controller per home (docs: "Dynamic EV Charger Load Management over
// OCPP"). The home has a fixed site limit. The chargers report their own power live (MeterValues);
// the building meter is read late (api_solar, a gateway with a meter key, or typed in). So the
// only guess is the building's own load:
//
//   building  = meter total at its time - the chargers' power at that same time
//   cushion   = the biggest rise of the building load in any 5 minutes seen (at least minCushionKw)
//   spare     = site limit - latest building load - cushion
//
// Every LOAD_CONTROL_S the spare power is shared by active sessions, rotating waiting cars
// ahead after a charging turn; cars that would get less than 6 A are paused. Each charger gets a
// charger-wide maximum (ChargePointMaxProfile), so a charger still obeys a lower session
// limit. Down at once, up at most UP_STEP_KW per round. Each maximum expires after three rounds;
// under it a permanent floor (fallbackKw shared by the home's chargers) stays on every charger, so
// a stopped server leaves the chargers at the safe floor, not at the last limit.
// With no meter reading, or one older than staleAfterMin, the chargers share fallbackKw.

const profilesDb = require('../db/profiles');
const loadDb = require('../db/load');
const { audit } = require('../db/misc');
const config = require('../config');
const { minKw, phasesFromMeter } = require('./profiles');
const { httpError } = require('../auth/crypto');
const { predict, buildingHistory, splitPhases, PHASES } = require('./predictive');

const DEFAULTS = {
  enabled: false, siteLimitKw: 0, fallbackKw: 6, minCushionKw: 2, staleAfterMin: 15,
  // Which smart meter of the home's station (homes.station_code) is the grid meter, when it has more than one
  apiSolarMeter: '',
  // Huawei power sensors count power fed into the grid as positive (their default): grid import is
  // then the negative of active_power. The meter's own counters cannot tell, since api_solar names
  // them by the same assumption, so staff confirm it once per meter.
  meterExportPositive: true,
  chargerStaleAfterS: 120, rotationMin: 5, predictBuilding: false,
  phaseLimitsKw: null, chargerPhaseMap: {},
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

// pure parts (tested on their own)

// A charger's power at a moment: the last sample at or before it. An idle sample (session ended)
// stays 0 kW until the next one, however old.
function kwAt(samples, at, maxAgeMs = Infinity) {
  let last = null;
  for (const s of samples) { if (s.at <= at) last = s; else break; }
  if (last?.idle) return 0;
  return last && at - last.at <= maxAgeMs ? last.kw : null;
}

// Biggest rise of the building load within any WINDOW_MS (readings oldest first)
function worstRise(readings, windowMs = WINDOW_MS) {
  let worst = 0;
  for (let i = 0; i < readings.length; i++) {
    for (let j = i + 1; j < readings.length && readings[j].at - readings[i].at <= windowMs; j++) {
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
  if (last.kw == null) return { mode: 'missing history', spareKw: cfg.fallbackKw, buildingKw: null, cushionKw: null };
  const known = readings.filter(r => r.kw != null);
  const cushionKw = Math.max(cfg.minCushionKw, worstRise(known, Math.max(WINDOW_MS, now - last.at)));
  const earlier = known.find(r => r.at >= last.at - WINDOW_MS && r.at < last.at - 30_000);
  const forecastKw = cfg.predictBuilding && earlier
    ? Math.max(0, (last.kw - earlier.kw) * Math.max(0, now - last.at) / (last.at - earlier.at)) : 0;
  const buildingKw = last.kw + forecastKw;
  return { mode: 'active', spareKw: Math.max(0, cfg.siteLimitKw - buildingKw - cushionKw), buildingKw, cushionKw, forecastKw };
}

// Share spareKw: cars in priority order [{ id, minKw, maxKw }] -> { id: kw }. Cars run while their
// minimums fit (the rest get 0, paused); what is left above the minimums is spread evenly, each
// car capped at its maximum.
function share(spareKw, cars) {
  const plan = {};
  let left = spareKw;
  const running = [];
  for (const c of cars) {
    if (c.maxKw >= c.minKw && left + 1e-6 >= c.minKw) { running.push(c); plan[c.id] = c.minKw; left -= c.minKw; } else plan[c.id] = 0;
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

// payloads

function maxPayload(id, stackLevel, kw, phases, durationS = null, now = new Date()) {
  const amps = Math.floor((Math.max(0, kw) * 1000 / (230 * phases) + 1e-8) * 10) / 10;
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

// controller

class LoadManager {
  constructor(hub, log = console.log, { intervalS = config.loadControlS, store = loadDb, auditFn = audit } = {}) {
    this.hub = hub;
    this.log = log;
    this.intervalS = intervalS;
    this.store = store;
    this.audit = auditFn;
    this.homes = new Map();
    this.onPower = sample => this.recordPower(sample);
    this.onBoot = view => {
      const h = this.homes.get(view.homeId);
      if (!h) return;
      h.floored.delete(view.id);
      h.applied.delete(view.id);
      if (!h.cfg.enabled) h.cleanup.add(view.id);
      this.tick(view.homeId);
    };
    this.onCharger = view => {
      const h = this.homes.get(view.homeId);
      if (!h) return;
      const connected = view.connectionState === 'connected';
      const was = h.connected.get(view.id);
      h.connected.set(view.id, connected);
      if (connected && was !== true) {
        h.floored.delete(view.id);
        if (!h.cfg.enabled) h.cleanup.add(view.id);
        this.tick(view.homeId);
      }
    };
    hub.on('power', this.onPower);
    hub.on('boot', this.onBoot);
    hub.on('charger', this.onCharger);
  }

  async init() {
    for (const { home_id: homeId, config: cfg } of await profilesDb.loadConfigs()) this._home(homeId).cfg = { ...DEFAULTS, ...cfg };
    for (const { home_id: homeId, state } of await this.store.restore()) {
      const h = this._home(homeId);
      h.readings = state.readings || [];
      h.power = new Map(state.power || []);
      h.cleanup = new Set(state.cleanup || []);
      h.floorRates = new Map(state.floorRates || []);
      h.applied = new Map(state.applied || []);
      h.waitSince = new Map(state.waitSince || []);
      this._prune(h);
    }
    await this.store.prune();
    this.timer = setInterval(() => this.tickAll(), this.intervalS * 1000);
    this.timer.unref?.();
    this.pruneTimer = setInterval(() => this.store.prune().catch(err => this.log(`load history: ${err.message}`)), 3600_000);
    this.pruneTimer.unref?.();
  }

  _home(homeId) {
    if (!this.homes.has(homeId)) {
      this.homes.set(homeId, { cfg: { ...DEFAULTS }, readings: [], power: new Map(), floored: new Map(),
        floorRates: new Map(), applied: new Map(), cleanup: new Set(), connected: new Map(), waitSince: new Map(),
        status: { mode: 'off' }, running: null, revision: 0, alerts: new Map(), lastIncrease: new Map() });
    }
    return this.homes.get(homeId);
  }

  get(homeId) {
    const h = this._home(homeId);
    const last = h.readings[h.readings.length - 1];
    return {
      config: { ...h.cfg },
      status: {
        ...h.status, feed: h.feed || null,
        reading: last ? { kw: last.totalKw, buildingKw: last.kw, at: new Date(last.at).toISOString() } : null,
      },
    };
  }

  // The meter picked for a home whose station has several, or ''
  meterChoice(homeId) {
    return this._home(homeId).cfg.apiSolarMeter || '';
  }

  // Whether the home's meter counts export as positive (see DEFAULTS)
  meterExportPositive(homeId) {
    return this._home(homeId).cfg.meterExportPositive !== false;
  }

  // The last api_solar result for a home: { raw, kw, meterAt, exportPositive, meters } or { error }, for the dashboard
  feedResult(homeId, result) {
    this._home(homeId).feed = { ...result, at: new Date().toISOString() };
  }

  async update(homeId, partial) {
    const h = this._home(homeId);
    const next = { ...h.cfg };
    for (const k of FIELDS.filter(k => !['phaseLimitsKw', 'chargerPhaseMap'].includes(k))) {
      if (partial?.[k] === undefined) continue;
      const kind = typeof DEFAULTS[k];
      next[k] = kind === 'boolean' ? Boolean(partial[k]) : kind === 'string' ? String(partial[k]).trim() : Number(partial[k]);
      if (kind === 'number' && !Number.isFinite(next[k])) throw httpError(400, `${k} must be a number`);
    }
    if (partial?.phaseLimitsKw !== undefined) {
      const p = partial.phaseLimitsKw;
      if (p !== null && (!p || typeof p !== 'object' || Array.isArray(p) ||
        Object.keys(p).length !== 3 || !['L1', 'L2', 'L3'].every(k => Number.isFinite(p[k]) && p[k] > 0 && p[k] <= 10000))) {
        throw httpError(400, 'phase limits: L1, L2 and L3 in kW, or null to disable');
      }
      next.phaseLimitsKw = p;
    }
    if (partial?.chargerPhaseMap !== undefined) {
      const p = partial.chargerPhaseMap;
      if (!p || typeof p !== 'object' || Array.isArray(p) || Object.keys(p).length > 500 ||
        Object.entries(p).some(([id, phase]) => !/^[A-Za-z0-9._-]{1,48}$/.test(id) || !['L1', 'L2', 'L3'].includes(phase))) {
        throw httpError(400, 'charger phase map: charger IDs mapped to L1, L2 or L3');
      }
      next.chargerPhaseMap = p;
    }
    if (next.apiSolarMeter && !/^\d{1,19}$/.test(next.apiSolarMeter)) throw httpError(400, 'meter: its device ID (digits)');
    if (next.enabled && !(next.siteLimitKw > 0 && next.siteLimitKw <= 10000)) throw httpError(400, 'site limit: more than 0 and at most 10000 kW');
    // Before a site limit is set (0), other settings such as the meter can still be saved
    const cap = next.siteLimitKw > 0 ? next.siteLimitKw : 10000;
    if (!(next.fallbackKw >= 0 && next.fallbackKw <= cap)) throw httpError(400, 'fallback: 0 up to the site limit');
    if (!(next.minCushionKw >= 0 && next.minCushionKw <= cap)) throw httpError(400, 'cushion: 0 up to the site limit');
    if (!(next.staleAfterMin >= 5 && next.staleAfterMin <= 60)) throw httpError(400, 'reading too old after: 5 to 60 minutes');
    if (!(next.chargerStaleAfterS >= 30 && next.chargerStaleAfterS <= 600)) throw httpError(400, 'charger reading expiry: 30 to 600 seconds');
    if (!(next.rotationMin >= 1 && next.rotationMin <= 60)) throw httpError(400, 'rotation: 1 to 60 minutes');
    const wasOn = h.cfg.enabled;
    await profilesDb.saveLoad(homeId, next);
    h.cfg = next;
    h.revision++;
    h.floored.clear();   // the floor may have changed
    if (wasOn && !next.enabled) for (const c of this.hub.list([homeId])) h.cleanup.add(c.id);
    await this._save(homeId);
    await this.tick(homeId);
    return this.get(homeId);
  }

  // A building meter reading: grid import in kW, chargers included, taken at `at` (ms), at most an
  // hour ago. Negative while the site feeds solar into the grid: the building then leaves more room.
  addReading(homeId, totalKw, at = Date.now(), phaseKw = null) {
    const kw = Number(totalKw);
    if (!(kw >= -10000 && kw <= 10000)) throw httpError(400, 'meter reading: -10000 to 10000 kW (negative: exporting)');
    if (!Number.isFinite(at) || at > Date.now() + 5000 || at < Date.now() - KEEP_MS) {
      throw httpError(400, 'reading time: within the last hour, not in the future (check the clock)');
    }
    const h = this._home(homeId);
    if (phaseKw !== null && (!phaseKw || typeof phaseKw !== 'object' || Array.isArray(phaseKw) ||
      Object.keys(phaseKw).length !== 3 || !['L1', 'L2', 'L3'].every(k => Number.isFinite(phaseKw[k]) && Math.abs(phaseKw[k]) <= 10000) ||
      Math.abs(Object.values(phaseKw).reduce((a, b) => a + b, 0) - kw) > 0.3)) {
      throw httpError(400, 'phaseKw: numeric L1, L2, L3 grid imports, adding up to the total kW');
    }
    const evKw = this._powerAt(homeId, at);
    const building = evKw == null ? null : kw - evKw;
    // Bounded however fast readings arrive (a leaked meter key must not be able to fill memory or
    // keep the server busy): one reading per READING_GAP_MS replaces the other, and at most
    // MAX_READINGS are kept
    const near = h.readings.findIndex(r => Math.abs(r.at - at) < READING_GAP_MS);
    if (near >= 0) h.readings[near] = { at, kw: building, totalKw: kw, phaseKw };
    else h.readings.push({ at, kw: building, totalKw: kw, phaseKw });
    h.readings.sort((a, b) => a.at - b.at);
    if (h.readings.length > MAX_READINGS) h.readings.splice(0, h.readings.length - MAX_READINGS);
    this._prune(h);
    // A reading acts at once (a jump in the building load cuts the cars straight away), but at most
    // every READING_TICK_GAP_MS; the regular round takes any later one. With the site limit off the
    // reading is only kept and shown.
    if (h.cfg.enabled && (!h.readingTickAt || Date.now() - h.readingTickAt >= READING_TICK_GAP_MS)) {
      h.readingTickAt = Date.now();
      this.tick(homeId);
    }
    return this.get(homeId);
  }

  recordPower({ homeId, id, at, kw, idle = false }) {
    if (!Number.isFinite(at) || !Number.isFinite(kw) || kw < 0 || kw > 10000 || at > Date.now() + 5000 || at < Date.now() - KEEP_MS) return;
    const h = this._home(homeId);
    const samples = h.power.get(id) || [];
    const sample = idle ? { at, kw: 0, idle: true } : { at, kw };
    const existing = samples.findIndex(s => s.at === at);
    if (existing >= 0) samples[existing] = sample;
    else samples.push(sample);
    samples.sort((a, b) => a.at - b.at);
    if (samples.length > 4000) samples.splice(0, samples.length - 4000);
    h.power.set(id, samples);
    this._prune(h);
    // An out-of-order charger sample may complete an earlier building reading.
    const nextAt = samples.find(s => s.at > at)?.at ?? Infinity;
    for (const r of h.readings) {
      if (r.at < at || r.at >= nextAt || (!idle && r.at - at > h.cfg.chargerStaleAfterS * 1000)) continue;
      const evKw = this._powerAt(homeId, r.at);
      if (evKw != null) r.kw = r.totalKw - evKw;
    }
  }

  _powerAt(homeId, at) {
    const h = this._home(homeId);
    let total = 0;
    for (const c of this.hub.list([homeId])) {
      const kw = this._chargerKwAt(h, c, at);
      if (kw == null) return null;
      total += kw;
    }
    return total;
  }

  _chargerKwAt(h, c, at) {
    const samples = h.power.get(c.id) || [];
    const kw = kwAt(samples, at, h.cfg.chargerStaleAfterS * 1000);
    // Never sampled before `at` and no session running then: it was idle, so 0 kW
    if (kw == null && !samples.some(s => s.at <= at) &&
      !this.hub.activeSessions(c.id).some(s => new Date(s.startedAt).getTime() <= at)) return 0;
    return kw;
  }

  // Meter history for the predictive (shadow) status: grid points [{ at, kw, phaseKw }] and stored
  // charger samples Map(chargerId -> [{ at, kw }]), or an error saying why there is none
  setHistory(homeId, points, samples, error = null) {
    const h = this._home(homeId);
    const chargers = this.hub.list([homeId]).map(c => this._phaseOf(h, c));
    h.history = points ? buildingHistory(points, samples, chargers, h.cfg.chargerStaleAfterS * 1000) : h.history || [];
    h.historyStatus = { at: new Date().toISOString(), error, readings: points ? points.length : null };
  }

  _phaseOf(h, c) {
    return { id: c.id, phases: phasesFromMeter(this.hub.get(c.id)?.meter) || c.phases || 3, phase: h.cfg.chargerPhaseMap[c.id] || null };
  }

  // What the predictive controller would do this round; shown only, nothing is sent
  _predict(homeId, { cars, floorKw, alerts }) {
    const h = this._home(homeId), all = this.hub.list([homeId]), now = Date.now();
    const recent = h.readings.map(r => {
      const ev = all.map(c => ({ ...this._phaseOf(h, c), kw: this._chargerKwAt(h, c, r.at) }));
      if (ev.some(c => c.kw == null)) return { at: r.at, kw: null, phaseKw: null };
      const evKw = ev.reduce((sum, c) => sum + c.kw, 0), evPhaseKw = splitPhases(ev);
      return { at: r.at, kw: r.totalKw - evKw, evKw, evPhaseKw,
        phaseKw: r.phaseKw && evPhaseKw ? Object.fromEntries(PHASES.map(p => [p, r.phaseKw[p] - evPhaseKw[p]])) : null };
    });
    const first = recent[0]?.at ?? Infinity;
    const points = [...(h.history || []).filter(p => p.at < first), ...recent];
    const r = h.readings.at(-1), b = recent.at(-1);
    const latest = r ? { at: r.at, gridKw: r.totalKw, gridPhaseKw: r.phaseKw || null, evKw: b.evKw ?? null,
      evPhaseKw: b.evPhaseKw ?? null, kw: b.kw, phaseKw: b.phaseKw } : null;
    // Offline chargers keep what they may still draw, on the phases they could draw it from
    const reserved = { kw: 0, phaseKw: { L1: 0, L2: 0, L3: 0 } };
    for (const c of all.filter(c => c.connectionState !== 'connected')) {
      const old = h.applied.get(c.id), d = this._phaseOf(h, c);
      const kw = Math.max(h.floorRates.get(c.id) ?? c.maxKw, old?.expiresAt > now ? old.kw : 0);
      reserved.kw += kw;
      // An unmapped single-phase charger could be on any phase
      const on = d.phases === 1 ? (d.phase ? [d.phase] : PHASES) : PHASES;
      for (const p of on) reserved.phaseKw[p] += d.phases === 1 ? kw : kw / 3;
    }
    const liveKw = Object.fromEntries(all.map(c => [c.id, h.applied.get(c.id)?.expiresAt > now ? h.applied.get(c.id).kw : h.floorRates.get(c.id) ?? 0]));
    return {
      ...predict({ cfg: h.cfg, points, latest, cars: cars.map(c => ({ ...c, phase: h.cfg.chargerPhaseMap[c.id] || null })),
        chargers: all.map(c => this._phaseOf(h, c)), liveKw, floorKw, reserved, now,
        failing: alerts.some(a => ['command', 'not following'].includes(a.code)) }),
      historyFeed: h.historyStatus || null,
    };
  }

  _prune(h) {
    const cut = Date.now() - KEEP_MS;
    h.readings = h.readings.filter(r => r.at >= cut);
    // The newest sample is always kept: an idle marker must outlive the history window
    for (const [id, samples] of h.power) h.power.set(id, samples.filter((s, i) => s.at >= cut || i === samples.length - 1));
  }

  tickAll() {
    for (const [homeId, h] of this.homes) if (h.cfg.enabled || h.cleanup.size) this.tick(homeId);
  }

  tick(homeId) {
    const h = this._home(homeId);
    if (h.running) { h.again = true; return h.running; }
    h.running = (async () => {
      do {
        h.again = false;
        await this._tick(homeId);
      } while (h.again && !this.closed);
    })().catch(err => {
      h.status.alerts = [{ code: 'controller', message: `Control round failed: ${err.message}` }];
      this.log(`load ${homeId}: ${err.message}`);
    }).finally(() => { h.running = null; });
    return h.running;
  }

  async _tick(homeId) {
    const h = this._home(homeId), revision = h.revision;
    const alerts = [];
    this._prune(h);
    if (!h.cfg.enabled) {
      await this._clear(homeId, alerts);
      h.status = { mode: 'off', alerts, cleanupPending: [...h.cleanup] };
      await this._save(homeId, true);
      await this._alertChanges(homeId, alerts);
      return;
    }
    const all = this.hub.list([homeId]);
    const online = all.filter(c => c.connectionState === 'connected');
    const phasesOf = c => phasesFromMeter(this.hub.get(c.id)?.meter) || c.phases || 3;
    const maximumOf = c => Math.min(c.maxKw, c.maxKw * phasesOf(c) / (c.phases || 3));

    // The floor: a share of the fallback for every charger of the home, never above its own maximum
    const floorKw = all.length ? h.cfg.fallbackKw / all.length : 0;
    await Promise.all(online.map(async c => {
      const payload = maxPayload(FLOOR_PROFILE_ID, 1, Math.min(floorKw, maximumOf(c)), phasesOf(c));
      const signature = JSON.stringify(payload.csChargingProfiles.chargingSchedule.chargingSchedulePeriod);
      if (h.floored.get(c.id) === signature) return;
      if (await this._request(c.id, 'SetChargingProfile', payload, alerts)) {
        h.floored.set(c.id, signature);
        h.floorRates.set(c.id, this._payloadKw(payload));
      }
    }));
    if (h.revision !== revision) { h.again = true; return; }

    const budget = spareFor(h.cfg, h.readings);
    let { mode, spareKw, buildingKw, cushionKw } = budget;
    const stale = all.filter(c => this.hub.activeSessions(c.id).length &&
      (c.connectionState !== 'connected' || kwAt((h.power.get(c.id) || []).filter(s => !s.idle), Date.now(), h.cfg.chargerStaleAfterS * 1000) == null));
    if (stale.length) {
      mode = 'stale chargers';
      spareKw = Math.min(spareKw, h.cfg.fallbackKw);
      alerts.push({ code: 'stale chargers', message: `Missing current power readings: ${stale.map(c => c.id).join(', ')}` });
    }
    if (mode !== 'active') alerts.push({ code: mode, message: `Load control is using fallback: ${mode}` });
    const reserveKw = all.filter(c => c.connectionState !== 'connected').reduce((sum, c) => {
      const applied = h.applied.get(c.id);
      return sum + Math.max(h.floorRates.get(c.id) ?? c.maxKw, applied?.expiresAt > Date.now() ? applied.kw : 0);
    }, 0);
    // A charger drawing above the limit it accepted 30 s ago uses power the other cars cannot have
    const limitOf = c => { const a = h.applied.get(c.id); return a?.expiresAt > Date.now() ? a.kw : h.floorRates.get(c.id) ?? 0; };
    const powerOf = c => kwAt(h.power.get(c.id) || [], Date.now(), h.cfg.chargerStaleAfterS * 1000);
    const overKw = c => {
      const old = h.applied.get(c.id), currentKw = powerOf(c);
      return old && Date.now() - old.changedAt > 30_000 && currentKw != null && currentKw > limitOf(c) + 0.5 ? currentKw - limitOf(c) : 0;
    };
    spareKw = Math.max(0, spareKw - reserveKw - online.reduce((sum, c) => sum + overKw(c), 0));
    // Session order breaks ties; waitSince rotates cars only when their minimums cannot all fit.
    const startedAt = c => Math.min(...this.hub.activeSessions(c.id).map(s => new Date(s.startedAt).getTime()));
    const cars = online.filter(c => this.hub.activeSessions(c.id).length)
      .sort((a, b) => startedAt(a) - startedAt(b))
      .map(c => ({ id: c.id, minKw: minKw(phasesOf(c)), maxKw: maximumOf(c), phases: phasesOf(c) }));
    for (const c of cars) if (!h.waitSince.has(c.id)) h.waitSince.set(c.id, Date.now());
    for (const id of h.waitSince.keys()) if (!cars.some(c => c.id === id)) h.waitSince.delete(id);
    cars.sort((a, b) => h.waitSince.get(a.id) - h.waitSince.get(b.id));
    let plan = share(spareKw, cars);
    if (h.cfg.phaseLimitsKw) plan = this._phasePlan(homeId, cars, plan, alerts);

    const chargers = [];
    for (const c of online) {
      const car = cars.find(x => x.id === c.id);
      const oldKw = limitOf(c);
      const target = plan[c.id] ?? 0;
      const allowRise = !alerts.some(a => a.code === 'command') &&
        Date.now() - (h.lastIncrease.get(c.id) || 0) >= this.intervalS * 1000;
      const kw = step(target, oldKw, car?.minKw ?? 0);
      const payload = maxPayload(LIMIT_PROFILE_ID, 2, allowRise ? kw : Math.min(target, oldKw), phasesOf(c), this.intervalS * 3);
      const requestedKw = this._payloadKw(payload);
      const currentKw = powerOf(c);
      if (overKw(c)) {
        alerts.push({ code: 'not following', chargerId: c.id, message: `${c.id} is drawing ${round(currentKw)} kW above its accepted ${round(oldKw)} kW limit` });
      }
      chargers.push({ id: c.id, name: c.name || c.id, requestedKw, payload, oldKw, currentKw,
        charging: Boolean(car), minKw: car?.minKw ?? 0 });
    }
    // Reductions finish before another charger can receive the released share.
    const apply = async c => {
      if (h.revision !== revision) { h.again = true; return; }
      if (await this._request(c.id, 'SetChargingProfile', c.payload, alerts)) {
        const old = h.applied.get(c.id);
        h.applied.set(c.id, { kw: c.requestedKw, at: Date.now(), expiresAt: Date.now() + this.intervalS * 3000,
          changedAt: old?.kw === c.requestedKw ? old.changedAt : Date.now() });
        if (c.requestedKw > c.oldKw) h.lastIncrease.set(c.id, Date.now());
        const waited = Date.now() - h.waitSince.get(c.id);
        if (c.requestedKw > 0 && c.minKw > 0 && waited >= h.cfg.rotationMin * 60_000) h.waitSince.set(c.id, Date.now());
      }
    };
    await Promise.all(chargers.filter(c => c.requestedKw <= c.oldKw).map(apply));
    const unsettled = chargers.some(c => c.requestedKw < c.oldKw &&
      (c.currentKw == null || c.currentKw > c.requestedKw + 0.2));
    const blocked = unsettled || alerts.some(a => ['command', 'not following'].includes(a.code));
    if (unsettled) alerts.push({ code: 'settling', message: 'Waiting for measured power to fall before increasing another charger' });
    await Promise.all(chargers.filter(c => c.requestedKw > c.oldKw).map(async c => {
      if (blocked) { c.payload = maxPayload(LIMIT_PROFILE_ID, 2, c.oldKw, phasesOf(this.hub.get(c.id)), this.intervalS * 3); c.requestedKw = this._payloadKw(c.payload); }
      await apply(c);
    }));

    h.status = {
      mode, spareKw: round(spareKw), buildingKw: buildingKw == null ? null : round(buildingKw), cushionKw: cushionKw == null ? null : round(cushionKw),
      forecastKw: round(budget.forecastKw || 0), reserveKw: round(reserveKw),
      carsKw: this._powerAt(homeId, Date.now()), floorKw: round(floorKw),
      chargers: chargers.map(c => ({ id: c.id, name: c.name, requestedKw: round(c.requestedKw),
        limitKw: h.applied.get(c.id)?.expiresAt > Date.now() ? h.applied.get(c.id).kw : h.floorRates.get(c.id) ?? null,
        acceptedAt: h.applied.get(c.id)?.at ?? null, expiresAt: h.applied.get(c.id)?.expiresAt ?? null,
        nowKw: c.currentKw, charging: c.charging, paused: c.charging && !(h.applied.get(c.id)?.kw > 0) })),
      alerts, lastRun: new Date().toISOString(),
    };
    try {
      h.status.predictive = this._predict(homeId, { cars, floorKw, alerts });
    } catch (err) {
      // The shadow status must never stop the live controller
      h.status.predictive = { shadow: true, state: 'ERROR', reasons: [err.message] };
    }
    await this._save(homeId, true);
    await this._alertChanges(homeId, alerts);
  }

  async _clear(homeId, alerts) {
    const h = this._home(homeId);
    for (const chargerId of h.cleanup) {
      if (this.hub.get(chargerId)?.connectionState !== 'connected') continue;
      let ok = true;
      for (const id of [LIMIT_PROFILE_ID, FLOOR_PROFILE_ID]) ok = await this._request(chargerId, 'ClearChargingProfile', { id }, alerts) && ok;
      if (ok) { h.cleanup.delete(chargerId); h.floorRates.delete(chargerId); h.applied.delete(chargerId); }
    }
    h.floored.clear();
  }

  _phasePlan(homeId, cars, plan, alerts) {
    const h = this._home(homeId), reading = h.readings.at(-1);
    // With no phase-resolved grid reading, only a zero allocation is justified.
    if (!reading?.phaseKw || Date.now() - reading.at > h.cfg.staleAfterMin * 60_000) {
      alerts.push({ code: 'phase data', message: 'Phase limits are on, but recent L1/L2/L3 grid readings are missing; charging paused' });
      return Object.fromEntries(cars.map(c => [c.id, 0]));
    }
    // Keep historical EV consumption in each phase's background. Without phase-resolved EV
    // history this under-allocates, rather than crediting power to the wrong supply phase.
    const background = { ...reading.phaseKw };
    const all = this.hub.list([homeId]);
    if (all.some(c => (phasesFromMeter(this.hub.get(c.id)?.meter) || c.phases) === 1 && !h.cfg.chargerPhaseMap[c.id])) {
      alerts.push({ code: 'phase data', message: 'A single-phase car has no configured supply phase; charging paused' });
      return Object.fromEntries(cars.map(c => [c.id, 0]));
    }
    const left = Object.fromEntries(['L1', 'L2', 'L3'].map(p => [p, Math.max(0, h.cfg.phaseLimitsKw[p] - background[p] -
      Math.max(h.cfg.minCushionKw, worstRise(h.readings.filter(r => r.phaseKw).map(r => ({ at: r.at, kw: r.phaseKw[p] })),
        Math.max(WINDOW_MS, Date.now() - reading.at))) -
      (spareFor(h.cfg, h.readings).forecastKw || 0))]));
    // Offline allocations must fit every phase they could occupy.
    for (const c of this.hub.list([homeId]).filter(c => c.connectionState !== 'connected')) {
      const old = h.applied.get(c.id);
      const kw = Math.max(h.floorRates.get(c.id) ?? c.maxKw, old?.expiresAt > Date.now() ? old.kw : 0);
      const phases = (phasesFromMeter(this.hub.get(c.id)?.meter) || c.phases) === 3 ? ['L1', 'L2', 'L3'] : [h.cfg.chargerPhaseMap[c.id]];
      for (const p of phases) left[p] = Math.max(0, left[p] - kw / phases.length);
    }
    const result = {};
    for (const c of cars) {
      const phases = c.phases === 3 ? ['L1', 'L2', 'L3'] : [h.cfg.chargerPhaseMap[c.id]];
      const kw = Math.min(plan[c.id], ...phases.map(p => left[p] * phases.length));
      result[c.id] = Number.isFinite(kw) && kw >= c.minKw ? kw : 0;
      for (const p of phases) left[p] -= result[c.id] / phases.length;
    }
    return result;
  }

  _payloadKw(payload) {
    const period = payload.csChargingProfiles.chargingSchedule.chargingSchedulePeriod[0];
    return period.limit * 230 * period.numberPhases / 1000;
  }

  async _request(id, action, payload, alerts) {
    try {
      const { reply } = await this.hub.request(id, action, payload, { requestedBy: 'load', auto: true });
      if (reply?.status !== 'Accepted' && !(action === 'ClearChargingProfile' && reply?.status === 'Unknown')) {
        throw new Error(reply?.status || 'missing reply status');
      }
      return true;
    } catch (err) {
      alerts.push({ code: 'command', chargerId: id, message: `${id} did not accept ${action}: ${err.message}` });
      return false;
    }
  }

  async _save(homeId, history = false) {
    const h = this._home(homeId);
    const state = structuredClone({ readings: h.readings, power: [...h.power], cleanup: [...h.cleanup],
      floorRates: [...h.floorRates], applied: [...h.applied], waitSince: [...h.waitSince] });
    const status = history ? structuredClone(h.status) : null;
    h.saving = (h.saving || Promise.resolve()).catch(() => {}).then(() => this.store.save(homeId, state, status));
    await h.saving;
  }

  async _alertChanges(homeId, alerts) {
    const h = this._home(homeId), next = new Map(alerts.map(a => [`${a.code}:${a.chargerId || ''}`, a]));
    for (const [key, alert] of next) if (!h.alerts.has(key)) {
      this.log(`load ${homeId}: ${alert.message}`);
      await this.audit('load', 'load.alert', alert, homeId);
    }
    for (const [key, alert] of h.alerts) if (!next.has(key)) await this.audit('load', 'load.recovered', alert, homeId);
    h.alerts = next;
  }

  async close() {
    this.closed = true;
    clearInterval(this.timer);
    clearInterval(this.pruneTimer);
    this.hub.off('power', this.onPower);
    this.hub.off('boot', this.onBoot);
    this.hub.off('charger', this.onCharger);
    await Promise.all([...this.homes.values()].map(h => h.running));
    for (const [homeId] of this.homes) await this._save(homeId);
  }
}

const round = kw => Math.round(kw * 10) / 10;

module.exports = { LoadManager, FIELDS, kwAt, worstRise, spareFor, share, step, maxPayload, FLOOR_PROFILE_ID, LIMIT_PROFILE_ID };
