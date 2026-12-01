'use strict';
// Draws docs/images/limit-follow-2026-11-13.svg: the limits SolGrid sent (from ocpp_commands on the
// server) and the car's current (from the test report; the MeterValues of that day were pruned).
const fs = require('node:fs');
const path = require('node:path');

const t = s => { const [h, m, sec] = s.split(':').map(Number); return h * 3600 + m * 60 + sec; };
// SetChargingProfile id 31, accepted, 13 Nov 2026 UTC. Repeats of the same limit are dropped.
const limits = [['08:15:22.451', 11.6], ['08:16:22.450', 13], ['08:16:32.876', 6.7], ['08:17:20.210', 8.1],
  ['08:17:52.452', 9.5], ['08:18:52.451', 10.9], ['08:19:52.453', 12.3], ['08:20:23.025', 12.8]].map(([s, a]) => [t(s), a]);
// Car current per phase, TEST_REPORT_2026-11-13.md lines 17, 62, 70-72
const car = [['08:16:30', 13], ['08:16:38', 5.75], ['08:17:28', 7.5], ['08:17:58', 8.4], ['08:18:58', 9.4]].map(([s, a]) => [t(s), a]);

const X0 = t('08:16:00'), X1 = t('08:20:40'), Y1 = 15;
const W = 860, H = 440, L = 56, R = 150, T = 64, B = 56;
const x = s => L + (s - X0) / (X1 - X0) * (W - L - R);
const y = a => T + (1 - a / Y1) * (H - T - B);
const BLUE = '#257de0', ORANGE = '#f47230', INK = '#191919', INK2 = '#666666', GRID = '#e7e7e7';

const out = [];
out.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" font-family="Segoe UI, Arial, sans-serif" role="img" aria-label="Limit sent by SolGrid and the current the car drew, 13 November 2026">`);
out.push(`<rect width="${W}" height="${H}" fill="#ffffff"/>`);
out.push(`<text x="${L}" y="26" font-size="17" font-weight="600" fill="${INK}">The car stays under every limit SolGrid sends</text>`);
out.push(`<text x="${L}" y="46" font-size="12.5" fill="${INK2}">Current per phase (A), 13 Nov 2026, times in UTC (add 8 h for Malaysia time)</text>`);

for (let a = 0; a <= Y1; a += 5) {
  out.push(`<line x1="${L}" x2="${W - R}" y1="${y(a)}" y2="${y(a)}" stroke="${GRID}" stroke-width="1"/>`);
  out.push(`<text x="${L - 8}" y="${y(a) + 4}" font-size="12" fill="${INK2}" text-anchor="end">${a} A</text>`);
}
for (let s = X0; s <= X1; s += 60) {
  const m = Math.floor(s / 60) % 60, h = Math.floor(s / 3600);
  out.push(`<text x="${x(s)}" y="${H - B + 20}" font-size="12" fill="${INK2}" text-anchor="middle">${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}</text>`);
}
// 6 A: below this a car cannot charge
out.push(`<line x1="${L}" x2="${W - R}" y1="${y(6)}" y2="${y(6)}" stroke="${INK2}" stroke-width="1" stroke-dasharray="4 4"/>`);
out.push(`<text x="${W - R - 4}" y="${y(6) + 15}" font-size="11.5" fill="${INK2}" text-anchor="end">6 A minimum to charge</text>`);

// the cut
const cut = t('08:16:32.860');
out.push(`<line x1="${x(cut)}" x2="${x(cut)}" y1="${T - 6}" y2="${H - B}" stroke="${INK2}" stroke-width="1"/>`);
out.push(`<text x="${x(cut) + 6}" y="${T + 4}" font-size="12" fill="${INK}">House load jumps 9 kW: limit cut to 6.7 A in 0.02 s</text>`);
out.push(`<text x="${x(cut) + 6}" y="${T + 20}" font-size="12" fill="${INK}">Car down from 13 A to 5.8 A in under 6 s</text>`);

// limit as a step line
let d = `M${x(X0)},${y(limits[0][1])}`;
let prev = limits[0][1];
for (const [s, a] of limits.slice(1)) { d += ` L${x(s)},${y(prev)} L${x(s)},${y(a)}`; prev = a; }
d += ` L${x(X1)},${y(prev)}`;
out.push(`<path d="${d}" fill="none" stroke="${BLUE}" stroke-width="2" stroke-linejoin="round"/>`);

// car: line between readings, markers with a surface ring
out.push(`<polyline points="${car.map(([s, a]) => `${x(s)},${y(a)}`).join(' ')}" fill="none" stroke="${ORANGE}" stroke-width="2" stroke-dasharray="1 0"/>`);
for (const [s, a] of car) out.push(`<circle cx="${x(s)}" cy="${y(a)}" r="5" fill="${ORANGE}" stroke="#ffffff" stroke-width="2"/>`);

// direct labels at the right edge
out.push(`<text x="${x(X1) + 10}" y="${y(prev) + 4}" font-size="12.5" fill="${INK}"><tspan fill="${BLUE}">━</tspan> Limit sent</text>`);
const last = car[car.length - 1];
out.push(`<text x="${x(last[0]) + 10}" y="${y(last[1]) + 18}" font-size="12.5" fill="${INK}"><tspan fill="${ORANGE}">●</tspan> Car draws</text>`);
out.push(`<text x="${x(t('08:17:40'))}" y="${y(2.5)}" font-size="12" fill="${INK2}">Power comes back one step (1.4 A) per round; the car follows about 1 A under</text>`);

out.push(`<text x="${L}" y="${H - 10}" font-size="11" fill="${INK2}">Limits: every SetChargingProfile on the server, all accepted in 0.4 to 1.0 s. Car: readings in TEST_REPORT_2026-11-13.md (the day's meter data has been pruned).</text>`);
out.push('</svg>');

const file = path.join(__dirname, '..', '..', 'docs', 'images', 'limit-follow-2026-11-13.svg');
fs.writeFileSync(file, out.join('\n') + '\n');
// every car reading after the cut sits at or under the limit in force
const limitAt = s => limits.filter(([ls]) => ls <= s).pop()[1];
for (const [s, a] of car) if (a > limitAt(s)) throw new Error(`car above limit at ${s}`);
console.log('wrote', file);
