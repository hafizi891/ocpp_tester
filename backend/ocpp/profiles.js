'use strict';

// SetChargingProfile payloads. Profile slots (same as the installer app and older dashboard):
//   TxDefaultProfile      id 10, stack 0, A  session limit / car profile, for new sessions
//   TxProfile             id 11, stack 0, A  the same, for the session running now
//   ChargePointMaxProfile id 1,  stack 0, A  hard maximum for the charger (the safety maximum)
//   ChargePointMaxProfile id 30/31, stack 1/2  site limit floor and live share (ocpp/loadManager.js)
//
// The session limit is sent in amps per phase: tested on a real charger (2026-10-22), a W limit
// was accepted and stored but not enforced, while an A limit on the running session took effect
// within 15 s. A TxDefaultProfile only reaches sessions that start after it, hence the TxProfile.

const SESSION_PROFILE_ID    = 10;
const SESSION_TX_PROFILE_ID = 11;
const MAX_PROFILE_ID        = 1;
const S = require('./schedules');

// Per phase, for kW <-> A. IEC 61851: a charger cannot offer less than 6 A, and below that it
// stops instead; so a 3-phase charger that cannot switch to 1 phase runs at 4.14 kW at least.
const VOLTS = 230;
const MIN_AMPS = 6;
const ampsFor = (kw, phases) => Math.round((kw * 1000) / (VOLTS * phases) * 10) / 10;
// Rounded up to 0.1 kW, so a limit of minKw never works out below MIN_AMPS
const minKw = phases => Math.ceil((MIN_AMPS * VOLTS * phases) / 100) / 10;

// 3 when the last meter reading shows current on more than one phase, 1 on one, else null
function phasesFromMeter(reading) {
  const live = Object.values(reading?.phases || {}).filter(p => Number(p.current) > 1).length;
  return live >= 2 ? 3 : live === 1 ? 1 : null;
}

function timeToSec(hhmm) {
  const [h, m] = String(hhmm || '00:00').split(':').map(Number);
  return (h || 0) * 3600 + (m || 0) * 60;
}

// Today's local midnight in the home's time zone, as a UTC ISO string
function localMidnightIso(timeZone, now = new Date()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(now).map(p => [p.type, p.value]));
  const localAsUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  const offsetMs = localAsUtc - Math.floor(now.getTime() / 1000) * 1000;
  return new Date(Date.UTC(parts.year, parts.month - 1, parts.day) - offsetMs).toISOString();
}

function txProfile(id, stackLevel, extra) {
  return { connectorId: 1, csChargingProfiles: { chargingProfileId: id, stackLevel, chargingProfilePurpose: 'TxDefaultProfile', ...extra } };
}

// Why a car profile cannot be applied (its kW is under 6 A per phase for the car), or null
function carProfileProblem(profile, charger) {
  const phases = Number(profile.phases), kw=Number(profile.maxKw);
  if (![1,3].includes(phases)||!Number.isFinite(kw)||kw<=0||kw>350) return 'Invalid charging rate or phases';
  if (ampsFor(kw,phases)<MIN_AMPS) return `The minimum rate is ${MIN_AMPS} A per phase (${minKw(phases)} kW)`;
  if (charger) {
    const installedPhases=Number(charger.phases), installedKw=Number(charger.maxKw);
    if (![1,3].includes(installedPhases)||!Number.isFinite(installedKw)||installedKw<=0) return 'Installer must confirm the installed rating and phases';
    if (phases>installedPhases || ampsFor(kw,phases)>installedKw*1000/(VOLTS*installedPhases)+0.001) return 'Charging plan exceeds the installed per-phase current or phases';
  }
  try { S.normalizeSchedule(profile.schedule); } catch(e) { return e.message; }
  return null;
}

// In amps per phase, for the car's own phases (a 1-phase car draws one phase on any charger)
function carProfilePayload(profile, timeZone = 'UTC') {
  const phases = profile.phases || 3;
  const sched  = S.normalizeSchedule(profile.schedule);
  const on     = { limit: ampsFor(profile.maxKw, phases), numberPhases: phases };

  if (sched.type === 'weekly') {
    const now=new Date(), offset=S.stableOffset(timeZone,now), civil=S.localParts(timeZone,now).civil;
    const day=new Date(civil).getUTCDay()||7;
    const monday=Math.floor(civil/86400000)*86400000-(day-1)*86400000-offset;
    return txProfile(SESSION_PROFILE_ID,0,{chargingProfileKind:'Recurring',recurrencyKind:'Weekly',
      chargingSchedule:{startSchedule:new Date(monday).toISOString(),chargingRateUnit:'A',chargingSchedulePeriod:S.weeklyPeriods(sched,on)}});
  }

  if (sched.type === 'daily') {
    const start = timeToSec(sched.start), end = timeToSec(sched.end);
    const periods = start > end
      // Overnight window, e.g. 23:00-07:00
      ? [{ startPeriod: 0, ...on }, { startPeriod: end, limit: 0 }, { startPeriod: start, ...on }]
      : [{ startPeriod: 0, limit: 0 }, { startPeriod: start, ...on }, { startPeriod: end, limit: 0 }];
    return txProfile(SESSION_PROFILE_ID, 0, {
      chargingProfileKind: 'Recurring', recurrencyKind: 'Daily',
      chargingSchedule: { startSchedule: localMidnightIso(timeZone), chargingRateUnit: 'A', chargingSchedulePeriod: periods },
    });
  }
  if (sched.type === 'once') {
    const anchor=new Date(Math.min(Date.now(),Date.parse(sched.from))-1000).toISOString();
    return txProfile(SESSION_PROFILE_ID, 0, {
      chargingProfileKind: 'Absolute',
      chargingSchedule: { startSchedule: anchor, chargingRateUnit: 'A', chargingSchedulePeriod: [
        {startPeriod:0,limit:0},
        {startPeriod:Math.round((Date.parse(sched.from)-Date.parse(anchor))/1000),...on},
        {startPeriod:Math.round((Date.parse(sched.to)-Date.parse(anchor))/1000),limit:0},
      ] },
    });
  }
  return limitPayload(profile.maxKw, phases);
}

// The same limit for the session running now: a TxDefaultProfile only reaches sessions that start
// after it, so each one also goes out as a TxProfile for that transaction (10 -> 11), same
// schedule and stack level.
const TX_SLOT = { [SESSION_PROFILE_ID]: SESSION_TX_PROFILE_ID };

function forSession(payload, transactionId, connectorId = 1) {
  const cp = payload.csChargingProfiles;
  return {
    connectorId,
    csChargingProfiles: { ...cp, chargingProfileId: TX_SLOT[cp.chargingProfileId], transactionId, chargingProfilePurpose: 'TxProfile' },
  };
}

// New sessions: the limit in amps per phase
function limitPayload(kw, phases = 3) {
  return txProfile(SESSION_PROFILE_ID, 0, {
    chargingProfileKind: 'Relative',
    chargingSchedule: { chargingRateUnit: 'A', chargingSchedulePeriod: [{ startPeriod: 0, limit: ampsFor(kw, phases), numberPhases: phases }] },
  });
}

// The session running now: same limit, for that transaction
function sessionLimitPayload(kw, phases, transactionId, connectorId = 1) {
  return forSession(limitPayload(kw, phases), transactionId, connectorId);
}

function maxCurrentPayload(amps, phases = 3) {
  return {
    connectorId: 0,
    csChargingProfiles: {
      chargingProfileId: MAX_PROFILE_ID, stackLevel: 0, chargingProfilePurpose: 'ChargePointMaxProfile',
      chargingProfileKind: 'Absolute',
      chargingSchedule: { chargingRateUnit: 'A', chargingSchedulePeriod: [{ startPeriod: 0, limit: amps, numberPhases: phases }] },
    },
  };
}

module.exports = {
  normalizeSchedule:S.normalizeSchedule,
  SESSION_PROFILE_ID, SESSION_TX_PROFILE_ID, MAX_PROFILE_ID, MIN_AMPS,
  carProfilePayload, carProfileProblem, limitPayload, sessionLimitPayload, forSession, maxCurrentPayload,
  localMidnightIso, ampsFor, minKw, phasesFromMeter,
};
