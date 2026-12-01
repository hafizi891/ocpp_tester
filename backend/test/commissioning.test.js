'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, until } = require('./helpers');
const { SimCharger } = require('../tools/sim-charger');
const { loadCheck } = require('../ocpp/commissioning');

test('commissioning: every OCPP command is sent and judged, the test profile is cleared again', async () => {
  const srv = await startServer({ LOAD_CONTROL_S: '1' });
  try {
    const admin = await srv.login('boss', 'boss-password-123');
    const home = (await srv.api('POST', '/api/homes', { name: 'Commissioning home' }, admin)).data;
    const pw = (await srv.api('POST', '/api/chargers', { id: 'COM1', homeId: home.id, maxKw: 22 }, admin)).data.password;
    const offline = await srv.api('POST', '/api/chargers/COM1/commissioning', {}, admin);
    assert.equal(offline.status, 200);
    assert.match(offline.data.error, /offline/);

    const sim = new SimCharger({ url: srv.ocppUrl, id: 'COM1', password: pw, idTag: 'TAG-C' });
    sim.answers.GetLocalListVersion = () => ({ listVersion: 3 });
    sim.answers.DataTransfer = () => ({ status: 'UnknownVendorId' });
    sim.answers.TriggerMessage = p => { setTimeout(() => { if (p.requestedMessage === 'Heartbeat') sim.call('Heartbeat', {}); else if (p.requestedMessage === 'MeterValues') sim.meter(0, 0); else sim.status(1, 'Available'); }, 50); return { status: 'Accepted' }; };
    await sim.connect();
    const r = await srv.api('POST', '/api/chargers/COM1/commissioning', {}, admin);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.error, null);
    assert.deepEqual(r.data.steps.map(s => s.action), ['GetConfiguration', 'ChangeConfiguration', 'TriggerMessage', 'TriggerMessage', 'TriggerMessage',
      'GetLocalListVersion', 'SetChargingProfile', 'GetCompositeSchedule', 'ClearChargingProfile', 'DataTransfer']);
    assert.ok(r.data.steps.every(s => s.verdict === 'pass'), JSON.stringify(r.data.steps.filter(s => s.verdict !== 'pass')));
    assert.ok(r.data.inbound.every(m => m.verdict === 'pass'), JSON.stringify(r.data.inbound));
    assert.equal(r.data.summary.fail, 0);
    const set = sim.received.find(x => x.action === 'SetChargingProfile' && x.payload.csChargingProfiles.chargingProfileId === 99);
    assert.equal(set.payload.csChargingProfiles.chargingSchedule.chargingSchedulePeriod[0].limit, 31);   // 22 kW on 3 phases
    assert.ok(sim.received.some(x => x.action === 'ClearChargingProfile' && x.payload.id === 99));

    // A charger that cannot take a limit fails that step and the summary says so
    sim.answers.SetChargingProfile = () => ({ status: 'NotSupported' });
    const r2 = await srv.api('POST', '/api/chargers/COM1/commissioning', {}, admin);
    assert.equal(r2.data.steps.find(s => s.action === 'SetChargingProfile').verdict, 'fail');
    assert.equal(r2.data.summary.fail, 1);

    sim.answers.SetChargingProfile = () => ({ status: 'Accepted' });

    // Step 2 over the live controller
    await sim.startSession();
    await sim.meter(0, 7000);
    await srv.api('POST', `/api/homes/${home.id}/load`, { enabled: true, siteLimitKw: 20, fallbackKw: 6, minCushionKw: 2 }, admin);
    await srv.api('POST', `/api/homes/${home.id}/load/reading`, { kw: 14 }, admin);
    await until(async () => (await srv.api('GET', `/api/homes/${home.id}/load/check`, undefined, admin)).data.checks.find(c => c.id === 'limit:COM1')?.verdict === 'pass', { timeout: 15000 }).catch(async () => console.log(JSON.stringify((await srv.api('GET', `/api/homes/${home.id}/load`, undefined, admin)).data.status)));
    const c = (await srv.api('GET', `/api/homes/${home.id}/load/check`, undefined, admin)).data;
    const by = Object.fromEntries(c.checks.map(x => [x.id, x]));
    const show = () => JSON.stringify(c.checks.filter(x => x.verdict !== 'pass'));
    assert.equal(by.enabled.verdict, 'pass', show());
    assert.equal(by.meter.verdict, 'fail', show());            // no station linked in this test
    assert.equal(by.reading.verdict, 'pass', show());
    assert.equal(by.building.verdict, 'pass', show());
    assert.equal(c.values.buildingKw, 7);               // 14 kW meter - 7 kW car
    assert.equal(by['online:COM1'].verdict, 'pass', show());
    assert.equal(by['power:COM1'].verdict, 'pass', show());
    assert.equal(by['limit:COM1'].verdict, 'pass', show());
    assert.equal(c.chargers[0].nowKw, 7);
    assert.ok(c.chargers[0].limitKw > 0);
    assert.equal(by.predictive.verdict, 'pass', show());
  } finally { await srv.stop(); }
});

test('loadCheck: off, unlinked and silent is a clear list of fails', () => {
  const out = loadCheck({
    home: { id: 1, stationCode: null },
    load: { config: { enabled: false, siteLimitKw: 0, staleAfterMin: 15, chargerStaleAfterS: 120, chargerPhaseMap: {} }, status: { mode: 'off', alerts: [] } },
    chargers: [{ id: 'X', connectionState: 'disconnected', lastSeen: null, phases: 3, maxKw: 22 }],
    feed: { configured: false },
  });
  assert.equal(out.summary.pass, 1);   // only "no warnings"
  assert.ok(out.checks.filter(c => c.verdict === 'fail').map(c => c.id).includes('online:X'));
  assert.equal(out.values.readingKw, null);
});
