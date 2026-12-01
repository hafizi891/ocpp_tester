'use strict';

// Starts the real server on a fresh database for one test file.
// Needs a Postgres the tests can create databases in: TEST_DATABASE_ADMIN_URL
// (default postgres://cpms:cpms@127.0.0.1:5433/postgres).

const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { Client } = require('pg');

const ADMIN_URL = process.env.TEST_DATABASE_ADMIN_URL || 'postgres://cpms:cpms@127.0.0.1:5433/postgres';

async function startServer(extraEnv = {}) {
  const dbName = `cpms_test_${crypto.randomBytes(4).toString('hex')}`;
  const admin = new Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${dbName}`);
  await admin.end();

  // A port the OS says is free right now. A random pick could collide with another test file's
  // server running in parallel, which made whole files fail now and then.
  const port = await new Promise((resolve, reject) => {
    const probe = net.createServer().once('error', reject);
    probe.listen(0, '127.0.0.1', () => { const p = probe.address().port; probe.close(() => resolve(p)); });
  });
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpms-test-'));
  const dbUrl = ADMIN_URL.replace(/\/[^/]*$/, `/${dbName}`);
  const env = {
    ...process.env,
    PORT: String(port), HOST: '127.0.0.1',
    PUBLIC_URL: `http://127.0.0.1:${port}`,
    DATABASE_URL: dbUrl,
    FRONTEND_DIR: path.join(dataDir, 'no-frontend'),
    BOOTSTRAP_ADMIN: 'boss', BOOTSTRAP_ADMIN_PASSWORD: 'boss-password-123',
    COMMAND_REPLY_TIMEOUT_S: '3', CMD_PENDING_TTL_S: '300',
    ...extraEnv,
  };
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', d => { output += d; });
  child.stderr.on('data', d => { output += d; });

  const base = `http://127.0.0.1:${port}`;
  // A cold start can take several seconds (first run, virus scan of node); wait up to 30 s
  let up = false;
  for (let i = 0; i < 300 && !up; i++) {
    try {
      up = (await fetch(`${base}/api/health`)).ok;
    } catch { /* not up yet */ }
    if (child.exitCode !== null) throw new Error(`server exited:\n${output}`);
    if (!up) await new Promise(r => setTimeout(r, 100));
  }
  if (!up) {
    child.kill('SIGTERM');
    throw new Error(`server did not start within 30 s:\n${output}`);
  }

  async function api(method, url, body, token) {
    const res = await fetch(`${base}${url}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let data = null;
    try { data = await res.json(); } catch { /* empty */ }
    return { status: res.status, data };
  }

  async function login(username, password) {
    const r = await api('POST', '/api/login', { username, password });
    if (r.status !== 200) throw new Error(`login ${username}: ${r.status} ${JSON.stringify(r.data)}`);
    return r.data.token;
  }

  async function stop() {
    child.kill('SIGTERM');
    await new Promise(r => (child.exitCode !== null ? r() : child.once('exit', r)));
    const a = new Client({ connectionString: ADMIN_URL });
    await a.connect();
    await a.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await a.end();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }

  return { base, ocppUrl: `ws://127.0.0.1:${port}/ocpp`, api, login, stop, dbUrl, dataDir, output: () => output };
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// Polls fn until it returns a truthy value
async function until(fn, { timeout = 5000, every = 50 } = {}) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    last = await fn();
    if (last) return last;
    await sleep(every);
  }
  throw new Error(`condition not met within ${timeout} ms (last: ${JSON.stringify(last)})`);
}

// Just enough SMTP for nodemailer: no TLS, no auth
function smtpSink() {
  const messages = [];
  const server = net.createServer(socket => {
    let mail = null, data = null, buffer = '';
    socket.write('220 sink ready\r\n');
    socket.on('data', chunk => {
      buffer += chunk.toString('utf8');
      let i;
      while ((i = buffer.indexOf('\r\n')) >= 0) {
        const line = buffer.slice(0, i);
        buffer = buffer.slice(i + 2);
        if (data !== null) {
          if (line === '.') { messages.push({ ...mail, data: data.join('\n') }); data = null; mail = null; socket.write('250 queued\r\n'); }
          else data.push(line.startsWith('..') ? line.slice(1) : line);
          continue;
        }
        const cmd = line.slice(0, 4).toUpperCase();
        if (cmd === 'EHLO' || cmd === 'HELO') socket.write('250-sink\r\n250 8BITMIME\r\n');
        else if (cmd === 'MAIL') { mail = { from: line, to: [] }; socket.write('250 ok\r\n'); }
        else if (cmd === 'RCPT') { mail.to.push(line.replace(/^RCPT TO:\s*/i, '').replace(/[<>]/g, '')); socket.write('250 ok\r\n'); }
        else if (cmd === 'DATA') { data = []; socket.write('354 go on\r\n'); }
        else if (cmd === 'QUIT') { socket.end('221 bye\r\n'); }
        else socket.write('250 ok\r\n');
      }
    });
    socket.on('error', () => {});
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, messages })));
}

module.exports = { startServer, sleep, until, smtpSink };
