'use strict';

// Login and who-is-calling. Tokens are random, stored as SHA-256 in auth_sessions,
// so they survive a server restart and a database leak does not reveal them.

const config = require('../config');
const { pool } = require('../db/pool');
const users = require('../db/users');
const apiKeys = require('../db/apiKeys');
const { checkPassword, randomToken, sha256, httpError } = require('./crypto');

const LOCK_AFTER = 5;
const LOCK_MS    = 15 * 60_000;
const failures   = new Map();   // ip|username -> { count, until }

async function login(username, password, ip) {
  const key = `${ip}|${username}`;
  const now = Date.now();
  const f = failures.get(key);
  if (f && f.until > now) throw httpError(429, 'too many attempts, try again in 15 minutes');
  const user = await users.getWithHash(username);
  if (!user || !checkPassword(password, user.passwordHash)) {
    // Failures count within a 15-minute window; the 5th locks the login for 15 minutes
    const count = (f && now - f.first < LOCK_MS ? f.count : 0) + 1;
    const first = count === 1 ? now : f.first;
    failures.set(key, { count, first, until: count >= LOCK_AFTER ? now + LOCK_MS : 0 });
    // Bound the map on a server under a password-guessing attack
    if (failures.size > 10_000) failures.delete(failures.keys().next().value);
    throw httpError(401, 'wrong username or password');
  }
  failures.delete(key);
  delete user.passwordHash;
  return { ...(await start(username)), user };
}

// A new login token for someone already proven (password, or a sign-up email code)
async function start(username) {
  const token = randomToken();
  const expires = new Date(Date.now() + config.sessionHours * 3600e3);
  await pool.query('INSERT INTO auth_sessions (token_hash, username, expires_at) VALUES ($1, $2, $3)',
    [sha256(token), username, expires]);
  return { token, expires };
}

async function logout(token) {
  await pool.query('DELETE FROM auth_sessions WHERE token_hash = $1', [sha256(token)]);
}

// API keys start with this, so they never collide with login tokens
const API_KEY_PREFIX = 'cpms_';
const lastTouched = new Map();   // key id -> ms, so last_used_at is written at most once a minute

// The caller behind an API key, shaped like a user: write keys act as staff, read keys as
// viewer, meter keys may only send meter readings; keyHomes (when set) limits them to some homes
async function callerForApiKey(key) {
  const k = await apiKeys.byHash(sha256(key));
  if (!k) return null;
  if (Date.now() - (lastTouched.get(k.id) || 0) > 60_000) {
    lastTouched.set(k.id, Date.now());
    apiKeys.touch(k.id).catch(() => {});
  }
  // BIGINT[] comes back as strings; home checks compare numbers
  const homes = k.homes ? k.homes.map(Number) : null;
  return {
    username: `api:${k.name}`,
    role: { write: 'staff', read: 'viewer', meter: 'meter' }[k.scope] || 'viewer',
    homes: homes || [],
    keyHomes: homes,
    idTag: '',
    apiKey: { id: k.id, name: k.name, scope: k.scope },
  };
}

// The user (or API key) behind a token, or null
async function userForToken(token) {
  if (!token) return null;
  if (token.startsWith(API_KEY_PREFIX)) return callerForApiKey(token);
  const { rows } = await pool.query(
    'SELECT username FROM auth_sessions WHERE token_hash = $1 AND expires_at > now()', [sha256(token)]);
  return rows[0] ? users.get(rows[0].username) : null;
}

async function pruneExpired() {
  await pool.query('DELETE FROM auth_sessions WHERE expires_at < now()');
}

// Session token or API key: "Authorization: Bearer <token>", or "X-API-Key: <key>"
function bearer(req) {
  const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
  if (m) return m[1].trim();
  return String(req.headers['x-api-key'] || '').trim();
}

module.exports = { login, start, logout, userForToken, pruneExpired, bearer, API_KEY_PREFIX };
