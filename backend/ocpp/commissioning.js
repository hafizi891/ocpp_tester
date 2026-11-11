'use strict';

// Commissioning checks, run from the home's Commissioning tab (docs/TEST_PLAN.md).
// Step 1: every OCPP command a charger must answer for SolGrid to work, sent one after another,
// with the reply and a verdict for each. Nothing lasting is changed: the test profile is cleared
// again and the heartbeat is set to the value the charger already holds.
// Step 2: whether load balancing has what it needs, as a list of pass / warn / fail checks over the
// live controller's status, the chargers and the meter feed, with every number behind them.

const config = require('../config');

const TEST_PROFILE_ID = 99;
const INBOUND_WAIT_MS = 8000;

const verdictOf = (status, { pass = ['Accepted'], warn = [] } = {}) =>
  (pass.includes(status) ? 'pass' : warn.includes(status) ? 'warn' : 'fail');

// Each step: how to build the payload, and how to judge the reply
const STEPS = [
  { action: 'GetConfiguration', detail: 'all keys', payload: () => ({}),
    judge: r => (r.configurationKey?.length ? ['pass', `${r.configurationKey.length} keys`] : ['fail', 'no keys in the reply']) },
  { action: 'ChangeConfiguration', detail: 'HeartbeatInterval, same value', payload: () => ({ key: 'HeartbeatInterval', value: String(config.heartbeatInterval) }),
    judge: r => [verdictOf(r.status, { pass: ['Accepted', 'RebootRequired'], warn: ['NotSupported'] }), r.status] },
  { action: 'TriggerMessage', detail: 'Heartbeat', payload: () => ({ requestedMessage: 'Heartbeat' }), expect: 'Heartbeat',
    judge: r => [verdictOf(r.status, { warn: ['NotImplemented'] }), r.status] },
  { action: 'TriggerMessage', detail: 'StatusNotification', payload: () => ({ requestedMessage: 'StatusNotification', connectorId: 1 }), expect: 'StatusNotification',
    judge: r => [verdictOf(r.status, { warn: ['NotImplemented'] }), r.status] },
  { action: 'TriggerMessage', detail: 'MeterValues', payload: () => ({ requestedMessage: 'MeterValues', connectorId: 1 }), expect: 'MeterValues',
    judge: r => [verdictOf(r.status, { warn: ['NotImplemented'] }), r.status] },
  { action: 'GetLocalListVersion', detail: 'card list on the charger', payload: () => ({}),
    judge: r => (r.listVersion === -1 ? ['warn', 'no local list: cards are checked online only'] : ['pass', `list version ${r.listVersion}`]) },
  { action: 'SetChargingProfile', detail: `test limit, profile ${TEST_PROFILE_ID}`, payload: c => testProfile(c),
    judge: r => [verdictOf(r.status), r.status === 'Accepted' ? 'Accepted: load balancing can limit this charger' : `${r.status}: load balancing cannot limit this charger`] },
  { action: 'GetCompositeSchedule', detail: 'next 60 s', payload: () => ({ connectorId: 0, duration: 60 }),
    judge: r => [verdictOf(r.status, { warn: ['Rejected'] }), r.status === 'Accepted' ? `limit ${r.chargingSchedule?.chargingSchedulePeriod?.[0]?.limit ?? '?'} ${r.chargingSchedule?.chargingRateUnit || ''}` : r.status] },
  { action: 'ClearChargingProfile', detail: `profile ${TEST_PROFILE_ID}`, payload: () => ({ id: TEST_PROFILE_ID }),
    judge: r => [verdictOf(r.status, { pass: ['Accepted', 'Unknown'] }), r.status] },
  { action: 'DataTransfer', detail: 'SolGrid/Ping', payload: () => ({ vendorId: 'SolGrid', messageId: 'Ping' }),
    judge: r => ['pass', `${r.status || 'answered'} (any answer is fine)`] },
];

function testProfile(c) {
  const phases = c.phases || 3;
  const amps = Math.floor(c.maxKw * 1000 / (230 * phases));
  return { connectorId: 0, csChargingProfiles: {
    chargingProfileId: TEST_PROFILE_ID, stackLevel: 3, chargingProfilePurpose: 'ChargePointMaxProfile', chargingProfileKind: 'Absolute',
    chargingSchedule: { chargingRateUnit: 'A', chargingSchedulePeriod: [{ startPeriod: 0, limit: Math.max(6, amps), numberPhases: phases }] },
  } };
}

// Runs every step against one charger; resolves with the report (never rejects for a charger's answer)
async function runOcppChecks(hub, chargerId, requestedBy) {
  const charger = hub.get(chargerId);
  const ranAt = new Date().toISOString();
  if (!charger || charger.connectionState !== 'connected') {
    return { chargerId, ranAt, steps: [], inbound: [], summary: { pass: 0, warn: 0, fail: 0 }, error: `${chargerId} is offline, so nothing was sent` };
  }
  const inbound = new Map();
  const onMessage = m => { if (m.chargePointId === chargerId && m.direction === 'inbound') inbound.set(m.action, m.ts); };
  hub.on('message', onMessage);
  const steps = [];
  try {
    for (const s of STEPS) {
      const t0 = Date.now();
      try {
        const { reply } = await hub.request(chargerId, s.action, s.payload(charger), { requestedBy });
        const [verdict, note] = s.judge(reply || {});
        steps.push({ action: s.action, detail: s.detail, ms: Date.now() - t0, reply, verdict, note });
      } catch (err) {
        steps.push({ action: s.action, detail: s.detail, ms: Date.now() - t0, reply: null, verdict: 'fail', note: err.message });
      }
    }
    // The triggered messages come back on their own; give them a moment
    const wanted = STEPS.filter(s => s.expect).map(s => s.expect);
    const deadline = Date.now() + INBOUND_WAIT_MS;
    while (Date.now() < deadline && !wanted.every(a => inbound.has(a))) await new Promise(r => setTimeout(r, 250));
    const arrived = wanted.map(a => ({ action: a, at: inbound.get(a) || null, verdict: inbound.has(a) ? 'pass' : 'warn',
      note: inbound.has(a) ? 'arrived' : `nothing within ${INBOUND_WAIT_MS / 1000} s of asking` }));
    const all = [...steps, ...arrived];
    const summary = { pass: all.filter(x => x.verdict === 'pass').length, warn: all.filter(x => x.verdict === 'warn').length, fail: all.filter(x => x.verdict === 'fail').length };
    return { chargerId, ranAt, steps, inbound: arrived, summary, error: null };
  } finally { hub.off('message', onMessage); }
}

const minsAgo = iso => (iso ? (Date.now() - Date.parse(iso)) / 60_000 : null);
const r1 = kw => (kw == null ? null : Math.round(kw * 10) / 10);

// Whether load balancing is working for one home, from what the controller already knows
function loadCheck({ home, load, chargers, feed }) {
  const { config: cfg, status } = load;
  const checks = [];
  const add = (id, label, verdict, note) => checks.push({ id, label, verdict, note });
  const now = Date.now();

  add('enabled', 'Site limit is on', cfg.enabled && cfg.siteLimitKw > 0 ? 'pass' : 'fail',
    cfg.enabled ? `${cfg.siteLimitKw} kW` : 'turn it on in the Site limit tab, with a site limit');
  add('meter', 'Home is linked to its smart meter', home.stationCode ? 'pass' : 'fail',
    home.stationCode ? `station ${home.stationCode}${status.feed?.devId ? `, meter ${status.feed.devId}` : ''}` : 'Edit home and pick the FusionSolar station');
  add('feed', 'api_solar is reachable', !feed.configured ? 'fail' : feed.error ? 'fail' : 'pass',
    !feed.configured ? 'API_SOLAR_URL is not set on the server' : feed.error || `polled ${feed.at ? Math.round(minsAgo(feed.at) * 60) : '?'} s ago`);
  if (status.feed?.error) add('feed-home', 'The meter has a usable reading in api_solar', 'fail', status.feed.error);

  const age = minsAgo(status.reading?.at);
  add('reading', 'Meter reading is fresh', age == null ? 'fail' : age < 6 ? 'pass' : age < cfg.staleAfterMin ? 'warn' : 'fail',
    age == null ? 'no reading yet' : `${Math.round(age)} min old (fallback after ${cfg.staleAfterMin} min)`);
  add('building', 'Building load is known', status.buildingKw != null ? 'pass' : 'fail',
    status.buildingKw != null ? `${r1(status.buildingKw)} kW (meter ${r1(status.reading?.kw)} kW minus chargers at that time)` : 'the chargers\' power at the meter time is unknown');
  add('mode', 'Controller is sharing from the meter', status.mode === 'active' ? 'pass' : status.mode === 'off' ? 'fail' : 'warn',
    status.mode === 'active' ? `spare ${r1(status.spareKw)} kW after a ${r1(status.cushionKw)} kW cushion` : `mode: ${status.mode}`);
  add('round', 'Control round ran recently', status.lastRun && minsAgo(status.lastRun) < 2 ? 'pass' : 'fail',
    status.lastRun ? `${Math.round(minsAgo(status.lastRun) * 60)} s ago` : 'not yet');

  const byId = Object.fromEntries((status.chargers || []).map(c => [c.id, c]));
  const p = status.predictive;
  const rows = chargers.map(c => {
    const s = byId[c.id] || {};
    const online = c.connectionState === 'connected';
    const powerAge = c.powerAt ? (now - Date.parse(c.powerAt)) / 1000 : null;
    const charging = Boolean(s.charging);
    // Judged at the round's own time: a limit expiring between rounds is renewed by the next one
    const limitValid = Boolean(s.acceptedAt && s.limitKw > 0 && +new Date(s.expiresAt) > +new Date(status.lastRun));
    const phase = cfg.chargerPhaseMap?.[c.id] || null;
    add(`online:${c.id}`, `${c.id} is online`, online ? 'pass' : 'fail', online ? `last seen ${Math.round((now - Date.parse(c.lastSeen)) / 1000)} s ago` : 'offline, its floor is reserved');
    if (charging) {
      add(`power:${c.id}`, `${c.id} reports its power`, powerAge != null && powerAge <= cfg.chargerStaleAfterS ? 'pass' : 'fail',
        powerAge == null ? 'no MeterValues with Power.Active.Import yet' : `${Math.round(powerAge)} s ago (limit ${cfg.chargerStaleAfterS} s)`);
      add(`limit:${c.id}`, `${c.id} accepted its limit`, limitValid ? 'pass' : s.limitKw != null ? 'warn' : 'fail',
        limitValid ? `${r1(s.limitKw)} kW, expires in ${Math.round((+new Date(s.expiresAt) - now) / 1000)} s` : s.limitKw != null ? `on the floor ${r1(s.limitKw)} kW, no accepted round limit` : 'no limit on the charger');
      if (s.limitKw != null && s.nowKw != null) {
        add(`follows:${c.id}`, `${c.id} stays under its limit`, s.nowKw <= s.limitKw + 0.5 ? 'pass' : 'fail', `${r1(s.nowKw)} kW drawn, limit ${r1(s.limitKw)} kW`);
      }
    }
    if (cfg.phaseLimitsKw && (c.phases || 3) === 1) {
      add(`phase:${c.id}`, `${c.id} has its supply phase set`, phase ? 'pass' : 'fail', phase || 'single-phase charger with phase limits needs L1, L2 or L3');
    }
    return { id: c.id, name: c.name, online, charging, paused: Boolean(s.paused), phases: c.phases, maxKw: c.maxKw, phase,
      nowKw: r1(s.nowKw ?? c.kw), powerAt: c.powerAt, requestedKw: r1(s.requestedKw), limitKw: r1(s.limitKw),
      acceptedAt: s.acceptedAt, expiresAt: s.expiresAt, predictedKw: p?.chargers?.find(x => x.id === c.id)?.kw ?? null };
  });

  if (p) {
    add('predictive', 'Predictive check state', p.state === 'PREDICTIVE' ? 'pass' : p.state === 'DEGRADED' ? 'warn' : 'fail',
      `${p.state}${p.reasons?.length ? `: ${p.reasons.join('; ')}` : ''}`);
    add('history', 'Meter history for the reserve', p.history?.readings > 60 ? 'pass' : p.history?.readings ? 'warn' : 'fail',
      p.historyFeed?.error ? p.historyFeed.error : `${p.history?.readings || 0} readings${p.history?.from ? ` since ${p.history.from}` : ''}`);
    const compared = rows.filter(c => c.charging && c.predictedKw != null && c.limitKw != null);
    if (compared.length) {
      // Live limits climb 1 kW a round, so live under predicted is normal; live above it is not
      const over = Math.max(...compared.map(c => c.limitKw - c.predictedKw)), under = Math.max(...compared.map(c => c.predictedKw - c.limitKw));
      add('agree', 'Live limit is not above the predicted one', over > 1 ? 'fail' : under > 1 ? 'warn' : 'pass',
        over > 1 ? `live gives ${r1(over)} kW more than predicted` : under > 1 ? `live is ${r1(under)} kW under predicted, still climbing` : 'within 1 kW');
    }
  }
  const alerts = status.alerts || [];
  add('alerts', 'No load control warnings', alerts.length ? 'fail' : 'pass', alerts.length ? alerts.map(a => a.message).join('; ') : 'none');

  return {
    at: new Date().toISOString(),
    summary: { pass: checks.filter(c => c.verdict === 'pass').length, warn: checks.filter(c => c.verdict === 'warn').length, fail: checks.filter(c => c.verdict === 'fail').length },
    checks,
    values: {
      siteLimitKw: cfg.siteLimitKw, fallbackKw: cfg.fallbackKw, minCushionKw: cfg.minCushionKw, staleAfterMin: cfg.staleAfterMin,
      mode: status.mode, lastRun: status.lastRun || null,
      readingKw: r1(status.reading?.kw), readingAt: status.reading?.at || null, readingAgeMin: age == null ? null : Math.round(age * 10) / 10,
      buildingKw: r1(status.buildingKw), cushionKw: r1(status.cushionKw), spareKw: r1(status.spareKw), reserveKw: r1(status.reserveKw),
      carsKw: r1(status.carsKw), floorKw: r1(status.floorKw),
      predictive: p ? { state: p.state, ageS: p.ageS, grid: p.grid, ev: p.ev, nonEv: p.nonEv, reserve: p.reserve, budget: p.budget, history: p.history, reasons: p.reasons } : null,
    },
    chargers: rows,
  };
}

module.exports = { runOcppChecks, loadCheck, STEPS, TEST_PROFILE_ID };
