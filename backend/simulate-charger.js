/**
 * OCPP 1.6J charger simulator, for testing without a real car or charger.
 *
 *   node simulate-charger.js <charger-id> <password> [ocpp-url]
 *
 *   node simulate-charger.js SIM001 'the-password-shown-once'
 *   node simulate-charger.js SIM001 'pw' wss://cpms.example.com/ocpp
 *
 * The URL defaults to $OCPP_URL or ws://localhost:3001/ocpp.
 * Keys while running: s start a session, e end it, m send meter values, q quit.
 */
'use strict';

const { SimCharger } = require('./tools/sim-charger');

const [id, password, url = process.env.OCPP_URL || 'ws://localhost:3001/ocpp'] = process.argv.slice(2);
if (!id || password === undefined) {
  console.log('Usage: node simulate-charger.js <charger-id> <password> [ocpp-url]');
  process.exit(1);
}

const sim = new SimCharger({ url, id, password });
sim.autoStart = true;   // RemoteStart/Stop from the server start and stop a session
sim.on('call', ({ action, payload }) => console.log(`<- ${action}`, JSON.stringify(payload)));
sim.on('close', (code, reason) => { console.log(`Disconnected (${code} ${reason})`); process.exit(0); });

let meterTimer = null;
const run = (label, fn) => fn().then(r => console.log(`${label}:`, JSON.stringify(r))).catch(err => console.error(`${label} failed:`, err.message));

sim.connect()
  .then(() => {
    console.log(`Connected as ${id} to ${url}. Keys: s start, e end, m meter, q quit`);
    meterTimer = setInterval(() => sim.transactionId && sim.meter().catch(() => {}), 15_000);
  })
  .catch(err => { console.error(`Could not connect: ${err.message}`); process.exit(1); });

process.stdin.setRawMode?.(true);
process.stdin.resume();
process.stdin.setEncoding('utf8');
process.stdin.on('data', key => {
  if (key === 'q' || key === '\u0003') { clearInterval(meterTimer); sim.close().then(() => process.exit(0)); }
  if (key === 's') run('StartTransaction', () => sim.startSession());
  if (key === 'e') run('StopTransaction', () => sim.stopSession());
  if (key === 'm') run('MeterValues', () => sim.meter());
});
