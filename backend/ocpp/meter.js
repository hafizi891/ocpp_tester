'use strict';
// One MeterValues sample set, kept whole for the technician's live meter (ocpp.meter): every
// phase, not only the totals the hub uses.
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

function powerKw(samples) {
  const powers = samples.filter(s => s.measurand === 'Power.Active.Import');
  const total = powers.find(s => !s.phase);
  const asKw = s => Number(s.value) / (String(s.unit).toLowerCase() === 'kw' ? 1 : 1000);
  if (total) return asKw(total);
  const phases = ['L1', 'L2', 'L3'].map(p => powers.find(s => s.phase === p || s.phase === `${p}-N`)).filter(Boolean);
  if (phases.length) return phases.reduce((sum, s) => sum + asKw(s), 0);
  const currents = samples.filter(s => s.measurand === 'Current.Import');
  const voltage = samples.find(s => s.measurand === 'Voltage');
  if (!currents.length || !voltage) return null;
  const aggregate = currents.find(s => !s.phase);
  const amps = aggregate ? Number(aggregate.value) : currents.reduce((sum, s) => sum + Number(s.value), 0);
  return amps * Number(voltage.value) / 1000;
}

module.exports = { meterReading, powerKw };
