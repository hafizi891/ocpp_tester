'use strict';

// SetChargingProfile payloads. Profile slots (same as the installer app and older dashboard):
//   TxDefaultProfile      id 10, stack 0, W  session limit / car profile
//   TxDefaultProfile      id 20, stack 1, W  solar limit (higher stack level wins while it is set)
//   ChargePointMaxProfile id 1,  stack 0, A  hard maximum for the charger

const SESSION_PROFILE_ID = 10;
const SOLAR_PROFILE_ID   = 20;
const MAX_PROFILE_ID     = 1;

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

function limitPayload(kw, phases = 3) {
  return txProfile(SESSION_PROFILE_ID, 0, {
    chargingProfileKind: 'Relative',
    chargingSchedule: { chargingRateUnit: 'W', chargingSchedulePeriod: [{ startPeriod: 0, limit: Math.round(kw * 1000), numberPhases: phases }] },
  });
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
  SESSION_PROFILE_ID, SOLAR_PROFILE_ID, MAX_PROFILE_ID,
  carProfilePayload, limitPayload, solarPayload, maxCurrentPayload, localMidnightIso,
};
