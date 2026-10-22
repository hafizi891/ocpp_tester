'use strict';

// Web terminal: a super admin's browser gets a shell on a Pi; the server SSHes to the Pi's VPN
// address (from Headscale, a fake one here) with its own key. The "Pi" is an SSH server in this
// test that answers the shell with a greeting and echoes what is typed.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const http = require('http');
const { io } = require('socket.io-client');
const { Server, utils } = require('ssh2');
const { startServer, until } = require('./helpers');

let srv, admin, fake, pi, piPort, hostKey = utils.generateKeyPairSync('ed25519').private;
const logins = [];

function startPi() {
  pi = new Server({ hostKeys: [hostKey] }, client => {
    client.on('authentication', ctx => {
      logins.push({ user: ctx.username, method: ctx.method });
      if (ctx.method !== 'publickey' || ctx.username !== 'piadmin') return ctx.reject(['publickey']);
      ctx.accept();
    });
    client.on('session', accept => {
      const session = accept();
      let size = null;
      session.on('pty', (ok, rej, info) => { size = `${info.cols}x${info.rows}`; ok?.(); });
      session.on('window-change', (ok, rej, info) => { size = `${info.cols}x${info.rows}`; ok?.(); });
      session.on('shell', ok => {
        const s = ok();
        s.write(`hello from pi ${size}\r\n`);
        s.on('data', d => {
          const text = d.toString();
          if (text === 'size\r') return s.write(`size ${size}\r\n`);
          if (text === 'exit\r') { s.exit(0); return s.end(); }
          s.write(`echo:${text}`);
        });
      });
    });
    client.on('error', () => {});
  });
  return new Promise(r => pi.listen(piPort || 0, '127.0.0.1', () => { piPort = pi.address().port; r(); }));
}

function newPiDevice(serial) {
  const { publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  return Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]).toString('base64');
}

// Opens a terminal; resolves with helpers once 'ready' or 'closed' arrives
function openTerminal(token, serial) {
  const socket = io(`${srv.base}/terminal`, { auth: { token }, transports: ['websocket'], reconnection: false });
  const out = { text: '', ready: null, closed: null, error: null, socket };
  socket.on('connect', () => socket.emit('open', { serial, cols: 100, rows: 30 }));
  socket.on('connect_error', e => { out.error = e.message; });
  socket.on('ready', r => { out.ready = r; });
  socket.on('data', d => { out.text += Buffer.from(d).toString(); });
  socket.on('closed', reason => { out.closed = reason; });
  return out;
}

test.before(async () => {
  await startPi();
  fake = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ nodes: [
      { name: 'charger-term1', online: true, ipAddresses: ['127.0.0.1'], tags: ['tag:customer-pi'] },
      { name: 'charger-term2', online: false, ipAddresses: ['127.0.0.2'], tags: ['tag:customer-pi'] },
    ] }));
  });
  await new Promise(r => fake.listen(0, '127.0.0.1', r));
  srv = await startServer({
    HEADSCALE_URL: `http://127.0.0.1:${fake.address().port}`, HEADSCALE_API_KEY: 'hs-api-key',
    PI_SSH_USER: 'piadmin', PI_SSH_PORT: String(piPort),
  });
  admin = await srv.login('boss', 'boss-password-123');

  const env = (await srv.api('GET', '/api/setup', undefined, admin)).data.backendEnv;
  const token = /BLE_WIFI_REGISTER_TOKEN="([^"]+)"/.exec(env)[1];
  for (const [serial, hostname] of [['TERMPI01', 'charger-term1'], ['TERMPI02', 'charger-term2'], ['TERMPI03', 'charger-none']]) {
    const reg = await fetch(`${srv.base}/api/devices/register`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ serial, public_key: newPiDevice(serial), name: 'CP', hostname }),
    });
    assert.equal(reg.status, 201);
    const home = (await srv.api('POST', '/api/homes', { name: `Home ${serial}` }, admin)).data;
    await srv.api('POST', `/api/devices/${serial}/approve`, { homeId: home.id }, admin);
  }
});

test.after(async () => {
  await srv.stop();
  fake.close();
  pi.close();
});

test('Setup shows the key and account the terminal signs in with', async () => {
  const t = (await srv.api('GET', '/api/setup', undefined, admin)).data.terminal;
  assert.match(t.publicKey, /^ssh-ed25519 AAAA\S+ solgrid-web-terminal$/);
  assert.equal(t.user, 'piadmin');
});

test('a super admin types into a shell on the Pi, and it is in the activity log', async () => {
  const t = openTerminal(admin, 'TERMPI01');
  await until(() => t.ready || t.closed);
  assert.deepEqual(t.ready, { host: '127.0.0.1', user: 'piadmin' }, t.closed);
  await until(() => t.text.includes('hello from pi 100x30'));
  assert.ok(logins.some(l => l.user === 'piadmin' && l.method === 'publickey'));

  t.socket.emit('input', 'ls\r');
  await until(() => t.text.includes('echo:ls'));
  t.socket.emit('resize', { cols: 120, rows: 40 });
  await new Promise(r => setTimeout(r, 200));
  t.socket.emit('input', 'size\r');
  await until(() => t.text.includes('size 120x40'));

  t.socket.emit('input', 'exit\r');
  await until(() => t.closed);
  assert.equal(t.closed, 'the shell ended');

  const log = await until(async () => {
    const l = (await srv.api('GET', '/api/audit', undefined, admin)).data;
    return l.some(e => e.action === 'pi.terminal_closed') && l;
  });
  assert.ok(log.some(e => e.action === 'pi.terminal_opened' && e.actor === 'boss' && e.detail.serial === 'TERMPI01'));
});

test('staff and technicians cannot open one', async () => {
  for (const role of ['staff', 'technician']) {
    const r = await srv.api('POST', '/api/users', { username: `term-${role}`, role, password: `term-${role}-password` }, admin);
    assert.equal(r.status, 201, JSON.stringify(r.data));
    const t = openTerminal(await srv.login(`term-${role}`, `term-${role}-password`), 'TERMPI01');
    await until(() => t.error);
    assert.match(t.error, /only a super admin/);
  }
  const t = openTerminal('not-a-token', 'TERMPI01');
  await until(() => t.error);
  assert.match(t.error, /sign in again/);
});

test('Pis that are offline, not on the VPN or unknown say so', async () => {
  for (const [serial, reason] of [['TERMPI02', /offline on the VPN/], ['TERMPI03', /not on the VPN yet/], ['NOSUCHPI', /unknown Pi/]]) {
    const t = openTerminal(admin, serial);
    await until(() => t.closed);
    assert.match(t.closed, reason);
  }
});

test('a Pi whose SSH host key changed is refused', async () => {
  pi.close();
  hostKey = utils.generateKeyPairSync('ed25519').private;
  await startPi();
  const t = openTerminal(admin, 'TERMPI01');
  await until(() => t.closed);
  assert.match(t.closed, /host key changed/);
  assert.equal(t.ready, null);
});
