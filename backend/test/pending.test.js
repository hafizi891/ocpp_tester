'use strict';

// New chargers: an unknown ID is held (BootNotification Pending) until staff approve it into a
// home; it keeps the password it already uses.

const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, until } = require('./helpers');
const { SimCharger } = require('../tools/sim-charger');

let srv, admin, home;

test.before(async () => {
  srv = await startServer();
  admin = await srv.login('boss', 'boss-password-123');
  home = (await srv.api('POST', '/api/homes', { name: 'New charger home' }, admin)).data;
});
test.after(() => srv.stop());

const held = async (id, password) => {
  const sim = new SimCharger({ url: srv.ocppUrl, id, password });
  await sim.connect({ boot: false });
  const boot = await sim.call('BootNotification', { chargePointVendor: 'Acme', chargePointModel: 'AC-7', chargePointSerialNumber: `SN-${id}` });
  return { sim, boot };
};
const waiting = async () => (await srv.api('GET', '/api/pending-chargers', undefined, admin)).data;

test('an unknown charger waits on hold, then is approved with the password it already uses', async () => {
  const { sim, boot } = await held('NEW1', 'installer-set-pw');
  assert.equal(boot.status, 'Pending');
  // On hold it cannot charge
  await assert.rejects(sim.call('StartTransaction', { connectorId: 1, idTag: 'X', meterStart: 0, timestamp: new Date().toISOString() }));
  const row = (await waiting()).find(p => p.id === 'NEW1');
  assert.deepEqual([row.vendor, row.model, row.serialNumber, row.hasPassword, row.passwordConflict, row.connected], ['Acme', 'AC-7', 'SN-NEW1', true, false, true]);

  const closed = new Promise(r => sim.once('close', r));
  const ok = await srv.api('POST', '/api/pending-chargers/NEW1/approve', { homeId: home.id, name: 'Garage' }, admin);
  assert.equal(ok.status, 201, JSON.stringify(ok.data));
  assert.equal(ok.data.homeId, home.id);
  await closed;   // told to connect again

  // Reconnects with the same password and is a normal charger now
  const again = new SimCharger({ url: srv.ocppUrl, id: 'NEW1', password: 'installer-set-pw' });
  await again.connect();
  await until(async () => (await srv.api('GET', '/api/chargers/NEW1', undefined, admin)).data.connectionState === 'connected');
  assert.ok(!(await waiting()).some(p => p.id === 'NEW1'));
  // ...and only with that password
  assert.equal(await new SimCharger({ url: srv.ocppUrl, id: 'NEW1', password: 'someone-else' }).connect({ boot: false }).then(() => 200, e => e.status), 401);
  await again.close();
});

test('a malformed %-escape in the charger ID is refused and does not stop the server', async () => {
  const WebSocket = require('ws');
  const tryPath = path => new Promise(resolve => {
    const ws = new WebSocket(`${srv.ocppUrl}/${path}`, ['ocpp1.6'], { headers: { Authorization: `Basic ${Buffer.from('x:y').toString('base64')}` } });
    ws.on('open', () => { ws.close(); resolve(200); });
    ws.on('unexpected-response', (req, res) => resolve(res.statusCode));
    ws.on('error', () => resolve(0));
  });
  for (const bad of ['%FF', '%C3%28', '%E0%A4%A']) assert.equal(await tryPath(bad), 404, bad);
  assert.equal((await fetch(`${srv.base}/api/health`)).status, 200, 'server still up');
});

test('no password: cannot be approved until the charger has one; a second password is flagged', async () => {
  const { sim } = await held('NOPW');
  const r = await srv.api('POST', '/api/pending-chargers/NOPW/approve', { homeId: home.id }, admin);
  assert.equal(r.status, 409);
  assert.match(r.data.error, /no password/);
  await sim.close();

  // The first password is kept. Another password, or none, is refused and flags the ID, which
  // then cannot be approved: someone else may be using it
  const first = await held('TWOPW', 'first-password');
  await first.sim.close();
  const connect = password => new SimCharger({ url: srv.ocppUrl, id: 'TWOPW', password }).connect({ boot: false }).then(s => s.close().then(() => 200), e => e.status);
  assert.equal(await connect('other-password'), 404);
  assert.equal(await connect(undefined), 404);
  assert.equal((await waiting()).find(p => p.id === 'TWOPW').passwordConflict, true);
  assert.equal(await connect('first-password'), 200, 'the first password still gets in');
  const r2 = await srv.api('POST', '/api/pending-chargers/TWOPW/approve', { homeId: home.id }, admin);
  assert.equal(r2.status, 409);
  assert.match(r2.data.error, /different passwords/);
});

test('a charger added by hand clears its waiting entry, so an old password cannot be approved later', async () => {
  const { sim } = await held('LATE1', 'someone-elses-pw');
  await sim.close();
  const made = await srv.api('POST', '/api/chargers', { id: 'LATE1', homeId: home.id }, admin);
  assert.equal(made.status, 201);
  assert.ok(!(await waiting()).some(p => p.id === 'LATE1'));
  assert.equal((await srv.api('DELETE', '/api/chargers/LATE1', undefined, admin)).status, 200);
  assert.equal((await srv.api('POST', '/api/pending-chargers/LATE1/approve', { homeId: home.id }, admin)).status, 404);
});

test('safety maximum: every boot and every Max kW change sends it in amps; a manual maximum cannot exceed it', async () => {
  const made = await srv.api('POST', '/api/chargers', { id: 'SAFE1', homeId: home.id, maxKw: 7.4, phases: 1 }, admin);
  assert.equal(made.status, 201, JSON.stringify(made.data));
  const sim = new SimCharger({ url: srv.ocppUrl, id: 'SAFE1', password: made.data.password });
  const maxSent = async () => {
    for (;;) {
      const p = await sim.waitFor('SetChargingProfile');
      if (p.csChargingProfiles.chargingProfilePurpose === 'ChargePointMaxProfile') return p;
    }
  };
  await sim.connect();
  let p = await maxSent();
  assert.deepEqual([p.connectorId, p.csChargingProfiles.chargingProfileId, p.csChargingProfiles.stackLevel], [0, 1, 0]);
  assert.deepEqual(p.csChargingProfiles.chargingSchedule.chargingSchedulePeriod[0], { startPeriod: 0, limit: 32.2, numberPhases: 1 });

  assert.equal((await srv.api('PATCH', '/api/chargers/SAFE1', { maxKw: 11, phases: 3 }, admin)).status, 200);
  p = await maxSent();
  assert.deepEqual(p.csChargingProfiles.chargingSchedule.chargingSchedulePeriod[0], { startPeriod: 0, limit: 15.9, numberPhases: 3 });
  assert.equal((await srv.api('PATCH', '/api/chargers/SAFE1', { phases: 2 }, admin)).status, 400);

  const cmd = body => srv.api('POST', `/api/sites/${home.code}/commands`, { charge_point: 'SAFE1', ...body }, admin);
  const over = await cmd({ cmd: 'ocpp.set_max_current', amps: 32, phases: 3 });
  assert.equal(over.data.ok, false);
  assert.match(over.data.msg, /at most 11 kW/);
  assert.equal((await cmd({ cmd: 'ocpp.set_max_current', amps: 10, phases: 3 })).data.ok, true);
  // The charger's own phases count, not the caller's: phases 1 cannot slip a high current past the check
  const onePhase = await cmd({ cmd: 'ocpp.set_max_current', amps: 47, phases: 1 });
  assert.equal(onePhase.data.ok, false);
  assert.match(onePhase.data.msg, /3-phase/);
  // Clearing the maximum puts the safety maximum straight back
  sim.received.length = 0;
  assert.equal((await cmd({ cmd: 'ocpp.clear_limit', which: 'max' })).data.ok, true);
  p = await maxSent();
  assert.deepEqual(p.csChargingProfiles.chargingSchedule.chargingSchedulePeriod[0], { startPeriod: 0, limit: 15.9, numberPhases: 3 });
  await sim.close();
});

test('a rejected ID stays refused; only staff who manage chargers see or decide', async () => {
  const { sim } = await held('BAD1', 'whatever-pw');
  await srv.api('POST', '/api/users', { username: 'pview', role: 'viewer', password: 'pview-password' }, admin);
  const viewer = await srv.login('pview', 'pview-password');
  assert.equal((await srv.api('GET', '/api/pending-chargers', undefined, viewer)).status, 403);
  assert.equal((await srv.api('POST', '/api/pending-chargers/BAD1/reject', {}, viewer)).status, 403);

  const closed = new Promise(r => sim.once('close', r));
  assert.equal((await srv.api('POST', '/api/pending-chargers/BAD1/reject', {}, admin)).status, 200);
  await closed;
  assert.equal(await new SimCharger({ url: srv.ocppUrl, id: 'BAD1', password: 'whatever-pw' }).connect({ boot: false }).then(() => 200, e => e.status), 404);
  assert.ok(!(await waiting()).some(p => p.id === 'BAD1'));
  assert.equal((await srv.api('POST', '/api/pending-chargers/BAD1/approve', { homeId: home.id }, admin)).status, 404);
});
