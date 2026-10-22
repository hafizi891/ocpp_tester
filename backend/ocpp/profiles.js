'use strict';

// SetChargingProfile payloads. Profile slots (same as the installer app and older dashboard):
//   TxDefaultProfile      id 10, stack 0, A  session limit for new sessions (car profiles: W)
//   TxProfile             id 11, stack 0, A  the same limit for the session running now
//   TxDefaultProfile      id 20, stack 1, W  solar limit (higher stack level wins while it is set)
//   ChargePointMaxProfile id 1,  stack 0, A  hard maximum for the charger
//
// The session limit is sent in amps per phase: tested on a real charger (2026-10-22), a W limit
// was accepted and stored but not enforced, while an A limit on the running session took effect
// within 15 s. A TxDefaultProfile only reaches sessions that start after it, hence the TxProfile.

const SESSION_PROFILE_ID    = 10;
const SESSION_TX_PROFILE_ID = 11;
const SOLAR_PROFILE_ID      = 20;
const MAX_PROFILE_ID        = 1;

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

function carProfilePayload(profile, timeZone = 'UTC') {
  const limit  = Math.round(profile.maxKw * 1000);
  const phases = profile.phases || 3;
  const sched  = profile.schedule || { type: 'always' };
  const on     = { limit, numberPhases: phases };

  if (sched.type === 'daily') {
    const start = timeToSec(sched.start), end = timeToSec(sched.end);
    const periods = start > end
      // Overnight window, e.g. 23:00-07:00
      ? [{ startPeriod: 0, ...on }, { startPeriod: end, limit: 0 }, { startPeriod: start, ...on }]
      : [{ startPeriod: 0, limit: 0 }, { startPeriod: start, ...on }, { startPeriod: end, limit: 0 }];
    return txProfile(SESSION_PROFILE_ID, 0, {
      chargingProfileKind: 'Recurring', recurrencyKind: 'Daily',
      chargingSchedule: { startSchedule: localMidnightIso(timeZone), chargingRateUnit: 'W', chargingSchedulePeriod: periods },
    });
  }
  if (sched.type === 'once') {
    return txProfile(SESSION_PROFILE_ID, 0, {
      chargingProfileKind: 'Absolute', validFrom: sched.from, validTo: sched.to,
      chargingSchedule: { startSchedule: sched.from, chargingRateUnit: 'W', chargingSchedulePeriod: [{ startPeriod: 0, ...on }] },
    });
  }
  return limitPayload(profile.maxKw, phases);
}

// New sessions: the limit in amps per phase
function limitPayload(kw, phases = 3) {
  return txProfile(SESSION_PROFILE_ID, 0, {
    chargingProfileKind: 'Relative',
    chargingSchedule: { chargingRateUnit: 'A', chargingSchedulePeriod: [{ startPeriod: 0, limit: ampsFor(kw, phases), numberPhases: phases }] },
  });
}

// The session running now (a TxDefaultProfile does not reach it): same limit, for that transaction
function sessionLimitPayload(kw, phases, transactionId, connectorId = 1) {
  return {
    connectorId,
    csChargingProfiles: {
      chargingProfileId: SESSION_TX_PROFILE_ID, transactionId, stackLevel: 0,
      chargingProfilePurpose: 'TxProfile', chargingProfileKind: 'Relative',
      chargingSchedule: { chargingRateUnit: 'A', chargingSchedulePeriod: [{ startPeriod: 0, limit: ampsFor(kw, phases), numberPhases: phases }] },
    },
  };
}

function solarPayload(kw) {
  return txProfile(SOLAR_PROFILE_ID, 1, {
    chargingProfileKind: 'Relative',
    chargingSchedule: { chargingRateUnit: 'W', chargingSchedulePeriod: [{ startPeriod: 0, limit: Math.max(0, Math.round(kw * 1000)) }] },
  });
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
  SESSION_PROFILE_ID, SESSION_TX_PROFILE_ID, SOLAR_PROFILE_ID, MAX_PROFILE_ID, MIN_AMPS,
  carProfilePayload, limitPayload, sessionLimitPayload, solarPayload, maxCurrentPayload, localMidnightIso,
  ampsFor, minKw, phasesFromMeter,
};
