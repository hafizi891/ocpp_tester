'use strict';

// Login and who-is-calling. Tokens are random, stored as SHA-256 in auth_sessions,
// so they survive a server restart and a database leak does not reveal them.

const config = require('../config');
const { pool } = require('../db/pool');
const users = require('../db/users');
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
  const token = randomToken();
  const expires = new Date(Date.now() + config.sessionHours * 3600e3);
  await pool.query('INSERT INTO auth_sessions (token_hash, username, expires_at) VALUES ($1, $2, $3)',
    [sha256(token), username, expires]);
  delete user.passwordHash;
  return { token, expires, user };
}

async function logout(token) {
  await pool.query('DELETE FROM auth_sessions WHERE token_hash = $1', [sha256(token)]);
}

// The user behind a token, or null
async function userForToken(token) {
  if (!token) return null;
  const { rows } = await pool.query(
    'SELECT username FROM auth_sessions WHERE token_hash = $1 AND expires_at > now()', [sha256(token)]);
  return rows[0] ? users.get(rows[0].username) : null;
}

async function pruneExpired() {
  await pool.query('DELETE FROM auth_sessions WHERE expires_at < now()');
}

function bearer(req) {
  const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
  return m ? m[1].trim() : '';
}

module.exports = { login, logout, userForToken, pruneExpired, bearer };
