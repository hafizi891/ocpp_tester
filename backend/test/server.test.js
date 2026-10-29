'use strict';

// End-to-end: real server, real Postgres, simulated chargers over OCPP.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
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
  pwA1 = (await srv.api('POST', '/api/chargers', { id: 'A1', homeId: homeA.id, maxKw: 7.4 }, admin)).data.password;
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
  assert.equal(await tryConnect({ id: 'NOPE', password: pwA1 }), 404);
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
  assert.equal(simB1.received.filter(x => x.action === 'SetChargingProfile').length, 0);

  simA1.received.length = 0;
  await simA1.close();
  await simA1.connect();
  const p = await simA1.waitFor('SetChargingProfile', 5000);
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

test('app pass is signed by the server key and lists only reachable Pis', async () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  const raw = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]);
  void privateKey;
  const r = await srv.api('POST', '/api/pass', { app_key: raw.toString('base64') }, driverA);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const pass = JSON.parse(Buffer.from(r.data.pass, 'base64'));
  assert.equal(pass.role, 'driver');
  assert.equal(pass.id_tag, 'TAG-A');
  assert.deepEqual(pass.chargers, []);

  // Verify with the public key the Pis get in backend.env
  const env = (await srv.api('GET', '/api/setup', undefined, admin)).data.backendEnv;
  const pub = /BLE_WIFI_BACKEND_PUBKEY="([^"]+)"/.exec(env)[1];
  const pt = Buffer.from(pub, 'base64');
  const key = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: pt.subarray(1, 33).toString('base64url'), y: pt.subarray(33).toString('base64url') }, format: 'jwk' });
  assert.ok(crypto.verify('sha256', Buffer.from(r.data.pass, 'base64'), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(r.data.signature, 'base64')));
});

test('a Pi registers, an admin approves it into a home, and the apps reach the home by its serial', async () => {
  const env = (await srv.api('GET', '/api/setup', undefined, admin)).data.backendEnv;
  const token = /BLE_WIFI_REGISTER_TOKEN="([^"]+)"/.exec(env)[1];
  const { publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  const raw = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]).toString('base64');
  const register = (tok, body) => fetch(`${srv.base}/api/devices/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` }, body: JSON.stringify(body),
  });
  assert.equal((await register('wrong', { serial: 'PI0001', public_key: raw })).status, 401);
  assert.equal((await register(token, { serial: 'PI0001', public_key: raw, name: 'CP-0001' })).status, 201);
  assert.equal((await register(token, { serial: 'PI0001', public_key: raw, name: 'CP-0001' })).status, 200);

  // Pending Pis are not reachable
  assert.equal((await srv.api('POST', '/api/sites/PI0001/commands', { cmd: 'driver.status' }, driverA)).status, 403);
  const ok = await srv.api('POST', '/api/devices/PI0001/approve', { homeId: homeA.id }, admin);
  assert.deepEqual(ok.data.approved, ['PI0001']);

  const sites = (await srv.api('GET', '/api/sites', undefined, driverA)).data.sites;
  assert.deepEqual(sites.map(s => s.serial), ['PI0001']);
  const r = await srv.api('POST', '/api/sites/PI0001/commands', { cmd: 'driver.status' }, driverA);
  assert.equal(r.data.ok, true);
  assert.equal((await srv.api('POST', '/api/sites/PI0001/commands', { cmd: 'driver.status' }, driverB)).status, 403);
  // Pi commands need the MQTT link, which is off in this test
  const pi = await srv.api('POST', '/api/sites/PI0001/commands', { cmd: 'pi.health' }, admin);
  assert.equal(pi.status, 503);

  // The driver's pass now lists that Pi
  const { publicKey: k2 } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const j2 = k2.export({ format: 'jwk' });
  const raw2 = Buffer.concat([Buffer.from([4]), Buffer.from(j2.x, 'base64url'), Buffer.from(j2.y, 'base64url')]).toString('base64');
  const pass = await srv.api('POST', '/api/pass', { app_key: raw2 }, driverA);
  assert.deepEqual(pass.data.devices.map(d => d.serial), ['PI0001']);
});

test('login locks after repeated wrong passwords, and logout ends the session', async () => {
  for (let i = 0; i < 5; i++) assert.equal((await srv.api('POST', '/api/login', { username: 'driverb', password: 'nope' })).status, 401);
  assert.equal((await srv.api('POST', '/api/login', { username: 'driverb', password: 'driverb-password' })).status, 429);
  const t = await srv.login('drivera2', 'drivera2-password');
  assert.equal((await srv.api('GET', '/api/me', undefined, t)).status, 200);
  await srv.api('POST', '/api/logout', undefined, t);
  assert.equal((await srv.api('GET', '/api/me', undefined, t)).status, 401);
});

test('a removed charger is disconnected and can no longer connect', async () => {
  const extra = await srv.api('POST', '/api/chargers', { id: 'TMP1', homeId: homeB.id }, admin);
  const sim = new SimCharger({ url: srv.ocppUrl, id: 'TMP1', password: extra.data.password });
  await sim.connect();
  const closed = new Promise(r => sim.once('close', r));
  assert.equal((await srv.api('DELETE', '/api/chargers/TMP1', undefined, admin)).status, 200);
  await closed;
  assert.equal(await new SimCharger({ url: srv.ocppUrl, id: 'TMP1', password: extra.data.password }).connect().then(() => 200, e => e.status), 404);
  // A home with chargers cannot be deleted
  assert.equal((await srv.api('DELETE', `/api/homes/${homeB.id}`, undefined, admin)).status, 409);
});

test('a Pi proxy can connect for its own home\'s chargers only, signed with its device key', async () => {
  const WebSocket = require('ws');
  // A Pi with its own key, registered and approved into home A
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  const raw = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]).toString('base64');
  const env = (await srv.api('GET', '/api/setup', undefined, admin)).data.backendEnv;
  const regToken = /BLE_WIFI_REGISTER_TOKEN="([^"]+)"/.exec(env)[1];
  await fetch(`${srv.base}/api/devices/register`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${regToken}` },
    body: JSON.stringify({ serial: 'PROXYPI1', public_key: raw, name: 'CP-PX' }) });
  await srv.api('POST', '/api/devices/PROXYPI1/approve', { homeId: homeA.id }, admin);
  await srv.api('POST', '/api/chargers', { id: 'A9', homeId: homeA.id }, admin);

  const header = (purpose, subject, { ts = Math.floor(Date.now() / 1000), key = privateKey } = {}) =>
    `v1 PROXYPI1 ${ts} ${crypto.sign('sha256', Buffer.from(`cpms-pi-v1|${purpose}|PROXYPI1|${ts}|${subject}`), key).toString('base64')}`;
  const tryConnect = (id, value) => new Promise(resolve => {
    const ws = new WebSocket(`${srv.ocppUrl}/${id}`, ['ocpp1.6'], { headers: { 'X-CPMS-Pi': value } });
    ws.on('open', () => { ws.close(); resolve(200); });
    ws.on('unexpected-response', (req, res) => resolve(res.statusCode));
    ws.on('error', () => resolve(0));
  });

  assert.equal(await tryConnect('A9', header('ocpp', 'A9')), 200);
  await until(async () => (await srv.api('GET', '/api/chargers/A9', undefined, admin)).data.connectionState === 'disconnected');
  // Another home's charger, a signature for another charger, an old signature, someone else's key
  assert.equal(await tryConnect('B1', header('ocpp', 'B1')), 401);
  assert.equal(await tryConnect('A9', header('ocpp', 'A1')), 401);
  assert.equal(await tryConnect('A9', header('ocpp', 'A9', { ts: Math.floor(Date.now() / 1000) - 3600 })), 401);
  const stranger = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey;
  assert.equal(await tryConnect('A9', header('ocpp', 'A9', { key: stranger })), 401);

  // A charger the installer just plugged in: added to the Pi's home on its first connect,
  // but never for a bad signature, and never without a Pi
  assert.equal(await tryConnect('NEWCP', header('ocpp', 'NEWCP', { key: stranger })), 401);
  assert.equal((await srv.api('GET', '/api/chargers/NEWCP', undefined, admin)).status, 404);
  assert.equal(await tryConnect('NEWCP2', 'x'), 401);
  assert.equal(await new SimCharger({ url: srv.ocppUrl, id: 'NEWCP3', password: 'x' }).connect().then(() => 200, e => e.status), 404);
  assert.equal(await tryConnect('NEWCP', header('ocpp', 'NEWCP')), 200);
  const added = (await srv.api('GET', '/api/chargers/NEWCP', undefined, admin)).data;
  assert.equal(added.homeId, homeA.id);
  assert.equal(added.hasPassword, false);
  await until(async () => (await srv.api('GET', '/api/chargers/NEWCP', undefined, admin)).data.connectionState === 'disconnected');
  assert.equal((await srv.api('DELETE', '/api/chargers/NEWCP', undefined, admin)).status, 200);

  // The card list for offline use: only this Pi's home
  const list = await fetch(`${srv.base}/api/pi/auth-list`, { headers: { 'X-CPMS-Pi': header('auth-list', '') } }).then(r => r.json());
  assert.equal(list.homeId, homeA.id);
  assert.ok(list.driverTags.includes('TAG-A') && !list.driverTags.includes('TAG-B'));
  assert.ok(list.chargers.includes('A9') && !list.chargers.includes('B1'));
  assert.equal((await fetch(`${srv.base}/api/pi/auth-list`, { headers: { 'X-CPMS-Pi': header('ocpp', '') } })).status, 401);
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
  assert.equal((await srv.api('POST', '/api/homes', { name: 'nope' }, tech)).status, 403);
  assert.equal((await srv.api('GET', '/api/users', undefined, tech)).status, 403);
  assert.ok((await srv.api('GET', `/api/homes/${homeA.id}/id-tags`, undefined, tech)).status === 200);
  assert.equal((await srv.api('PUT', `/api/homes/${homeA.id}/id-tags/X1`, { status: 'Accepted' }, tech)).status, 403);
  // A technician sees every session of the assigned home, not only their own card's
  assert.ok((await srv.api('GET', `/api/sessions?homeId=${homeA.id}`, undefined, tech)).data.some(s => s.idTag === 'TAG-A'));
  // The Pi only knows admin / read / driver: a technician's pass says admin. On site it opens any
  // Pi (no list), and carries every approved Pi's key so the app can check the Pi is genuine;
  // remote access above stays limited to their homes
  const { publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  const raw = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]).toString('base64');
  const pass = await srv.api('POST', '/api/pass', { app_key: raw }, tech);
  assert.equal(JSON.parse(Buffer.from(pass.data.pass, 'base64')).role, 'admin');
  assert.equal(JSON.parse(Buffer.from(pass.data.pass, 'base64')).chargers, undefined);
  assert.ok(pass.data.devices.some(d => d.serial === 'PI0001'));
  assert.ok(pass.data.devices.every(d => d.status === 'approved' || d.status === 'pending'));

  // Viewer: sees, cannot change; its pass is read-only on the Pi
  const viewerPass = await srv.api('POST', '/api/pass', { app_key: raw }, reader);
  assert.equal(JSON.parse(Buffer.from(viewerPass.data.pass, 'base64')).role, 'read');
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
  let r = await cmd(driverA, homeA, { cmd: 'cpms.car_profile_save', profile: { name: 'Ioniq', maxKw: 7.4, phases: 1 } });
  assert.equal(r.data.ok, true, r.data.msg);
  r = await cmd(driverA, homeA, { cmd: 'cpms.car_profiles' });
  const car = r.data.data.profiles.find(p => p.name === 'Ioniq');
  assert.ok(car, 'saved car is listed');

  simA1.received.length = 0;
  r = await cmd(driverA, homeA, { cmd: 'cpms.car_profile_apply', id: car.id, charge_point: 'A1' });
  assert.equal(r.data.ok, true, r.data.msg);
  // In amps for the car's phases: 7.4 kW single-phase = 32.2 A
  const sent = simA1.received.find(x => x.action === 'SetChargingProfile').payload.csChargingProfiles;
  assert.deepEqual(sent.chargingSchedule.chargingSchedulePeriod, [{ startPeriod: 0, limit: 32.2, numberPhases: 1 }]);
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

test('solar reaches the session charging now, in amps, and pauses under 6 A per phase', async () => {
  const start = await cmd(driverA, homeA, { cmd: 'driver.start', charge_point: 'A1' });
  assert.equal(start.data.ok, true, start.data.msg);
  await until(async () => (await cmd(driverA, homeA, { cmd: 'driver.status' })).data.data.charge_points.find(c => c.id === 'A1').state === 'charging_you');
  const tx = simA1.transactionId;
  const profiles = () => simA1.received.filter(x => x.action === 'SetChargingProfile').map(x => x.payload.csChargingProfiles);

  simA1.received.length = 0;
  assert.equal((await srv.api('POST', `/api/homes/${homeA.id}/solar`, { enabled: true, mode: 'manual', houseKw: 0 }, admin)).status, 200);
  await srv.api('POST', `/api/homes/${homeA.id}/solar/manual`, { kw: 20 }, admin);
  // Switching solar on sends 0 first (manual starts at 0 kW): wait for, and look at, the answer to the 20 kW
  await until(() => profiles().some(c => c.chargingProfileId === 21 && c.chargingSchedule.chargingSchedulePeriod[0].limit > 0));
  const later = profiles().findLast(c => c.chargingProfileId === 20), now = profiles().findLast(c => c.chargingProfileId === 21);
  assert.equal(later.chargingProfilePurpose, 'TxDefaultProfile');
  assert.equal(later.chargingSchedule.chargingRateUnit, 'A');
  assert.ok(later.chargingSchedule.chargingSchedulePeriod[0].limit >= 6);
  assert.equal(now.chargingProfilePurpose, 'TxProfile');
  assert.equal(now.transactionId, tx);
  assert.equal(now.stackLevel, 1, 'solar still wins over the session limit');
  assert.deepEqual(now.chargingSchedule, later.chargingSchedule);
  // It expires, so a charger paused for lack of sun does not stay paused if SolGrid goes quiet
  assert.equal(now.chargingProfileKind, 'Absolute');
  assert.equal(now.chargingSchedule.duration, 15 * 60);
  assert.ok(Math.abs(Date.parse(now.chargingSchedule.startSchedule) - Date.now()) < 60_000);

  // Too little sun for 6 A per phase: pause, not a limit the charger would ignore
  simA1.received.length = 0;
  await srv.api('POST', `/api/homes/${homeA.id}/solar/manual`, { kw: 1 }, admin);
  await until(() => profiles().some(c => c.chargingProfileId === 21));
  assert.deepEqual(profiles().map(c => c.chargingSchedule.chargingSchedulePeriod[0].limit), [0, 0]);

  // Turning solar off clears both
  simA1.received.length = 0;
  await srv.api('POST', `/api/homes/${homeA.id}/solar/clear`, undefined, admin);
  await until(() => simA1.received.filter(x => x.action === 'ClearChargingProfile').length === 2);
  assert.deepEqual(simA1.received.filter(x => x.action === 'ClearChargingProfile').map(x => x.payload.id).sort(), [20, 21]);
  await cmd(driverA, homeA, { cmd: 'driver.stop', charge_point: 'A1' });
  await until(async () => (await cmd(driverA, homeA, { cmd: 'driver.status' })).data.data.charge_points.find(c => c.id === 'A1').state === 'available');
});

test('the live meter keeps the last reading, per phase', async () => {
  await simA1.call('MeterValues', {
    connectorId: 1,
    meterValue: [{ timestamp: '2026-10-20T08:00:00.000Z', sampledValue: [
      { value: '231.2', unit: 'V', measurand: 'Voltage', phase: 'L1-N' },
      { value: '15.9', unit: 'A', measurand: 'Current.Import', phase: 'L1' },
      { value: '3600', unit: 'W', measurand: 'Power.Active.Import' },
    ] }],
  });
  const r = await cmd(admin, homeA, { cmd: 'ocpp.meter', charge_point: 'A1' });
  assert.equal(r.data.ok, true, r.data.msg);
  assert.deepEqual(r.data.data.reading.phases.L1, { voltage: 231.2, current: 15.9 });
  assert.equal(r.data.data.reading.total.power_kw, 3.6);
});
