'use strict';

// SolGrid server: OCPP 1.6J central system, REST API, live updates and the dashboard
// for every home on one server.
//
//   /ocpp/<charger-id>   chargers (WebSocket, Basic Auth)
//   /api/*               REST API (Bearer session token)
//   /socket.io/          live updates (session token)
//   /                    dashboard (frontend/dist)

const fs      = require('fs');
const http    = require('http');
const path    = require('path');
const express = require('express');
const { Server }          = require('socket.io');
const { WebSocketServer } = require('ws');

const config   = require('./config');
const { pool } = require('./db/pool');
const { migrate } = require('./db/migrate');
const misc     = require('./db/misc');
const users    = require('./db/users');
const ocppDb   = require('./db/ocpp');
const emailCodes = require('./db/emailCodes');
const sessions = require('./auth/sessions');
const { hashPassword, newPassword, clientIp } = require('./auth/crypto');
const { requireUser } = require('./auth/access');
const { OcppHub, chargerIdFromPath } = require('./ocpp/hub');
const { LoadManager }  = require('./ocpp/loadManager');
const { PendingChargers } = require('./ocpp/pending');
const { ApiSolar } = require('./ocpp/apiSolar');
const { Operations } = require('./operations');
const pendingDb = require('./db/pendingChargers');
const { CardSync }     = require('./ocpp/cardSync');
const { attachLive }   = require('./live');
const { wrap, errorHandler } = require('./api/util');

const log = (...a) => console.log(`${new Date().toISOString()} ${a.join(' ')}`);

// Public WebSocket address chargers use: https://x -> wss://x/ocpp
const ocppUrl = `${config.publicUrl.replace(/^http/, 'ws')}/ocpp`;

// First start: create the admin named in BOOTSTRAP_ADMIN, so someone can sign in
async function ensureAdmin() {
  const counts = await users.countByRole();
  if (counts.superadmin > 0) return;
  if (!config.bootstrapAdmin) {
    log('No admin account yet. Set BOOTSTRAP_ADMIN (and BOOTSTRAP_ADMIN_PASSWORD) or run: node scripts/user.js add <name> --role admin');
    return;
  }
  const password = config.bootstrapPassword || newPassword();
  await users.create({ username: config.bootstrapAdmin, role: 'superadmin', passwordHash: hashPassword(password) });
  await misc.audit('', 'user.created', { username: config.bootstrapAdmin, role: 'superadmin', bootstrap: true });
  log(`Created admin ${config.bootstrapAdmin}${config.bootstrapPassword ? '' : ` with password ${password} (shown once)`}`);
}

function securityHeaders(req, res, next) {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'Cross-Origin-Opener-Policy': 'same-origin',
  });
  next();
}

const DASHBOARD_CSP = "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; "
  + "connect-src 'self' ws: wss:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

async function main() {
  await migrate(log);
  await ensureAdmin();

  const hub = new OcppHub({ log });
  await hub.init();
  const homeownerInbox=require('./db/homeownerNotifications').attach(hub,log);
  const load = new LoadManager(hub, log);
  await load.init();
  const cardSync = new CardSync({ hub, log, delayMs: config.cardSyncDelayS * 1000 }).start();
  const pending = new PendingChargers({ hub, log });
  const feed = new ApiSolar({ load, log }).start();
  const operations = new Operations({ hub, load, log }).start();
  const chargingGoals = new (require('./ocpp/goals').ChargingGoals)({ hub, log }).start();
  // Off until FIREBASE_SERVICE_ACCOUNT_FILE points to a Firebase service account
  const push = new (require('./push').PushDelivery)({ log }).start();

  const ctx = {
    hub, load, feed, operations, cardSync, pending, log, ocppUrl, push,
    publicUrl: config.publicUrl,
    defaultMaxKw: config.defaultChargerMaxKw,
  };

  // ----------------------------------------------------------- HTTP
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy ? 1 : false);
  app.use(securityHeaders);
  app.use(express.json({ limit: '64kb' }));

  app.get('/api/health', wrap(async (req, res) => {
    await pool.query('SELECT 1');
    res.set('Cache-Control', 'no-store').json({ ok: true, chargersOnline: hub.list().filter(c => c.connectionState === 'connected').length });
  }));
  app.use('/api', (req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  app.use('/api', require('./api/auth')(ctx));
  app.use('/api', require('./api/account')(ctx));
  app.use('/api', requireUser);
  // A meter key only sends its home's meter readings; it sees nothing else
  app.use('/api', (req, res, next) => (req.user.role === 'meter' && !/^\/homes\/\d+\/load\/reading$/.test(req.path)
    ? res.status(403).json({ error: 'a meter key can only send meter readings' }) : next()));
  app.use('/api', require('./api/sites')(ctx));
  app.use('/api', require('./api/homes')(ctx));
  app.use('/api', require('./api/homeowner')(ctx));
  app.use('/api', require('./api/operations')(ctx));
  app.use('/api', require('./api/chargingGoals')(ctx));
  app.use('/api', require('./api/admin')(ctx));
  app.use('/api', (req, res) => res.status(404).json({ error: 'not found' }));

  // Dashboard: hashed assets cache forever, index.html never
  if (fs.existsSync(path.join(config.frontendDir, 'index.html'))) {
    app.use(express.static(config.frontendDir, {
      index: false,
      setHeaders: (res, file) => res.set('Cache-Control', file.includes(`${path.sep}assets${path.sep}`) ? 'public, max-age=31536000, immutable' : 'no-cache'),
    }));
    app.get('*', (req, res) => {
      res.set({ 'Cache-Control': 'no-cache', 'Content-Security-Policy': DASHBOARD_CSP }).sendFile(path.join(config.frontendDir, 'index.html'));
    });
  } else {
    log(`Dashboard not built (${config.frontendDir} missing): run npm run build in frontend/`);
  }
  app.use(errorHandler(log));

  const server = http.createServer(app);
  server.headersTimeout = 20_000;
  server.requestTimeout = 120_000;

  // ----------------------------------------------------------- live updates
  // destroyUpgrade off: engine.io would otherwise close OCPP upgrades still waiting on authentication
  const io = new Server(server, { serveClient: false, maxHttpBufferSize: 16 * 1024, destroyUpgrade: false });
  const live = attachLive(io, { hub, log });
  pending.on('changed', () => io.to('staff').emit('pending'));

  // ----------------------------------------------------------- OCPP
  const ocppServer = new WebSocketServer({
    noServer: true,
    maxPayload: 64 * 1024,
    // OCPP 1.6J: answer with the subprotocol the charger asked for; chargers that ask none still connect
    handleProtocols: protocols => (protocols.has('ocpp1.6') ? 'ocpp1.6' : false),
  });

  server.on('upgrade', (request, socket, head) => {
    const { pathname } = new URL(request.url, 'http://localhost');
    if (pathname.startsWith('/socket.io/')) return;   // socket.io handles its own upgrades
    if (!(pathname === '/ocpp' || pathname.startsWith('/ocpp/'))) return socket.destroy();
    socket.on('error', () => {});
    hub.authenticate(request, pathname)
      .then(charger => ocppServer.handleUpgrade(request, socket, head, ws => hub.attach(ws, charger, request)))
      .catch(async err => {
        // An unknown ID waits on hold for staff to approve it (ocpp/pending.js)
        const id = chargerIdFromPath(pathname);
        if (err.status === 404 && id && await pending.admit(request, id).catch(() => false)) {
          return ocppServer.handleUpgrade(request, socket, head, ws => pending.attach(ws, id, request));
        }
        const status = err.status === 404 ? '404 Not Found' : err.status === 401 ? '401 Unauthorized' : '500 Internal Server Error';
        const who = clientIp(request);
        log(`OCPP refused ${pathname} from ${who}: ${err.message}`);
        socket.end(`HTTP/1.1 ${status}\r\n${err.status === 401 ? 'WWW-Authenticate: Basic realm="ocpp"\r\n' : ''}Connection: close\r\nContent-Length: 0\r\n\r\n`);
      })
      // Last guard: anything unexpected while handling one connection closes that connection only.
      // An unhandled rejection here would stop the whole process (Node 22).
      .catch(err => {
        log(`OCPP upgrade ${pathname}: ${err.message}`);
        socket.destroy();
      });
  });

  // ----------------------------------------------------------- timers
  const timers = [
    setInterval(() => hub.heartbeat(), 30_000),
    setInterval(() => {
      ocppDb.prune(config.messageRetentionDays).catch(err => log(`prune: ${err.message}`));
      sessions.pruneExpired().catch(() => {});
      emailCodes.pruneExpired().catch(() => {});
      misc.pruneAudit().catch(() => {});
      pendingDb.prune().catch(() => {});
    }, 3600_000),
  ];

  server.listen(config.port, config.host, () => {
    log(`SolGrid listening on ${config.host}:${config.port}`);
    log(`Public URL ${config.publicUrl}; chargers connect to ${ocppUrl}/<charger-id>`);
    if (!config.publicUrl.startsWith('https://')) log('WARNING: PUBLIC_URL is not https. Use plain HTTP only for local testing.');
  });

  // ----------------------------------------------------------- shutdown
  let stopping = false;
  async function shutdown(signal) {
    if (stopping) return;
    stopping = true;
    log(`${signal}: shutting down`);
    const force = setTimeout(() => process.exit(1), 10_000);
    force.unref();
    timers.forEach(clearInterval);
    server.close();
    pending.close();
    feed.close();
    hub.close();
    await homeownerInbox.close();
    await operations.close();
    await load.close();
    await chargingGoals.close();
    await push.close();
    live.close();
    io.close();
    await pool.end().catch(() => {});
    process.exit(0);
  }
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch(err => {
  console.error('Startup failed:', err.stack || err.message);
  process.exit(1);
});
