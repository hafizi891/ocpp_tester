'use strict';

// Web terminal: a super admin opens a shell on a Pi from the dashboard. The server is the
// bastion (the Headscale ACL lets it, and only it, reach customer Pis on SSH), so it connects
// to the Pi's VPN address with its own key and relays the terminal over Socket.IO, namespace
// /terminal:
//   client -> 'open' { serial, cols, rows }, 'input' text, 'resize' { cols, rows }
//   server -> 'ready' { host, user }, 'data' bytes, 'closed' reason
//
// The key is a file in CPMS_DATA_DIR (like the signing key); its public half goes in the Pi's
// authorized_keys (Setup page). Each Pi's SSH host key is trusted on first use and pinned to the
// Pi's device key, so a reflashed Pi (new device key) starts over and nothing else can.

const fs   = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Client, utils } = require('ssh2');

const config  = require('./config');
const vpn     = require('./vpn');
const devices = require('./db/devices');
const misc    = require('./db/misc');
const { userForToken } = require('./auth/sessions');
const { can } = require('./auth/permissions');

const KEY_FILE = path.join(config.dataDir, 'terminal-key');
const HOST_KEYS = 'terminal_host_keys';
const IDLE_MS = 15 * 60 * 1000;
const PER_USER = 3;

let key = null;   // { private, public }

function load(log) {
  if (fs.existsSync(KEY_FILE)) {
    key = { private: fs.readFileSync(KEY_FILE, 'utf8'), public: fs.readFileSync(`${KEY_FILE}.pub`, 'utf8').trim() };
    return;
  }
  fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  const pair = utils.generateKeyPairSync('ed25519', { comment: 'solgrid-web-terminal' });
  fs.writeFileSync(KEY_FILE, pair.private, { mode: 0o600 });
  fs.writeFileSync(`${KEY_FILE}.pub`, `${pair.public}\n`);
  key = { private: pair.private, public: pair.public.trim() };
  log(`Created the web terminal key in ${KEY_FILE}. Add ${KEY_FILE}.pub to the Pis' authorized_keys.`);
}

const publicKey = () => key?.public || '';

// Trust on first use, per Pi and device key. Answers null when the key matches or is new.
async function checkHostKey(device, hostKey) {
  const seen = (await misc.getSetting(HOST_KEYS)) || {};
  const slot = `${device.serial}:${device.fingerprint}`;
  const fp = `SHA256:${crypto.createHash('sha256').update(hostKey).digest('base64').replace(/=+$/, '')}`;
  if (!seen[slot]) {
    await misc.setSetting(HOST_KEYS, { ...seen, [slot]: fp });
    return null;
  }
  return seen[slot] === fp ? null : `the Pi's SSH host key changed (now ${fp}); refused in case it is not the Pi`;
}

function sshProblem(err) {
  if (err.level === 'client-authentication') return `the Pi did not accept the server's key: add it to ~${config.terminal.user}/.ssh/authorized_keys on the Pi (Setup page)`;
  if (err.code === 'ECONNREFUSED') return 'the Pi refused the connection (is SSH running?)';
  if (err.level === 'client-timeout' || err.code === 'ETIMEDOUT' || err.code === 'EHOSTUNREACH') return 'the Pi did not answer over the VPN';
  return err.message;
}

function attachTerminal(io, { log }) {
  const ns = io.of('/terminal');
  const open = new Map();   // username -> count

  ns.use((socket, next) => {
    userForToken(String(socket.handshake.auth?.token || ''))
      .then(user => {
        if (!user) return next(new Error('sign in again'));
        if (user.apiKey || !can(user, 'pis.terminal')) return next(new Error('only a super admin can open a terminal on a Pi'));
        socket.data.user = user;
        socket.data.token = String(socket.handshake.auth.token);
        next();
      })
      .catch(() => next(new Error('server error')));
  });

  ns.on('connection', socket => {
    const user = socket.data.user;
    let ssh = null, stream = null, device = null, opened = 0, idle = null, done = false;

    const close = reason => {
      if (done) return;
      done = true;
      clearTimeout(idle);
      clearInterval(check);
      if (opened) {
        open.set(user.username, (open.get(user.username) || 1) - 1);
        misc.audit(user.username, 'pi.terminal_closed', { serial: device.serial, minutes: Math.round((Date.now() - opened) / 60000), reason }, device.homeId).catch(() => {});
      }
      ssh?.end();
      socket.emit('closed', reason);
      socket.disconnect(true);
    };
    const touch = () => {
      clearTimeout(idle);
      idle = setTimeout(() => close('closed after 15 minutes without typing'), IDLE_MS);
    };

    // Signed out, password changed or no longer a super admin: the terminal goes too
    const check = setInterval(() => {
      userForToken(socket.data.token)
        .then(now => { if (!now || !can(now, 'pis.terminal')) close('your session ended'); })
        .catch(() => {});
    }, 60_000);

    socket.on('open', async ({ serial, cols, rows } = {}) => {
      if (ssh || done) return;
      ssh = new Client();
      try {
        device = await devices.get(String(serial || ''));
        if (!device || device.status !== 'approved') return close('unknown Pi');
        if (!vpn.enabled()) return close('the VPN is not set up on this server (HEADSCALE_URL)');
        if ((open.get(user.username) || 0) >= PER_USER) return close(`you already have ${PER_USER} terminals open`);
        const node = (await vpn.piNodes())?.get(device.hostname);
        if (!node) return close('this Pi is not on the VPN yet');
        if (!node.online) return close('this Pi is offline on the VPN');

        let hostProblem = null;
        ssh.on('ready', () => {
          ssh.shell({ term: 'xterm-256color', cols: Number(cols) || 80, rows: Number(rows) || 24 }, (err, s) => {
            if (err) return close(`no shell: ${err.message}`);
            stream = s;
            opened = Date.now();
            open.set(user.username, (open.get(user.username) || 0) + 1);
            misc.audit(user.username, 'pi.terminal_opened', { serial: device.serial, ip: node.ip }, device.homeId).catch(() => {});
            log(`terminal: ${user.username} on ${device.serial} (${node.ip})`);
            socket.emit('ready', { host: node.ip, user: config.terminal.user });
            touch();
            s.on('data', d => socket.emit('data', d));
            s.stderr.on('data', d => socket.emit('data', d));
            s.on('close', () => close('the shell ended'));
          });
        });
        ssh.on('error', err => close(hostProblem || `could not connect: ${sshProblem(err)}`));
        ssh.on('close', () => close('the connection to the Pi closed'));
        ssh.connect({
          host: node.ip,
          port: config.terminal.port,
          username: config.terminal.user,
          privateKey: key.private,
          readyTimeout: 15_000,
          keepaliveInterval: 30_000,
          hostVerifier: (hostKey, verify) => {
            checkHostKey(device, hostKey)
              .then(problem => { hostProblem = problem; verify(!problem); })
              .catch(() => verify(false));
          },
        });
      } catch (err) {
        log(`terminal: ${err.message}`);
        close('server error');
      }
    });

    socket.on('input', text => {
      if (!stream || typeof text !== 'string') return;
      touch();
      stream.write(text);
    });
    socket.on('resize', ({ cols, rows } = {}) => {
      const c = Number(cols), r = Number(rows);
      if (stream && c > 0 && r > 0 && c < 1000 && r < 1000) stream.setWindow(r, c, 0, 0);
    });
    socket.on('disconnect', () => close('the browser closed the terminal'));
  });

  return { close: () => ns.disconnectSockets(true) };
}

module.exports = { load, publicKey, attachTerminal };
