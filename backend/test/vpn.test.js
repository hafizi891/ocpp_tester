'use strict';

// An approved Pi asks for its VPN key, signed with its device key; the server gets a
// single-use, tagged key from Headscale (a fake one here) and hands it over.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const http = require('http');
const { startServer } = require('./helpers');

let srv, admin, fake, calls = [], keyNo = 0, nodeCalls = 0;

function newPi(serial) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  const raw = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]).toString('base64');
  const header = (purpose = 'vpn-key') => {
    const ts = Math.floor(Date.now() / 1000);
    const sig = crypto.sign('sha256', Buffer.from(`cpms-pi-v1|${purpose}|${serial}|${ts}|`), privateKey).toString('base64');
    return `v1 ${serial} ${ts} ${sig}`;
  };
  return { serial, raw, header };
}

const askKey = (header) => fetch(`${srv.base}/api/pi/vpn-key`, { method: 'POST', headers: header ? { 'X-CPMS-Pi': header } : {} })
  .then(async r => ({ status: r.status, data: await r.json() }));

test.before(async () => {
  fake = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'GET' && req.url === '/api/v1/node') {
        nodeCalls++;
        return res.end(JSON.stringify({ nodes: [
          { name: 'charger-vpn001', online: true, ipAddresses: ['100.64.0.9', 'fd7a::9'], lastSeen: '2026-10-20T03:00:00Z', tags: ['tag:customer-pi'] },
          // Same hostname but not a Pi's tag (an admin laptop named like a Pi): ignored
          { name: 'charger-other', online: true, ipAddresses: ['100.64.0.10'], tags: ['tag:admin'] },
        ] }));
      }
      calls.push({ path: req.url, auth: req.headers.authorization, body: JSON.parse(body || '{}') });
      res.end(JSON.stringify({ preAuthKey: { key: `hskey-auth-test${++keyNo}`, reusable: false } }));
    });
  });
  await new Promise(r => fake.listen(0, '127.0.0.1', r));
  srv = await startServer({
    HEADSCALE_URL: `http://127.0.0.1:${fake.address().port}`, HEADSCALE_API_KEY: 'hs-api-key', HEADSCALE_USER_ID: '7',
  });
  admin = await srv.login('boss', 'boss-password-123');
});

test.after(async () => {
  await srv.stop();
  fake.close();
});

test('only an approved Pi in a home, signed with its own key, gets a VPN key', async () => {
  const env = (await srv.api('GET', '/api/setup', undefined, admin)).data.backendEnv;
  const token = /BLE_WIFI_REGISTER_TOKEN="([^"]+)"/.exec(env)[1];
  const pi = newPi('VPNPI001');
  const reg = await fetch(`${srv.base}/api/devices/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ serial: pi.serial, public_key: pi.raw, name: 'CP-0001' }),
  });
  assert.equal(reg.status, 201);

  assert.equal((await askKey()).status, 401);
  assert.equal((await askKey(pi.header())).status, 401, 'pending Pi');
  assert.equal((await askKey(newPi('VPNPI001').header())).status, 401, 'same serial, another key');
  assert.equal((await askKey(pi.header('auth-list'))).status, 401, 'signature for another purpose');
  assert.equal(calls.length, 0);

  const home = (await srv.api('POST', '/api/homes', { name: 'VPN home' }, admin)).data;
  await srv.api('POST', `/api/devices/${pi.serial}/approve`, { homeId: home.id }, admin);

  const r = await askKey(pi.header());
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.authKey, 'hskey-auth-test1');
  assert.match(r.data.loginServer, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, '/api/v1/preauthkey');
  assert.equal(calls[0].auth, 'Bearer hs-api-key');
  assert.equal(calls[0].body.user, '7');
  assert.equal(calls[0].body.reusable, false);
  assert.equal(calls[0].body.ephemeral, false);
  assert.deepEqual(calls[0].body.aclTags, ['tag:customer-pi']);
  const left = (Date.parse(calls[0].body.expiration) - Date.now()) / 60000;
  assert.ok(left > 50 && left <= 61, `key lives about an hour (${left} min)`);

  // Asking again while the key is fresh gives the same key, without a new one from Headscale
  assert.equal((await askKey(pi.header())).data.authKey, 'hskey-auth-test1');
  assert.equal(calls.length, 1);

  const log = (await srv.api('GET', '/api/audit', undefined, admin)).data;
  assert.ok(log.some(e => e.action === 'device.vpn_key' && e.detail.serial === pi.serial));
});

test('the site list shows whether each Pi is on the VPN, asking Headscale at most once a minute', async () => {
  const env = (await srv.api('GET', '/api/setup', undefined, admin)).data.backendEnv;
  const token = /BLE_WIFI_REGISTER_TOKEN="([^"]+)"/.exec(env)[1];
  for (const [serial, hostname] of [['VPNPI002', 'charger-vpn001'], ['VPNPI003', 'charger-other']]) {
    const reg = await fetch(`${srv.base}/api/devices/register`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ serial, public_key: newPi(serial).raw, name: 'CP', hostname }),
    });
    assert.equal(reg.status, 201);
    const home = (await srv.api('POST', '/api/homes', { name: `Home ${serial}` }, admin)).data;
    await srv.api('POST', `/api/devices/${serial}/approve`, { homeId: home.id }, admin);
  }
  const sites = (await srv.api('GET', '/api/sites', undefined, admin)).data.sites;
  const vpnOf = serial => sites.find(s => s.serial === serial).pi.vpn;
  assert.deepEqual(vpnOf('VPNPI002'), { joined: true, online: true, ip: '100.64.0.9', last_seen: '2026-10-20T03:00:00Z' });
  assert.deepEqual(vpnOf('VPNPI003'), { joined: false, online: false, ip: '', last_seen: null });
  assert.equal(vpnOf('VPNPI001').joined, false, 'registered without a hostname: not matched');
  await srv.api('GET', '/api/sites', undefined, admin);
  assert.equal(nodeCalls, 1);

  // Technicians see it for their homes; a homeowner of the same home does not
  const homeId = sites.find(s => s.serial === 'VPNPI002').home_id;
  for (const [username, role] of [['vpntech', 'technician'], ['vpnowner', 'driver']]) {
    const r = await srv.api('POST', '/api/users', { username, role, homes: [homeId], password: `${username}-password` }, admin);
    assert.equal(r.status, 201, JSON.stringify(r.data));
  }
  const siteFor = async username => (await srv.api('GET', '/api/sites', undefined, await srv.login(username, `${username}-password`)))
    .data.sites.find(s => s.serial === 'VPNPI002');
  assert.equal((await siteFor('vpntech')).pi.vpn.ip, '100.64.0.9');
  assert.equal((await siteFor('vpnowner')).pi.vpn, null);
});
