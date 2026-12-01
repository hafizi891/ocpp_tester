'use strict';

// End-to-end: real server, real Postgres, simulated chargers over OCPP.

const test = require('node:test');
const assert = require('node:assert/strict');
const { io } = require('socket.io-client');
const { startServer, until, sleep } = require('./helpers');
const { SimCharger } = require('../tools/sim-charger');

let srv, admin, homeA, homeB, pwA1, pwB1, simA1, simB1, driverA, driverA2, driverB, reader;

const site = (home) => home.code;
const cmd = (token, home, body) => srv.api('POST', `/api/sites/${site(home)}/commands`, body, token);

test.before(async () => {
  srv = await startServer();
  admin = await srv.login('boss', 'boss-password-123');

  homeA = (await srv.api('POST', '/api/homes', { name: 'Home A', tariffPerKwh: 0.5 }, admin)).data;
  homeB = (await srv.api('POST', '/api/homes', { name: 'Home B' }, admin)).data;
  // 32 A on each of three phases; tests below use both one- and three-phase cars.
  pwA1 = (await srv.api('POST', '/api/chargers', { id: 'A1', homeId: homeA.id, maxKw: 22.08, phases: 3 }, admin)).data.password;
  pwB1 = (await srv.api('POST', '/api/chargers', { id: 'B1', homeId: homeB.id }, admin)).data.password;

  for (const [username, idTag, homes] of [['drivera', 'TAG-A', [homeA.id]], ['drivera2', 'TAG-A2', [homeA.id]], ['driverb', 'TAG-B', [homeB.id]]]) {
    const r = await srv.api('POST', '/api/users', { username, role: 'driver', homes, password: `${username}-password` }, admin);
    assert.equal(r.status, 201, JSON.stringify(r.data));
    // The homeowner adds their own card in the app
    const t = await srv.login(username, `${username}-password`);
    const c = await srv.api('POST', '/api/me/card', { idTag }, t);
    assert.equal(c.status, 200, JSON.stringify(c.data));
  }
  await srv.api('POST', '/api/users', { username: 'support', role: 'viewer', password: 'support-password' }, admin);
  driverA = await srv.login('drivera', 'drivera-password');
  driverA2 = await srv.login('drivera2', 'drivera2-password');
  driverB = await srv.login('driverb', 'driverb-password');
  reader = await srv.login('support', 'support-password');

  simA1 = new SimCharger({ url: srv.ocppUrl, id: 'A1', password: pwA1 });
  simA1.autoStart = true;
  simB1 = new SimCharger({ url: srv.ocppUrl, id: 'B1', password: pwB1 });
  await simA1.connect();
  await simB1.connect();
});

test.after(async () => {
  await simA1?.close();
  await simB1?.close();
  await srv?.stop();
});

test('chargers need the right Basic Auth credentials', async () => {
  const tryConnect = opts => new SimCharger({ url: srv.ocppUrl, ...opts }).connect({ boot: false }).then(s => s.close().then(() => 200), e => e.status);
  assert.equal(await tryConnect({ id: 'A1', password: 'wrong' }), 401);
  assert.equal(await tryConnect({ id: 'A1' }), 401);
  // An unknown ID is let in on hold for approval (pending.test.js), not as a charger
  assert.equal(await tryConnect({ id: 'NOPE', password: pwA1 }), 200);
  assert.equal((await srv.api('GET', '/api/chargers/NOPE', undefined, admin)).status, 404);
  // The username must be the charger's own identity
  const other = new SimCharger({ url: srv.ocppUrl, id: 'B1', password: pwA1 });
  assert.equal(await other.connect({ boot: false }).then(() => 200, e => e.status), 401);
});

test('admin sees both chargers connected, with boot details', async () => {
  const { data } = await srv.api('GET', '/api/chargers', undefined, admin);
  const byId = Object.fromEntries(data.map(c => [c.id, c]));
  assert.equal(byId.A1.connectionState, 'connected');
  assert.equal(byId.B1.connectionState, 'connected');
  assert.equal(byId.A1.vendor, 'SimVendor');
  assert.equal(byId.A1.homeId, homeA.id);
  assert.equal(data[0].password_hash, undefined);
});

test('a driver sees only their own home', async () => {
  assert.deepEqual((await srv.api('GET', '/api/homes', undefined, driverA)).data.map(h => h.id), [homeA.id]);
  assert.deepEqual((await srv.api('GET', '/api/chargers', undefined, driverA)).data.map(c => c.id), ['A1']);
  assert.equal((await srv.api('GET', '/api/chargers/B1', undefined, driverA)).status, 404);
  assert.equal((await srv.api('GET', `/api/homes/${homeB.id}/stats`, undefined, driverA)).status, 404);
  assert.equal((await srv.api('GET', `/api/chargers?homeId=${homeB.id}`, undefined, driverA)).status, 404);
  const sites = (await srv.api('GET', '/api/sites', undefined, driverA)).data.sites;
  assert.deepEqual(sites.map(s => s.serial), [homeA.code]);
  assert.equal(sites[0].online, true);
  assert.equal((await cmd(driverA, homeB, { cmd: 'driver.status' })).status, 403);
  // Drivers cannot use staff or admin endpoints
  assert.equal((await srv.api('GET', '/api/users', undefined, driverA)).status, 403);
  assert.equal((await srv.api('GET', `/api/homes/${homeA.id}/id-tags`, undefined, driverA)).status, 403);
  assert.equal((await srv.api('POST', '/api/chargers/A1/commands', { action: 'Reset', payload: { type: 'Soft' } }, driverA)).status, 403);
});

test('driver starts, follows and stops their own session through the app commands', async () => {
  let r = await cmd(driverA, homeA, { cmd: 'driver.status' });
  assert.equal(r.data.ok, true, r.data.msg);
  assert.equal(r.data.data.charge_points[0].state, 'available');

  r = await cmd(driverA, homeA, { cmd: 'driver.start' });
  assert.equal(r.data.ok, true, r.data.msg);
  const start = simA1.received.find(x => x.action === 'RemoteStartTransaction');
  assert.equal(start.payload.idTag, 'TAG-A');   // the account's card, not one the phone sent

  await until(async () => (await cmd(driverA, homeA, { cmd: 'driver.status' })).data.data.charge_points[0].state === 'charging_you');
  await simA1.meter(1500, 3000);
  await until(async () => (await cmd(driverA, homeA, { cmd: 'driver.status' })).data.data.charge_points[0].session?.energy_kwh === 1.5);

  // Another driver of the same home sees it busy and cannot stop it
  r = await cmd(driverA2, homeA, { cmd: 'driver.status' });
  assert.equal(r.data.data.charge_points[0].state, 'busy');
  assert.equal(r.data.data.charge_points[0].session, null);
  r = await cmd(driverA2, homeA, { cmd: 'driver.stop' });
  assert.equal(r.data.ok, false);
  assert.match(r.data.msg, /another card/);

  r = await cmd(driverA, homeA, { cmd: 'driver.stop' });
  assert.equal(r.data.ok, true, r.data.msg);
  await until(async () => (await cmd(driverA, homeA, { cmd: 'driver.status' })).data.data.charge_points[0].state === 'available');

  r = await cmd(driverA, homeA, { cmd: 'driver.history' });
  assert.equal(r.data.data.sessions.length, 1);
  assert.equal(r.data.data.sessions[0].energyKwh, 1.5);
  assert.equal(r.data.data.sessions[0].amount, 0.75);   // 1.5 kWh at RM 0.50
  assert.equal(r.data.data.sessions[0].status, 'completed');
});

test('a homeowner without a card still sees the charger; starting and history need the card', async () => {
  assert.equal((await srv.api('POST', '/api/users', { username: 'cardless', role: 'driver', homes: [homeA.id], password: 'cardless-password-1' }, admin)).status, 201);
  const owner = await srv.login('cardless', 'cardless-password-1');
  let r = await cmd(owner, homeA, { cmd: 'driver.status' });
  assert.equal(r.data.ok, true, r.data.msg);
  assert.equal(r.data.data.has_card, false);
  assert.equal(r.data.data.charge_points[0].state, 'available');
  r = await cmd(owner, homeA, { cmd: 'driver.start' });
  assert.equal(r.data.ok, false);
  assert.match(r.data.msg, /Account tab/);
  assert.equal((await cmd(owner, homeA, { cmd: 'driver.history' })).data.ok, false);
  assert.equal((await cmd(driverA, homeA, { cmd: 'driver.status' })).data.data.has_card, true);
});

test('session lists only show the caller\'s own card to drivers', async () => {
  const own = (await srv.api('GET', '/api/sessions', undefined, driverA)).data;
  assert.ok(own.length >= 1 && own.every(s => s.idTag === 'TAG-A'));
  assert.equal(own[0].user, 'drivera');
  assert.equal((await srv.api('GET', '/api/sessions', undefined, driverA2)).data.length, 0);
  assert.equal((await srv.api('GET', '/api/sessions', undefined, driverB)).data.length, 0);
  assert.ok((await srv.api('GET', '/api/sessions', undefined, reader)).data.length >= 1);
});

test('read-only staff can look but not change', async () => {
  let r = await cmd(reader, homeA, { cmd: 'ocpp.overview' });
  assert.equal(r.data.ok, true);
  assert.equal(r.data.data.charge_points[0].connection, 'connected');
  r = await cmd(reader, homeA, { cmd: 'ocpp.reset', confirm: true });
  assert.equal(r.data.ok, false);
  assert.match(r.data.msg, /not allowed/);
  assert.equal((await srv.api('POST', '/api/chargers/A1/commands', { action: 'Reset', payload: { type: 'Soft' } }, reader)).status, 403);
  assert.equal((await srv.api('POST', '/api/homes', { name: 'x' }, reader)).status, 403);
});

test('a limit saved on one charger is re-sent only to that charger after it reboots', async () => {
  const r = await cmd(admin, homeA, { cmd: 'ocpp.set_limit', kw: 3.7, phases: 1 });
  assert.equal(r.data.ok, true, r.data.msg);

  simB1.received.length = 0;
  await simB1.close();
  await simB1.connect();
  await sleep(2600);
  // Every boot gets the safety maximum (ChargePointMaxProfile); no other charger's session limit
  const notSafety = x => x.action === 'SetChargingProfile' && x.payload.csChargingProfiles.chargingProfilePurpose !== 'ChargePointMaxProfile';
  assert.equal(simB1.received.filter(notSafety).length, 0);

  simA1.received.length = 0;
  await simA1.close();
  await simA1.connect();
  await until(() => simA1.received.some(notSafety), { timeout: 5000 });
  const p = simA1.received.find(notSafety).payload;
  assert.equal(p.csChargingProfiles.chargingProfileId, 10);
  // 3.7 kW single-phase = 16.1 A (sent in amps: a real charger ignored W limits)
  assert.equal(p.csChargingProfiles.chargingSchedule.chargingRateUnit, 'A');
  assert.equal(p.csChargingProfiles.chargingSchedule.chargingSchedulePeriod[0].limit, 16.1);
});

test('a session limit reaches the session charging now, in amps, and never goes below 6 A per phase', async () => {
  // Below a 3-phase charger's minimum (6 A x 3 x 230 V = 4.14 kW): refused before anything is sent
  simA1.received.length = 0;
  let r = await cmd(admin, homeA, { cmd: 'ocpp.set_limit', charge_point: 'A1', kw: 4, phases: 3 });
  assert.equal(r.data.ok, false);
  assert.match(r.data.msg, /lowest limit is 4\.2 kW/);
  // 4.1 kW is 5.9 A per phase: still below the minimum
  assert.equal((await cmd(admin, homeA, { cmd: 'ocpp.set_limit', charge_point: 'A1', kw: 4.1, phases: 3 })).data.ok, false);
  assert.equal(simA1.received.filter(x => x.action === 'SetChargingProfile').length, 0);

  // No session: only the limit for new sessions
  r = await cmd(admin, homeA, { cmd: 'ocpp.set_limit', charge_point: 'A1', kw: 6.9, phases: 3 });
  assert.equal(r.data.ok, true, r.data.msg);
  assert.match(r.data.msg, /6\.9 kW \(10 A per phase, 3-phase\)\. It applies from the next charging session/);
  let sent = simA1.received.filter(x => x.action === 'SetChargingProfile').map(x => x.payload.csChargingProfiles);
  assert.deepEqual(sent.map(c => c.chargingProfilePurpose), ['TxDefaultProfile']);

  // While charging: also a TxProfile for that transaction
  simA1.received.length = 0;
  const start = await cmd(driverA, homeA, { cmd: 'driver.start', charge_point: 'A1' });
  assert.equal(start.data.ok, true, start.data.msg);
  await until(async () => (await cmd(driverA, homeA, { cmd: 'driver.status' })).data.data.charge_points.find(c => c.id === 'A1').state === 'charging_you');
  // The simulator learns its transaction ID from the server's answer, a moment after the server knows it
  await until(() => simA1.transactionId);
  const tx = simA1.transactionId;
  assert.ok(tx, 'the charger started a transaction');
  r = await cmd(admin, homeA, { cmd: 'ocpp.set_limit', charge_point: 'A1', kw: 6.9, phases: 3 });
  assert.equal(r.data.ok, true, r.data.msg);
  assert.match(r.data.msg, /session charging now is limited too/);
  sent = simA1.received.filter(x => x.action === 'SetChargingProfile').map(x => x.payload.csChargingProfiles);
  const now = sent.find(c => c.chargingProfilePurpose === 'TxProfile');
  assert.equal(now.transactionId, tx);
  assert.equal(now.chargingProfileId, 11);
  assert.deepEqual(now.chargingSchedule, { chargingRateUnit: 'A', chargingSchedulePeriod: [{ startPeriod: 0, limit: 10, numberPhases: 3 }] });

  // Clearing removes both
  simA1.received.length = 0;
  r = await cmd(admin, homeA, { cmd: 'ocpp.clear_limit', charge_point: 'A1' });
  assert.equal(r.data.ok, true, r.data.msg);
  assert.deepEqual(simA1.received.filter(x => x.action === 'ClearChargingProfile').map(x => x.payload.id), [10, 11]);
  await cmd(driverA, homeA, { cmd: 'driver.stop', charge_point: 'A1' });
});

test('commands to an offline charger are refused, not queued', async () => {
  await simB1.close();
  await until(async () => (await srv.api('GET', '/api/chargers/B1', undefined, admin)).data.connectionState === 'disconnected');
  const r = await cmd(admin, homeB, { cmd: 'ocpp.trigger' });
  assert.equal(r.data.ok, false);
  assert.match(r.data.msg, /offline/);
  await simB1.connect();
});

test('a charger that never answers gets a timeout, and its queue moves on', async () => {
  simB1.answers.Reset = null;
  const r = await cmd(admin, homeB, { cmd: 'ocpp.reset', confirm: true });
  assert.equal(r.data.ok, false);
  assert.match(r.data.msg, /did not answer/);
  simB1.answers.Reset = () => ({ status: 'Accepted' });
  // The next command waits for the stuck one to time out, then goes through
  const next = await cmd(admin, homeB, { cmd: 'ocpp.get_config' });
  assert.equal(next.data.ok, true, next.data.msg);
});

test('unknown OCPP actions from a charger get a NotImplemented CALLERROR', async () => {
  await assert.rejects(simA1.call('SignCertificate', { csr: 'x' }), /NotImplemented/);
});

test('cards: blocked cards are refused, unknown cards follow the home\'s open setting', async () => {
  await srv.api('PUT', `/api/homes/${homeA.id}/id-tags/BAD-CARD`, { status: 'Blocked' }, admin);
  assert.equal((await simA1.call('Authorize', { idTag: 'BAD-CARD' })).idTagInfo.status, 'Blocked');
  assert.equal((await simA1.call('Authorize', { idTag: 'TAG-A' })).idTagInfo.status, 'Accepted');
  assert.equal((await simA1.call('Authorize', { idTag: 'STRANGER' })).idTagInfo.status, 'Accepted');
  await srv.api('PATCH', `/api/homes/${homeA.id}`, { openAuth: false }, admin);
  assert.equal((await simA1.call('Authorize', { idTag: 'STRANGER' })).idTagInfo.status, 'Invalid');
  // A driver account's card still works at their own home, but not at another
  assert.equal((await simA1.call('Authorize', { idTag: 'TAG-A' })).idTagInfo.status, 'Accepted');
  await srv.api('PATCH', `/api/homes/${homeB.id}`, { openAuth: false }, admin);
  assert.equal((await simB1.call('Authorize', { idTag: 'TAG-A' })).idTagInfo.status, 'Invalid');
  await srv.api('PATCH', `/api/homes/${homeA.id}`, { openAuth: true }, admin);
  await srv.api('PATCH', `/api/homes/${homeB.id}`, { openAuth: true }, admin);
});

test('live updates reach only the sockets allowed to see them', async () => {
  const connect = token => new Promise((resolve, reject) => {
    const s = io(srv.base, { auth: { token }, transports: ['websocket'] });
    s.on('connect', () => resolve(s));
    s.on('connect_error', reject);
  });
  await assert.rejects(connect('not-a-token'), /sign in again/);
  const staff = await connect(admin);
  const drvB = await connect(driverB);
  const seen = { staff: [], drvB: [] };
  staff.on('charger', c => seen.staff.push(c.id));
  drvB.on('charger', c => seen.drvB.push(c.id));
  await sleep(200);
  await simA1.status(1, 'Available');
  await simB1.status(1, 'Available');
  await until(() => seen.staff.includes('A1') && seen.staff.includes('B1') && seen.drvB.includes('B1'));
  assert.ok(!seen.drvB.includes('A1'));
  staff.close();
  drvB.close();
});

test('the apps reach each home by its code; Pi endpoints and Pi commands are gone', async () => {
  const sites = (await srv.api('GET', '/api/sites', undefined, driverA)).data.sites;
  assert.deepEqual(sites.map(s => s.serial), [homeA.code]);
  assert.deepEqual(sites[0].chargers.map(c => c.id), ['A1']);
  for (const name of ['pi.health', 'wifi.scan', 'load.status']) {
    const r = await cmd(admin, homeA, { cmd: name });
    assert.equal(r.data.ok, false);
    assert.match(r.data.msg, /unknown cmd/);
  }
  for (const [method, url] of [['POST', '/api/devices/register'], ['GET', '/api/devices'], ['GET', '/api/pi/auth-list']]) {
    assert.equal((await srv.api(method, url, method === 'GET' ? undefined : {}, admin)).status, 404, url);
  }
});

test('apps released before the Pi was dropped still sign in: /api/pass answers in the old shape, with no Pis', async () => {
  // charger_core's InstallerPass.fromJson reads pass, signature, installer, role, expires_at, devices
  const r = await srv.api('POST', '/api/pass', { app_key: 'ignored' }, driverA);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(Object.keys(r.data).sort(), ['devices', 'expires_at', 'installer', 'pass', 'role', 'signature']);
  assert.deepEqual(r.data.devices, []);
  assert.equal(r.data.role, 'driver');
  assert.ok(!Number.isNaN(Date.parse(r.data.expires_at)));
  assert.equal(JSON.parse(Buffer.from(r.data.pass, 'base64')).id_tag, 'TAG-A', 'the driver app reads its card from the pass');
  assert.equal((await srv.api('POST', '/api/pass', {})).status, 401);
});

test('login locks after repeated wrong passwords, and logout ends the session', async () => {
  for (let i = 0; i < 5; i++) assert.equal((await srv.api('POST', '/api/login', { username: 'driverb', password: 'nope' })).status, 401);
  assert.equal((await srv.api('POST', '/api/login', { username: 'driverb', password: 'driverb-password' })).status, 429);
  const t = await srv.login('drivera2', 'drivera2-password');
  assert.equal((await srv.api('GET', '/api/me', undefined, t)).status, 200);
  await srv.api('POST', '/api/logout', undefined, t);
  assert.equal((await srv.api('GET', '/api/me', undefined, t)).status, 401);
});

test('a removed charger is disconnected and only comes back on hold, waiting for approval', async () => {
  const extra = await srv.api('POST', '/api/chargers', { id: 'TMP1', homeId: homeB.id }, admin);
  const sim = new SimCharger({ url: srv.ocppUrl, id: 'TMP1', password: extra.data.password });
  await sim.connect();
  const closed = new Promise(r => sim.once('close', r));
  assert.equal((await srv.api('DELETE', '/api/chargers/TMP1', undefined, admin)).status, 200);
  await closed;
  const again = new SimCharger({ url: srv.ocppUrl, id: 'TMP1', password: extra.data.password });
  await again.connect({ boot: false });
  assert.equal((await again.call('BootNotification', { chargePointVendor: 'SimVendor', chargePointModel: 'SIM-100' })).status, 'Pending');
  assert.equal((await srv.api('GET', '/api/chargers/TMP1', undefined, admin)).status, 404);
  await again.close();
  // A home with chargers cannot be deleted
  assert.equal((await srv.api('DELETE', `/api/homes/${homeB.id}`, undefined, admin)).status, 409);
});

test('a charger connects only with its own password; a Pi header lets nothing in', async () => {
  const WebSocket = require('ws');
  const tryConnect = (id, headers) => new Promise(resolve => {
    const ws = new WebSocket(`${srv.ocppUrl}/${id}`, ['ocpp1.6'], { headers });
    ws.on('open', () => { ws.close(); resolve(200); });
    ws.on('unexpected-response', (req, res) => resolve(res.statusCode));
    ws.on('error', () => resolve(0));
  });
  assert.equal(await tryConnect('A1', { 'X-CPMS-Pi': 'v1 PI0001 0 x' }), 401);
  // An unknown ID is only held for approval, whatever it sends
  assert.equal(await tryConnect('NEWCP', { 'X-CPMS-Pi': 'v1 PI0001 0 x' }), 200);
  assert.equal((await srv.api('GET', '/api/chargers/NEWCP', undefined, admin)).status, 404);
});

test('roles: staff, technician and viewer each get only their part', async () => {
  const mk = async (username, role, extra = {}) => {
    const r = await srv.api('POST', '/api/users', { username, role, password: `${username}-password`, ...extra }, admin);
    assert.equal(r.status, 201, JSON.stringify(r.data));
    return srv.login(username, `${username}-password`);
  };
  const office = await mk('office', 'staff');
  const tech = await mk('tech', 'technician', { homes: [homeA.id] });

  // Staff: manage homeowners and technicians, never staff or super admins
  assert.equal((await srv.api('POST', '/api/users', { username: 'newtech', role: 'technician', homes: [homeB.id], password: 'newtech-password' }, office)).status, 201);
  assert.equal((await srv.api('POST', '/api/users', { username: 'boss2', role: 'superadmin', password: 'boss2-password-x' }, office)).status, 403);
  assert.equal((await srv.api('POST', '/api/users', { username: 'office2', role: 'staff', password: 'office2-password' }, office)).status, 403);
  assert.equal((await srv.api('POST', '/api/users/boss/password', undefined, office)).status, 403);
  // Staff: day-to-day home work, but no server setup and no maintenance commands
  assert.equal((await srv.api('POST', '/api/homes', { name: 'Office made' }, office)).status, 201);
  assert.equal((await srv.api('GET', '/api/setup', undefined, office)).status, 403);
  let r = await cmd(office, homeA, { cmd: 'ocpp.get_config', charge_point: 'A1' });
  assert.equal(r.data.ok, true, r.data.msg);
  r = await cmd(office, homeA, { cmd: 'ocpp.reset', confirm: true });
  assert.equal(r.data.ok, false);
  assert.match(r.data.msg, /not allowed/);

  // Technician: only the assigned home, hands-on commands there, no accounts or homes
  assert.deepEqual((await srv.api('GET', '/api/homes', undefined, tech)).data.map(h => h.id), [homeA.id]);
  assert.equal((await srv.api('GET', '/api/chargers/B1', undefined, tech)).status, 404);
  assert.equal((await cmd(tech, homeB, { cmd: 'ocpp.overview' })).status, 403);
  r = await cmd(tech, homeA, { cmd: 'ocpp.set_config', charge_point: 'A1', key: 'HeartbeatInterval', value: '60' });
  assert.equal(r.data.ok, true, r.data.msg);
  // The activity log says which setting changed and to what
  await until(async () => (await srv.api('GET', `/api/audit?homeId=${homeA.id}&limit=5`, undefined, admin)).data
    .some(a => a.action === 'ocpp.set_config' && a.detail.key === 'HeartbeatInterval' && a.detail.value === '60'));
  assert.equal((await srv.api('POST', '/api/homes', { name: 'nope' }, tech)).status, 403);
  assert.equal((await srv.api('GET', '/api/users', undefined, tech)).status, 403);
  assert.ok((await srv.api('GET', `/api/homes/${homeA.id}/id-tags`, undefined, tech)).status === 200);
  assert.equal((await srv.api('PUT', `/api/homes/${homeA.id}/id-tags/X1`, { status: 'Accepted' }, tech)).status, 403);
  // A technician sees every session of the assigned home, not only their own card's
  assert.ok((await srv.api('GET', `/api/sessions?homeId=${homeA.id}`, undefined, tech)).data.some(s => s.idTag === 'TAG-A'));

  // Viewer: sees, cannot change
  assert.equal((await srv.api('PATCH', `/api/homes/${homeA.id}`, { name: 'x' }, reader)).status, 403);

  // The account lists its role and permissions, for the dashboard to show the right controls
  const me = (await srv.api('GET', '/api/me', undefined, tech)).data.user;
  assert.equal(me.roleLabel, 'Technician');
  assert.ok(me.permissions.includes('chargers.maintain') && !me.permissions.includes('homes.manage'));
});

test('people add their own card in the app; a card belongs to one account only', async () => {
  const t = await srv.login('drivera2', 'drivera2-password');
  // Someone else's card is refused
  assert.equal((await srv.api('POST', '/api/me/card', { idTag: 'TAG-A' }, t)).status, 409);
  assert.equal((await srv.api('POST', '/api/me/card', { idTag: 'has space' }, t)).status, 400);
  assert.equal((await srv.api('POST', '/api/me/card', { idTag: 'X'.repeat(21) }, t)).status, 400);
  // Change, then remove, then put back
  assert.equal((await srv.api('POST', '/api/me/card', { idTag: 'TAG-A2-NEW' }, t)).data.user.idTag, 'TAG-A2-NEW');
  assert.equal((await srv.api('POST', '/api/me/card', { idTag: '' }, t)).data.user.idTag, '');
  assert.equal((await srv.api('POST', '/api/me/card', { idTag: 'TAG-A2' }, t)).data.user.idTag, 'TAG-A2');
  // Staff cannot set someone's card from the dashboard: it is ignored
  await srv.api('PATCH', '/api/users/drivera2', { idTag: 'STAFF-SET' }, admin);
  assert.equal((await srv.api('GET', '/api/me', undefined, t)).data.user.idTag, 'TAG-A2');
  // A homeowner can now be created without a card
  assert.equal((await srv.api('POST', '/api/users', { username: 'nocard', role: 'driver', homes: [homeA.id], password: 'nocard-password' }, admin)).status, 201);
});

test('without email set up, sign-up and forgotten passwords say so instead of failing quietly', async () => {
  const signup = await srv.api('POST', '/api/signup', { username: 'newbie', email: 'n@example.com', password: 'newbie-password', joinCode: 'ABCD-EFGH' });
  assert.equal(signup.status, 503);
  assert.match(signup.data.error, /cannot send email/);
  assert.equal((await srv.api('POST', '/api/password/forgot', { login: 'newbie' })).status, 503);
});

test('a homeowner keeps car profiles for their own home and uses one on their charger', async () => {
  let r = await cmd(driverA, homeA, { cmd: 'cpms.car_profile_save', profile: { name: 'Ioniq', maxKw: 7.36, phases: 1 } });
  assert.equal(r.data.ok, true, r.data.msg);
  r = await cmd(driverA, homeA, { cmd: 'cpms.car_profiles' });
  const car = r.data.data.profiles.find(p => p.name === 'Ioniq');
  assert.ok(car, 'saved car is listed');

  simA1.received.length = 0;
  r = await cmd(driverA, homeA, { cmd: 'cpms.car_profile_apply', id: car.id, charge_point: 'A1' });
  assert.equal(r.data.ok, true, r.data.msg);
  // In amps for the car's phases: 7.36 kW single-phase = 32 A.
  const sent = simA1.received.find(x => x.action === 'SetChargingProfile').payload.csChargingProfiles;
  assert.deepEqual(sent.chargingSchedule.chargingSchedulePeriod, [{ startPeriod: 0, limit: 32, numberPhases: 1 }]);
  assert.equal(sent.chargingSchedule.chargingRateUnit, 'A');

  // A profile under 6 A per phase is refused, not sent to be ignored
  r = await cmd(driverA, homeA, { cmd: 'cpms.car_profile_save', profile: { name: 'Tiny', maxKw: 1.2, phases: 1 } });
  const tiny = (await cmd(driverA, homeA, { cmd: 'cpms.car_profiles' })).data.data.profiles.find(p => p.name === 'Tiny');
  r = await cmd(driverA, homeA, { cmd: 'cpms.car_profile_apply', id: tiny.id, charge_point: 'A1' });
  assert.equal(r.data.ok, false);
  assert.match(r.data.msg, /at least.*1\.4 kW|1\.4 kW/);

  // Another home's homeowner can neither see nor use it
  r = await cmd(driverB, homeB, { cmd: 'cpms.car_profiles' });
  assert.equal(r.data.data.profiles.some(p => p.id === car.id), false);
  r = await cmd(driverB, homeB, { cmd: 'cpms.car_profile_apply', id: car.id, charge_point: 'B1' });
  assert.equal(r.data.ok, false);
  // Read-only staff still cannot change them
  r = await cmd(reader, homeA, { cmd: 'cpms.car_profile_save', profile: { name: 'Nope', maxKw: 3 } });
  assert.notEqual(r.data.ok, true);
});

test('the live meter keeps the newest reading per phase and ignores older arrivals', async () => {
  await simA1.call('MeterValues', {
    connectorId: 1,
    meterValue: [{ timestamp: new Date().toISOString(), sampledValue: [
      { value: '231.2', unit: 'V', measurand: 'Voltage', phase: 'L1-N' },
      { value: '15.9', unit: 'A', measurand: 'Current.Import', phase: 'L1' },
      { value: '3600', unit: 'W', measurand: 'Power.Active.Import' },
    ] }],
  });
  const r = await cmd(admin, homeA, { cmd: 'ocpp.meter', charge_point: 'A1' });
  assert.equal(r.data.ok, true, r.data.msg);
  assert.deepEqual(r.data.data.reading.phases.L1, { voltage: 231.2, current: 15.9 });
  assert.equal(r.data.data.reading.total.power_kw, 3.6);
  // The dashboard gets the same reading with the charger (live meter on the charger page)
  const c = (await srv.api('GET', '/api/chargers/A1', undefined, admin)).data;
  assert.deepEqual(c.meter.phases.L1, { voltage: 231.2, current: 15.9 });
  await simA1.meter(0, 9000, new Date(Date.now() - 60_000).toISOString());
  const after = (await srv.api('GET', '/api/chargers/A1', undefined, admin)).data;
  assert.deepEqual(after.meter.phases.L1, { voltage: 231.2, current: 15.9 });
  assert.equal(after.kw, 3.6);
});

test('activity filters: type, person, text and time, searched in the database', async () => {
  const get = async q => {
    const r = await srv.api('GET', `/api/audit?homeId=${homeA.id}&${q}`, undefined, admin);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    return r.data;
  };
  const commands = await get('kind=commands');
  assert.ok(commands.length > 0 && commands.every(a => /^(ocpp|cpms|driver)\./.test(a.action)), 'only commands');
  assert.ok((await get('actor=drivera')).every(a => a.actor === 'drivera'));
  assert.ok((await get('q=HeartbeatInterval')).some(a => a.detail.key === 'HeartbeatInterval'), 'text found in the details');
  assert.deepEqual(await get(`from=${encodeURIComponent(new Date(Date.now() + 86_400_000).toISOString())}`), [], 'nothing in the future');
  assert.ok((await get(`to=${encodeURIComponent(new Date(Date.now() + 60_000).toISOString())}`)).length > 0);
  assert.equal((await srv.api('GET', '/api/audit?kind=nonsense', undefined, admin)).status, 400);
  assert.equal((await srv.api('GET', '/api/audit?from=yesterday', undefined, admin)).status, 400);
});

test('activity pages with "before": every entry once, newest first, and the count matches', async () => {
  const get = async q => (await srv.api('GET', `/api/audit?homeId=${homeA.id}&${q}`, undefined, admin)).data;
  const all = await get('limit=1000');
  assert.ok(all.length > 4, 'enough entries to page');
  const seen = [];
  let page = await get('limit=3');
  while (page.length) {
    seen.push(...page);
    page = await get(`limit=3&before=${page.at(-1).id}`);
  }
  assert.deepEqual(seen.map(a => a.id), all.map(a => a.id));
  const { total } = (await srv.api('GET', `/api/audit/count?homeId=${homeA.id}`, undefined, admin)).data;
  assert.equal(total, all.length);
  assert.equal((await srv.api('GET', '/api/audit?before=abc', undefined, admin)).status, 400);
  // Numbered pages: offset walks the same list
  const second = await get('limit=3&offset=3');
  assert.deepEqual(second.map(a => a.id), all.slice(3, 6).map(a => a.id));
  assert.equal((await srv.api('GET', '/api/audit?offset=-1', undefined, admin)).status, 400);
});

test('ocpp.schedule asks in amps and works out watts from the charger\'s phases', async () => {
  const srv = await startServer();
  try {
    const admin = await srv.login('boss', 'boss-password-123');
    const home = (await srv.api('POST', '/api/homes', { name: 'Schedule home' }, admin)).data;
    const pw = (await srv.api('POST', '/api/chargers', { id: 'SCH1', homeId: home.id, maxKw: 22, phases: 3 }, admin)).data.password;
    const sim = new SimCharger({ url: srv.ocppUrl, id: 'SCH1', password: pw });
    let asked;
    // Like the X-Miles firmware: answers in amps with numberPhases 1 on a 3-phase charger
    sim.answers.GetCompositeSchedule = p => { asked = p.chargingRateUnit; return { status: 'Accepted', connectorId: 1, chargingSchedule: { chargingRateUnit: 'A', chargingSchedulePeriod: [{ startPeriod: 0, limit: 18.4, numberPhases: 1 }] } }; };
    await sim.connect();
    const code = (await srv.api('GET', '/api/sites', undefined, admin)).data.sites.find(s => s.chargers.some(c => c.id === 'SCH1')).serial;
    const r = (await srv.api('POST', `/api/sites/${code}/commands`, { cmd: 'ocpp.schedule', charge_point: 'SCH1' }, admin)).data;
    assert.equal(asked, 'A');
    assert.deepEqual(r.data.periods[0], { start_s: 0, phases: 3, limit: 12696, amps: 18.4 });
    sim.close?.();
  } finally { await srv.stop(); }
});
