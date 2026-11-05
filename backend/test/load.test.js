'use strict';

// Site load management: the control rules on their own, then one home end to end with a
// simulated charger (a round every second).

const test = require('node:test');
const assert = require('node:assert/strict');
const { kwAt, worstRise, spareFor, share, step, FLOOR_PROFILE_ID, LIMIT_PROFILE_ID } = require('../ocpp/loadManager');
const { startServer, until } = require('./helpers');
const { SimCharger } = require('../tools/sim-charger');

const MIN = 60_000;
const cfg = { siteLimitKw: 40, fallbackKw: 6, minCushionKw: 2, staleAfterMin: 15 };

test('the chargers\' power is taken at the meter reading\'s own time', () => {
  const cars = [{ at: 0, kw: 3 }, { at: 5 * MIN, kw: 11 }, { at: 10 * MIN, kw: 0 }];
  assert.equal(kwAt(cars, 4 * MIN), 3);
  assert.equal(kwAt(cars, 7 * MIN), 11);
  assert.equal(kwAt(cars, 99 * MIN), 0);
});

test('the cushion is the worst 5-minute rise of the building load, never under the minimum', () => {
  const calm = [{ at: 0, kw: 10 }, { at: 5 * MIN, kw: 11 }];
  assert.equal(worstRise(calm), 1);
  assert.equal(spareFor(cfg, calm, 5 * MIN).cushionKw, 2);
  // A 9 kW jump inside 5 minutes; a drop and a rise spread over 20 minutes do not count
  const spiky = [{ at: 0, kw: 10 }, { at: 4 * MIN, kw: 19 }, { at: 10 * MIN, kw: 8 }, { at: 30 * MIN, kw: 20 }];
  assert.equal(worstRise(spiky), 9);
  const s = spareFor(cfg, spiky, 30 * MIN);
  assert.deepEqual([s.mode, s.cushionKw, s.spareKw], ['active', 9, 40 - 20 - 9]);
});

test('no reading or an old one: the chargers share the fallback', () => {
  assert.deepEqual([spareFor(cfg, []).mode, spareFor(cfg, []).spareKw], ['no reading', 6]);
  const old = spareFor(cfg, [{ at: 0, kw: 5 }], 16 * MIN);
  assert.deepEqual([old.mode, old.spareKw], ['stale', 6]);
  assert.equal(spareFor(cfg, [{ at: 0, kw: 39 }], MIN).spareKw, 0, 'never negative');
});

test('sharing: minimums first, extras paused, the rest spread up to each car\'s maximum', () => {
  const car = (id, minKw = 4.2, maxKw = 22) => ({ id, minKw, maxKw });
  const kw = plan => Object.fromEntries(Object.entries(plan).map(([k, v]) => [k, Math.round(v * 10) / 10]));
  assert.deepEqual(kw(share(10, [car('a'), car('b'), car('c')])), { a: 5, b: 5, c: 0 });
  assert.deepEqual(kw(share(30, [car('a', 4.2, 7.4), car('b')])), { a: 7.4, b: 22 });
  const mixed = share(5.6, [car('one-phase', 1.4, 7.4), car('three-phase', 4.2, 22)]);
  assert.ok(mixed['three-phase'] >= 4.2 && mixed['one-phase'] >= 1.4, 'a 1-phase car does not starve a 3-phase one');
  assert.deepEqual(share(3, [car('a')]), { a: 0 });
});

test('fast down, slow up', () => {
  assert.equal(step(2, 10, 4.2), 2, 'down at once');
  assert.equal(step(20, 10, 4.2), 11, 'up 1 kW a round');
  assert.equal(step(20, 0, 4.2), 4.2, 'from paused straight to the lowest the car can run at');
  assert.equal(step(10.1, 10, 4.2), 10, 'tiny rises wait');
  assert.equal(step(8, null, 4.2), 8, 'first limit as is');
});

test('FusionSolar: meters are listed, the grid meter is read every round, an expired session logs in again', async () => {
  const http = require('http');
  const seen = { logins: 0, kpi: [] };
  let expireNext = true;
  const fake = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      const send = (obj, headers = {}) => { res.writeHead(200, { 'Content-Type': 'application/json', ...headers }); res.end(JSON.stringify(obj)); };
      const ok = data => send({ success: true, failCode: 0, data });
      const path = req.url.replace('/thirdData/', '');
      if (path === 'login') {
        seen.logins++;
        const b = JSON.parse(body);
        if (b.userName !== 'solgrid-nb' || b.systemCode !== 'nb-secret') return send({ success: false, failCode: 20001 });
        return send({ success: true, failCode: 0, data: null }, { 'Set-Cookie': `XSRF-TOKEN=tok${seen.logins}; Path=/` });
      }
      if (req.headers['xsrf-token'] !== `tok${seen.logins}`) return send({ success: false, failCode: 305 });
      if (path === 'getStationList') return ok([{ stationCode: 'NE=1', stationName: 'Taman Melati 12' }]);
      if (path === 'getDevList') {
        return ok([{ id: 1000000001, devName: 'Meter-1', devTypeId: 17, stationCode: 'NE=1' }, { id: 1000000002, devName: 'Inverter-1', devTypeId: 38, stationCode: 'NE=1' }]);
      }
      if (path === 'getDevRealKpi') {
        if (expireNext) { expireNext = false; return send({ success: false, failCode: 305 }); }
        seen.kpi.push(JSON.parse(body));
        // Huawei: positive = fed into the grid, so -8000 W is 8 kW imported
        return ok([{ devId: 1000000001, dataItemMap: { active_power: -8000 } }]);
      }
      send({ success: false, failCode: 404 });
    });
  });
  await new Promise(r => fake.listen(0, '127.0.0.1', r));
  const srv = await startServer({
    FUSIONSOLAR_URL: `http://127.0.0.1:${fake.address().port}/thirdData`, FUSIONSOLAR_USER: 'solgrid-nb',
    FUSIONSOLAR_SYSTEM_CODE: 'nb-secret', FUSIONSOLAR_POLL_S: '1',
  });
  try {
    const admin = await srv.login('boss', 'boss-password-123');
    const home = (await srv.api('POST', '/api/homes', { name: 'Fusion home' }, admin)).data;
    const meters = await srv.api('GET', '/api/fusionsolar/meters', undefined, admin);
    assert.equal(meters.status, 200, JSON.stringify(meters.data));
    assert.deepEqual(meters.data, [{ devId: '1000000001', devName: 'Meter-1', devTypeId: 17, stationCode: 'NE=1', stationName: 'Taman Melati 12' }]);

    assert.equal((await srv.api('POST', `/api/homes/${home.id}/load`, { enabled: true, siteLimitKw: 20, fusionMeterId: 'abc' }, admin)).status, 400);
    const on = await srv.api('POST', `/api/homes/${home.id}/load`, { enabled: true, siteLimitKw: 20, fusionMeterId: '1000000001' }, admin);
    assert.equal(on.status, 200, JSON.stringify(on.data));
    await until(async () => (await srv.api('GET', `/api/homes/${home.id}/load`, undefined, admin)).data.status.reading, { timeout: 8000 });
    const st = (await srv.api('GET', `/api/homes/${home.id}/load`, undefined, admin)).data;
    assert.equal(st.status.reading.kw, 8);
    assert.deepEqual([st.status.fusion.raw, st.status.fusion.kw], [-8000, 8]);
    assert.equal(st.fusionSolar.configured, true);
    assert.deepEqual(seen.kpi[0], { devIds: '1000000001', devTypeId: 17 });
    assert.ok(seen.logins >= 2, 'logged in again after the session expired');
  } finally {
    await srv.stop();
    fake.close();
  }
});

test('end to end: floor, fallback, then the share from a meter reading, and off again', async () => {
  const srv = await startServer({ LOAD_CONTROL_S: '1' });
  try {
    const admin = await srv.login('boss', 'boss-password-123');
    const home = (await srv.api('POST', '/api/homes', { name: 'Load home' }, admin)).data;
    const pw = (await srv.api('POST', '/api/chargers', { id: 'L1', homeId: home.id, maxKw: 22 }, admin)).data.password;
    const sim = new SimCharger({ url: srv.ocppUrl, id: 'L1', password: pw, idTag: 'TAG-L' });
    await sim.connect();
    await sim.startSession();
    await sim.meter(500, 7000);

    const maxProfiles = () => sim.received.filter(r => r.action === 'SetChargingProfile'
      && r.payload.csChargingProfiles.chargingProfilePurpose === 'ChargePointMaxProfile');
    const lastLimit = () => maxProfiles().filter(r => r.payload.csChargingProfiles.chargingProfileId === LIMIT_PROFILE_ID).pop()?.payload.csChargingProfiles;
    const amps = p => p.chargingSchedule.chargingSchedulePeriod[0].limit;

    assert.equal((await srv.api('POST', `/api/homes/${home.id}/load`, { enabled: true, siteLimitKw: 0 }, admin)).status, 400);
    const on = await srv.api('POST', `/api/homes/${home.id}/load`, { enabled: true, siteLimitKw: 20, fallbackKw: 6, minCushionKw: 2 }, admin);
    assert.equal(on.status, 200, JSON.stringify(on.data));

    // The floor (no expiry) and, with no reading yet, the fallback as an expiring limit
    await until(() => lastLimit());
    const floor = maxProfiles().find(r => r.payload.csChargingProfiles.chargingProfileId === FLOOR_PROFILE_ID).payload.csChargingProfiles;
    assert.equal(floor.stackLevel, 1);
    assert.equal(floor.chargingSchedule.duration, undefined);
    assert.equal(amps(floor), 8.7);                       // 6 kW, 3-phase
    assert.equal(lastLimit().stackLevel, 2);
    assert.equal(lastLimit().chargingSchedule.duration, 3);
    assert.equal(amps(lastLimit()), 8.7);
    assert.equal((await srv.api('GET', `/api/homes/${home.id}/load`, undefined, admin)).data.status.mode, 'no reading');

    // Meter 15 kW in total, a minute ago: the building is 15 - 7 (the car) = 8; 20 - 8 - 2 = 10 kW spare.
    // The rise from 6 kW comes 1 kW a round
    const r = await srv.api('POST', `/api/homes/${home.id}/load/reading`, { kw: 15, minutesAgo: 1 }, admin);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.status.buildingKw, 8);
    assert.equal(r.data.status.spareKw, 10);
    await until(() => amps(lastLimit()) === 14.5, { timeout: 10_000 });   // 10 kW, 3-phase

    // The building jumps by 7 kW: down at once, and the cushion grows to that jump
    const jump = await srv.api('POST', `/api/homes/${home.id}/load/reading`, { kw: 22, minutesAgo: 0 }, admin);
    assert.equal(jump.status, 200);
    // A reading acts at most every 5 s; the next round (here every second) takes it otherwise
    const loadStatus = async () => (await srv.api('GET', `/api/homes/${home.id}/load`, undefined, admin)).data.status;
    await until(async () => (await loadStatus()).cushionKw === 7);
    assert.equal((await loadStatus()).spareKw, 0);       // 20 - 15 - 7
    await until(() => amps(lastLimit()) === 0);   // paused

    // A burst of readings for the same moment replaces one reading, it does not pile up
    for (let i = 0; i < 50; i++) await srv.api('POST', `/api/homes/${home.id}/load/reading`, { kw: 22 + i / 100, minutesAgo: 0 }, admin);
    const after = await loadStatus();
    assert.equal(Math.round(after.reading.kw), 22);

    // Viewers see it, cannot change it
    await srv.api('POST', '/api/users', { username: 'loadview', role: 'viewer', password: 'loadview-password' }, admin);
    const viewer = await srv.login('loadview', 'loadview-password');
    assert.equal((await srv.api('GET', `/api/homes/${home.id}/load`, undefined, viewer)).status, 200);
    assert.equal((await srv.api('POST', `/api/homes/${home.id}/load/reading`, { kw: 1 }, viewer)).status, 403);

    // A gateway pushes readings with a meter key: watts and the meter's own time
    const other = (await srv.api('POST', '/api/homes', { name: 'Other load home' }, admin)).data;
    const made = await srv.api('POST', `/api/homes/${home.id}/load/keys`, {}, admin);
    assert.equal(made.status, 201, JSON.stringify(made.data));
    const key = made.data.key;
    const at = new Date(Date.now() - 5 * 60_000).toISOString();
    const pushed = await srv.api('POST', `/api/homes/${home.id}/load/reading`, { watts: 9000, at }, key);
    assert.equal(pushed.status, 200, JSON.stringify(pushed.data));
    assert.deepEqual(Object.keys(pushed.data).sort(), ['at', 'mode', 'ok'], 'nothing about the chargers');
    assert.equal(pushed.data.at, at);
    // Unix seconds work too; a reading from the future or over an hour old does not
    assert.equal((await srv.api('POST', `/api/homes/${home.id}/load/reading`, { kw: 9, at: Math.floor(Date.now() / 1000) }, key)).status, 200);
    assert.equal((await srv.api('POST', `/api/homes/${home.id}/load/reading`, { kw: 9, at: new Date(Date.now() + 10 * 60_000).toISOString() }, key)).status, 400);
    assert.equal((await srv.api('POST', `/api/homes/${home.id}/load/reading`, { kw: 9, minutesAgo: 90 }, key)).status, 400);
    // Only that: no other home, no reading back, no charger control, no live updates
    assert.equal((await srv.api('POST', `/api/homes/${other.id}/load/reading`, { kw: 1 }, key)).status, 404);
    for (const url of ['/api/homes', `/api/homes/${home.id}/load`, '/api/sites', '/api/fleet', '/api/chargers/L1']) {
      assert.equal((await srv.api('GET', url, undefined, key)).status, 403, url);
    }
    assert.equal((await srv.api('POST', '/api/chargers/L1/commands', { action: 'Reset', payload: { type: 'Soft' } }, key)).status, 403);
    const { io } = require('socket.io-client');
    const live = io(srv.base, { auth: { token: key }, transports: ['websocket'], reconnection: false });
    const refused = await new Promise(resolve => { live.on('connect_error', e => resolve(e.message)); live.on('connect', () => resolve('connected')); });
    live.close();
    assert.match(refused, /meter key/);
    // Listed for the home, then revoked
    const keys = (await srv.api('GET', `/api/homes/${home.id}/load/keys`, undefined, admin)).data;
    assert.deepEqual(keys.map(k => k.id), [made.data.id]);
    assert.equal(keys[0].key, undefined, 'the key itself is shown once only');
    assert.equal((await srv.api('DELETE', `/api/homes/${home.id}/load/keys/${made.data.id}`, undefined, admin)).status, 200);
    assert.equal((await srv.api('POST', `/api/homes/${home.id}/load/reading`, { kw: 9 }, key)).status, 401);

    // Off: both profiles are removed
    await srv.api('POST', `/api/homes/${home.id}/load`, { enabled: false }, admin);
    await until(() => sim.received.filter(x => x.action === 'ClearChargingProfile').map(x => x.payload.id).sort().join() === `${FLOOR_PROFILE_ID},${LIMIT_PROFILE_ID}`);
    sim.close();
  } finally {
    await srv.stop();
  }
});
