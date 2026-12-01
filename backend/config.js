'use strict';

require('dotenv').config();
const path = require('path');

const num = (name, fallback) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && process.env[name] !== '' ? v : fallback;
};

// DATABASE_URL wins; otherwise build it from DB_* parts, encoding the user and password
// so special characters (@ : / # %) need no manual escaping.
const databaseUrl = () => {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  const e = (name, fallback) => process.env[name] || fallback;
  const user = encodeURIComponent(e('DB_USER', 'cpms'));
  const pass = encodeURIComponent(e('DB_PASSWORD', 'cpms'));
  const ssl  = process.env.DB_SSL === 'true' ? '?sslmode=require' : '';
  return `postgres://${user}:${pass}@${e('DB_HOST', 'localhost')}:${e('DB_PORT', '5432')}/${encodeURIComponent(e('DB_NAME', 'cpms'))}${ssl}`;
};

module.exports = {
  port:                 num('PORT', 3001),
  host:                 process.env.HOST || '0.0.0.0',
  // Public address of this server, e.g. https://cpms.example.com. Chargers and phones use it.
  publicUrl:            (process.env.PUBLIC_URL || 'http://localhost:3001').replace(/\/+$/, ''),
  databaseUrl:          databaseUrl(),
  dbPoolMax:            num('DB_POOL_MAX', 10),
  // Built dashboard; served when present
  frontendDir:          process.env.FRONTEND_DIR || path.join(__dirname, '..', 'frontend', 'dist'),
  // Set when nginx or another proxy is in front, so client IPs are read from X-Forwarded-For
  trustProxy:           process.env.TRUST_PROXY === 'true',

  sessionHours:         num('SESSION_HOURS', 12),
  heartbeatInterval:    num('OCPP_HEARTBEAT_INTERVAL', 60),
  cmdPendingTtlS:       num('CMD_PENDING_TTL_S', 300),
  commandReplyTimeoutS: num('COMMAND_REPLY_TIMEOUT_S', 20),
  messageRetentionDays: num('MSG_RETENTION_DAYS', 14),
  defaultChargerMaxKw:  num('DEFAULT_CHARGER_MAX_KW', 22),
  // Seconds after a card change before the home's chargers get their new card list
  cardSyncDelayS:       num('CARD_SYNC_DELAY_S', 30),
  // Seconds between site load management rounds (ocpp/loadManager.js)
  loadControlS:         num('LOAD_CONTROL_S', 30),
  // The company's api_solar service, for smart meter readings (ocpp/apiSolar.js); empty URL = off.
  // A service account there (email and password) that may read /stations and /overview.
  apiSolar: {
    url:      (process.env.API_SOLAR_URL || '').replace(/\/+$/, ''),
    email:    process.env.API_SOLAR_EMAIL || '',
    password: process.env.API_SOLAR_PASSWORD || '',
    pollS:    Math.max(1, num('API_SOLAR_POLL_S', 60)),
  },

  // Optional first admin, created at start when no admin exists
  bootstrapAdmin:       process.env.BOOTSTRAP_ADMIN || '',
  bootstrapPassword:    process.env.BOOTSTRAP_ADMIN_PASSWORD || '',

  // Outgoing email (account details). Empty host = off.
  smtp: {
    host:       process.env.SMTP_HOST || '',
    port:       num('SMTP_PORT', 587),
    // TLS from the first byte: on for port 465 unless SMTP_SECURE says otherwise
    secure:     process.env.SMTP_SECURE ? process.env.SMTP_SECURE === 'true' : num('SMTP_PORT', 587) === 465,
    // Refuse to send over a plain connection when the server does not offer STARTTLS
    requireTls: process.env.SMTP_REQUIRE_TLS !== 'false',
    user:       process.env.SMTP_USER || '',
    password:   process.env.SMTP_PASSWORD || '',
    from:       process.env.SMTP_FROM || process.env.SMTP_USER || '',
  },
};
