'use strict';
// One MeterValues sample set, kept whole for the technician's live meter (ocpp.meter): every
// phase, not only the totals the hub uses. Same shape as the Pi's ocpp_proxy.meter_reading, so
// the app shows either one.
//   { at, phases: { L1: { voltage, current, power_kw }, ... }, total: { power_kw, energy_kwh, ... } }

// What each OCPP measurand is called in a reading, with the unit it is shown in
const MEASURANDS = {
  'Voltage': 'voltage',
  'Current.Import': 'current',
  'Current.Offered': 'current_offered',
  'Power.Active.Import': 'power_kw',
  'Energy.Active.Import.Register': 'energy_kwh',
  'Temperature': 'temperature_c',
  'SoC': 'soc_pct',
  'Frequency': 'frequency_hz',
  'Power.Factor': 'power_factor',
};

const round3 = v => Math.round(v * 1000) / 1000;

function meterReading(samples, at) {
  const phases = {};
  const total = {};
  for (const s of samples || []) {
    const key = MEASURANDS[s.measurand || 'Energy.Active.Import.Register'];
    let value = Number(s.value);
    if (!key || s.value === '' || s.value == null || !Number.isFinite(value)) continue;
    const unit = String(s.unit || '').toLowerCase();
    if ((key === 'power_kw' || key === 'energy_kwh') && unit !== 'kw' && unit !== 'kwh') value /= 1000;
    if (key === 'temperature_c' && unit === 'fahrenheit') value = (value - 32) * 5 / 9;
    // 'L1-N' counts as L1; line-to-line values (L1-L2) are left out
    const m = /^(L[123])(-N)?$/.exec(String(s.phase || ''));
    if (m) (phases[m[1]] ||= {})[key] = round3(value);
    else if (!s.phase) total[key] = round3(value);
  }
  const sorted = Object.fromEntries(Object.keys(phases).sort().map(k => [k, phases[k]]));
  return { at, phases: sorted, total };
}

module.exports = { meterReading };
