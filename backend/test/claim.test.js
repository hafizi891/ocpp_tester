'use strict';

// A technician sets up a new Pi at the house: the home is made from the Lee number,
// the Pi is approved into it, and the home is linked to that technician.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { startServer } = require('./helpers');

let srv, admin, tech, tech2, driver, regToken;

const rawKey = () => {
  const jwk = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ format: 'jwk' });
  return Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]).toString('base64');
};
const register = serial => fetch(`${srv.base}/api/devices/register`, {
  method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${regToken}` },
  body: JSON.stringify({ serial, public_key: rawKey(), name: `CP-${serial.slice(-4)}` }),
});
const passFor = async token => {
  const r = await srv.api('POST', '/api/pass', { app_key: rawKey() }, token);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return { ...r.data, body: JSON.parse(Buffer.from(r.data.pass, 'base64')) };
};
const claim = (token, serial, body) => srv.api('POST', `/api/devices/${serial}/claim`, body, token);

test.before(async () => {
  srv = await startServer();
  admin = await srv.login('boss', 'boss-password-123');
  const env = (await srv.api('GET', '/api/setup', undefined, admin)).data.backendEnv;
  regToken = /BLE_WIFI_REGISTER_TOKEN="([^"]+)"/.exec(env)[1];

  const existing = (await srv.api('POST', '/api/homes', { name: 'Existing', leeNumber: 'l-exist' }, admin)).data;
  for (const [username, role, homes] of [['tech1', 'technician', []], ['tech2', 'technician', []], ['owner1', 'driver', [existing.id]]]) {
    const r = await srv.api('POST', '/api/users', { username, role, homes, password: `${username}-password` }, admin);
    assert.equal(r.status, 201, JSON.stringify(r.data));
  }
  tech = await srv.login('tech1', 'tech1-password');
  tech2 = await srv.login('tech2', 'tech2-password');
  driver = await srv.login('owner1', 'owner1-password');
  for (const s of ['PI0100', 'PI0200', 'PI0300']) assert.equal((await register(s)).status, 201);
});

test.after(() => srv.stop());

test('a technician\'s pass opens any Pi, including ones not set up yet; a homeowner\'s only theirs', async () => {
  const p = await passFor(tech);
  assert.equal(p.body.chargers, undefined, 'no list: the Pi accepts a technician at any house');
  assert.deepEqual(p.devices.map(x => x.serial).sort(), ['PI0100', 'PI0200', 'PI0300']);
  const d = p.devices.find(x => x.serial === 'PI0100');
  assert.equal(d.status, 'pending');
  assert.match(d.fingerprint, /^[0-9a-f]{16}$/);
  assert.deepEqual((await passFor(driver)).body.chargers, []);
});

test('the Lee number is checked before anything is made', async () => {
  assert.equal((await claim(driver, 'PI0100', { leeNumber: 'L-1' })).status, 403);
  assert.equal((await claim(tech, 'PI0100', {})).status, 400);
  assert.equal((await claim(tech, 'PI0100', { leeNumber: 'L#1' })).status, 400);
  assert.equal((await claim(tech, 'NOPE01', { leeNumber: 'L-1' })).status, 404);
  // Another home already has it (stored upper case, so any case matches)
  const taken = await claim(tech, 'PI0100', { leeNumber: ' L-EXIST ' });
  assert.equal(taken.status, 409);
  assert.match(taken.data.error, /already set up/);
  assert.equal((await srv.api('GET', '/api/devices', undefined, admin)).data.devices.find(d => d.serial === 'PI0100').status, 'pending');
});

test('a technician claims a Pi: home made, Pi approved into it, home linked to them only', async () => {
  const r = await claim(tech, 'PI0100', { leeNumber: 'lee 0042', address: 'Jalan 1' });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.home.leeNumber, 'LEE 0042');
  assert.equal(r.data.home.name, 'Lee LEE 0042');
  assert.equal(r.data.home.address, 'Jalan 1');
  assert.equal(r.data.device.status, 'approved');
  assert.equal(r.data.device.homeId, r.data.home.id);

  assert.deepEqual((await srv.api('GET', '/api/homes', undefined, tech)).data.map(h => h.leeNumber), ['LEE 0042']);
  assert.deepEqual((await srv.api('GET', '/api/homes', undefined, tech2)).data, []);
  // The technician's site list shows the new home with its Lee number, Pi and chargers;
  // the app reaches it by the Pi's serial, and the next pass lists the Pi as set up
  const sites = (await srv.api('GET', '/api/sites', undefined, tech)).data.sites;
  assert.equal(sites.length, 1);
  assert.equal(sites[0].serial, 'PI0100');
  assert.equal(sites[0].lee_number, 'LEE 0042');
  assert.equal(sites[0].address, 'Jalan 1');
  assert.equal(sites[0].pi.serial, 'PI0100');
  assert.deepEqual(sites[0].chargers, []);
  assert.deepEqual((await srv.api('GET', '/api/sites', undefined, tech2)).data.sites, []);
  const p = await passFor(tech);
  assert.equal(p.devices.find(d => d.serial === 'PI0100').status, 'approved');
  // Another technician can still open it on site, but does not see the home in their list
  assert.equal((await passFor(tech2)).devices.find(d => d.serial === 'PI0100').status, 'approved');

  const log = (await srv.api('GET', '/api/audit', undefined, admin)).data;
  const entry = log.find(e => e.action === 'device.claimed');
  assert.equal(entry.actor, 'tech1');
  assert.deepEqual(entry.detail, { serial: 'PI0100', leeNumber: 'LEE 0042' });
});

test('a Pi that is set up, or a Lee number in use, cannot be claimed again', async () => {
  const again = await claim(tech2, 'PI0100', { leeNumber: 'L-NEW' });
  assert.equal(again.status, 409);
  assert.match(again.data.error, /already set up/);
  assert.equal((await claim(tech2, 'PI0200', { leeNumber: 'LEE 0042' })).status, 409);
  // Approved by staff in the dashboard (no home yet): not claimable either
  await srv.api('POST', '/api/devices/PI0300/approve', {}, admin);
  assert.equal((await claim(tech2, 'PI0300', { leeNumber: 'L-300' })).status, 409);
  assert.equal((await passFor(tech2)).devices.find(d => d.serial === 'PI0300').status, 'approved');
});

test('two claims of one Lee number at once: one wins', async () => {
  assert.equal((await register('PI0400')).status, 201);
  const [a, b] = await Promise.all([
    claim(tech, 'PI0200', { leeNumber: 'L-RACE' }),
    claim(tech2, 'PI0400', { leeNumber: 'L-RACE' }),
  ]);
  assert.deepEqual([a.status, b.status].sort(), [201, 409]);
  const loser = a.status === 409 ? 'PI0200' : 'PI0400';
  assert.equal((await srv.api('GET', '/api/devices', undefined, admin)).data.devices.find(d => d.serial === loser).status, 'pending');
});

test('staff can set and correct a Lee number; it stays unique', async () => {
  const h = (await srv.api('POST', '/api/homes', { name: 'Office made', leeNumber: 'L-500' }, admin)).data;
  assert.equal(h.leeNumber, 'L-500');
  assert.equal((await srv.api('POST', '/api/homes', { name: 'Dup', leeNumber: 'l-500' }, admin)).status, 409);
  assert.equal((await srv.api('PATCH', `/api/homes/${h.id}`, { leeNumber: 'L-EXIST' }, admin)).status, 409);
  assert.equal((await srv.api('PATCH', `/api/homes/${h.id}`, { leeNumber: 'L-501' }, admin)).data.leeNumber, 'L-501');
  assert.equal((await srv.api('PATCH', `/api/homes/${h.id}`, { name: 'Renamed' }, admin)).data.leeNumber, 'L-501');
  assert.equal((await srv.api('PATCH', `/api/homes/${h.id}`, { leeNumber: '' }, admin)).data.leeNumber, '');
  assert.equal((await srv.api('POST', '/api/homes', { name: 'Bad', leeNumber: 'L#5' }, admin)).status, 400);
});
