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

test('api_solar: a home is linked to its station, its smart meter is read, the sign is learned from the counters', async () => {
  const http = require('http');
  let token = null, logins = 0;
  // Station NE=111: one meter. Its power is reported with export positive, the opposite of api_solar's
  // documented sign, so SolGrid must learn that from the counters. Station NE=222: two meters.
  const meter = { dev_id: '9001', station_code: 'NE=111', dev_name: 'Meter-1', active_power_w: -8000, import_kwh_total: 100, export_kwh_total: 50 };
  let t = Date.now() - 120_000;
  const fake = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      const json = (status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
      const url = new URL(req.url, 'http://x');
      if (url.pathname === '/login') {
        const b = JSON.parse(body);
        if (b.email !== 'solgrid@company.test' || b.password !== 'svc-secret') return json(401, {});
        token = `jwt-${++logins}`;
        return json(200, { token });
      }
      if (req.headers.authorization !== `Bearer ${token}`) return json(401, {});
      if (url.pathname === '/stations') {
        return json(200, { data: [{ station_code: 'NE=111', station_name: 'Taman Melati 12', schema_name: 'fusionsolar', station_address: 'Jalan 1' }] });
      }
      if (url.pathname === '/meters/latest') {
        const codes = url.searchParams.get('station_code').split(',');
        // Every request is a new reading: 8 kW drawn from the grid, so the import counter rises
        t = Date.now() - 30_000;   // a fresh reading, half a minute behind like the real sync
        meter.import_kwh_total += 0.13;
        const rows = [];
        if (codes.includes('NE=111')) rows.push({ ...meter, collect_time: new Date(t).toISOString(), age_seconds: 60, stale: false });
        if (codes.includes('NE=222')) {
          rows.push({ dev_id: '9101', station_code: 'NE=222', dev_name: 'Grid', active_power_w: 3000, import_kwh_total: 1, export_kwh_total: 0, collect_time: new Date(t).toISOString(), age_seconds: 60, stale: false });
          rows.push({ dev_id: '9102', station_code: 'NE=222', dev_name: 'PV', active_power_w: -2000, import_kwh_total: 0, export_kwh_total: 1, collect_time: new Date(t).toISOString(), age_seconds: 60, stale: false });
        }
        return json(200, { data: rows });
      }
      json(404, {});
    });
  });
  await new Promise(r => fake.listen(0, '127.0.0.1', r));
  const srv = await startServer({
    API_SOLAR_URL: `http://127.0.0.1:${fake.address().port}/`, API_SOLAR_EMAIL: 'solgrid@company.test',
    API_SOLAR_PASSWORD: 'svc-secret', API_SOLAR_POLL_S: '1',
  });
  try {
    const admin = await srv.login('boss', 'boss-password-123');
    // A home made from a station; the station list then shows it as linked
    const list = await srv.api('GET', '/api/api-solar/stations?search=Melati', undefined, admin);
    assert.equal(list.status, 200, JSON.stringify(list.data));
    assert.equal(list.data[0].homeId, null);
    const home = (await srv.api('POST', '/api/homes', { name: list.data[0].name, address: list.data[0].address, stationCode: 'NE=111' }, admin)).data;
    assert.equal(home.stationCode, 'NE=111');
    assert.equal((await srv.api('GET', '/api/api-solar/stations?search=Melati', undefined, admin)).data[0].homeId, home.id);
    // One station, one home
    assert.equal((await srv.api('POST', '/api/homes', { name: 'Copy', stationCode: 'NE=111' }, admin)).status, 409);
    assert.equal((await srv.api('POST', '/api/homes', { name: 'Bad', stationCode: 'bad code!' }, admin)).status, 400);

    const status = async id => (await srv.api('GET', `/api/homes/${id}/load`, undefined, admin)).data.status;
    // Read and shown while the site limit is still off. Huawei default: positive is export, so
    // -8000 W is 8 kW drawn from the grid
    await until(async () => (await status(home.id)).reading?.kw === 8, { timeout: 10_000 });
    let st = await status(home.id);
    assert.equal(st.mode, 'off');
    assert.equal(st.feed.devId, '9001');
    assert.equal(st.feed.raw, -8000);
    assert.equal(st.feed.exportPositive, true);
    // The meter setting can be saved before any site limit is set
    assert.equal((await srv.api('POST', `/api/homes/${home.id}/load`, { meterExportPositive: true }, admin)).status, 200);
    assert.equal((await srv.api('POST', `/api/homes/${home.id}/load`, { enabled: true, siteLimitKw: 20 }, admin)).status, 200);
    // A meter that counts import as positive: the same raw value is now export
    assert.equal((await srv.api('POST', `/api/homes/${home.id}/load`, { meterExportPositive: false }, admin)).status, 200);
    await until(async () => (await status(home.id)).feed?.kw === -8, { timeout: 10_000 });
    st = await status(home.id);
    assert.equal(st.feed.exportPositive, false);

    // Two meters: pick the grid meter first
    const two = (await srv.api('POST', '/api/homes', { name: 'Two meters', stationCode: 'NE=222' }, admin)).data;
    await srv.api('POST', `/api/homes/${two.id}/load`, { enabled: true, siteLimitKw: 20 }, admin);
    await until(async () => /2 meters/.test((await status(two.id)).feed?.error || ''), { timeout: 8000 });
    assert.deepEqual((await status(two.id)).feed.meters.map(m => m.devId), ['9101', '9102']);
    assert.equal((await srv.api('POST', `/api/homes/${two.id}/load`, { apiSolarMeter: '9101' }, admin)).status, 200);
    await until(async () => (await status(two.id)).feed?.devId === '9101' && !(await status(two.id)).feed.error, { timeout: 8000 });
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
    await sim.meter(500, 7000, new Date(Date.now() - 65_000).toISOString());
    await sim.meter(0, 7000);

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
    assert.equal(amps(floor), 8.6);                       // rounded down to stay within 6 kW
    assert.equal(lastLimit().stackLevel, 2);
    assert.equal(lastLimit().chargingSchedule.duration, 3);
    assert.equal(amps(lastLimit()), 8.6);
    assert.equal((await srv.api('GET', `/api/homes/${home.id}/load`, undefined, admin)).data.status.mode, 'no reading');

    // Meter 15 kW in total, a minute ago: the building is 15 - 7 (the car) = 8; 20 - 8 - 2 = 10 kW spare.
    // The rise from 6 kW comes 1 kW a round
    const r = await srv.api('POST', `/api/homes/${home.id}/load/reading`, { kw: 15, minutesAgo: 1 }, admin);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.status.buildingKw, 8);
    assert.equal(r.data.status.spareKw, 10);
    const history = await srv.api('GET', `/api/homes/${home.id}/load/history?limit=5`, undefined, admin);
    assert.equal(history.status, 200);
    assert.ok(history.data.some(row => row.status.buildingKw === 8));
    await until(() => amps(lastLimit()) === 14.4, { timeout: 10_000 });   // at most 10 kW, 3-phase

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
    assert.equal((await srv.api('GET', `/api/homes/${home.id}/load/history`, undefined, key)).status, 403);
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
    const off = await srv.api('POST', `/api/homes/${home.id}/load`, { enabled: false }, admin);
    assert.equal(off.status, 200, JSON.stringify(off.data));
    assert.deepEqual([...new Set(sim.received.filter(x => x.action === 'ClearChargingProfile').map(x => x.payload.id))].sort(),
      [FLOOR_PROFILE_ID, LIMIT_PROFILE_ID], JSON.stringify(off.data));
    sim.close();
  } finally {
    await srv.stop();
  }
});

test('csv export: load history, sessions and OCPP messages download as CSV', async () => {
  const srv = await startServer({ LOAD_CONTROL_S: '1' });
  try {
    const admin = await srv.login('boss', 'boss-password-123');
    const home = (await srv.api('POST', '/api/homes', { name: 'Csv home' }, admin)).data;
    const pw = (await srv.api('POST', '/api/chargers', { id: 'CSV1', homeId: home.id, maxKw: 22 }, admin)).data.password;
    const sim = new SimCharger({ url: srv.ocppUrl, id: 'CSV1', password: pw, idTag: 'TAG-C' });
    await sim.connect();
    await sim.startSession();
    await sim.meter(0, 7000);
    await srv.api('POST', `/api/homes/${home.id}/load`, { enabled: true, siteLimitKw: 20, fallbackKw: 6, minCushionKw: 2 }, admin);
    await srv.api('POST', `/api/homes/${home.id}/load/reading`, { kw: 14 }, admin);
    const csv = async path => {
      const r = await fetch(`${srv.base}${path}`, { headers: { Authorization: `Bearer ${admin}` } });
      assert.equal(r.status, 200, path);
      assert.match(r.headers.get('content-type'), /text\/csv/);
      return (await r.text()).trim().split('\r\n');
    };
    const hist = await csv(`/api/homes/${home.id}/load/history?format=csv`);
    assert.match(hist[0], /^at,mode,buildingKw,cushionKw,spareKw,.*,charger,requestedKw,limitKw,/);
    assert.ok(hist.some(l => /,active,7,2,11,/.test(l)), hist.join('\n'));   // 14 kW meter - 7 kW car = 7 kW building
    const sess = await csv('/api/sessions?format=csv');
    assert.match(sess[0], /^id,homeId,chargerId,/);
    assert.ok(sess[1].includes('CSV1,'));
    const msgs = await csv('/api/chargers/CSV1/messages?format=csv&limit=50');
    assert.match(msgs[0], /^id,ts,chargePointId,direction,action,payload$/);
    assert.ok(msgs.some(l => l.includes('MeterValues')));
  } finally { await srv.stop(); }
});

test('a zero reading outside a session counts as idle, so a later meter reading is still split', async () => {
  const srv = await startServer({ LOAD_CONTROL_S: '1' });
  try {
    const admin = await srv.login('boss', 'boss-password-123');
    const home = (await srv.api('POST', '/api/homes', { name: 'Idle home' }, admin)).data;
    const pw = (await srv.api('POST', '/api/chargers', { id: 'IDLE1', homeId: home.id, maxKw: 22 }, admin)).data.password;
    const sim = new SimCharger({ url: srv.ocppUrl, id: 'IDLE1', password: pw, idTag: 'TAG-I' });
    await sim.connect();
    // A triggered reading with no car, 5 minutes before the meter reading (older than chargerStaleAfterS)
    await sim.meter(0, 0, new Date(Date.now() - 5 * MIN).toISOString());
    await srv.api('POST', `/api/homes/${home.id}/load`, { enabled: true, siteLimitKw: 20, fallbackKw: 6, minCushionKw: 2 }, admin);
    await srv.api('POST', `/api/homes/${home.id}/load/reading`, { kw: 3 }, admin);
    await until(async () => (await srv.api('GET', `/api/homes/${home.id}/load`, undefined, admin)).data.status?.lastRun);
    const { status } = (await srv.api('GET', `/api/homes/${home.id}/load`, undefined, admin)).data;
    assert.equal(status.mode, 'active');
    assert.equal(status.buildingKw, 3);
  } finally { await srv.stop(); }
});
